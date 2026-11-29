import { NextRequest, NextResponse, after } from 'next/server';
import { z } from 'zod';
import { withDb, type Db } from './db';
import { builtinArticleKeys } from './catalog';
import { AppError, check } from './errors';
import { apiResponse, baseUrl, cookieNames, cookiesForLogin, errorResponse, jsonBody, limitedBytes, requestTokens, sameOrigin } from './http';
import { audit, canLearn, downloadSignature, verifyDownload, equal, hash, hasGrant, isStudioRole, principal, rateLimit, requireGrant, resetDevice, type Principal } from './security';
import { deleteContent, filterContent, getContent, listContent, saveContent, setProgress } from './content';
import { studioAccounts, updateAccount } from './accounts';
import { auditPage, pageViewInput, readAuditFilter, recordPageView } from './activity';
import { deleteMedia,mediaFileName,mediaFileNameHeader,studioMedia } from './media';
import { materialDownloadsEnabled } from './features';
import { listPageSize } from './list-page';
import { deliverClaimed, dispatchOutbox, processTelegramUpdate, retryFailedNotifications, supportHistory, supportMessage } from './support';
import { verifyMuxWebhook } from './mux';
import { authorizedMuxPlayback, receiveMuxEvent, refreshVideo, startVideo } from './mux-video';
import { changeRegistration,handleCityInterest } from './events';
import { publicAttachmentFile } from './public-media';
import { configuredTelegramBot, createRegistrationInvite, decideRegistration, loginCode, redeemTelegramCode, registrationInviteInput, requestDecision, revokeRegistrationInvite } from './telegram-access';

type Runner = <T>(work:(db:Db)=>Promise<T>)=>Promise<T>;
const uuid=(value:string)=>z.uuid().parse(value);

async function apiAction<T>(db:Db,work:()=>Promise<T>){
  await db.query('SAVEPOINT api_action');
  try {
    return await work();
  } catch(error) {
    await db.query('ROLLBACK TO SAVEPOINT api_action');
    return errorResponse(error);
  }
}

export async function handleApi(req:NextRequest,path:string[],run:Runner=withDb) {
  const key=path.join('/'), method=req.method, url=req.nextUrl;
  try {
    if(key==='health') return apiResponse({service:'JUICY',environment:process.env.APP_ENV??'unconfigured',databaseConfigured:!!process.env.DATABASE_URL});
    if(key==='internal/outbox'){
      check(method==='GET',405,'METHOD_NOT_ALLOWED');
      const secret=process.env.CRON_SECRET;
      check(secret&&secret.length>=32&&equal(req.headers.get('authorization')??'','Bearer '+secret),401,'CRON_UNAUTHORIZED');
      await dispatchNotifications(run);
      return apiResponse({ok:true});
    }
    if(key==='mux/webhook') {
      check(method==='POST',405,'METHOD_NOT_ALLOWED');
      check(req.headers.get('content-type')?.split(';')[0]==='application/json',415,'JSON_REQUIRED');
      const raw=await limitedBytes(req,1024*1024);
      const event=verifyMuxWebhook(raw,req.headers.get('mux-signature'));
      return apiResponse(await run(db=>receiveMuxEvent(db,event)));
    }
    if(key==='telegram/webhook') {
      check(method==='POST',405,'METHOD_NOT_ALLOWED');
      const secret=process.env.TELEGRAM_WEBHOOK_SECRET;
      check(secret && secret.length>=32,503,'WEBHOOK_NOT_CONFIGURED');
      check(equal(req.headers.get('x-telegram-bot-api-secret-token')??'',secret),401,'WEBHOOK_UNAUTHORIZED');
      const result=await run(async db=>processTelegramUpdate(db,await jsonBody(req)));
      return apiResponse(result);
    }
    if(key==='auth/start' && method==='GET') return NextResponse.redirect(baseUrl()+'/login');
    if(key==='auth/telegram' && method==='GET') throw new AppError(410,'TELEGRAM_USE_BOT');
    if(key==='auth/telegram' && method==='POST') {
      sameOrigin(req);
      check(configuredTelegramBot(),503,'TELEGRAM_NOT_CONFIGURED');
      const {code}=z.object({code:loginCode}).strict().parse(await jsonBody(req));
      const ip=process.env.VERCEL ? req.headers.get('x-real-ip')??'unknown' : 'local';
      await run(db=>rateLimit(db,'login-ip:'+hash(ip),20,300));
      const result=await run(db=>redeemTelegramCode(db,code,requestTokens(req).device));
      const response=apiResponse({ok:true, destination:isStudioRole(result.role)?'/admin':'/academy'});
      cookiesForLogin(response,result.sessionToken,result.deviceToken); return response;
    }
    if(key==='auth/logout' && method==='POST') {
      sameOrigin(req);
      const {session,device}=requestTokens(req);
      if(session&&device)await run(async db=>{
        const {rows:[revoked]}=await db.query<{user_id:string}>(`UPDATE sessions s SET revoked_at=now()
          FROM devices d WHERE s.token_hash=$1 AND s.device_id=d.id AND d.binding_hash=$2 AND s.revoked_at IS NULL
          RETURNING s.user_id`,[hash(session),hash(device)]);
        if(revoked)await audit(db,revoked.user_id,'session.logout',revoked.user_id);
      });
      const response=apiResponse({ok:true});response.cookies.set(cookieNames().session,'',{path:'/',httpOnly:true,secure:process.env.NODE_ENV==='production',sameSite:'lax',maxAge:0});return response;
    }
    if(path[0]==='public-media'&&path.length===3&&method==='GET'){
      const file=await run(db=>publicAttachmentFile(db,uuid(path[1]),uuid(path[2])));
      check(file,404,'MEDIA_NOT_FOUND');
      return new NextResponse(new Uint8Array(file.bytes),{headers:{
        'Content-Type':file.mime,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
        'Content-Disposition':file.kind==='document'?('attachment; filename="'+file.id+'.pdf"'):'inline',
        'Content-Security-Policy':"default-src 'none'; sandbox",
      }});
    }
    if(key!=='content')check(requestTokens(req).session&&requestTokens(req).device,401,'LOGIN_REQUIRED');
    if(method!=='GET') sameOrigin(req);
    if(key==='session' && method==='GET') return apiResponse(await run(db=>principal(db,requestTokens(req),true)));
    if(key==='content' && method==='GET') {
      return apiResponse(await run(async db=>{
        const p=requestTokens(req).session ? await principal(db,requestTokens(req),true):undefined;
        let nodes=filterContent(await listContent(db,p),url.searchParams);
        if(url.searchParams.get('attachment')) {
          const links=(await db.query<{source_id:string;slug:string}>('SELECT l.source_id,c.slug FROM content_links l JOIN content c ON c.id=l.target_id WHERE c.kind=\'attachment\'')).rows;
          nodes=nodes.filter(n=>links.some(l=>l.source_id===n.id&&l.slug===url.searchParams.get('attachment')));
        }
        return nodes;
      }));
    }
    const result=await run(async db=>{
      const p=await principal(db,requestTokens(req));
      const activity=key==='activity'&&method==='POST';
      await rateLimit(db,(activity?'activity:':'api:')+p.id,activity?90:120);
      if(method==='POST'&&['studio/media/upload','studio/media/mux'].includes(key)&&hasGrant(p,'media.upload')){
        await rateLimit(db,(key.endsWith('/mux')?'video-upload:':'upload:')+p.id,10,key.endsWith('/mux')?3600:60);
      }
      return apiAction(db,async()=>{
      if(activity) {
        const {path}=pageViewInput.parse(await jsonBody(req));
        await recordPageView(db,p,path);return {ok:true};
      }
      if(key==='profile' && method==='GET') {
        const visible=await listContent(db,p), ids=visible.map(n=>n.id);
        return {user:p,progress:(await db.query('SELECT * FROM lesson_progress WHERE user_id=$1 AND lesson_id=ANY($2::uuid[])',[p.id,ids])).rows,
          favorites:(await db.query('SELECT content_id FROM favorites WHERE user_id=$1 AND content_id=ANY($2::uuid[])',[p.id,ids])).rows,
          registrations:(await db.query('SELECT event_id,status FROM event_registrations WHERE user_id=$1 AND event_id=ANY($2::uuid[])',[p.id,ids])).rows};
      }
      if(key==='progress' && method==='POST') {
        const data=z.object({lessonId:z.uuid(),mediaId:z.uuid().optional(),position:z.number().int().min(0).max(86400),completed:z.boolean()}).strict().parse(await jsonBody(req));
        check(!data.mediaId||!data.completed,400,'VIDEO_PROGRESS_CANNOT_COMPLETE');
        await setProgress(db,p,data.lessonId,data.position,data.completed,data.mediaId);
        if(data.completed)await audit(db,p.id,'lesson.complete',data.lessonId);
        return {ok:true};
      }
      if(key==='favorites' && method==='POST') {
        const data=z.object({contentId:z.uuid(),enabled:z.boolean()}).strict().parse(await jsonBody(req));
        await getContent(db,data.contentId,p);
        if(data.enabled) await db.query('INSERT INTO favorites(user_id,content_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[p.id,data.contentId]);
        else await db.query('DELETE FROM favorites WHERE user_id=$1 AND content_id=$2',[p.id,data.contentId]);
        await audit(db,p.id,data.enabled?'favorite.add':'favorite.remove',data.contentId);
        return {ok:true};
      }
      if(key==='favorites/article'&&method==='POST'){
        const {article,enabled}=z.object({article:z.enum(builtinArticleKeys),enabled:z.boolean()}).strict().parse(await jsonBody(req));
        if(enabled)await db.query('INSERT INTO builtin_article_favorites(user_id,article_key) VALUES($1,$2) ON CONFLICT DO NOTHING',[p.id,article]);
        else await db.query('DELETE FROM builtin_article_favorites WHERE user_id=$1 AND article_key=$2',[p.id,article]);
        await audit(db,p.id,enabled?'favorite.add':'favorite.remove','article:'+article);
        return {ok:true};
      }
      if(key==='support' && method==='GET') return supportHistory(db,p);
      if(key==='support' && method==='POST') {
        const data=z.object({body:z.string().trim().min(1).max(4000)}).strict().parse(await jsonBody(req));
        return {threadId:await supportMessage(db,p,data.body)};
      }
      if(key==='studio/support' && method==='GET') return supportHistory(db,p,true);
      if(key==='studio/support' && method==='POST') {
        const data=z.object({threadId:z.uuid(),body:z.string().trim().min(1).max(3900)}).strict().parse(await jsonBody(req));
        return {threadId:await supportMessage(db,p,data.body,data.threadId)};
      }
      if(key==='studio/content' && method==='GET') return listContent(db,p,true);
      if(key==='studio/content' && method==='POST') return {id:await saveContent(db,p,await jsonBody(req))};
      if(path[0]==='studio'&&path[1]==='content'&&path.length===3&&method==='PATCH') return {id:await saveContent(db,p,await jsonBody(req),uuid(path[2]))};
      if(path[0]==='studio'&&path[1]==='content'&&path.length===3&&method==='DELETE') {
        await deleteContent(db,p,uuid(path[2]));return {ok:true};
      }
      if(key==='studio/accounts' && method==='GET') {
        return studioAccounts(db,p,url.searchParams.get('view')==='archive',Object.fromEntries(url.searchParams));
      }
      if(path[0]==='studio'&&path[1]==='accounts'&&path.length===3&&method==='POST') {await updateAccount(db,p,uuid(path[2]),await jsonBody(req));return {ok:true};}
      if(key==='studio/invitations'&&method==='POST') {
        requireGrant(p,'students.approve');
        const {mode}=registrationInviteInput.parse(await jsonBody(req));
        return createRegistrationInvite(db,p,mode);
      }
      if(path[0]==='studio'&&path[1]==='invitations'&&path.length===3&&method==='DELETE') {
        await revokeRegistrationInvite(db,p,uuid(path[2]));return {ok:true};
      }
      if(path[0]==='studio'&&path[1]==='registration'&&path.length===3&&method==='POST') {
        const decision=requestDecision.parse(await jsonBody(req));
        await decideRegistration(db,p,uuid(path[2]),decision);return {ok:true};
      }
      if(path[0]==='studio'&&path[1]==='devices'&&path.length===3&&method==='POST') {await resetDevice(db,p,uuid(path[2]));return {ok:true};}
      if(key==='studio/audit'&&method==='GET') {
        return auditPage(db,p,readAuditFilter(k=>url.searchParams.get(k)));
      }
      if(key==='studio/outbox'&&method==='GET') {requireGrant(p,'support.read');return (await db.query('SELECT id,state,attempts,created_at FROM notification_outbox ORDER BY created_at DESC LIMIT 100')).rows;}
      if(key==='studio/outbox/retry'&&method==='POST') {
        requireGrant(p,'support.respond'); await retryFailedNotifications(db);
        await audit(db,p.id,'notifications.retry','outbox');return {ok:true};
      }
      if(key==='studio/media'&&method==='GET') {
        return studioMedia(db,p,Object.fromEntries(url.searchParams));
      }
      if(key==='studio/media/options'&&method==='GET'){
        const files=await studioMedia(db,p,Object.fromEntries(url.searchParams),true);
        return {files:files.slice(0,listPageSize).map(file=>({id:file.id,kind:file.kind,state:file.state,name:file.file_name,created_at:file.created_at})),
          more:files.length>listPageSize};
      }
      if(path[0]==='studio'&&path[1]==='media'&&path.length===3&&method==='DELETE') {
        await deleteMedia(db,p,uuid(path[2]));return {ok:true};
      }
      if(key==='studio/media/upload'&&method==='POST') return uploadFile(db,p,req);
      if(key==='studio/media/mux'&&method==='POST') {
        requireGrant(p,'media.upload');
        const input=req.body?z.object({fileName:z.string().max(255).optional()}).strict().parse(await jsonBody(req)):{};
        return startVideo(db,p,baseUrl(),undefined,mediaFileName(input.fileName));
      }
      if(path[0]==='studio'&&path[1]==='media'&&path.length===4&&path[3]==='refresh'&&method==='POST') {
        return refreshVideo(db,p,uuid(path[2]));
      }
      if(path[0]==='studio'&&path[1]==='content'&&path[3]==='media'&&path.length===6&&method==='GET') {
        requireGrant(p,'content.read');
        const contentId=uuid(path[2]),id=uuid(path[4]);
        const linked=(await db.query('SELECT 1 FROM content_media WHERE content_id=$1 AND media_id=$2',[contentId,id])).rows[0];
        check(linked,404,'MEDIA_NOT_FOUND');
        return serveMedia(db,req,p,id,path[5],'/api/studio/content/'+contentId+'/media');
      }
      if(path[0]==='media'&&path.length===3&&method==='GET') {
        const id=uuid(path[1]);
        const nodes=await listContent(db,p);
        const links=(await db.query<{content_id:string}>('SELECT content_id FROM content_media WHERE media_id=$1',[id])).rows;
        check(links.some(l=>nodes.some(n=>n.id===l.content_id)),403,'MEDIA_ACCESS_DENIED');
        if(path[2]==='playback'||path[2]==='access') {
          check(canLearn(p,'academy'),403,'MEDIA_ACCESS_DENIED');
        }
        return serveMedia(db,req,p,id,path[2],'/api/media');
      }
      if(path[0]==='events'&&path[2]==='register'&&path.length===3&&method==='POST') {
        const data=z.object({cancel:z.boolean().default(false)}).strict().parse(await jsonBody(req));
        return changeRegistration(db,p,uuid(path[1]),data.cancel);
      }
      if(path[0]==='studio'&&path[1]==='events'&&path.length===3&&method==='POST'){
        requireGrant(p,'events.manage');
        const {participant}=z.object({participant:z.uuid()}).strict().parse(await jsonBody(req));
        return changeRegistration(db,p,uuid(path[2]),true,participant);
      }
      if(path[0]==='studio'&&path[1]==='city-interests'&&path.length===3&&method==='POST'){
        requireGrant(p,'events.manage');
        const {handled}=z.object({handled:z.boolean()}).strict().parse(await jsonBody(req));
        await handleCityInterest(db,p,uuid(path[2]),handled);
        return {ok:true};
      }
      if(key==='city-interests'&&method==='POST') {
        const data=z.object({city:z.string().trim().min(1).max(120),topic:z.string().trim().min(1).max(200)}).strict().parse(await jsonBody(req));
        await rateLimit(db,'city:'+p.id,5,86400);
        const {rows:[interest]}=await db.query<{id:string}>('INSERT INTO city_interests(user_id,city,topic) VALUES($1,$2,$3) RETURNING id',[p.id,data.city,data.topic]);
        await audit(db,p.id,'event.city_interest',interest.id);return {ok:true};
      }
      throw new AppError(404,'ROUTE_NOT_FOUND');
      });
    });
    return result instanceof NextResponse?result:apiResponse(result);
  } catch(error) {return errorResponse(error);}
}

async function serveMedia(db:Db,req:NextRequest,user:Principal,id:string,action:string,base:string) {
  const media=(await db.query<{
    id:string;kind:string;provider:string;provider_id:string;mux_upload_id:string;mux_playback_id:string;
    mux_terminal:boolean;state:string;mime:string;bytes:Buffer;
  }>('SELECT id,kind,provider,provider_id,mux_upload_id,mux_playback_id,mux_terminal,state,mime,bytes FROM media WHERE id=$1',[id])).rows[0];
  check(media?.state==='ready',409,'MEDIA_NOT_READY');
  const session=requestTokens(req).session!;
  if(action==='playback'||action==='access') {
    check(media.kind==='video'&&media.provider==='mux'&&!media.mux_terminal,409,'MUX_VIDEO_REQUIRED');
    await rateLimit(db,'playback:'+user.id,20);
    if(action==='access')return {authorized:true};
    return authorizedMuxPlayback(db,media,session);
  }
  if(action==='download') {
    // Policy-disabled endpoint: preserve the implementation but never mint download links.
    check(materialDownloadsEnabled,403,'MATERIAL_DOWNLOAD_DISABLED');
    check(media.kind==='document',400,'DOCUMENT_REQUIRED');
    const expires=Math.floor(Date.now()/1000)+120;
    const signature=downloadSignature(id,session,expires);
    return {url:`${base}/${id}/file?expires=${expires}&signature=${signature}`};
  }
  if(action==='file') {
    // Reject direct PDF requests too, including previously issued signed links.
    check(media.kind!=='document'||materialDownloadsEnabled,403,'MATERIAL_DOWNLOAD_DISABLED');
    check(media.kind!=='video',400,'FILE_REQUIRED');
    const download=media.kind==='document';
    const query=req.nextUrl.searchParams;
    if(download)verifyDownload(id,session,Number(query.get('expires')),query.get('signature')??'');
    return new NextResponse(new Uint8Array(media.bytes),{headers:{
      'Content-Type':media.mime,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff',
      'Content-Disposition':`${download?'attachment':'inline'}; filename="${id}.${download?'pdf':'img'}"`,
      'Content-Security-Policy':"default-src 'none'; sandbox",
    }});
  }
  throw new AppError(404,'ROUTE_NOT_FOUND');
}

async function uploadFile(db:Db,p:Principal,req:NextRequest) {
  requireGrant(p,'media.upload');
  const mime=req.headers.get('content-type')??'';
  check(['application/pdf','image/jpeg','image/png','image/webp'].includes(mime),415,'MEDIA_TYPE_DENIED');
  const bytes=await limitedBytes(req,4000000);
  check(bytes.length>8,400,'INVALID_FILE');
  if(mime==='application/pdf') check(bytes.subarray(0,5).toString()==='%PDF-',400,'INVALID_PDF');
  else {
    const sharp=(await import('sharp')).default;
    const image=sharp(bytes,{limitInputPixels:25000000,failOn:'warning'});
    const info=await image.metadata().catch(()=>null);
    const expected:Record<string,string>={'image/jpeg':'jpeg','image/png':'png','image/webp':'webp'};
    check(info?.width&&info.height&&info.width<=10000&&info.height<=10000&&info.format===expected[mime],400,'INVALID_IMAGE');
    check(await image.resize(1,1).toBuffer().catch(()=>null),400,'INVALID_IMAGE');
  }
  const media=(await db.query<{id:string}>("INSERT INTO media(kind,provider,mime,bytes,state,created_by,file_name) VALUES($1,'postgres',$2,$3,'ready',$4,$5) RETURNING id",
    [mime==='application/pdf'?'document':'image',mime,bytes,p.id,mediaFileNameHeader(req.headers.get('x-juicy-file-name'))])).rows[0];
  await audit(db,p.id,'media.upload',media.id);return media;
}

// Invoked after the response by the Vercel Function lifecycle; no persistent worker.
export function scheduleNotifications() {
  if(!process.env.DATABASE_URL||!process.env.TELEGRAM_BOT_TOKEN) return;
  after(async()=>{
    try {await dispatchNotifications(withDb);}
    catch { console.error('JUICY notification dispatch unavailable'); }
  });
}

async function dispatchNotifications(run:Runner){
  const deadline=Date.now()+15000;
  do {
    const items=await run(dispatchOutbox);
    for(const item of items)await run(db=>deliverClaimed(db,[item]));
    if(items.length<3)break;
  } while(Date.now()<deadline);
}

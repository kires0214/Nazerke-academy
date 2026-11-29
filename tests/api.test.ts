import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { fixture } from './helpers';
import { handleApi } from '../src/lib/api';
import { cookieNames } from '../src/lib/http';
import { contentSchema,getContent,saveContent } from '../src/lib/content';
import { eventsWithSeats } from '../src/lib/events';
import { deliverClaimed,dispatchOutbox,processTelegramUpdate,retryFailedNotifications,supportQueue,supportThread } from '../src/lib/support';
import { listQuery } from '../src/lib/list-page';
import { telegramSend } from '../src/lib/providers';
import { downloadSignature,type Tokens } from '../src/lib/security';

process.env.APP_BASE_URL='https://dev.juicy.invalid';process.env.APP_ENV='DEV';
function request(path:string,method='GET',body?:unknown,tokens?:Tokens,origin='https://dev.juicy.invalid',extra:Record<string,string>={}) {
  const names=cookieNames();return new NextRequest('https://dev.juicy.invalid/api/'+path,{method,
    headers:{'Content-Type':'application/json',Origin:origin,...(tokens?{Cookie:`${names.session}=${tokens.session}; ${names.device}=${tokens.device}`} : {}),...extra},
    body:body===undefined?undefined:JSON.stringify(body)});
}
test('HTTP APIs reject forged cookies, pending accounts, cross-origin writes and IDOR payloads',async()=>{
  const f=await fixture();try {const a=await f.account(),pending=await f.account('student','pending',[]);
    for(const path of ['profile','studio/accounts','studio/audit','support'])assert.equal((await handleApi(request(path),path.split('/'),f.run)).status,401);
    assert.equal((await handleApi(request('profile','GET',undefined,{session:'techadmin',device:'admin'}),['profile'],f.run)).status,401);
    assert.equal((await handleApi(request('profile','GET',undefined,pending.tokens),['profile'],f.run)).status,403);
    assert.equal((await handleApi(request('studio/accounts','GET',undefined,a.tokens),['studio','accounts'],f.run)).status,403);
    const node=(await f.engine.query<{id:string}>("SELECT id FROM content WHERE slug='pasta'")).rows[0];
    assert.equal((await handleApi(request('favorites','POST',{contentId:node.id,enabled:true},a.tokens,'https://evil.invalid'),['favorites'],f.run)).status,403);
    assert.equal((await handleApi(request('favorites','POST',{contentId:node.id,enabled:true,userId:pending.id},a.tokens),['favorites'],f.run)).status,400);
    for(let i=0;i<2;i++)assert.equal((await handleApi(request('favorites','POST',{contentId:node.id,enabled:true},a.tokens),['favorites'],f.run)).status,200);
    assert.equal((await f.engine.query('SELECT * FROM favorites WHERE user_id=$1',[a.id])).rows.length,1);
    const second=await f.account();const profile=await handleApi(request('profile','GET',undefined,second.tokens),['profile'],f.run);
    assert.deepEqual((await profile.json()).favorites,[]);
    await handleApi(request('auth/logout','POST',{},a.tokens),['auth','logout'],f.run);
    assert.equal((await handleApi(request('profile','GET',undefined,a.tokens),['profile'],f.run)).status,401);
  }finally{await f.close();}
});
test('direct CMS endpoint enforces granular grants and forbids spoofed role fields',async()=>{
  const f=await fixture();try {const a=await f.account('admin','approved',[],['content.edit','recipes.manage']);
    const recipe={kind:'recipe',slug:'api-recipe',title:'Synthetic API recipe',status:'published',data:{duration:5,portions:1,ingredients:['Synthetic ingredient'],steps:['Synthetic step']}};
    const response=await handleApi(request('studio/content','POST',recipe,a.tokens),['studio','content'],f.run);
    assert.equal(response.status,403);assert.equal((await response.json()).error,'PERMISSION_DENIED');
    assert.equal((await handleApi(request('studio/accounts/'+a.id,'POST',{action:'staff',role:'admin',grants:['content.publish']},a.tokens),['studio','accounts',a.id],f.run)).status,403);
  }finally{await f.close();}
});
test('Tech Admin can create a draft and publish or withdraw it using the Studio HTTP routes',async()=>{
  const f=await fixture();
  try {
    const tech=await f.account('techadmin'),student=await f.account();
    const list=async()=>await (await handleApi(request('content','GET',undefined,student.tokens),['content'],f.run)).json() as {id:string}[];
    const recipe={kind:'recipe',slug:'synthetic-publishing',title:'Synthetic draft',status:'draft'};
    const initial=await handleApi(request('studio/content','POST',recipe,tech.tokens),['studio','content'],f.run);
    assert.equal(initial.status,200);
    const {id}=await initial.json();
    assert.ok(!(await list()).some(node=>node.id===id));
    const full={...recipe,title:'Synthetic recipe',data:{duration:15,portions:2,ingredients:['Synthetic ingredient'],steps:['Synthetic step']}};
    const path=['studio','content',id];
    const publish=await handleApi(request(path.join('/'),'PATCH',{...full,status:'published',version:1},tech.tokens),path,f.run);
    assert.equal(publish.status,200);
    assert.ok((await list()).some(node=>node.id===id));
    const hide=await handleApi(request(path.join('/'),'PATCH',{...full,status:'hidden',version:2},tech.tokens),path,f.run);
    assert.equal(hide.status,200);
    assert.ok(!(await list()).some(node=>node.id===id));
  }finally{await f.close();}
});
test('Telegram webhook validates secret, deduplicates updates and records support roundtrip',async()=>{
  const f=await fixture();process.env.TELEGRAM_WEBHOOK_SECRET='synthetic_DEV_webhook_secret_32_characters';process.env.TELEGRAM_SUPPORT_CHAT_ID='-900000000000001';
  try {const a=await f.account(),staff=await f.account('admin','approved',[],['support.read','support.respond']);
    const update={update_id:1,message:{from:{id:Number(a.telegramId)},chat:{id:Number(a.telegramId),type:'private'},text:'/start'}};
    assert.equal((await handleApi(request('telegram/webhook','POST',update),['telegram','webhook'],f.run)).status,401);
    const call=()=>handleApi(request('telegram/webhook','POST',update,undefined,'https://not-used.invalid',{'x-telegram-bot-api-secret-token':process.env.TELEGRAM_WEBHOOK_SECRET!}),['telegram','webhook'],f.run);
    assert.equal((await call()).status,200);assert.equal((await (await call()).json()).duplicate,true);
    assert.equal((await f.engine.query('SELECT id FROM notification_outbox')).rows.length,1);
    const own=await handleApi(request('support','POST',{body:'Synthetic help request'},a.tokens),['support'],f.run);const {threadId}=await own.json();
    const incoming={update_id:2,message:{from:{id:Number(staff.telegramId)},chat:{id:Number(process.env.TELEGRAM_SUPPORT_CHAT_ID),type:'supergroup'},text:`/reply ${threadId} Synthetic human answer`}};
    await f.run(db=>processTelegramUpdate(db,incoming));await f.run(db=>processTelegramUpdate(db,incoming));
    const history=await handleApi(request('support','GET',undefined,a.tokens),['support'],f.run);const messages=await history.json();
    assert.equal(messages.length,2);assert.equal(messages.filter((m:{sender:string})=>m.sender==='human').length,1);
    const other=await f.account();assert.deepEqual(await (await handleApi(request('support','GET',undefined,other.tokens),['support'],f.run)).json(),[]);
    const noGrant=await f.account('admin','approved',[],[]);
    await f.run(db=>processTelegramUpdate(db,{...incoming,update_id:3,message:{...incoming.message,from:{id:Number(noGrant.telegramId)}}}));
    assert.equal((await f.engine.query('SELECT id FROM support_messages')).rows.length,2);
  }finally{await f.close();delete process.env.TELEGRAM_SUPPORT_CHAT_ID;}
});
test('outbox retries provider failures and preserves sent state without duplicate claims',async()=>{
  const f=await fixture();try {
    await f.engine.query("INSERT INTO notification_outbox(chat_id,body) VALUES(900000000000001,'Synthetic notification')");
    let items=await f.run(dispatchOutbox);assert.equal(items.length,1);assert.equal((await f.run(dispatchOutbox)).length,0);
    await f.run(db=>deliverClaimed(db,items,async()=>{throw new Error('Synthetic provider failure');}));
    assert.equal((await f.engine.query<{state:string}>('SELECT state FROM notification_outbox')).rows[0].state,'pending');
    await f.engine.query("UPDATE notification_outbox SET next_attempt_at=now()-interval '1 second'");items=await f.run(dispatchOutbox);
    await f.run(db=>deliverClaimed(db,items,async()=>'12345'));
    assert.equal((await f.engine.query<{state:string}>('SELECT state FROM notification_outbox')).rows[0].state,'sent');
    assert.equal((await f.run(dispatchOutbox)).length,0);
  }finally{await f.close();}
});
test('private files and video endpoints deny pending users, unentitled staff, hidden content and missing authentication',async()=>{
  const f=await fixture();process.env.TELEGRAM_BOT_TOKEN='999999999:synthetic_DEV_signing_only';try {const student=await f.account(),pending=await f.account('student','pending',[]),staff=await f.account('admin','approved',[],['content.read']);
    const recipe=(await f.engine.query<{id:string}>("SELECT id FROM content WHERE slug='pasta'")).rows[0];
    const media=(await f.engine.query<{id:string}>("INSERT INTO media(kind,provider,mime,bytes,state,created_by) VALUES('document','postgres','application/pdf',$1,'ready',$2) RETURNING id",[Buffer.from('%PDF-Synthetic DEV'),student.id])).rows[0];
    await f.engine.query('INSERT INTO content_media(content_id,media_id) VALUES($1,$2)',[recipe.id,media.id]);
    const path=['media',media.id,'file'];
    for(const [tokens,status] of [[undefined,401],[pending.tokens,403],[staff.tokens,403]] as const)assert.equal((await handleApi(request(path.join('/'),'GET',undefined,tokens),path,f.run)).status,status);
    assert.equal((await handleApi(request(path.join('/'),'GET',undefined,student.tokens),path,f.run)).status,403);
    // Owner-disabled downloads: neither an ordinary request nor an old signed URL can deliver PDFs.
    const ticket=await handleApi(request(`media/${media.id}/download`,'GET',undefined,student.tokens),['media',media.id,'download'],f.run);
    assert.equal(ticket.status,403);assert.equal((await ticket.json()).error,'MATERIAL_DOWNLOAD_DISABLED');
    const direct=await handleApi(request(path.join('/'),'GET',undefined,student.tokens),path,f.run);
    assert.equal(direct.status,403);assert.equal((await direct.json()).error,'MATERIAL_DOWNLOAD_DISABLED');
    const expires=Math.floor(Date.now()/1000)+60,sig=downloadSignature(media.id,student.tokens.session!,expires);
    const oldSignedUrl=await handleApi(request(path.join('/')+`?expires=${expires}&signature=${sig}`,'GET',undefined,student.tokens),path,f.run);
    assert.equal(oldSignedUrl.status,403);assert.equal((await oldSignedUrl.json()).error,'MATERIAL_DOWNLOAD_DISABLED');
    await f.engine.query("UPDATE content SET status='hidden' WHERE id=$1",[recipe.id]);assert.equal((await handleApi(request(path.join('/'),'GET',undefined,student.tokens),path,f.run)).status,403);
  }finally{await f.close();}
});
test('event capacity transaction produces registration and waitlist, and idempotent repeat',async()=>{
  const f=await fixture();try {const tech=await f.account('techadmin'),a=await f.account(),b=await f.account();
    const event={kind:'event',slug:'synthetic-event',title:'Synthetic DEV event',status:'published',
      data:{city:'Synthetic city',startsAt:new Date(Date.now()+86400000).toISOString(),capacity:1}};
    await assert.rejects(f.run(db=>saveContent(db,tech.p,event)),/EVENT_ADDRESS_REQUIRED/);
    const id=await f.run(db=>saveContent(db,tech.p,{...event,data:{...event.data,venueAddress:'Synthetic venue'}}));
    const snapshot=()=>f.run(async db=>(await eventsWithSeats(db,[await getContent(db,id,a.p)]))[0]);
    assert.equal((await snapshot()).remaining,1);
    assert.equal((await snapshot()).node.data.venueAddress,'Synthetic venue');
    const path=['events',id,'register'];const responses=await Promise.all([a,b].map(user=>handleApi(request(path.join('/'),'POST',{},user.tokens),path,f.run)));
    const statuses=await Promise.all(responses.map(r=>r.json()));assert.deepEqual(statuses.map(x=>x.status).sort(),['registered','waitlist']);
    const repeat=await handleApi(request(path.join('/'),'POST',{},a.tokens),path,f.run);assert.equal((await repeat.json()).status,statuses[0].status);
    assert.equal((await snapshot()).remaining,0);
    const registered=[a,b][statuses.findIndex(item=>item.status==='registered')];
    const waiting=[a,b].find(user=>user.id!==registered.id)!;
    const newStudent=await f.account();
    const cityPath=['studio','city-interests',randomUUID()];
    assert.equal((await handleApi(request(cityPath.join('/'),'POST',{handled:true},newStudent.tokens),cityPath,f.run)).status,403);
    const studioPath=['studio','events',id];
    assert.equal((await handleApi(request(studioPath.join('/'),'POST',{participant:registered.id},waiting.tokens),studioPath,f.run)).status,403);
    const canceled=await handleApi(request(path.join('/'),'POST',{cancel:true},registered.tokens),path,f.run);
    assert.equal((await canceled.json()).status,'cancelled');
    assert.equal((await snapshot()).remaining,0);
    const booking=await handleApi(request('profile','GET',undefined,waiting.tokens),['profile'],f.run);
    assert.deepEqual((await booking.json()).registrations,[{event_id:id,status:'registered'}]);
    const newcomer=await handleApi(request(path.join('/'),'POST',{},newStudent.tokens),path,f.run);
    assert.deepEqual(await newcomer.json(),{status:'waitlist'});
    const changes={...event,data:{...event.data,venueAddress:'Synthetic venue',capacity:2}};
    await f.run(db=>saveContent(db,tech.p,{...changes,version:1},id));
    await assert.rejects(f.run(db=>saveContent(db,tech.p,{...changes,version:2,data:{...changes.data,capacity:1}},id)),/EVENT_CAPACITY_BELOW_REGISTRATIONS/);
  }finally{await f.close();}
});

test('authenticated API denials consume the rate budget and stale logout clears the session only',async(t)=>{
  const f=await fixture();try{
    const student=await f.account();
    const now=Date.now();
    t.mock.method(Date,'now',()=>now);
    const denied=['studio','accounts'];
    const outcomes=[];
    for(let i=0;i<123;i++)outcomes.push((await handleApi(request(denied.join('/'),'GET',undefined,student.tokens),denied,f.run)).status);
    assert.equal(outcomes[0],403);
    assert.ok(outcomes.includes(429),JSON.stringify([...new Set(outcomes)]));
    const counter=(await f.engine.query<{hits:number}>('SELECT hits FROM rate_limits WHERE key=$1',['api:'+student.id])).rows[0];
    assert.ok(counter.hits>=120);
    await f.engine.query('UPDATE sessions SET revoked_at=now() WHERE user_id=$1',[student.id]);
    const response=await handleApi(request('auth/logout','POST',{},student.tokens),['auth','logout'],f.run);
    assert.equal(response.status,200);
    assert.match(response.headers.get('set-cookie')??'',new RegExp(cookieNames().session+'=;'));
    assert.equal(response.cookies.has(cookieNames().device),false);
  }finally{await f.close();}
});

test('old accounts, files and unresolved threads remain discoverable beyond 200 recent rows',async()=>{
  const f=await fixture();try{
    const member=await f.account();
    const tech=await f.account('techadmin');
    const reader=await f.account('admin','approved',[],['content.read','support.read','students.read']);
    await f.engine.query("UPDATE users SET display_name='Original synthetic account',created_at=now()-interval '1 year' WHERE id=$1",[member.id]);
    const {rows:[old]}=await f.engine.query<{id:string}>(`INSERT INTO support_threads(user_id,updated_at)
      VALUES($1,now()-interval '1 year') RETURNING id`,[member.id]);
    await f.engine.query("INSERT INTO support_messages(thread_id,actor_id,sender,body,created_at) VALUES($1,$2,'student','Original synthetic message',now()-interval '1 year')",[old.id,member.id]);
    await f.engine.query(`WITH members AS (INSERT INTO users(telegram_id,display_name,status)
      SELECT 123000+i,'New synthetic account '||i,'approved' FROM generate_series(1,205) i RETURNING id),
      threads AS (INSERT INTO support_threads(user_id) SELECT id FROM members RETURNING id,user_id)
      INSERT INTO support_messages(thread_id,actor_id,sender,body) SELECT id,user_id,'human','Answered synthetic message' FROM threads`);
    await f.engine.query(`INSERT INTO media(kind,provider,mime,bytes,state,created_by,file_name,created_at)
      VALUES('document','postgres','application/pdf',decode('25504446','hex'),'ready',$1,'Original.pdf',now()-interval '1 year')`,[tech.id]);
    await f.engine.query(`INSERT INTO media(kind,provider,mime,bytes,state,created_by,file_name)
      SELECT 'document','postgres','application/pdf',decode('25504446','hex'),'ready',$1,'New file '||i FROM generate_series(1,205) i`,[tech.id]);
    const queue=await f.run(db=>supportQueue(db,reader.p,listQuery({q:'Original synthetic message'}),'student'));
    assert.deepEqual(queue.map(thread=>thread.id),[old.id]);
    assert.equal((await f.run(db=>supportThread(db,reader.p,old.id,listQuery({}))))?.messages[0].sender,'student');
    await assert.rejects(f.run(db=>supportQueue(db,member.p,listQuery({}),'')),/PERMISSION_DENIED/);
    const accounts=await handleApi(request('studio/accounts?q=Original', 'GET',undefined,reader.tokens),['studio','accounts'],f.run);
    assert.deepEqual((await accounts.json()).map((account:{id:string})=>account.id),[member.id]);
    const page=await handleApi(request('studio/media/options?page=6','GET',undefined,reader.tokens),['studio','media','options'],f.run);
    assert.ok((await page.json()).files.some((file:{name:string})=>file.name==='Original.pdf'));
    const lookup=await handleApi(request('studio/media/options?q=Original','GET',undefined,reader.tokens),['studio','media','options'],f.run);
    assert.deepEqual((await lookup.json()).files.map((file:{name:string})=>file.name),['Original.pdf']);
    assert.equal((await handleApi(request('studio/media/options','GET',undefined,member.tokens),['studio','media','options'],f.run)).status,403);
  }finally{await f.close();}
});

test('Telegram opt-out cancels claimed and failed optional notices while independent retries remain protected',async(t)=>{
  const f=await fixture();try{
    const member=await f.account();
    await f.engine.query('UPDATE users SET telegram_opt_in=true WHERE id=$1',[member.id]);
    await f.engine.query(`INSERT INTO notification_outbox(chat_id,body,optional,state) VALUES
      ($1,'Synthetic claimed',true,'pending'),($1,'Synthetic failed',true,'failed'),($1,'Synthetic transaction',false,'pending')`,[member.telegramId]);
    const claims=await f.run(dispatchOutbox);
    const id=Number(member.telegramId);
    await f.run(db=>processTelegramUpdate(db,{update_id:5,message:{chat:{type:'private',id},from:{id},text:'/stop'}}));
    await f.run(retryFailedNotifications);
    const sent:string[]=[];
    await f.run(db=>deliverClaimed(db,claims,async(_chat,body)=>{sent.push(body);return '42';}));
    assert.deepEqual(sent,['Synthetic transaction']);
    assert.deepEqual((await f.engine.query('SELECT optional,state FROM notification_outbox')).rows,[{optional:false,state:'sent'}]);
    const secret='0123456789abcdef0123456789abcdef';
    const previous=process.env.CRON_SECRET;process.env.CRON_SECRET=secret;
    t.after(()=>{if(previous===undefined)delete process.env.CRON_SECRET;else process.env.CRON_SECRET=previous;});
    const path=['internal','outbox'];
    const call=(authorization:string)=>handleApi(request(path.join('/'),'GET',undefined,undefined,undefined,{Authorization:authorization}),path,f.run);
    assert.equal((await call('Bearer wrong')).status,401);
    assert.equal((await call('Bearer '+secret)).status,200);
  }finally{await f.close();}
});

test('public attachments require the specific published parent and private media stay protected',async()=>{
  const f=await fixture();try{
    const tech=await f.account('techadmin');
    const {rows:[file,pdf]}=await f.engine.query<{id:string}>(`INSERT INTO media(kind,provider,mime,bytes,state,created_by)
      VALUES('image','postgres','image/png',$1,'ready',$3),('document','postgres','application/pdf',$2,'ready',$3)
      RETURNING id`,[Buffer.from('Synthetic PNG bytes'),Buffer.from('%PDF-synthetic'),tech.id]);
    const post={kind:'post',slug:'synthetic-public-media',title:'Synthetic article',audience:'public',status:'published',
      data:{postKind:'article'},mediaIds:[file.id,pdf.id]};
    const id=await f.run(db=>saveContent(db,tech.p,post));
    const get=(owner:string,media=file.id)=>{const path=['public-media',owner,media];return handleApi(request(path.join('/')),path,f.run);};
    const response=await get(id);
    assert.equal(response.status,200);
    assert.equal(response.headers.get('content-disposition'),'inline');
    assert.equal(await response.text(),'Synthetic PNG bytes');
    assert.equal((await get(id,pdf.id)).status,404,'Blocked PDF cannot be served through a public article');
    assert.equal((await get(randomUUID())).status,404);
    await f.engine.query("UPDATE content SET status='hidden' WHERE id=$1",[id]);
    assert.equal((await get(id)).status,404);
    const privateRoute=['media',pdf.id,'file'];
    assert.equal((await handleApi(request(privateRoute.join('/')),privateRoute,f.run)).status,401);
  }finally{await f.close();}
});

test('corrupt PNG is rejected before storage with a clear client error',async()=>{
  const f=await fixture();try{
    const tech=await f.account('techadmin'),names=cookieNames();
    const path=['studio','media','upload'];
    const request=new NextRequest('https://dev.juicy.invalid/api/'+path.join('/'),{method:'POST',headers:{
      'Content-Type':'image/png',Origin:'https://dev.juicy.invalid',
      Cookie:`${names.session}=${tech.tokens.session}; ${names.device}=${tech.tokens.device}`,
    },body:new Uint8Array([137,80,78,71,13,10,26,10,1,2,3,4,5])});
    const response=await handleApi(request,path,f.run);
    assert.equal(response.status,400);
    assert.deepEqual(await response.json(),{error:'INVALID_IMAGE'});
    assert.equal((await f.engine.query('SELECT id FROM media WHERE created_by=$1',[tech.id])).rows.length,0);
  }finally{await f.close();}
});

test('signed lesson authorization also applies to the per-video progress and tracks different files',async()=>{
  const f=await fixture();try{
    const student=await f.account(),other=await f.account('student','approved',['academy','braun']),staff=await f.account('techadmin');
    const {rows:[lesson]}=await f.engine.query<{id:string}>("SELECT id FROM content WHERE kind='lesson' ORDER BY sort_order LIMIT 1");
    const {rows:files}=await f.engine.query<{id:string}>(`INSERT INTO media(kind,provider,state,created_by,provider_id,mux_upload_id,mux_playback_id,duration_seconds)
      SELECT 'video','mux','ready',$1,'asset'||i,'upload'||i,'playback'||i,60 FROM generate_series(1,2) i RETURNING id`,[staff.id]);
    for(const file of files)await f.engine.query('INSERT INTO content_media(content_id,media_id) VALUES($1,$2)',[lesson.id,file.id]);
    const save=(who:typeof student,id:string,position:number)=>handleApi(request('progress','POST',
      {lessonId:lesson.id,mediaId:id,position,completed:false},who.tokens),['progress'],f.run);
    assert.equal((await save(student,files[0].id,23)).status,200);
    assert.equal((await save(student,files[1].id,48)).status,200);
    assert.equal((await save(other,files[0].id,50)).status,404);
    assert.equal((await save(student,randomUUID(),50)).status,404);
    const {rows}=await f.engine.query<{position_seconds:number}>('SELECT position_seconds FROM lesson_video_progress ORDER BY position_seconds');
    assert.deepEqual(rows.map(row=>row.position_seconds),[23,48]);
    assert.deepEqual((await f.engine.query('SELECT completed_at FROM lesson_progress WHERE user_id=$1',[student.id])).rows,[{completed_at:null}]);
  }finally{await f.close();}
});
test('Telegram delivery adapter uses POST, no formatting injection, and reports provider failures safely',async()=>{
  const saved=process.env.TELEGRAM_BOT_TOKEN;process.env.TELEGRAM_BOT_TOKEN='999999999:synthetic_DEV_only';
  try {assert.equal(await telegramSend('900000000000001','<b>Synthetic text</b>',async(url,init)=>{assert.equal(init?.method,'POST');assert.equal(JSON.parse(String(init.body)).parse_mode,undefined);return Response.json({ok:true,result:{message_id:42}});}), '42');
    await assert.rejects(telegramSend('900000000000001','Synthetic',async()=>Response.json({ok:false},{status:429})),/TELEGRAM_UNAVAILABLE/);
  }finally{if(saved)process.env.TELEGRAM_BOT_TOKEN=saved;else delete process.env.TELEGRAM_BOT_TOKEN;}
});

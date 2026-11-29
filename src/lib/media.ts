import type { Db } from './db';
import { check } from './errors';
import { deleteOwnedMuxMedia,type Fetcher } from './mux';
import { audit,requireGrant,type Principal } from './security';
import { listQuery } from './list-page';
import { canManageMedia } from './activity';

export type MediaRow={id:string;kind:string;state:string;provider:string;created_at:Date;file_name:string|null};
export async function studioMedia(db:Db,actor:Principal,query:Record<string,string|string[]|undefined>,picker=false){
  if(picker)requireGrant(actor,'content.read');
  else check(canManageMedia(actor),403,'PERMISSION_DENIED');
  const {q,limit,offset}=listQuery(query);
  const kind=['video','image','document'].find(value=>value===query.kind)??'';
  const state=['pending','uploading','processing','ready','failed'].find(value=>value===query.state)??'';
  return (await db.query<MediaRow>(`SELECT id,kind,state,provider,created_at,file_name FROM media
    WHERE strpos(lower(concat_ws(' ',file_name,id::text,kind)),lower($1))>0
    AND ($2='' OR kind=$2) AND ($3='' OR state=$3) AND (NOT $4::boolean OR kind<>'video')
    ORDER BY created_at DESC,id DESC LIMIT $5 OFFSET $6`,[q,kind,state,picker&&query.public==='true',limit,offset])).rows;
}

export function mediaFileName(input:string|null|undefined) {
  return input?.split(/[\\/]/).at(-1)?.replace(/[\u0000-\u001f\u007f]/g,'').trim().slice(0,180)||null;
}

export function mediaFileNameHeader(input:string|null) {
  try{return mediaFileName(input?decodeURIComponent(input):null);}
  catch{return null;}
}

export async function deleteMedia(db:Db,actor:Principal,id:string,fetcher?:Fetcher) {
  requireGrant(actor,'media.delete');
  const {rows:[media]}=await db.query<{id:string;provider:string;mux_upload_id:string|null;provider_id:string|null}>(
    'SELECT id,provider,mux_upload_id,provider_id FROM media WHERE id=$1 FOR UPDATE',[id]);
  check(media,404,'MEDIA_NOT_FOUND');
  const {rows:[links]}=await db.query<{linked:boolean}>('SELECT EXISTS(SELECT 1 FROM content_media WHERE media_id=$1) AS linked',[id]);
  check(!links.linked,409,'MEDIA_IN_USE');
  check(media.provider!=='stream',409,'LEGACY_MEDIA_DELETE_REQUIRED');
  if(media.provider==='mux')await deleteOwnedMuxMedia(media,fetcher);
  await db.query('DELETE FROM media WHERE id=$1',[id]);
  await audit(db,actor.id,'media.delete',id);
}

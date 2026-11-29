import type { Db } from './db';
import { materialDownloadsEnabled } from './features';

const documentFilter=materialDownloadsEnabled?" OR (m.kind='document' AND m.mime='application/pdf')":"";
const authorizedFiles=`FROM content c JOIN content_media cm ON cm.content_id=c.id JOIN media m ON m.id=cm.media_id
  WHERE c.id=$1 AND c.kind='post' AND c.data->>'postKind' IN ('article','offer') AND c.status='published'
    AND c.audience='public' AND c.language<>'KZ' AND c.parent_id IS NULL AND m.state='ready' AND m.provider='postgres' AND m.bytes IS NOT NULL
    AND ((m.kind='image' AND m.mime IN ('image/jpeg','image/png','image/webp'))${documentFilter})`;

export type PublicMedia={id:string;kind:'image'|'document';file_name:string|null};
export async function publicPostAttachments(db:Db,contentId:string){
  return (await db.query<PublicMedia>(`SELECT m.id,m.kind,m.file_name ${authorizedFiles} ORDER BY m.created_at,m.id`,[contentId])).rows;
}
export async function publicAttachmentFile(db:Db,contentId:string,mediaId:string){
  return (await db.query<PublicMedia&{mime:string;bytes:Buffer}>(
    `SELECT m.id,m.kind,m.file_name,m.mime,m.bytes ${authorizedFiles} AND m.id=$2`,[contentId,mediaId])).rows[0];
}

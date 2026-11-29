import { visible,type CatalogNode,type Content } from './content';
import type { Db } from './db';
import { audit,requireGrant,type Principal } from './security';
import { check } from './errors';
import { contentTracks } from './catalog';

export type CalendarEvent={node:CatalogNode;remaining:number|null};
export type RegistrationStatus='registered'|'waitlist'|'cancelled';

export async function changeRegistration(db:Db,actor:Principal,eventId:string,cancel:boolean,participant?:string) {
  if(participant)requireGrant(actor,'events.manage');
  const event=(await db.query<Content>('SELECT * FROM content WHERE id=$1 FOR UPDATE',[eventId])).rows[0];
  check(event?.kind==='event'&&(participant||visible(event,[event],actor)),404,'CONTENT_NOT_FOUND');
  check(event.data.startsAt&&Date.parse(event.data.startsAt)>Date.now(),409,'EVENT_CLOSED');
  const userId=participant??actor.id;
  const previous=(await db.query<{status:RegistrationStatus}>('SELECT status FROM event_registrations WHERE event_id=$1 AND user_id=$2',[eventId,userId])).rows[0]?.status;
  if(cancel){
    if(previous&&previous!=='cancelled'){
      await db.query("UPDATE event_registrations SET status='cancelled' WHERE event_id=$1 AND user_id=$2",[eventId,userId]);
      await audit(db,actor.id,'event.cancelled',eventId,{userId});
    }
  }else if(!previous||previous==='cancelled'){
    await db.query(`INSERT INTO event_registrations(event_id,user_id,status) VALUES($1,$2,'waitlist')
      ON CONFLICT(event_id,user_id) DO UPDATE SET status='waitlist',queued_at=clock_timestamp()`,[eventId,userId]);
    await audit(db,actor.id,'event.waitlist',eventId);
  }
  if(event.status==='published'&&event.language!=='KZ')await fillOpenSeats(db,actor,event);
  return {status:(await db.query<{status:RegistrationStatus}>('SELECT status FROM event_registrations WHERE event_id=$1 AND user_id=$2',[eventId,userId])).rows[0]?.status??'cancelled'};
}

// Both booking and capacity changes hold the same event lock before filling seats.
export async function fillOpenSeats(db:Db,actor:Principal,event:Pick<Content,'id'|'audience'|'data'>) {
  const {rows}=await db.query<{user_id:string}>(`UPDATE event_registrations SET status='registered' WHERE event_id=$1 AND user_id IN (
    SELECT r.user_id FROM event_registrations r JOIN users u ON u.id=r.user_id
    WHERE r.event_id=$1 AND r.status='waitlist' AND u.status='approved' AND ($2 OR u.role='techadmin' OR (
      EXISTS(SELECT 1 FROM access_entitlements WHERE user_id=u.id AND scope='academy')
      AND EXISTS(SELECT 1 FROM access_entitlements WHERE user_id=u.id AND scope=ANY($3::text[]))))
    ORDER BY r.queued_at,r.user_id
    LIMIT greatest(0,$4::int-(SELECT count(*)::int FROM event_registrations WHERE event_id=$1 AND status='registered'))
  ) RETURNING user_id`,[event.id,event.audience==='public',contentTracks(event.audience,event.data),event.data.capacity??0]);
  for(const row of rows)await audit(db,actor.id,'event.registered',event.id,{userId:row.user_id});
}

export async function handleCityInterest(db:Db,actor:Principal,id:string,handled:boolean) {
  requireGrant(actor,'events.manage');
  const {rows}=await db.query('UPDATE city_interests SET handled_at=CASE WHEN $2 THEN now() END WHERE id=$1 RETURNING id',[id,handled]);
  check(rows.length,404,'INTEREST_NOT_FOUND');
  await audit(db,actor.id,handled?'event.city_handled':'event.city_reopened',id);
}

export async function eventsWithSeats(db:Db,nodes:CatalogNode[]):Promise<CalendarEvent[]> {
  const events=nodes.filter(node=>node.kind==='event');
  if(!events.length)return [];
  const {rows}=await db.query<{id:string;booked:number}>(`SELECT event_id AS id,count(*)::int AS booked
    FROM event_registrations WHERE event_id=ANY($1::uuid[]) AND status='registered' GROUP BY event_id`,[events.map(node=>node.id)]);
  const booked=new Map(rows.map(row=>[row.id,row.booked]));
  return events.map(node=>({node,remaining:node.data.capacity?Math.max(0,node.data.capacity-(booked.get(node.id)??0)):null}));
}

import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ActionButton } from '@/components/actions';
import { ListPagination } from '@/components/list-pagination';
import { registrationLabel } from '@/components/content-presentation';
import { withDb } from '@/lib/db';
import { pageTokens } from '@/lib/pages';
import { hasGrant,principal } from '@/lib/security';
import type { RegistrationStatus } from '@/lib/events';
import { listPageSize,listQuery } from '@/lib/list-page';
import { eventTimeZone } from '@/lib/event-time';

const path='/admin/events/registrations';
type Search=Record<string,string|string[]|undefined>;
export default async function Page({searchParams}:{searchParams:Promise<Search>}){
  const [query,tokens]=await Promise.all([searchParams,pageTokens()]);
  const {q,page,limit,offset}=listQuery(query);
  const cityView=query.view==='cities';
  const status=['registered','waitlist','cancelled'].find(value=>value===query.status)??'';
  const handled=query.handled==='yes'||query.handled==='no'?query.handled:'';
  const data=await withDb(async db=>{
    const user=await principal(db,tokens);
    if(!hasGrant(user,'events.manage'))notFound();
    if(cityView){
      const {rows}=await db.query<{id:string;city:string;topic:string;display_name:string;created_at:Date;handled_at:Date|null}>(`
        SELECT i.id,i.city,i.topic,u.display_name,i.created_at,i.handled_at FROM city_interests i JOIN users u ON u.id=i.user_id
        WHERE strpos(lower(concat_ws(' ',i.city,i.topic,u.display_name)),lower($1))>0
        AND ($2='' OR (i.handled_at IS NOT NULL)=($2='yes'))
        ORDER BY i.created_at DESC,i.id DESC LIMIT $3 OFFSET $4`,[q,handled,limit,offset]);
      return {cities:rows};
    }
    const {rows}=await db.query<{event_id:string;user_id:string;title:string;display_name:string;status:RegistrationStatus;queued_at:Date;open:boolean}>(`
      SELECT r.event_id,r.user_id,c.title,u.display_name,r.status,r.queued_at,
        (c.data->>'startsAt')::timestamptz>now() AS open
      FROM event_registrations r JOIN content c ON c.id=r.event_id JOIN users u ON u.id=r.user_id
      WHERE strpos(lower(concat_ws(' ',c.title,u.display_name)),lower($1))>0 AND ($2='' OR r.status=$2)
      ORDER BY c.title,c.id,CASE r.status WHEN 'registered' THEN 0 WHEN 'waitlist' THEN 1 ELSE 2 END,r.queued_at,r.user_id
      LIMIT $3 OFFSET $4`,[q,status,limit,offset]);
    return {bookings:rows};
  });
  const count=data.cities?.length??data.bookings?.length??0;
  const date=(value:Date)=>value.toLocaleString('ru',{timeZone:eventTimeZone});
  return <>
    <div className="section-heading studio-heading"><h1>{cityView?'Заявки на город':'Записи на мастер-классы'}</h1>
      <Link className="btn btn-outline" href="/admin/events">К мастер-классам</Link></div>
    <nav className="studio-content-nav" aria-label="Управление встречами">
      <Link href={path} aria-current={cityView?undefined:'page'}>Участники и лист ожидания</Link>
      <Link href={path+'?view=cities'} aria-current={cityView?'page':undefined}>Заявки на город</Link>
    </nav>
    <form className="filters studio-filters" action={path}>
      {cityView?<input type="hidden" name="view" value="cities"/>:null}
      <label>{cityView?'Имя, город или тема':'Участник или мастер-класс'}<input name="q" type="search" maxLength={120} defaultValue={q}/></label>
      {cityView?<label>Статус<select name="handled" defaultValue={handled}><option value="">Все</option><option value="no">Новые</option><option value="yes">Рассмотренные</option></select></label>:
        <label>Статус<select name="status" defaultValue={status}><option value="">Все</option>
          {(['registered','waitlist','cancelled'] as const).map(value=><option key={value} value={value}>{registrationLabel(value,'ru')}</option>)}
        </select></label>}
      <button className="btn btn-dark">Найти</button>
    </form>
    {!count?<p className="empty">Записей по этому запросу нет.</p>:null}
    <div className="course-steps">
      {data.bookings?.slice(0,listPageSize).map(item=><article className="studio-record" key={item.event_id+item.user_id}>
        <h2>{item.title}</h2><p>{item.display_name} · {registrationLabel(item.status,'ru')} · {date(item.queued_at)}</p>
        {item.open&&item.status!=='cancelled'?<ActionButton url={'/api/studio/events/'+item.event_id} payload={{participant:item.user_id}}
          label="Отменить запись" variant="outline" confirm="Отменить запись участника?"/>:null}
      </article>)}
      {data.cities?.slice(0,listPageSize).map(item=><article className="studio-record" key={item.id}>
        <h2>{item.city}</h2><p>{item.topic}</p><p>{item.display_name} · {date(item.created_at)}</p>
        <ActionButton url={'/api/studio/city-interests/'+item.id} payload={{handled:!item.handled_at}}
          label={item.handled_at?'Вернуть в новые':'Отметить рассмотренной'} variant="outline"/>
      </article>)}
    </div>
    <ListPagination path={path} page={page} count={count} filters={{q,view:cityView?'cities':'',status,handled}}/>
  </>;
}

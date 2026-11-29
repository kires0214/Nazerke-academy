import { notFound } from 'next/navigation';
import Link from 'next/link';
import { ContentCards,PageHead } from '@/components/cards';
import { ActionButton,FavoriteButton } from '@/components/actions';
import { groupLabel } from '@/components/catalog-tabs';
import { starterProfileHref } from '@/components/starter-program';
import { ContentPresentation,ContentProgram,EventDetails,registrationLabel,type PresentationMedia } from '@/components/content-presentation';
import { academyData,pageTokens } from '@/lib/pages';
import { withDb } from '@/lib/db';
import { principal } from '@/lib/security';
import { getContent } from '@/lib/content';
import { academyDetailKinds,academyPostSections,groupFor,sectionFor,sectionHref,trackLabels } from '@/lib/catalog';
import { eventsWithSeats } from '@/lib/events';
import { siteLocale } from '@/lib/site-locale';
import { copy } from '@/lib/locale';
import { isStarterCourse } from '@/lib/starter-program';
export default async function Page({params}:{params:Promise<{section:string;slug:string}>}) {
  const [{section,slug},{nodes,catalog,progress,favorites,links,registrations},locale]=await Promise.all([params,academyData(),siteLocale()]);
  const t=copy(locale);
  const card=catalog.find(node=>node.slug===slug&&node.kind===academyDetailKinds[section]);
  if(!card||academyPostSections[section]&&card.data.postKind!==academyPostSections[section])notFound();
  const parent=catalog.find(node=>node.id===card.parent_id);
  const root=catalog.find(node=>node.id===parent?.parent_id)??parent??card;
  const track=sectionFor(root.audience,root.data),group=groupFor(root.kind,root.data);
  const location=track==='ambassador'?t('Школа Амбассадора','Ambassador School'):trackLabels[track];
  const back=card.kind==='event'?{href:'/academy/events',label:t('Мастер-классы','Masterclasses')}:
    card.data.postKind==='offer'?{href:'/academy/offers',label:t('Акции','Offers')}:
    card.data.postKind==='coming-soon'?{href:'/academy/coming-soon',label:'Coming Soon'}:
    {href:`${sectionHref(track)}?group=${group}`,label:`${location} / ${groupLabel(locale,group)}`};
  const subnav=<Link className="btn btn-outline btn-small catalog-back" href={back.href}>← {back.label}</Link>;
  if(card.locked)return <>
    {subnav}
    <PageHead title={card.title}/>
    <p className="info-box">{t('Для открытия материала нужен учебный допуск. Обратитесь в поддержку JUICY.','You need access to this material. Contact JUICY support.')}</p>
    <Link className="btn btn-dark" href="/academy/contacts">{t('Связаться с поддержкой','Contact support')}</Link>
  </>;
  const node=card;
  const tokens=await pageTokens();
  const {media,remaining,lessonVideoPositions}=await withDb(async db=>{
    const actor=await principal(db,tokens);
    const current=await getContent(db,node.id,actor);
    const media=(await db.query<PresentationMedia>('SELECT m.id,m.kind,m.state FROM media m JOIN content_media l ON l.media_id=m.id WHERE l.content_id=$1',[node.id])).rows;
    const [event]=await eventsWithSeats(db,[current]);
    const saved=current.kind==='lesson'?(await db.query<{media_id:string;position_seconds:number}>(
      'SELECT media_id,position_seconds FROM lesson_video_progress WHERE user_id=$1 AND lesson_id=$2',[actor.id,node.id])).rows:undefined;
    const lessonVideoPositions=saved&&new Map(saved.map(entry=>[entry.media_id,entry.position_seconds]));
    const videos=media.filter(file=>file.kind==='video'&&file.state==='ready');
    if(lessonVideoPositions&&!lessonVideoPositions.size&&videos.length===1){
      lessonVideoPositions.set(videos[0].id,progress.find(entry=>entry.lesson_id===node.id)?.position_seconds??0);
    }
    return {media,remaining:event?.remaining,lessonVideoPositions};
  });
  const related=nodes.filter(n=>links.some(l=>l.source_id===node.id&&l.target_id===n.id||l.target_id===node.id&&l.source_id===n.id));
  const completed=new Set(progress.filter(p=>p.completed_at).map(p=>p.lesson_id));
  const booking=registrations.find(entry=>entry.event_id===node.id)?.status;
  const booked=booking==='registered'||booking==='waitlist';
  return <article><div className="catalog-detail-nav">{subnav}
    {isStarterCourse(root)?<Link className="btn btn-outline btn-small catalog-back" href={starterProfileHref}>{t('Стартовая программа','Getting started')} →</Link>:null}
    </div>
    <ContentPresentation node={node} media={media} locale={locale} lessonVideoPositions={lessonVideoPositions}/>
    <div className="detail-actions"><FavoriteButton url="/api/favorites" target={{contentId:node.id}} saved={favorites.includes(node.id)}/>
    {node.kind==='lesson'?<ActionButton url="/api/progress" payload={{lessonId:node.id,position:progress.find(p=>p.lesson_id===node.id)?.position_seconds??0,completed:true}} label={progress.some(p=>p.lesson_id===node.id&&p.completed_at)?t('Урок завершён ✓','Lesson completed ✓'):t('Завершить урок','Complete lesson')}/>:null}</div>
    {node.kind==='event'?<EventDetails node={node} remaining={remaining} locale={locale}>
      {booking?<p><strong>{registrationLabel(booking,locale)}</strong></p>:null}
      {node.data.startsAt&&Date.parse(node.data.startsAt)>Date.now()?<div className="detail-actions">
        {booked?<ActionButton url={`/api/events/${node.id}/register`} payload={{cancel:true}} label={t('Отменить запись','Cancel booking')}/>:
          <ActionButton url={`/api/events/${node.id}/register`} payload={{cancel:false}} label={remaining===0?t('Встать в лист ожидания','Join the waitlist'):t('Записаться','Book a seat')}/>}
      </div>:<p>{t('Запись закрыта.','Registration is closed.')}</p>}
    </EventDetails>:null}
    <ContentProgram node={node} nodes={nodes} completed={completed} locale={locale}/>
    {related.length?<section className="section"><h2>{t('Связанные материалы','Related materials')}</h2><ContentCards nodes={related} locale={locale}/></section>:null}
  </article>;
}

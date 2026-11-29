import Link from 'next/link';
import { listPageSize } from '@/lib/list-page';

export function ListPagination({path,page,count,filters}:{path:string;page:number;count:number;filters:Record<string,string>}){
  const href=(number:number)=>{
    const params=new URLSearchParams(Object.entries(filters).filter(([,value])=>value));
    if(number>1)params.set('page',String(number));
    return params.size?path+'?'+params.toString():path;
  };
  if(page===1&&count<=listPageSize)return null;
  return <nav className="detail-actions" aria-label="Страницы списка">
    {page>1?<Link className="btn btn-outline btn-small" href={href(page-1)}>← Назад</Link>:null}
    <span>Страница {page}</span>
    {count>listPageSize?<Link className="btn btn-outline btn-small" href={href(page+1)}>Далее →</Link>:null}
  </nav>;
}

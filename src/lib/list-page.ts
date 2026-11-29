export const listPageSize=40;

export function listQuery(query:Record<string,string|string[]|undefined>){
  const q=typeof query.q==='string'?query.q.trim().slice(0,120):'';
  const raw=typeof query.page==='string'?Number(query.page):NaN;
  const page=Number.isSafeInteger(raw)&&raw>0&&raw<=50000?raw:1;
  return {q,page,offset:(page-1)*listPageSize,limit:listPageSize+1};
}

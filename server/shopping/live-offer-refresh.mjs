import { MoxlandConnector } from './moxland.mjs';
import { runCatalogCrawl } from './catalog-crawl.mjs';

export function createLiveOfferRefresh({catalog,now=Date.now,connector=new MoxlandConnector({now})}) {
 const checked=new Map();
 let active=null;
 return async ({items,storeIds})=>{
  const store=catalog.getStore('moxland');
  if(!storeIds.includes('moxland')||!store?.enabled||!store.crawlPolicy?.selectiveVerified)
    return {status:'not_configured'};
  if(store.accessStatus==='blocked'||(store.pauseUntil&&Date.parse(store.pauseUntil)>now())) return {status:'blocked_or_paused'};
  const names=[...new Set(items.map(i=>i.name).filter(n=>typeof n==='string'&&n.trim()))];
  if(!names.length||names.length>20)return {status:'skipped_scope',reason:'Use o catálogo para listas extensas.'};
  const needed=names.filter(n=>(checked.get(n.toLowerCase())??0)<=now());
  if(!needed.length)return {status:'recently_checked',storeId:store.id};
  // One bounded job at a time; concurrent customers use the available catalog.
  if(active)return {status:'busy',storeId:store.id};
  const work=(async()=>{
    try{
      const result=await runCatalogCrawl(catalog,connector,store.id,{type:'selective',query:'names:'+JSON.stringify(needed),dryRun:false,aggregateDailyLimit:1000,now});
      if(result.status==='complete') {
        for(const name of needed)checked.set(name.toLowerCase(),now()+5*60_000);
        while(checked.size>2000)checked.delete(checked.keys().next().value);
      }
      return {status:result.status,storeId:store.id,observed:result.metrics?.written??0,checkedNames:result.status==='complete'?needed:[]};
    }catch{return {status:'unavailable',storeId:store.id};}
  })();
  active=work;
  try{return await work;}finally{if(active===work)active=null;}
 };
}

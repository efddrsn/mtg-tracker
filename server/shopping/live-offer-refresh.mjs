import { MoxlandConnector } from './moxland.mjs';
import { runCatalogCrawl } from './catalog-crawl.mjs';
import { knownLigaProduct, LigaStorefrontConnector } from './liga-storefront.mjs';

function createMoxlandRefresh({catalog,now,connector}) {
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

const ligaOfferTtlMs = 30_000;
const maxLigaRechecksPerStore = 2;

export function createLiveOfferRefresh({
  catalog, now = Date.now,
  connector = new MoxlandConnector({ now }),
  ligaConnector = new LigaStorefrontConnector({ now }),
}) {
  const refreshMoxland = createMoxlandRefresh({ catalog, now, connector });
  const recent = new Map();
  const activeStores = new Set();

  async function refreshLigaStore(store, items) {
    const storeId = store.id;
    const results = [];
    const summary = (status, verifiedOffers = []) => ({
      storeId, status, products: results, verifiedOffers,
    });
    if (store.crawlPolicy.selectiveVerified !== true
      || (!store.lastCompleteRun && store.crawlPolicy.selectiveBootstrap !== true)) return summary('not_configured');
    const unavailable = current => current.accessStatus === 'blocked'
      || (current.pauseUntil && Date.parse(current.pauseUntil) > now());
    if (unavailable(store)) return summary('blocked_or_paused');
    if (activeStores.has(storeId)) return summary('busy');
    const products = new Map();
    const ambiguous = new Set();
    for (const offer of catalog.searchOffers(items, { storeIds: [storeId] })) {
      const reference = knownLigaProduct(store, offer);
      if (!reference) continue;
      if (products.has(reference.key) && products.get(reference.key).query !== reference.query) ambiguous.add(reference.key);
      products.set(reference.key, reference);
    }
    const selected = [...products.values()].filter(product => !ambiguous.has(product.key));
    if (!selected.length) return summary('no_known_products');
    activeStores.add(storeId);
    try {
      const verifiedOffers = [];
      let rechecks = 0;
      for (const product of selected) {
        const cacheKey = storeId + '\n' + product.query;
        const cached = recent.get(cacheKey);
        if (cached?.expiresAt > now()) {
          verifiedOffers.push(...cached.offers);
          results.push({ status: 'recently_checked' });
          continue;
        }
        recent.delete(cacheKey);
        if (rechecks === maxLigaRechecksPerStore) continue;
        rechecks += 1;
        try {
          const run = await runCatalogCrawl(catalog, ligaConnector, storeId, {
            type: 'selective', query: product.query, dryRun: false, now,
          });
          results.push({ status: run.status });
          if (run.status === 'blocked' || run.status === 'paused') {
            for (const key of recent.keys()) if (key.startsWith(storeId + '\n')) recent.delete(key);
            return summary('blocked_or_paused');
          }
          if (run.status !== 'complete') continue;
          const expiresAt = now() + ligaOfferTtlMs;
          const offers = catalog.getVerifiedSelectiveOffers(run.id).map(offer => ({ ...offer, expiresAt }));
          verifiedOffers.push(...offers);
          recent.set(cacheKey, { expiresAt, offers });
          while (recent.size > 500) recent.delete(recent.keys().next().value);
        } catch {
          results.push({ status: 'unavailable' });
        }
      }
      if (unavailable(catalog.getStore(storeId) ?? store)) return summary('blocked_or_paused');
      const complete = results.every(({ status }) => status === 'complete' || status === 'recently_checked');
      return summary(complete && selected.length === results.length ? 'complete' : 'partial', verifiedOffers);
    } finally {
      activeStores.delete(storeId);
    }
  }

  return async request => {
    const liga = request.storeIds.map(id => catalog.getStore(id))
      .filter(store => store?.enabled && store.platform === 'liga-storefront' && store.crawlPolicy?.requireLiveRecheck === true);
    if (!liga.length) return refreshMoxland(request);
    const [moxland, ...results] = await Promise.all([
      refreshMoxland(request), ...liga.map(store => refreshLigaStore(store, request.items)),
    ]);
    return {
      status: results.every(result => result.status === 'complete') ? 'complete' : 'partial',
      verifiedOffers: results.flatMap(result => result.verifiedOffers),
      stores: results.map(({ verifiedOffers, ...result }) => ({ ...result, verifiedOffers: verifiedOffers.length })),
      ...(request.storeIds.includes('moxland') ? { moxland } : {}),
    };
  };
}

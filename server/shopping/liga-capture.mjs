import { createHash } from 'node:crypto';
import { loadBuffer } from 'cheerio';
import { LigaStorefrontConnector, parseLigaStorefrontItem } from './liga-storefront.mjs';

export const maxCaptureBytes=8*1024*1024;
const fold=s=>String(s??'').normalize('NFKD').replace(/\p{M}/gu,'').replace(/\s+/g,' ').trim().toLowerCase();

function validateUrl(value,base){
 const url=new URL(value), store=new URL(base);
 const host=u=>u.hostname.replace(/^www\./,'');
 const keys=[...url.searchParams.keys()];
 const identity=url.searchParams.get('card')??url.searchParams.get('refid');
 if(url.protocol!=='https:'||url.username||url.password||url.port||url.pathname!=='/'||host(url)!==host(store)||
    url.searchParams.get('view')!=='ecom/item'||!identity||identity.length>180||
    keys.some(k=>!['view','tcg','card','refid'].includes(k))||new Set(keys).size!==keys.length||
    (url.searchParams.has('tcg')&&url.searchParams.get('tcg')!=='1')) throw new Error('Use URL pública do produto da própria loja, sem parâmetros de sessão.');
 url.hash='';
 return {url,identity};
}
export function importLigaCapture(catalog,storeId,bytes,{url:source,name,observedAt,dryRun=false,now=Date.now,includeObservations=false}={}){
 const store=catalog.getStore(storeId);
 if(!store?.enabled||store.platform!=='liga-storefront')throw new Error('Cadastre uma vitrine LigaMagic habilitada.');
 if(!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>maxCaptureBytes)throw new Error('HTML de até 8 MiB.');
 const at=Date.parse(observedAt);
 if(typeof observedAt!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(observedAt)||
    !Number.isFinite(at)||at>now())throw new Error('Informe o horário ISO real da captura, sem data futura.');
 if(typeof name!=='string'||!name.trim()||name.length>180)throw new Error('Nome da carta inválido.');
 const {url,identity}=validateUrl(source,store.baseUrl);
 const body=Buffer.from(bytes);
 if(/(?:<title[^>]*>\s*(?:just a moment|attention required|access denied)|id=["'](?:challenge-running|cf-challenge-running|challenge-form)["']|\/cdn-cgi\/challenge-platform\/)/i.test(body.toString('utf8')))
  throw new Error('Página de desafio não é evidência de estoque.');
 const $=loadBuffer(body,{encoding:{defaultEncoding:'utf-8'}});
 const names=$('h1, .card-name, .card-title, [itemprop="name"]').toArray().flatMap(n=>$(n).text().split(' / ')).map(fold);
 if(!names.includes(fold(name)))throw new Error('Nome não corroborado por título da página.');
 const canonical=$('link[rel="canonical"]').attr('href');
 if(canonical){
  const other=validateUrl(new URL(canonical,url).href,store.baseUrl);
  if(other.identity!==identity)throw new Error('URL canônica não corresponde ao produto.');
 }
 const raw={rawName:name.trim(),sourceCardId:identity,sourceUrl:url.href};
 raw.variants=parseLigaStorefrontItem(body,raw,url);
 if(!raw.variants.length)throw new Error('Nenhuma variante explícita na captura.');
 const connector=new LigaStorefrontConnector();
 const candidates=connector.normalize(raw,store);
 const offers=candidates.filter(o=>Number.isSafeInteger(o.priceCents)&&o.priceCents>0&&Number.isSafeInteger(o.quantity)&&
   o.quantity>=0&&((o.quantity>0&&o.availability==='in_stock')||(o.quantity===0&&o.availability==='out_of_stock'))).map(o=>({...o,observedAt:new Date(at).toISOString()}));
 if(!offers.length)throw new Error('Sem variante com preço e quantidade explícitos.');
 if(new Set(offers.map(o=>o.sourceOfferKey)).size!==offers.length)throw new Error('Identidade de variante duplicada; não é seguro importar.');
 const run=catalog.beginBrowserCapture(storeId,dryRun);
 const metrics={inStock:offers.filter(o=>o.quantity>0).length,outOfStock:offers.filter(o=>o.quantity===0).length,unverifiedVariants:raw.variants.length-offers.length};
 try{
  catalog.stageCrawlPage(run.id,{listings:[raw],responseBytes:body.length,fetchedAt:new Date(at).toISOString()},offers,
   {terminal:true,sourceUrl:url.href,evidenceHash:createHash('sha256').update(body).digest('hex'),observedAt:new Date(at).toISOString()});
  const result=catalog.finishCrawl(run.id,{status:'complete',errors:[],metrics});
  if(!includeObservations)return result;
  return {...result,observations:offers.map(({sourceOfferKey,sourceVariantId,rawPriceText,rawStockText})=>({
   sourceOfferKey,sourceVariantId,priceText:rawPriceText,stockText:rawStockText,
  }))};
 }catch(e){catalog.finishCrawl(run.id,{status:'failed',errors:[e.message],metrics});throw e;}
}

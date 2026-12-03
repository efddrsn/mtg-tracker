// One-time, read-only production-egress test. No proxy, identity masking,
// CAPTCHA interaction, cookie import or retries after denied access.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openCatalog } from './catalog.mjs';
import { importLigaCapture } from './liga-capture.mjs';
import { stores, publicProductUrl, collectVisibleProduct, challengeText } from './liga-local-browser.mjs';
import { createPreviewRuntime } from './preview-server.mjs';
import { hostedSmokeSession } from './hosted-smoke.mjs';

const targets=Object.keys(stores);
const minimumVerified=2;
const money=new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'});
const host=u=>u.hostname.replace(/^www\./,'');

export async function verifyLigaPurchase(storeId,base,{html,url,name,observedAt}){
 const dataDir=await mkdtemp(join(tmpdir(),'liga-purchase-'));
 const path=join(dataDir,'catalog.sqlite');
 const price=cents=>money.format(cents/100);
 let runtime;
 try{
  let sample,rendered;
  const catalog=openCatalog(path);
  try{
   catalog.upsertStore({id:storeId,name:storeId,baseUrl:base,crawlPolicy:{
    selectiveVerified:true,selectiveBootstrap:true,requireLiveRecheck:true,
   }});
   sample=importLigaCapture(catalog,storeId,Buffer.from(html),{url,name,observedAt,includeObservations:true});
   rendered=catalog.searchOffers([{name}],{storeIds:[storeId]});
  }finally{catalog.close();}
  const visibleBuyable=rendered.filter(offer=>offer.availability==='in_stock'&&offer.quantity>0);
  if(!visibleBuyable.length)return {result:'no_buyable_variant',metrics:sample.metrics,observedAt};

  const key=randomUUID();
  runtime=createPreviewRuntime({mode:'catalog',dataDir,liveRefresh:true,key});
  runtime.server.listen(0,'127.0.0.1');
  await once(runtime.server,'listening');
  const port=runtime.server.address().port;
  const unauthenticated=await fetch('http://127.0.0.1:'+port+'/api/preview/state',{signal:AbortSignal.timeout(5000)});
  assert.equal(unauthenticated.status,401,'Catalog runtime must require authentication');
  await unauthenticated.body?.cancel();
  const send=await hostedSmokeSession({port,key});
  const imported=await send('1 '+name);
  assert.equal(imported.mode,'catalog');
  assert.equal(imported.list.items.length,1,'Agent did not import the sampled card');
  const scoped=await send('/lojas '+storeId);
  assert.deepEqual(scoped.list.preferences.storeIds,[storeId]);
  const search=await send('/buscar');

  const rechecked=openCatalog(path);
  let buyable;
  try{
   buyable=rechecked.searchOffers([{name}],{storeIds:[storeId]}).filter(o=>
    o.evidenceKind==='direct_http'&&o.quantity>0&&o.availability==='in_stock'&&
    o.freshness==='fresh'&&o.lastVerifiedAt>=new Date(observedAt).toISOString());
  }finally{rechecked.close();}
  assert.ok(buyable.length,'Production runtime did not recheck current stock');
  const visibleVariants=new Map(visibleBuyable.map(offer=>[offer.sourceOfferKey,offer]));
  const comparedFields=['rawName','rawSet','setCode','collectorNumber','language','condition','finish',
   'availability','currency','priceCents','quantity'];
  const observationsAgree=buyable.length===visibleVariants.size&&buyable.every(offer=>{
   const visible=visibleVariants.get(offer.sourceOfferKey);
   return visible&&comparedFields.every(field=>visible[field]===offer[field]);
  });
  assert.ok(observationsAgree,'Rendered and direct observations disagree on buyable variants, price or stock');
  const expectedPrice=buyable.reduce((lowest,offer)=>Math.min(lowest,offer.priceCents),Infinity);
  const visible=search.messages.flatMap(message=>message.text?.split('\n\n')??[]);
  const result=await send('/comprar');
  assert.ok(result.messages.some(message=>message.text?.includes('1 de 1 unidades · '+price(expectedPrice))),
   'Checkout plan did not use the current price');
  const offer=buyable.find(row=>row.priceCents===expectedPrice&&visible.some(block=>
   block.includes(row.sourceUrl)&&block.includes(price(row.priceCents)+' · '+row.quantity+' em estoque\n'))&&
   result.messages.some(message=>message.storeId===storeId&&(message.text??message.caption??'').includes(row.sourceUrl)));
  assert.ok(offer,'Search and purchase did not return the rechecked variant and store link');
  const stock=buyable.reduce((total,row)=>total+row.quantity,0);
  const total=buyable.reduce((sum,row)=>sum+row.priceCents*row.quantity,0);
  assert.ok(Number.isSafeInteger(stock)&&stock<999&&Number.isSafeInteger(total),'Observed quantity exceeds the probe limit');
  const demand=stock+1;
  const updated=await send('/quantidade '+demand+' #1');
  assert.equal(updated.list.items[0]?.quantity,demand);
  const capped=await send('/comprar');
  assert.ok(capped.messages.some(message=>message.text?.includes(stock+' de '+demand+' unidades · '+price(total))),
   'Checkout plan did not cap allocation at verified stock');
  const {sourceVariantId,priceText,stockText}=sample.observations.find(row=>row.sourceOfferKey===offer.sourceOfferKey);
  assert.ok(priceText&&stockText,'Missing rendered price or stock evidence');
  return {result:'verified_sample',metrics:sample.metrics,observedAt:offer.lastVerifiedAt,
   offer:{priceCents:offer.priceCents,currency:offer.currency,quantity:offer.quantity,availability:offer.availability,
    setCode:offer.setCode,edition:offer.rawSet,collectorNumber:offer.collectorNumber,language:offer.language,
    condition:offer.condition,finish:offer.finish,url:offer.sourceUrl},
   storefront:{sourceVariantId,priceText,stockText},
   purchase:{requested:1,fulfilled:1,totalCents:expectedPrice},
   production:{runtime:'catalog',persisted:true,searchVerified:true,purchaseVerified:true,stockLimitVerified:true}};
 }finally{
  try{await runtime?.close();}finally{await rm(dataDir,{recursive:true,force:true});}
 }
}

export function summarizeLigaProbe(results){
 const verified=new Set(results.filter(r=>targets.includes(r.storeId)&&r.result==='verified_sample'&&
  r.offer?.priceCents>0&&r.offer?.quantity>0&&r.purchase?.fulfilled===1&&r.production?.runtime==='catalog'&&
  r.production.persisted&&r.production.searchVerified&&r.production.purchaseVerified&&
  r.production.stockLimitVerified).map(r=>r.storeId)).size;
 const complete=results.length===targets.length&&targets.every(id=>results.some(r=>r.storeId===id));
 return {targetStores:targets.length,minimumVerified,verified,
  blocked:results.filter(r=>r.result==='blocked').length,complete,acceptanceMet:complete&&verified>=minimumVerified};
}

async function inspect(page,base,response){
 const status=response?.status()??null;
 const headers=response?await response.allHeaders():{};
 const info=await page.evaluate(()=>({title:document.title,text:document.body?.innerText?.slice(0,4000)??'',challenge:!!document.querySelector('#challenge-running,#cf-challenge-running,#challenge-form,iframe[src*="challenges.cloudflare.com"]')}));
 const blocked=[401,403,429,451].includes(status)||headers['cf-mitigated']==='challenge'||info.challenge||challengeText(info.title+'\n'+info.text);
 const current=new URL(page.url());
 const valid=current.protocol==='https:'&&host(current)===host(new URL(base));
 return {status,blocked,valid,finalHost:current.hostname,title:info.title.slice(0,140),cfRay:headers['cf-ray']??null,cfMitigated:headers['cf-mitigated']??null,server:headers.server??null};
}
async function navigate(page,url,base){
 const response=await page.goto(url,{waitUntil:'domcontentloaded',timeout:20000});
 let info=await inspect(page,base,response);
 if(info.blocked||!info.valid)return info;
 await sleep(1000);
 const after=await inspect(page,base,response);
 return after;
}
export async function runHostedLigaProbe(dataDir,{environment='railway-preview'}={}){
 if(!/^[a-z0-9][a-z0-9-]{0,63}$/.test(environment))throw new Error('Invalid environment label');
 await mkdir(dataDir,{recursive:true});
 // Keep an attempt marker on the persistent volume to avoid repetitive
 // requests following any automatic deployment or restart.
 const marker=join(dataDir,'liga-host-probe-v1.started');
 let lock;
 try{lock=await open(marker,'wx');}catch(e){if(e.code==='EEXIST'){console.log('liga_host_probe_skipped already_attempted');try{return JSON.parse(await readFile(join(dataDir,'liga-host-probe-v1.json'),'utf8'));}catch{return {environment,results:[],incomplete:true};}}throw e;}
 await lock.writeFile(new Date().toISOString());await lock.close();
 const results=[];
 const log=result=>{results.push(result);console.log('liga_host_probe '+JSON.stringify(result));};
 let browser;
 try{
  browser=await chromium.launch({headless:true});
  for(const storeId of targets){
   const base=stores[storeId];
   const context=await browser.newContext({locale:'pt-BR'});
   try{
    const page=await context.newPage();
    const catalogUrl=base+'?view=ecom/itens&tcg=1&txt_estoque=1&txt_limit=30&page=1';
    const listing=await navigate(page,catalogUrl,base);
    if(listing.blocked||!listing.valid||listing.status>=400){log({storeId,stage:'catalog',result:listing.blocked?'blocked':'unavailable',...listing});continue;}
    const items=await page.locator('.card-item .card-desc .title a[href]').evaluateAll(links=>links.map(a=>({url:a.href,name:a.innerText.trim()})));
    const item=items.find(i=>i.name&&publicProductUrl(i.url,base));
    if(!item){log({storeId,stage:'catalog',result:'unrecognized_catalog',...listing});continue;}
    await sleep(3000);
    const url=publicProductUrl(item.url,base);
    const product=await navigate(page,url,base);
    if(product.blocked||!product.valid||product.status>=400){log({storeId,stage:'product',result:product.blocked?'blocked':'unavailable',...product});continue;}
    const actual=publicProductUrl(page.url(),base);
    if(actual!==url){log({storeId,stage:'product',result:'identity_changed',...product});continue;}
    const evidence=await page.evaluate(collectVisibleProduct);
    const proof=await verifyLigaPurchase(storeId,base,{...evidence,url:actual,name:item.name});
    log({storeId,stage:'product',url:actual,name:item.name,...product,...proof});
   }catch(e){log({storeId,stage:'probe',result:'inconclusive',message:String(e.message).slice(0,300)});}
   finally{await context.close();}
  }
 }catch(e){log({stage:'browser',result:'inconclusive',message:String(e.message).slice(0,300)});}
 finally{
  try{
   const summary=summarizeLigaProbe(results);
   await writeFile(join(dataDir,'liga-host-probe-v1.json'),JSON.stringify({finishedAt:new Date().toISOString(),environment,summary,results},null,2),{mode:0o600});
   console.log('liga_host_probe_finished '+JSON.stringify(summary));
  }finally{await browser?.close();}
 }
 return {environment,results};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const report=await runHostedLigaProbe(process.env.SHOPPING_PROBE_DATA_DIR??'/probe-results',{environment:process.env.SHOPPING_PROBE_ENVIRONMENT??'external-vps'});
  const summary=summarizeLigaProbe(report.results);
  console.log('liga_external_probe_summary '+JSON.stringify({environment:report.environment,...summary}));
  if(!summary.acceptanceMet||report.incomplete)process.exitCode=2;
 }catch(error){console.error('liga_external_probe_error '+error.message);process.exitCode=2;}
}

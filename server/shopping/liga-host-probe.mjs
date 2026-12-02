// One-time, read-only production-egress test. No proxy, identity masking,
// CAPTCHA interaction, cookie import or retries after denied access.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openCatalog } from './catalog.mjs';
import { importLigaCapture } from './liga-capture.mjs';
import { stores, publicProductUrl, collectVisibleProduct, challengeText } from './liga-local-browser.mjs';
import { createShoppingAgent } from './agent.mjs';
import { createPreviewModel } from './preview-model.mjs';
import { createMockTransport } from './mock-transport.mjs';
import { openSessions } from './sessions.mjs';

const targets=Object.keys(stores);
const minimumVerified=Math.floor(targets.length/2)+1;
const money=new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'});
const host=u=>u.hostname.replace(/^www\./,'');

export async function verifyLigaPurchase(storeId,base,{html,url,name,observedAt}){
 const catalog=openCatalog(':memory:');
 const sessions=openSessions(':memory:');
 try{
  catalog.upsertStore({id:storeId,name:storeId,baseUrl:base});
  // Publish only in the disposable catalog so the normal agent can read the capture.
  const sample=importLigaCapture(catalog,storeId,Buffer.from(html),{url,name,observedAt,includeObservations:true});
  const offers=catalog.searchOffers([{name}],{storeIds:[storeId]});
  const buyable=offers.filter(o=>o.quantity>0&&o.availability==='in_stock'&&o.freshness==='fresh');
  if(!buyable.length)return {result:'no_buyable_variant',metrics:sample.metrics,observedAt};

  const sent=[];
  const agent=createShoppingAgent({catalog,sessions,model:createPreviewModel({mode:'live'}),
   transport:createMockTransport({output:message=>sent.push(message)})});
  const conversation='liga-probe';
  const send=(messageId,text)=>agent.receive({conversation,messageId,text});
  await send('list','1 '+name);
  await send('scope','/lojas '+storeId);
  const search=await send('search','/buscar');
  await send('buy','/comprar');
  const plan=sessions.get(conversation).plan;
  const expectedPrice=buyable.reduce((price,offer)=>Math.min(price,offer.priceCents),Infinity);
  assert.equal(plan?.requestedUnits,1,'Agent did not import the sampled card');
  assert.equal(plan.fulfilledUnits,1,'Agent did not allocate a live offer');
  assert.deepEqual(plan.storeIds,[storeId],'Agent did not scope the purchase to the sampled store');
  assert.equal(plan.totalCents,expectedPrice,'Agent price differs from the cheapest buyable variant');
  const [{offer,quantity}]=plan.groups[0].allocations;
  assert.ok(buyable.some(row=>row.id===offer.id)&&quantity<=offer.quantity,'Agent allocation exceeded observed stock');
  assert.equal(offer.source,'browser_capture');
  assert.ok(search.reply?.split('\n\n').some(block=>block.includes(offer.sourceUrl)&&
   block.includes(money.format(offer.priceCents/100)+' · '+offer.quantity+' em estoque\n')),
  'Agent search did not display the live variant');
  assert.ok(sent.some(m=>m.storeId===storeId&&(m.text??m.caption??'').includes(offer.sourceUrl)),
   'Agent did not send the product link');
  const {sourceVariantId,priceText,stockText}=sample.observations.find(row=>row.sourceOfferKey===offer.sourceOfferKey);
  assert.ok(priceText&&stockText,'Missing rendered price or stock evidence');
  return {result:'verified_sample',metrics:sample.metrics,observedAt:offer.lastVerifiedAt,
   offer:{priceCents:offer.priceCents,currency:offer.currency,quantity:offer.quantity,availability:offer.availability,
    setCode:offer.setCode,edition:offer.rawSet,collectorNumber:offer.collectorNumber,language:offer.language,
    condition:offer.condition,finish:offer.finish,url:offer.sourceUrl},
   storefront:{sourceVariantId,priceText,stockText},
   purchase:{requested:1,fulfilled:1,totalCents:plan.totalCents}};
 }finally{sessions.close();catalog.close();}
}

export function summarizeLigaProbe(results){
 const verified=new Set(results.filter(r=>targets.includes(r.storeId)&&r.result==='verified_sample'&&
  r.offer?.priceCents>0&&r.offer?.quantity>0&&r.purchase?.fulfilled===1).map(r=>r.storeId)).size;
 const complete=results.length===targets.length&&targets.every(id=>results.some(r=>r.storeId===id));
 return {targetStores:targets.length,minimumVerified,verified,
  blocked:results.filter(r=>r.result==='blocked').length,complete,majorityVerified:complete&&verified>=minimumVerified};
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
  await browser?.close();
  const summary=summarizeLigaProbe(results);
  await writeFile(join(dataDir,'liga-host-probe-v1.json'),JSON.stringify({finishedAt:new Date().toISOString(),environment,summary,results},null,2),{mode:0o600});
  console.log('liga_host_probe_finished '+JSON.stringify(summary));
 }
 return {environment,results};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const report=await runHostedLigaProbe(process.env.SHOPPING_PROBE_DATA_DIR??'/probe-results',{environment:process.env.SHOPPING_PROBE_ENVIRONMENT??'external-vps'});
  const summary=summarizeLigaProbe(report.results);
  console.log('liga_external_probe_summary '+JSON.stringify({environment:report.environment,...summary}));
  if(!summary.majorityVerified||report.incomplete)process.exitCode=2;
 }catch(error){console.error('liga_external_probe_error '+error.message);process.exitCode=2;}
}

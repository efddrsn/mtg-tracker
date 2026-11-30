// One-time, read-only production-egress test. No proxy, identity masking,
// CAPTCHA interaction, cookie import or retries after denied access.
import { chromium } from 'playwright';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openCatalog } from './catalog.mjs';
import { importLigaCapture } from './liga-capture.mjs';
import { stores, publicProductUrl, collectVisibleProduct, challengeText } from './liga-local-browser.mjs';

const targets=['cardtutor','epicone','moxvault','bazar-bagda','bolsa-infinito'];
const host=u=>u.hostname.replace(/^www\./,'');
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
export async function runHostedLigaProbe(dataDir){
 await mkdir(dataDir,{recursive:true});
 // Keep an attempt marker on the persistent volume to avoid repetitive
 // requests following any automatic deployment or restart.
 const marker=join(dataDir,'liga-host-probe-v1.started');
 let lock;
 try{lock=await open(marker,'wx');}catch(e){if(e.code==='EEXIST'){console.log('liga_host_probe_skipped already_attempted');return;}throw e;}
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
    const catalog=openCatalog(':memory:');
    try{
     catalog.upsertStore({id:storeId,name:storeId,baseUrl:base});
     const sample=importLigaCapture(catalog,storeId,Buffer.from(evidence.html),{url:actual,name:item.name,observedAt:evidence.observedAt,dryRun:true});
     log({storeId,stage:'product',result:'verified_sample',url:actual,name:item.name,metrics:sample.metrics,...product});
    }finally{catalog.close();}
   }catch(e){log({storeId,stage:'probe',result:'inconclusive',message:String(e.message).slice(0,300)});}
   finally{await context.close();}
  }
 }catch(e){log({stage:'browser',result:'inconclusive',message:String(e.message).slice(0,300)});}
 finally{
  await browser?.close();
  await writeFile(join(dataDir,'liga-host-probe-v1.json'),JSON.stringify({finishedAt:new Date().toISOString(),environment:'railway-preview',results},null,2),{mode:0o600});
  console.log('liga_host_probe_finished '+JSON.stringify({stores:results.length,verified:results.filter(r=>r.result==='verified_sample').length,blocked:results.filter(r=>r.result==='blocked').length}));
 }
}

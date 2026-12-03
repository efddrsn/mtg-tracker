// Local, visible browser collector. Uses the normal browser and public navigation.
// No proxy, fingerprint changes, cookie export, login automation or challenge handling.
import { chromium } from 'playwright';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';

export const stores=Object.freeze({
 cardtutor:'https://www.cardtutor.com.br/',
 epicone:'https://www.epicone.com.br/',
 moxvault:'https://www.moxvault.com.br/',
 'bazar-bagda':'https://www.bazardebagda.com.br/',
 'bolsa-infinito':'https://loja.bolsadoinfinito.com.br/',
});
const host=u=>u.hostname.replace(/^www\./,'');
export function publicProductUrl(value,base){
 try{
  const url=new URL(value,base);
  if(url.protocol!=='https:'||url.username||url.password||url.port||host(url)!==host(new URL(base))||url.pathname!=='/'||url.searchParams.get('view')!=='ecom/item')return null;
  const id=url.searchParams.get('card')??url.searchParams.get('refid');
  if(!id||id.length>180||url.searchParams.has('tcg')&&url.searchParams.get('tcg')!=='1')return null;
  const out=new URL(url.origin+'/');
  for(const key of ['view','tcg','card','refid'])if(url.searchParams.has(key))out.searchParams.set(key,url.searchParams.get(key));
  return out.href;
 }catch{return null;}
}
export function publicCatalogUrl(value,base){
 try{
  const u=new URL(value,base);
  if(u.protocol!=='https:'||u.username||u.password||u.port||host(u)!==host(new URL(base))||u.pathname!=='/'||
   u.searchParams.get('view')!=='ecom/itens'||u.searchParams.get('tcg')!=='1'||u.searchParams.get('txt_estoque')!=='1')return null;
  if([...u.searchParams.keys()].some(k=>!['view','tcg','txt_estoque','txt_limit','page','txt_order','busca'].includes(k)))return null;
  u.hash='';return u.href;
 }catch{return null;}
}
// Runs in browser; retain only public product rows and headings, not cookies,
// account/cart DOM, forms, scripts or arbitrary document attributes.
export function collectVisibleProduct(){
 const visible=el=>el.checkVisibility({opacityProperty:true,visibilityProperty:true});
 const wrapper=document.createElement('div');
 const allowed=new Set(['class','title','alt','src','href','data-variant-id','data-offer-id','data-set','data-set-code','data-collector-number','data-language','data-condition','data-finish','data-availability','itemprop']);
 const excluded='script,style,iframe,object,embed,input,button,textarea,select,svg';
 const productParams=new Set(['view','card','refid','tcg']);
 function cleanUrl(node,attribute){
  const value=node.getAttribute(attribute);
  if(value===null)return;
  node.removeAttribute(attribute);
  try{
   const url=new URL(value,location.href);
   if(url.protocol!=='https:'||url.username||url.password)return;
   if(attribute==='href'){
    if(url.origin!==location.origin||url.searchParams.get('view')!=='ecom/item')return;
    for(const key of [...url.searchParams.keys()]){
     if(!productParams.has(key))url.searchParams.delete(key);
    }
   }else{
    url.search='';
    url.hash='';
   }
   node.setAttribute(attribute,url.href);
  }catch{
   // Invalid URLs carry no usable product evidence.
  }
 }
 const clean=node=>{
  const clone=node.matches('form')?document.createDocumentFragment():node.cloneNode(false);
  if(clone instanceof Element){
   for(const a of [...clone.attributes])if(!allowed.has(a.name))clone.removeAttribute(a.name);
   cleanUrl(clone,'href');
   cleanUrl(clone,'src');
  }
  for(const child of node.childNodes){
   if(child.nodeType===Node.TEXT_NODE)clone.append(child.cloneNode());
   if(!(child instanceof Element)||child.matches(excluded))continue;
   const style=getComputedStyle(child);
   const displayed=style.display==='contents'&&style.visibility==='visible'&&style.opacity!=='0';
   if(visible(child)||displayed){
    clone.append(clean(child));
   }else if(clone instanceof Element&&child.matches('.title-mobile')&&child.textContent.trim().toLowerCase()==='estoque'){
    // Some layouts hide the mobile heading while the stock value remains visible.
    clone.classList.add('card-estoque');
   }
  }
  return clone;
 };
 const titles=[...document.querySelectorAll('h1, .card-name, .card-title, [itemprop="name"]')].filter(visible);
 for(const el of titles)wrapper.append(clean(el));
 const rows=[...document.querySelectorAll('.table-cards-row, [data-variant-id]')].filter(el=>visible(el)&&!el.parentElement?.closest('.table-cards-row, [data-variant-id]'));
 for(const el of rows){
  const clone=clean(el);
  if(el.tagName==='TR'){
   const table=document.createElement('table');
   table.createTBody().append(clone);
   wrapper.append(table);
  }else wrapper.append(clone);
 }
 return {html:wrapper.outerHTML,names:titles.flatMap(el=>el.innerText.split(' / ')).map(s=>s.trim()).filter(Boolean),rows:rows.length,observedAt:new Date().toISOString()};
}
export function challengeText(text){return /just a moment|verify (?:that )?you are human|performing security verification|sorry, you have been blocked|access denied|verifique se voc[eê] [ée] human[oa]|verifica[çc][ãa]o de seguran[çc]a/i.test(text);}
async function checkPage(page,base,response){
 if(response&&([401,403,429,451].includes(response.status())||response.headers()['cf-mitigated']==='challenge'))throw new Error('Loja bloqueou ou limitou o acesso: '+response.status());
 const current=new URL(page.url());
 if(host(current)!==host(new URL(base))||current.protocol!=='https:')throw new Error('Navegação fora do domínio da loja.');
 const content=await page.evaluate(()=>({title:document.title,text:document.body?.innerText?.slice(0,4000)??'',challenge:!!document.querySelector('#challenge-running,#cf-challenge-running,#challenge-form,iframe[src*="challenges.cloudflare.com"]')}));
 if(content.challenge||challengeText(content.title+'\n'+content.text))throw new Error('Página de verificação: coleta interrompida.');
}
async function open(page,url,base){
 const response=await page.goto(url,{waitUntil:'domcontentloaded',timeout:25000});
 await checkPage(page,base,response);
 await sleep(1200);
 await checkPage(page,base);
}
async function publish(capture,dryRun){
 const endpoint=process.env.SHOPPING_CAPTURE_ENDPOINT,key=process.env.SHOPPING_CAPTURE_KEY;
 if(!endpoint||!key)throw new Error('Defina SHOPPING_CAPTURE_ENDPOINT e SHOPPING_CAPTURE_KEY.');
 const u=new URL(endpoint);
 if(u.protocol!=='https:'||u.username||u.password||u.pathname!=='/api/collector/liga'||u.search||u.hash)throw new Error('Endpoint HTTPS de coleta inválido.');
 const response=await fetch(u,{method:'POST',redirect:'error',headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:JSON.stringify({...capture,dryRun}),signal:AbortSignal.timeout(20000)});
 const data=await response.json();
 if(!response.ok||data.status!=='complete')throw new Error('Importação recusada: '+(data.error??response.status));
 return data;
}
export async function runLocal(storeId,{limit=10,pages=1,commit=false,output='.shopping-captures',profile='.shopping-browser-profile',waitForOperator=false}={}){
 const base=stores[storeId];
 if(!base||!Number.isInteger(limit)||limit<1||limit>100||!Number.isInteger(pages)||pages<1||pages>10)throw new Error('Loja ou limites inválidos.');
 const context=await chromium.launchPersistentContext(profile,{headless:false,locale:'pt-BR'});
 const page=context.pages()[0]??await context.newPage();
 await mkdir(output,{recursive:true});
 let captured=0, written=0;
 const seen=new Set();
 try{
  if(waitForOperator){
   await page.goto(base,{waitUntil:'domcontentloaded',timeout:25000});
   const rl=createInterface({input:process.stdin,output:process.stdout});
   try{await rl.question('Abra uma página pública de produto ou catálogo Magic da loja nesta janela e pressione Enter. Se o site recusar acesso, cancele. ');}finally{rl.close();}
   await checkPage(page,base);
  }else{
   await open(page,base+'?view=ecom/itens&tcg=1&txt_estoque=1&txt_limit=30&page=1',base);
  }
  let next=publicCatalogUrl(page.url(),base);
  let direct=publicProductUrl(page.url(),base);
  if(!next&&!direct)throw new Error('Abra um catálogo Magic com estoque ou página individual válida.');
  async function captureItem(url,expectedName){
   if(seen.has(url))return;
   seen.add(url);
   if(publicProductUrl(page.url(),base)!==url){await sleep(3000);await open(page,url,base);}
   else await checkPage(page,base);
   const actual=publicProductUrl(page.url(),base);
   if(!actual||new URL(actual).searchParams.get('card')!==new URL(url).searchParams.get('card')||new URL(actual).searchParams.get('refid')!==new URL(url).searchParams.get('refid'))throw new Error('Produto redirecionado para outra identidade.');
   const evidence=await page.evaluate(collectVisibleProduct);
   const fold=v=>v.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().replace(/\s+/g,' ').trim();
   const name=expectedName?evidence.names.find(n=>fold(n)===fold(expectedName)):evidence.names[0];
   if(!name||!evidence.rows)throw new Error('Produto sem título correspondente ou variantes explícitas.');
   const capture={storeId,url:actual,name,html:evidence.html,observedAt:evidence.observedAt};
   const path=join(output,storeId+'-'+Date.now()+'-'+captured+'.json');
   await writeFile(path,JSON.stringify(capture),{mode:0o600});
   captured++;
   const result=process.env.SHOPPING_CAPTURE_ENDPOINT?await publish(capture,!commit):null;
   written+=result?.metrics?.written??0;
   console.log(JSON.stringify({event:'liga_product_capture',storeId,url:actual,rows:evidence.rows,artifact:path,result}));
  }
  if(direct)await captureItem(direct);
  for(let n=0;next&&n<pages&&captured<limit;n++){
   if(publicCatalogUrl(page.url(),base)!==next){await sleep(3000);await open(page,next,base);}
   const listing=await page.evaluate(()=>({
    items:[...document.querySelectorAll('.card-item .card-desc .title a[href]')].map(a=>({url:a.href,name:a.innerText.trim()})),
    next:[...document.querySelectorAll('a.ecomresp-paginacao,a[rel="next"]')].map(a=>({url:a.href,label:a.innerText.trim(),rel:a.rel}))
   }));
   if(!listing.items.length)throw new Error('Nenhum item de catálogo reconhecível; não assumir estoque vazio.');
   const current=Number(new URL(next).searchParams.get('page')??1);
   const candidate=listing.next.map(l=>publicCatalogUrl(l.url,base)).filter(u=>u&&Number(new URL(u).searchParams.get('page'))===current+1);
   const follow=[...new Set(candidate)];
   if(follow.length>1)throw new Error('Paginação ambígua.');
   next=follow[0]??null;
   for(const item of listing.items){
    if(captured>=limit)break;
    const url=publicProductUrl(item.url,base);
    if(url&&item.name)await captureItem(url,item.name);
   }
  }
  return {storeId,captured,written,coverage:'partial',commit};
 }finally{await context.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const [storeId,...flags]=process.argv.slice(2);
 const num=(flag,fallback)=>{const f=flags.find(v=>v.startsWith(flag+'='));return f?Number(f.slice(flag.length+1)):fallback;};
 if(!stores[storeId]){console.error('Uso: node server/shopping/liga-local-browser.mjs <cardtutor|epicone|moxvault|bazar-bagda|bolsa-infinito> [--limit=10] [--pages=1] [--open] [--commit]');process.exitCode=2;}
 else try{console.log(JSON.stringify(await runLocal(storeId,{limit:num('--limit',10),pages:num('--pages',1),commit:flags.includes('--commit'),waitForOperator:flags.includes('--open')})));}catch(e){console.error(e.message);process.exitCode=2;}
}

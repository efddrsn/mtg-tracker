// Live, isolated E2E: source -> published observations -> catalogue -> optimizer.
import { openCatalog } from './catalog.mjs';
import { MoxlandConnector } from './moxland.mjs';
import { runCatalogCrawl } from './catalog-crawl.mjs';
import { optimizePurchase } from './optimizer.mjs';
import assert from 'node:assert/strict';
import { createShoppingAgent } from './agent.mjs';
import { createPreviewModel } from './preview-model.mjs';
import { openSessions } from './sessions.mjs';
import { createMockTransport } from './mock-transport.mjs';
const catalog = openCatalog(':memory:');
try {
 const store = catalog.upsertStore({id:'moxland',name:'MoxLand',baseUrl:'https://mox.land/',platform:'moxland-shopify',
  crawlPolicy:{selectiveVerified:true,selectiveBootstrap:true,minIntervalMs:3000,maxRequests:10}});
 const connector = new MoxlandConnector();
 const products = ['names:'+JSON.stringify(['Consign to Memory']), 'commanders-plate-tmc-135','vivi-ornitier-fin-0321'];
 for (const query of products) {
  const run = await runCatalogCrawl(catalog,connector,store.id,{type:'selective',query,dryRun:false,aggregateDailyLimit:20});
  assert.equal(run.status,'complete',JSON.stringify(run.errors));
  assert.ok(run.metrics.written > 0,'No real observed variants published');
 }
 const items = ["Consign to Memory","Commander's Plate","Vivi Ornitier"].map((name,i)=>({id:String(i),name,quantity:1}));
 const offers = catalog.searchOffers(items,{storeIds:[store.id]});
 assert.ok(offers.length>=3,'No observed catalogue offers');
 const usable = offers.filter(o=>o.quantity>0 && o.availability==='in_stock' && o.priceCents>0);
 assert.ok(usable.length>0,'No selected product is currently in stock; cannot establish live buyable result');
 const plan = optimizePurchase(items,offers,{storeIds:[store.id]});
 assert.ok(plan.fulfilledUnits>0,'Optimizer did not consume real inventory');
 assert.ok(plan.totalCents>0);
 assert.ok(plan.groups.every(g=>g.allocations.every(a=>a.offer.sourceUrl.startsWith('https://mox.land/products/'))));
 const sessions=openSessions(':memory:');
 const sent=[];
 try {
  const agent=createShoppingAgent({catalog,sessions,model:createPreviewModel({mode:'live'}),transport:createMockTransport({output:m=>sent.push(m)})});
  const send=(messageId,text)=>agent.receive({conversation:'live-smoke',messageId,text});
  await send('import',items.map(i=>'1 '+i.name).join('\n'));
  const found=await send('search','/buscar '+usable[0].rawName);
  assert.ok(found.reply.includes('MoxLand')&&found.reply.includes('https://mox.land/products/'),'Agent search omitted live offers');
  await send('buy','/comprar');
  assert.ok(sent.some(m=>m.text?.includes(plan.fulfilledUnits+' de '+plan.requestedUnits+' unidades')),'Agent purchase summary omitted observed coverage');
  assert.ok(sent.some(m=>m.text?.includes('https://mox.land/products/')||m.caption?.includes('https://mox.land/products/')||m.cards?.some(c=>c.url?.startsWith('https://mox.land/products/'))),'Agent did not present retailer links');
 }finally{sessions.close();}
 console.log(JSON.stringify({event:'live_purchase_proof',offers:offers.map(o=>({name:o.rawName,priceCents:o.priceCents,quantity:o.quantity,availability:o.availability,url:o.sourceUrl,verified:o.lastVerifiedAt})),
  fulfilled:plan.fulfilledUnits,requested:plan.requestedUnits,totalCents:plan.totalCents,groups:plan.groups.map(g=>({storeId:g.storeId,units:g.units,subtotalCents:g.subtotalCents}))}));
} finally {catalog.close();}

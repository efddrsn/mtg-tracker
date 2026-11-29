// Validates a complete real crawl; never run against fixture or partial data.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openCatalog } from './catalog.mjs';
import { createShoppingAgent } from './agent.mjs';
import { createPreviewModel } from './preview-model.mjs';
import { openSessions } from './sessions.mjs';
import { createMockTransport } from './mock-transport.mjs';
const path=join(process.env.SHOPPING_DATA_DIR??'.shopping-data','catalog.sqlite');
const db=new DatabaseSync(path,{readOnly:true});
let rows, counts;
try{
 counts=db.prepare("SELECT count(*) AS offers, count(DISTINCT source_card_id) AS products, sum(CASE WHEN availability='in_stock' AND quantity>0 AND price_cents>0 THEN 1 ELSE 0 END) AS buyable FROM catalog_offers WHERE store_id='moxland' AND source='http'").get();
 rows=db.prepare("SELECT raw_name, min(price_cents) AS price FROM catalog_offers WHERE store_id='moxland' AND source='http' AND availability='in_stock' AND quantity>0 AND price_cents>0 GROUP BY raw_name ORDER BY raw_name LIMIT 5").all();
}finally{db.close();}
const catalog=openCatalog(path),sessions=openSessions(':memory:');
try{
 const store=catalog.getStore('moxland');
 assert.ok(store?.lastCompleteRun,'No complete live run was published');
 assert.ok(counts.products>=100&&counts.buyable>=5,'Unexpectedly small catalogue');
 const sent=[];
 const agent=createShoppingAgent({catalog,sessions,model:createPreviewModel({mode:'live'}),transport:createMockTransport({output:m=>sent.push(m)})});
 const send=(messageId,text)=>agent.receive({conversation:'full-catalog-smoke',messageId,text});
 await send('list',rows.map(r=>'1 '+r.raw_name).join('\n'));
 await send('store','/lojas moxland');
 await send('purchase','/comprar');
 const summary=sent.find(m=>m.text?.includes('5 de 5 unidades'));
 assert.ok(summary,'Agent could not fulfill the real five-card list');
 const expected=rows.reduce((sum,r)=>sum+r.price,0);
 const total=new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'}).format(expected/100);
 assert.ok(summary.text.includes(total),'Agent subtotal differs from observed catalogue');
 assert.ok(sent.some(m=>m.text?.includes('https://mox.land/products/')||m.caption?.includes('https://mox.land/products/')||m.cards?.some(c=>c.url?.startsWith('https://mox.land/products/'))));
 console.log(JSON.stringify({event:'full_catalog_agent_proof',store:'moxland',...counts,fulfilled:5,totalCents:expected,lastSuccessAt:store.lastSuccessAt}));
}finally{sessions.close();catalog.close();}

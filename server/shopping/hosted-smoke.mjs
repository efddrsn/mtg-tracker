// Verify the actual deployed HTTP surface using an isolated synthetic conversation.
// Only real store observations may enter the catalog. Never log the auth key.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
export async function hostedSmokeSession(config){
 const base='http://127.0.0.1:'+config.port;
 const auth=config.key?{authorization:'Basic '+Buffer.from('preview:'+config.key).toString('base64')}:{};
 const initial=await fetch(base+'/api/preview/state',{headers:auth,signal:AbortSignal.timeout(10000)});
 assert.equal(initial.status,200);
 const cookie=initial.headers.get('set-cookie').split(';')[0];
 return async text=>{
  const r=await fetch(base+'/api/preview/messages',{method:'POST',headers:{...auth,cookie,origin:config.origin??base,'content-type':'application/json'},body:JSON.stringify({messageId:randomUUID(),text}),signal:AbortSignal.timeout(180000)});
  assert.equal(r.status,200,'Preview message HTTP failure');
  return r.json();
 };
}

export async function hostedSmoke(config){
 const send=await hostedSmokeSession(config);
 const cards=['Consign to Memory',"Commander's Plate",'Vivi Ornitier'];
 const requested=await send(cards.map(name=>'1 '+name).join('\n'));
 assert.equal(requested.list.items.length,3,'List import failed');
 await send('/lojas moxland');
 const result=await send('/comprar');
 const messages=result.messages??[];
 const summary=messages.find(m=>m.text?.includes('de 3 unidades'));
 assert.ok(summary,'No real purchase summary');
 assert.ok(!summary.text.includes('0 de 3 unidades'),'No buyable real stock found in hosted environment');
 assert.ok(messages.some(m=>m.text?.includes('https://mox.land/products/')||m.caption?.includes('https://mox.land/products/')||m.cards?.some(c=>c.url?.startsWith('https://mox.land/products/'))),'No direct source URLs');
 await send('/limpar');
 console.log(JSON.stringify({event:'hosted_live_purchase_verified',summary:summary.text,source:'moxland',mode:result.mode,agent:result.agent}));
}

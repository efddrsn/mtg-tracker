import { describe,it,expect } from 'vitest';
import { openCatalog } from './catalog.mjs';
import { importLigaCapture } from './liga-capture.mjs';
const now=()=>Date.parse('2026-11-29T22:00:00Z');
const base='https://shop.example.org/';
const url=base+'?view=ecom/item&refid=sample';
const html=(price='12,50',qty=2)=>Buffer.from('<h1>Test Card</h1><div class="table-cards-row" data-variant-id="sku-1" data-set-code="cmm" data-collector-number="396" data-language="en" data-condition="NM" data-finish="normal"><div class="qty">'+qty+' unid.</div><div class="card-preco">R$ '+price+'</div></div>');
const input={url,name:'Test Card',observedAt:'2026-11-29T21:00:00Z',now};
function withCatalog(fn){const c=openCatalog(':memory:',{now});try{c.upsertStore({id:'shop',name:'Test Shop',baseUrl:base});const run=c.beginCrawl('shop','probe',true,'1');c.finishCrawl(run.id,{status:'blocked',errors:['403'],metrics:{}});return fn(c);}finally{c.close();}}
describe('operator supplied Liga product capture',()=>{
 it('records actual variant evidence and never clears a direct access block',()=>withCatalog(c=>{
  const r=importLigaCapture(c,'shop',html(),input);
  expect(r.source).toBe('browser_capture');
  expect(r.metrics.written).toBe(1);
  expect(c.getStore('shop')).toMatchObject({accessStatus:'blocked',lastCompleteRun:null});
  expect(c.searchOffers([{name:'Test Card'}])).toMatchObject([{priceCents:1250,quantity:2,source:'browser_capture',lastVerifiedAt:input.observedAt.replace('00Z','00.000Z')}]);
 }));
 it('does not publish dry runs or replace newer evidence with older captures',()=>withCatalog(c=>{
  expect(importLigaCapture(c,'shop',html(),{...input,dryRun:true}).metrics.wouldWrite).toBe(1);
  expect(c.searchOffers([{name:'Test Card'}])).toEqual([]);
  importLigaCapture(c,'shop',html(),input);
  const r=importLigaCapture(c,'shop',html('1,50',9),{...input,observedAt:'2026-11-29T20:00:00Z'});
  expect(r.metrics.older).toBe(1);
  expect(c.searchOffers([{name:'Test Card'}])[0]).toMatchObject({priceCents:1250,quantity:2});
 }));
 it('rejects challenges, wrong product identity, foreign URLs and unknown stock',()=>withCatalog(c=>{
  expect(()=>importLigaCapture(c,'shop',Buffer.from('<title>Just a moment...</title>'),input)).toThrow(/desafio/);
  expect(()=>importLigaCapture(c,'shop',html(),{...input,name:'Another'})).toThrow(/corroborado/);
  expect(()=>importLigaCapture(c,'shop',html(),{...input,url:'https://other.example.org/?view=ecom/item&card=1'})).toThrow(/própria loja/);
  expect(()=>importLigaCapture(c,'shop',html('12,50','?'),input)).toThrow(/quantidade explícitos/);
 }));
});

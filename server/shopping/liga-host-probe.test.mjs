import { describe, expect, it, vi } from 'vitest';
import { summarizeLigaProbe, verifyLigaPurchase } from './liga-host-probe.mjs';
import { stores } from './liga-local-browser.mjs';

const variant = (id, quantity, price) => `
 <div class="table-cards-row" data-variant-id="${id}" data-set-code="cmm" data-language="en" data-condition="NM">
  <span class="qty">${quantity} unid.</span><span class="card-preco">R$ ${price}</span>
 </div>`;

describe('Liga live sample validation', () => {
 const base = stores.cardtutor;
 const url = base + '?view=ecom/item&refid=example';
 const production = { runtime: 'catalog', persisted: true, searchVerified: true, purchaseVerified: true,
  stockLimitVerified: true };
 async function sample(rows, status = 200, directRows = rows) {
  const html = '<h1>Anel Solar</h1>' + rows;
  const fetchImpl = globalThis.fetch;
  const request = vi.spyOn(globalThis, 'fetch').mockImplementation((input, options) => {
   const target = new URL(input);
   if (target.origin === new URL(base).origin)
    return Promise.resolve(new Response('<h1>Anel Solar</h1>' + directRows,
     { status, headers: { 'content-type': 'text/html; charset=utf-8' } }));
   return fetchImpl(input, options);
  });
  try {
   return await verifyLigaPurchase('cardtutor', base, { url, name: 'Anel Solar', html,
    observedAt: new Date().toISOString() });
  } finally { request.mockRestore(); }
 }

 it('uses observed price, stock and link through agent search and purchase', async () => {
  const result = await sample(variant('a', 0, '1,00') + variant('b', 2, '12,50') + variant('c', 5, '23,00'));
  expect(result).toMatchObject({
   result: 'verified_sample',
   offer: { priceCents: 1250, quantity: 2, currency: 'BRL', availability: 'in_stock' },
   storefront: { sourceVariantId: 'b', priceText: 'R$ 12,50', stockText: '2 unid.' },
   purchase: { requested: 1, fulfilled: 1, totalCents: 1250 },
   production,
  });
 });

 it('rejects a browser capture when the production recheck is refused', async () => {
  await expect(sample(variant('a', 2, '12,50'), 403)).rejects.toThrow(/did not recheck current stock/);
 });

 it('rejects HTTP-only stock even when the cheapest visible variant agrees', async () => {
  const visible = variant('a', 2, '12,50');
  const ghost = variant('hidden', 50, '23,00').replace('table-cards-row', 'table-cards-row hidden-from-buyer');
  const direct = '<style>.hidden-from-buyer { display: none }</style>' + visible + ghost;
  await expect(sample(visible, 200, direct)).rejects.toThrow(/disagree on buyable variants, price or stock/);
 });

 it('records a real priced but sold-out variant without counting it as buyable', async () => {
  await expect(sample(variant('a', 0, '1,00'))).resolves.toMatchObject({ result: 'no_buyable_variant' });
 });

 it('requires complete results and production evidence from two distinct stores', () => {
  const result = (storeId, i) => i < 2 ? {
   storeId, result: 'verified_sample', offer: { priceCents: 1250, quantity: 1 }, purchase: { fulfilled: 1 }, production,
  } : { storeId, result: 'blocked' };
  const all = Object.keys(stores).map(result);
  expect(summarizeLigaProbe(all)).toMatchObject({ verified: 2, blocked: 3, complete: true, acceptanceMet: true });
  expect(summarizeLigaProbe(all.slice(0, 3)).acceptanceMet).toBe(false);
  expect(summarizeLigaProbe(all.map((row, i) => i === 1 ? { ...row, offer: { ...row.offer, quantity: 0 } } : row))
   .acceptanceMet).toBe(false);
  expect(summarizeLigaProbe(all.map((row, i) => i === 1 ? { ...row, production: undefined } : row))
   .acceptanceMet).toBe(false);
  expect(summarizeLigaProbe([all[0], ...all.slice(0, 4)]).acceptanceMet).toBe(false);
 });
});

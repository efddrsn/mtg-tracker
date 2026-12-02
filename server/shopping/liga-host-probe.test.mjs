import { describe, expect, it } from 'vitest';
import { summarizeLigaProbe, verifyLigaPurchase } from './liga-host-probe.mjs';
import { stores } from './liga-local-browser.mjs';

const variant = (id, quantity, price) => `
 <div class="table-cards-row" data-variant-id="${id}" data-set-code="cmm" data-language="en" data-condition="NM">
  <span class="qty">${quantity} unid.</span><span class="card-preco">R$ ${price}</span>
 </div>`;

describe('Liga live sample validation', () => {
 const base = stores.cardtutor;
 const url = base + '?view=ecom/item&refid=example';
 const sample = (rows) => verifyLigaPurchase('cardtutor', base, {
  url, name: 'Anel Solar', html: '<h1>Anel Solar</h1>' + rows, observedAt: new Date().toISOString(),
 });

 it('uses observed price, stock and link through agent search and purchase', async () => {
  const result = await sample(variant('a', 0, '1,00') + variant('b', 2, '12,50') + variant('c', 5, '23,00'));
  expect(result).toMatchObject({
   result: 'verified_sample',
   offer: { priceCents: 1250, quantity: 2, currency: 'BRL', availability: 'in_stock' },
   storefront: { sourceVariantId: 'b', priceText: 'R$ 12,50', stockText: '2 unid.' },
   purchase: { requested: 1, fulfilled: 1, totalCents: 1250 },
  });
 });

 it('records a real priced but sold-out variant without counting it as buyable', async () => {
  await expect(sample(variant('a', 0, '1,00'))).resolves.toMatchObject({ result: 'no_buyable_variant' });
 });

 it('requires complete results and valid observations from three distinct stores', () => {
  const result = (storeId, i) => i < 3 ? {
   storeId, result: 'verified_sample', offer: { priceCents: 1250, quantity: 1 }, purchase: { fulfilled: 1 },
  } : { storeId, result: 'blocked' };
  const all = Object.keys(stores).map(result);
  expect(summarizeLigaProbe(all)).toMatchObject({ verified: 3, blocked: 2, complete: true, majorityVerified: true });
  expect(summarizeLigaProbe(all.slice(0, 3)).majorityVerified).toBe(false);
  expect(summarizeLigaProbe(all.map((row, i) => i === 2 ? { ...row, offer: { ...row.offer, quantity: 0 } } : row))
   .majorityVerified).toBe(false);
  expect(summarizeLigaProbe([all[0], ...all.slice(0, 4)]).majorityVerified).toBe(false);
 });
});

import { expect, it, vi } from 'vitest';
import { MoxlandConnector, normalizeMoxlandProduct } from './moxland.mjs';
const detail = { id: 123, handle: 'test-card-fin-321', vendor: 'Magic: The Gathering',
 description: '<ul><li><strong>Nome original:</strong> Test Card</li><li><strong>Edição:</strong> Final Fantasy (FIN)</li><li><strong>Número de coleção:</strong> 321</li></ul>',
 variants: [
 { id: 1, option1: 'Normal', price: 1234, available: true, inventory_quantity: 3, inventory_management: 'shopify', inventory_policy: 'deny' },
 { id: 2, option1: 'Foil', price: 4567, available: false, inventory_quantity: 0 },
 { id: 3, option1: 'Foil', price: 5555, available: true },
 ] };
it('normalizes exact Shopify quantities, variant prices and direct links without inferring language or condition', () => {
 const offers = normalizeMoxlandProduct(detail);
 expect(offers).toMatchObject([
 { rawName: 'Test Card', setCode: 'fin', collectorNumber: '321', priceCents: 1234, quantity: 3, availability: 'in_stock', finish: 'nonfoil', language: null, condition: null, sourceUrl: 'https://mox.land/products/test-card-fin-321?variant=1' },
 { priceCents: 4567, quantity: 0, availability: 'out_of_stock', finish: 'foil' },
 { priceCents: 5555, quantity: null, availability: 'unknown' } ]);
});
it('enumerates a collection and verifies each individual item before returning offers', async () => {
 const fetcher = vi.fn(async (url) => new Response(JSON.stringify(url.pathname.includes('collections')
  ? { products: url.searchParams.get('page') === '1' ? [{id: 123, vendor: detail.vendor, handle: detail.handle}] : [] } : detail)));
 const beforeRequest = vi.fn();
 const c = new MoxlandConnector({ fetcher });
 const store = { baseUrl: 'https://mox.land/', crawlPolicy: { pageSize: 1 } };
 const first = await c.fetchPage(store, null, { beforeRequest });
 expect(first.nextCursor).toBe(2);
 expect(c.normalize(first.listings[0])).toHaveLength(3);
 const last = await c.fetchPage(store, first.nextCursor, { beforeRequest });
 expect(last.completenessSignals).toMatchObject({terminal:true,explicitEmpty:true});
 expect(beforeRequest).toHaveBeenCalledTimes(3);
});
it('does not allow a cross-origin source or a mismatched detail', async () => {
 const c = new MoxlandConnector({fetcher: async url => new Response(JSON.stringify(url.pathname.includes('collections') ? {products:[{id: 123, handle:detail.handle,vendor:detail.vendor}]} : {...detail,id:456}))});
 await expect(c.fetchPage({baseUrl:'https://other.example/'})).rejects.toThrow('Unexpected');
 await expect(c.fetchPage({baseUrl:'https://mox.land/'})).rejects.toThrow('identity changed');
});

it('handles the observed merchant paragraph with br-separated labels', () => {
 const description = '<p><strong>Nome original:</strong> Test Card<br><strong>Edição:</strong> Special Guests (SPG)<br><strong>Número de coleção:</strong> 162<br><strong>Raridade:</strong> Mítica Rara</p>';
 expect(normalizeMoxlandProduct({...detail, description})[0]).toMatchObject({rawName:'Test Card', setCode:'spg',collectorNumber:'162',quantity:3,priceCents:1234});
});

it('selectively refreshes a known public product without catalog pagination', async () => {
 const fetcher = vi.fn(async () => new Response(JSON.stringify(detail)));
 const c = new MoxlandConnector({fetcher});
 const result = await c.fetchSelectivePage({baseUrl:'https://mox.land'}, detail.handle, null);
 expect(result.completenessSignals.terminal).toBe(true);
 expect(c.normalize(result.listings[0])).toHaveLength(3);
 expect(fetcher.mock.calls[0][0].pathname).toBe('/products/test-card-fin-321.js');
 await expect(c.fetchSelectivePage({baseUrl:'https://mox.land'}, '../bad', null)).rejects.toThrow('Invalid');
});

it('resolves exact names against the public collection index, then loads only matching product details',async()=>{
 const fetcher=vi.fn(async url=>new Response(JSON.stringify(url.pathname.includes('collections')?{products:[
  {id:detail.id,handle:detail.handle,vendor:detail.vendor,title:'Carta / Test Card',body_html:detail.description},
  {id:124,handle:'other-card',vendor:detail.vendor,title:'Other Card',body_html:detail.description.replace('Test Card','Other Card')}
 ]}:detail)));
 const c=new MoxlandConnector({fetcher});
 const store={baseUrl:'https://mox.land'};
 const result=await c.fetchSelectivePage(store,'names:'+JSON.stringify(['test card']),null);
 expect(result.listings).toHaveLength(1);
 expect(fetcher).toHaveBeenCalledTimes(2);
 const missing=await c.fetchSelectivePage(store,'names:'+JSON.stringify(['no match']),null);
 expect(missing.completenessSignals.explicitEmpty).toBe(true);
 expect(fetcher).toHaveBeenCalledTimes(2);
});

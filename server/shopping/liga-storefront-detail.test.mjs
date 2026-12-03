import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { LigaStorefrontConnector, parseLigaStorefrontItem } from './liga-storefront.mjs';
const grid = readFileSync(new URL('./fixtures/liga-storefront-grid.html', import.meta.url), 'utf8');
const store = { id: 'sample', baseUrl: 'https://loja.example/' };
const item = '<div class="table-cards-row" data-variant-id="variant-one" data-set-code="cmm" data-collector-number="396" data-language="en" data-condition="NM" data-finish="normal"><div class="qty">2 unid.</div><div class="card-preco">R$ 12,50</div></div>';
it('reads item rows and retains individual price and stock instead of the grid aggregate', async () => {
  const fetcher = vi.fn(async (url) => new Response(url.searchParams.get('view') === 'ecom/itens' ? grid : item));
  const reserve = vi.fn(async () => {});
  const connector = new LigaStorefrontConnector({ fetcher, hydrateVariants: true });
  const result = await connector.fetchPage(store, null, { beforeRequest: reserve });
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(reserve).toHaveBeenCalledTimes(3);
  const offers = connector.normalize(result.listings[0], store);
  expect(offers[0]).toMatchObject({ priceCents: 1250, quantity: 2, availability: 'in_stock', setCode: 'cmm', finish: 'nonfoil' });
});
it('does not invent stock on an unexpected item page', () => {
  expect(parseLigaStorefrontItem('<html>unexpected</html>', { sourceUrl: store.baseUrl + '?view=ecom/item&card=1' }, store.baseUrl)).toEqual([]);
});
it('keeps the verified product link when a row links to a different card', () => {
  const sourceUrl = store.baseUrl + '?view=ecom/item&card=1';
  const body = item.replace('</div></div>', '</div><a href="/?view=ecom/item&card=2">Other card</a></div>');
  expect(parseLigaStorefrontItem(body, { sourceUrl }, sourceUrl)).toMatchObject([{ sourceUrl }]);
});
it('stops on a challenge and records diagnostic headers', async () => {
  const fetcher = vi.fn(async (url) => url.searchParams.get('view') === 'ecom/itens' ? new Response(grid) :
    new Response('Forbidden', { status: 403, headers: { 'cf-mitigated': 'challenge', 'cf-ray': 'example-ray' } }));
  const connector = new LigaStorefrontConnector({ fetcher, hydrateVariants: true });
  await expect(connector.fetchPage(store)).rejects.toMatchObject({ blocked: true, diagnostic: { cfRay: 'example-ray', cfMitigated: 'challenge' } });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

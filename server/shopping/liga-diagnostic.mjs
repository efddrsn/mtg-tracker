// Bounded read-only sample. No cookies, proxy, fingerprint changes or challenge retries.
import { setTimeout as sleep } from 'node:timers/promises';
import { LigaStorefrontConnector } from './liga-storefront.mjs';
const stores = [
  ['cardtutor','https://www.cardtutor.com.br/'],
  ['moxvault','https://www.moxvault.com.br/'],
  ['epicone','https://www.epicone.com.br/'],
  ['bazar-bagda','https://www.bazardebagda.com.br/'],
  ['bolsa-infinito','https://loja.bolsadoinfinito.com.br/'],
];
const selected = process.argv.slice(2);
for (const [id, baseUrl] of stores.filter(([id]) => !selected.length || selected.includes(id))) {
  const store = { id, baseUrl, crawlPolicy: { pageSize: 1 } };
  let requests = 0;
  const start = Date.now();
  try {
    const connector = new LigaStorefrontConnector({ hydrateVariants: true });
    const page = await connector.fetchPage(store, null, { beforeRequest: async () => {
      if (++requests > 4) throw new Error('Sample request budget exceeded');
      if (requests > 1) await sleep(3000);
    } });
    const offers = page.listings.flatMap(raw => connector.normalize(raw, store));
    const verified = offers.filter(o => o.priceCents > 0 && Number.isSafeInteger(o.quantity) && o.quantity > 0 && o.availability === 'in_stock');
    console.log(JSON.stringify({ id, status: page.completenessSignals.valid && verified.length ? 'verified_sample' : 'inconclusive',
      requests, elapsedMs: Date.now()-start, signals: page.completenessSignals, listings: page.listings.length, verified: verified.slice(0,5) }));
  } catch (error) {
    console.log(JSON.stringify({ id, status: error.blocked ? 'blocked' : 'inconclusive', requests, elapsedMs: Date.now()-start,
      httpStatus: error.status ?? null, diagnostic: error.diagnostic ?? null, error: error.message }));
  }
}

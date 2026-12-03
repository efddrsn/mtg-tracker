import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openCatalog } from './catalog.mjs';
import { runCatalogCrawl, runDueCatalogCrawls } from './catalog-crawl.mjs';
import { importScryfallCatalog } from './catalog-scryfall.mjs';
import { LigaStorefrontConnector } from './liga-storefront.mjs';

const dayMs = 86_400_000;
const card = { id: 'printing-en', oracle_id: 'oracle-sol-ring', object: 'card', name: 'Sol Ring', set: 'cmm',
  set_name: 'Commander Masters', collector_number: '396', lang: 'en', games: ['paper'],
  image_uris: { normal: 'https://cards.scryfall.io/normal/example.jpg' } };
const localCard = { ...card, id: 'printing-pt', printed_name: 'Anel Solar', lang: 'pt' };
const alternative = { ...card, id: 'printing-alt', collector_number: '785' };
const offer = (key, options = {}) => ({ sourceOfferKey: key, rawName: 'Anel Solar', setCode: 'cmm',
  collectorNumber: '396', language: 'en', priceCents: 999, quantity: 2, condition: 'nm',
  finish: 'nonfoil', currency: 'BRL', availability: 'in_stock', sourceUrl: '/?view=ecom/item&refid=sol-ring', ...options });
const page = (listings, nextCursor = null, reportedTotal = listings.length) => ({ listings, nextCursor,
  reportedTotal, actualPageSize: listings.length, completenessSignals: { valid: true, terminal: nextCursor == null,
    countComparable: true, explicitEmpty: listings.length === 0 }, responseStatus: 200, responseBytes: 321, responseMs: 12 });
const connector = (...pages) => ({ platform: 'liga-storefront', fetchPage: vi.fn(async (_, cursor) => {
  const entry = pages[cursor ?? 0];
  if (entry instanceof Error) throw entry;
  return entry;
}), normalize: (entry) => [entry] });

describe('catalog persistence and synchronization', () => {
  let temp;
  let path;
  let catalog;
  let time;
  let options;
  beforeEach(() => {
    temp = mkdtempSync(join(tmpdir(), 'mtg-shopping-catalog-'));
    path = join(temp, 'test.sqlite');
    time = Date.parse('2026-11-28T10:00:00Z');
    catalog = openCatalog(path, { now: () => time });
    catalog.upsertStore({ id: 'shop', name: 'Minha Loja', baseUrl: 'https://store.example/' });
    options = { wait: async (ms) => { time += ms; }, now: () => time };
  });
  afterEach(() => {
    catalog.close();
    rmSync(temp, { recursive: true, force: true });
  });

  it('requires a real sample and publishes atomically after exhausting all pages', async () => {
    await expect(runCatalogCrawl(catalog, connector(page([offer('old')])), 'shop', { ...options, type: 'full' }))
      .rejects.toThrow(/amostra/);
    const many = connector(...Array.from({ length: 6 }, (_, index) =>
      page([offer(`offer-${index}`)], index < 5 ? index + 1 : null, 6)));
    const sample = await runCatalogCrawl(catalog, many, 'shop', options);
    expect(sample).toMatchObject({ status: 'complete', pages: 3, requests: 3, bytes: 963 });
    expect(catalog.searchOffers([{ name: 'Anel Solar' }])).toEqual([]);
    expect(catalog.listDueStores().map(({ id }) => id)).toEqual(['shop']);
    const [run] = await runDueCatalogCrawls(catalog, new Map([[many.platform, many]]), options);
    expect(run).toMatchObject({ status: 'complete', pages: 6, uniqueCount: 6,
      checkpoint: { terminal: true }, metrics: { latencyP95Ms: 12, observations: 6 } });
    expect(catalog.listDueStores()).toEqual([]);
    catalog.close();
    catalog = openCatalog(path, { now: () => time });
    expect(catalog.searchOffers([{ name: 'Anel Solar' }])).toHaveLength(6);
    expect(catalog.searchOffers([{ name: 'Anel Solar' }], { storeIds: ['other'] })).toEqual([]);
    expect(catalog.searchOffers([{ name: 'Anel Solar' }], { storeIds: [] })).toEqual([]);
    time += dayMs * 2;
    expect(catalog.searchOffers([{ name: 'Anel Solar' }])[0].freshness).toBe('stale');
  });

  it('records only changes and deduplicates publishing a retried run', async () => {
    const runFull = (value) => runCatalogCrawl(catalog, connector(page([value])), 'shop', { ...options, type: 'full' });
    await runCatalogCrawl(catalog, connector(page([offer('a')])), 'shop', options);
    await runFull(offer('a'));
    await runFull(offer('a'));
    const changed = await runFull(offer('a', { priceCents: 1111 }));
    expect(catalog.finishCrawl(changed.id, { status: 'complete' })).toEqual(changed);
    const [stored] = catalog.searchOffers([{ name: 'Anel Solar' }]);
    expect(stored).toMatchObject({ priceCents: 1111, sourceUrl: 'https://store.example/?view=ecom/item&refid=sol-ring' });
    expect(catalog.getOfferHistory(stored.id).map(({ priceCents }) => priceCents)).toEqual([999, 1111]);
  });

  it('preserves a valid generation through error and empty results, then confirms an absence twice', async () => {
    const initial = connector(page([offer('a'), offer('b'), offer('c')]));
    const full = (source) => runCatalogCrawl(catalog, source, 'shop', { ...options, type: 'full' });
    await runCatalogCrawl(catalog, initial, 'shop', options);
    await full(initial);
    const status = (...params) => connector(...params);
    const failure = Object.assign(new Error('404'), { status: 404 });
    expect((await full(status(page([offer('a')], 1, 3), failure))).status).toBe('partial');
    expect((await full(status(page([])))).status).toBe('failed');
    expect(catalog.searchOffers([{ name: 'Anel Solar' }]).every((item) => item.availability === 'in_stock')).toBe(true);
    const shortened = status(page([offer('a'), offer('b')]));
    await full(shortened);
    expect(catalog.searchOffers([{ name: 'Anel Solar' }]).find((item) => item.sourceOfferKey === 'c'))
      .toMatchObject({ availability: 'in_stock', freshness: 'suspect_missing' });
    await full(shortened);
    expect(catalog.searchOffers([{ name: 'Anel Solar' }]).find((item) => item.sourceOfferKey === 'c'))
      .toMatchObject({ availability: 'out_of_stock', quantity: 0 });
  });

  it('detects blocks and pauses on retry-after without automatic repeats', async () => {
    const limited = connector(Object.assign(new Error('slow'), { status: 429, retryAfterMs: 90_000 }));
    const paused = await runCatalogCrawl(catalog, limited, 'shop', options);
    expect(paused).toMatchObject({ status: 'paused', requests: 1, metrics: { statusCounts: { 429: 1 } } });
    expect(Date.parse(catalog.getStore('shop').pauseUntil)).toBe(time + 90_000);
    await expect(runCatalogCrawl(catalog, limited, 'shop', options)).rejects.toThrow(/pausada/);
    time += 90_000;
    const challenged = connector(Object.assign(new Error('challenge'), { blocked: true, status: 200 }));
    expect(await runCatalogCrawl(catalog, challenged, 'shop', options)).toMatchObject({ status: 'blocked', requests: 1 });
    await expect(runCatalogCrawl(catalog, challenged, 'shop', options)).rejects.toThrow(/bloqueada/);
    expect(catalog.resumeStore('shop').accessStatus).toBe('unverified');
  });

  it('applies the durable aggregate request budget to redirects', async () => {
    const storefront = new LigaStorefrontConnector({ fetcher: vi.fn(async () => new Response(null, {
      status: 301, headers: { Location: 'https://www.store.example/?view=ecom/itens&tcg=1&txt_estoque=1&txt_limit=120&page=1' },
    })) });
    const result = await runCatalogCrawl(catalog, storefront, 'shop', { ...options, aggregateDailyLimit: 1 });
    expect(result).toMatchObject({ status: 'paused', requests: 1, pages: 0 });
    expect(storefront.fetcher).toHaveBeenCalledTimes(1);
  });

  it('detects a repeated page and keeps active generations isolated', async () => {
    const initial = catalog.beginCrawl('shop', 'probe', true, 'test');
    const other = openCatalog(path, { now: () => time });
    try {
      expect(() => other.beginCrawl('shop', 'probe', true, 'test')).toThrow(/ativa/);
      time += 6 * 60_000;
      const loop = connector(page([offer('a')], 1, 3), page([offer('a')], 2, 3));
      const result = await runCatalogCrawl(other, loop, 'shop', options);
      expect(result).toMatchObject({ status: 'partial', pages: 1, requests: 2 });
      expect(result.errors).toContain('A paginação repetiu uma página ou o próximo cursor.');
      expect(catalog.getCrawlRun(initial.id)).toMatchObject({ status: 'partial', pages: 0 });
    } finally {
      other.close();
    }
  });

  it('matches exact printings, preserves ambiguous variants, and respects explicit filters', async () => {
    catalog.putCards([card, localCard, alternative]);
    expect(catalog.resolveCards('Sol Ring')).toMatchObject({ status: 'resolved', card: { scryfallId: null, oracleId: card.oracle_id } });
    expect(catalog.resolveCards('Sol Ring', { setCode: 'cmm' }).status).toBe('ambiguous');
    expect(catalog.resolveCards('Anel Solar')).toMatchObject({ status: 'resolved', card: { scryfallId: localCard.id } });
    const ambiguous = offer('unknown-print', { rawName: 'Sol Ring', collectorNumber: null });
    const source = connector(page([offer('cmm-en'), ambiguous]));
    await runCatalogCrawl(catalog, source, 'shop', options);
    await runCatalogCrawl(catalog, source, 'shop', { ...options, type: 'full' });
    expect(catalog.searchOffers([{ name: 'Sol Ring', oracleId: card.oracle_id }])).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceOfferKey: 'cmm-en', scryfallId: card.id, imageUrl: card.image_uris.normal, matchStatus: 'matched' }),
      expect.objectContaining({ sourceOfferKey: 'unknown-print', scryfallId: null, imageUrl: null, matchStatus: 'ambiguous' }),
    ]));
    expect(catalog.searchOffers([{ name: 'Anel Solar', filters: { language: 'pt' } }])).toEqual([]);
    expect(catalog.searchOffers([{ name: 'Sol Ring', scryfallId: card.id }])).toHaveLength(1);
  });

  it('keeps aggregate fixture data diagnostic when variant pricing is insufficient', async () => {
    const body = readFileSync(new URL('./fixtures/liga-storefront-grid.html', import.meta.url));
    const storefront = new LigaStorefrontConnector({ fetcher: async () => new Response(body) });
    const sample = await runCatalogCrawl(catalog, storefront, 'shop', options);
    expect(['failed', 'partial']).toContain(sample.status);
    expect(catalog.listDueStores()).toEqual([]);
    expect(catalog.searchOffers([{ name: 'Anel Solar' }])).toEqual([]);
  });

  it('streams gzipped Scryfall JSONL and retains the imported generation if the next archive is truncated', async () => {
    const archive = gzipSync([card, { ...localCard, games: ['arena'] }].map((value) => JSON.stringify(value)).join('\n'));
    const fetcher = (version, body) => vi.fn(async (url) => String(url).includes('api.scryfall.com')
      ? Response.json({ type: 'all_cards', updated_at: version, jsonl_download_uri: 'https://data.scryfall.io/test.jsonl.gz' })
      : new Response(body));
    const version = new Date(time).toISOString();
    const valid = fetcher(version, archive);
    expect(await importScryfallCatalog(catalog, { fetcher: valid, minimumCards: 1 })).toMatchObject({ status: 'complete', count: 1 });
    expect(await importScryfallCatalog(catalog, { fetcher: valid, minimumCards: 1 })).toMatchObject({ status: 'unchanged' });
    expect(valid).toHaveBeenCalledTimes(3);
    const corrupt = fetcher(new Date(time + dayMs).toISOString(), archive.subarray(0, archive.length - 7));
    await expect(importScryfallCatalog(catalog, { fetcher: corrupt, minimumCards: 1 })).rejects.toThrow();
    expect(catalog.resolveCards('Sol Ring').card.scryfallId).toBe(card.id);
    expect(catalog.resolveCards('Anel Solar').status).toBe('unmatched');
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { importMerchantOffers } from './catalog-export.mjs';
import { openCatalog } from './catalog.mjs';

const now = () => Date.parse('2026-11-29T14:00:00Z');
const header = ['sku', 'nome', 'edicao', 'numero', 'idioma', 'condicao', 'acabamento',
  'preco_brl', 'quantidade', 'url', 'verificado_em'];
const defaultOffer = { sku: 'A-001', nome: 'Anel Solar', edicao: 'cmm', numero: '396', idioma: 'EN',
  condicao: 'NM', acabamento: 'normal', preco_brl: 'R$ 1.234,56', quantidade: '2',
  url: 'https://www.retail.example/?view=ecom/item&refid=1', verificado_em: '2026-11-29T08:00:00-03:00' };

function sheet(offers, delimiter = ',') {
  const value = (cell) => cell.includes(delimiter) || /[\r\n"]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
  return Buffer.from('\uFEFF' + [header, ...offers.map((offer) => header.map((key) => ({ ...defaultOffer, ...offer })[key]))]
    .map((row) => row.map(value).join(delimiter)).join('\r\n'));
}

describe('authorized merchant offer export', () => {
  let catalog;
  beforeEach(() => {
    catalog = openCatalog(':memory:', { now });
    catalog.upsertStore({ id: 'retail', name: 'Loja autorizada', baseUrl: 'https://retail.example/' });
  });
  afterEach(() => catalog.close());

  const offersNamed = (catalog, name = defaultOffer.nome) => catalog.searchOffers([{ name }]);

  it('validates a quoted CSV with UTF-8 BOM, source metadata and exact stock', () => {
    const name = 'Teferi, "Mago"';
    const bytes = sheet([{ nome: 'Teferi,\n"Mago"' }, { sku: 'B-2', quantidade: '0' }]);
    expect(importMerchantOffers(catalog, 'retail', bytes, { dryRun: true, now })).toMatchObject({
      status: 'complete', source: 'merchant_export', dryRun: true, requests: 0,
      metrics: { inStock: 1, outOfStock: 1, wouldWrite: 2, written: 0, observations: 0 },
    });
    expect(offersNamed(catalog, name)).toEqual([]);
    expect(catalog.getStore('retail').lastOfferImportAt).toBeNull();
    expect(importMerchantOffers(catalog, 'retail', bytes, { now })).toMatchObject({ metrics: { written: 2, observations: 2 } });
    expect(offersNamed(catalog, name)).toMatchObject([{ source: 'merchant_export', priceCents: 123456, quantity: 2,
      lastVerifiedAt: '2026-11-29T11:00:00.000Z', sourceUrl: defaultOffer.url, freshness: 'fresh', finish: 'nonfoil' }]);
    expect(offersNamed(catalog)).toMatchObject([{ availability: 'out_of_stock', quantity: 0 }]);
    expect(catalog.getStore('retail')).toMatchObject({ accessStatus: 'unverified', lastSuccessAt: null,
      lastOfferImportAt: '2026-11-29T14:00:00.000Z' });
  });

  it('supports TSV and semicolon CSV, keeps observations idempotent and only updates included SKUs', () => {
    const initial = sheet([{ }, { sku: 'B-2' }], '\t');
    importMerchantOffers(catalog, 'retail', initial, { now });
    expect(importMerchantOffers(catalog, 'retail', initial, { now })).toMatchObject({ metrics: { observations: 0, written: 0, unchanged: 2 } });
    const [first] = offersNamed(catalog).filter(({ sourceCardId }) => sourceCardId === defaultOffer.sku);
    const updated = sheet([{ preco_brl: '12,41', quantidade: '1', verificado_em: '2026-11-29T13:00:00Z' }], ';');
    expect(importMerchantOffers(catalog, 'retail', updated, { now })).toMatchObject({ metrics: { observations: 1, written: 1 } });
    expect(offersNamed(catalog)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first.id, priceCents: 1241, quantity: 1 }),
      expect.objectContaining({ sourceCardId: 'B-2', quantity: 2 }),
    ]));
    expect(importMerchantOffers(catalog, 'retail', initial, { now })).toMatchObject({ metrics: { observations: 0, older: 1, unchanged: 1 } });
    expect(catalog.getOfferHistory(first.id).map((entry) => entry.quantity)).toEqual([2, 1]);
  });

  it('rejects invalid rows and duplicate SKUs before writing any records', () => {
    expect(() => importMerchantOffers(catalog, 'retail', sheet([{ }, { quantidade: '3' }]), { now })).toThrow(/SKU duplicado/);
    expect(() => importMerchantOffers(catalog, 'retail', sheet([{ }, { sku: 'B-2', quantidade: '' }]), { now })).toThrow(/quantidade/);
    expect(() => importMerchantOffers(catalog, 'retail', sheet([{ url: 'https://other.example/product/demo' }]), { now })).toThrow(/url/);
    expect(() => importMerchantOffers(catalog, 'retail', sheet([{ url: 'https://retail.example/?view=ecom/itens' }]), { now })).toThrow(/url/);
    expect(() => importMerchantOffers(catalog, 'retail', sheet([{ verificado_em: '2026-11-29T15:00:00Z' }]), { now })).toThrow(/futura/);
    expect(() => importMerchantOffers(catalog, 'retail', sheet([{ verificado_em: '2026-10-32T12:00:00Z' }]), { now })).toThrow(/data/);
    expect(() => importMerchantOffers(catalog, 'missing', sheet([{ }]), { now })).toThrow(/Cadastre/);
    expect(catalog.runHistory('retail')).toEqual([]);
    expect(offersNamed(catalog)).toEqual([]);
  });

  it('rolls back the entire file if a SKU changes at the same verification time', () => {
    importMerchantOffers(catalog, 'retail', sheet([{ sku: 'Z-9' }]), { now });
    const conflict = sheet([{ sku: 'A-1' }, { sku: 'Z-9', quantidade: '3' }]);
    expect(() => importMerchantOffers(catalog, 'retail', conflict, { now })).toThrow(/mesmo horário/);
    expect(() => importMerchantOffers(catalog, 'retail', conflict, { dryRun: true, now })).toThrow(/mesmo horário/);
    expect(offersNamed(catalog)).toMatchObject([{ sourceCardId: 'Z-9', quantity: 2 }]);
    expect(catalog.runHistory('retail')[0]).toMatchObject({ status: 'failed', source: 'merchant_export' });
  });

  it('retains HTTP block state and distinguishes older stock from fresh stock', () => {
    const run = catalog.beginCrawl('retail', 'probe', true, 'test');
    catalog.finishCrawl(run.id, { status: 'blocked', errors: ['HTTP 403'], metrics: {} });
    importMerchantOffers(catalog, 'retail', sheet([{ verificado_em: '2026-11-26T15:00:00Z' }]), { now });
    expect(offersNamed(catalog)).toMatchObject([{ freshness: 'stale' }]);
    expect(catalog.getStore('retail')).toMatchObject({ accessStatus: 'blocked', nextCrawlAt: null, lastCompleteRun: null });
  });

  it('serves a validated HTTP baseline without doubling inventory from the earlier export', () => {
    const bytes = sheet([{ }]);
    importMerchantOffers(catalog, 'retail', bytes, { now });
    const probe = catalog.beginCrawl('retail', 'probe', true, 'test');
    catalog.finishCrawl(probe.id, { status: 'complete', errors: [], metrics: {} });
    const full = catalog.beginCrawl('retail', 'full', false, 'test');
    catalog.stageCrawlPage(full.id, { listings: [{}] }, [{ sourceOfferKey: 'new-http-key', sourceCardId: '1',
      rawName: 'Anel Solar', rawSet: null, setCode: null, collectorNumber: null, language: null, rawLanguage: null,
      condition: null, rawCondition: null, finish: null, currency: 'BRL', priceCents: 1000, quantity: 2,
      availability: 'in_stock', sourceUrl: defaultOffer.url }], { terminal: true });
    catalog.finishCrawl(full.id, { status: 'complete', errors: [], metrics: {} });
    expect(offersNamed(catalog)).toMatchObject([{ source: 'http', sourceOfferKey: 'new-http-key', quantity: 2 }]);
    expect(() => importMerchantOffers(catalog, 'retail', bytes, { now })).toThrow(/coleta completa ativa/);
  });
});

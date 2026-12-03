import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { importMerchantOffers } from './catalog-export.mjs';
import { openCatalog } from './catalog.mjs';
import { importLigaCapture } from './liga-capture.mjs';
import { createShoppingAgent } from './agent.mjs';
import { createMockTransport } from './mock-transport.mjs';
import { createPreviewModel } from './preview-model.mjs';
import { openSessions } from './sessions.mjs';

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

function publishHttpBaseline(catalog) {
  const probe = catalog.beginCrawl('retail', 'probe', true, 'test');
  catalog.finishCrawl(probe.id, { status: 'complete', errors: [], metrics: {} });
  const full = catalog.beginCrawl('retail', 'full', false, 'test');
  catalog.stageCrawlPage(full.id, { listings: [{}] }, [{ sourceOfferKey: 'new-http-key', sourceCardId: '1',
    rawName: 'Anel Solar', rawSet: null, setCode: null, collectorNumber: null, language: null, rawLanguage: null,
    condition: null, rawCondition: null, finish: null, currency: 'BRL', priceCents: 1000, quantity: 2,
    availability: 'in_stock', sourceUrl: defaultOffer.url }], { terminal: true });
  catalog.finishCrawl(full.id, { status: 'complete', errors: [], metrics: {} });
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

  it('rejects an export when browser capture has already published the same inventory', () => {
    const html = Buffer.from(`<h1>${defaultOffer.nome}</h1>
      <div class="table-cards-row" data-variant-id="store-1">
        <div class="card-estoque">2 unid.</div><div class="card-preco">R$ 12,50</div>
      </div>`);
    const capture = { url: defaultOffer.url, name: defaultOffer.nome, observedAt: '2026-11-29T13:00:00Z', now };
    importLigaCapture(catalog, 'retail', html, capture);
    const bytes = sheet([{ preco_brl: '12,50' }]);
    expect(() => importMerchantOffers(catalog, 'retail', bytes, { dryRun: true, now })).toThrow(/identidade dos SKUs/);
    expect(() => importMerchantOffers(catalog, 'retail', bytes, { now })).toThrow(/identidade dos SKUs/);
    expect(offersNamed(catalog)).toMatchObject([{ evidenceKind: 'browser_capture', priceCents: 1250, quantity: 2 }]);
  });

  it('rejects partial HTTP publication while merchant export is authoritative', () => {
    catalog.upsertStore({ id: 'retail', name: 'Loja autorizada', baseUrl: 'https://retail.example/',
      crawlPolicy: { selectiveVerified: true, selectiveBootstrap: true } });
    importMerchantOffers(catalog, 'retail', sheet([{}]), { now });
    expect(() => catalog.beginCrawl('retail', 'selective', false, 'test')).toThrow(/identidade dos SKUs/);
    expect(offersNamed(catalog)).toMatchObject([{ evidenceKind: 'merchant_export', quantity: 2 }]);
  });

  it('serves a validated HTTP baseline without doubling inventory from the earlier export', () => {
    const bytes = sheet([{ }]);
    importMerchantOffers(catalog, 'retail', bytes, { now });
    publishHttpBaseline(catalog);
    expect(offersNamed(catalog)).toMatchObject([{ source: 'http', sourceOfferKey: 'new-http-key', quantity: 2 }]);
    expect(() => importMerchantOffers(catalog, 'retail', bytes, { now })).toThrow(/coleta completa ativa/);
  });
});

it('withholds persisted mixed offers and guards saved export plans across the HTTP transition', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mixed-catalog-'));
  const path = join(dataDir, 'catalog.sqlite');
  const items = [{ name: defaultOffer.nome }];
  const sessions = openSessions(':memory:', { now });
  const transport = createMockTransport();
  const request = (messageId, text) => ({ conversation: 'buyer', messageId, text });
  let catalog;
  try {
    catalog = openCatalog(path, { now });
    catalog.upsertStore({ id: 'retail', name: 'Loja com estoque misturado', baseUrl: 'https://retail.example/' });
    catalog.upsertStore({ id: 'other', name: 'Loja com estoque separado', baseUrl: 'https://other.example/' });
    importMerchantOffers(catalog, 'retail', sheet([{}]), { now });
    importMerchantOffers(catalog, 'other', sheet([{ url: 'https://other.example/product/card' }]), { now });

    const buyer = createShoppingAgent({ catalog, sessions, transport, model: createPreviewModel({ mode: 'live' }), now });
    await buyer.receive(request('add', '1 Anel Solar'));
    await buyer.receive(request('scope', '/lojas retail'));
    await buyer.receive(request('buy', '/comprar'));
    const savedPlan = sessions.get('buyer').plan;
    expect(savedPlan.groups[0].allocations[0].offer.source).toBe('merchant_export');
    const resend = createShoppingAgent({ catalog, sessions, transport, now, model({ messages }) {
      const last = messages.at(-1);
      if (last.role === 'tool') {
        return { role: 'assistant', content: JSON.parse(last.content).error ?? 'Plano enviado.' };
      }
      return { role: 'assistant', content: null, tool_calls: [{
        id: 'resend', type: 'function',
        function: { name: 'send_plan_summary', arguments: JSON.stringify({ plan_id: savedPlan.planId }) },
      }] };
    } });
    await expect(resend.receive(request('initial', 'Reenvie o plano.'))).resolves.toMatchObject({ reply: 'Plano enviado.' });

    const previousWriter = new DatabaseSync(path);
    try {
      // Reproduce inventory written before the source guard existed.
      previousWriter.exec(`INSERT INTO catalog_offers (id, store_id, source_offer_key, name_key, raw_name,
        price_cents, currency, quantity, availability, source_url, match_status, first_seen_at,
        last_seen_at, last_verified_at, source, evidence_kind)
        SELECT 'old-capture', store_id, 'new-http-key', name_key, raw_name, price_cents, currency,
          quantity, availability, source_url, match_status, first_seen_at, last_seen_at, last_verified_at,
          'http', 'browser_capture'
        FROM catalog_offers WHERE store_id='retail' AND source='merchant_export'`);
    } finally {
      previousWriter.close();
    }

    expect(catalog.searchOffers(items, { storeIds: ['retail'] })).toEqual([]);
    expect(catalog.searchOffers(items)).toMatchObject([{ storeId: 'other', source: 'merchant_export', quantity: 2 }]);
    const recheckMessage = 'O estoque deste plano precisa de nova verificação. Use /comprar para recalcular.';
    await expect(resend.receive(request('mixed', 'Reenvie o plano.'))).resolves.toMatchObject({ reply: recheckMessage });

    publishHttpBaseline(catalog);
    expect(catalog.searchOffers(items, { storeIds: ['retail'] })).toMatchObject([
      { evidenceKind: 'direct_http', sourceOfferKey: 'new-http-key', quantity: 2 },
    ]);
    await expect(resend.receive(request('superseded', 'Reenvie o plano.'))).resolves.toMatchObject({ reply: recheckMessage });
  } finally {
    catalog?.close();
    sessions.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

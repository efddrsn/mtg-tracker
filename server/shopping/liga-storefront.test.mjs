import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { LigaStorefrontConnector, parseLigaStorefrontPage } from './liga-storefront.mjs';

const grid = readFileSync(new URL('./fixtures/liga-storefront-grid.html', import.meta.url), 'utf8');
const variants = readFileSync(new URL('./fixtures/liga-storefront-variants.html', import.meta.url), 'utf8');
const baza = { id: 'fixture-a', baseUrl: 'https://loja-amostra-a.example/' };
const loja = { id: 'fixture-b', baseUrl: 'https://loja-amostra-b.example/' };
const route = '?view=ecom/itens&tcg=1&txt_estoque=1&page=';

describe('LigaStorefrontConnector', () => {
  it('reports actual page size and follows the observed same-store link', async () => {
    const get = vi.fn(async () => new Response(grid));
    const connector = new LigaStorefrontConnector({ fetcher: get });
    const probe = await connector.probe(baza);
    expect(probe).toMatchObject({
      actualPageSize: 2, advertisedMaxPageSize: 120, reportedTotal: 3, stockFilter: true,
      directOfferUrls: true, priceAvailable: false, quantityAvailable: false,
    });
    expect(probe.sample).toMatchObject({
      nextCursor: `${baza.baseUrl}?view=ecom/itens&tcg=1&txt_estoque=1&txt_limit=30&page=2`,
      responseStatus: 200,
      completenessSignals: { valid: true, terminal: false, countComparable: true, rangeStart: 1, rangeEnd: 2 },
    });
    const [url, options] = get.mock.calls[0];
    expect(url.searchParams.get('txt_limit')).toBe('120');
    expect(options.redirect).toBe('manual');
    expect(probe.sample.listings[0]).toMatchObject({ observedAggregatePriceCents: 427500, observedAggregateQuantity: 1 });
    expect(probe.sample.listings[1]).toMatchObject({ observedAggregatePriceCents: null, observedAggregateQuantity: null });
    expect(probe.sample.listings.flatMap((raw) => connector.normalize(raw, baza))).toMatchObject([
      { rawName: 'Mox de Opala', sourceCardId: '793', priceCents: null, quantity: null, finish: null,
        availability: 'unknown', sourceUrl: `${baza.baseUrl}?view=ecom/item&tcg=1&card=793` },
      { rawName: 'Espadas em Arados', availability: 'unknown' },
    ]);
  });

  it('preserves a second retailer and distinguishes each variant and its own evidence', async () => {
    const connector = new LigaStorefrontConnector({ fetcher: async () => new Response(variants) });
    const page = await connector.fetchPage(loja);
    expect(page.completenessSignals).toMatchObject({ valid: true, terminal: true, countComparable: true });
    const offers = connector.normalize(page.listings[0], loja);
    expect(offers).toMatchObject([
      {
        sourceVariantId: 'variant-7', sourceCardId: 'sample', setCode: 'cmm', collectorNumber: '396',
        rawSet: 'Commander Masters', language: 'en', rawLanguage: 'Inglês', condition: 'NM', finish: 'etched',
        priceCents: 3059, quantity: 2, availability: 'in_stock', sourceUrl: `${loja.baseUrl}?view=ecom/item&refid=sample#variant-7`,
        rawPriceText: 'R$ 30,59', rawStockText: '2 unid.',
      },
      { language: 'pt', condition: 'LP', finish: 'nonfoil', priceCents: null, quantity: 0, availability: 'out_of_stock' },
      { rawLanguage: 'Français', language: 'fr', priceCents: 1000, quantity: null, availability: 'unknown' },
      { language: 'ja', priceCents: 900, quantity: null, availability: 'in_stock' },
    ]);
    const updated = parseLigaStorefrontPage(variants.replace('30,59', '33,99').replace('2 unid.', '5 unid.'),
      `${loja.baseUrl}${route}1`);
    const replacement = connector.normalize(updated.listings[0], loja);
    expect(new Set(offers.map((offer) => offer.sourceOfferKey)).size).toBe(4);
    expect(replacement.map((offer) => offer.sourceOfferKey)).toEqual(offers.map((offer) => offer.sourceOfferKey));
    expect(replacement[0]).toMatchObject({ priceCents: 3399, quantity: 5 });
  });

  it('continues beyond five real next links and closes on the catalog range', async () => {
    const fetcher = vi.fn(async (url) => {
      const page = Number(url.searchParams.get('page'));
      const html = variants.replace('1-1 de <b>1</b>', `${page}-${page} de <b>6</b>`)
        .replace('refid=sample', `refid=sample-${page}`)
        .replace('</td></tr>', `</td>${page < 6 ? `<td><a class="ecomresp-paginacao" href="${route}${page + 1}">&gt;</a></td>` : ''}</tr>`);
      return new Response(html);
    });
    const connector = new LigaStorefrontConnector({ fetcher });
    let cursor = null;
    let page;
    for (let i = 1; i <= 6; i++) {
      page = await connector.fetchPage(loja, cursor);
      expect(page.completenessSignals.valid).toBe(true);
      cursor = page.nextCursor;
    }
    expect(fetcher).toHaveBeenCalledTimes(6);
    expect(cursor).toBeNull();
    expect(page.completenessSignals.terminal).toBe(true);
  });

  it('marks malformed ranges and off-store navigation as invalid', () => {
    const html = grid.replaceAll('./?view=ecom/itens', 'https://unrelated.example/?view=ecom/itens');
    const parsed = parseLigaStorefrontPage(html, `${baza.baseUrl}${route}1`);
    expect(parsed.nextCursor).toBeNull();
    expect(parsed.completenessSignals).toMatchObject({ valid: false, terminal: false });
    expect(parsed.completenessSignals.errors).toContain('invalid_next_link');
    const wrongCount = parseLigaStorefrontPage(variants.replace('1-1 de <b>1</b>', '1-2 de <b>2</b>'),
      `${loja.baseUrl}${route}1`);
    expect(wrongCount.completenessSignals).toMatchObject({ valid: false, countComparable: false });
  });

  it('separates a storefront-empty signal from an unexpected empty response', () => {
    const html = '<div class="cards"><p>Nenhum card encontrado.</p></div>';
    expect(parseLigaStorefrontPage(html, `${loja.baseUrl}${route}1`).completenessSignals)
      .toMatchObject({ explicitEmpty: true, valid: true, terminal: true });
    expect(parseLigaStorefrontPage(html, `${loja.baseUrl}${route}2`).completenessSignals.valid)
      .toBe(false);
    expect(parseLigaStorefrontPage('<body>Temporariamente indisponível</body>', `${loja.baseUrl}${route}1`)
      .completenessSignals.valid).toBe(false);
  });

  it.each([
    ['forbidden', 403, undefined, 'Forbidden', true, null],
    ['challenge header', 200, { 'cf-mitigated': 'challenge' }, 'Checking', true, null],
    ['challenge markup', 200, undefined, '<html><title>Just a moment...</title></html>', true, null],
    ['rate limit', 429, { 'retry-after': '60' }, 'Too many requests', false, 60000],
  ])('exposes %s in one request', async (_case, status, headers, body, blocked, retryAfterMs) => {
    const fetcher = vi.fn(async () => new Response(body, { status, headers }));
    const connector = new LigaStorefrontConnector({ fetcher });
    await expect(connector.fetchPage(loja)).rejects.toMatchObject({ status, blocked, retryAfterMs });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('only follows approved catalog redirects and only for the same page', async () => {
    const fetcher = vi.fn(async () => new Response(null, {
      status: 302, headers: { location: `https://unrelated.example/${route}1` },
    }));
    const connector = new LigaStorefrontConnector({ fetcher });
    await expect(connector.fetchPage(loja)).rejects.toThrow('outside the requested catalog');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

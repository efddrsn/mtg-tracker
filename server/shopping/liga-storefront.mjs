import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { loadBuffer } from 'cheerio';

const PLATFORM = 'liga-storefront';
const MAX_BODY_BYTES = 8_000_000;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const BLOCKED = new Set([401, 403, 451]);
const VARIANT_SELECTOR = '.table-cards-row, [data-variant-id]';
const PRODUCT_PARAMETERS = new Set(['view', 'tcg', 'card', 'refid']);
const PRODUCT_QUERY_PREFIX = 'product:';
const languages = new Map([
  ['en', 'en'], ['ingles', 'en'], ['english', 'en'],
  ['pt', 'pt'], ['portugues', 'pt'], ['portuguese', 'pt'],
  ['es', 'es'], ['espanhol', 'es'], ['espanol', 'es'], ['spanish', 'es'],
  ['fr', 'fr'], ['frances', 'fr'], ['francais', 'fr'], ['french', 'fr'],
  ['de', 'de'], ['alemao', 'de'], ['deutsch', 'de'], ['german', 'de'],
  ['it', 'it'], ['italiano', 'it'], ['italian', 'it'],
  ['ja', 'ja'], ['japones', 'ja'], ['japanese', 'ja'],
  ['ko', 'ko'], ['coreano', 'ko'], ['korean', 'ko'],
  ['ru', 'ru'], ['russo', 'ru'], ['russian', 'ru'],
  ['zhs', 'zhs'], ['chines simplificado', 'zhs'],
  ['zht', 'zht'], ['chines tradicional', 'zht'],
]);
const conditions = new Map([
  ['nm', 'NM'], ['near mint', 'NM'], ['nova', 'NM'],
  ['sp', 'SP'], ['slightly played', 'SP'],
  ['lp', 'LP'], ['lightly played', 'LP'],
  ['mp', 'MP'], ['moderately played', 'MP'],
  ['hp', 'HP'], ['heavily played', 'HP'],
  ['dmg', 'DMG'], ['damaged', 'DMG'], ['danificada', 'DMG'],
]);

function clean(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim() || null;
}

function folded(value) {
  return clean(value)?.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase() ?? null;
}

function retailerUrl(value, base) {
  if (!value) return null;
  try {
    const url = new URL(value, base);
    if (url.protocol !== 'https:' || url.port || url.username || url.password
      || isIP(url.hostname) || !/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i.test(url.hostname)) return null;
    const originalHost = base.hostname.replace(/^www\./, '');
    const host = url.hostname.replace(/^www\./, '');
    if (host === originalHost || originalHost === 'epicgame.com.br' && host === 'epicone.com.br') {
      return url;
    }
  } catch {
    return null;
  }
  return null;
}

function initialUrl(store) {
  const base = new URL(store.baseUrl);
  const url = retailerUrl(base.href, base);
  if (!url) throw new Error('Expected a public HTTPS storefront URL');
  const size = store.crawlPolicy?.pageSize ?? 120;
  if (!Number.isInteger(size) || size < 1 || size > 160) throw new Error('Invalid requested storefront page size');
  url.hash = '';
  url.search = new URLSearchParams({
    view: 'ecom/itens', tcg: '1', txt_estoque: '1', txt_limit: String(size), page: '1',
  }).toString();
  return url;
}

function catalogUrl(value, base) {
  const url = retailerUrl(value, base);
  if (!url || url.pathname !== base.pathname || url.searchParams.get('view') !== 'ecom/itens'
    || url.searchParams.get('tcg') !== '1' || url.searchParams.get('txt_estoque') !== '1'
    || url.searchParams.get('busca') !== base.searchParams.get('busca')) return null;
  url.hash = '';
  return url;
}

function offerUrl(value, base) {
  const url = retailerUrl(value, base);
  return url?.searchParams.get('view') === 'ecom/item' ? url : null;
}

function productIdentity(url) {
  return url?.searchParams.get('card') ?? url?.searchParams.get('refid');
}

function exactProductUrl(value, base) {
  const url = offerUrl(value, base);
  const identity = productIdentity(url);
  if (!identity || identity.length > 180 || url.pathname !== '/') return null;
  const keys = [...url.searchParams.keys()];
  if (keys.some(key => !PRODUCT_PARAMETERS.has(key)) || new Set(keys).size !== keys.length
    || (url.searchParams.has('tcg') && url.searchParams.get('tcg') !== '1')) return null;
  url.searchParams.sort();
  return url;
}

export function knownLigaProduct(store, offer) {
  if (offer.storeId !== store.id || !['browser_capture', 'direct_http'].includes(offer.evidenceKind)
    || !clean(offer.sourceCardId) || !clean(offer.rawName)) return null;
  const url = exactProductUrl(offer.sourceUrl, new URL(store.baseUrl));
  if (!url) return null;
  url.hash = '';
  return { key: offer.sourceCardId, query: PRODUCT_QUERY_PREFIX + JSON.stringify({
    url: url.href, name: offer.rawName, sourceCardId: offer.sourceCardId,
  }) };
}

function numeric(value) {
  const text = clean(value);
  if (!text || !/^(?:[0-9]+|[0-9]{1,3}(?:[.,][0-9]{3})+)$/.test(text)) return null;
  const number = Number(text.replace(/[.,]/g, ''));
  return Number.isSafeInteger(number) ? number : null;
}

function quantityIn(value) {
  return numeric(/^([\d.,]+)(?:\s*un(?:id(?:ades?)?)?\.?)?$/i.exec(clean(value) ?? '')?.[1]);
}

function priceIn(value) {
  const match = /^R\$\s*([\d.]+),([\d]{2})$/i.exec(clean(value) ?? '');
  if (!match) return null;
  const whole = numeric(match[1]);
  const cents = whole === null ? -1 : whole * 100 + Number(match[2]);
  return Number.isSafeInteger(cents) && cents >= 0 ? cents : null;
}

function contentsWithoutLabels(node) {
  const copy = node.clone();
  copy.find('.title-mobile, .tooltip, del, s, .old-price, .reference-price, [data-price-kind="reference"]').remove();
  return clean(copy.text());
}

function variantFinish(raw) {
  const value = folded(raw);
  if (/\betched\b/.test(value)) return 'etched';
  if (/^(?:normal|non[- ]?foil|nao foil)$/.test(value)) return 'nonfoil';
  return /\bfoil\b/.test(value) ? 'foil' : null;
}

function readVariant($, el, parent) {
  const row = $(el);
  const edition = row.find('img.icon-edicao').first();
  const rawLanguage = clean(row.attr('data-language') ?? row.find('img[src*="/bandeiras/"], img[src*="/flags/"]').first().attr('alt'));
  const rawCondition = clean(row.attr('data-condition') ?? contentsWithoutLabels(row.find('.quality').first()));
  const rawFinish = clean(row.attr('data-finish') ?? contentsWithoutLabels(row.find('.card-extras span').first()));
  const quantityText = row.find('.qty, .stock, .card-estoque').first();
  const stockText = quantityText.length
    ? contentsWithoutLabels(quantityText)
    : contentsWithoutLabels(row.find('.title-mobile').filter((_, node) => folded($(node).text()) === 'estoque').first().parent());
  const quantity = quantityIn(stockText);
  const status = folded(row.attr('data-availability') ?? contentsWithoutLabels(row.find('.availability').first()) ?? stockText);
  const soldOut = ['out_of_stock', 'esgotado', 'indisponivel', 'sem estoque'].includes(status);
  const inStock = ['in_stock', 'disponivel', 'em estoque'].includes(status);
  const conflicting = soldOut && quantity > 0 || inStock && quantity === 0;
  const price = contentsWithoutLabels(row.find('.card-preco, .price .align-price').first());
  const linked = row.find('a[href]').toArray()
    .map((link) => offerUrl($(link).attr('href'), parent.sourceUrl))
    .find((link) => link && productIdentity(link) && productIdentity(link) === productIdentity(parent.sourceUrl));
  return {
    sourceVariantId: clean(row.attr('data-variant-id') ?? row.attr('data-offer-id')),
    sourceUrl: linked?.href ?? parent.sourceUrl.href,
    rawSet: clean(row.attr('data-set') ?? edition.attr('title')),
    setCode: clean(row.attr('data-set-code') ?? edition.attr('data-set-code'))?.toLowerCase() ?? null,
    collectorNumber: clean(row.attr('data-collector-number')),
    rawLanguage,
    language: languages.get(folded(rawLanguage)) ?? null,
    rawCondition,
    condition: conditions.get(folded(rawCondition)) ?? null,
    rawFinish,
    finish: variantFinish(rawFinish),
    rawPriceText: price,
    rawStockText: stockText,
    priceCents: priceIn(price),
    quantity: conflicting ? null : quantity,
    availability: conflicting ? 'unknown' : (soldOut || quantity === 0) ? 'out_of_stock'
      : (inStock || quantity > 0) ? 'in_stock' : 'unknown',
  };
}

function readListing($, element, base) {
  const item = $(element);
  const title = item.find('.card-desc .title a[href]').first();
  const sourceUrl = offerUrl(title.attr('href'), base);
  const rawName = clean(title.text());
  if (!rawName || !sourceUrl) return null;
  const sourceCardId = clean(item.attr('data-card-id')
    ?? sourceUrl.searchParams.get('card') ?? sourceUrl.searchParams.get('refid'));
  const variants = item.find(VARIANT_SELECTOR).filter((_, row) => {
    // A wrapper may carry the ID around the actual row. Only read the outer
    // matched element so the same inventory row is never counted twice.
    return !$(row).parentsUntil(element, VARIANT_SELECTOR).length;
  }).toArray().map((row) => readVariant($, row, { sourceUrl }));
  return {
    rawName, sourceUrl: sourceUrl.href, sourceCardId, variants,
    observedAggregatePriceCents: priceIn(contentsWithoutLabels(item.find('.card-desc .price .align-price').first())),
    observedAggregateQuantity: quantityIn(contentsWithoutLabels(item.find('.card-desc .qty').first())),
  };
}

function pagination($, url, itemCount) {
  const range = $('.ecomresp-tab .textoMaior').toArray().map((node) => clean($(node).text()))
    .map((label) => /^(\d[\d.,]*)\s*[-–]\s*(\d[\d.,]*)\s+de\s+(\d[\d.,]*)$/i.exec(label ?? ''))
    .filter(Boolean)
    .map((match) => match.slice(1).map(numeric));
  const [start, end, total] = range[0] ?? [];
  const countsMatch = range.length > 0 && [start, end, total].every((value) => value !== null)
    && range.every((entry) => entry[0] === start && entry[1] === end && entry[2] === total)
    && start > 0 && end >= start && end <= total && end - start + 1 === itemCount;
  const controls = $('a.ecomresp-paginacao, a[rel="next"]');
  const errors = [];
  const currentPage = numeric(url.searchParams.get('page')) ?? 1;
  const next = new Set();
  const candidates = new Set();
  for (const control of controls) {
    const link = $(control);
    const text = folded(link.text());
    const forward = link.is('[rel="next"]') || ['>', '›', 'seguinte', 'proxima'].includes(text);
    const href = link.attr('href');
    const target = catalogUrl(href, url);
    const page = target && numeric(target.searchParams.get('page'));
    if (forward && page !== currentPage + 1) errors.push('invalid_next_link');
    if (page === currentPage + 1) candidates.add(target.href);
    if (forward && page === currentPage + 1) next.add(target.href);
  }
  const possible = next.size ? next : candidates;
  if (possible.size > 1) errors.push('conflicting_next_links');
  const nextCursor = possible.size === 1 ? possible.values().next().value : null;
  const explicitEmpty = !itemCount && /\b(?:nenhum(?:a)? (?:card|carta|item|produto)|nao foram encontrad[oa]s? (?:cards?|cartas?|itens|produtos?))\b/.test(folded($('.cards').text()) ?? '');
  const zeroRange = explicitEmpty && range.every((entry) => entry.every((value) => value === 0));
  if (range.length && !countsMatch && !zeroRange) errors.push('inconsistent_range');
  if (countsMatch && currentPage === 1 && start !== 1) errors.push('first_page_range');
  if (countsMatch && (end < total) !== Boolean(nextCursor)) errors.push('range_pagination_mismatch');
  if (!itemCount && (!explicitEmpty || currentPage !== 1 || nextCursor)) errors.push('missing_catalog_items');
  const terminal = !nextCursor && (countsMatch && end === total || explicitEmpty);
  if (!nextCursor && !terminal) errors.push('unverified_catalog_end');
  return {
    nextCursor,
    reportedTotal: countsMatch ? total : explicitEmpty ? 0 : null,
    completenessSignals: {
      valid: errors.length === 0, terminal, countComparable: countsMatch || explicitEmpty,
      errors: [...new Set(errors)], explicitEmpty,
      rangeStart: countsMatch ? start : null, rangeEnd: countsMatch ? end : null,
    },
  };
}

// Item pages expose actual variant rows, unlike many catalog grids.
export function parseLigaStorefrontItem(body, raw, url) {
  const base = new URL(url);
  const expected = offerUrl(raw?.sourceUrl, base);
  if (!expected) throw new Error('Invalid item source');
  const $ = loadBuffer(Buffer.isBuffer(body) ? body : Buffer.from(body), { encoding: { defaultEncoding: 'utf-8' } });
  const rows = $(VARIANT_SELECTOR).filter((_, row) => !$(row).parents(VARIANT_SELECTOR).length);
  return rows.toArray().map((row) => readVariant($, row, { sourceUrl: expected }));
}

function readKnownProduct(body, url, expectedName) {
  const $ = loadBuffer(body, { encoding: { defaultEncoding: 'utf-8' } });
  $('script, style, template, [hidden], [style]').filter((_, node) =>
    $(node).is('script, style, template, [hidden]')
    || /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0)\s*(?:!important\s*)?(?:;|$)/i.test($(node).attr('style') ?? '')
  ).remove();
  const names = $('h1, .card-name, .card-title, [itemprop="name"]').toArray()
    .flatMap(node => $(node).text().split(' / ')).map(folded);
  if (!names.includes(folded(expectedName))) throw new Error('A página não confirmou a identidade da carta.');
  const canonical = $('link[rel="canonical"]').attr('href');
  if (canonical && productIdentity(exactProductUrl(canonical, url)) !== productIdentity(url)) {
    throw new Error('A URL canônica aponta para outro produto.');
  }
  return $(VARIANT_SELECTOR).filter((_, row) => !$(row).parents(VARIANT_SELECTOR).length).toArray()
    .map(row => readVariant($, row, { sourceUrl: url }))
    .filter(variant => Number.isSafeInteger(variant.priceCents) && variant.priceCents > 0
      && Number.isSafeInteger(variant.quantity)
      && variant.availability === (variant.quantity > 0 ? 'in_stock' : 'out_of_stock'))
    .map(variant => {
      const link = exactProductUrl(variant.sourceUrl, url);
      return { ...variant, sourceUrl: productIdentity(link) === productIdentity(url) ? link.href : url.href };
    });
}

export function parseLigaStorefrontPage(body, url) {
  const base = new URL(url);
  const $ = loadBuffer(Buffer.isBuffer(body) ? body : Buffer.from(body), { encoding: { defaultEncoding: 'utf-8' } });
  const nodes = $('.card-item');
  const listings = nodes.toArray().map((node) => readListing($, node, base)).filter(Boolean);
  const page = pagination($, base, nodes.length);
  if (listings.length !== nodes.length) {
    page.completenessSignals.valid = false;
    page.completenessSignals.errors.push('unparsed_listings');
  }
  const sizes = $('select[name="txt_limit"] option').toArray().map((node) => numeric($(node).val())).filter((size) => size > 0);
  return {
    ...page, listings, actualPageSize: nodes.length,
    advertisedMaxPageSize: sizes.length ? Math.max(...sizes) : null,
    stockFilter: $('input[name="txt_estoque"][value="1"][checked]').length > 0,
  };
}

function retryAfterMs(header) {
  if (header === null) return null;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const time = Date.parse(header);
  return Number.isFinite(time) ? Math.max(0, time - Date.now()) : null;
}

function accessError(message, { status = null, blocked = false, retryAfter = null } = {}) {
  return Object.assign(new Error(message), { status, blocked, retryAfterMs: retryAfter });
}

async function readBody(response) {
  if (Number(response.headers.get('content-length')) > MAX_BODY_BYTES) {
    await response.body?.cancel();
    throw accessError('Storefront response exceeds 8 MB', { status: response.status });
  }
  const parts = [];
  let size = 0;
  if (response.body) {
    for await (const part of response.body) {
      size += part.length;
      if (size > MAX_BODY_BYTES) throw accessError('Storefront response exceeds 8 MB', { status: response.status });
      parts.push(part);
    }
  }
  return Buffer.concat(parts, size);
}

export class LigaStorefrontConnector {
  platform = PLATFORM;
  parserVersion = '2';
  supportsBeforeRequest = true;

  constructor({ fetcher = fetch, timeoutMs = 15_000, hydrateVariants = false, now = Date.now } = {}) {
    this.fetcher = fetcher;
    this.timeoutMs = timeoutMs;
    this.hydrateVariants = hydrateVariants;
    this.now = now;
  }

  async probe(store, options) {
    const sample = await this.fetchPage(store, null, options);
    const offers = sample.listings.flatMap((raw) => this.normalize(raw, store));
    return {
      stockFilter: sample.stockFilter,
      advertisedMaxPageSize: sample.advertisedMaxPageSize,
      actualPageSize: sample.actualPageSize,
      reportedTotal: sample.reportedTotal,
      stableSort: null,
      conditionalRequests: null,
      structuredData: null,
      directOfferUrls: offers.some((offer) => Boolean(offer.sourceUrl)),
      quantityAvailable: offers.some((offer) => offer.quantity !== null),
      priceAvailable: offers.some((offer) => offer.priceCents !== null),
      sample,
    };
  }

  async fetchPage(store, cursor, { signal, beforeRequest, timeoutMs = this.timeoutMs } = {}) {
    const base = initialUrl(store);
    let url = cursor == null || cursor === 1 ? base : catalogUrl(cursor, base);
    if (!url) throw accessError('Invalid storefront catalog cursor');
    const options = { signal, beforeRequest, timeoutMs };
    const page = await this.fetchHtml(url, (value, current) => {
      const target = catalogUrl(value, current);
      return target?.searchParams.get('page') === current.searchParams.get('page') ? target : null;
    }, options);
    const parsed = parseLigaStorefrontPage(page.body, page.url);
    let responseBytes = page.body.length;
    let responseMs = page.responseMs;
    if ((this.hydrateVariants || store.crawlPolicy?.hydrateVariants === true) && parsed.completenessSignals.valid) {
      for (const raw of parsed.listings) {
        if (raw.variants.length) continue;
        const expected = offerUrl(raw.sourceUrl, new URL(store.baseUrl));
        if (!expected) continue;
        const item = await this.fetchHtml(expected, (value, current) => {
          const target = offerUrl(value, current);
          // A redirect must keep the same observed product identifier.
          const key = expected.searchParams.has('refid') ? 'refid' : 'card';
          return target && expected.searchParams.get(key) && target.searchParams.get(key) === expected.searchParams.get(key)
            ? target : null;
        }, options);
        responseBytes += item.body.length;
        responseMs += item.responseMs;
        raw.variants = parseLigaStorefrontItem(item.body, raw, item.url);
      }
    }
    return { ...parsed, effectiveUrl: page.url.href, fetchedAt: new Date().toISOString(),
      responseStatus: page.status, responseBytes, responseMs };
  }

  async fetchSelectivePage(store, query, cursor, options = {}) {
    if (cursor != null || !query.startsWith(PRODUCT_QUERY_PREFIX)) throw new Error('Referência seletiva LigaMagic inválida.');
    const reference = JSON.parse(query.slice(PRODUCT_QUERY_PREFIX.length));
    const target = exactProductUrl(reference?.url, new URL(store.baseUrl));
    const rawName = clean(reference?.name);
    const sourceCardId = clean(reference?.sourceCardId);
    if (!target || !rawName || rawName.length > 180 || !sourceCardId || sourceCardId.length > 180) {
      throw new Error('Atualize apenas um produto já registrado da loja.');
    }
    target.hash = '';
    const item = await this.fetchHtml(target, (value, current) => {
      const next = exactProductUrl(value, current);
      return productIdentity(next) === productIdentity(target) ? next : null;
    }, { ...options, timeoutMs: Math.min(options.timeoutMs ?? this.timeoutMs, 7000) });
    let variants;
    try {
      variants = readKnownProduct(item.body, item.url, rawName);
      if (!variants.length) throw new Error('O produto não confirmou preço e quantidade explícitos.');
    } catch (error) {
      throw accessError(error.message, { status: item.status });
    }
    return {
      listings: [{ rawName, sourceCardId, sourceUrl: item.url.href, variants }],
      nextCursor: null, reportedTotal: 1, actualPageSize: 1,
      completenessSignals: { valid: true, terminal: true, countComparable: true },
      effectiveUrl: item.url.href, fetchedAt: new Date(this.now()).toISOString(),
      responseStatus: item.status, responseBytes: item.body.length, responseMs: item.responseMs,
    };
  }

  async fetchHtml(initial, redirectTarget, { signal, beforeRequest, timeoutMs = this.timeoutMs } = {}) {
    let url = initial;
    for (let redirects = 0; redirects <= 3; redirects++) {
      await beforeRequest?.(url);
      const timeout = AbortSignal.timeout(timeoutMs);
      const requestSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
      const started = performance.now();
      const response = await this.fetcher(url, {
        signal: requestSignal, redirect: 'manual',
        headers: { Accept: 'text/html,application/xhtml+xml', 'User-Agent': 'MTG-Tracker Catalog/0.1' },
      });
      if (REDIRECTS.has(response.status)) {
        const target = redirectTarget(response.headers.get('location'), url);
        await response.body?.cancel();
        if (!target) {
          throw accessError('Storefront redirected outside the requested catalog page', { status: response.status });
        }
        url = target;
        continue;
      }
      const challenged = response.headers.get('cf-mitigated') === 'challenge';
      if (!response.ok || challenged) {
        await response.body?.cancel();
        throw Object.assign(accessError(`Storefront HTTP ${response.status}`, {
          status: response.status, blocked: challenged || BLOCKED.has(response.status),
          retryAfter: retryAfterMs(response.headers.get('retry-after')),
        }), { diagnostic: { server: response.headers.get('server'), cfRay: response.headers.get('cf-ray'),
          cfMitigated: response.headers.get('cf-mitigated'), contentType: response.headers.get('content-type') } });
      }
      const body = await readBody(response);
      const challengeBody = /(?:<title[^>]*>\s*(?:just a moment|attention required|access denied)|id=["'](?:challenge-running|cf-challenge-running|challenge-form)["']|\/cdn-cgi\/challenge-platform\/)/i;
      if (challengeBody.test(body.toString('utf8'))) throw Object.assign(accessError('Storefront challenge', { status: response.status, blocked: true }), {
        diagnostic: { server: response.headers.get('server'), cfRay: response.headers.get('cf-ray'), cfMitigated: response.headers.get('cf-mitigated') },
      });
      return { body, url, status: response.status, responseMs: Math.round(performance.now() - started) };
    }
    throw accessError('Storefront redirect limit');
  }

  normalize(raw, store) {
    if (!raw || !clean(raw.rawName)) return [];
    const base = new URL(store.baseUrl);
    if (!offerUrl(raw.sourceUrl, base)) return [];
    const variants = raw.variants.length ? raw.variants : [{
      // The standard grid exposes card-level totals. A displayed total
      // does not identify the price or stock of a purchasable variant.
      sourceVariantId: null, rawSet: null, setCode: null, collectorNumber: null,
      language: null, rawLanguage: null, condition: null, rawCondition: null,
      finish: null, rawFinish: null, rawPriceText: null, rawStockText: null, priceCents: null, quantity: null,
      availability: 'unknown', sourceUrl: raw.sourceUrl,
    }];
    return variants.filter((variant) => offerUrl(variant.sourceUrl, base)).map((variant) => {
      const cardKey = raw.sourceCardId ?? folded(raw.rawName);
      const parts = raw.variants.length
        ? variant.sourceVariantId ? ['variant-id', cardKey, variant.sourceVariantId] : [
          'variant', cardKey, variant.setCode ?? folded(variant.rawSet), variant.collectorNumber,
          variant.language ?? folded(variant.rawLanguage), variant.condition ?? folded(variant.rawCondition),
          variant.finish ?? folded(variant.rawFinish),
        ]
        : ['base-listing', cardKey];
      const sourceOfferKey = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
      return {
        ...variant, sourceOfferKey, sourceCardId: raw.sourceCardId,
        rawName: raw.rawName, currency: 'BRL',
      };
    });
  }
}

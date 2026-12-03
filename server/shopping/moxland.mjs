import { load } from 'cheerio';
const origin = 'https://mox.land';
const collection = '/collections/singles-magic-the-gathering/products.json';
const vendor = 'Magic: The Gathering';
const maxBytes = 8_000_000;
const handlePattern = /^[a-z0-9][a-z0-9-]{0,200}$/;
function id(value) { return Number.isSafeInteger(value) && value > 0 ? String(value) : null; }
function finish(value) {
  const label = String(value ?? '').trim().toLowerCase();
  if (label === 'normal' || label === 'nonfoil') return 'nonfoil';
  if (label === 'foil') return 'foil';
  if (label === 'etched' || label === 'etched foil') return 'etched';
  return null;
}
function metadata(description) {
  const $ = load(String(description ?? ''));
  const fields = new Map();
  // Merchant descriptions use either list items or strong labels separated by br.
  $('strong').each((_, node) => {
    const label = $(node).text().trim().replace(/:$/, '');
    if (!['Nome original', 'Edição', 'Número de coleção'].includes(label)) return;
    let value = '';
    for (let sibling = node.next; sibling; sibling = sibling.next) {
      if (sibling.type === 'tag' && ['br', 'strong'].includes(sibling.name)) break;
      value += $(sibling).text();
    }
    value = value.trim();
    if (value && !fields.has(label)) fields.set(label, value);
  });
  const edition = fields.get('Edição') ?? '';
  const set = /\(([a-z0-9]{2,12})\)$/i.exec(edition)?.[1]?.toLowerCase() ?? null;
  const name = fields.get('Nome original') || null;
  const number = fields.get('Número de coleção') || null;
  return { rawName: name, rawSet: edition || null, setCode: set, collectorNumber: number };
}
export function normalizeMoxlandProduct(product) {
  const productId = id(product?.id);
  if (!productId || product.vendor !== vendor || !handlePattern.test(product.handle ?? '') || !Array.isArray(product.variants)) return [];
  const info = metadata(product.description);
  if (!info.rawName || !info.setCode || !info.collectorNumber) return [];
  const seen = new Set();
  const offers = [];
  for (const variant of product.variants) {
    const key = id(variant?.id);
    if (!key || seen.has(key)) throw new Error('Invalid or duplicate Shopify variant ID');
    seen.add(key);
    const price = Number.isSafeInteger(variant.price) && variant.price > 0 ? variant.price : null;
    const explicitQty = Number.isSafeInteger(variant.inventory_quantity) && variant.inventory_quantity >= 0
      ? variant.inventory_quantity : null;
    // Available alone is not an exact quantity. Do not promise backorders.
    const quantity = variant.available === false ? 0 :
      variant.available === true && variant.inventory_management === 'shopify' && variant.inventory_policy === 'deny' && explicitQty > 0
        ? explicitQty : null;
    const availability = quantity === 0 ? 'out_of_stock' : quantity > 0 ? 'in_stock' : 'unknown';
    offers.push({ ...info, sourceOfferKey: 'shopify:' + key, sourceCardId: productId,
      rawLanguage: null, language: null, rawCondition: null, condition: null, finish: finish(variant.option1),
      priceCents: price, currency: 'BRL', quantity, availability,
      sourceUrl: origin + '/products/' + product.handle + '?variant=' + key });
  }
  return offers;
}
export class MoxlandConnector {
  platform = 'moxland-shopify';
  parserVersion = '1';
  supportsBeforeRequest = true;
  allowsEmptyTerminalPage = true;
  constructor({ fetcher = fetch, now = Date.now } = {}) { this.fetcher = fetcher; this.now = now; this.index = null; }
  async json(path, options) {
    const url = new URL(path, origin);
    if (url.origin !== origin) throw new Error('Invalid Shopify source origin');
    await options.beforeRequest?.(url);
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 15000);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    const response = await this.fetcher(url, { signal, redirect: 'error', headers: { Accept: 'application/json', 'User-Agent': 'MTG-Tracker Catalog/0.1' } });
    if (!response.ok || response.headers.get('cf-mitigated') === 'challenge') {
      await response.body?.cancel();
      const retry = response.headers.get('retry-after');
      throw Object.assign(new Error('MoxLand HTTP ' + response.status), { status: response.status,
        blocked: [401,403,451].includes(response.status) || response.headers.get('cf-mitigated') === 'challenge',
        retryAfterMs: /^\d+$/.test(retry ?? '') ? Number(retry) * 1000 : null });
    }
    if (Number(response.headers.get('content-length')) > maxBytes) { await response.body?.cancel(); throw new Error('Shopify response too large'); }
    const parts = []; let size = 0;
    for await (const part of response.body ?? []) {
      size += part.length; if (size > maxBytes) throw new Error('Shopify response too large');
      parts.push(part);
    }
    return { value: JSON.parse(Buffer.concat(parts).toString('utf8')), size };
  }
  async fetchPage(store, cursor, options = {}) {
    if (new URL(store.baseUrl).origin !== origin) throw new Error('Unexpected MoxLand origin');
    const page = cursor ?? 1, limit = store.crawlPolicy?.pageSize ?? 10;
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50)
      throw new Error('Invalid Shopify pagination');
    const start = performance.now();
    const route = collection + '?limit=' + limit + '&page=' + page;
    const { value, size } = await this.json(route, options);
    if (!Array.isArray(value?.products) || value.products.length > limit) throw new Error('Unexpected collection response');
    let bytes = size;
    const listings = [];
    const handles = new Set();
    for (const summary of value.products) {
      if (!id(summary.id) || summary.vendor !== vendor || !handlePattern.test(summary.handle ?? '') || handles.has(summary.handle))
        throw new Error('Unexpected product in Magic singles collection');
      handles.add(summary.handle);
      const detail = await this.json('/products/' + summary.handle + '.js', options);
      bytes += detail.size;
      if (detail.value?.id !== summary.id || detail.value?.handle !== summary.handle || detail.value?.vendor !== vendor)
        throw new Error('Product identity changed during collection');
      const offers = normalizeMoxlandProduct(detail.value);
      if (!offers.length) throw new Error('Could not confirm Magic printing metadata for ' + summary.handle);
      listings.push({ offers });
    }
    const terminal = value.products.length < limit;
    return { listings, nextCursor: terminal ? null : page + 1, reportedTotal: null,
      actualPageSize: value.products.length, completenessSignals: { valid: true, terminal, explicitEmpty: !value.products.length, countComparable: false, errors: [] },
      effectiveUrl: origin + route, fetchedAt: new Date().toISOString(), responseStatus: 200, responseBytes: bytes, responseMs: Math.round(performance.now()-start) };
  }
  async matchingHandles(names, options) {
    const key = value => String(value ?? '').normalize('NFKD').replace(/\p{M}/gu, '').trim().toLowerCase().replace(/\s+/g, ' ');
    const wanted = new Set(names.map(key));
    if (!this.index || this.index.expires <= this.now()) {
      const index = [], seen = new Set();
      let complete = false;
      for (let page = 1; page <= 8; page++) {
        const { value } = await this.json(collection + '?limit=250&page=' + page, options);
        if (!Array.isArray(value?.products) || value.products.length > 250) throw new Error('Unexpected collection index response');
        for (const product of value.products) {
          if (!id(product.id) || product.vendor !== vendor || !handlePattern.test(product.handle ?? '') || seen.has(product.handle))
            throw new Error('Unstable or unexpected collection index');
          seen.add(product.handle);
          const info = metadata(product.body_html ?? product.description);
          if (!info.rawName) throw new Error('Unrecognized product in collection index');
          index.push({handle:product.handle, name:key(info.rawName), aliases:String(product.title ?? '').split(' / ').map(key)});
        }
        if (value.products.length < 250) { complete = true; break; }
      }
      if (!complete) throw new Error('Collection index exceeds the bounded lookup scope');
      this.index = {entries:index, expires:this.now()+10*60_000};
    }
    return this.index.entries.filter(p=>wanted.has(p.name) || p.aliases.some(a=>wanted.has(a))).map(p=>p.handle);
  }

  // A known public product handle provides an explicitly scoped observation;
  // never mark the remainder of the store missing after this operation.
  async fetchSelectivePage(store, handle, cursor, options = {}) {
    if (new URL(store.baseUrl).origin !== origin || cursor != null)
      throw new Error('Invalid MoxLand product scope');
    if (handle.startsWith('names:')) {
      const names = JSON.parse(handle.slice(6));
      if (!Array.isArray(names) || !names.length || names.length > 20 || names.some(n=>typeof n !== 'string' || !n.trim() || n.length > 180))
        throw Object.assign(new Error('Invalid MoxLand card names'), {status:422});
      const start = performance.now();
      const handles = await this.matchingHandles(names,options);
      if (handles.length > 24) throw Object.assign(new Error('Too many matching variants for a live query; use full catalog'),{status:422});
      const listings = [];
      let responseBytes = 0;
      for (const matched of handles) {
        const detail = await this.fetchSelectivePage(store,matched,null,options);
        listings.push(...detail.listings);
        responseBytes += detail.responseBytes;
      }
      return {listings,nextCursor:null,reportedTotal:listings.length,actualPageSize:listings.length,
        completenessSignals:{valid:true,terminal:true,explicitEmpty:!listings.length,countComparable:true,errors:[]},
        effectiveUrl:origin+collection,fetchedAt:new Date().toISOString(),responseStatus:200,responseBytes,responseMs:Math.round(performance.now()-start)};
    }
    if (!handlePattern.test(handle)) throw new Error('Invalid MoxLand product handle');
    const start = performance.now();
    const path = '/products/' + handle + '.js';
    const { value, size } = await this.json(path, options);
    if (value?.handle !== handle || value.vendor !== vendor) throw new Error('Product identity mismatch');
    const offers = normalizeMoxlandProduct(value);
    if (!offers.length) throw new Error('Could not confirm Magic printing metadata for ' + handle);
    return { listings: [{ offers }], nextCursor: null, reportedTotal: 1, actualPageSize: 1,
      completenessSignals: { valid: true, terminal: true, explicitEmpty: false, countComparable: true, errors: [] },
      effectiveUrl: origin + path, fetchedAt: new Date().toISOString(), responseStatus: 200,
      responseBytes: size, responseMs: Math.round(performance.now()-start) };
  }
  normalize(raw) { return raw.offers; }
}

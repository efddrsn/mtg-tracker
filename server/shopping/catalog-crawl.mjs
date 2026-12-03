import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

class CrawlStopped extends Error {
  constructor(message, status, pauseUntil = null) {
    super(message);
    this.crawlStatus = status;
    this.pauseUntil = pauseUntil;
  }
}

function sourceUrl(value, baseUrl, effectiveUrl) {
  try {
    const url = new URL(value, baseUrl);
    const storeOrigin = new URL(baseUrl).origin;
    const pageOrigin = new URL(effectiveUrl ?? baseUrl).origin;
    if ((url.origin === storeOrigin || url.origin === pageOrigin) && url.protocol === 'https:'
      && !url.username && !url.password && value) return url.href;
  } catch {
    // A listing with no verified retailer URL remains searchable but cannot be sent for purchase.
  }
  return null;
}

function validOffer(offer, store, effectiveUrl) {
  if (!offer?.sourceOfferKey || typeof offer.rawName !== 'string' || !offer.rawName.trim()) return null;
  const text = (value) => typeof value === 'string' && value.trim() ? value.trim() : null;
  const price = Number.isSafeInteger(offer.priceCents) && offer.priceCents > 0 ? offer.priceCents : null;
  const quantity = Number.isSafeInteger(offer.quantity) && offer.quantity >= 0 ? offer.quantity : null;
  const stock = ['in_stock', 'out_of_stock'].includes(offer.availability) ? offer.availability : 'unknown';
  return { sourceOfferKey: String(offer.sourceOfferKey), sourceCardId: offer.sourceCardId == null ? null : String(offer.sourceCardId),
    rawName: offer.rawName.trim(), rawSet: text(offer.rawSet), setCode: text(offer.setCode),
    collectorNumber: text(offer.collectorNumber), rawLanguage: text(offer.rawLanguage), language: text(offer.language),
    rawCondition: text(offer.rawCondition), condition: text(offer.condition), finish: text(offer.finish),
    priceCents: offer.currency === 'BRL' ? price : null, quantity, availability: quantity === 0 ? 'out_of_stock' : stock,
    sourceUrl: sourceUrl(offer.sourceUrl, store.baseUrl, effectiveUrl) };
}

function quantile(numbers, fraction) {
  return numbers[Math.ceil(numbers.length * fraction) - 1] ?? null;
}

export async function runCatalogCrawl(catalog, connector, storeId, {
  type = 'probe', dryRun = type === 'probe', query, aggregateDailyLimit = 1000,
  logger = () => {}, wait = delay, now = Date.now,
} = {}) {
  if (!['probe', 'full', 'selective'].includes(type)) throw new Error('Tipo de coleta inválido.');
  if (!Number.isSafeInteger(aggregateDailyLimit) || aggregateDailyLimit < 1) throw new Error('Orçamento diário inválido.');
  const store = catalog.getStore(storeId);
  if (!store || (connector.platform && connector.platform !== store.platform)) throw new Error('Conector incompatível com a loja.');
  if (type === 'selective' && (!query?.trim() || !connector.fetchSelectivePage)) throw new Error('Informe uma busca seletiva suportada.');
  const policy = store.crawlPolicy;
  const sampleLimit = policy.probePages ?? 3;
  const maxRequests = policy.maxRequests ?? (type === 'probe' ? sampleLimit + 2 : 500);
  const run = catalog.beginCrawl(storeId, type, dryRun, connector.parserVersion ?? '1');
  const metrics = { priced: 0, quantityKnown: 0, usable: 0, offers: 0, invalidOffers: 0, normalizedListings: 0,
    duplicates: 0, collisions: 0, maxObservedPageSize: 0, statusCounts: {}, alerts: [] };
  const errors = [];
  const latencies = [];
  const seenCursors = new Set();
  const seenPages = new Set();
  let reportedTotal = null;
  let rawCount = 0;
  let countComparable = true;
  let pages = 0;
  let cursor = null;
  let status = 'complete';
  let pauseUntil = null;

  function recordHttpStatus(code, elapsed) {
    const key = String(code ?? 'network_error');
    metrics.statusCounts[key] = (metrics.statusCounts[key] ?? 0) + 1;
    latencies.push(Math.round(elapsed));
  }

  async function requestPage(pageCursor) {
    async function reserve(target) {
      const host = new URL(target).host.replace(/^www\./, '');
      for (;;) {
        const reservation = catalog.reserveCrawlRequest(run.id, host, policy.minIntervalMs ?? 3000, maxRequests, aggregateDailyLimit);
        if (reservation.scope === 'daily') {
          const nextDay = new Date(Math.floor(now() / 86_400_000 + 1) * 86_400_000).toISOString();
          throw new CrawlStopped('Orçamento diário da coleta atingido.', 'paused', nextDay);
        }
        if (reservation.limited) throw new CrawlStopped('Orçamento de requisições da execução atingido.', 'partial');
        if (!reservation.waitMs) return;
        await wait(reservation.waitMs);
      }
    }
    for (let retry = 0; ; retry += 1) {
      if (!connector.supportsBeforeRequest) await reserve(store.baseUrl);
      const started = now();
      let response;
      let failure;
      try {
        const timeoutMs = policy.timeoutMs ?? 12_000;
        const options = connector.supportsBeforeRequest ? { beforeRequest: reserve, timeoutMs }
          : { signal: AbortSignal.timeout(timeoutMs) };
        response = type === 'selective' ? await connector.fetchSelectivePage(store, query.trim(), pageCursor, options)
          : await connector.fetchPage(store, pageCursor, options);
        const code = response.responseStatus ?? 200;
        if (code < 200 || code >= 300) {
          failure = Object.assign(new Error(`Loja respondeu HTTP ${code}.`), { status: code,
            blocked: response.completenessSignals?.blocked, retryAfterMs: response.retryAfterMs });
        }
      } catch (error) {
        if (error.crawlStatus) throw error;
        failure = error;
      }
      const latency = response?.responseMs ?? now() - started;
      recordHttpStatus(failure ? failure.status : response.responseStatus ?? 200, latency);
      if (!failure) return response;
      if (failure.blocked || [401, 403].includes(failure.status)) {
        throw new CrawlStopped('A loja bloqueou o acesso automático ou exige autenticação.', 'blocked');
      }
      if (failure.status === 429) {
        const retryAfter = Math.max(60_000, Number(failure.retryAfterMs) || 0);
        throw new CrawlStopped('A loja limitou a taxa de requisições.', 'paused', new Date(now() + retryAfter).toISOString());
      }
      const transient = !failure.status || failure.status === 408 || failure.status >= 500;
      if (!transient || retry >= 2) throw failure;
      await wait(1000 * 2 ** retry);
    }
  }

  try {
    for (;;) {
      seenCursors.add(cursor);
      const page = await requestPage(cursor);
      const signals = page.completenessSignals;
      if (!Array.isArray(page.listings) || !signals?.valid) {
        throw new Error(signals?.errors?.join(' | ') || 'A página não tem dados reconhecíveis do catálogo.');
      }
      if (!page.listings.length && !(type === 'selective' && signals.explicitEmpty && signals.terminal)
        && !(connector.allowsEmptyTerminalPage && pages > 0 && signals.explicitEmpty && signals.terminal && page.nextCursor == null)) {
        throw new Error('Página vazia inesperada; a geração anterior foi preservada.');
      }
      if (page.reportedTotal != null) {
        if (!Number.isSafeInteger(page.reportedTotal) || page.reportedTotal < 0 || (reportedTotal != null && reportedTotal !== page.reportedTotal)) {
          throw new Error('O total anunciado mudou durante a coleta.');
        }
        reportedTotal = page.reportedTotal;
      }
      countComparable &&= signals.countComparable === true;
      const offers = [];
      for (const raw of page.listings) {
        const normalized = connector.normalize(raw, store);
        const accepted = normalized.map((offer) => validOffer(offer, store, page.effectiveUrl)).filter(Boolean);
        metrics.invalidOffers += normalized.length - accepted.length;
        if (accepted.length) metrics.normalizedListings += 1;
        offers.push(...accepted);
      }
      const pageSignature = createHash('sha256').update(JSON.stringify(offers.map(({ sourceOfferKey }) => sourceOfferKey).sort())).digest('hex');
      if (seenPages.has(pageSignature) || (page.nextCursor != null && seenCursors.has(page.nextCursor))) {
        throw new Error('A paginação repetiu uma página ou o próximo cursor.');
      }
      seenPages.add(pageSignature);
      if (page.nextCursor == null && !signals.terminal) throw new Error('Fim de paginação sem indicação válida.');
      rawCount += page.listings.length;
      const terminal = page.nextCursor == null;
      const pageSize = page.actualPageSize ?? page.listings.length;
      metrics.maxObservedPageSize = Math.max(metrics.maxObservedPageSize, pageSize);
      const checkpoint = { cursor, nextCursor: page.nextCursor ?? null, pageSignature,
        effectiveUrl: page.effectiveUrl ?? null, pageSize, terminal,
        countComparable, expectedPages: reportedTotal && metrics.maxObservedPageSize && countComparable
          ? Math.ceil(reportedTotal / metrics.maxObservedPageSize) : null };
      const result = catalog.stageCrawlPage(run.id, page, offers, checkpoint);
      pages += 1;
      metrics.duplicates += result.duplicates;
      metrics.collisions += result.collisions;
      metrics.offers += offers.length;
      metrics.priced += offers.filter((offer) => offer.priceCents != null).length;
      metrics.quantityKnown += offers.filter((offer) => offer.quantity != null).length;
      metrics.usable += offers.filter((offer) => offer.availability === 'in_stock'
        && offer.priceCents != null && offer.quantity > 0 && offer.sourceUrl).length;
      logger({ event: 'catalog_page', runId: run.id, storeId, page: pages, rawCount, reportedTotal, ...checkpoint });
      if (result.collisions) throw new Error('A chave da oferta mudou de conteúdo na mesma geração.');
      if (reportedTotal != null && countComparable && (rawCount > reportedTotal || (terminal && rawCount !== reportedTotal))) {
        throw new Error('A soma de listagens diverge do contador comparável da vitrine.');
      }
      if (terminal || (type === 'probe' && pages >= sampleLimit)) break;
      cursor = page.nextCursor;
    }
    if (metrics.duplicates > metrics.offers * 0.1) throw new Error('A proporção de ofertas duplicadas indica paginação instável.');
    const minimumCoverage = policy.minUsableRatio ?? 0.6;
    if (type !== 'selective' && (metrics.usable === 0 || metrics.usable < metrics.offers * minimumCoverage ||
      metrics.normalizedListings < rawCount * minimumCoverage)) {
      throw new Error('A amostra não confirmou cobertura suficiente de preço, quantidade, estoque e link.');
    }
    if (rawCount && metrics.offers === 0) throw new Error('Nenhuma oferta da página pôde ser normalizada.');
  } catch (error) {
    errors.push(error.message);
    status = error.crawlStatus ?? (pages ? 'partial' : 'failed');
    pauseUntil = error.pauseUntil ?? null;
  }

  latencies.sort((left, right) => left - right);
  const result = catalog.finishCrawl(run.id, { status, errors, pauseUntil, metrics: {
    ...metrics, latencyP50Ms: quantile(latencies, 0.5), latencyP95Ms: quantile(latencies, 0.95),
    pricedRatio: metrics.priced / (metrics.offers || 1), quantityRatio: metrics.quantityKnown / (metrics.offers || 1),
    usableRatio: metrics.usable / (metrics.offers || 1), normalizationRatio: metrics.normalizedListings / (rawCount || 1),
  } });
  logger({ event: 'catalog_crawl', ...result });
  return result;
}

export async function runDueCatalogCrawls(catalog, connectors, options) {
  const results = [];
  for (const store of catalog.listDueStores()) {
    const connector = connectors.get(store.platform);
    if (!connector) continue;
    try {
      results.push(await runCatalogCrawl(catalog, connector, store.id, { ...options, type: 'full' }));
    } catch (error) {
      options?.logger?.({ event: 'catalog_schedule_error', storeId: store.id, error: error.message });
    }
  }
  return results;
}

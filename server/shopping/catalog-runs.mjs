import { createHash, randomUUID } from 'node:crypto';

const leaseMs = 5 * 60_000;
const addMilliseconds = (time, millis) => new Date(Date.parse(time) + millis).toISOString();
const incompatibleOfferSources = 'Resolva a identidade dos SKUs da exportação antes de combinar fontes.';

function formatRun(row) {
  return { id: row.id, storeId: row.store_id, type: row.type, source: row.evidence_kind === 'browser_capture' ? 'browser_capture' : row.source, evidenceKind: row.evidence_kind, status: row.status, dryRun: Boolean(row.dry_run),
    parserVersion: row.parser_version, startedAt: row.started_at, finishedAt: row.finished_at,
    pages: row.pages, rawCount: row.raw_count, uniqueCount: row.unique_count, reportedTotal: row.reported_total,
    requests: row.requests, bytes: row.bytes, checkpoint: JSON.parse(row.checkpoint), errors: JSON.parse(row.errors),
    metrics: row.metrics ? JSON.parse(row.metrics) : null };
}

export function catalogRuns({ db, transaction, timestamp, getStore, matchOffer, catalogKey }) {
  const readRun = db.prepare('SELECT * FROM catalog_crawl_runs WHERE id=?');
  const findOfferSource = db.prepare('SELECT 1 FROM catalog_offers WHERE store_id=? AND source=? LIMIT 1');
  const getCrawlRun = (id) => {
    const row = readRun.get(id);
    return row ? formatRun(row) : null;
  };

  const runHistory = (storeId) => db.prepare(`SELECT * FROM catalog_crawl_runs WHERE (? IS NULL OR store_id=?)
    ORDER BY started_at DESC, rowid DESC LIMIT 50`).all(storeId ?? null, storeId ?? null).map(formatRun);

  function requireLease(id, time) {
    const run = readRun.get(id);
    if (run?.status !== 'running' || run.lease_until <= time) throw new Error('Execução de coleta expirada.');
    return run;
  }

  function begin(storeId, type, dryRun, parserVersion, source, evidenceKind = source === 'http' ? 'direct_http' : 'merchant_export') {
    return transaction(() => {
      const time = timestamp();
      const store = getStore(storeId);
      if (!store?.enabled) throw new Error('Loja indisponível ou desabilitada para coleta.');
      if (evidenceKind === 'browser_capture') {
        if (store.platform !== 'liga-storefront') throw new Error('Captura disponível apenas para vitrines LigaMagic.');
        if (!store.lastCompleteRun && findOfferSource.get(storeId, 'merchant_export')) throw new Error(incompatibleOfferSources);
      } else if (source === 'merchant_export') {
        if (store.lastCompleteRun) throw new Error('A loja já tem uma coleta completa ativa. Combine a identidade dos SKUs antes de importar outra fonte.');
        if (findOfferSource.get(storeId, 'http')) throw new Error(incompatibleOfferSources);
      } else {
        if (store.accessStatus === 'blocked') throw new Error('A coleta está bloqueada. Uma retomada manual precisa confirmar o acesso.');
        if (store.pauseUntil && store.pauseUntil > time) throw new Error(`Coleta pausada até ${store.pauseUntil}.`);
        if (type === 'full' && !store.lastProbeRun) throw new Error('Execute primeiro uma amostra de paginação e qualidade bem-sucedida.');
        if (type === 'selective' && (store.crawlPolicy.selectiveVerified !== true || (!store.lastCompleteRun && store.crawlPolicy.selectiveBootstrap !== true))) {
          throw new Error('A coleta seletiva requer uma coleta completa e validação da busca da loja.');
        }
        if (type === 'selective' && !store.lastCompleteRun && findOfferSource.get(storeId, 'merchant_export')) {
          throw new Error(incompatibleOfferSources);
        }
      }
      db.prepare(`UPDATE catalog_crawl_runs SET status='partial', finished_at=?, lease_until=NULL,
        errors='["Execução expirada. A próxima tentativa começará em uma geração separada."]'
        WHERE store_id=? AND status='running' AND lease_until<=?`).run(time, storeId, time);
      const active = db.prepare("SELECT id FROM catalog_crawl_runs WHERE store_id=? AND status='running'").get(storeId);
      if (active) throw new Error('Já existe uma coleta ativa para a loja.');
      const id = randomUUID();
      db.prepare(`INSERT INTO catalog_crawl_runs (id,store_id,type,status,dry_run,parser_version,started_at,lease_until,source,evidence_kind)
        VALUES (?,?,?,'running',?,?,?,?,?,?)`).run(id, storeId, type, dryRun ? 1 : 0, parserVersion, time,
        addMilliseconds(time, leaseMs), source, evidenceKind);
      return getCrawlRun(id);
    });
  }

  const beginCrawl = (storeId, type, dryRun, parserVersion) => begin(storeId, type, dryRun, parserVersion, 'http');
  const beginOfferExport = (storeId, dryRun) => begin(storeId, 'selective', dryRun, 'merchant-export-1', 'merchant_export');
  const beginBrowserCapture = (storeId,dryRun) => begin(storeId,'selective',dryRun,'liga-browser-html-1','http','browser_capture');

  function reserveCrawlRequest(id, host, intervalMs, perRunLimit, aggregateLimit) {
    return transaction(() => {
      const time = timestamp();
      const nowMs = Date.parse(time);
      const day = time.slice(0, 10);
      const run = requireLease(id, time);
      if (run.requests >= perRunLimit) return { limited: true, scope: 'run' };
      const daily = db.prepare('SELECT coalesce(sum(count),0) AS count FROM catalog_requests WHERE day=?').get(day);
      if (daily.count >= aggregateLimit) return { limited: true, scope: 'daily' };
      const lastForHost = db.prepare('SELECT coalesce(max(last_at),0) AS time FROM catalog_requests WHERE host=?').get(host).time;
      const lastGlobal = db.prepare('SELECT coalesce(max(last_at),0) AS time FROM catalog_requests').get().time;
      const availableAt = Math.max(lastForHost + intervalMs, lastGlobal + 250);
      if (availableAt > nowMs) {
        db.prepare('UPDATE catalog_crawl_runs SET lease_until=? WHERE id=?').run(addMilliseconds(time, availableAt - nowMs + leaseMs), id);
        return { waitMs: availableAt - nowMs };
      }
      db.prepare(`INSERT INTO catalog_requests(day,host,last_at,count) VALUES (?,?,?,1)
        ON CONFLICT(day,host) DO UPDATE SET last_at=excluded.last_at,count=count+1`).run(day, host, nowMs);
      db.prepare('UPDATE catalog_crawl_runs SET requests=requests+1, lease_until=? WHERE id=?').run(addMilliseconds(time, leaseMs), id);
      return {};
    });
  }

  function stageCrawlPage(id, page, offers, checkpoint) {
    return transaction(() => {
      const time = timestamp();
      const run = requireLease(id, time);
      const observedAt = new Date(page.fetchedAt ?? time).toISOString();
      const lookup = db.prepare('SELECT raw_hash FROM catalog_crawl_staging WHERE run_id=? AND source_offer_key=?');
      const insert = db.prepare('INSERT INTO catalog_crawl_staging(run_id,source_offer_key,raw_hash,payload) VALUES (?,?,?,?)');
      let duplicates = 0;
      let collisions = 0;
      for (const offer of offers) {
        const hash = createHash('sha256').update(JSON.stringify(offer)).digest('hex');
        const prior = lookup.get(id, offer.sourceOfferKey);
        if (!prior) {
          insert.run(id, offer.sourceOfferKey, hash, JSON.stringify({ ...offer, observedAt: offer.observedAt ?? observedAt }));
        } else if (prior.raw_hash === hash) {
          duplicates += 1;
        } else {
          collisions += 1;
        }
      }
      db.prepare(`UPDATE catalog_crawl_runs SET pages=pages+1, raw_count=raw_count+?, unique_count=unique_count+?,
        reported_total=?, bytes=bytes+?, checkpoint=?, lease_until=? WHERE id=?`).run(page.listings.length,
        offers.length - duplicates - collisions, page.reportedTotal ?? run.reported_total,
        Math.max(0, Math.trunc(page.responseBytes ?? 0)), JSON.stringify(checkpoint), addMilliseconds(time, leaseMs), id);
      return { duplicates, collisions };
    });
  }

  function compareExport(existing, offer) {
    if (offer.observedAt < existing.last_verified_at) return 'older';
    if (offer.observedAt > existing.last_verified_at) return 'newer';
    const same = existing.raw_name === offer.rawName && existing.set_code === catalogKey(offer.setCode)
      && existing.collector_number === catalogKey(offer.collectorNumber) && existing.language === catalogKey(offer.language)
      && existing.condition === catalogKey(offer.condition) && existing.finish === catalogKey(offer.finish)
      && existing.price_cents === offer.priceCents && existing.quantity === offer.quantity && existing.source_url === offer.sourceUrl;
    if (!same) throw new Error(`O SKU ${offer.sourceCardId} já tem outros valores no mesmo horário de verificação.`);
    return 'unchanged';
  }

  function publishOffers(run, time) {
    const offers = db.prepare(`SELECT payload FROM catalog_crawl_staging WHERE run_id=? ORDER BY source_offer_key`).all(run.id);
    const lookup = db.prepare('SELECT * FROM catalog_offers WHERE store_id=? AND source_offer_key=?');
    const upsert = db.prepare(`INSERT INTO catalog_offers
      (id,store_id,source_offer_key,source_card_id,name_key,raw_name,raw_set,set_code,collector_number,
       raw_language,language,raw_condition,condition,finish,price_cents,currency,quantity,availability,
       source_url,scryfall_id,oracle_id,match_status,first_seen_at,last_seen_at,last_verified_at,source,evidence_kind)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(store_id,source_offer_key) DO UPDATE SET
       source_card_id=excluded.source_card_id,name_key=excluded.name_key,raw_name=excluded.raw_name,raw_set=excluded.raw_set,
       set_code=excluded.set_code,collector_number=excluded.collector_number,raw_language=excluded.raw_language,
       language=excluded.language,raw_condition=excluded.raw_condition,condition=excluded.condition,finish=excluded.finish,
       price_cents=excluded.price_cents,currency=excluded.currency,quantity=excluded.quantity,availability=excluded.availability,
       source_url=excluded.source_url,scryfall_id=excluded.scryfall_id,oracle_id=excluded.oracle_id,match_status=excluded.match_status,
       last_seen_at=excluded.last_seen_at,last_verified_at=excluded.last_verified_at,source=excluded.source,evidence_kind=excluded.evidence_kind,missing_count=0`);
    const observe = db.prepare(`INSERT OR IGNORE INTO catalog_offer_observations
      (offer_id,run_id,observed_at,price_cents,quantity,availability) VALUES (?,?,?,?,?,?)`);
    let observations = 0;
    let matched = 0;
    let written = 0;
    let unchanged = 0;
    let older = 0;
    for (const { payload } of offers) {
      const offer = JSON.parse(payload);
      const existing = lookup.get(run.store_id, offer.sourceOfferKey);
      if (existing && (run.source === 'merchant_export' || run.evidence_kind === 'browser_capture')) {
        const order = compareExport(existing, offer);
        if (order === 'older') { older += 1; continue; }
        if (order === 'unchanged') { unchanged += 1; continue; }
      }
      const offerId = existing?.id ?? randomUUID();
      const match = matchOffer(offer);
      if (match.status === 'matched') matched += 1;
      written += 1;
      if (run.dry_run) continue;
      upsert.run(offerId, run.store_id, offer.sourceOfferKey, offer.sourceCardId, catalogKey(offer.rawName),
        offer.rawName, offer.rawSet, catalogKey(offer.setCode), catalogKey(offer.collectorNumber), offer.rawLanguage,
        catalogKey(offer.language), offer.rawCondition, catalogKey(offer.condition), catalogKey(offer.finish), offer.priceCents,
        'BRL', offer.quantity, offer.availability, offer.sourceUrl, match.scryfallId, match.oracleId, match.status,
        offer.observedAt, offer.observedAt, offer.observedAt, run.source, run.evidence_kind);
      if (!existing || existing.price_cents !== offer.priceCents || existing.quantity !== offer.quantity || existing.availability !== offer.availability) {
        observations += observe.run(offerId, run.id, offer.observedAt, offer.priceCents, offer.quantity, offer.availability).changes;
      }
    }
    let suspectMissing = 0;
    let confirmedMissing = 0;
    if (run.type === 'full') {
      const incrementMissing = db.prepare('UPDATE catalog_offers SET missing_count=missing_count+1 WHERE id=?');
      const confirmMissing = db.prepare("UPDATE catalog_offers SET missing_count=2, availability='out_of_stock', quantity=0, last_verified_at=? WHERE id=?");
      const missing = db.prepare(`SELECT id, price_cents, missing_count, availability, quantity FROM catalog_offers
        WHERE store_id=? AND source='http' AND missing_count < 2 AND NOT EXISTS (SELECT 1 FROM catalog_crawl_staging s
          WHERE s.run_id=? AND s.source_offer_key=catalog_offers.source_offer_key)`).all(run.store_id, run.id);
      for (const offer of missing) {
        if (offer.missing_count === 0) {
          incrementMissing.run(offer.id);
          suspectMissing += 1;
        } else {
          confirmMissing.run(time, offer.id);
          if (offer.availability !== 'out_of_stock' || offer.quantity !== 0) {
            observations += observe.run(offer.id, run.id, time, offer.price_cents, 0, 'out_of_stock').changes;
          }
          confirmedMissing += 1;
        }
      }
    }
    const writes = run.dry_run ? { written: 0, wouldWrite: written } : { written };
    return { observations, matched, suspectMissing, confirmedMissing, ...writes, unchanged, older };
  }

  function finishCrawl(id, { status, errors, metrics, pauseUntil = null }) {
    return transaction(() => {
      const time = timestamp();
      const current = readRun.get(id);
      if (current && current.status !== 'running') return formatRun(current);
      const run = requireLease(id, time);
      const store = getStore(run.store_id);
      let lastProbe = store.lastProbeRun;
      let lastComplete = store.lastCompleteRun;
      let lastSuccess = store.lastSuccessAt;
      const reschedule = status === 'blocked' ? null : pauseUntil ?? addMilliseconds(time,
        (store.crawlPolicy.frequencyHours ?? 24) * 3_600_000);
      if (status === 'complete' && run.type === 'full') {
        const previous = lastComplete ? readRun.get(lastComplete) : null;
        if (!run.unique_count || (previous && run.unique_count < previous.unique_count * 0.6)) {
          status = 'partial';
          errors.push('Queda abrupta no total único; a última versão válida foi preservada.');
          metrics.alerts.push('unique_offer_count_drop');
        } else if (previous?.metrics) {
          const previousMetrics = JSON.parse(previous.metrics);
          if (metrics.pricedRatio < previousMetrics.pricedRatio - 0.2 || metrics.quantityRatio < previousMetrics.quantityRatio - 0.2) {
            status = 'partial';
            errors.push('Queda abrupta na cobertura de preço ou quantidade; a última versão válida foi preservada.');
            metrics.alerts.push('offer_field_coverage_drop');
          }
        }
      }
      if (status === 'complete' && run.type === 'probe') lastProbe = id;
      if (status === 'complete' && run.type !== 'probe' && (!run.dry_run || run.source === 'merchant_export' || run.evidence_kind === 'browser_capture')) {
        metrics = { ...metrics, ...publishOffers(run, time) };
        if (run.type === 'full') {
          lastComplete = id;
          lastSuccess = time;
        }
      }
      const nextCrawlAt = run.type === 'full' || status === 'blocked' || status === 'paused'
        ? reschedule : store.nextCrawlAt;
      const accessStatus = status === 'complete' && run.type === 'probe' ? 'sample_verified' : status;
      if (run.source === 'http' && run.evidence_kind !== 'browser_capture') {
        db.prepare(`UPDATE catalog_stores SET access_status=?, last_success_at=?, next_crawl_at=?, pause_until=?,
          last_probe_run=?, last_complete_run=? WHERE id=?`).run(accessStatus, lastSuccess, nextCrawlAt, pauseUntil,
          lastProbe, lastComplete, run.store_id);
      } else if (status === 'complete' && !run.dry_run && metrics.written) {
        db.prepare('UPDATE catalog_stores SET last_offer_import_at=? WHERE id=?').run(time, run.store_id);
      }
      db.prepare(`UPDATE catalog_crawl_runs SET status=?,finished_at=?,lease_until=NULL,errors=?,metrics=? WHERE id=?`)
        .run(status, time, JSON.stringify(errors), JSON.stringify(metrics), id);
      const retentionCutoff = addMilliseconds(time, -14 * 24 * 3_600_000);
      db.prepare(`DELETE FROM catalog_crawl_staging WHERE run_id IN (SELECT id FROM catalog_crawl_runs WHERE finished_at<?)`)
        .run(retentionCutoff);
      db.prepare('DELETE FROM catalog_requests WHERE day<?').run(retentionCutoff.slice(0, 10));
      return getCrawlRun(id);
    });
  }

  function resumeStore(storeId) {
    db.prepare(`UPDATE catalog_stores SET access_status='unverified', last_probe_run=NULL, next_crawl_at=NULL
      WHERE id=? AND access_status='blocked'`).run(storeId);
    return getStore(storeId);
  }

  function listDueStores() {
    const time = timestamp();
    return db.prepare(`SELECT id FROM catalog_stores WHERE enabled=1 AND last_probe_run IS NOT NULL
      AND access_status != 'blocked' AND (next_crawl_at IS NULL OR next_crawl_at <= ?)
      AND (pause_until IS NULL OR pause_until <= ?) AND NOT EXISTS (SELECT 1 FROM catalog_crawl_runs r
        WHERE r.store_id=catalog_stores.id AND r.status='running' AND r.lease_until>?) ORDER BY id`)
      .all(time, time, time).map(({ id }) => getStore(id));
  }

  const getOfferHistory = (id) => db.prepare(`SELECT run_id AS runId, observed_at AS observedAt, price_cents AS priceCents,
    quantity, availability FROM catalog_offer_observations WHERE offer_id=? ORDER BY observed_at, rowid`).all(id);
  const getVerifiedSelectiveOffers = (id) => db.prepare(`SELECT offer.id, offer.last_verified_at AS lastVerifiedAt
    FROM catalog_crawl_runs run JOIN catalog_crawl_staging staged ON staged.run_id=run.id
    JOIN catalog_offers offer ON offer.store_id=run.store_id AND offer.source_offer_key=staged.source_offer_key
    WHERE run.id=? AND run.type='selective' AND run.status='complete' AND run.dry_run=0
      AND run.evidence_kind='direct_http' AND offer.evidence_kind='direct_http'
      AND offer.last_verified_at=json_extract(staged.payload, '$.observedAt')
    ORDER BY offer.id`).all(id);

  return { beginCrawl, beginOfferExport, beginBrowserCapture, reserveCrawlRequest, stageCrawlPage, finishCrawl, getCrawlRun, runHistory,
    listDueStores, getOfferHistory, getVerifiedSelectiveOffers, resumeStore };
}

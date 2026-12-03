import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { catalogMigrations } from './catalog-migrations.mjs';
import { catalogRuns } from './catalog-runs.mjs';

export function catalogKey(value) {
  return value?.normalize('NFKD').replace(/\p{M}/gu, '').trim().replace(/\s+/g, ' ').toLowerCase() || null;
}

const cardColumns = `scryfall_id, oracle_id, name, name_key, printed_name, printed_key,
                     set_code, set_key, collector_number, language, image_url`;

function cardInput(card) {
  if (!card?.id || !card.name || !card.set || !card.collector_number || !card.lang) return null;
  const image = card.image_uris?.normal ?? card.card_faces?.[0]?.image_uris?.normal ?? null;
  return [card.id, card.oracle_id ?? null, card.name, catalogKey(card.name),
    card.printed_name ?? null, catalogKey(card.printed_name), catalogKey(card.set), catalogKey(card.set_name),
    catalogKey(card.collector_number), catalogKey(card.lang), image];
}

function formatCard(row) {
  return { scryfallId: row.scryfall_id, oracleId: row.oracle_id, name: row.name,
    printedName: row.printed_name, setCode: row.set_code, collectorNumber: row.collector_number,
    language: row.language, imageUrl: row.image_url };
}

export function formatStore(row) {
  return { id: row.id, name: row.name, baseUrl: row.base_url, platform: row.platform,
    enabled: Boolean(row.enabled), crawlPolicy: JSON.parse(row.policy), accessStatus: row.access_status,
    lastSuccessAt: row.last_success_at, nextCrawlAt: row.next_crawl_at,
    pauseUntil: row.pause_until, lastProbeRun: row.last_probe_run, lastCompleteRun: row.last_complete_run,
    lastOfferImportAt: row.last_offer_import_at };
}

function formatOffer(row, currentTime) {
  const staleAfterHours = JSON.parse(row.policy).staleAfterHours ?? 36;
  const stale = Date.parse(currentTime) - Date.parse(row.last_verified_at) > staleAfterHours * 3_600_000;
  return { id: row.id, storeId: row.store_id, storeName: row.store_name,
    sourceOfferKey: row.source_offer_key, sourceCardId: row.source_card_id,
    rawName: row.raw_name, rawSet: row.raw_set, setCode: row.set_code ?? row.matched_set_code,
    collectorNumber: row.collector_number ?? row.matched_collector_number, rawLanguage: row.raw_language,
    language: row.language, rawCondition: row.raw_condition, condition: row.condition, finish: row.finish,
    priceCents: row.price_cents, currency: row.currency, quantity: row.quantity, availability: row.availability,
    sourceUrl: row.source_url, scryfallId: row.scryfall_id, oracleId: row.oracle_id,
    imageUrl: row.image_url, matchStatus: row.match_status, lastVerifiedAt: row.last_verified_at, source: row.evidence_kind === 'browser_capture' ? 'browser_capture' : row.source, evidenceKind: row.evidence_kind,
    freshness: row.missing_count === 1 ? 'suspect_missing' : stale ? 'stale' : 'fresh' };
}

export function openCatalog(databasePath, { now = () => new Date() } = {}) {
  if (databasePath !== ':memory:') mkdirSync(dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  const timestamp = () => new Date(now()).toISOString();
  function transaction(callback) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = callback();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  transaction(() => {
    db.exec('CREATE TABLE IF NOT EXISTS catalog_schema_version (version INTEGER PRIMARY KEY) STRICT');
    const applied = db.prepare('SELECT MAX(version) AS version FROM catalog_schema_version').get().version ?? 0;
    for (const [index, migration] of catalogMigrations.entries()) {
      if (index < applied) continue;
      db.exec(migration);
      db.prepare('INSERT INTO catalog_schema_version(version) VALUES (?)').run(index + 1);
    }
  });

  function getStore(id) {
    const row = db.prepare('SELECT * FROM catalog_stores WHERE id = ?').get(id);
    return row ? formatStore(row) : null;
  }

  function listStores(query) {
    const key = catalogKey(query);
    return db.prepare(`SELECT * FROM catalog_stores WHERE (? IS NULL OR instr(search_name, ?) > 0 OR id = ?)
      ORDER BY search_name, id`).all(key, key, key).map(formatStore);
  }

  function upsertStore({ id, name, baseUrl, platform = 'liga-storefront', enabled = true, crawlPolicy = {} }) {
    const url = new URL(baseUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('A loja precisa de uma origem HTTPS sem caminho, credenciais ou parâmetros.');
    }
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || !catalogKey(name)) throw new Error('Identificação de loja inválida.');
    if (!crawlPolicy || typeof crawlPolicy !== 'object' || Array.isArray(crawlPolicy)) throw new Error('Política de coleta inválida.');
    for (const [key, min, max] of [['staleAfterHours', 1, 720], ['frequencyHours', 1, 720],
      ['pageSize', 1, 500], ['minIntervalMs', 1000, 600_000], ['maxRequests', 1, 10_000],
      ['probePages', 2, 10], ['timeoutMs', 1000, 60_000], ['minUsableRatio', 0.1, 1]]) {
      const value = crawlPolicy[key];
      if (value != null && (!Number.isFinite(value) || value < min || value > max || (key !== 'minUsableRatio' && !Number.isInteger(value)))) {
        throw new Error(`Política de coleta inválida: ${key}.`);
      }
    }
    transaction(() => {
      const previous = getStore(id);
      if (previous && (previous.baseUrl !== url.origin || previous.platform !== platform)) {
        throw new Error('Cadastre outro identificador para uma nova origem ou plataforma.');
      }
      db.prepare(`INSERT INTO catalog_stores (id,name,search_name,base_url,platform,enabled,policy)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, search_name=excluded.search_name,
        enabled=excluded.enabled, policy=excluded.policy`).run(id, name, catalogKey(name), url.origin, platform,
        enabled ? 1 : 0, JSON.stringify(crawlPolicy));
    });
    return getStore(id);
  }

  const cardsByName = db.prepare(`SELECT * FROM catalog_cards
    WHERE (name_key = ? OR printed_key = ?) AND (? IS NULL OR set_code = ? OR set_key = ?)
    AND (? IS NULL OR collector_number = ?) AND (? IS NULL OR language = ?)
    ORDER BY set_code, collector_number, language, scryfall_id`);
  const cardsByPrinting = db.prepare(`SELECT * FROM catalog_cards
    WHERE set_code = ? AND collector_number = ? AND (? IS NULL OR language = ?) LIMIT 2`);

  function resolveCards(query, filters = {}) {
    const name = catalogKey(query);
    const set = catalogKey(filters.setCode ?? filters.set);
    const collector = catalogKey(filters.collectorNumber);
    const language = catalogKey(filters.language);
    if (!name) return { status: 'unmatched', card: null, candidates: [] };
    const rows = cardsByName.all(name, name, set, set, set, collector, collector, language, language);
    const candidates = rows.slice(0, 20).map(formatCard);
    if (!rows.length) return { status: 'unmatched', card: null, candidates };
    if (rows.length === 1) return { status: 'resolved', card: candidates[0], candidates };
    const oracleId = rows[0].oracle_id;
    if (!set && !collector && oracleId && rows.every((row) => row.oracle_id === oracleId)) {
      return { status: 'resolved', card: { ...candidates[0], scryfallId: null, setCode: null,
        collectorNumber: null, language: null, imageUrl: null }, candidates };
    }
    return { status: 'ambiguous', card: null, candidates };
  }

  function matchOffer(offer) {
    const name = catalogKey(offer.rawName);
    const set = catalogKey(offer.setCode ?? offer.rawSet);
    const collector = catalogKey(offer.collectorNumber);
    const language = catalogKey(offer.language);
    const keyed = offer.setCode && collector && language ? cardsByPrinting.all(set, collector, language, language) : [];
    const candidates = keyed.length ? keyed
      : set && name ? cardsByName.all(name, name, set, set, set, collector, collector, language, language) : [];
    if (candidates.length === 1) return { ...formatCard(candidates[0]), status: 'matched' };
    const oracleId = candidates[0]?.oracle_id;
    return { status: candidates.length ? 'ambiguous' : 'unmatched', scryfallId: null,
      oracleId: oracleId && candidates.every((row) => row.oracle_id === oracleId) ? oracleId : null };
  }

  function refreshMatches() {
    const update = db.prepare(`UPDATE catalog_offers SET scryfall_id=?, oracle_id=?, match_status=? WHERE id=?`);
    for (const row of db.prepare(`SELECT id, raw_name, raw_set, set_code, collector_number, language FROM catalog_offers`).all()) {
      const match = matchOffer({ rawName: row.raw_name, rawSet: row.raw_set, setCode: row.set_code,
        collectorNumber: row.collector_number, language: row.language });
      update.run(match.scryfallId, match.oracleId, match.status, row.id);
    }
  }

  function putCards(cards) {
    return transaction(() => {
      const put = db.prepare(`INSERT OR REPLACE INTO catalog_cards (${cardColumns}) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
      let count = 0;
      for (const card of cards) {
        const row = cardInput(card);
        if (row) { put.run(...row); count += 1; }
      }
      if (count) refreshMatches();
      return count;
    });
  }

  const importLease = (time) => new Date(Date.parse(time) + 15 * 60_000).toISOString();
  const importState = () => db.prepare('SELECT * FROM catalog_bulk_import').get();
  function beginCardImport(sourceUpdatedAt) {
    return transaction(() => {
      const time = timestamp();
      const state = importState();
      if (state.source_updated_at && state.source_updated_at >= sourceUpdatedAt) return null;
      if (state.lease_until > time) throw new Error('Já existe uma importação Scryfall ativa.');
      const id = randomUUID();
      db.exec('DELETE FROM catalog_card_stage');
      db.prepare('UPDATE catalog_bulk_import SET import_id=?, lease_until=?').run(id, importLease(time));
      return id;
    });
  }

  function stageCards(id, cards) {
    return transaction(() => {
      if (importState().import_id !== id) throw new Error('Execução de importação Scryfall expirada.');
      const insert = db.prepare(`INSERT OR REPLACE INTO catalog_card_stage (${cardColumns}) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
      for (const card of cards) {
        const row = cardInput(card);
        if (row) insert.run(...row);
      }
      db.prepare('UPDATE catalog_bulk_import SET lease_until=?').run(importLease(timestamp()));
    });
  }

  function finishCardImport(id, sourceUpdatedAt, minimumCards) {
    return transaction(() => {
      if (importState().import_id !== id) throw new Error('Execução de importação Scryfall expirada.');
      const count = db.prepare('SELECT count(*) AS count FROM catalog_card_stage').get().count;
      if (count < minimumCards) throw new Error(`O catálogo Scryfall incompleto tem ${count} registros.`);
      db.exec(`DELETE FROM catalog_cards; INSERT INTO catalog_cards (${cardColumns}) SELECT ${cardColumns} FROM catalog_card_stage;
        DELETE FROM catalog_card_stage;`);
      refreshMatches();
      db.prepare('UPDATE catalog_bulk_import SET source_updated_at=?, import_id=NULL, lease_until=NULL').run(sourceUpdatedAt);
      return count;
    });
  }

  function cancelCardImport(id) {
    transaction(() => {
      if (importState().import_id !== id) return;
      db.exec('DELETE FROM catalog_card_stage; UPDATE catalog_bulk_import SET import_id=NULL, lease_until=NULL');
    });
  }

  const unresolvedOfferStores = db.prepare(`SELECT store.id FROM catalog_stores store
    WHERE store.last_complete_run IS NULL AND (? IS NULL OR store.id IN (SELECT value FROM json_each(?)))
    AND EXISTS (SELECT 1 FROM catalog_offers WHERE store_id = store.id AND source = 'merchant_export')
    AND EXISTS (SELECT 1 FROM catalog_offers WHERE store_id = store.id AND source = 'http')`);
  function listUnresolvedOfferStoreIds(storeIds) {
    const scope = Array.isArray(storeIds) ? JSON.stringify(storeIds) : null;
    return unresolvedOfferStores.all(scope, scope).map(({ id }) => id);
  }

  const search = db.prepare(`SELECT offer.*, store.name AS store_name, store.policy, card.image_url,
      card.set_code AS matched_set_code, card.collector_number AS matched_collector_number
      FROM catalog_offers offer JOIN catalog_stores store ON store.id = offer.store_id
      LEFT JOIN catalog_cards card ON card.scryfall_id = offer.scryfall_id
      WHERE store.enabled = 1 AND (? IS NULL OR offer.store_id IN (SELECT value FROM json_each(?)))
      AND offer.store_id NOT IN (SELECT value FROM json_each(?))
      AND (store.last_complete_run IS NULL OR offer.source = 'http')
      AND ((? IS NOT NULL AND offer.scryfall_id = ?)
        OR (? IS NULL AND ((? IS NOT NULL AND offer.oracle_id = ?) OR
          (offer.name_key = ? AND (? IS NULL OR offer.oracle_id IS NULL)))))
      AND (? IS NULL OR coalesce(offer.set_code, card.set_code) = ? OR card.set_key = ?)
      AND (? IS NULL OR coalesce(offer.collector_number, card.collector_number) = ?)
      AND (? IS NULL OR offer.language = ?) AND (? IS NULL OR offer.condition = ?) AND (? IS NULL OR offer.finish = ?)
      ORDER BY offer.store_id, offer.source_offer_key`);

  function searchOffers(items, { storeIds = null } = {}) {
    if (!Array.isArray(items) || items.length === 0 || storeIds?.length === 0) return [];
    const scope = Array.isArray(storeIds) ? JSON.stringify(storeIds) : null;
    const unresolvedIds = JSON.stringify(listUnresolvedOfferStoreIds(storeIds));
    const included = new Map();
    const time = timestamp();
    for (const item of items) {
      const filter = item.filters ?? item;
      const set = catalogKey(filter.setCode ?? filter.set);
      const number = catalogKey(filter.collectorNumber);
      const language = catalogKey(filter.language);
      const condition = catalogKey(filter.condition);
      const finish = catalogKey(filter.finish);
      const name = catalogKey(item.name ?? item.rawName);
      const printing = item.scryfallId || null;
      const oracle = item.oracleId || null;
      for (const row of search.all(scope, scope, unresolvedIds, printing, printing, printing, oracle, oracle, name, oracle,
        set, set, set, number, number, language, language, condition, condition, finish, finish)) {
        if (!included.has(row.id)) included.set(row.id, formatOffer(row, time));
      }
    }
    return [...included.values()].sort((left, right) => left.id.localeCompare(right.id));
  }

  return { upsertStore, getStore, listStores, listUnresolvedOfferStoreIds, resolveCards, searchOffers, putCards, beginCardImport,
    stageCards, finishCardImport, cancelCardImport, close: () => db.close(),
    ...catalogRuns({ db, transaction, timestamp, getStore, matchOffer, catalogKey }) };
}

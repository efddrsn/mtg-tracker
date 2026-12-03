export const catalogMigrations = [
  `
  CREATE TABLE catalog_stores (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, search_name TEXT NOT NULL,
    base_url TEXT NOT NULL UNIQUE, platform TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)), policy TEXT NOT NULL,
    access_status TEXT NOT NULL DEFAULT 'unverified', last_success_at TEXT,
    next_crawl_at TEXT, pause_until TEXT, last_probe_run TEXT, last_complete_run TEXT
  ) STRICT;

  CREATE TABLE catalog_crawl_runs (
    id TEXT PRIMARY KEY, store_id TEXT NOT NULL REFERENCES catalog_stores(id),
    type TEXT NOT NULL CHECK (type IN ('probe', 'full', 'selective')),
    status TEXT NOT NULL CHECK (status IN ('running', 'blocked', 'partial', 'failed', 'complete', 'paused')),
    dry_run INTEGER NOT NULL CHECK (dry_run IN (0, 1)), parser_version TEXT NOT NULL,
    started_at TEXT NOT NULL, finished_at TEXT, lease_until TEXT,
    pages INTEGER NOT NULL DEFAULT 0, raw_count INTEGER NOT NULL DEFAULT 0,
    unique_count INTEGER NOT NULL DEFAULT 0, reported_total INTEGER,
    requests INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0,
    checkpoint TEXT NOT NULL DEFAULT '{}', errors TEXT NOT NULL DEFAULT '[]', metrics TEXT
  ) STRICT;
  CREATE UNIQUE INDEX catalog_store_active_crawl ON catalog_crawl_runs(store_id) WHERE status = 'running';
  CREATE INDEX catalog_store_crawl_history ON catalog_crawl_runs(store_id, started_at DESC);

  CREATE TABLE catalog_crawl_staging (
    run_id TEXT NOT NULL REFERENCES catalog_crawl_runs(id) ON DELETE CASCADE,
    source_offer_key TEXT NOT NULL, raw_hash TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (run_id, source_offer_key)
  ) STRICT;

  CREATE TABLE catalog_requests (
    day TEXT NOT NULL, host TEXT NOT NULL, last_at INTEGER NOT NULL, count INTEGER NOT NULL,
    PRIMARY KEY (day, host)
  ) STRICT;

  CREATE TABLE catalog_cards (
    scryfall_id TEXT PRIMARY KEY, oracle_id TEXT, name TEXT NOT NULL, name_key TEXT NOT NULL,
    printed_name TEXT, printed_key TEXT, set_code TEXT NOT NULL, set_key TEXT,
    collector_number TEXT NOT NULL, language TEXT NOT NULL, image_url TEXT
  ) STRICT;
  CREATE INDEX catalog_card_exact ON catalog_cards(set_code, collector_number, language);
  CREATE INDEX catalog_card_name ON catalog_cards(name_key);
  CREATE INDEX catalog_card_printed_name ON catalog_cards(printed_key);

  CREATE TABLE catalog_card_stage (
    scryfall_id TEXT PRIMARY KEY, oracle_id TEXT, name TEXT NOT NULL, name_key TEXT NOT NULL,
    printed_name TEXT, printed_key TEXT, set_code TEXT NOT NULL, set_key TEXT,
    collector_number TEXT NOT NULL, language TEXT NOT NULL, image_url TEXT
  ) STRICT;
  CREATE TABLE catalog_bulk_import (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), source_updated_at TEXT,
    import_id TEXT, lease_until TEXT
  ) STRICT;
  INSERT INTO catalog_bulk_import(singleton) VALUES (1);

  CREATE TABLE catalog_offers (
    id TEXT PRIMARY KEY, store_id TEXT NOT NULL REFERENCES catalog_stores(id),
    source_offer_key TEXT NOT NULL, source_card_id TEXT, name_key TEXT NOT NULL,
    raw_name TEXT NOT NULL, raw_set TEXT, set_code TEXT, collector_number TEXT,
    raw_language TEXT, language TEXT, raw_condition TEXT, condition TEXT, finish TEXT,
    price_cents INTEGER CHECK (price_cents IS NULL OR price_cents > 0),
    currency TEXT NOT NULL CHECK (currency = 'BRL'), quantity INTEGER CHECK (quantity IS NULL OR quantity >= 0),
    availability TEXT NOT NULL CHECK (availability IN ('in_stock', 'out_of_stock', 'unknown')),
    source_url TEXT, scryfall_id TEXT, oracle_id TEXT,
    match_status TEXT NOT NULL CHECK (match_status IN ('matched', 'ambiguous', 'unmatched')),
    first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, last_verified_at TEXT NOT NULL,
    missing_count INTEGER NOT NULL DEFAULT 0,
    UNIQUE (store_id, source_offer_key)
  ) STRICT;
  CREATE INDEX catalog_offer_name ON catalog_offers(name_key);
  CREATE INDEX catalog_offer_oracle ON catalog_offers(oracle_id);
  CREATE INDEX catalog_offer_printing ON catalog_offers(scryfall_id);

  CREATE TABLE catalog_offer_observations (
    offer_id TEXT NOT NULL REFERENCES catalog_offers(id), run_id TEXT NOT NULL REFERENCES catalog_crawl_runs(id),
    observed_at TEXT NOT NULL, price_cents INTEGER, quantity INTEGER, availability TEXT NOT NULL,
    PRIMARY KEY (offer_id, run_id)
  ) STRICT;
  `,
  `
  ALTER TABLE catalog_crawl_runs ADD COLUMN source TEXT NOT NULL DEFAULT 'http' CHECK (source IN ('http', 'merchant_export'));
  ALTER TABLE catalog_offers ADD COLUMN source TEXT NOT NULL DEFAULT 'http' CHECK (source IN ('http', 'merchant_export'));
  ALTER TABLE catalog_stores ADD COLUMN last_offer_import_at TEXT;
  `,
  `
  ALTER TABLE catalog_crawl_runs ADD COLUMN evidence_kind TEXT NOT NULL DEFAULT 'direct_http' CHECK (evidence_kind IN ('direct_http','merchant_export','browser_capture'));
  ALTER TABLE catalog_offers ADD COLUMN evidence_kind TEXT NOT NULL DEFAULT 'direct_http' CHECK (evidence_kind IN ('direct_http','merchant_export','browser_capture'));
  UPDATE catalog_crawl_runs SET evidence_kind='merchant_export' WHERE source='merchant_export';
  UPDATE catalog_offers SET evidence_kind='merchant_export' WHERE source='merchant_export';
  `,
  `
  CREATE INDEX catalog_offer_store_source ON catalog_offers(store_id, source);
  `,
];

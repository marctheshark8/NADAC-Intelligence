/**
 * db.mjs — SQLite database initialization and helpers for NADAC Intelligence
 *
 * Schema:
 *   nadac_index   — one row per weekly CMS file (as_of_date → dataset_id)
 *   nadac_prices  — one row per NDC per week (the actual price history)
 *   ndc_cache     — tracks which NDCs have been fully backfilled
 */

import Database from 'better-sqlite3';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = path.join(__dirname, '..', 'db', 'nadac.db');

let _db = null;

export function getDb() {
  if (_db) return _db;
  _db = new Database(DB_PATH);
  _db.pragma('journal_mode = WAL');   // faster concurrent reads
  _db.pragma('synchronous = NORMAL'); // safe + fast
  initSchema(_db);
  return _db;
}

function initSchema(db) {
  db.exec(`
    -- All known weekly NADAC files from the CMS DKAN index
    CREATE TABLE IF NOT EXISTS nadac_index (
      as_of_date  TEXT PRIMARY KEY,   -- e.g. "2025-03-04"
      dataset_id  TEXT NOT NULL,      -- DKAN dataset UUID
      indexed_at  TEXT DEFAULT (datetime('now'))
    );

    -- Full NADAC price history per NDC per week
    CREATE TABLE IF NOT EXISTS nadac_prices (
      ndc              TEXT NOT NULL,
      as_of_date       TEXT NOT NULL,
      effective_date   TEXT,
      nadac_per_unit   REAL,
      ndc_description  TEXT,
      pricing_unit     TEXT,
      PRIMARY KEY (ndc, as_of_date)
    );

    -- Tracks which NDCs have been fully backfilled across all history
    CREATE TABLE IF NOT EXISTS ndc_cache (
      ndc         TEXT PRIMARY KEY,
      backfilled  INTEGER DEFAULT 0,   -- 1 = full history fetched
      last_synced TEXT                 -- ISO date of last sync
    );

    -- Sync log for monitoring
    CREATE TABLE IF NOT EXISTS sync_log (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      run_at     TEXT DEFAULT (datetime('now')),
      type       TEXT,   -- 'index_sync', 'ndc_backfill', 'weekly_update'
      detail     TEXT,
      rows_added INTEGER DEFAULT 0,
      status     TEXT    -- 'ok', 'error'
    );

    CREATE INDEX IF NOT EXISTS idx_prices_ndc        ON nadac_prices(ndc);
    CREATE INDEX IF NOT EXISTS idx_prices_date       ON nadac_prices(as_of_date);
    CREATE INDEX IF NOT EXISTS idx_prices_ndc_date   ON nadac_prices(ndc, as_of_date DESC);
  `);
}

// ── Helpers ──────────────────────────────────────────────────────────────────

export function getPricesForNdc(ndc, limit = 260) {
  const db = getDb();
  return db.prepare(`
    SELECT as_of_date, effective_date, nadac_per_unit, ndc_description, pricing_unit
    FROM nadac_prices
    WHERE ndc = ?
    ORDER BY as_of_date DESC
    LIMIT ?
  `).all(ndc, limit);
}

export function getLatestAsOfDate() {
  const db = getDb();
  const row = db.prepare(`SELECT MAX(as_of_date) as latest FROM nadac_index`).get();
  return row?.latest || null;
}

export function getIndexedDates() {
  const db = getDb();
  return db.prepare(`SELECT as_of_date, dataset_id FROM nadac_index ORDER BY as_of_date ASC`).all();
}

export function upsertIndexEntry(as_of_date, dataset_id) {
  getDb().prepare(`
    INSERT OR IGNORE INTO nadac_index (as_of_date, dataset_id) VALUES (?, ?)
  `).run(as_of_date, dataset_id);
}

export function insertPricesBulk(rows) {
  const db = getDb();
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO nadac_prices
      (ndc, as_of_date, effective_date, nadac_per_unit, ndc_description, pricing_unit)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const insertMany = db.transaction((rows) => {
    for (const r of rows) {
      stmt.run(r.ndc, r.as_of_date, r.effective_date || null,
               parseFloat(r.nadac_per_unit) || null,
               r.ndc_description || null, r.pricing_unit || null);
    }
  });
  insertMany(rows);
  return rows.length;
}

export function getNdcCacheEntry(ndc) {
  return getDb().prepare(`SELECT * FROM ndc_cache WHERE ndc = ?`).get(ndc);
}

export function upsertNdcCache(ndc, backfilled, last_synced) {
  getDb().prepare(`
    INSERT INTO ndc_cache (ndc, backfilled, last_synced)
    VALUES (?, ?, ?)
    ON CONFLICT(ndc) DO UPDATE SET backfilled=excluded.backfilled, last_synced=excluded.last_synced
  `).run(ndc, backfilled ? 1 : 0, last_synced);
}

export function getAllCachedNdcs() {
  return getDb().prepare(`SELECT ndc FROM ndc_cache WHERE backfilled = 1`).all().map(r => r.ndc);
}

// Returns the subset of the given NDC-11 list that have at least one price row
export function checkNdcsCoverage(ndcs) {
  if (!ndcs.length) return [];
  const placeholders = ndcs.map(() => '?').join(',');
  return getDb()
    .prepare(`SELECT DISTINCT ndc FROM nadac_prices WHERE ndc IN (${placeholders})`)
    .all(...ndcs)
    .map(r => r.ndc);
}

export function logSync(type, detail, rows_added, status) {
  getDb().prepare(`
    INSERT INTO sync_log (type, detail, rows_added, status) VALUES (?, ?, ?, ?)
  `).run(type, detail, rows_added, status);
}

export function getLastSyncLog(type) {
  return getDb().prepare(`
    SELECT * FROM sync_log WHERE type = ? ORDER BY id DESC LIMIT 1
  `).get(type);
}

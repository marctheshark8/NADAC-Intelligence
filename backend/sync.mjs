/**
 * sync.mjs — NADAC data sync engine
 *
 * Three operations:
 *   syncIndex()        — Refresh the list of all known weekly CMS files
 *   backfillNdc(ndc)   — Fetch complete history for one NDC across all datasets
 *   weeklyUpdate()     — For all cached NDCs, fetch any new weeks since last sync
 *
 * Called by scheduler.mjs (automated) and serve.mjs (on-demand per drug search).
 */

import {
  getDb, getIndexedDates, getLatestAsOfDate, upsertIndexEntry,
  insertPricesBulk, getNdcCacheEntry, upsertNdcCache,
  getAllCachedNdcs, logSync
} from './db.mjs';

// CMS DKAN index — lists every weekly NADAC file with its dataset_id and as_of_date
const DKAN_INDEX_URL = 'https://www.medicaid.gov/dkan/api/display/a4y5-998d';

// DKAN datastore query base
const DKAN_QUERY = (datasetId) =>
  `https://data.medicaid.gov/api/1/datastore/query/${datasetId}/0`;

// Rate-limit: pause between API calls to be a polite client
const DELAY_MS = 300;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ── Index Sync ────────────────────────────────────────────────────────────────

/**
 * Fetches the CMS DKAN index and populates nadac_index with all known
 * (as_of_date, dataset_id) pairs. Safe to call repeatedly — uses INSERT OR IGNORE.
 * Returns count of new entries added.
 */
export async function syncIndex() {
  console.log('[sync] Fetching NADAC DKAN index…');
  let entries;
  try {
    const r = await fetch(DKAN_INDEX_URL);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    entries = await r.json();
  } catch (err) {
    logSync('index_sync', `Failed to fetch index: ${err.message}`, 0, 'error');
    throw err;
  }

  // Each entry: { name, date: "2025-01-01" (or "12/11/2013"), link: "https://.../{uuid}/data?..." }
  let added = 0;
  for (const entry of entries) {
    const link = entry.link || '';

    // Extract dataset UUID from the URL path
    const idMatch = link.match(/\/dataset\/([a-f0-9-]{36})\//);
    if (!idMatch) continue;
    const dataset_id = idMatch[1];

    // Use the entry's own date field; normalise MM/DD/YYYY → YYYY-MM-DD
    let as_of_date = entry.date || '';
    if (!as_of_date) continue;
    if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(as_of_date)) {
      const [m, d, y] = as_of_date.split('/');
      as_of_date = `${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`;
    }

    const before = getDb().prepare('SELECT 1 FROM nadac_index WHERE as_of_date=?').get(as_of_date);
    if (!before) {
      upsertIndexEntry(as_of_date, dataset_id);
      added++;
    }
  }

  console.log(`[sync] Index sync complete — ${added} new dates added (${entries.length} total in CMS)`);
  logSync('index_sync', `${entries.length} CMS entries, ${added} new`, added, 'ok');
  return added;
}

// ── NDC Backfill ──────────────────────────────────────────────────────────────

/**
 * Fetches ALL historical NADAC prices for a given NDC-11 across every
 * dataset in the index. Stores results in nadac_prices.
 * Skips datasets already covered if NDC is already fully backfilled.
 */
export async function backfillNdc(ndc) {
  const existing = getNdcCacheEntry(ndc);
  if (existing?.backfilled) {
    console.log(`[sync] NDC ${ndc} already backfilled — skipping full backfill`);
    return 0;
  }

  console.log(`[sync] Starting full backfill for NDC ${ndc}…`);
  const allDates = getIndexedDates(); // [{as_of_date, dataset_id}]

  // Group by dataset_id to minimise API calls (one call per dataset covers all its weeks)
  const byDataset = {};
  for (const { as_of_date, dataset_id } of allDates) {
    if (!byDataset[dataset_id]) byDataset[dataset_id] = { dataset_id, dates: [] };
    byDataset[dataset_id].dates.push(as_of_date);
  }

  let totalAdded = 0;
  const datasets = Object.values(byDataset);
  console.log(`[sync] ${datasets.length} unique datasets to query for NDC ${ndc}`);

  for (const { dataset_id } of datasets) {
    const rows = await fetchNdcFromDataset(ndc, dataset_id);
    if (rows.length) {
      totalAdded += insertPricesBulk(rows);
    }
    await sleep(DELAY_MS);
  }

  upsertNdcCache(ndc, true, new Date().toISOString().slice(0, 10));
  console.log(`[sync] Backfill complete for NDC ${ndc} — ${totalAdded} rows stored`);
  logSync('ndc_backfill', `NDC ${ndc}`, totalAdded, 'ok');
  return totalAdded;
}

// ── Weekly Incremental Update ─────────────────────────────────────────────────

/**
 * Checks the CMS index for any as_of_dates newer than what's in the DB,
 * then fetches those new weeks for all cached NDCs.
 * This is what the Tuesday 9 PM cron runs.
 */
export async function weeklyUpdate() {
  console.log('[sync] Starting weekly update…');

  // Step 1: Refresh the index to discover any new weekly files
  await syncIndex();

  // Step 2: Find new dates not yet in nadac_prices for any NDC
  const latestInDb = getLatestAsOfDate();
  const allDates   = getIndexedDates();
  const newDates   = latestInDb
    ? allDates.filter(d => d.as_of_date > latestInDb)
    : allDates;

  if (!newDates.length) {
    console.log('[sync] No new NADAC dates found — already up to date');
    logSync('weekly_update', 'No new dates', 0, 'ok');
    return 0;
  }

  console.log(`[sync] ${newDates.length} new date(s) to fetch: ${newDates.map(d => d.as_of_date).join(', ')}`);

  // Step 3: For each cached NDC, fetch the new weeks
  const cachedNdcs = getAllCachedNdcs();
  if (!cachedNdcs.length) {
    console.log('[sync] No cached NDCs — nothing to update yet');
    logSync('weekly_update', 'No cached NDCs', 0, 'ok');
    return 0;
  }

  // Group new dates by dataset_id
  const byDataset = {};
  for (const { as_of_date, dataset_id } of newDates) {
    if (!byDataset[dataset_id]) byDataset[dataset_id] = { dataset_id, dates: [] };
    byDataset[dataset_id].dates.push(as_of_date);
  }

  let totalAdded = 0;
  for (const ndc of cachedNdcs) {
    for (const { dataset_id } of Object.values(byDataset)) {
      const rows = await fetchNdcFromDataset(ndc, dataset_id);
      if (rows.length) totalAdded += insertPricesBulk(rows);
      await sleep(DELAY_MS);
    }
    upsertNdcCache(ndc, true, new Date().toISOString().slice(0, 10));
    console.log(`[sync] Updated NDC ${ndc}`);
  }

  console.log(`[sync] Weekly update complete — ${totalAdded} new rows for ${cachedNdcs.length} NDCs`);
  logSync('weekly_update', `${cachedNdcs.length} NDCs, ${newDates.length} new dates`, totalAdded, 'ok');
  return totalAdded;
}

// ── Internal: fetch one NDC from one dataset ──────────────────────────────────

async function fetchNdcFromDataset(ndc, datasetId, pageSize = 1000) {
  const base = DKAN_QUERY(datasetId);
  let offset = 0;
  const allRows = [];

  while (true) {
    const params = new URLSearchParams({
      'conditions[0][property]': 'ndc',
      'conditions[0][value]':    ndc,
      'conditions[0][operator]': '=',
      'sort[0][property]':       'as_of_date',
      'sort[0][order]':          'asc',
      'limit':                   String(pageSize),
      'offset':                  String(offset),
    });

    let data;
    try {
      const r = await fetch(`${base}?${params}`, { headers: { Accept: 'application/json' } });
      if (!r.ok) {
        console.warn(`[sync] Dataset ${datasetId} returned HTTP ${r.status} for NDC ${ndc}`);
        break;
      }
      data = await r.json();
    } catch (err) {
      console.warn(`[sync] Fetch error for dataset ${datasetId}, NDC ${ndc}: ${err.message}`);
      break;
    }

    const rows = data.results || [];
    allRows.push(...rows);

    // Stop if we got fewer rows than the page size (last page)
    if (rows.length < pageSize) break;
    offset += pageSize;
    await sleep(DELAY_MS);
  }

  return allRows;
}

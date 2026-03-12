import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getPricesForNdc, getLatestAsOfDate, getIndexedDates, checkNdcsCoverage } from './backend/db.mjs';
import { syncIndex, backfillNdc } from './backend/sync.mjs';
import { startScheduler, getSchedulerStatus, runWeeklySync } from './backend/scheduler.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = 3001;

const MIME = {
  '.html': 'text/html',
  '.css':  'text/css',
  '.js':   'application/javascript',
  '.mjs':  'application/javascript',
  '.json': 'application/json',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
  '.woff2':'font/woff2',
};

// ── Bootstrap: sync index on startup, then start weekly scheduler ─────────────

(async () => {
  console.log('[server] Syncing NADAC index on startup…');
  try {
    await syncIndex();
  } catch (err) {
    console.warn('[server] Index sync failed on startup:', err.message);
  }
  startScheduler();
  // Kick off market data build in background — non-blocking
  buildMarketData().catch(err => console.warn('[market] Startup build failed:', err.message));
})();

// ── JSON response helper ──────────────────────────────────────────────────────

function json(res, statusCode, body) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(body));
}

// ── API route handlers ────────────────────────────────────────────────────────

async function handleApi(req, res) {
  const url    = new URL(req.url, `http://localhost:${PORT}`);
  const route  = url.pathname;

  // GET /api/nadac?ndc=00378718505[&limit=260]
  // Returns full price history for a specific NDC-11 from the local database.
  // If not yet cached, triggers a background backfill and returns CMS live data.
  if (route === '/api/nadac' && req.method === 'GET') {
    const ndc   = url.searchParams.get('ndc');
    const limit = parseInt(url.searchParams.get('limit') || '260', 10);

    if (!ndc || !/^\d{11}$/.test(ndc)) {
      return json(res, 400, { error: 'ndc must be an 11-digit string' });
    }

    // Return cached data immediately
    const rows = getPricesForNdc(ndc, limit);

    // If not backfilled yet, trigger it in the background (don't block the response)
    const { getNdcCacheEntry } = await import('./backend/db.mjs');
    const cacheEntry = getNdcCacheEntry(ndc);
    if (!cacheEntry?.backfilled) {
      backfillNdc(ndc).catch(err =>
        console.warn(`[server] Background backfill failed for ${ndc}:`, err.message)
      );
    }

    return json(res, 200, {
      ndc,
      count:       rows.length,
      backfilled:  cacheEntry?.backfilled === 1,
      last_synced: cacheEntry?.last_synced || null,
      results:     rows,
    });
  }

  // GET /api/nadac/coverage?ndcs=00378718505,00093005401,...
  // Returns which of the given NDC-11s have at least one price row in the DB.
  if (route === '/api/nadac/coverage' && req.method === 'GET') {
    const raw = url.searchParams.get('ndcs') || '';
    const ndcs = raw.split(',').map(s => s.trim()).filter(s => /^\d{11}$/.test(s));
    if (!ndcs.length) return json(res, 400, { error: 'ndcs param required (comma-separated 11-digit NDCs)' });
    const covered = checkNdcsCoverage(ndcs);
    return json(res, 200, { covered });
  }

  // GET /api/nadac/status
  // Returns sync status, latest date in DB, total cached NDCs
  if (route === '/api/nadac/status' && req.method === 'GET') {
    const { getAllCachedNdcs } = await import('./backend/db.mjs');
    return json(res, 200, {
      latest_date:  getLatestAsOfDate(),
      total_dates:  getIndexedDates().length,
      cached_ndcs:  getAllCachedNdcs().length,
      scheduler:    getSchedulerStatus(),
    });
  }

  // POST /api/nadac/sync
  // Manually trigger a full weekly update (for admin use)
  if (route === '/api/nadac/sync' && req.method === 'POST') {
    runWeeklySync().catch(err =>
      console.warn('[server] Manual sync error:', err.message)
    );
    return json(res, 202, { message: 'Weekly sync triggered in background' });
  }

  // GET /api/market/movers
  // Returns top-10 WoW price increases, top-10 decreases, and new NDC-11s
  if (route === '/api/market/movers' && req.method === 'GET') {
    const now = Date.now();
    if (!_marketCache || (now - _marketCacheTime) > MARKET_CACHE_TTL_MS) {
      buildMarketData().catch(() => {});
      if (!_marketCache) {
        return json(res, 202, { status: 'loading', message: 'Market data is being compiled — check back in 30 seconds' });
      }
    }
    return json(res, 200, { status: 'ok', ..._marketCache });
  }

  return json(res, 404, { error: 'Unknown API route' });
}

// ── Market data cache ─────────────────────────────────────────────────────────

let _marketCache    = null;
let _marketCacheTime = 0;
let _marketBuilding  = false;
const MARKET_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

async function fetchFullDataset(datasetId, asOfDate) {
  const base = `https://data.medicaid.gov/api/1/datastore/query/${datasetId}/0`;
  const PAGE = 2000;
  let offset = 0;
  const all = [];
  while (true) {
    const params = new URLSearchParams({
      'conditions[0][property]': 'as_of_date',
      'conditions[0][value]':    asOfDate,
      'conditions[0][operator]': '=',
      limit:  String(PAGE),
      offset: String(offset),
    });
    let data;
    try {
      const r = await fetch(`${base}?${params}`, { headers: { Accept: 'application/json' } });
      if (!r.ok) break;
      data = await r.json();
    } catch { break; }
    const rows = data.results || [];
    all.push(...rows);
    if (rows.length < PAGE) break;
    offset += PAGE;
    await new Promise(r => setTimeout(r, 150));
  }
  return all;
}

async function buildMarketData() {
  if (_marketBuilding) return;
  _marketBuilding = true;
  try {
    console.log('[market] Building market data from CMS…');
    const allDates = getIndexedDates();
    if (allDates.length < 2) {
      console.log('[market] Not enough index dates — skipping');
      return;
    }
    const latestDate = allDates[allDates.length - 1];
    const priorDate  = allDates[allDates.length - 2];
    console.log(`[market] Fetching ${latestDate.as_of_date} and ${priorDate.as_of_date}…`);

    const [latestRows, priorRows] = await Promise.all([
      fetchFullDataset(latestDate.dataset_id, latestDate.as_of_date),
      fetchFullDataset(priorDate.dataset_id,  priorDate.as_of_date),
    ]);
    console.log(`[market] ${latestRows.length} latest rows, ${priorRows.length} prior rows`);

    const priorMap = new Map();
    for (const row of priorRows) {
      if (row.ndc) priorMap.set(row.ndc, parseFloat(row.nadac_per_unit) || 0);
    }

    const changes = [];
    for (const row of latestRows) {
      const curr = parseFloat(row.nadac_per_unit);
      if (!curr || curr <= 0) continue;
      const prev = priorMap.get(row.ndc);
      if (prev > 0) {
        const pct = (curr - prev) / prev * 100;
        if (Math.abs(pct) > 0.01) {
          changes.push({
            ndc:          row.ndc,
            description:  row.ndc_description || '',
            pricing_unit: row.pricing_unit || '',
            current_price: curr,
            prior_price:   prev,
            pct_change:    pct,
          });
        }
      }
    }
    changes.sort((a, b) => b.pct_change - a.pct_change);

    const newNdcs = latestRows
      .filter(row => !priorMap.has(row.ndc) && parseFloat(row.nadac_per_unit) > 0)
      .map(row => ({
        ndc:          row.ndc,
        description:  row.ndc_description || '',
        pricing_unit: row.pricing_unit || '',
        current_price: parseFloat(row.nadac_per_unit),
      }))
      .sort((a, b) => b.current_price - a.current_price)
      .slice(0, 100);

    const increases = changes.filter(c => c.pct_change > 0).slice(0, 10);
    const decreases = changes.filter(c => c.pct_change < 0)
                             .sort((a, b) => a.pct_change - b.pct_change)
                             .slice(0, 10);

    _marketCache = {
      latest_date:    latestDate.as_of_date,
      prior_date:     priorDate.as_of_date,
      increases,
      decreases,
      new_ndcs:       newNdcs,
      total_ndcs:     latestRows.length,
      total_changes:  changes.length,
      total_increases: increases.length,
      total_decreases: decreases.length,
    };
    _marketCacheTime = Date.now();
    console.log(`[market] Cache ready — ${changes.length} movers, ${newNdcs.length} new NDCs`);
  } catch (err) {
    console.warn('[market] Build failed:', err.message);
  } finally {
    _marketBuilding = false;
  }
}

// ── HTTP server ───────────────────────────────────────────────────────────────

http.createServer(async (req, res) => {
  // API routes
  if (req.url.startsWith('/api/')) {
    return handleApi(req, res);
  }

  // Static file serving
  let urlPath = req.url.split('?')[0];
  if (urlPath === '/') urlPath = '/index.html';
  const filePath    = path.join(__dirname, urlPath);
  const ext         = path.extname(filePath);
  const contentType = MIME[ext] || 'text/plain';

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('404 Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(data);
  });
}).listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});

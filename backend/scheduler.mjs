/**
 * scheduler.mjs — Automated weekly NADAC sync
 *
 * Runs weeklyUpdate() every Wednesday at 8:00 PM Eastern Time.
 * CMS publishes new NADAC files on Wednesdays (typically morning/afternoon).
 * Running at 8 PM gives CMS the full day to publish before we sync.
 *
 * Cron expression: "0 20 * * 3"
 *   minute=0, hour=20 (8 PM), any day-of-month, any month, weekday=3 (Wednesday)
 *   Timezone: America/New_York (handles EST/EDT automatically)
 *
 * Usage: imported by serve.mjs so the scheduler starts with the server.
 *        Can also be run standalone: node backend/scheduler.mjs
 */

import cron from 'node-cron';
import { syncIndex, weeklyUpdate } from './sync.mjs';
import { getLastSyncLog } from './db.mjs';

// ── Schedule ──────────────────────────────────────────────────────────────────

export function startScheduler() {
  // Wednesday 8:00 PM Eastern — after CMS publishes the week's NADAC file
  const task = cron.schedule('0 20 * * 3', runWeeklySync, {
    timezone: 'America/New_York',
    scheduled: true,
  });

  console.log('[scheduler] Weekly sync scheduled — every Wednesday at 8:00 PM Eastern');
  return task;
}

// ── Manual trigger (for testing / one-off runs) ───────────────────────────────

export async function runWeeklySync() {
  const start = Date.now();
  console.log(`\n[scheduler] ── Weekly NADAC sync starting at ${new Date().toISOString()} ──`);
  try {
    const added = await weeklyUpdate();
    const elapsed = ((Date.now() - start) / 1000).toFixed(1);
    console.log(`[scheduler] ── Sync complete in ${elapsed}s — ${added} new rows ──\n`);
  } catch (err) {
    console.error(`[scheduler] ── Sync FAILED: ${err.message} ──\n`);
  }
}

// ── Status helper ─────────────────────────────────────────────────────────────

export function getSchedulerStatus() {
  const lastIndex  = getLastSyncLog('index_sync');
  const lastUpdate = getLastSyncLog('weekly_update');
  return {
    next_run: 'Wednesday 8:00 PM Eastern',
    last_index_sync:   lastIndex  ? { at: lastIndex.run_at,  status: lastIndex.status  } : null,
    last_weekly_update: lastUpdate ? { at: lastUpdate.run_at, status: lastUpdate.status,
                                       rows_added: lastUpdate.rows_added } : null,
  };
}

// ── Standalone entry point ────────────────────────────────────────────────────

if (process.argv[1] && process.argv[1].endsWith('scheduler.mjs')) {
  const arg = process.argv[2];

  if (arg === '--run-now') {
    // node backend/scheduler.mjs --run-now
    console.log('[scheduler] Manual trigger: running weekly sync now…');
    runWeeklySync().then(() => process.exit(0));

  } else if (arg === '--sync-index') {
    // node backend/scheduler.mjs --sync-index
    console.log('[scheduler] Manual trigger: syncing index only…');
    syncIndex().then(() => process.exit(0));

  } else {
    // node backend/scheduler.mjs  (keep alive, wait for cron)
    startScheduler();
    console.log('[scheduler] Running standalone — press Ctrl+C to stop');
  }
}

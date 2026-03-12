import puppeteer from './node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHROME = 'C:/Users/Brittany/.cache/puppeteer/chrome/win64-145.0.7632.77/chrome-win64/chrome.exe';
const SAVE_DIR = path.join(__dirname, 'temporary screenshots');
if (!fs.existsSync(SAVE_DIR)) fs.mkdirSync(SAVE_DIR, { recursive: true });

const existing = fs.readdirSync(SAVE_DIR).filter(f => f.endsWith('.png'));
const nums = existing.map(f => parseInt(f.match(/^screenshot-(\d+)/)?.[1] || '0')).filter(n => !isNaN(n));
let next = nums.length ? Math.max(...nums) + 1 : 1;

// NDC-11s confirmed in NADAC CMS data
const TESTS = [
  { drug: 'metformin',    ndc11: '00378718505', acTerm: 'Metformin Hydrochloride' },
  { drug: 'lisinopril',   ndc11: '00591040701', acTerm: 'Lisinopril' },
  { drug: 'atorvastatin', ndc11: '00093505610', acTerm: 'Atorvastatin Calcium' },
];

// Pre-trigger backfills for all three NDCs
console.log('Pre-triggering backfills…');
for (const { ndc11 } of TESTS) {
  try { await fetch(`http://localhost:3001/api/nadac?ndc=${ndc11}&limit=1`); } catch {}
}
console.log('Waiting 90s for backfills to build history…');
await new Promise(r => setTimeout(r, 90000));

// Check how many rows we got for each NDC
for (const { drug, ndc11 } of TESTS) {
  try {
    const r = await fetch(`http://localhost:3001/api/nadac?ndc=${ndc11}&limit=700`);
    const j = await r.json();
    console.log(`  ${drug} (${ndc11}): ${j.results?.length ?? 0} rows in DB`);
  } catch {}
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--disable-setuid-sandbox'],
  headless: true,
});

async function wait(ms) { return new Promise(r => setTimeout(r, ms)); }

for (const { drug, ndc11, acTerm } of TESTS) {
  console.log(`\n── ${drug} (NDC-11: ${ndc11}) ──`);
  const page = await browser.newPage();
  page.on('pageerror', err => console.log(`  [JS err] ${err.message.slice(0,80)}`));
  await page.setViewport({ width: 1440, height: 900 });
  await page.goto('http://localhost:3001', { waitUntil: 'networkidle2', timeout: 30000 });
  await wait(500);

  // Step 1: Call acSelect directly (it's a global function)
  // acSelect fetches FDA records and sets state.ingredient + populates NDC-11 picker
  console.log(`  Calling acSelect("${acTerm}")…`);
  await page.evaluate((term) => window.acSelect(term), acTerm);

  // Step 2: Wait for the FDA NDC spinner to clear (acSelect sets/clears it)
  await page.waitForFunction(() => {
    const s = document.getElementById('ac-spinner');
    return s && !s.classList.contains('visible');
  }, { timeout: 20000 }).catch(() => console.log('  WARN: spinner timeout'));
  await wait(500);

  // Step 3: Verify state and picker
  const state = await page.evaluate(() => {
    const sel = document.getElementById('inp-ndc11');
    const opts = [...(sel?.options || [])];
    const enabledNdcs = opts.filter(o => o.value && !o.disabled).map(o => o.value).slice(0, 5);
    return {
      ingredient: document.getElementById('inp-ingredient')?.value,
      pickerTotal: opts.length,
      firstNdcs: enabledNdcs,
    };
  });
  console.log(`  ingredient="${state.ingredient}", picker=${state.pickerTotal} opts`);
  console.log(`  First enabled NDCs: ${state.firstNdcs.join(', ')}`);

  // Step 4: Select the specific NDC-11 — if it's in the picker, great.
  // Either way, set state and call refresh via the exposed helper.
  const pickFound = await page.evaluate((targetNdc) => {
    const sel = document.getElementById('inp-ndc11');
    if (sel) {
      // Add the option if not already present
      let opt = [...sel.options].find(o => o.value === targetNdc);
      if (!opt) {
        opt = new Option(targetNdc, targetNdc);
        sel.add(opt, 1);
      }
      sel.value = targetNdc;
      // Try the built-in onchange handler first
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    // Always set state directly via helper and call refresh
    if (window._selectNdc11) {
      window._selectNdc11(targetNdc); // sets state.selectedNdc11 + calls refreshForNdc11
      return 'helper called';
    }
    return 'no helper';
  }, ndc11);
  console.log(`  _selectNdc11: ${pickFound}`);

  // Step 5: Wait generously for all API calls + rendering
  console.log(`  Waiting 20s for data and rendering…`);
  await wait(20000);

  const info = await page.evaluate(() => ({
    badge:  document.getElementById('chart-data-badge')?.textContent,
    nadac:  document.getElementById('m-nadac-val')?.textContent?.trim(),
    vol:    document.getElementById('m-vol-val')?.textContent?.trim(),
    weekly: document.getElementById('m-weekly-val')?.textContent?.trim(),
  }));
  console.log(`  Badge: "${info.badge}" | NADAC: ${info.nadac} | Vol: ${info.vol}`);

  const label = `${drug}-${ndc11.slice(-4)}`;
  const outFile = path.join(SAVE_DIR, `screenshot-${next++}-${label}.png`);
  await page.screenshot({ path: outFile, fullPage: true });
  console.log(`  Saved: ${outFile}`);
  await page.close();
}

await browser.close();
console.log('\nAll done.');

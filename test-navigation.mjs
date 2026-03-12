import puppeteer from './node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHROME = 'C:/Users/Brittany/.cache/puppeteer/chrome/win64-145.0.7632.77/chrome-win64/chrome.exe';
const SS = p => path.join(__dirname, 'temporary screenshots', p);

const browser = await puppeteer.launch({ executablePath: CHROME, args: ['--no-sandbox'], headless: true });
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900 });
await page.goto('http://localhost:3001', { waitUntil: 'networkidle2', timeout: 30000 });

// Navigate to Market Monitor
await page.click('#tab-market');
await new Promise(r => setTimeout(r, 4000));

// Collect the first 4 NDC-11 links from the "New NDC-11s" table
const ndcLinks = await page.$$eval('td[onclick*="navigateToDrug"]', els =>
  els.slice(0, 4).map(el => {
    const m = el.getAttribute('onclick').match(/navigateToDrug\('([^']+)','([^']+)'\)/);
    return m ? { ndc: m[1], desc: m[2] } : null;
  }).filter(Boolean)
);
console.log('NDC-11s to test:', ndcLinks.map(n => n.ndc));

for (let i = 0; i < ndcLinks.length; i++) {
  const { ndc, desc } = ndcLinks[i];
  console.log(`\nTesting ${ndc} (${desc})`);

  // Call navigateToDrug directly (async — don't await, just fire and wait)
  page.evaluate((n, d) => navigateToDrug(n, d), ndc, desc).catch(() => {});
  await new Promise(r => setTimeout(r, 14000));

  // Read back the UI state
  const state = await page.evaluate(() => ({
    brand:   document.getElementById('inp-ingredient')?.value,
    generic: document.getElementById('inp-generic')?.value,
    combo:   document.getElementById('inp-combo')?.value,
    ndc11:   document.getElementById('inp-ndc11')?.value,
    hint:    document.getElementById('hint-ndc11')?.textContent,
  }));
  console.log('  brand:', state.brand || '(empty)');
  console.log('  generic:', state.generic || '(empty)');
  console.log('  combo:', state.combo || '(All Strengths & Forms)');
  console.log('  ndc11 selected:', state.ndc11 || '(none)');
  console.log('  picker hint:', state.hint);

  await page.screenshot({ path: SS(`screenshot-nav-test-${i+1}-${ndc}.png`) });
  console.log(`  Screenshot saved`);

  // Go back to market monitor for next test
  await page.click('#tab-market');
  await new Promise(r => setTimeout(r, 2000));
}

await browser.close();
console.log('\nDone.');

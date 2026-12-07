// The personal optimiser: with enough history it fits FSRS-7 weights in a worker, saves them,
// and rebuilds card memory; with too little it explains why and stays disabled.
const { chromium } = require('playwright');
const path = require('path');
const assert = require('assert/strict');
const BASE = process.env.BASE || 'http://localhost:4173/';

// A simulated student: each card has a true memory that grows with each success
function simulate(cards = 160, seedReviews = 9) {
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const DAY = 86400000;
  const start = Date.UTC(2025, 0, 1, 12);
  const out = [];
  for (let c = 1; c <= cards; c++) {
    let t = start + c * 3600000;
    let s = 1 + rand() * 2;
    for (let i = 0; i < seedReviews; i++) {
      const elapsed = i === 0 ? 0 : (t - out.at(-1).time) / DAY;
      const recalled = i === 0 ? rand() > 0.3 : rand() < Math.pow(0.9, elapsed / s);
      const rating = !recalled ? 1 : rand() < 0.15 ? 4 : rand() < 0.15 ? 2 : 3;
      out.push({ id: `${c}-${i}`, cid: 9000 + c, time: t, rating, state: i === 0 ? 0 : 2, duration: 5000, first: i === 0 || undefined });
      s = recalled ? s * (2 + rand() * 1.5) : Math.max(0.5, s * 0.3);
      t += Math.max(1, Math.round(s * (0.6 + rand()))) * DAY;
    }
  }
  return out;
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  // Too little history: the button is off and the screen says why
  await page.goto(BASE + '#/settings');
  await page.waitForSelector('text=Fit to my memory');
  assert.equal(await page.isDisabled('button:has-text("Fit to my memory")'), true);
  console.log('empty:', await page.textContent('.optimizer .note'));

  // Import a deck (so some real cards exist), then seed a long history and fit
  await page.goto(BASE + '#/');
  await page.setInputFiles('input[accept=".apkg,.colpkg,.zip"]', path.resolve('test/fixtures/modern.apkg'));
  await page.waitForSelector('.deck-name >> text=Medicine');
  const rows = simulate();
  await page.evaluate((rows) => new Promise((res, rej) => {
    const open = indexedDB.open('anki-ai');
    open.onsuccess = () => {
      const tx = open.result.transaction('ankiHistory', 'readwrite');
      for (const r of rows) tx.objectStore('ankiHistory').put(r);
      tx.oncomplete = () => (open.result.close(), res());
      tx.onerror = () => rej(tx.error);
    };
  }), rows);
  await page.goto(BASE + '#/settings');
  await page.reload();
  await page.waitForSelector('text=Fit to my memory');
  console.log('seeded:', await page.textContent('.optimizer .note'));
  assert.equal(await page.isDisabled('button:has-text("Fit to my memory")'), false);

  const t0 = Date.now();
  await page.click('button:has-text("Fit to my memory")');
  await page.waitForSelector('.optimizer .opt-bar:not([hidden])');
  await page.waitForFunction(() => !document.querySelector('button.primary[disabled]') && document.querySelector('.opt-bar')?.hidden, null, { timeout: 120000 });
  const note = await page.textContent('.optimizer .note');
  console.log('toast:', await page.textContent('#toast').catch(() => null));
  console.log(`fitted in ${((Date.now() - t0) / 1000).toFixed(1)}s:`, note);
  const settings = await page.evaluate(() => new Promise((res) => {
    const open = indexedDB.open('anki-ai');
    open.onsuccess = () => {
      const req = open.result.transaction('kv').objectStore('kv').get('settings');
      req.onsuccess = () => res(req.result?.value ?? req.result);
    };
  }));
  assert.ok(settings.fsrsOptimizedAt, 'the run is recorded');
  if (settings.fsrsWeights) {
    assert.equal(settings.fsrsWeights.length, 34);
    assert.ok(settings.fsrsWeights.every(Number.isFinite));
    assert.match(note, /fitted to your memory/);
    assert.equal(await page.isVisible('button:has-text("Use standard weights")'), true);
    console.log('weights:', settings.fsrsWeights.map((w) => w.toFixed(3)).join(' '));

    // Studying still works with the fitted weights
    await page.goto(BASE + '#/');
    await page.click('.deck-name >> text=Medicine');
    await page.click('.answer-bar .show');
    const labels = await page.$$eval('.answer-bar button', (b) => b.map((x) => x.textContent.trim()));
    console.log('intervals with fitted weights:', labels.join(' | '));
    assert.equal(labels.length, 4);

    await page.goto(BASE + '#/settings');
    await page.click('button:has-text("Use standard weights")');
    await page.waitForSelector('.optimizer .note >> text=standard FSRS-7 weights');
  }
  console.log('errors:', errors.length ? errors : 'none');
  assert.equal(errors.length, 0);
  await browser.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

// "Connection error" explained: blocked host (ad blocker, VPN) vs an OpenAI refusal browsers can't read.
const { chromium, devices } = require('playwright');
const path = require('path');
const assert = require('assert/strict');
const BASE = process.env.BASE || 'http://localhost:4173/';

(async () => {
  const browser = await chromium.launch();
  const run = async (provider, route) => {
    const ctx = await browser.newContext({ ...devices['Pixel 7'] });
    await ctx.route(/api\.openai\.com|api\.anthropic\.com|openrouter\.ai/, route);
    const page = await ctx.newPage();
    await page.goto(BASE + '#/');
    await page.evaluate(async (provider) => {
      const o = indexedDB.open('anki-ai');
      await new Promise((r) => (o.onsuccess = r));
      const tx = o.result.transaction('kv', 'readwrite');
      tx.objectStore('kv').put({ key: 'settings', value: { provider, anthropicKey: 'k', openaiKey: 'k', openrouterKey: 'k' } });
      await new Promise((r) => (tx.oncomplete = r));
    }, provider);
    await page.reload();
    await page.setInputFiles('input[accept=".apkg,.colpkg,.zip"]', path.resolve('test/fixtures/modern.apkg'));
    await page.click('.deck-name >> text=Medicine');
    await page.waitForSelector('.answer-bar .show');
    await page.click('.topbar .icon-btn[aria-label=More]');
    await page.click('.popup-menu >> text=Ask Aristotle (typing)');
    await page.fill('.composer textarea', 'what is this?');
    await page.press('.composer textarea', 'Enter');
    const msg = await page.waitForFunction(() => {
      const t = document.querySelector('#toast.show')?.textContent || '';
      return !/Imported/.test(t) && t;
    }, null, { timeout: 20000 });
    const text = await msg.jsonValue();
    await ctx.close();
    return text;
  };

  // Everything to the host blocked, as an ad blocker or firewall would
  const blocked = await run('openrouter', (r) => r.abort('blockedbyclient'));
  console.log('blocked:', blocked);
  assert.match(blocked, /Can't reach OpenRouter \(openrouter\.ai\)/);

  // OpenAI refuses the key, and its reply has no CORS header, so the page can't read it
  // (Playwright's fake replies skip CORS, so: the host answers, but the API call itself never gets a readable reply)
  const refused = await run('openai', (r) => (r.request().method() === 'GET' ? r.fulfill({ status: 200, body: 'ok' }) : r.abort('failed')));
  console.log('refused:', refused);
  assert.match(refused, /ChatGPT turned the request down/);

  await browser.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

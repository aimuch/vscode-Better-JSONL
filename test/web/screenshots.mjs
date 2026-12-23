// Makes the README screenshots (docs/screenshots/*.png) from the real webview bundle.
// Run: npm run screenshots
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startServer } from './server.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const out = `${root}docs/screenshots`;
const CHROME =
  process.env.CHROME_PATH ??
  ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find((p) => existsSync(p));
if (!CHROME) {
  console.error('No Chrome found. Set CHROME_PATH.');
  process.exit(2);
}

const server = await startServer(0);
const base = `http://127.0.0.1:${server.address().port}/test/web/harness.html?theme=dark`;
const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 })).newPage();

const report = (pred) => page.waitForFunction((src) => {
  const r = window.harness.lastReport();
  return r && new Function('r', `return (${src})(r)`)(r);
}, pred.toString());
const send = (msg) => page.evaluate((m) => window.harness.send(m), msg);
const shot = async (name) => {
  await page.mouse.move(640, 790);
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${out}/${name}.png` });
  console.log(`docs/screenshots/${name}.png`);
};

await page.goto(base);
await page.waitForFunction(() => window.harness && window.__posted.some((m) => m.type === 'ready'));
await page.evaluate(() => window.harness.load('events.jsonl'));
await report((r) => r.stats.parsed >= r.stats.lines);

// Formatted · Focus: lines 3 to 5 selected in the text editor, an invalid line below them.
await send({ type: 'selection', lines: [2, 3, 4], active: 4 });
await report((r) => r.active === 4 && r.selected.length === 3);
await page.hover('.formatted .row.first[data-r="4"]');
await page.waitForTimeout(250);
await page.screenshot({ path: `${out}/formatted.png` });
console.log('docs/screenshots/formatted.png');

// Grid: the "user" object of line 3 opened under its column, with its "roles" array.
await send({ type: 'selection', lines: [0], active: 0 });
await report((r) => r.active === 0);
await page.click('.toolbar [data-view="grid"]');
await report((r) => r.view === 'grid');
await page.locator('.grow[data-id="2"] .vchip').first().click();
await report((r) => r.grid.openCells === 1);
await page.locator('.gdetail .vchip').first().click();
await report((r) => r.grid.openCells === 2);
await shot('grid');

// Graph: two selected lines compared in one graph.
await send({ type: 'selection', lines: [2, 3], active: 3 });
await report((r) => r.active === 3 && r.selected.length === 2);
await page.click('.toolbar [data-view="graph"]');
await report((r) => r.view === 'graph' && r.graph && r.graph.nodes > 3);
await shot('graph');

// Fields sidebar: two levels ticked in a log file.
const svc = ['api', 'auth', 'billing', 'search'];
const log = Array.from({ length: 240 }, (_, i) => JSON.stringify({ id: 1000 + i, ts: new Date(Date.UTC(2026, 9, 27, 9, 0, i * 37)).toISOString(), level: i % 17 === 0 ? 'error' : i % 5 === 0 ? 'warn' : 'info', service: svc[i % 4], ms: Math.round(40 + 900 * Math.abs(Math.sin(i * 1.7))), user: { name: ['Ada', 'Mo', 'Lin'][i % 3] } })).join('\n');
await page.goto(base);
await page.waitForFunction(() => window.harness && window.__posted.some((m) => m.type === 'ready'));
await page.evaluate((text) => window.harness.load('logs.jsonl', { text, isJsonl: true }), log);
await report((r) => r.fileName === 'logs.jsonl' && r.stats.parsed >= r.stats.lines);
await page.click('.fields-btn');
await page.click('.flds-item[data-f="level"] .flds-row');
await page.click('.flds-item[data-f="ms"] .flds-row');
await page.locator('.flds-item[data-f="level"] .flds-val').nth(1).click();
await page.locator('.flds-item[data-f="level"] .flds-val').nth(2).click();
await report((r) => r.query.includes(' or '));
await shot('fields');

await browser.close();
server.close();

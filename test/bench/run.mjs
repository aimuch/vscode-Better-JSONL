// Speed of a large file in the real webview (Chrome): `node test/bench/run.mjs [MB]`, 60 MB unless told otherwise.
// Each time is also given in "passes": 1 pass is the time this computer needs for JSON.parse of every
// line. That number is nearly the same on slow and fast computers, so `--check` can compare it with
// the limits below (CI does): a change that makes something much slower fails.
import * as esbuild from 'esbuild';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { workerSource } from '../../esbuild-worker.mjs';
import { startServer } from '../web/server.mjs';

const CHROME =
  process.env.CHROME_PATH ??
  ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find((p) => existsSync(p));
const MB = Number(process.argv.slice(2).find((a) => /^\d+$/.test(a)) ?? 60);
const check = process.argv.includes('--check');

/** The most passes a step may take: about three times what it takes now. */
const LIMITS = {
  'first lines on screen': 2,
  'whole file read': 6,
  'search: text': 2,
  'search: rare text': 2,
  'search: field': 0.5,
  'search: jq': 0.5,
  'search: jq that reads every record': 12,
  'grid: sort numbers': 1,
  'grid: sort texts': 22,
  'time window': 0.4,
  pivot: 1,
  SQL: 0.5,
  'field counts': 3.5,
  quality: 16,
};
/** The longest time the view may be blocked, in passes (and never under 50 ms). */
const BLOCK_LIMIT = 0.5;

if (!CHROME) {
  console.error('No Chrome found. Set CHROME_PATH.');
  process.exit(2);
}
await esbuild.build({ entryPoints: ['src/webview/style.css'], outfile: 'dist/webview.css', logLevel: 'error' });
const bundle = await esbuild.build({ entryPoints: ['test/bench/entry.ts'], bundle: true, write: false, format: 'iife', target: 'chrome114', minify: true, plugins: [workerSource(true)] });
const server = await startServer(0);
const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--enable-precise-memory-info', '--js-flags=--expose-gc'] });

async function measure() {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('**/dist/webview.js', (r) => r.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text }));
  await page.goto(`http://127.0.0.1:${server.address().port}/test/web/harness.html`);
  await page.waitForFunction(() => window.app && window.__posted.some((m) => m.type === 'ready'));
  const out = await page.evaluate(run, MB);
  if (errors.length) throw new Error(errors.join('\n'));
  await page.close();
  return out;
}

/** Runs in the page. */
async function run(mb) {
  const { app, harness } = window;
  const services = ['api', 'auth', 'billing', 'search', 'gateway', 'worker'];
  const words = 'checkout database query timeout retry upstream connection cache miss user session token request finished'.split(' ');
  const record = (i) => ({
    id: 1000 + i,
    ts: new Date(1.79e12 + i * 37).toISOString(),
    level: i % 97 === 0 ? 'error' : i % 11 === 0 ? 'warn' : 'info',
    service: services[(i * 7) % 6],
    ms: (i * 7919) % 2003,
    trace_id: `tr_${((i * 2654435761) >>> 0).toString(16)}`,
    msg: `${words[i % 13]} ${words[(i * 5) % 13]} ${words[(i * 11) % 13]}`,
    user: { id: `u_${i % 5000}`, plan: i % 3 ? 'free' : 'pro' },
  });
  const chunks = [];
  let bytes = 0;
  let n = 0;
  let pass = 0;
  while (bytes < mb * 1048576) {
    const lines = Array.from({ length: 20_000 }, () => JSON.stringify(record(n++)));
    // The yardstick: every line parsed once, the best of two.
    let best = Infinity;
    for (let k = 0; k < 2; k++) {
      const t0 = performance.now();
      for (const l of lines) JSON.parse(l);
      best = Math.min(best, performance.now() - t0);
    }
    pass += best;
    const data = new TextEncoder().encode(`${lines.join('\n')}\n`);
    chunks.push(data);
    bytes += data.length;
  }

  const blocks = [];
  new PerformanceObserver((l) => l.getEntries().forEach((e) => blocks.push(e.duration))).observe({ entryTypes: ['longtask'] });
  // One channel for all turns: thousands of them would be garbage that blocks the page when collected.
  const turns = [];
  const channel = new MessageChannel();
  channel.port1.onmessage = () => turns.shift()();
  const next = () =>
    new Promise((r) => {
      turns.push(r);
      channel.port2.postMessage(0);
    });
  const rest = (ms) => new Promise((r) => setTimeout(r, ms));
  const steps = {};
  const time = async (name, start, done = () => true) => {
    await rest(100);
    blocks.length = 0;
    const t0 = performance.now();
    start();
    while (!done()) {
      if (performance.now() - t0 > 60_000) throw new Error(`${name}: no end`);
      await next();
    }
    const ms = performance.now() - t0;
    await rest(60);
    steps[name] = { ms, block: Math.max(0, ...blocks) };
  };
  const heap = () => {
    window.gc();
    return Math.round(performance.memory.usedJSHeapSize / 1048576);
  };

  await time(
    'first lines on screen',
    () => {
      const doc = { uri: 'file:///bench.jsonl', fileName: 'bench.jsonl', languageId: 'jsonl', isJsonl: true, host: 'preview', large: { bytes, gzip: false }, readOnly: true };
      harness.send({ type: 'init', doc, text: '', version: 500, config: harness.config({ reports: false }) });
      // One piece per task: copying them all at once would block the page, which the real host does not do.
      let k = 0;
      const send = async () => {
        for (; k < chunks.length; k++) {
          harness.send({ type: 'chunk', version: 500, data: chunks[k], done: k === chunks.length - 1 });
          await next();
        }
      };
      void send();
    },
    () => !!document.querySelector('.formatted .row'),
  );
  await time('whole file read', () => undefined, () => app.model.complete);
  steps['whole file read'].ms += steps['first lines on screen'].ms;
  chunks.length = 0;
  const heapMB = heap();
  if (app.model.valid !== n) throw new Error(`${app.model.valid} of ${n} records`);

  const search = async (name, q, matches) => {
    await time(name, () => app.setQuery(q), () => !app.searching);
    let want = 0;
    for (let i = 0; i < n; i++) if (matches(record(i))) want++;
    if (app.matches.length !== want) throw new Error(`${name}: ${app.matches.length} matches, not ${want}`);
  };
  await search('search: text', 'upstream', (r) => r.msg.includes('upstream'));
  await search('search: rare text', 'tr_deadbe', (r) => r.trace_id.startsWith('tr_deadbe'));
  await search('search: field', 'level=error', (r) => r.level === 'error');
  await search('search: jq', '.ms > 1900 and .level == "error"', (r) => r.ms > 1900 && r.level === 'error');
  await search('search: jq that reads every record', '.trace_id | test("^tr_ab")', (r) => r.trace_id.startsWith('tr_ab'));
  app.setQuery('');
  app.setView('grid');
  const { grid } = app.views;
  const sort = (col, dir) => () => {
    app.state.grid.sort = { col, dir };
    grid.render();
  };
  await time('grid: sort numbers', sort('ms', -1), () => !grid.stopRows);
  if (app.model.value(grid.visibleRecordIds()[0]).ms !== 2002) throw new Error('the grid is not sorted');
  await time('grid: sort texts', sort('trace_id', 1), () => !grid.stopRows);
  app.state.grid.sort = null;
  grid.render();
  app.state.timelineOpen = true;
  app.paintTimeline();
  await time('time window', () => app.setTimelineRange([1.79e12 + (n / 2) * 37, 1.79e12 + n * 37]), () => grid.visibleRecordIds().length === n / 2);
  app.setTimelineRange(null);
  const panel = async (name, open, close) => {
    await time(name, open, () => !app.panels.busy);
    close();
  };
  await panel('pivot', () => app.panels.openPivot('service'), () => app.panels.closePivot());
  await time('SQL', () => app.setQuery('SELECT service, COUNT(*) AS n, AVG(ms) AS a FROM t GROUP BY service'), () => !app.searching);
  if (app.model.count !== 6) throw new Error('SQL: not 6 services');
  app.setQuery('');
  await time('field counts', () => app.toggleFields(true), () => !app.fieldsPanel.stopRun);
  app.toggleFields(false);
  await panel('quality', () => app.panels.openQuality(), () => app.panels.closeQuality());
  return { lines: n, mb: Math.round(bytes / 1048576), pass, steps, heapMB, heapEndMB: heap() };
}

function report(r) {
  console.log(`${r.mb} MB, ${r.lines.toLocaleString('en')} lines · 1 pass = ${r.pass.toFixed(0)} ms · heap ${r.heapMB} MB, at the end ${r.heapEndMB} MB`);
  const over = [];
  const allowedBlock = Math.max(50, r.pass * BLOCK_LIMIT);
  for (const [name, s] of Object.entries(r.steps)) {
    const passes = s.ms / r.pass;
    const slow = passes > LIMITS[name];
    // The browser reports a block only from 50 ms on.
    const stuck = s.block > allowedBlock;
    if (slow || stuck) over.push(name);
    console.log(`  ${name.padEnd(36)} ${s.ms.toFixed(0).padStart(6)} ms ${passes.toFixed(2).padStart(6)} passes${s.block ? `   blocked ${s.block.toFixed(0)} ms` : ''}${check && (slow || stuck) ? '   ✗ over the limit' : ''}`);
  }
  return over;
}

let over = report(await measure());
// A busy computer can make one run slow, not two.
if (check && over.length) {
  console.log(`\nOver the limit: ${over.join(', ')}. Measured again:`);
  const again = report(await measure());
  over = over.filter((x) => again.includes(x));
}
await browser.close();
server.close();
if (check && over.length) {
  console.error(`\nSlower than allowed: ${over.join(', ')}`);
  process.exit(1);
}

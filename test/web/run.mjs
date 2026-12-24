// Webview E2E: drives the real webview bundle in Chrome through the harness page.
// Output: test-results/web/*.png, test-results/web-e2e.json, test-results/report.html
import { existsSync } from 'node:fs';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startServer } from './server.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test-results/web`;
const CHROME =
  process.env.CHROME_PATH ??
  ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find((p) => existsSync(p));

if (!CHROME) {
  console.error('No Chrome found. Set CHROME_PATH.');
  process.exit(2);
}

await mkdir(outDir, { recursive: true });
const server = await startServer(0);
const base = `http://127.0.0.1:${server.address().port}/test/web/harness.html`;
const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const results = [];

class Check {
  constructor() {
    this.items = [];
  }
  eq(label, actual, expected) {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    this.items.push({ label, ok, actual, expected });
    return ok;
  }
  ok(label, cond, actual) {
    this.items.push({ label, ok: !!cond, actual });
    return !!cond;
  }
}

// `SHARD=2/3 node test/web/run.mjs` runs every third scenario, so shards can run side by side; `ONLY=W55,W56` picks some.
// Such a run prints its result and leaves the report files alone.
const [shard, shards] = (process.env.SHARD ?? '1/1').split('/').map(Number);
let scenarioNo = 0;

async function scenario(id, name, modes, fn) {
  if (scenarioNo++ % shards !== shard - 1) return;
  if (process.env.ONLY && !process.env.ONLY.split(',').includes(id)) return;
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  const check = new Check();
  const shots = [];
  const shot = async (label) => {
    const file = `${id}-${shots.length + 1}.png`;
    await page.screenshot({ path: `${outDir}/${file}` });
    shots.push({ file, label });
  };
  const t0 = Date.now();
  let crash;
  try {
    await fn({ page, check, shot });
  } catch (e) {
    crash = String(e && e.stack ? e.stack : e);
  }
  check.ok('no page errors', errors.length === 0, errors);
  const pass = !crash && check.items.every((c) => c.ok);
  results.push({ id, name, modes, pass, ms: Date.now() - t0, crash, checks: check.items, shots });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${name}${crash ? `\n  ${crash}` : ''}`);
  for (const c of check.items) if (!c.ok) console.log(`  ✗ ${c.label}: got ${JSON.stringify(c.actual)?.slice(0, 300)} want ${JSON.stringify(c.expected)}`);
  await context.close();
}

// ---------- helpers ----------

async function open(page, file, opts = {}) {
  await page.goto(`${base}?theme=${opts.theme ?? 'dark'}`);
  await page.waitForFunction(() => window.harness && window.__posted.some((m) => m.type === 'ready'));
  await page.evaluate(([f, o]) => window.harness.load(f, o), [file, { text: opts.text, config: opts.config }]);
  return report(page, (r) => r.version === 1);
}

/** Waits for a report that matches `pred` (a function run in Node on each new report). */
async function report(page, pred = () => true, timeout = 8000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await page.evaluate(() => window.harness.lastReport());
    if (last && pred(last)) return last;
    await page.waitForTimeout(40);
  }
  throw new Error(`report timeout; last=${JSON.stringify(last)}`);
}

async function complete(page) {
  return report(page, (r) => r.stats.parsed >= r.stats.lines);
}

const posted = (page, type) => page.evaluate((t) => window.harness.posted(t), type);
const send = (page, msg) => page.evaluate((m) => window.harness.send(m), msg);
const rowLocator = (page, r) => page.locator(`.formatted .row.first[data-r="${r}"]`);
const tabBtn = (page, view) => page.locator(`.toolbar [data-view="${view}"]`);

/** Runs an entry of the toolbar's Analyze menu. */
async function openTool(page, id) {
  await page.click('.tools-btn');
  await page.click(`.tools-menu [data-tool="${id}"]`);
}

// ---------- scenarios ----------

await scenario('W01', 'JSONL opens in Formatted · Focus; bad lines are marked, others render', ['F1', 'F4'], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl');
  const r = await complete(page);
  check.eq('view', r.view, 'formatted');
  check.eq('mode', r.expandMode, 'focus');
  check.eq('lines', r.stats.lines, 21);
  check.eq('valid', r.stats.valid, 18);
  check.eq('errors', r.stats.errors, 2);
  check.eq('blank lines are not errors', r.stats.blank, 1);
  check.eq('only the active record is expanded', r.formatted.expandedRecords, 1);
  const errRows = await page.locator('.formatted .row.err.first').count();
  check.eq('two error rows', errRows, 2);
  const msg = await page.locator('.formatted .err-msg').first().textContent();
  check.ok('error message names line and column', /line 6, col \d+/.test(msg), msg);
  const line7 = await rowLocator(page, 6).textContent();
  check.ok('line after the bad line renders', line7.includes('"id":1007'), line7);
  await shot('Focus mode: line 1 expanded, lines 6 and 21 marked invalid');
});

await scenario('W02', 'Click a line: it expands, the previous one collapses, the host gets "select"', ['F2'], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl');
  await complete(page);
  await rowLocator(page, 2).click({ position: { x: 300, y: 5 } });
  const r = await report(page, (x) => x.active === 2);
  check.eq('selected', r.selected, [2]);
  check.eq('expanded records', r.formatted.expandedRecords, 1);
  const sel = await posted(page, 'select');
  check.eq('host told to move the cursor', sel.at(-1), { type: 'select', line: 2 });
  const text = await page.locator('.formatted .rows').textContent();
  check.ok('big integer shown exactly (9007199254740993)', text.includes('9007199254740993'), text.match(/"trace": \S+/)?.[0]);
  await shot('Line 3 expanded after a click');
});

await scenario('W03', 'Shift-click selects a range; every selected line expands', [], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl');
  await complete(page);
  await rowLocator(page, 2).click({ position: { x: 300, y: 5 } });
  await report(page, (x) => x.active === 2);
  await rowLocator(page, 4).click({ position: { x: 300, y: 5 }, modifiers: ['Shift'] });
  const r = await report(page, (x) => x.active === 4);
  check.eq('selected range', r.selected, [2, 3, 4]);
  check.eq('three records expanded', r.formatted.expandedRecords, 3);
  await shot('Lines 3–5 selected and expanded');
});

await scenario('W04', 'Editor cursor sync: a "selection" message expands those lines and scrolls', ['F12'], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl');
  await complete(page);
  const before = (await posted(page, 'select')).length;
  await send(page, { type: 'selection', lines: [16, 17], active: 17 });
  const r = await report(page, (x) => x.active === 17);
  check.eq('selected from editor', r.selected, [16, 17]);
  check.eq('two expanded', r.formatted.expandedRecords, 2);
  const after = (await posted(page, 'select')).length;
  check.eq('no echo back to the editor (no loop)', after, before);
  await send(page, { type: 'selection', lines: [16, 17], active: 17 });
  await page.waitForTimeout(200);
  check.eq('same selection again is a no-op', (await posted(page, 'select')).length, before);
  await shot('Lines 17–18 expanded from the editor selection');
});

await scenario('W05', 'Expand all; fold a node; Focus again', [], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl');
  await complete(page);
  await page.locator('.toolbar [data-mode="all"]').click();
  let r = await report(page, (x) => x.expandMode === 'all');
  check.eq('every valid record expanded', r.formatted.expandedRecords, 18);
  const rowsAll = r.formatted.totalRows;
  await shot('Expand all');
  await page.locator('.formatted .row[data-r="0"] .fold[data-k]').nth(1).click();
  r = await report(page, (x) => x.formatted.totalRows < rowsAll);
  check.ok('folding "user" removes rows', r.formatted.totalRows === rowsAll - 3, [rowsAll, r.formatted.totalRows]);
  check.ok('folded placeholder shown', (await page.locator('.formatted .ph').count()) === 1);
  await page.locator('.toolbar [data-mode="focus"]').click();
  r = await report(page, (x) => x.expandMode === 'focus');
  check.eq('focus again: one expanded', r.formatted.expandedRecords, 1);
});

await scenario('W06', 'Search, match stepping, filter, and path queries', [], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl');
  await complete(page);
  await page.fill('.toolbar .search input', 'Ada');
  let r = await report(page, (x) => x.matches === 4);
  check.eq('text matches', r.matches, 4);
  check.ok('marks drawn', (await page.locator('.formatted mark').count()) > 0);
  await page.locator('.filter-btn').click();
  r = await report(page, (x) => x.filterOnly === true);
  check.eq('filter shows only the 4 matching lines', await page.locator('.formatted .row.first').count(), 4);
  await shot('Search "Ada" with filter on');
  await page.fill('.toolbar .search input', 'level=warn');
  r = await report(page, (x) => x.matches === 3);
  check.eq('path query level=warn', r.matches, 3);
  await page.fill('.toolbar .search input', 'ms>100');
  r = await report(page, (x) => x.matches === 1);
  check.eq('numeric query ms>100', r.matches, 1);
  await page.fill('.toolbar .search input', 'user.name:kai');
  r = await report(page, (x) => x.matches === 3);
  check.eq('nested path contains', r.matches, 3);
});

await scenario('W07', 'Edit a record: pretty text in, compact edit out; invalid JSON is refused', ['F3', 'F13'], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl');
  await complete(page);
  await rowLocator(page, 2).click({ position: { x: 300, y: 5 } });
  await report(page, (x) => x.active === 2);
  await page.keyboard.press('Enter');
  const ta = page.locator('.editpanel textarea');
  await ta.waitFor();
  const text = await ta.inputValue();
  check.ok('editor shows pretty JSON', text.startsWith('{\n  "id": 1003,'), text.slice(0, 40));
  check.ok('editor keeps the big integer text', text.includes('9007199254740993'));
  await shot('Record editor');
  await ta.fill('{"broken": }');
  await page.locator('.ep-apply').click();
  check.ok('invalid JSON shows an error', ((await page.locator('.ep-err').textContent()) || '').length > 5);
  check.eq('nothing sent for invalid JSON', (await posted(page, 'editLine')).length, 0);
  await ta.fill(text.replace('"slow query"', '"slow query (edited)"'));
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter');
  await page.waitForFunction(() => window.harness.posted('editLine').length === 1);
  const sent = (await posted(page, 'editLine'))[0];
  check.eq('edit targets line 3', sent.line, 2);
  check.ok('original line sent for conflict check', sent.original.startsWith('{"id":1003'));
  await send(page, { type: 'editResult', ok: false, message: 'Line 3 changed after the edit started. Nothing was written.' });
  await page.waitForTimeout(100);
  check.ok('conflict message shown', ((await page.locator('.ep-err').textContent()) || '').includes('changed'));
  await send(page, { type: 'editResult', ok: true });
  await page.waitForTimeout(100);
  check.ok('panel closes on success', await page.locator('.editpanel').isHidden());
});

await scenario('W08', 'Grid: columns from all keys, nested sub-grid, sort', [], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl');
  await complete(page);
  await tabBtn(page, 'grid').click();
  let r = await report(page, (x) => x.view === 'grid');
  check.eq('rows (blank line skipped)', r.grid.rows, 20);
  check.ok('columns are the key union', ['id', 'ts', 'level', 'user', 'msg', 'ms', 'tags', 'trace'].every((c) => r.grid.columns.includes(c)), r.grid.columns);
  check.ok('non-object records get a (value) column', r.grid.columns.includes('(value)'));
  await page.locator('.grow[data-id="2"] .vchip').first().click();
  r = await report(page, (x) => x.grid.openCells === 1);
  check.ok('sub-grid shows user keys', ((await page.locator('.gdetail').textContent()) || '').includes('roles'));
  await page.locator('.gdetail .vchip').first().click();
  r = await report(page, (x) => x.grid.openCells === 2);
  check.ok('nested array opens inside the sub-grid', ((await page.locator('.gdetail').textContent()) || '').includes('admin'));
  await shot('Grid with user → roles opened');
  await page.locator('.gh[data-col="ms"]').click();
  await page.locator('.gh[data-col="ms"]').click();
  await page.waitForTimeout(100);
  const firstId = await page.locator('.grows .grow').first().getAttribute('data-id');
  check.eq('sort ms descending puts line 3 first', firstId, '2');
  await page.locator('.grow[data-id="7"] .gc').nth(2).click();
  r = await report(page, (x) => x.active === 7);
  check.eq('row click selects the record', r.selected, [7]);
});

await scenario('W09', 'Graph: nodes and edges for the active line, inspector, reveal', [], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl');
  await complete(page);
  await send(page, { type: 'selection', lines: [2], active: 2 });
  await report(page, (x) => x.active === 2);
  await tabBtn(page, 'graph').click();
  let r = await report(page, (x) => x.view === 'graph' && x.graph);
  check.eq('nodes: line, user, roles, tags', r.graph.nodes, 4);
  check.eq('edges', r.graph.edges, 3);
  const userNode = page.locator('.gn').nth(1);
  const box = await userNode.boundingBox();
  await page.mouse.click(box.x + 20, box.y + 40);
  r = await report(page, (x) => x.graph.selectedPath === '$.user');
  check.eq('inspector path', r.graph.selectedPath, '$.user');
  await shot('Graph of line 3 with the user node selected');
  await page.locator('.inspector [data-i="reveal"]').click();
  await page.waitForFunction(() => window.harness.posted('reveal').length > 0);
  check.eq('reveal message', (await posted(page, 'reveal')).at(-1), { type: 'reveal', line: 2, path: ['user'] });
  await page.locator('.linesel [data-line="1"]').click();
  r = await report(page, (x) => x.active === 3);
  check.eq('line selector moves to line 4', r.graph.nodes, 2);
  await send(page, { type: 'selection', lines: [2, 3], active: 3 });
  r = await report(page, (x) => x.selected.length === 2 && x.graph);
  check.eq('two selected lines share a virtual root', r.graph.nodes, 1 + 4 + 2);
  await shot('Graph comparing lines 3 and 4');
});

await scenario('W10', 'Graph stops at graph.maxNodes', ['F9'], async ({ page, check }) => {
  const wide = JSON.stringify({ items: Array.from({ length: 60 }, (_, i) => ({ a: { x: i }, b: { x: i }, c: { x: i }, d: { x: i }, e: { x: i } })) });
  await open(page, 'wide.jsonl', { text: wide + '\n', config: { graphMaxNodes: 300, defaultView: 'graph' } });
  const r = await report(page, (x) => x.view === 'graph' && x.graph);
  check.ok('node count capped', r.graph.nodes <= 300, r.graph.nodes);
  check.eq('truncated flag', r.graph.truncated, true);
  check.ok('note shown', await page.locator('.gnote').isVisible());
});

await scenario('W11', 'JSON file: formatted with folding, exact big integer, collapse all', ['F2'], async ({ page, check, shot }) => {
  await open(page, 'sample.json');
  let r = await complete(page);
  check.eq('not JSONL', r.isJsonl, false);
  const all = r.formatted.totalRows;
  check.ok('all lines shown', all > 30, all);
  const text = await page.locator('.formatted .rows').textContent();
  check.ok('big integer exact', text.includes('9007199254740993'));
  await shot('sample.json formatted');
  await page.locator('.toolbar [data-fold="collapse"]').click();
  r = await report(page, (x) => x.formatted.totalRows < all);
  check.eq('collapse all leaves root members', r.formatted.totalRows, 9);
  await page.locator('.toolbar [data-fold="expand"]').click();
  r = await report(page, (x) => x.formatted.totalRows === all);
  check.eq('expand all restores', r.formatted.totalRows, all);
});

await scenario('W12', 'JSONC fallback and .json that holds JSON Lines', ['F10'], async ({ page, check, shot }) => {
  await open(page, 'comments.json');
  let r = await complete(page);
  check.eq('jsonc flag', r.stats.jsonc, true);
  check.ok('banner explains JSONC', ((await page.locator('.banner').textContent()) || '').includes('Comments'));
  await shot('comments.json parsed as JSONC');
  await open(page, 'lines.json');
  r = await complete(page);
  check.eq('detected as JSONL', r.isJsonl, true);
  check.eq('three records', r.stats.valid, 3);
});

await scenario('W13', 'Root scalar and mixed root array in all three views', ['F16'], async ({ page, check, shot }) => {
  await open(page, 'scalar.json');
  let r = await complete(page);
  check.eq('scalar rows', r.formatted.totalRows, 1);
  await tabBtn(page, 'grid').click();
  r = await report(page, (x) => x.view === 'grid');
  check.eq('scalar grid', r.grid.rows, 1);
  await tabBtn(page, 'graph').click();
  r = await report(page, (x) => x.view === 'graph');
  check.eq('scalar graph', r.graph.nodes, 1);
  await open(page, 'array-mixed.json');
  await tabBtn(page, 'grid').click();
  r = await report(page, (x) => x.view === 'grid');
  check.eq('array rows', r.grid.rows, 6);
  check.ok('(value) column for non-objects', r.grid.columns.includes('(value)'), r.grid.columns);
  await shot('Mixed root array in the grid');
});

await scenario('W14', 'A 2 MB single line stays responsive (truncated preview)', ['F7'], async ({ page, check }) => {
  const long = JSON.stringify({ blob: 'x'.repeat(2_000_000) });
  const t0 = Date.now();
  await open(page, 'long.jsonl', { text: `{"a":1}\n${long}\n{"b":2}\n` });
  await complete(page);
  check.ok('rendered in under 3 s', Date.now() - t0 < 3000, Date.now() - t0);
  const t = await rowLocator(page, 1).textContent();
  check.ok('preview truncated with a note', t.includes('more chars') && t.length < 5000, t.length);
});

await scenario('W15', 'Nesting 3000 levels deep does not overflow the stack', ['F8'], async ({ page, check }) => {
  let deep = '1';
  for (let i = 0; i < 3000; i++) deep = i % 2 ? `[${deep}]` : `{"k":${deep}}`;
  await open(page, 'deep.jsonl', { text: deep + '\n' });
  const r = await complete(page);
  check.eq('parsed', r.stats.valid, 1);
  check.ok('expanded rows', r.formatted.totalRows > 6000, r.formatted.totalRows);
  await tabBtn(page, 'graph').click();
  const g = await report(page, (x) => x.view === 'graph' && x.graph);
  check.ok('graph built', g.graph.nodes > 0, g.graph.nodes);
});

await scenario('W16', '50 000 lines: open, background parse, jump to the end', [], async ({ page, check, shot }) => {
  const lines = [];
  for (let i = 0; i < 50_000; i++) lines.push(JSON.stringify({ i, name: `user_${i}`, tags: ['a', 'b'], score: i * 1.5, nested: { ok: i % 2 === 0 } }));
  const t0 = Date.now();
  await open(page, 'big.jsonl', { text: lines.join('\n') + '\n' });
  const first = Date.now() - t0;
  const r = await complete(page);
  check.ok('first render under 2 s', first < 2000, first);
  check.eq('all parsed', r.stats.valid, 50_000);
  await send(page, { type: 'selection', lines: [49_999], active: 49_999 });
  await report(page, (x) => x.active === 49_999);
  check.ok('last line on screen', await rowLocator(page, 49_999).isVisible());
  await page.locator('.toolbar [data-mode="all"]').click();
  const all = await report(page, (x) => x.expandMode === 'all');
  check.ok('expand all on 50k lines', all.formatted.totalRows > 400_000, all.formatted.totalRows);
  await shot('Last line of a 50 000-line file');
});

await scenario('W17', 'Keys with dots, spaces and quotes give correct JSONPath', ['F17'], async ({ page, check }) => {
  await open(page, 'special-keys.jsonl');
  await complete(page);
  const row = page.locator('.formatted .row[data-r="0"]').filter({ hasText: '"c d"' });
  await row.dblclick({ position: { x: 200, y: 5 } });
  await page.waitForFunction(() => window.harness.posted('reveal').length > 0);
  check.eq('reveal path', (await posted(page, 'reveal')).at(-1).path, ['a.b', 'c d']);
  await tabBtn(page, 'graph').click();
  await report(page, (x) => x.view === 'graph');
  const node = page.locator('.gn').filter({ has: page.locator('.gtitle', { hasText: 'say' }) }).first();
  const box = await node.boundingBox();
  await page.mouse.click(box.x + 20, box.y + 10);
  const r = await report(page, (x) => x.graph.selectedPath);
  check.eq('JSONPath escapes keys', r.graph.selectedPath, '$["a.b"]["say \\"hi\\""]');
});

await scenario('W18', 'Document update keeps view, mode and selection', ['F11'], async ({ page, check }) => {
  const text = await readFile(`${root}test/fixtures/events.jsonl`, 'utf8');
  await open(page, 'events.jsonl', { text });
  await complete(page);
  await send(page, { type: 'selection', lines: [4], active: 4 });
  await report(page, (x) => x.active === 4);
  await tabBtn(page, 'grid').click();
  await report(page, (x) => x.view === 'grid');
  await send(page, { type: 'update', text: text + '{"id":2000,"level":"info"}\n', version: 2 });
  const r = await report(page, (x) => x.version === 2 && x.stats.parsed === x.stats.lines);
  check.eq('lines grew', r.stats.lines, 22);
  check.eq('view kept', r.view, 'grid');
  check.eq('selection kept', r.selected, [4]);
});

await scenario('W19', 'CRLF line ends and a UTF-8 BOM', ['F5', 'F6'], async ({ page, check }) => {
  await open(page, 'crlf.jsonl');
  let r = await complete(page);
  check.eq('crlf valid', r.stats.valid, 3);
  check.eq('crlf no errors', r.stats.errors, 0);
  const t = await rowLocator(page, 1).textContent();
  check.ok('no \\r in the text', !t.includes('\r'));
  await open(page, 'bom.jsonl');
  r = await complete(page);
  check.eq('bom valid', r.stats.valid, 2);
  check.eq('bom no errors', r.stats.errors, 0);
});

await scenario('W20', 'Light theme', ['F14'], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl', { theme: 'light' });
  await complete(page);
  await send(page, { type: 'selection', lines: [2], active: 2 });
  await report(page, (x) => x.active === 2);
  await shot('Formatted, light theme');
  await tabBtn(page, 'grid').click();
  await report(page, (x) => x.view === 'grid');
  await shot('Grid, light theme');
  await tabBtn(page, 'graph').click();
  await report(page, (x) => x.view === 'graph');
  await shot('Graph, light theme');
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  check.eq('editor background from theme', bg, 'rgb(255, 255, 255)');
});

await scenario('W21', 'Word wrap (Alt+Z): long lines wrap, no sideways scroll, hanging indent', [], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl');
  await complete(page);
  await send(page, { type: 'selection', lines: [8], active: 8 });
  await report(page, (x) => x.active === 8);
  const rh = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--rh')));
  const h17 = () => page.evaluate(() => document.querySelector('.formatted .row.first[data-r="16"]')?.getBoundingClientRect().height ?? 0);
  check.eq('long line is one row before wrap', Math.round(await h17()), rh);
  await send(page, { type: 'toggleWrap' });
  let r = await report(page, (x) => x.wrap === true);
  await page.waitForTimeout(150);
  check.ok('long line wraps onto more rows', (await h17()) >= rh * 2, [await h17(), rh]);
  const overflow = await page.evaluate(() => {
    const s = document.querySelector('.formatted .scroller');
    return s.scrollWidth - s.clientWidth;
  });
  check.ok('no sideways scrolling', overflow <= 1, overflow);
  const indent = await page.evaluate(() => document.querySelector('.formatted .row[data-r="8"][data-j="2"] .code-text')?.getAttribute('style') ?? '');
  check.ok('hanging indent on pretty lines', indent.includes('padding-left'), indent);
  check.ok('toolbar wrap button is pressed', (await page.getAttribute('.wrap-btn', 'aria-pressed')) === 'true');
  await shot('Word wrap on (Alt+Z): lines 17–19 wrap, line 9 expanded');
  await send(page, { type: 'toggleWrap' });
  r = await report(page, (x) => x.wrap === false);
  await page.waitForTimeout(100);
  check.eq('one row again after Alt+Z', Math.round(await h17()), rh);
  check.eq('report', r.wrap, false);
});

await scenario('W22', 'Word wrap on 50 000 long lines: jump to the end, rows do not overlap', [], async ({ page, check, shot }) => {
  const lines = [];
  for (let i = 0; i < 50_000; i++) lines.push(JSON.stringify({ i, text: `第${i}条 ` + 'lorem ipsum dolor sit amet '.repeat(1 + (i % 7)) }));
  await open(page, 'longlines.jsonl', { text: lines.join('\n') + '\n', config: { wrap: true } });
  await complete(page);
  await send(page, { type: 'selection', lines: [49_999], active: 49_999 });
  await report(page, (x) => x.active === 49_999);
  await page.waitForTimeout(300);
  check.ok('last line on screen', await rowLocator(page, 49_999).isVisible());
  const overlaps = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.formatted .row')].map((e) => e.getBoundingClientRect());
    let bad = 0;
    for (let i = 1; i < rows.length; i++) if (rows[i].top < rows[i - 1].bottom - 0.5) bad++;
    return bad;
  });
  check.eq('rows do not overlap', overlaps, 0);
  await page.evaluate(() => (document.querySelector('.formatted .scroller').scrollTop = 0));
  await page.waitForTimeout(300);
  check.ok('top of the file renders after scrolling back', await rowLocator(page, 0).isVisible());
  await shot('Word wrap on a 50 000-line file');
});

await scenario('W23', 'Theme setting: light, dark and follow system override the VS Code theme', [], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl', { theme: 'dark' });
  await complete(page);
  const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const cfg = async (theme) => {
    const base = await page.evaluate(() => window.__lastConfig);
    await send(page, { type: 'config', config: { ...base, theme } });
  };
  await page.evaluate(() => {
    window.__lastConfig = { defaultView: 'formatted', expandMode: 'focus', indent: 2, graphMaxNodes: 1500, syncSelection: true, theme: 'vscode', wordWrap: 'followEditor', wrap: false, formatDocument: false, expandReminder: true, language: 'auto', lang: 'en', vscodeLanguage: 'en', reports: true };
  });
  await cfg('light');
  let r = await report(page, (x) => x.theme === 'light');
  check.eq('light background', await bg(), 'rgb(255, 255, 255)');
  await send(page, { type: 'selection', lines: [2], active: 2 });
  await shot('Theme "Light" while VS Code is dark');
  await cfg('dark');
  r = await report(page, (x) => x.theme === 'dark');
  check.eq('dark background', await bg(), 'rgb(31, 31, 31)');
  await page.emulateMedia({ colorScheme: 'light' });
  await cfg('system');
  r = await report(page, (x) => x.theme === 'light');
  check.eq('follow system: light OS', r.theme, 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  r = await report(page, (x) => x.theme === 'dark');
  check.eq('follow system: OS switches to dark at once', r.theme, 'dark');
  await cfg('vscode');
  r = await report(page, (x) => x.theme === 'vscode');
  check.eq('follow VS Code removes the override', await page.evaluate(() => document.body.dataset.theme ?? null), null);
});

await scenario('W24', 'Settings panel: gear opens it, every control writes a setting, Esc closes it', [], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl');
  await complete(page);
  await page.click('.gear-btn');
  let r = await report(page, (x) => x.settingsOpen === true);
  const shown = await page.locator('.settings.active').waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false);
  check.ok('panel visible', shown);
  await page.waitForTimeout(250);
  await shot('Settings panel');
  const pick = (key, value) => page.click(`.settings-seg[data-key="${key}"] .seg-btn[data-value="${value}"]`);
  await pick('theme', 'dark');
  await pick('wordWrap', 'on');
  await pick('indent', '4');
  await pick('defaultView', 'grid');
  await pick('jsonl.expandMode', 'all');
  await page.fill('.settings-num', '800');
  await page.press('.settings-num', 'Tab');
  await page.click('.settings-check input[data-key="preview.followActiveEditor"]');
  await page.click('.settings-check input[data-key="formatDocument.enabled"]');
  await page.click('.settings-check input[data-key="expandLines.showReminder"]');
  const sent = (await posted(page, 'setSetting')).map((m) => [m.key, m.value]);
  check.eq('settings sent to VS Code', sent, [
    ['theme', 'dark'],
    ['wordWrap', 'on'],
    ['indent', 4],
    ['defaultView', 'grid'],
    ['jsonl.expandMode', 'all'],
    ['graph.maxNodes', 800],
    ['preview.followActiveEditor', false],
    ['formatDocument.enabled', true],
    ['expandLines.showReminder', false],
  ]);
  check.eq('theme applies at once', await page.evaluate(() => document.body.dataset.theme), 'dark');
  await page.click('.settings-link');
  check.eq('link opens VS Code settings', (await posted(page, 'openSettings')).length, 1);
  await page.keyboard.press('Escape');
  r = await report(page, (x) => x.settingsOpen === false);
  check.eq('Esc closes the panel', r.settingsOpen, false);
});

await scenario('W25', 'Grid: a nested value opens under its own column', [], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl');
  await complete(page);
  await tabBtn(page, 'grid').click();
  await report(page, (x) => x.view === 'grid');
  await page.locator('.grow[data-id="2"] .vchip').nth(1).click();
  await report(page, (x) => x.grid.openCells === 1);
  const pos = await page.evaluate(() => ({
    sub: document.querySelector('.gsub')?.getBoundingClientRect().left,
    col: document.querySelector('.gh[data-col="tags"]')?.getBoundingClientRect().left,
  }));
  check.ok('sub-grid starts under the tags column', Math.abs(pos.sub - pos.col) <= 1, pos);
  await page.locator('.grow[data-id="2"] .vchip').first().click();
  await report(page, (x) => x.grid.openCells === 2);
  const both = await page.evaluate(() => [...document.querySelectorAll('.gsub')].map((e) => Math.round(e.getBoundingClientRect().left)));
  const cols = await page.evaluate(() => ['user', 'tags'].map((c) => Math.round(document.querySelector(`.gh[data-col="${c}"]`).getBoundingClientRect().left)));
  check.eq('two open cells: each under its column', both, cols);
  await page.evaluate(() => (document.querySelector('.gscroll').scrollLeft = 300));
  await page.waitForTimeout(100);
  await shot('Grid: user and tags open under their columns');
  await page.locator('.gh[data-col="user"] .rz').hover();
  const box = await page.locator('.gh[data-col="user"] .rz').boundingBox();
  await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y + 5);
  await page.mouse.up();
  const after = await page.evaluate(() => ({
    sub: Math.round([...document.querySelectorAll('.gsub')][1].getBoundingClientRect().left),
    col: Math.round(document.querySelector('.gh[data-col="tags"]').getBoundingClientRect().left),
  }));
  check.ok('still aligned after a column resize', Math.abs(after.sub - after.col) <= 1, after);
});

await scenario('W26', 'Language: Simplified Chinese UI, switch in the settings panel, state is kept', [], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl', { config: { language: 'auto', lang: 'zh-cn', vscodeLanguage: 'zh-cn' } });
  await complete(page);
  await send(page, { type: 'selection', lines: [2], active: 2 });
  let r = await report(page, (x) => x.active === 2 && x.lang === 'zh-cn');
  const text = (sel) => page.evaluate((s) => document.querySelector(s)?.textContent?.trim() ?? '', sel);
  check.eq('view tab in Chinese', await text('[data-view="formatted"]'), '格式化');
  check.eq('mode button in Chinese', await text('[data-mode="all"]'), '全部展开');
  check.ok('status bar in Chinese', (await text('.status')).includes('第 3 行'), await text('.status'));
  check.ok('line count in Chinese', (await text('.stats')).includes('21 行'), await text('.stats'));
  check.ok('error chip in Chinese', (await text('.err-chip')).includes('2 个错误'), await text('.err-chip'));
  check.ok('record buttons in Chinese', (await text('.formatted .row.first[data-r="2"] .acts')).includes('编辑'));
  await shot('Chinese UI (VS Code display language zh-cn)');
  await page.click('.gear-btn');
  await page.locator('.settings.active').waitFor({ state: 'visible', timeout: 3000 });
  check.ok('settings panel in Chinese', (await text('.settings-head h2')) === '设置');
  check.ok('language row shows the VS Code language', (await text('.settings-seg[data-key="language"] .seg-btn[data-value="auto"]')).includes('简体中文'));
  await page.waitForTimeout(250);
  await shot('Settings panel in Chinese with the language section');
  await page.click('.settings-seg[data-key="language"] .seg-btn[data-value="en"]');
  check.eq('language sent to VS Code', (await posted(page, 'setSetting')).at(-1), { type: 'setSetting', key: 'language', value: 'en' });
  // The host answers with a config message; the UI switches without losing the state.
  const base = { defaultView: 'formatted', expandMode: 'focus', indent: 2, graphMaxNodes: 1500, syncSelection: true, theme: 'vscode', wordWrap: 'followEditor', wrap: false, formatDocument: false, expandReminder: true, reports: true };
  await send(page, { type: 'config', config: { ...base, language: 'en', lang: 'en', vscodeLanguage: 'zh-cn' } });
  r = await report(page, (x) => x.lang === 'en');
  check.eq('view tab in English', await text('[data-view="formatted"]'), 'Formatted');
  check.eq('active line kept', r.active, 2);
  check.eq('settings panel stays open', r.settingsOpen, true);
  check.eq('settings panel in English', await text('.settings-head h2'), 'Settings');
});

await scenario('W27', 'Grid: header filters (value list, search, cascade, clear)', [], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl');
  await complete(page);
  await tabBtn(page, 'grid').click();
  let r = await report(page, (x) => x.view === 'grid');
  check.eq('no filters at first', r.grid.filters, {});
  const items = () =>
    page.evaluate(() => [...document.querySelectorAll('.gfilter .gf-list .gf-item')].map((e) => [e.querySelector('.gf-v').textContent, e.querySelector('.gf-n').textContent, e.querySelector('input').checked]));
  await page.hover('.gh[data-col="level"]');
  await page.click('.gh[data-col="level"] .gh-f');
  await page.locator('.gfilter').waitFor({ state: 'visible', timeout: 3000 });
  check.eq('value list with counts, missing last', await items(), [
    ['debug', '3', true],
    ['info', '10', true],
    ['warn', '3', true],
    ['(missing)', '4', true],
  ]);
  check.ok('search box has focus', await page.evaluate(() => document.activeElement?.matches('.gfilter input[type="search"]')));
  await page.click('.gfilter .gf-all');
  r = await report(page, (x) => x.grid.rows === 0);
  check.eq('untick all hides every row', r.grid.filters.level, { text: '', exclude: 4 });
  await page.locator('.gfilter .gf-item', { hasText: 'warn' }).click();
  r = await report(page, (x) => x.grid.rows === 3);
  check.eq('only warn rows', r.grid.unfiltered, 20);
  check.ok('select all is indeterminate', await page.evaluate(() => document.querySelector('.gfilter [data-fall]').indeterminate));
  check.ok('header marked as filtered', await page.locator('.gh[data-col="level"].filtered .gh-f.on').count() === 1);
  check.ok('status bar shows the filtered count', ((await page.locator('.status').textContent()) || '').includes('3 of 20 rows'));
  await shot('Level filter: only warn');
  await page.keyboard.press('Escape');
  check.ok('Escape closes the popup', await page.locator('.gfilter').isHidden());
  // A second column: search text, and the value list of the first column follows it.
  await page.click('.gh[data-col="level"] .gh-f');
  await page.click('.gfilter .gf-clear');
  r = await report(page, (x) => x.grid.rows === 20);
  check.eq('clear filter', r.grid.filters, {});
  await page.click('.gh[data-col="msg"] .gh-f');
  await page.fill('.gfilter input[type="search"]', 'get');
  r = await report(page, (x) => x.grid.rows === 3);
  check.eq('search is a case-insensitive contains filter', r.grid.filters.msg, { text: 'get', exclude: 0 });
  check.eq('list narrows to matching values', (await items()).map((x) => x[0]), ['GET /api/cart', 'GET /api/me', 'GET /api/orders']);
  await page.click('.gfilter [data-fsort="-1"]');
  await page.waitForTimeout(100);
  check.ok('sort from the popup closes it', await page.locator('.gfilter').isHidden());
  check.eq('sorted descending by msg', await page.locator('.grows .grow').first().getAttribute('data-id'), '1');
  await page.click('.gh[data-col="level"] .gh-f');
  check.eq('other filters narrow the value list', await items(), [['debug', '3', true]]);
  await page.click('.gfilter .gf-item:has-text("debug")');
  r = await report(page, (x) => x.grid.rows === 0);
  await page.mouse.click(600, 500);
  check.ok('click outside closes the popup', await page.locator('.gfilter').isHidden());
  await shot('No rows left: clear all filters');
  await page.click('[data-clear-filters]');
  r = await report(page, (x) => x.grid.rows === 20);
  check.eq('clear all filters', r.grid.filters, {});
  check.eq('header click still sorts', r.view, 'grid');
});


// ---------- large files, limits and state ----------

async function openBlank(page) {
  await page.goto(`${base}?theme=dark`);
  await page.waitForFunction(() => window.harness && window.__posted.some((m) => m.type === 'ready'));
}

const statusText = (page) => page.locator('.status').innerText();

await scenario('W28', 'Large file: bytes arrive in chunks, lines are decoded on demand, the view is read-only', ['F5', 'F6', 'F15'], async ({ page, check, shot }) => {
  const lines = [];
  for (let i = 0; i < 3000; i++) lines.push(`{"id":${i},"name":"名字-${i}-ünï","tags":["a","b"],"n":9007199254740993}`);
  lines[10] = '{"bad": }';
  lines[20] = '';
  // A BOM, CRLF line ends, and 1000-byte chunks that cut lines and multi-byte characters.
  const text = '﻿' + lines.join('\r\n') + '\r\n';
  await openBlank(page);
  await page.evaluate((t) => window.harness.loadLarge('big.jsonl', new TextEncoder().encode(t), { chunk: 1000 }), text);
  let r = await report(page, (x) => x.large && !x.loading && x.stats.parsed >= x.stats.lines);
  check.eq('lines', r.stats.lines, 3000);
  check.eq('valid', r.stats.valid, 2998);
  check.eq('errors', r.stats.errors, 1);
  check.eq('blank', r.stats.blank, 1);
  check.eq('the webview says it shows JSON Lines', (await posted(page, 'docMode')).at(-1), { type: 'docMode', isJsonl: true });
  const first = (await rowLocator(page, 0).locator('xpath=..').innerText()) || '';
  check.ok('the first line is decoded (BOM skipped, UTF-8, big integer)', first.includes('"名字-0-ünï"') && first.includes('9007199254740993'), first.slice(0, 200));
  check.eq('no Edit button on a read-only file', await page.locator('.a-edit').count(), 0);
  check.ok('status bar says read-only', (await statusText(page)).includes('Read-only'));
  check.eq('the invalid line has two rows', await page.locator('.formatted .row.err[data-r="10"]').count(), 2);
  await send(page, { type: 'selection', lines: [2999], active: 2999 });
  r = await report(page, (x) => x.active === 2999);
  const last = await page.locator('.formatted .row[data-r="2999"]').allInnerTexts();
  check.ok('the last line expands with its own text and no carriage return', last.join('\n').includes('"名字-2999-ünï"') && !last.join('').includes('\r'), last.slice(0, 3));
  await page.fill('.toolbar .search input', '名字-2500-');
  r = await report(page, (x) => x.matches === 1 && !x.searching);
  check.eq('search reads the bytes', r.matches, 1);
  await page.fill('.toolbar .search input', '');
  await report(page, (x) => x.matches === 0);
  await tabBtn(page, 'grid').click();
  r = await report(page, (x) => x.view === 'grid');
  check.eq('grid rows (blank line skipped)', r.grid.rows, 2999);
  check.eq('grid columns', r.grid.columns, ['id', 'name', 'tags', 'n']);
  await shot('Large file (bytes) in the grid');
  await page.keyboard.press('Enter');
  check.eq('Enter does not open the record editor', await page.locator('.editpanel:not([hidden])').count(), 0);
});

await scenario('W29', 'Large .json: JSON Lines are detected while loading; one big JSON value opens folded', ['F15', 'F16'], async ({ page, check, shot }) => {
  await openBlank(page);
  await page.evaluate(() => window.harness.loadLarge('lines.json', new TextEncoder().encode('{"k":1,"v":"one"}\n{"k":2,"v":"two"}\n{"k":3,"v":"three"}\n'), { chunk: 7 }));
  let r = await report(page, (x) => x.large && !x.loading && x.stats.parsed >= x.stats.lines);
  check.eq('.json with one value per line is JSON Lines', [r.isJsonl, r.stats.lines, r.stats.valid], [true, 3, 3]);
  check.eq('the host is told', (await posted(page, 'docMode')).at(-1), { type: 'docMode', isJsonl: true });
  // One JSON value of about 10 MB: it needs the whole file, and opens with the second level folded.
  await openBlank(page);
  await page.evaluate(() => {
    const rows = Array.from({ length: 200000 }, (_, i) => ({ id: i, name: 'n' + i, pos: { x: i, y: -i } }));
    return window.harness.loadLarge('doc.json', new TextEncoder().encode(JSON.stringify({ rows, meta: { n: 1 } }, null, 1)), { chunk: 1 << 20 });
  });
  r = await report(page, (x) => x.large && x.fileName === 'doc.json' && x.formatted, 20000);
  check.eq('one JSON value', [r.isJsonl, r.stats.valid], [false, 1]);
  check.eq('the root is open, its members are folded', r.formatted.totalRows, 4);
  await shot('A 10 MB JSON value opens folded');
  await page.locator('.formatted .ph').first().click();
  r = await report(page, (x) => x.formatted.totalRows > 4);
  check.eq('opening "rows" lists the items, each one folded', r.formatted.totalRows, 200000 + 5);
  await page.locator('.toolbar [data-fold="collapse"]').click();
  r = await report(page, (x) => x.formatted.totalRows === 4);
  check.eq('Collapse all', r.formatted.totalRows, 4);
  await tabBtn(page, 'grid').click();
  r = await report(page, (x) => x.view === 'grid');
  check.eq('grid of the root object', [r.grid.rows, r.grid.columns], [2, ['key', 'value']]);
});

await scenario('W30', 'Grid: keys named "#" and "(value)" are ordinary columns', [], async ({ page, check, shot }) => {
  await open(page, 'x.jsonl', { text: '{"#":"hello","(value)":"v1","a":1}\n{"#":"world","(value)":"v2","a":2}\n[1,2]\n', config: { defaultView: 'grid' } });
  const r = await report(page, (x) => x.view === 'grid' && x.stats.parsed >= 3);
  check.eq('columns: the built-in value column, then the three keys', r.grid.columns, ['(value)', '#', '(value)', 'a']);
  const cells = await page.$$eval('.grow', (els) => els.map((e) => [...e.querySelectorAll('.gcells > .gc')].map((c) => c.textContent)));
  check.eq('the "#" and "(value)" keys show their own values', cells.slice(0, 2), [['1', '', 'hello', 'v1', '1'], ['2', '', 'world', 'v2', '2']]);
  check.ok('the array record shows in the built-in value column', cells[2][1].includes('[2]'), cells[2]);
  await page.locator('.gh[data-col="#"]').click();
  await page.locator('.gh[data-col="#"]').click();
  await page.waitForTimeout(100);
  check.eq('sorting by the "#" key sorts its values (descending)', await page.locator('.grows .grow').first().getAttribute('data-id'), '1');
  await shot('Keys "#" and "(value)" beside the built-in columns');
});

await scenario('W31', 'Limits that hide data are named in the status bar', [], async ({ page, check, shot }) => {
  const wide = {};
  for (let i = 0; i < 400; i++) wide['k' + i] = i;
  const lines = [JSON.stringify(wide)];
  for (let i = 0; i < 2500; i++) lines.push(JSON.stringify({ id: i }));
  await open(page, 'wide.jsonl', { text: lines.join('\n') + '\n', config: { defaultView: 'grid' } });
  let r = await report(page, (x) => x.view === 'grid' && x.stats.parsed >= x.stats.lines);
  check.eq('grid shows 300 columns', r.grid.columns.length, 300);
  check.eq('and says so', r.notes, ['Showing the first 300 columns']);
  check.ok('in the status bar', (await statusText(page)).includes('Showing the first 300 columns'));
  await shot('Status bar names the column limit');
  await send(page, { type: 'selection', lines: Array.from({ length: 12 }, (_, i) => i + 1), active: 1 });
  await tabBtn(page, 'graph').click();
  r = await report(page, (x) => x.view === 'graph' && x.selected.length === 12);
  check.eq('graph: only 10 of 12 selected lines', r.notes, ['The graph shows the first 10 of 12 selected lines']);
  await tabBtn(page, 'formatted').click();
  await report(page, (x) => x.view === 'formatted');
  // The range starts at line 2501 (the editor cursor) and is extended up to line 2 with Shift-click.
  await send(page, { type: 'selection', lines: [2500], active: 2500 });
  await report(page, (x) => x.active === 2500);
  await page.evaluate(() => document.querySelector('.formatted .scroller').scrollTo(0, 0));
  await page.waitForTimeout(100);
  await rowLocator(page, 1).click({ modifiers: ['Shift'] });
  r = await report(page, (x) => x.selected.length === 2000);
  check.eq('a Shift range stops at 2 000 lines, counted from where it started', [r.selected[0], r.selected.at(-1)], [501, 2500]);
  check.eq('and says so', r.notes, ['The selection stops at 2,000 lines']);
});

await scenario('W32', 'Graph export keeps the box of the selected node', [], async ({ page, check }) => {
  await open(page, 'g.jsonl', { text: '{"a":{"b":1},"c":[1,2]}\n', config: { defaultView: 'graph' } });
  await report(page, (x) => x.view === 'graph' && x.graph && x.graph.nodes === 3);
  const box = await page.locator('.gsvg [data-n="0"] .gn-bg').boundingBox();
  await page.mouse.click(box.x + 20, box.y + 40);
  await report(page, (x) => x.graph && x.graph.selectedPath === '$');
  await page.click('[data-export="svg"]');
  await page.waitForFunction(() => window.harness.posted('export').length > 0);
  const svg = (await posted(page, 'export'))[0].data;
  check.ok('the selected node is in the export', /class="gn sel/.test(svg));
  // A file must be well-formed XML. Path keys hold control characters: none may reach the file.
  const xml = await page.evaluate((s) => new DOMParser().parseFromString(s, 'image/svg+xml').querySelector('parsererror')?.textContent ?? 'well-formed', svg);
  check.eq('the SVG file is well-formed XML', xml, 'well-formed');
  check.ok('nothing for scripts or the keyboard is in the file', !/data-|tabindex|aria-|gtoggle/.test(svg), svg.match(/data-\w+|tabindex|aria-\w+|gtoggle/)?.[0]);
  await page.click('[data-export="png"]');
  const png = await page.waitForFunction(() => window.harness.posted('export')[1], null, { timeout: 5000 }).then((h) => h.jsonValue(), () => undefined);
  check.ok('PNG export gives an image', png?.format === 'png' && png.data.startsWith('data:image/png;base64,') && png.data.length > 2000, png?.data?.slice(0, 40));
  await page.setContent(`<html><body style="margin:0">${svg}</body></html>`);
  check.eq('every node box is drawn', await page.$$eval('.gn-bg', (els) => els.map((e) => getComputedStyle(e).display)), ['inline', 'inline', 'inline']);
});

await scenario('W33', 'A document update keeps folds, open sub-grids and the selection, also when lines move', ['F11'], async ({ page, check }) => {
  const text = await open(page, 'events.jsonl').then(() => page.evaluate(async () => (await fetch('/test/fixtures/events.jsonl')).text()));
  await complete(page);
  await rowLocator(page, 2).click();
  let r = await report(page, (x) => x.active === 2);
  await page.locator('.formatted .row[data-r="2"] .fold[data-k]').nth(1).click();
  r = await report(page, (x) => x.formatted.totalRows < r.formatted.totalRows);
  const folded = r.formatted.totalRows;
  await tabBtn(page, 'grid').click();
  await report(page, (x) => x.view === 'grid');
  await page.locator('.grow[data-id="2"] .vchip').first().click();
  await report(page, (x) => x.grid.openCells === 1);
  // A new first line: every record moves down by one.
  await send(page, { type: 'update', text: '{"id":0,"level":"new"}\n' + text, version: 2 });
  r = await report(page, (x) => x.version === 2 && x.stats.parsed >= x.stats.lines);
  check.eq('lines', r.stats.lines, 22);
  check.eq('the selection follows its record', [r.active, r.selected], [3, [3]]);
  check.eq('the open sub-grid follows its record', [r.grid.openCells, await page.locator('.grow[data-id="3"] .gdetail').count()], [1, 1]);
  await tabBtn(page, 'formatted').click();
  r = await report(page, (x) => x.view === 'formatted');
  check.eq('the folded node is still folded', r.formatted.totalRows, folded + 1);
  // The record itself changes: its state is dropped, nothing else.
  const lines = ('{"id":0,"level":"new"}\n' + text).split('\n');
  lines[3] = '{"id":3,"changed":true}';
  await send(page, { type: 'update', text: lines.join('\n'), version: 3 });
  r = await report(page, (x) => x.version === 3 && x.stats.parsed >= x.stats.lines);
  check.eq('valid count after the edit', r.stats.valid, 19);
  check.eq('the edited record is still the active one', r.active, 3);
});

await scenario('W34', '200 000 lines: the first paint does not wait for the scan; late errors get their second row', ['F1', 'F7'], async ({ page, check }) => {
  await openBlank(page);
  const ms = await page.evaluate(() => {
    const rows = [];
    for (let i = 0; i < 200000; i++) rows.push(JSON.stringify({ id: i, level: i % 7 ? 'info' : 'warn', msg: 'request finished ' + i, user: { name: 'ada', roles: ['a', 'b'] }, ms: i % 900 }));
    rows[199990] = '{"id": oops}';
    const data = { type: 'init', doc: { uri: 'file:///big.jsonl', fileName: 'big.jsonl', languageId: 'jsonl', isJsonl: true, host: 'preview' }, text: rows.join('\n') + '\n', version: 1, config: window.harness.config() };
    const t0 = performance.now();
    window.dispatchEvent(new MessageEvent('message', { data }));
    return performance.now() - t0;
  });
  check.ok('init returns before the whole file is parsed (under 400 ms)', ms < 400, Math.round(ms));
  const first = await page.waitForFunction(() => window.harness.posted('report')[0]?.report).then((h) => h.jsonValue());
  check.ok('the first report is sent while the scan is still running', first.stats.parsed < first.stats.lines, first.stats);
  let r = await complete(page);
  check.eq('the scan finds the one invalid line', [r.stats.lines, r.stats.errors], [200000, 1]);
  await send(page, { type: 'selection', lines: [199995], active: 199995 });
  r = await report(page, (x) => x.active === 199995);
  check.eq('the invalid line has its two rows', await page.locator('.formatted .row.err[data-r="199990"]').count(), 2);
  await page.fill('.toolbar .search input', 'level=warn');
  r = await report(page, (x) => !x.searching && x.matches > 0, 20000);
  // Line 199 990 was a "warn" line before it became invalid.
  check.eq('a path query over 21 MB runs in slices and finds every 7th line', r.matches, Math.ceil(200000 / 7) - 1);
});

await scenario('W35', 'A read error while a large file loads is shown; replaced views leave no listeners behind', [], async ({ page, check }) => {
  await openBlank(page);
  await page.evaluate(() =>
    window.harness.send({
      type: 'init',
      doc: { uri: 'file:///fixtures/gone.jsonl', fileName: 'gone.jsonl', languageId: 'jsonl', isJsonl: true, host: 'preview', large: { bytes: 80 * 1024 * 1024 }, readOnly: true },
      text: '',
      version: 7,
      config: window.harness.config(),
    }),
  );
  await page.waitForFunction(() => document.querySelector('.boot')?.textContent.includes('Loading'));
  await send(page, { type: 'notice', message: 'JSONL Next could not read the file: ENOENT' });
  await page.waitForTimeout(100);
  check.eq('the message takes the place of the progress text', await page.locator('.boot').innerText(), 'JSONL Next could not read the file: ENOENT');
  // Every "init" builds new views (the preview follows the active editor). The old ones must let go of the window.
  const cdp = await page.context().newCDPSession(page);
  const listeners = async () => {
    const out = {};
    for (const target of ['window', 'document']) {
      const { result } = await cdp.send('Runtime.evaluate', { expression: target });
      out[target] = (await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId })).listeners.length;
    }
    return out;
  };
  await page.evaluate(() => window.harness.load('events.jsonl'));
  await report(page, (x) => x.fileName === 'events.jsonl' && x.stats.parsed >= x.stats.lines);
  const once = await listeners();
  for (const file of ['sample.json', 'events.jsonl', 'special-keys.jsonl', 'events.jsonl']) {
    await page.evaluate((f) => window.harness.load(f), file);
    await report(page, (x) => x.fileName === file && x.stats.parsed >= x.stats.lines);
  }
  check.eq('window and document listeners after four more files', await listeners(), once);
});

await scenario('W37', 'One JSON document: search finds what is inside folded nodes and opens only the way to it', [], async ({ page, check, shot }) => {
  await openBlank(page);
  // About 10 MB: it opens with the second level folded, so no match is on screen at first.
  await page.evaluate(() => {
    const rows = Array.from({ length: 200000 }, (_, i) => ({ id: i, name: 'n' + i, pos: { x: i, y: -i } }));
    return window.harness.load('doc.json', { text: JSON.stringify({ rows, meta: { owner: 'needle-in-meta' } }) });
  });
  let r = await report(page, (x) => x.fileName === 'doc.json' && x.formatted);
  check.eq('opens folded', r.formatted.totalRows, 4);
  await page.fill('.toolbar .search input', 'n199999');
  r = await report(page, (x) => x.matches === 1);
  check.eq('the counter shows the match before anything is opened', [await page.locator('.search .count').innerText(), r.formatted.totalRows], ['– / 1', 4]);
  await page.press('.toolbar .search input', 'Enter');
  r = await report(page, (x) => x.formatted.totalRows > 4);
  const hit = page.locator('.formatted .row.hit');
  check.eq('Enter goes to the match', [await hit.count(), (await hit.innerText()).includes('"n199999"'), await page.locator('.search .count').innerText()], [1, true, '1 / 1']);
  // "rows" and the one item are open; the other 199 999 items stay folded.
  check.eq('only the way to the match is opened', r.formatted.totalRows, 200000 + 5 + 4);
  check.ok('the text is marked', (await page.locator('.formatted .row.hit mark').count()) === 1);
  await shot('Search inside a folded 10 MB JSON document');
  await page.fill('.toolbar .search input', 'needle');
  // The search before also had one match: wait for the counter of the new one (no match in focus yet).
  await page.waitForFunction(() => document.querySelector('.search .count').textContent === '– / 1');
  await page.press('.toolbar .search input', 'Enter');
  await page.waitForFunction(() => document.querySelector('.formatted .row.hit')?.textContent.includes('needle-in-meta'));
  check.ok('a second search goes to its own match', true);
  await page.fill('.toolbar .search input', '"id": ');
  r = await report(page, (x) => x.matches === 1000);
  check.eq('many matches: the counter stops at 1 000 and says there are more', await page.locator('.search .count').innerText(), '– / 1,000+');
  await page.press('.toolbar .search input', 'Enter');
  await page.press('.toolbar .search input', 'Enter');
  await page.press('.toolbar .search input', 'Shift+Enter');
  await page.waitForFunction(() => document.querySelector('.search .count').textContent.startsWith('1 /'));
  check.ok('Enter and Shift+Enter step through the matches', (await hit.innerText()).includes('"id": 0'), await hit.innerText());
});

await scenario('W38', 'Settings panel: an indent from settings.json that is not 2 or 4 is offered too', [], async ({ page, check }) => {
  await open(page, 'events.jsonl', { config: { indent: 3 } });
  await complete(page);
  await page.click('.gear-btn');
  await report(page, (x) => x.settingsOpen === true);
  const options = await page.$$eval('.settings-seg[data-key="indent"] .seg-btn', (els) => els.map((e) => [e.dataset.value, e.classList.contains('on')]));
  check.eq('2, the value in use, and 4', options, [['2', false], ['3', true], ['4', false]]);
});

await scenario('W39', 'JSON Lines edits arrive as changes: the lines are patched, the state follows, a mismatch asks for the whole text', ['F11'], async ({ page, check }) => {
  await open(page, 'events.jsonl');
  await complete(page);
  const text = await page.evaluate(async () => (await (await fetch('/test/fixtures/events.jsonl')).text()));
  const lines = text.split('\n');
  await rowLocator(page, 2).click();
  let r = await report(page, (x) => x.active === 2);
  const edit = (base, version, changes, now) => send(page, { type: 'edit', base, version, lineCount: now.length, chars: now.join('\n').length, eol: 1, changes });
  // 1. A new first line.
  let now = ['{"id":0,"level":"new"}', ...lines];
  await edit(1, 2, [{ sl: 0, sc: 0, el: 0, ec: 0, text: '{"id":0,"level":"new"}\n' }], now);
  r = await report(page, (x) => x.version === 2 && x.stats.parsed >= x.stats.lines);
  check.eq('one more line, the selection follows its record', [r.stats.lines, r.stats.valid, r.active, r.activeText], [22, 19, 3, lines[2]]);
  // 2. Two changes in one message: inside the active line, and two lines joined further down.
  const at = now[3].indexOf('slow query');
  const joined = now.slice();
  joined[3] = now[3].replace('slow query', 'slow 查询');
  joined.splice(8, 2, now[8] + now[9]);
  await edit(2, 3, [{ sl: 8, sc: now[8].length, el: 9, ec: 0, text: '' }, { sl: 3, sc: at, el: 3, ec: at + 10, text: 'slow 查询' }], joined);
  r = await report(page, (x) => x.version === 3 && x.stats.parsed >= x.stats.lines);
  now = joined;
  check.eq('the edited line shows the new text', r.activeText, now[3]);
  check.eq('two lines joined: one line less, and it is not valid JSON', [r.stats.lines, r.stats.errors], [21, 3]);
  check.eq('nothing asked for the whole text so far', (await posted(page, 'resync')).length, 0);
  // 3. The last line feed goes away: the same records, no empty last line.
  const last = now.length - 1;
  await edit(3, 4, [{ sl: last - 1, sc: now[last - 1].length, el: last, ec: 0, text: '' }], now.slice(0, -1));
  r = await report(page, (x) => x.version === 4);
  check.eq('records stay the same without the last line feed', r.stats.lines, 21);
  // 4. Changes that do not fit (a wrong base version, then a wrong size): the webview asks for the text.
  await edit(9, 10, [{ sl: 0, sc: 0, el: 0, ec: 0, text: 'x' }], now);
  await page.waitForFunction(() => window.harness.posted('resync').length === 1);
  await send(page, { type: 'edit', base: 4, version: 5, lineCount: 99, chars: 1, eol: 1, changes: [{ sl: 0, sc: 0, el: 0, ec: 0, text: 'x' }] });
  await page.waitForFunction(() => window.harness.posted('resync').length === 2);
  r = await report(page);
  check.eq('the view is unchanged after a mismatch', [r.version, r.stats.lines], [4, 21]);
  await send(page, { type: 'update', text, version: 6 });
  r = await report(page, (x) => x.version === 6 && x.stats.parsed >= x.stats.lines);
  check.eq('the whole text puts both sides in step again', [r.stats.lines, r.stats.valid, r.stats.errors], [21, 18, 2]);
});

await scenario('W40', 'Keyboard: fold arrows, toolbar buttons, grid headers and graph nodes work without a mouse', [], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl');
  await complete(page);
  await rowLocator(page, 2).click();
  let r = await report(page, (x) => x.active === 2);
  const rows = r.formatted.totalRows;
  const focusInfo = () => page.evaluate(() => {
    const a = document.activeElement;
    return { tag: a.tagName.toLowerCase(), cls: a.getAttribute('class'), expanded: a.getAttribute('aria-expanded'), row: a.closest('.row')?.dataset.j ?? null };
  });
  // The fold arrow of "user" (the second arrow of the record) is a button.
  await page.locator('.formatted .row[data-r="2"] .fold[data-k]').nth(1).focus();
  const before = await focusInfo();
  check.eq('a fold arrow is a button that says it is open', [before.tag, before.expanded], ['button', 'true']);
  await page.keyboard.press('Enter');
  r = await report(page, (x) => x.formatted.totalRows < rows);
  let now = await focusInfo();
  check.eq('Enter folds the node; the focus stays on its arrow', [now.cls, now.expanded, now.row], ['fold closed', 'false', before.row]);
  check.eq('Enter on a button does not open the record editor', await page.locator('.editpanel:not([hidden])').count(), 0);
  await page.keyboard.press('Space');
  r = await report(page, (x) => x.formatted.totalRows === rows);
  now = await focusInfo();
  check.eq('Space unfolds it again', [now.cls, now.expanded], ['fold', 'true']);
  // Toolbar: Enter on the Grid tab switches the view.
  await tabBtn(page, 'grid').focus();
  await page.keyboard.press('Enter');
  r = await report(page, (x) => x.view === 'grid');
  check.eq('Enter on a toolbar button presses it', [r.view, await page.locator('.editpanel:not([hidden])').count()], ['grid', 0]);
  // Grid: Enter on a header sorts, twice for descending.
  await page.locator('.gh[data-col="ms"]').focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(100);
  check.eq('Enter on a header sorts by it', [await page.locator('.grows .grow').first().getAttribute('data-id'), await page.locator('.gh[data-col="ms"]').getAttribute('aria-sort')], ['2', 'descending']);
  check.eq('the header keeps the focus', (await focusInfo()).cls.includes('gh'), true);
  // Graph: nodes take the focus; Enter selects, Left folds, Right unfolds.
  await tabBtn(page, 'graph').click();
  r = await report(page, (x) => x.view === 'graph' && x.graph);
  const nodes = r.graph.nodes;
  const user = page.locator('.gn').filter({ has: page.locator('.gtitle', { hasText: 'user' }) }).first();
  await user.focus();
  await page.keyboard.press('Enter');
  r = await report(page, (x) => x.graph.selectedPath === '$.user');
  check.eq('Enter selects the node', r.graph.selectedPath, '$.user');
  await page.keyboard.press('ArrowLeft');
  r = await report(page, (x) => x.graph.nodes < nodes);
  const folded = await page.evaluate(() => [document.activeElement.getAttribute('class')?.includes('gn'), document.activeElement.getAttribute('aria-expanded')]);
  check.eq('Left folds it (its child nodes go away); the focus stays on the node', folded, [true, 'false']);
  await shot('Graph: a node folded with the keyboard, focus ring on it');
  await page.keyboard.press('ArrowRight');
  r = await report(page, (x) => x.graph.nodes === nodes);
  check.eq('Right unfolds it', r.graph.nodes, nodes);
});

await scenario('W41', 'Search with jq and JSONPath: JSON Lines records, results in one document, errors', [], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl');
  await complete(page);
  const count = () => page.locator('.search .count').innerText();
  await page.fill('.toolbar .search input', '.level == "warn"');
  let r = await report(page, (x) => x.matches === 3);
  check.ok('jq matches records, and says it is jq', (await count()).startsWith('jq · '), await count());
  await page.fill('.toolbar .search input', 'select(.ms > 100) | .user.name');
  r = await report(page, (x) => x.matches === 1);
  check.eq('select and a pipe', r.matches, 1);
  await page.fill('.toolbar .search input', '$[?@.ms > 10]');
  r = await report(page, (x) => x.matches === 3);
  check.ok('JSONPath filter on each record', (await count()).startsWith('JSONPath · '), await count());
  await page.fill('.toolbar .search input', '$..roles[?@ == "admin"]');
  r = await report(page, (x) => x.matches === 1);
  check.eq('JSONPath descendants', r.matches, 1);
  await page.fill('.toolbar .search input', '.level ==');
  r = await report(page, (x) => x.notes.some((n) => n.startsWith('jq: ')));
  check.ok('an invalid query is searched as text and says why', r.notes.some((n) => n.startsWith('jq: ')), r.notes);
  await shot('jq error in the status bar');
  // One JSON document: results are places in it.
  await open(page, 'doc.json', { text: JSON.stringify({ rows: [{ id: 1, tags: ['x'] }, { id: 2, tags: [] }], meta: { n: 2 } }, null, 2) });
  await page.fill('.toolbar .search input', '.rows[] | select(.id == 2) | .tags');
  r = await report(page, (x) => x.matches === 1);
  await page.press('.toolbar .search input', 'Enter');
  await page.waitForFunction(() => document.querySelector('.formatted .row.hit')?.textContent.includes('"tags": []'));
  check.eq('Enter goes to the result', await count(), 'jq · 1 / 1');
  await page.fill('.toolbar .search input', '.rows | length');
  r = await report(page, (x) => x.notes.includes('Result: 2'));
  check.ok('a computed value shows in the status bar', r.notes.includes('Result: 2'), r.notes);
  await page.fill('.toolbar .search input', '$..id');
  r = await report(page, (x) => x.matches === 2);
  check.eq('JSONPath in one document', r.matches, 2);
});

await scenario('W42', 'Follow mode: new lines at the end show at once (a large file, and a text document)', [], async ({ page, check }) => {
  await openBlank(page);
  const version = await page.evaluate(() => window.harness.loadLarge('big.jsonl', new TextEncoder().encode('{"id":1}\n{"id":2}\n{"id":3'), { readOnly: false }));
  let r = await report(page, (x) => x.large && !x.loading && x.stats.parsed >= x.stats.lines);
  check.eq('three lines; the last one has no line end yet and is cut off', [r.stats.lines, r.stats.valid, r.stats.errors], [3, 2, 1]);
  await page.click('.follow-btn');
  r = await report(page, (x) => x.active === 2);
  check.eq('follow on: the host is told, the last line is the current one', [(await posted(page, 'follow')).at(-1), r.active], [{ type: 'follow', on: true }, 2]);
  check.eq('following does not move the editor cursor', (await posted(page, 'select')).length, 0);
  await send(page, { type: 'append', version, data: new TextEncoder().encode(',"more":true}\n{"id":4}\n{"id":5}\n') });
  r = await report(page, (x) => x.stats.lines === 5 && x.stats.parsed >= 5);
  check.eq('the open last line goes on; new lines follow; the view stays at the end', [r.stats.valid, r.active, r.activeText], [5, 4, '{"id":5}']);
  check.ok('the line that went on is read again', (await page.evaluate(() => window.harness.lastReport().stats.errors)) === 0);
  await send(page, { type: 'notice', message: 'New lines were added to the file.', action: 'append' });
  await page.click('.banner .banner-act');
  check.eq('without follow: a button loads the new lines', (await posted(page, 'loadAppended')).length, 1);
  // A text document: an edit that adds a line at the end.
  await open(page, 'events.jsonl');
  await complete(page);
  await page.click('.follow-btn');
  r = await report(page, (x) => x.active === 20);
  const text = await page.evaluate(async () => (await (await fetch('/test/fixtures/events.jsonl')).text()));
  await send(page, { type: 'update', text: text + '{"id":9999}\n', version: 2 });
  r = await report(page, (x) => x.version === 2 && x.active === 21);
  check.eq('a text document in follow mode goes to the new last line', r.activeText, '{"id":9999}');
});

await scenario('W43', 'Export: rows as CSV or JSON Lines, sent in pieces when the host is ready', [], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl');
  await complete(page);
  await page.click('.export-btn');
  const items = await page.$$eval('.export-menu .menu-item', (els) => els.map((e) => e.dataset.export));
  check.eq('menu: all rows, and the selected line', items, [
    'copy:tsv',
    'rows:jsonl',
    'rows:csv',
    'rows:tsv',
    'rows:json',
    'rows:md',
    'rows:sql',
    'selected:jsonl',
    'selected:csv',
    'selected:tsv',
    'selected:json',
    'selected:md',
    'selected:sql',
  ]);
  await shot('Export menu');
  await page.click('[data-export="rows:csv"]');
  const start = (await posted(page, 'exportStart')).at(-1);
  check.eq('the host is asked where to save (20 lines with text; the blank line is left out)', [start.format, start.rows, start.name], ['csv', 20, 'events-rows']);
  await send(page, { type: 'exportReady', id: start.id, ok: true });
  await page.waitForFunction(() => window.harness.posted('exportData').length === 1);
  const piece = (await posted(page, 'exportData'))[0];
  const lines = piece.data.split('\n');
  check.eq('a CSV header with a byte order mark', lines[0].slice(0, 20), '﻿(value),id,ts,level');
  check.ok('nested values are compact JSON, quoted', lines[3].includes('"{""id"":""u_17"",""name"":""Ada"",""roles"":[""admin"",""ops""]}"'), lines[3]);
  check.eq('a header and 20 rows (an invalid line keeps its text in the first column)', lines.length, 1 + 20 + 1);
  await send(page, { type: 'exportReady', id: start.id, ok: true });
  await page.waitForFunction(() => window.harness.posted('exportData').length === 2);
  check.eq('then the last, empty piece', (await posted(page, 'exportData'))[1], { type: 'exportData', id: start.id, data: '', done: true });
  // Search narrows the rows; JSON Lines are the raw lines.
  await page.fill('.toolbar .search input', 'level=warn');
  await report(page, (x) => x.matches === 3);
  await page.click('.export-btn');
  await page.click('[data-export="rows:jsonl"]');
  const s2 = (await posted(page, 'exportStart')).at(-1);
  await send(page, { type: 'exportReady', id: s2.id, ok: true });
  await page.waitForFunction((id) => window.harness.posted('exportData').some((m) => m.id === id), s2.id);
  const jl = (await posted(page, 'exportData')).find((m) => m.id === s2.id).data;
  check.eq('three raw lines', jl.trim().split('\n').length, 3);
  check.ok('lines exactly as in the file', jl.includes('"trace":9007199254740993'), jl.slice(0, 120));
});
await scenario('W44', 'Grid: column statistics in the filter popup; a large file sorts and filters after reading its columns', [], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl', { config: { defaultView: 'grid' } });
  await complete(page);
  await page.hover('.gh[data-col="ms"]');
  await page.click('.gh[data-col="ms"] .gh-f');
  const stats = await page.locator('.gf-stats').innerText();
  check.ok('types, distinct values, min, max, mean', /number \d+/.test(stats) && /\(missing\) \d+/.test(stats) && /distinct/.test(stats) && /min 8 · max 1,?840/.test(stats), stats);
  await shot('Column statistics');
  await page.keyboard.press('Escape');
  // 250 000 lines of a large file: records are not all kept, so the column is read first.
  await openBlank(page);
  await page.evaluate(() => {
    const rows = [];
    for (let i = 0; i < 250000; i++) rows.push(`{"id":${i},"v":${(i * 7919) % 1000}}`);
    return window.harness.loadLarge('big.jsonl', new TextEncoder().encode(rows.join('\n') + '\n'), { chunk: 1 << 20, config: { defaultView: 'grid' } });
  });
  await report(page, (x) => x.large && !x.loading && x.stats.parsed >= x.stats.lines && x.view === 'grid', 30000);
  await page.click('.gh[data-col="v"]');
  await page.click('.gh[data-col="v"]');
  let r = await report(page, (x) => x.notes.length === 0 && x.grid.rows === 250000, 30000);
  await page.waitForTimeout(100);
  check.eq('sorted descending: the first row has v = 999 (record 321)', await page.locator('.grows .grow').first().getAttribute('data-id'), '321');
  await page.click('.gh[data-col="v"] .gh-f');
  await page.waitForFunction(() => document.querySelectorAll('.gf-list .gf-item').length > 0, null, { timeout: 30000 });
  check.ok('the value list of a 250 000-row column', (await page.locator('.gf-stats').innerText()).includes('1,000 distinct'));
  await page.fill('.gf-search input', '999');
  r = await report(page, (x) => x.grid.rows === 250, 30000);
  check.eq('a text filter on the column', r.grid.rows, 250);
});

await scenario('W45', 'Grid: edit a cell (JSON Lines: the line with only that value changed; a JSON document: the value at its path)', [], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl', { config: { defaultView: 'grid' } });
  await complete(page);
  const line0 = await page.evaluate(async () => (await (await fetch('/test/fixtures/events.jsonl')).text()).split('\n')[0]);
  await page.locator('.grow[data-id="0"] .gc').filter({ hasText: 'login ok' }).dblclick();
  const input = page.locator('.gedit');
  check.eq('the editor holds the text of the string', await input.inputValue(), 'login ok');
  await shot('Editing a cell');
  await input.fill('signed in "now"');
  await input.press('Enter');
  const sent = (await posted(page, 'editLine')).at(-1);
  check.eq('the line is sent with only that value changed', sent, { type: 'editLine', line: 0, original: line0, text: line0.replace('"login ok"', '"signed in \\"now\\""'), exact: true, cell: true });
  await send(page, { type: 'editResult', ok: false, message: 'Line 1 changed after the edit started. Nothing was written.' });
  await page.waitForFunction(() => document.querySelector('.banner:not([hidden])')?.textContent.includes('changed after'));
  check.ok('a refused edit shows in the banner', true);
  // A number cell takes JSON; text that is not JSON is refused there.
  await page.locator('.grow[data-id="1"] .gc.tn').filter({ hasText: '42' }).dblclick();
  await input.fill('forty');
  await input.press('Enter');
  check.eq('not JSON in a number cell: marked, not sent', [await input.getAttribute('class'), (await posted(page, 'editLine')).length], ['gedit bad', 1]);
  await input.fill('43');
  await input.press('Enter');
  check.ok('a number is written as a number', (await posted(page, 'editLine')).at(-1).text.includes('"ms":43'));
  // One JSON document: the value at its path.
  await open(page, 'doc.json', { text: '{"a": 1, "b": "x", "c": {"d": true}}', config: { defaultView: 'grid' } });
  await page.locator('.grow[data-id="1"] .gc').nth(1).dblclick();
  await input.fill('y');
  await input.press('Enter');
  check.eq('a JSON document sends the path and its version', (await posted(page, 'editValue')).at(-1), { type: 'editValue', path: ['b'], version: 1, text: '"y"', cell: true });
  await page.locator('.grow[data-id="2"] .vchip').dblclick();
  check.eq('objects are not edited in a cell', await page.locator('.gedit').count(), 0);
});

await scenario('W46', 'Compare two lines: the differences, field by field, and the diff editor', [], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl');
  await complete(page);
  check.ok('no compare button for one line', await page.locator('.compare-btn').isHidden());
  await send(page, { type: 'selection', lines: [2, 3], active: 3 });
  await report(page, (x) => x.selected.length === 2);
  await page.click('.compare-btn');
  const panel = page.locator('.comparepanel');
  await panel.waitFor({ state: 'visible' });
  const rows = await panel.locator('tr').allInnerTexts();
  check.ok('changed, removed and added members', rows.some((t) => t.startsWith('$.id')) && rows.some((t) => t.startsWith('$.trace')) && rows.some((t) => t.startsWith('$.job')), rows);
  check.ok('the count of differences', /\d+ differences/.test(await panel.locator('.ep-head').innerText()));
  await shot('Comparing lines 3 and 4');
  await panel.locator('.cmp-diff').click();
  const diff = (await posted(page, 'diff')).at(-1);
  check.eq('the diff editor gets both records, pretty-printed', [diff.left.title, diff.right.title, diff.left.text.startsWith('{\n  "id": 1003')], ['events.jsonl line 3', 'events.jsonl line 4', true]);
  await page.keyboard.press('Escape');
  check.ok('Esc closes the panel', await panel.isHidden());
});

await scenario('W47', 'Graph overview: shows when the graph is larger than the view; a click moves the view', [], async ({ page, check, shot }) => {
  const wide = {};
  for (let i = 0; i < 40; i++) wide['k' + i] = { a: { b: { c: i } } };
  await open(page, 'w.jsonl', { text: JSON.stringify(wide) + '\n', config: { defaultView: 'graph' } });
  await report(page, (x) => x.view === 'graph' && x.graph && x.graph.nodes > 100);
  await page.click('[data-z="in"]');
  await page.click('[data-z="in"]');
  const mini = page.locator('.gmini');
  check.ok('the overview shows when part of the graph is outside the view', await mini.isVisible());
  const before = await page.locator('.gsvg .vp').getAttribute('transform');
  const box = await mini.boundingBox();
  await page.mouse.click(box.x + box.width - 10, box.y + box.height - 10);
  check.ok('a click in the overview moves the view', (await page.locator('.gsvg .vp').getAttribute('transform')) !== before);
  await shot('Graph overview');
  await page.click('[data-z="fit"]');
  check.ok('hidden when the whole graph is in view', await mini.isHidden());
});

await scenario('W48', 'One JSON value over the string limit: an array is read item by item, another value from the bytes; a compressed file', [], async ({ page, check, shot }) => {
  await page.addInitScript(() => (window.__jsonlNextByteJsonAt = 1000));
  await openBlank(page);
  // An object that is mostly one array: its items become records, read when needed.
  const doc = { meta: { n: 1 }, rows: Array.from({ length: 2000 }, (_, i) => ({ id: i, name: 'n' + i + 'é😀' })) };
  await page.evaluate((t) => window.harness.loadLarge('doc.json', new TextEncoder().encode(t), { chunk: 777 }), JSON.stringify(doc, null, 1));
  let r = await report(page, (x) => x.large && x.fileName === 'doc.json' && x.stats.parsed >= x.stats.lines && x.stats.lines > 0, 20000);
  check.eq('the 2 000 items of $.rows are records', [r.isJsonl, r.stats.lines, r.stats.valid], [true, 2000, 2000]);
  check.ok('the banner says so', (await page.locator('.banner').innerText()).includes('2,000 items of $.rows'));
  check.eq('one line per record (made compact)', r.activeText, '{"id":0,"name":"n0é😀"}');
  check.eq('read-only: no Edit button', await page.locator('.a-edit').count(), 0);
  await shot('A huge JSON array read item by item');
  await send(page, { type: 'selection', lines: [1999], active: 1999 });
  await report(page, (x) => x.active === 1999);
  await page.locator('.formatted .row.first[data-r="1999"] .a-goto').click();
  // Pretty-printed with one space: "{", "meta" (3 lines), "rows": [, then each item takes 4 lines from line 5 (0-based).
  check.eq('Source goes to the line of the item in the file', (await posted(page, 'reveal')).at(-1).line, 5 + 1999 * 4);
  await page.fill('.toolbar .search input', '.id == 1500');
  r = await report(page, (x) => x.matches === 1);
  check.eq('jq on the items', r.matches, 1);
  await tabBtn(page, 'grid').click();
  r = await report(page, (x) => x.view === 'grid');
  check.eq('the grid has a row per item', [r.grid.rows, r.grid.columns], [1, ['id', 'name']]);
  // A value that is not mostly one array: parsed from the bytes as a whole.
  await openBlank(page);
  const text = '{"big":12345678901234567890,"s":"' + 'x'.repeat(2000) + '"}';
  await page.evaluate((t) => window.harness.loadLarge('one.json', new TextEncoder().encode(t), { chunk: 333 }), text);
  r = await report(page, (x) => x.large && x.fileName === 'one.json' && x.formatted, 20000);
  check.eq('one value', [r.isJsonl, r.stats.valid], [false, 1]);
  await page.fill('.toolbar .search input', '.big');
  r = await report(page, (x) => x.matches === 1);
  await page.press('.toolbar .search input', 'Enter');
  await page.waitForFunction(() => document.querySelector('.formatted .row.hit')?.textContent.includes('12345678901234567890'));
  check.ok('a big integer keeps its text', true);
  await openBlank(page);
  await page.evaluate(() => window.harness.loadLarge('bad.json', new TextEncoder().encode('{"a": [1, 2,, 3]}' + ' '.repeat(2000))));
  await page.waitForFunction(() => document.querySelector('.boot')?.textContent.includes('not valid JSON'));
  check.ok('an error says where', (await page.locator('.boot').innerText()).includes('byte 13'), await page.locator('.boot').innerText());
  // A compressed file can be edited record by record; it has no text view.
  await openBlank(page);
  await page.evaluate(() => window.harness.loadLarge('logs.jsonl.gz', new TextEncoder().encode('{"a":1}\n{"a":2}\n'), { readOnly: false }));
  r = await report(page, (x) => x.large && !x.loading && x.stats.parsed >= x.stats.lines);
  check.eq('a .jsonl.gz file is JSON Lines', [r.isJsonl, r.stats.valid], [true, 2]);
  check.eq('Edit, but no Open as Text', [await page.locator('.a-edit').count() > 0, await page.locator('.open-text').isHidden()], [true, true]);
});

await scenario('W49', 'Expand all on a file over 50 MB asks first; Cancel keeps Focus, Expand all expands every line', [], async ({ page, check, shot }) => {
  await openBlank(page);
  await page.evaluate(() => window.harness.loadLarge('big.jsonl', new TextEncoder().encode('{"a":1}\n{"b":{"c":2}}\n{"d":[1,2]}\n'), { readOnly: false }));
  let r = await report(page, (x) => x.large && !x.loading && x.stats.parsed >= x.stats.lines);
  await page.click('.toolbar [data-mode="all"]');
  await page.waitForFunction(() => document.querySelector('.banner:not([hidden])')?.textContent.includes('Expand all parses every line'));
  await shot('Expand all on a large file asks first');
  await page.locator('.banner .banner-act', { hasText: 'Cancel' }).click();
  await page.waitForTimeout(150);
  r = await report(page);
  check.eq('Cancel: still Focus', [r.expandMode, r.formatted.expandedRecords], ['focus', 1]);
  await page.click('.toolbar [data-mode="all"]');
  await page.locator('.banner .banner-act', { hasText: 'Expand all' }).click();
  r = await report(page, (x) => x.expandMode === 'all');
  check.eq('confirmed: every line is expanded', r.formatted.expandedRecords, 3);
  await page.click('.toolbar [data-mode="focus"]');
  await page.click('.toolbar [data-mode="all"]');
  r = await report(page, (x) => x.expandMode === 'all');
  check.eq('asked once per file', r.formatted.expandedRecords, 3);
});

await scenario('W50', 'jq modules come from the host; input and inputs run once over the whole file', [], async ({ page, check, shot }) => {
  await open(page, 'events.jsonl');
  await complete(page);
  await page.fill('.toolbar .search input', 'import "lib" as l; select(.ms | l::slow)');
  await page.waitForFunction(() => window.harness.posted('readModules').length === 1);
  check.eq('the module is asked for', (await posted(page, 'readModules'))[0], { type: 'readModules', keys: ['jq:lib'] });
  await send(page, { type: 'modules', files: { 'jq:lib': 'def slow: . != null and . > 100;' } });
  let r = await report(page, (x) => x.matches === 1);
  check.eq('then the query runs', r.matches, 1);
  await page.fill('.toolbar .search input', 'include "none"; .');
  await page.waitForFunction(() => window.harness.posted('readModules').length === 2);
  await send(page, { type: 'modules', files: { 'jq:none': null } });
  r = await report(page, (x) => x.notes.some((n) => n.includes('module not found')));
  check.ok('a module that is not there says so', true);
  await page.fill('.toolbar .search input', '[inputs | .ms // 0] | add');
  r = await report(page, (x) => x.notes.includes('Result: 1907'));
  check.ok('an aggregate over every record shows in the status bar', r.notes.includes('Result: 1907'), r.notes);
  // As in jq, .level on a record that is an array is an error: `?` skips it.
  await page.fill('.toolbar .search input', 'inputs | select(.level? == "warn")');
  r = await report(page, (x) => x.matches === 3);
  check.eq('records from inputs are matches', r.matches, 3);
  await shot('inputs: the records that match');
  await page.fill('.toolbar .search input', '.user.name as $n | "\\($n)!" == "Ada!"');
  r = await report(page, (x) => x.matches === 4 && !x.notes.length);
  check.eq('string interpolation in a filter', r.matches, 4);
  await page.fill('.toolbar .search input', '.tags as [$a] ?// $a | $a == "db"');
  r = await report(page, (x) => x.matches === 1);
  check.eq('?// destructuring', r.matches, 1);
});

await scenario('W36', 'The background scan and search do not wait for timers (a window in the background slows timers down)', [], async ({ page, check }) => {
  await openBlank(page);
  // Every timer takes at least 3 seconds, as in a window the system put to sleep.
  await page.evaluate(() => {
    const real = window.setTimeout.bind(window);
    window.setTimeout = (fn, ms, ...args) => real(fn, Math.max(ms || 0, 3000), ...args);
  });
  await page.evaluate(() => {
    const rows = [];
    // About 24 MB: above the size where a search runs in slices.
    for (let i = 0; i < 200000; i++) rows.push(JSON.stringify({ id: i, level: i % 7 ? 'info' : 'warn', msg: 'request finished ' + i + ' ' + 'x'.repeat(40), ms: i % 900 }));
    return window.harness.load('big.jsonl', { text: rows.join('\n') + '\n' });
  });
  // The report itself comes from a (slow) timer. The scan must be complete when it arrives.
  const first = await page.waitForFunction(() => window.harness.posted('report')[0]?.report, null, { timeout: 15000 }).then((h) => h.jsonValue());
  check.eq('the whole file is scanned by the first report', [first.stats.parsed, first.stats.valid], [200000, 200000]);
  await page.fill('.toolbar .search input', 'level=warn');
  const r = await report(page, (x) => x.matches > 0 && !x.searching, 20000);
  check.eq('the sliced search finishes too', r.matches, Math.ceil(200000 / 7));
});

await scenario('W51', 'Grid scales past 1.5M rows (>33.5M px); cross-token marks, nested sub-grid reveal, and Graph jq search', [], async ({ page, check }) => {
  // 1. Cross-token plain-text <mark> in Formatted view, and nested sub-grid double-click reveal in Grid.
  await open(page, 'events.jsonl');
  await complete(page);
  await page.fill('.toolbar .search input', '"id": 1001');
  await report(page, (x) => x.matches >= 0);
  await page.fill('.toolbar .search input', '"id":1001');
  await report(page, (x) => x.matches === 1);
  // Expand record 0 (active) shows `"id": 1001`; check cross-span mark on `"id": 1001` in single JSON too.
  await open(page, 'sample.json');
  await complete(page);
  await page.fill('.toolbar .search input', '"name": "Lin"');
  let r = await report(page, (x) => x.matches === 1);
  await page.press('.toolbar .search input', 'Enter');
  await page.waitForFunction(() => document.querySelectorAll('.formatted .row.hit mark').length >= 2);
  check.ok('cross-token plain-text search marks across key, colon and value spans', true);

  // 2. Graph view highlights jq / JSONPath matches on a single JSON document and updates the counter.
  await tabBtn(page, 'graph').click();
  r = await report(page, (x) => x.view === 'graph');
  await page.fill('.toolbar .search input', '$.maintainers[1].name');
  r = await report(page, (x) => x.matches === 1);
  check.eq('graph counter shows JSONPath match count', await page.locator('.search .count').innerText(), 'JSONPath · – / 1');
  await page.press('.toolbar .search input', 'Enter');
  r = await report(page, (x) => x.graph?.selectedPath === '$.maintainers[1]');
  check.eq('Enter in Graph selects the node containing the matched member', r.graph.selectedPath, '$.maintainers[1]');

  // 3. Nested sub-grid double-click reveals the nested member path.
  await open(page, 'events.jsonl', { config: { defaultView: 'grid' } });
  await complete(page);
  await page.locator('.grow[data-id="0"] .vchip').first().click();
  await report(page, (x) => x.grid.openCells === 1);
  await page.locator('.grow[data-id="0"] .ng td.tk', { hasText: 'name' }).dblclick();
  await page.waitForFunction(() => window.harness.posted('reveal').length > 0);
  check.eq('double-clicking a nested sub-grid cell reveals its nested path', (await posted(page, 'reveal')).at(-1), { type: 'reveal', line: 0, path: ['user', 'name'] });

  // 4. Grid with 1 500 000 rows (>40M unscaled px, above Chromium's 33.5M px CSS limit): last row is reachable.
  await openBlank(page);
  await page.evaluate(() => {
    const chunk = new TextEncoder().encode('{"a":1}\n'.repeat(100000));
    window.harness.send({
      type: 'init',
      doc: { uri: 'file:///fixtures/huge.jsonl', fileName: 'huge.jsonl', languageId: 'jsonl', isJsonl: true, host: 'preview', large: { bytes: chunk.length * 15 }, readOnly: true },
      text: '',
      version: 500,
      config: window.harness.config({ defaultView: 'grid' }),
    });
    for (let k = 0; k < 15; k++) window.harness.send({ type: 'chunk', version: 500, data: chunk, done: k === 14 });
  });
  r = await report(page, (x) => x.large && !x.loading && x.view === 'grid' && x.grid?.rows === 1500000, 30000);
  await send(page, { type: 'selection', lines: [1499999], active: 1499999 });
  await page.waitForFunction(() => document.querySelector('.grow[data-id="1499999"]'), null, { timeout: 10000 });
  check.ok('row 1,500,000 renders in the Grid past the 33.5M px browser height limit', await page.locator('.grow[data-id="1499999"]').isVisible());
});

await scenario('W52', 'v0.8 features: JSON unpack, multiline & Markdown inspector, search modes, jq Transform, Timeline, Bookmarks, Column Manager, range filter, Schema, Batch rewrite & Markdown export', [], async ({ page, check, shot }) => {
  const sample = [
    JSON.stringify({
      id: 1,
      ts: '2026-10-27T09:00:00Z',
      ms: 10,
      payload: '{"nested":{"ok":true},"items":[1,2]}',
      note: '# Heading\n\nLine two\nLine three',
      tok: 'https://api.test/cb?code=abc%20123&state=xyz',
    }),
    JSON.stringify({ id: 2, ts: '2026-10-27T09:05:00Z', ms: 50, payload: '{"nested":{"ok":false}}', note: 'hello [lit]+', tok: 'plain' }),
    JSON.stringify({ id: 3, ts: '2026-10-27T09:10:00Z', ms: 200, payload: '{}', note: 'HELLO world', tok: 'plain' }),
  ].join('\n') + '\n';

  await open(page, 'v08.jsonl', { text: sample });
  let r = await complete(page);
  check.eq('3 valid records', r.stats.valid, 3);

  // 1. Nested JSON-in-string unpack & multiline string expansion + Value Inspector (Markdown + URL decoded).
  await page.locator('.formatted .unpack-btn').first().click();
  await page.waitForFunction(() => document.querySelector('.formatted .rows')?.textContent.includes('"nested"'));
  check.ok('stringified JSON unpacked inline in Formatted view', (await page.locator('.formatted .rows').innerText()).includes('"ok": true'));

  await page.locator('.formatted .ml-btn').first().click();
  await page.waitForFunction(() => document.querySelectorAll('.formatted .ml-line').length >= 2);
  check.ok('multiline string expanded inline', (await page.locator('.formatted .rows').innerText()).includes('Line three'));

  await page.locator('.formatted .row[data-r="0"]').filter({ hasText: 'api.test' }).click({ button: 'right' });
  await page.locator('.ctx-menu [data-ctx="inspect"]').click();
  await page.locator('.valpanel').waitFor({ state: 'visible' });
  check.ok('URL query parameters decoded in Value Inspector', (await page.locator('.valpanel').innerText()).includes('abc 123'));
  await page.keyboard.press('Escape');
  check.ok('Escape closes Value Inspector', await page.locator('.valpanel').isHidden());

  await page.locator('.formatted .row[data-r="0"]').filter({ hasText: 'Heading' }).first().click({ button: 'right' });
  await page.locator('.ctx-menu [data-ctx="inspect"]').click();
  await page.locator('.valpanel [data-vtab="md"]').click();
  check.eq('Markdown tab renders heading safely', await page.locator('.valpanel .md-body h1').innerText(), 'Heading');
  await page.keyboard.press('Escape');

  // 2. Search mode toggles: literal (""), case-sensitive (Aa), regex (.*).
  await page.click('.lit-btn');
  await page.fill('.toolbar .search input', '[lit]+');
  r = await report(page, (x) => x.matches === 1);
  check.eq('literal mode matches [lit]+', r.matches, 1);
  await page.click('.lit-btn');

  await page.click('.case-btn');
  await page.fill('.toolbar .search input', 'HELLO');
  r = await report(page, (x) => x.matches === 1);
  check.eq('case-sensitive mode matches HELLO only', r.matches, 1);
  await page.click('.case-btn');

  await page.click('.regex-btn');
  await page.fill('.toolbar .search input', '"ms":(50|200)');
  r = await report(page, (x) => x.matches === 2);
  check.eq('regex mode matches 2 records', r.matches, 2);
  await page.click('.regex-btn');

  // 3. jq Transform virtual projection across views.
  await page.fill('.toolbar .search input', '{id, fast: (.ms < 100)}');
  await page.click('.xform-btn');
  await page.waitForFunction(() => document.querySelector('.proj-chip') !== null);
  await tabBtn(page, 'grid').click();
  r = await report(page, (x) => x.view === 'grid' && x.grid.columns.length === 2);
  check.eq('projected virtual Grid columns', r.grid.columns, ['id', 'fast']);
  await shot('jq Transform projected view in Grid');
  await page.click('[data-exit-xform]');
  await page.fill('.toolbar .search input', '');
  await tabBtn(page, 'formatted').click();
  r = await report(page, (x) => x.view === 'formatted' && x.stats.lines === 3);

  // 4. Bookmarks + Clear all filters chip + Timeline sparkline.
  await page.locator('.formatted .scroller').focus();
  await page.keyboard.press('b');
  await page.waitForFunction(() => document.querySelector('.formatted .row.first[data-r="0"].bookmarked') !== null);
  await page.click('.bm-btn');
  await page.waitForFunction(() => document.querySelectorAll('.formatted .row.first').length === 1);
  check.eq('bookmarked-only filter shows 1 record', await page.locator('.formatted .row.first').count(), 1);
  await page.click('.status [data-clear-all-filters]');
  await page.waitForFunction(() => document.querySelectorAll('.formatted .row.first').length === 3);
  check.eq('Clear all filters chip restores all 3 records', await page.locator('.formatted .row.first').count(), 3);

  await page.click('.timeline-btn');
  await page.locator('.timeline-bar').waitFor({ state: 'visible' });
  check.eq('timeline bar renders 48 buckets', await page.locator('.timeline-bar .tl-slot').count(), 48);
  await page.click('.timeline-btn');

  // 5. Grid Column Manager (pin & hide) + numeric >= Min / <= Max range filter + percentiles.
  await tabBtn(page, 'grid').click();
  r = await report(page, (x) => x.view === 'grid');
  await page.click('.cols-btn');
  await page.locator('.col-picker').waitFor({ state: 'visible' });
  await page.click('.col-picker [data-cpin="id"]');
  check.ok('pinned column has sticky class', (await page.locator('.gh[data-col="id"].sticky').count()) === 1);
  await page.click('.col-picker input[data-ctoggle="tok"]');
  r = await report(page, (x) => !x.grid.columns.includes('tok'));
  check.ok('hidden column removed from Grid', !r.grid.columns.includes('tok'));
  await page.keyboard.press('Escape');

  await page.hover('.gh[data-col="ms"]');
  await page.click('.gh[data-col="ms"] .gh-f');
  const gfStats = await page.locator('.gf-stats').innerText();
  check.ok('percentiles shown in numeric column stats', gfStats.includes('p50') && gfStats.includes('p95'), gfStats);
  await page.fill('.gfilter [data-fmin]', '20');
  await page.fill('.gfilter [data-fmax]', '100');
  r = await report(page, (x) => x.grid.rows === 1);
  check.eq('numeric [min, max] filter narrows to ms=50', r.grid.rows, 1);
  await page.click('.gfilter .gf-clear');
  r = await report(page, (x) => x.grid.rows === 3);
  await page.keyboard.press('Escape');

  // 6. Schema Generator modal, Batch jq Rewrite preview & apply, and Markdown Table export.
  await openTool(page, 'schema');
  await page.locator('.schemapanel').waitFor({ state: 'visible' });
  check.ok('TypeScript interface inferred', (await page.locator('.schemapanel .sp-code').innerText()).includes('export interface V08'));
  await page.click('.schemapanel [data-stab="zod"]');
  check.ok('Zod schema generated', (await page.locator('.schemapanel .sp-code').innerText()).includes('z.object'));
  await page.keyboard.press('Escape');

  await openTool(page, 'wand');
  await page.locator('.batchpanel').waitFor({ state: 'visible' });
  await page.fill('.batchpanel .batch-expr', '.ms += 5');
  await page.click('.batchpanel .batch-prev');
  await page.locator('.batchpanel .batch-diff').waitFor({ state: 'visible' });
  await page.click('.batchpanel .batch-apply');
  await page.waitForFunction(() => window.harness.posted('mutateLines').length === 1);
  const mut = (await posted(page, 'mutateLines'))[0];
  check.eq('Batch jq rewrite posts atomic rewrite mutation for all 3 lines', [mut.mutation.op, mut.mutation.edits.length], ['rewrite', 3]);
  await page.keyboard.press('Escape');

  await page.click('.export-btn');
  await page.click('[data-export="rows:md"]');
  const expStart = (await posted(page, 'exportStart')).at(-1);
  check.eq('Markdown table export started', expStart.format, 'md');
  await send(page, { type: 'exportReady', id: expStart.id, ok: true });
  await page.waitForFunction((id) => window.harness.posted('exportData').some((m) => m.id === id), expStart.id);
  const mdOut = (await posted(page, 'exportData')).find((m) => m.id === expStart.id).data;
  check.ok('Markdown pipe table header emitted', mdOut.startsWith('| id | ts | ms |'), mdOut.slice(0, 80));
});

await scenario('W53', 'v0.9 features: promoted nested Grid columns, Pivot summary, autocomplete, LLM Chat reader, Data Quality, Dataset Diff, Trace Waterfall, Cmd+G Go-To, Redaction, TSV/SQL export & Concatenated JSON stream', [], async ({ page, check, shot }) => {
  const v09Sample = [
    JSON.stringify({
      id: 'r1',
      ts: '2026-10-27T09:00:00.000Z',
      trace_id: 'tr-100',
      service: 'gateway',
      ms: 40,
      api_key: 'sk-1234567890abcdefghijklmnop',
      user: { name: 'Ada', tier: 'pro' },
      messages: [
        { role: 'user', content: 'Check Tokyo weather' },
        {
          role: 'assistant',
          thinking: 'Calling weather tool',
          content: '',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'weather', arguments: '{"city":"Tokyo"}' } }],
        },
        { role: 'tool', tool_call_id: 'c1', name: 'weather', content: '{"temp":22}' },
      ],
      usage: { total_tokens: 96 },
    }),
    JSON.stringify({
      id: 'r2',
      ts: '2026-10-27T09:00:00.015Z',
      trace_id: 'tr-100',
      service: 'worker',
      ms: 120,
      level: 'error',
      api_key: 'sk-9999999999abcdefghijklmnop',
      user: { name: 'Grace', tier: 'pro' },
    }),
    JSON.stringify({
      id: 'r2',
      ts: '2026-10-27T09:05:00.000Z',
      trace_id: 'tr-200',
      service: 'worker',
      ms: 80,
      api_key: 'sk-8888888888abcdefghijklmnop',
      user: { name: 'Linus', tier: 'free' },
    }),
  ].join('\n') + '\n';

  await open(page, 'v09.jsonl', { text: v09Sample });
  let r = await complete(page);
  check.eq('3 valid records loaded', r.stats.valid, 3);

  // 1. LLM Conversation & Agent Trace Reader (`Chat (N)` pill -> `.valpanel .chat-reader`).
  await page.locator('.formatted .chat-btn').first().click();
  await page.locator('.valpanel .chat-reader').waitFor({ state: 'visible' });
  const chatText = await page.locator('.valpanel .chat-reader').innerText();
  check.ok('Chat reader renders turns, tool call and token count', chatText.includes('Check Tokyo weather') && chatText.includes('weather'), chatText.slice(0, 120));
  await shot('LLM Conversation & Agent Trace Reader');
  await page.keyboard.press('Escape');

  // 2. Schema-Aware Search & jq Autocomplete (`.ac-menu` + Tab accept).
  await page.locator('.toolbar .search input').focus();
  await page.keyboard.type('.user.n');
  await page.locator('.ac-menu').waitFor({ state: 'visible' });
  await page.keyboard.press('Tab');
  check.eq('Tab accepts autocomplete field path', await page.locator('.toolbar .search input').inputValue(), '.user.name');
  await page.fill('.toolbar .search input', '');
  await report(page, (x) => !x.query);

  // 3. Trace / Request Waterfall View (right-click `trace_id` -> `Trace call flow`).
  await page.locator('.formatted .row[data-r="0"]').filter({ hasText: 'tr-100' }).click({ button: 'right' });
  await page.locator('.ctx-menu [data-ctx="trace"]').click();
  await page.locator('.tracepanel').waitFor({ state: 'visible' });
  check.eq('Trace waterfall correlates 2 spans for tr-100', await page.locator('.tracepanel .wf-row').count(), 2);
  await shot('Trace Waterfall modal');
  await page.locator('.tracepanel .wf-row[data-wf-rec="1"]').click();
  r = await report(page, (x) => x.active === 1);
  check.eq('clicking a waterfall span jumps to record 2', r.active, 1);

  // 4. Go to Line / % / Timestamp (`Cmd/Ctrl+G` `.goto-box`) + Home / End keys.
  await page.click('[data-goto-open]');
  await page.locator('.goto-box').waitFor({ state: 'visible' });
  await page.fill('.goto-in', '100%');
  await page.click('.goto-go');
  r = await report(page, (x) => x.active === 2);
  check.eq('Go to 100% jumps to last record', r.active, 2);
  await page.locator('.formatted .scroller').focus();
  await page.keyboard.press('Home');
  r = await report(page, (x) => x.active === 0);
  check.eq('Home key jumps to first record', r.active, 0);

  // 5. Pivot & Group-By Summary Panel (`.pivot-btn` -> `.piv-row` drill-down filter).
  await openTool(page, 'pivot');
  await page.locator('.pivotpanel').waitFor({ state: 'visible' });
  await page.selectOption('[data-piv-group]', 'service');
  await page.selectOption('[data-piv-metric]', 'ms');
  const pivText = await page.locator('.pivotpanel .piv-host').innerText();
  check.ok('Pivot groups by service and computes Sum/Avg', pivText.includes('worker') && pivText.includes('200'), pivText);
  await shot('Pivot & Group-By summary');
  await page.locator('.pivotpanel .piv-row').first().click();
  r = await report(page, (x) => x.matches === 2);
  check.eq('clicking Pivot row drills down to matching records', r.matches, 2);
  await page.click('.status [data-clear-all-filters]');
  await report(page, (x) => !x.query && x.stats.lines === 3);

  // 6. Data Quality & Duplicate Finder (`.quality-btn` -> `Filter N lines` on duplicate `id`).
  await openTool(page, 'quality');
  await page.locator('.qualitypanel').waitFor({ state: 'visible' });
  check.ok('Data quality detects duplicate primary key r2', (await page.locator('.qualitypanel').innerText()).includes('r2'));
  await page.locator('.qualitypanel [data-qfilter="0"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.formatted .row.first').length === 2);
  check.eq('Quality issue filter narrows view to the 2 duplicate-id lines', await page.locator('.formatted .row.first').count(), 2);
  await page.click('.status [data-clear-all-filters]');
  await page.waitForFunction(() => document.querySelectorAll('.formatted .row.first').length === 3);

  // 7. Promote Nested Path to Top-Level Grid Column (`user.name` + `Flatten 1 level`).
  await tabBtn(page, 'grid').click();
  r = await report(page, (x) => x.view === 'grid');
  await page.click('.cols-btn');
  await page.locator('.col-picker').waitFor({ state: 'visible' });
  await page.fill('[data-cpromote-in]', 'user.name');
  await page.click('[data-cpromote-btn]');
  r = await report(page, (x) => x.grid.columns.includes('user.name'));
  check.ok('promoted nested path user.name appears as a Grid column', r.grid.columns.includes('user.name'));
  await page.click('[data-cflatten]');
  r = await report(page, (x) => x.grid.columns.includes('user.tier'));
  check.ok('Flatten 1 level adds user.tier and usage.total_tokens', r.grid.columns.includes('user.tier') && r.grid.columns.includes('usage.total_tokens'));
  await page.keyboard.press('Escape');

  // 8. Cross-File Dataset Diff (`fileDiff` host message -> key-aligned diff).
  const otherText = [
    JSON.stringify({ id: 'r1', ms: 55, service: 'gateway' }),
    JSON.stringify({ id: 'r4', ms: 10, service: 'billing' }),
  ].join('\n');
  await send(page, { type: 'fileDiff', otherName: 'v09-next.jsonl', otherText });
  await page.locator('.filediffpanel').waitFor({ state: 'visible' });
  await page.selectOption('[data-fd-align]', 'k:id');
  const fdText = await page.locator('.filediffpanel').innerText();
  check.ok('Dataset comparison aligns by id and shows Modified/Added/Removed', fdText.includes('id=r4') && fdText.includes('id=r1'), fdText.slice(0, 140));
  await page.keyboard.press('Escape');

  // 9. PII & Secret Redaction + TSV clipboard copy + SQL export.
  await page.click('.export-btn');
  await page.check('[data-export-redact]');
  await page.click('[data-export="copy:tsv"]');
  await page.waitForFunction(() => window.harness.posted('copy').length >= 1);
  const tsvClip = (await posted(page, 'copy')).at(-1).text;
  check.ok('TSV copy redacts sk-... API keys while keeping user.name', !tsvClip.includes('sk-1234567890') && tsvClip.includes('Ada'), tsvClip.slice(0, 160));

  await page.click('.export-btn');
  await page.click('[data-export="rows:sql"]');
  const sqlStart = (await posted(page, 'exportStart')).at(-1);
  check.eq('SQL export started', sqlStart.format, 'sql');
  await send(page, { type: 'exportReady', id: sqlStart.id, ok: true });
  await page.waitForFunction((id) => window.harness.posted('exportData').some((m) => m.id === id), sqlStart.id);
  const sqlOut = (await posted(page, 'exportData')).find((m) => m.id === sqlStart.id).data;
  check.ok('SQL DDL + INSERT generated with redaction', sqlOut.includes('CREATE TABLE IF NOT EXISTS "v09"') && sqlOut.includes('INSERT INTO "v09"') && !sqlOut.includes('sk-1234567890'), sqlOut.slice(0, 200));

  // 10. Concatenated multi-line JSON stream auto-detection + Explicit State Machine UX/AX contract.
  await open(page, 'stream.json', { isJsonl: false, text: '{\n  "id": 1,\n  "v": "first"\n}\n{\n  "id": 2,\n  "v": "second"\n}\n' });
  r = await complete(page);
  check.eq('concatenated multi-line JSON stream parsed as 2 JSONL records', [r.isJsonl, r.stats.valid], [true, 2]);
  check.eq('AX data-lifecycle and data-modal attributes reflect ready idle state', await page.evaluate(() => [document.getElementById('app').dataset.lifecycle, document.getElementById('app').dataset.modal]), ['ready', 'none']);

  // Opening a second modal automatically closes the first modal and Escape restores focus to the trigger button.
  await openTool(page, 'schema');
  r = await report(page, (x) => x.machines?.modal === 'schema');
  check.eq('machines snapshot reports schema modal', r.machines.modal, 'schema');
  await openTool(page, 'pivot');
  r = await report(page, (x) => x.machines?.modal === 'pivot');
  check.ok('opening Pivot modal automatically closes Schema modal (no stacked modals)', (await page.locator('.schemapanel').isHidden()) && (await page.locator('.pivotpanel').isVisible()));
  await page.keyboard.press('Escape');
  r = await report(page, (x) => x.machines?.modal === null);
  check.eq('Escape closes modal and returns focus to initial trigger button', await page.evaluate(() => document.activeElement?.classList.contains('tools-btn')), true);
});

await scenario('W54', 'v1.0 SQL mode, 2D Cross-Tab, Charts, Schema Validation, Grid Computed/MultiSort/Footer, Go/Rust/DuckDB, Image Preview & Palette', [], async ({ page, check, shot }) => {
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const v10Sample = [
    JSON.stringify({ id: 1, service: 'auth', region: 'us', ms: 40, img: tinyPng, messages: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello A' }] }),
    JSON.stringify({ id: 2, service: 'auth', region: 'eu', ms: 80, messages: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Bonjour A' }] }),
    JSON.stringify({ id: 3, service: 'pay', region: 'us', ms: 120 }),
    JSON.stringify({ id: 4, service: 'pay', region: 'us', ms: 200 }),
  ].join('\n');
  await open(page, 'v10.jsonl', { isJsonl: true, text: v10Sample });
  let r = await complete(page);
  check.eq('v10 sample loaded', r.stats.valid, 4);

  // 1. Lightweight SQL Query Mode (F1) & one-click exit (IX-2)
  await page.fill('.toolbar .search input', 'SELECT service, COUNT(*) AS n, AVG(ms) AS avg_ms GROUP BY service ORDER BY avg_ms DESC');
  r = await report(page, (x) => x.stats.lines === 2);
  check.eq('SQL GROUP BY projects 2 aggregated rows', r.stats.lines, 2);
  await page.click('[data-exit-xform]');
  r = await report(page, (x) => x.stats.lines === 4);
  check.eq('Clicking Projected × exits SQL projection cleanly', r.stats.lines, 4);

  // 2. 2D Cross-Tab Pivot Matrix (F2)
  await openTool(page, 'pivot');
  await page.locator('.pivotpanel').waitFor({ state: 'visible' });
  await page.selectOption('[data-piv-group]', 'service');
  await page.selectOption('[data-piv-col]', 'region');
  check.ok('2D Cross-Tab matrix renders piv-xtab table', (await page.locator('.pivotpanel .piv-xtab').count()) === 1);
  await page.keyboard.press('Escape');

  // 3. Interactive Charts Explorer (F3)
  await openTool(page, 'charts');
  await page.locator('.charts-panel').waitFor({ state: 'visible' });
  await page.selectOption('[data-ch-kind]', 'scatter');
  check.ok('Scatter plot renders SVG circles', (await page.locator('.charts-panel .ch-dot').count()) >= 1);
  await shot('v1.0 Interactive Charts Explorer');
  await page.keyboard.press('Escape');

  // 4. JSON Schema Validation modal (F7)
  await openTool(page, 'validate');
  await page.locator('.validate-panel').waitFor({ state: 'visible' });
  await page.fill('.val-input', JSON.stringify({ type: 'object', properties: { ms: { type: 'number', maximum: 150 } } }));
  await page.click('[data-val-run]');
  check.ok('Schema validation flags 1 invalid record', (await page.locator('.val-results').innerText()).includes('1 invalid'));
  await page.keyboard.press('Escape');

  // 5. Grid Computed Virtual Column (F4) + Multi-Column Sort (F2) + Pinned Summary Footer (O6)
  await tabBtn(page, 'grid').click();
  await report(page, (x) => x.view === 'grid');
  await page.click('.cols-btn');
  await page.fill('[data-ccomp-name]', 'double_ms');
  await page.fill('[data-ccomp-expr]', '.ms * 2');
  await page.click('[data-ccomp-btn]');
  await page.click('[data-cfooter]');
  r = await report(page, (x) => x.grid.columns.some((c) => c.includes('double_ms')));
  check.ok('Computed virtual column added to Grid', r.grid.columns.some((c) => c.includes('double_ms')));
  check.ok('Pinned summary footer is visible', await page.locator('.gfoot').isVisible());
  await page.keyboard.press('Escape');
  await page.click('.gh[data-col="service"]');
  await page.click('.gh[data-col="ms"]', { modifiers: ['Shift'] });
  check.ok('Multi-column sort shows priority badges', (await page.locator('.gh .sort-ord').count()) === 2);

  // 6. Extended Schema Generators (Go / Rust / DuckDB / Polars) (F9)
  await openTool(page, 'schema');
  await page.click('.schemapanel [data-stab="go"]');
  check.ok('Go struct generated', (await page.locator('.schemapanel .sp-code').innerText()).includes('type V10 struct'));
  await page.click('.schemapanel [data-stab="rust"]');
  check.ok('Rust serde generated', (await page.locator('.schemapanel .sp-code').innerText()).includes('pub struct V10'));
  await page.click('.schemapanel [data-stab="duckdb"]');
  check.ok('DuckDB snippet generated', (await page.locator('.schemapanel .sp-code').innerText()).includes('read_json_auto'));
  await page.keyboard.press('Escape');

  // 7. Command Palette (?) (O5) + Responsive Narrow Toolbar (O5)
  await page.click('.palette-btn');
  await page.locator('.palette-panel').waitFor({ state: 'visible' });
  check.ok('Command palette lists commands', (await page.locator('.pal-item').count()) >= 10);
  await page.keyboard.press('Escape');

  // 8. LLM Eval Side-by-Side in Dataset Diff (F8)
  const otherEval = JSON.stringify({ id: 1, service: 'auth', region: 'us', ms: 42, messages: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello Model B' }] });
  await send(page, { type: 'fileDiff', otherName: 'model-b.jsonl', otherText: otherEval });
  await page.locator('.filediffpanel').waitFor({ state: 'visible' });
  await page.selectOption('[data-fd-align]', 'k:id');
  await page.locator('[data-fd-eval]').first().click();
  check.ok('LLM Eval Side-by-Side renders Model A vs Model B', (await page.locator('.eval-sbs').innerText()).includes('Hello Model B'));
  await page.keyboard.press('Escape');
});

await scenario('W55', 'v1.3 Fields sidebar: profile, value and range filters, group by, add column; filter bar; random sample', [], async ({ page, check, shot }) => {
  const rows = Array.from({ length: 240 }, (_, i) => ({
    id: 1000 + i,
    level: i % 12 === 0 ? 'error' : i % 4 === 0 ? 'warn' : 'info',
    ms: i * 10,
    user: { name: ['Ada', 'Mo', 'Lin'][i % 3] },
    ...(i < 24 ? { note: 'first' } : {}),
  }));
  await open(page, 'fields.jsonl', { isJsonl: true, text: rows.map((x) => JSON.stringify(x)).join('\n') + '\n' });
  let r = await complete(page);
  const item = (f) => page.locator(`.flds-item[data-f="${f}"]`);
  const value = (f, v) => item(f).locator('.flds-val', { hasText: v });

  await page.click('.fields-btn');
  await item('level').waitFor({ state: 'visible' });
  check.eq('every field is listed in file order', await page.$$eval('.flds-item', (els) => els.map((e) => e.dataset.f)), ['id', 'level', 'ms', 'user', 'user.name', 'note']);
  check.eq('the fill rate shows for a field that is not in every line', await item('note').locator('.flds-fill').innerText(), '10%');
  check.eq('the search of the sidebar has the focus', await page.evaluate(() => !!document.activeElement?.closest('.flds-search')), true);

  await item('level').locator('.flds-row').click();
  check.eq('values with their share, most frequent first', await item('level').locator('.flds-vn').allInnerTexts(), ['75%', '17%', '8%']);
  await value('level', 'warn').click();
  r = await report(page, (x) => x.query === '.level == "warn"' && x.matches === 40);
  await value('level', 'error').click();
  r = await report(page, (x) => x.matches === 60);
  check.eq('two values of one field are alternatives', r.query, '(.level == "warn" or .level == "error")');
  await item('user.name').locator('.flds-row').click();
  await value('user.name', 'Ada').click();
  r = await report(page, (x) => x.query.includes('.user.name'));
  check.eq('fields combine with and', [r.query, r.matches], ['(.level == "warn" or .level == "error") and .user.name == "Ada"', rows.filter((x) => x.level !== 'info' && x.user.name === 'Ada').length]);
  await page.waitForFunction(() => !document.querySelector('.formatted .row.first[data-r="1"]'));
  check.ok('only matching lines are on screen', (await page.locator('.formatted .row.first[data-r="0"]').count()) === 1);
  await shot('Fields sidebar with value filters');

  // Typing another search takes the ticks away.
  await page.fill('.toolbar .search input', 'Lin');
  await report(page, (x) => x.query === 'Lin');
  await page.waitForFunction(() => document.querySelectorAll('.flds-val input:checked').length === 0);
  check.eq('no value stays ticked for a search typed by hand', await page.locator('.flds-picked').count(), 0);

  // A range from the histogram replaces that search, and Undo brings it back.
  await item('ms').locator('.flds-row').click();
  await item('ms').locator('[data-bin="15"]').click();
  r = await report(page, (x) => x.query.startsWith('(.ms >='));
  check.ok('the last bar filters the largest numbers', r.matches === 15, r.matches);
  await page.click('.bj-toast .btn');
  r = await report(page, (x) => x.query === 'Lin');
  check.eq('Undo restores the search', await page.inputValue('.toolbar .search input'), 'Lin');
  await page.fill('.toolbar .search input', '');
  await report(page, (x) => !x.query);

  // Group by opens Pivot on this field with a useful metric, not the id.
  await item('user.name').locator('[data-act="group"]').click();
  await page.locator('.pivotpanel').waitFor({ state: 'visible' });
  check.eq('Pivot starts with the field and a measure', [await page.inputValue('[data-piv-group]'), await page.inputValue('[data-piv-metric]')], ['user.name', 'ms']);
  await page.click('.pivotpanel [data-modal-x]');
  await report(page, (x) => x.machines?.modal === null);
  check.ok('the x in the header closes the panel', await page.locator('.pivotpanel').isHidden());
  await openTool(page, 'pivot');
  check.eq('Pivot from the menu groups by a category', await page.inputValue('[data-piv-group]'), 'level');
  await page.keyboard.press('Escape');

  // Random sample + bookmarks: one chip for each filter.
  await openTool(page, 'sample');
  await page.locator('.fb-chip').waitFor({ state: 'visible' });
  check.ok('the sample is a quarter of a small file', (await page.locator('.fb-chip').innerText()).includes('60 lines'), await page.locator('.fb-chip').innerText());
  await page.locator('.formatted .scroller').focus();
  await page.keyboard.press('b');
  await page.click('.bm-btn');
  await page.waitForFunction(() => document.querySelectorAll('.fb-chip').length === 2);
  await page.waitForFunction(() => document.querySelectorAll('.formatted .row.first').length === 1);
  await shot('Filter bar');
  await page.click('[data-fb="bookmarks"]');
  await page.waitForFunction(() => document.querySelectorAll('.fb-chip').length === 1);
  await page.click('[data-fb="subset"]');
  await page.waitForFunction(() => document.querySelector('.filterbar').hidden);
  check.ok('without filters all lines are back', (await page.locator('.formatted .row.first[data-r="1"]').count()) === 1);

  // A nested field becomes a Grid column.
  await item('user.name').locator('[data-act="column"]').click();
  r = await report(page, (x) => x.view === 'grid');
  check.ok('Add column shows the nested field in the Grid', r.grid.columns.some((c) => c.includes('name')), r.grid.columns);
  await page.click('.flds-close');
  check.eq('closing the sidebar gives the focus to its button', [await page.locator('.fields').isHidden(), await page.evaluate(() => document.activeElement?.classList.contains('fields-btn'))], [true, true]);
});

await scenario('W56', 'v1.3 toolbar in narrow views, empty states, infer schema, history and context menu values', [], async ({ page, check, shot }) => {
  const rows = Array.from({ length: 40 }, (_, i) => ({ id: i, level: i % 2 ? 'info' : 'warn', ms: i }));
  await open(page, 'narrow.jsonl', { isJsonl: true, text: rows.map((x) => JSON.stringify(x)).join('\n') + '\n' });
  let r = await complete(page);
  const toolbarRows = () => page.evaluate(() => new Set([...document.querySelectorAll('.toolbar > *')].filter((e) => e.offsetParent).map((e) => Math.round((e.getBoundingClientRect().top + e.getBoundingClientRect().height / 2) / 12))).size);
  const overflow = () => page.evaluate(() => [...document.querySelectorAll('.toolbar button, .toolbar input')].filter((e) => e.offsetParent && e.getBoundingClientRect().right > innerWidth + 1).length);
  for (const [w, want] of [[1280, 1], [1000, 2], [700, 2], [440, 2]]) {
    await page.setViewportSize({ width: w, height: 700 });
    await page.waitForTimeout(120);
    check.eq(`${w}px: toolbar rows, and nothing outside the view`, [await toolbarRows(), await overflow()], [want, 0]);
  }
  await page.click('.tools-btn');
  await page.click('.tools-menu [data-proxy="wrap"]');
  check.eq('a button that does not fit works from the menu', await page.getAttribute('.wrap-btn', 'aria-pressed'), 'true');
  await shot('Narrow view');
  await page.setViewportSize({ width: 1280, height: 800 });

  // Empty state with a way out.
  await page.fill('.toolbar .search input', 'level=nothing');
  await report(page, (x) => x.query === 'level=nothing' && x.matches === 0);
  await page.click('.filter-btn');
  await page.locator('.formatted .empty').waitFor({ state: 'visible' });
  await page.click('.formatted .empty [data-clear-all-filters]');
  r = await report(page, (x) => !x.query);
  check.ok('the empty state clears the filters', (await page.locator('.formatted .row.first').count()) > 5);

  // Slow typing leaves one history entry.
  for (const q of ['wa', 'war', 'warn']) {
    await page.fill('.toolbar .search input', q);
    await report(page, (x) => x.query === q);
  }
  await page.click('.hist-btn');
  check.eq('history has the final text, not each prefix', await page.$$eval('.hist-menu [data-hq]:not(.dim)', (els) => els.map((e) => e.dataset.hq).filter((q) => 'warn'.startsWith(q))), ['warn']);
  await page.keyboard.press('Escape');
  await page.fill('.toolbar .search input', '');
  await report(page, (x) => !x.query);

  // The context menu names the value it filters by.
  await page.locator('.formatted .row').nth(2).click({ button: 'right' });
  await page.locator('.ctx-menu').waitFor({ state: 'visible' });
  check.eq('filter entry shows path and value', await page.locator('[data-ctx="filter-eq"]').innerText(), 'Only .level = "warn"');
  await page.keyboard.press('Escape');

  // Validate starts from the schema of the data.
  await openTool(page, 'validate');
  await page.click('.val-results [data-val-infer]');
  await page.locator('.val-results .empty-title', { hasText: '40' }).waitFor({ state: 'visible' });
  check.ok('the inferred schema describes the fields', JSON.parse(await page.inputValue('.val-input')).properties?.ms !== undefined);
});

/** A file with `n` records made in the page (the same numbers in `expected`), sent like the host sends a large file. */
async function openLarge(page, n, opts = {}) {
  await page.goto(`${base}?theme=dark`);
  await page.waitForFunction(() => window.harness && window.__posted.some((m) => m.type === 'ready'));
  await page.evaluate(
    ([count, chunk]) => {
      const lines = [];
      for (let i = 0; i < count; i++) {
        lines.push(`{"ts":"${new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString()}","level":"${i % 7 === 0 ? 'error' : 'info'}","ms":${(i * 7919) % 5003},"msg":"request ${i} done"}`);
      }
      return window.harness.loadLarge('large.jsonl', new TextEncoder().encode(lines.join('\n') + '\n'), { chunk });
    },
    [n, opts.chunk ?? 1 << 20],
  );
  return report(page, (r) => r.stats.lines === n && r.stats.parsed >= n && !r.stats.loading, 20_000);
}

await scenario('W57', 'Large file: workers scan it; search, SQL, sort, time window and field counts cover every line; a search can be stopped', [], async ({ page, check, shot }) => {
  const N = 320_000;
  const ms = (i) => (i * 7919) % 5003;
  await page.addInitScript(() => {
    const Real = window.Worker;
    window.__workers = 0;
    window.Worker = class extends Real {
      constructor(...a) {
        super(...a);
        this.addEventListener('message', (e) => e.data !== 'ready' && window.__workers++);
      }
    };
  });
  await openLarge(page, N);
  check.ok('workers scanned the pieces after the first one', (await page.evaluate(() => window.__workers)) > 10, await page.evaluate(() => window.__workers));
  const errors = Math.ceil(N / 7);
  await page.fill('.toolbar .search input', 'level=error');
  await report(page, (x) => x.matches === errors);
  await page.fill('.toolbar .search input', 'request 31999');
  await report(page, (x) => x.matches === 11);

  // SQL over all records.
  await page.fill('.toolbar .search input', "SELECT level, COUNT(*) AS n FROM t GROUP BY level ORDER BY level");
  let r = await report(page, (x) => x.query.startsWith('SELECT level') && x.stats.lines === 2);
  await page.click('.toolbar [data-view="grid"]');
  const cells = await page.locator('.view.grid .grow .gc:not(.num)').allInnerTexts();
  check.eq('SQL counts every record', cells.map((x) => x.replace(/\D/g, '')).filter(Boolean), [String(errors), String(N - errors)]);
  await page.fill('.toolbar .search input', '');
  await report(page, (x) => !x.query && x.stats.lines === N);

  // Sort: the largest number of the whole file is first.
  await page.locator('.ghead [data-col="ms"] .gh-l').click();
  await page.locator('.ghead [data-col="ms"] .gh-l').click();
  await page.waitForFunction(() => document.querySelector('.view.grid .grow .gc[aria-colindex="4"]')?.textContent.trim() === '5002');
  const first = Number(await page.locator('.view.grid .grow').first().getAttribute('data-id'));
  check.eq('the first of the equal rows comes first', first, Array.from({ length: 5003 }, (_, i) => i).find((i) => ms(i) === 5002));
  await shot('Grid of 320,000 rows sorted by ms, descending');

  // The last hour is past the first 250,000 records.
  await page.click('.toolbar .timeline-btn');
  const track = await page.locator('.tl-track').boundingBox();
  await page.mouse.move(track.x + track.width - 8, track.y + 10);
  await page.mouse.down();
  await page.mouse.move(track.x + track.width * 0.95, track.y + 10, { steps: 4 });
  await page.waitForFunction((n) => Math.abs(Number(document.querySelector('.gscroll').getAttribute('aria-rowcount')) - n) < 5, (N / 48) * 3, { timeout: 5000 });
  // Three of the 48 bars, while the mouse is still down: the window is at the end of the file.
  await page.mouse.up();
  await page.click('.tl-clear');

  // Field counts of all lines.
  await page.click('.fields-btn');
  await page.locator('.flds-item[data-f="level"] .flds-row').click();
  await page.waitForFunction(() => document.querySelector('.flds-foot')?.hidden);
  await page.locator('.flds-item[data-f="ms"] .flds-row').click();
  const total = await page.$$eval('.flds-item[data-f="ms"] [data-bin]', (els) => els.reduce((a, e) => a + Number(e.title.split('·')[1].replace(/\D/g, '')), 0));
  check.eq('the histogram counts every line', total, N);
  const bins = page.locator('.flds-item[data-f="ms"] [data-bin]');
  const [a, b] = [await bins.nth(4).boundingBox(), await bins.nth(7).boundingBox()];
  await page.mouse.move(a.x + a.width / 2, a.y + 20);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2, b.y + 20, { steps: 5 });
  r = await report(page, (x) => /\.ms >= .*\.ms </.test(x.query) && x.matches > 0);
  await page.mouse.up();
  await page.waitForTimeout(80);
  check.eq('a drag over the histogram selects its bars', await page.$$eval('.flds-item[data-f="ms"] [data-bin][aria-pressed="true"]', (e) => e.map((x) => x.dataset.bin)), ['4', '5', '6', '7']);
  r = await report(page, (x) => x.matches > N / 5 && x.matches < N / 3);
  await shot('A range dragged over the histogram filters the file');

  // A query that needs every record can be stopped.
  await page.fill('.toolbar .search input', '.msg | ascii_upcase | ascii_downcase | test("9 d[o]ne$")');
  await page.locator('.search-stop').waitFor({ state: 'visible' });
  await page.locator('.search-stop').click();
  await page.locator('.search-stop').waitFor({ state: 'hidden' });
  await page.waitForTimeout(100);
  r = await page.evaluate(() => window.harness.lastReport());
  check.ok('a stopped search keeps what it found and says so', r.matches < N / 10 && /stopped at/.test(await page.locator('.status').innerText()), [r.matches, await page.locator('.status').innerText()]);
});

await scenario('W58', 'Large file without workers, and with a worker that fails', [], async ({ page, check }) => {
  await page.addInitScript(() => {
    window.Worker = class {
      constructor() {
        throw new Error('no workers here');
      }
    };
  });
  await openLarge(page, 20_000, { chunk: 100_000 });
  await page.fill('.toolbar .search input', 'level=error');
  const r = await report(page, (x) => x.matches === Math.ceil(20_000 / 7));
  check.eq('every line is there', r.stats.lines, 20_000);

  // A worker that dies with a piece of the file: the view asks for the file again and reads it by itself.
  await page.addInitScript(() => {
    window.Worker = class {
      constructor() {
        setTimeout(() => this.onmessage({ data: 'ready' }), 5);
      }
      postMessage() {
        setTimeout(() => this.onerror?.(new ErrorEvent('error', { cancelable: true })), 5);
      }
      addEventListener() {}
      terminate() {}
    };
  });
  await page.goto(`${base}?theme=dark`);
  await page.waitForFunction(() => window.harness && window.__posted.some((m) => m.type === 'ready'));
  const load = () =>
    page.evaluate(() => {
      const text = Array.from({ length: 20_000 }, (_, i) => `{"id":${i},"level":"${i % 7 ? 'info' : 'error'}"}\n`).join('');
      return window.harness.loadLarge('large.jsonl', new TextEncoder().encode(text), { chunk: 100_000 });
    });
  await load();
  await page.waitForFunction(() => window.harness.posted('reload').length > 0);
  await load();
  await report(page, (x) => x.stats.lines === 20_000 && x.stats.parsed >= 20_000);
  check.eq('it reads the file by itself', (await posted(page, 'reload')).length, 1);
});

await scenario('W59', 'Screen readers and keyboard: tree and grid roles, active row, time window by keys, targets of 24 px', [], async ({ page, check, shot }) => {
  const rows = Array.from({ length: 200 }, (_, i) => ({ id: i, ts: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(), level: i % 5 ? 'info' : 'error', user: { name: 'Ada', tags: ['a', 'b'] }, body: '{"k":1}' }));
  await open(page, 'a11y.jsonl', { isJsonl: true, text: rows.map((x) => JSON.stringify(x)).join('\n') + '\n' });
  await complete(page);
  const attrs = (sel, names) => page.$eval(sel, (e, n) => n.map((k) => e.getAttribute(k)), names);
  check.eq('records are tree items', await attrs('.formatted .row.first[data-r="0"]', ['role', 'aria-level', 'aria-expanded', 'aria-posinset', 'aria-setsize', 'aria-selected']), ['treeitem', '1', 'true', '1', '200', 'true']);
  check.eq('fields are one level deeper', await attrs('.formatted .row[data-r="0"][data-j="1"]', ['role', 'aria-level']), ['treeitem', '2']);
  await page.locator('.formatted .scroller').focus();
  await page.keyboard.press('ArrowDown');
  const active = await page.getAttribute('.formatted .scroller', 'aria-activedescendant');
  check.eq('the active line is announced', [active, await page.locator(`#${active}`).count()], ['fr-1-0', 1]);

  // The area around every control that gives it the click: 24 px wide, and as high as a row of text (19 px).
  const small = () =>
    page.evaluate(() => {
      const out = [];
      for (const b of document.querySelectorAll('button, [role="button"], input[type="checkbox"]')) {
        const r = b.getBoundingClientRect();
        if (!r.width || !r.height || b.disabled || getComputedStyle(b).visibility === 'hidden') continue;
        const [x, y] = [r.left + r.width / 2, r.top + r.height / 2];
        const at = (dx, dy) => document.elementFromPoint(x + dx, y + dy);
        const own = (e) => !!e && (b.contains(e) || !!e.closest('label')?.contains(b));
        if (!own(at(0, 0))) continue;
        let covered = false;
        const reach = (dx, dy) => {
          let k = 0;
          while (k < 30 && own(at(dx * (k + 1), dy * (k + 1)))) k++;
          const stop = at(dx * (k + 1), dy * (k + 1));
          // Under a header, or at the edge of the window: scrolling brings the rest.
          if (!stop || (dy && stop.closest('.ghead, .gfoot, .status, .timeline-bar'))) covered = true;
          return k;
        };
        const w = reach(-1, 0) + reach(1, 0) + 1;
        const h = reach(0, -1) + reach(0, 1) + 1;
        if (!covered && (w < 23 || h < 18)) out.push(`${b.className || b.tagName} ${w}x${h}`);
      }
      return [...new Set(out)];
    });
  check.eq('formatted view: no small targets', await small(), []);
  await page.click('.toolbar [data-view="grid"]');
  check.eq('the grid has its size', await attrs('.gscroll', ['role', 'aria-rowcount', 'aria-colcount']), ['grid', '201', '6']);
  check.eq('rows and cells have their place', [await attrs('.grow[data-id="3"]', ['role', 'aria-rowindex']), await attrs('.grow[data-id="3"] .gc:nth-child(2)', ['role', 'aria-colindex'])], [['row', '5'], ['gridcell', '2']]);
  await page.locator('.gscroll').focus();
  await page.keyboard.press('ArrowDown');
  check.eq('the active row is announced and selected', [await page.getAttribute('.gscroll', 'aria-activedescendant'), await page.getAttribute('#gr-2', 'aria-selected')], ['gr-2', 'true']);
  check.eq('grid: no small targets', await small(), []);

  // The time window by keyboard.
  await page.click('.toolbar .timeline-btn');
  await page.locator('.tl-track').focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('ArrowRight');
  check.eq('the arrow keys choose bars', await page.$$eval('.tl-slot.in', (e) => e.map((x) => x.dataset.b)), ['1', '2']);
  check.eq('the bar track keeps the focus', await page.evaluate(() => document.activeElement?.className), 'tl-track');
  await shot('Time window chosen with the arrow keys');
  await page.keyboard.press('Escape');
  check.eq('Escape clears it', await page.locator('.tl-clear').isDisabled(), true);
  await page.click('.fields-btn');
  await page.locator('.flds-item[data-f="level"] .flds-row').click();
  check.eq('fields sidebar: no small targets', await small(), []);

  // A side view of 262 px still shows every button of the search box.
  await page.click('.fields-btn');
  await page.setViewportSize({ width: 262, height: 600 });
  await page.fill('.toolbar .search input', 'level=error');
  await page.waitForFunction(() => document.querySelector('#app').dataset.width === 'tiny');
  check.eq(
    'narrow: no search button outside the box',
    await page.evaluate(() => {
      const box = document.querySelector('.search').getBoundingClientRect();
      return [...document.querySelectorAll('.search button')].filter((b) => b.offsetWidth && b.getBoundingClientRect().right > box.right).map((b) => b.className);
    }),
    [],
  );
  await shot('A side view of 262 px');
});

const heatmapUrl = base.replace('harness.html', 'heatmap.html');
/** Commits as the host reads them, newest first: `n` of them, one every `hours`. */
const history = (n, hours, end = Date.now()) =>
  Array.from({ length: n }, (_, i) => ({
    hash: (0xabc0000 + i).toString(16).padEnd(40, '0'),
    day: new Date(end - i * hours * 3_600_000).toISOString().slice(0, 10),
    author: ['Ada', 'Grace <script>', 'Linus'][i % 3],
    subject: `change ${i} <img src=x onerror=alert(1)>`,
    dirs: [['src/app', 10 + (i % 90), i % 30], ['src/lib', i % 40, i % 3], ...(i % 4 ? [] : [['docs', 5, 1]])],
    ...(i % 40 === 20 ? { tags: [`v1.${Math.floor(n / 40) - Math.floor(i / 40)}.0`] } : {}),
  }));
async function openHeatmap(page, commits, init = {}, theme = 'dark') {
  await page.goto(`${heatmapUrl}?theme=${theme}`);
  await page.waitForFunction(() => window.__posted.some((m) => m.type === 'ready'));
  await sendHistory(page, commits, init, theme);
}
const sendHistory = (page, commits, init, theme) =>
  page.evaluate(
    ([commits, init, theme]) => {
      postMessage({ type: 'init', repo: 'shop', branch: 'main', lang: 'en', theme, several: false, ...init }, '*');
      for (let i = 0; i < commits.length; i += 5000) postMessage({ type: 'commits', commits: commits.slice(i, i + 5000), progress: (i + 5000) / commits.length }, '*');
      postMessage({ type: 'done', capped: false }, '*');
      return new Promise((r) => setTimeout(r));
    },
    [commits, init, theme],
  );

await scenario('W60', 'Commit heatmap: calendar, modules, author, commit list, keyboard and actions', [], async ({ page, check, shot }) => {
  const commits = history(300, 20);
  await openHeatmap(page, commits, { several: true });
  const count = (sel) => page.locator(sel).count();
  check.eq('the numbers of the whole history', (await page.locator('.hm-facts span b').allInnerTexts()), ['300', String(new Set(commits.map((c) => c.day)).size), '3']);
  check.eq('one square per active day', await count('.hm-day:not([data-l="0"])'), new Set(commits.map((c) => c.day)).size);
  check.eq('releases are the first choice of columns', await page.locator('.hm-col[role="columnheader"]').last().innerText(), 'Unreleased');
  const shares = await page.$$eval('.hm-table .hm-row:not(.dim)', (rows) => rows.slice(1).map((r) => parseInt(r.lastElementChild.textContent, 10)));
  check.ok('the shares of a column add up to 100%', Math.abs(shares.reduce((a, b) => a + b, 0) - 100) <= 2, shares);

  // A day: its commits, as text and not as HTML.
  const day = commits[30].day;
  await page.locator(`[id="d:${day}"]`).click();
  check.eq('a click on a day lists its commits', await count('.hm-list li'), commits.filter((c) => c.day === day).length);
  check.eq('subjects and names are text', [await count('.hm-list img'), await count('.hm-list script')], [0, 0]);
  await page.locator('.hm-hash').first().click();
  check.eq('the hash is copied', (await page.evaluate(() => window.__posted.at(-1))).type, 'copy');
  await shot('Commit heatmap with the commits of one day');
  await page.locator(`[id="d:${day}"]`).click();
  check.eq('a second click closes the list', await count('.hm-list li'), 0);

  // A module in a release.
  await page.click('[data-set="month"]');
  check.ok('months are the columns now', /^\d{4}-\d\d$/.test(await page.locator('.hm-col[role="columnheader"]').last().innerText()));
  await page.click('[data-set="size"]');
  const docs = page.locator('.hm-row', { has: page.locator('.hm-name', { hasText: 'docs' }) }).locator('.hm-cell').last();
  const month = commits[0].day.slice(0, 7);
  const inMonth = commits.filter((c) => c.day.startsWith(month) && c.dirs.length === 3);
  check.eq('changed lines of a folder in a month', await docs.innerText(), String(inMonth.length * 6));
  await docs.click();
  check.eq('its commits are listed', await count('.hm-list li'), inMonth.length);
  await page.keyboard.press('Escape');

  await page.selectOption('[data-set="author"]', 'Grace <script>');
  check.eq('one author', await page.locator('.hm-facts b').first().innerText(), '100');
  await page.selectOption('[data-set="author"]', '');

  await page.locator('.hm-days').focus();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  const active = await page.getAttribute('.hm-days', 'aria-activedescendant');
  await page.keyboard.press('Enter');
  check.eq('the keyboard reaches a day and opens it', [active.startsWith('d:'), await page.getAttribute(`[id="${active}"]`, 'aria-selected')], [true, 'true']);
  check.ok('its numbers are shown', (await page.locator('.hm-cal .hm-info').innerText()).startsWith(active.slice(2)));

  for (const what of ['pick', 'refresh', 'jsonl']) await page.click(`[data-do="${what}"]`);
  check.eq('the buttons ask the host', await page.evaluate(() => window.__posted.slice(-3).map((m) => m.type)), ['pickRepository', 'refresh', 'openAsJsonl']);
});

await scenario('W61', 'Commit heatmap: large, old and empty histories, errors, Chinese, light, narrow', [], async ({ page, check, shot }) => {
  // 100,000 commits, the most the host sends.
  const big = history(100_000, 0.5);
  await openHeatmap(page, big.slice(0, 1), {});
  const ms = await page.evaluate(async (n) => {
    const base = Array.from({ length: n }, (_, i) => ({ hash: String(i), day: new Date(Date.now() - i * 1_800_000).toISOString().slice(0, 10), author: `a${i % 500}`, subject: 's', dirs: [[`m${i % 60}/x`, 3, 1], ['src', 9, 2]] }));
    postMessage({ type: 'init', repo: 'big', branch: 'main', lang: 'en', theme: 'dark', several: false }, '*');
    postMessage({ type: 'commits', commits: base, progress: 1 }, '*');
    await new Promise((r) => setTimeout(r));
    const t0 = performance.now();
    postMessage({ type: 'done', capped: true }, '*');
    await new Promise((r) => setTimeout(r));
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r)));
    return performance.now() - t0;
  }, big.length);
  check.ok('100,000 commits are counted and painted in less than a second', ms < 1000, ms);
  check.ok('left-out commits are mentioned', (await page.locator('.hm-note').innerText()).includes('Only the latest 100,000 commits'));

  await sendHistory(page, history(50, 30, Date.UTC(2019, 5, 30)), { repo: 'old', lang: 'zh-cn' }, 'light');
  check.eq('an old project starts with its last year', await page.locator('.hm-cal [data-set="year"]').inputValue(), '2019');
  check.eq('Chinese texts', await page.locator('.hm-cal h2').innerText(), '每天的提交');
  await page.setViewportSize({ width: 420, height: 800 });
  check.eq('narrow: only the charts scroll sideways', await page.evaluate(() => document.querySelector('.hm-main').scrollWidth <= document.querySelector('.hm-main').clientWidth), true);
  await shot('Commit heatmap, light, Chinese, in a narrow side view');

  await sendHistory(page, [], { repo: 'empty' }, 'dark');
  check.eq('no commits yet', await page.locator('.empty-title').innerText(), 'No commits yet');
  await page.evaluate(() => (postMessage({ type: 'failed', message: 'fatal: bad object <b>HEAD</b>' }, '*'), new Promise((r) => setTimeout(r))));
  check.eq('an error is shown as text', await page.locator('.empty-text').innerText(), 'fatal: bad object <b>HEAD</b>');
});

await scenario('W62', 'Text boxes: the shortcuts of VS Code get through, typing and text editing stay in the box', [], async ({ page, check }) => {
  await open(page, 'events.jsonl', { config: { defaultView: 'grid' } });
  await complete(page);
  // VS Code listens like this on the window of every webview.
  await page.evaluate(() => {
    window.__keys = [];
    window.addEventListener('keydown', (e) => !['Control', 'Meta', 'Shift', 'Alt'].includes(e.key) && window.__keys.push(e.code));
  });
  const esc = () => page.keyboard.press('Escape');
  const boxes = [
    ['search', '.toolbar .search input', async () => {}, async () => {}],
    ['line number', '.line-input', () => page.click('[data-view="graph"]'), () => page.click('[data-view="grid"]')],
    ['go to line', '.goto-in', () => page.click('[data-goto-open]'), esc],
    ['column filter', '.gf-search input', () => page.locator('.gh .gh-f').first().click(), esc],
    ['columns', '[data-csearch]', () => page.click('.cols-btn'), esc],
    ['cell', '.gedit', () => page.locator('.grow[data-id="0"] .gc').filter({ hasText: 'login ok' }).dblclick(), esc],
    ['rewrite', '.batchpanel .batch-expr', () => openTool(page, 'wand'), esc],
    ['record', '.editpanel textarea', async () => {
      await page.click('[data-view="formatted"]');
      await rowLocator(page, 2).click({ position: { x: 300, y: 5 } });
      await page.keyboard.press('Enter');
    }, esc],
  ];
  for (const [name, sel, openBox, closeBox] of boxes) {
    await openBox();
    const box = page.locator(sel);
    await box.waitFor();
    await box.fill('');
    await box.focus();
    await page.evaluate(() => (window.__keys = []));
    for (const k of ['b', '?', ']', 'ArrowLeft', 'End', 'ControlOrMeta+a', 'ControlOrMeta+z', 'ControlOrMeta+Shift+z']) await page.keyboard.press(k);
    check.eq(`${name}: typing and editing stay in the box`, await page.evaluate(() => window.__keys), []);
    for (const k of ['F1', 'Shift+F12', 'ControlOrMeta+Shift+P', 'ControlOrMeta+s', 'ControlOrMeta+Shift+F']) await page.keyboard.press(k);
    check.eq(`${name}: shortcuts reach VS Code`, await page.evaluate(() => window.__keys), ['F1', 'F12', 'KeyP', 'KeyS', 'KeyF']);
    check.eq(`${name}: they do nothing in the view`, [await page.locator('.palette-panel:visible').count(), await box.evaluate((e) => e === document.activeElement)], [0, true]);
    // What was typed must not filter the rows of the next box.
    await box.fill('');
    await closeBox();
  }
});

await browser.close();
server.close();

// ---------- report ----------

const passed = results.filter((r) => r.pass).length;
if (shards > 1 || process.env.ONLY) {
  console.log(`\n${passed}/${results.length} webview scenarios passed (part of the suite).`);
  process.exit(passed === results.length ? 0 : 1);
}
const summary = { suite: 'webview-e2e', when: new Date().toISOString(), chrome: CHROME, passed, failed: results.length - passed, results };
await writeFile(`${root}test-results/web-e2e.json`, JSON.stringify(summary, null, 2));

let host;
try {
  host = JSON.parse(await readFile(`${root}test-results/host-e2e.json`, 'utf8'));
} catch {
  host = undefined;
}
let ui;
try {
  ui = JSON.parse(await readFile(`${root}test-results/ui-e2e.json`, 'utf8'));
} catch {
  ui = undefined;
}
await writeFile(`${root}test-results/report.html`, renderReport(summary, host, ui));
console.log(`\n${passed}/${results.length} webview scenarios passed. Report: test-results/report.html`);
process.exit(passed === results.length ? 0 : 1);

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
}

function renderReport(web, host, ui) {
  const hostRows = host
    ? host.tests
        .map((t) => `<tr class="${t.state}"><td>${t.state === 'passed' ? '✓' : '✗'}</td><td>${esc(t.title)}</td><td>${esc(t.modes ?? '')}</td><td>${t.duration ?? ''} ms</td><td>${esc(t.error ?? '')}</td></tr>`)
        .join('')
    : '<tr><td colspan="5">Host E2E results not found (run npm run test:e2e:host).</td></tr>';
  const webRows = web.results
    .map(
      (r) => `<section class="sc ${r.pass ? 'passed' : 'failed'}">
      <h3>${r.pass ? '✓' : '✗'} ${esc(r.id)} · ${esc(r.name)} <small>${esc(r.modes.join(' '))} · ${r.ms} ms</small></h3>
      ${r.crash ? `<pre class="crash">${esc(r.crash)}</pre>` : ''}
      <ul>${r.checks.map((c) => `<li class="${c.ok ? 'ok' : 'bad'}">${c.ok ? '✓' : '✗'} ${esc(c.label)}${c.ok ? '' : ` — got <code>${esc(JSON.stringify(c.actual)?.slice(0, 300))}</code>${'expected' in c ? ` want <code>${esc(JSON.stringify(c.expected))}</code>` : ''}`}</li>`).join('')}</ul>
      <div class="shots">${r.shots.map((s) => `<figure><a href="web/${s.file}"><img src="web/${s.file}" alt="${esc(s.label)}" loading="lazy"></a><figcaption>${esc(s.label)}</figcaption></figure>`).join('')}</div>
    </section>`,
    )
    .join('');
  const hostPassed = host ? `${host.passed}/${host.passed + host.failed}` : 'n/a';
  const uiPassed = ui ? `${ui.passed}/${ui.passed + ui.failed}` : 'n/a';
  const uiSection = ui
    ? `<section class="sc ${ui.failed ? 'failed' : 'passed'}"><h3>${ui.failed ? '✗' : '✓'} Packaged ${esc(ui.vsix)} in a real VS Code window, with 12 other title-bar buttons</h3>
      <ul>${ui.results.map((c) => `<li class="${c.ok ? 'ok' : 'bad'}">${c.ok ? '✓' : '✗'} ${esc(c.label)}${c.ok ? '' : ` — got <code>${esc(JSON.stringify(c.actual)?.slice(0, 300))}</code>`}</li>`).join('')}</ul>
      <div class="shots">${(ui.shots ?? []).map((s) => `<figure><a href="${s.file}"><img src="${s.file}" alt="${esc(s.label)}" loading="lazy"></a><figcaption>${esc(s.label)}</figcaption></figure>`).join('')}</div></section>`
    : '<p>UI results not found (run npm run test:e2e:ui).</p>';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>JSONL Next E2E report</title>
<style>
:root{color-scheme:light dark;--bg:#fafafa;--fg:#1d1d1f;--dim:#5f6368;--card:#fff;--line:#e2e2e2;--ok:#0a7d3e;--bad:#c62828}
@media (prefers-color-scheme:dark){:root{--bg:#141416;--fg:#e8e8ea;--dim:#a0a4ad;--card:#1d1e22;--line:#2e3036;--ok:#4cc38a;--bad:#ff6b6b}}
body{margin:0;padding:24px 16px;background:var(--bg);color:var(--fg);font:14px/1.5 -apple-system,system-ui,sans-serif}
main{max-width:1180px;margin:0 auto}h1{margin:0 0 4px}p.meta{color:var(--dim);margin:0 0 20px}
.kpis{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:24px}.kpi{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px 16px;min-width:160px}
.kpi b{display:block;font-size:24px}table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:8px;overflow:hidden;margin-bottom:28px}
td,th{padding:6px 10px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}tr.failed td{color:var(--bad)}
.sc{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px 16px;margin-bottom:16px}.sc.failed{border-color:var(--bad)}
.sc h3{margin:0 0 6px;font-size:15px}.sc small{color:var(--dim);font-weight:400}.sc ul{margin:0 0 8px;padding-left:18px;columns:2;column-gap:28px}
li.ok{color:var(--fg)}li.bad{color:var(--bad)}code{font-size:12px}.shots{display:flex;flex-wrap:wrap;gap:12px}
figure{margin:0;width:min(100%,540px)}figure img{width:100%;border:1px solid var(--line);border-radius:6px}figcaption{color:var(--dim);font-size:12px}
pre.crash{color:var(--bad);white-space:pre-wrap;font-size:12px}@media (max-width:700px){.sc ul{columns:1}}
</style></head><body><main>
<h1>JSONL Next · E2E report</h1>
<p class="meta">Generated ${esc(web.when)} · rerun with <code>npm run test:e2e</code></p>
<div class="kpis"><div class="kpi">Webview scenarios<b>${web.passed}/${web.passed + web.failed}</b></div><div class="kpi">Extension host tests<b>${hostPassed}</b></div><div class="kpi">VS Code UI checks<b>${uiPassed}</b></div></div>
<h2>Extension host (VS Code)</h2>
<table><tr><th></th><th>Test</th><th>Failure modes</th><th>Time</th><th>Error</th></tr>${hostRows}</table>
<h2>VS Code UI (installed VSIX)</h2>${uiSection}
<h2>Webview (Chrome)</h2>${webRows}
</main></body></html>`;
}

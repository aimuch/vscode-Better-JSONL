// UI E2E: installs the packaged VSIX into an isolated VS Code, together with a "crowd"
// extension that adds 12 always-visible title-bar buttons (VS Code shows at most 9 editor
// title buttons and moves the rest to "More Actions"). It reads the real workbench DOM over
// the Chrome DevTools Protocol.
// Output: test-results/ui/*.png and test-results/ui-e2e.json
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = fileURLToPath(new URL('../../', import.meta.url));
const app = process.env.VSCODE_APP ?? '/Applications/Visual Studio Code.app';
const electron = join(app, 'Contents/MacOS/Code');
const cli = join(app, 'Contents/Resources/app/bin/code');
const outDir = join(root, 'test-results/ui');
const vsix = readdirSync(join(root, 'dist-vsix')).filter((f) => f.endsWith('.vsix')).sort().pop();
if (!existsSync(electron) || !vsix) {
  console.error(`Need ${electron} and a VSIX in dist-vsix/ (run npm run package).`);
  process.exit(2);
}

const results = [];
const shots = [];
const check = (label, ok, actual) => {
  results.push({ label, ok: !!ok, actual });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` — got ${JSON.stringify(actual)}`}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await mkdir(outDir, { recursive: true });
const work = await mkdtemp(join(tmpdir(), 'jsonl-next-ui-'));
let proc;
let browser;
try {
  const fixtures = join(work, 'fixtures');
  await cp(join(root, 'test/fixtures'), fixtures, { recursive: true });
  const userData = join(work, 'user-data');
  const extDir = join(work, 'extensions');
  await mkdir(join(userData, 'User'), { recursive: true });
  // In-window menus (not native macOS menus), so the "More Actions" menu is in the DOM.
  await writeFile(
    join(userData, 'User/settings.json'),
    JSON.stringify({ 'window.restoreWindows': 'none', 'workbench.startupEditor': 'none', 'security.workspace.trust.enabled': false, 'window.menuStyle': 'custom' }),
  );

  // The opened folder is a Git repository, for the commit heatmap.
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: fixtures, stdio: 'pipe' });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'Add the fixtures');

  // Above 50 MB: the preview scans it in workers.
  const bigLines = 400_000;
  await writeFile(
    join(fixtures, 'log.big.jsonl'),
    Array.from({ length: bigLines }, (_, i) => `{"id":${i},"level":"${i % 7 ? 'info' : 'error'}","ms":${(i * 7919) % 5003},"msg":"request ${i} of the large file is done","text":"${'x'.repeat(60)}"}\n`).join(''),
  );

  const crowd = join(work, 'crowd');
  await mkdir(crowd, { recursive: true });
  const crowdCommands = Array.from({ length: 12 }, (_, i) => ({ command: `crowd.c${i}`, title: `Aaa crowd ${i}`, icon: '$(circle-filled)' }));
  await writeFile(
    join(crowd, 'package.json'),
    JSON.stringify({
      name: 'crowd',
      publisher: 'test',
      version: '0.0.1',
      engines: { vscode: '^1.80.0' },
      main: './extension.js',
      contributes: { commands: crowdCommands, menus: { 'editor/title': crowdCommands.map((c) => ({ command: c.command, group: 'navigation' })) } },
    }),
  );
  await writeFile(join(crowd, 'extension.js'), 'exports.activate = () => {};');
  await writeFile(join(crowd, 'README.md'), 'Test extension with many title-bar buttons.');
  await writeFile(join(crowd, 'LICENSE'), 'MIT');
  const crowdVsix = join(work, 'crowd.vsix');
  execFileSync(join(root, 'node_modules/.bin/vsce'), ['package', '-o', crowdVsix, '--allow-missing-repository', '--skip-license'], { cwd: crowd, stdio: 'pipe' });
  for (const pkg of [join(root, 'dist-vsix', vsix), crowdVsix]) {
    execFileSync(cli, ['--user-data-dir', userData, '--extensions-dir', extDir, '--install-extension', pkg], { stdio: 'ignore' });
  }

  const port = 9300 + Math.floor(Math.random() * 500);
  proc = spawn(
    electron,
    [`--user-data-dir=${userData}`, `--extensions-dir=${extDir}`, `--remote-debugging-port=${port}`, '--skip-welcome', '--skip-release-notes', '--new-window', fixtures, join(fixtures, 'events.jsonl')],
    { stdio: 'ignore' },
  );

  const end = Date.now() + 30000;
  while (!browser && Date.now() < end) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    } catch {
      await sleep(300);
    }
  }
  if (!browser) throw new Error('Could not connect to VS Code over CDP.');
  let page;
  while (!page && Date.now() < end) {
    page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().includes('workbench'));
    if (!page) await sleep(300);
  }
  if (!page) throw new Error('No workbench window.');
  await page.waitForSelector('.monaco-workbench .editor-group-container.active .monaco-editor', { timeout: 30000 });
  await sleep(4000);

  const titleButtons = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('.editor-group-container.active .editor-actions .action-item .action-label')].map(
        (a) => a.getAttribute('aria-label') ?? a.textContent ?? '',
      ),
    );
  const moreActions = async () => {
    await page.click('.editor-group-container.active .editor-actions .codicon-toolbar-more');
    await page.waitForSelector('.monaco-menu .action-label', { timeout: 5000 }).catch(() => {});
    const items = await page.evaluate(() => [...document.querySelectorAll('.monaco-menu .action-label')].map((a) => a.getAttribute('aria-label') || a.textContent || ''));
    await page.keyboard.press('Escape');
    return items.filter((x) => x.trim());
  };
  const shoot = async (file, label) => {
    const header = await page.$('.editor-group-container.active .title');
    await (header ?? page).screenshot({ path: join(outDir, file) });
    shots.push({ file: `ui/${file}`, label });
  };

  const crowded = await titleButtons();
  check('the crowd extension fills the title bar (some of its buttons overflow)', crowded.filter((x) => x.startsWith('Aaa crowd')).length < 12, crowded);
  check('prism button is the first title-bar button (editor focused)', crowded[0]?.startsWith('JSONL Next: Open Preview to the Side'), crowded);
  const icon = await page.evaluate(async () => {
    const a = document.querySelector('.editor-group-container.active .editor-actions [aria-label^="JSONL Next: Open Preview to the Side"]');
    if (!a) return { found: false };
    const css = getComputedStyle(a);
    const url = (css.backgroundImage.match(/url\("?(.*?)"?\)/) || [])[1];
    const size = await new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
      img.onerror = () => resolve({ w: 0, h: 0, error: true });
      img.src = url ?? '';
    });
    return { found: true, box: { w: a.offsetWidth, h: a.offsetHeight }, url, size };
  });
  check('prism icon image loads and has a size (it is visible)', icon.found && icon.size?.w > 0 && icon.size?.h > 0 && icon.box.w > 0, icon);
  await shoot('title-crowded.png', 'Editor title bar with 12 other buttons: the prism button stays first');
  const more = await moreActions();
  check('prism button is not in the More Actions menu', !more.some((x) => x.includes('JSONL Next')), more);

  await page.click('.part.sidebar, .activitybar').catch(() => {});
  await sleep(800);
  const unfocused = await titleButtons();
  check('prism button stays when the editor loses focus', unfocused.some((x) => x.startsWith('JSONL Next: Open Preview to the Side')), unfocused);

  await page.click('.editor-group-container.active .editor-actions [aria-label^="JSONL Next: Open Preview to the Side"]');
  const opened = await page
    .waitForFunction(() => [...document.querySelectorAll('.tab .label-name')].some((t) => t.textContent?.startsWith('JSONL Next · events.jsonl')), null, { timeout: 15000 })
    .then(() => true)
    .catch(() => false);
  check('clicking the prism button opens the preview beside the editor', opened);
  await sleep(1500);
  await page.screenshot({ path: join(outDir, 'preview-opened.png') });
  shots.push({ file: 'ui/preview-opened.png', label: 'After a click on the prism button: the preview opens to the side' });

  // The webview content lives in a nested iframe.
  let frame;
  for (let t = 0; t < 40 && !frame; t++) {
    for (const f of page.frames()) {
      if (await f.$('.toolbar .gear-btn').catch(() => null)) frame = f;
    }
    if (!frame) await sleep(250);
  }
  check('the JSONL Next webview is reachable', !!frame);
  if (frame) {
    const wrapped = () => frame.evaluate(() => document.body.classList.contains('wrap'));
    const before = await wrapped();
    await frame.click('.formatted .row.first[data-r="2"] .code-text', { position: { x: 30, y: 5 } });
    await page.keyboard.press('Alt+KeyZ');
    await sleep(600);
    const after = await wrapped();
    check('Alt+Z (Option+Z) toggles word wrap in the preview', after === !before, { before, after });
    await page.keyboard.press('Alt+KeyZ');
    await sleep(600);
    check('Alt+Z again turns it back', (await wrapped()) === before);

    await frame.click('.toolbar .gear-btn');
    await frame.waitForSelector('.settings.active', { timeout: 5000 });
    await frame.click('.settings-seg[data-key="theme"] .seg-btn[data-value="light"]');
    let saved = '';
    for (let t = 0; t < 20 && !saved.includes('"jsonlNext.theme": "light"'); t++) {
      await sleep(250);
      saved = await readFile(join(userData, 'User/settings.json'), 'utf8').catch(() => '');
    }
    check('the settings panel writes VS Code settings.json', saved.includes('"jsonlNext.theme": "light"'), saved);
    const bodyBg = await frame.evaluate(() => getComputedStyle(document.body).backgroundColor);
    check('the light theme is applied', bodyBg === 'rgb(255, 255, 255)', bodyBg);
    await sleep(400);
    await page.screenshot({ path: join(outDir, 'settings-light.png') });
    shots.push({ file: 'ui/settings-light.png', label: 'Settings panel in VS Code: theme set to Light (VS Code itself stays dark)' });
  }

  // The real window has the content security policy and the message channel that the harness does not have.
  execFileSync(cli, ['--user-data-dir', userData, '--extensions-dir', extDir, '--reuse-window', join(fixtures, 'log.big.jsonl')], { stdio: 'ignore' });
  await page.waitForFunction(() => [...document.querySelectorAll('.tab.active .label-name')].some((x) => x.textContent === 'log.big.jsonl'), null, { timeout: 15000 });
  await page.click('.editor-group-container.active .editor-actions [aria-label^="JSONL Next: Open Preview to the Side"]');
  let large;
  let status = '';
  for (let t = 0; t < 120 && !status.includes(`${bigLines.toLocaleString('en')} lines`); t++) {
    await sleep(250);
    for (const f of page.frames()) {
      const text = await f.$eval('.status', (e) => e.textContent ?? '').catch(() => '');
      if (text.includes(bigLines.toLocaleString('en'))) [large, status] = [f, text];
    }
  }
  check('a file above 50 MB opens in the preview with all its lines', status.includes(`${bigLines.toLocaleString('en')} lines`), status);
  if (!large) await page.screenshot({ path: join(outDir, 'large-file.png') });
  if (large) {
    const worker = await large.evaluate(
      () =>
        new Promise((done) => {
          const w = new Worker(URL.createObjectURL(new Blob(['postMessage(1)'], { type: 'text/javascript' })));
          w.onmessage = () => done('runs');
          w.onerror = () => done('refused');
          setTimeout(() => done('no answer'), 5000);
        }),
    );
    check('the webview may start its scan workers', worker === 'runs', worker);
    await large.fill('.toolbar .search input', 'level=error');
    const want = Math.ceil(bigLines / 7).toLocaleString('en');
    const count = await large
      .waitForFunction((n) => document.querySelector('.toolbar .search')?.textContent?.includes(n), want, { timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    check('a search over the large file finds every record', count, await large.$eval('.toolbar .search', (e) => e.textContent));
    await page.screenshot({ path: join(outDir, 'large-file.png') });
    shots.push({ file: 'ui/large-file.png', label: 'A file of 400,000 lines in VS Code, searched' });
  }

  // F1 comes from the search box of the preview, which has the focus: VS Code must get it.
  await large?.focus('.toolbar .search input');
  await page.keyboard.press('F1');
  const palette = await page.waitForSelector('.quick-input-widget input', { timeout: 5000 }).then(() => true, () => false);
  check('F1 in the search box of the preview opens the command palette', palette);
  // Without any argument the heatmap finds the repository that is open.
  await page.keyboard.type('Show Commit Heatmap');
  await page.waitForFunction(() => [...document.querySelectorAll('.quick-input-list .monaco-list-row')].some((r) => r.textContent?.includes('Commit Heatmap')), null, { timeout: 5000 });
  await page.keyboard.press('Enter');
  let facts = '';
  for (let t = 0; t < 60 && !facts; t++) {
    await sleep(250);
    for (const f of page.frames()) facts ||= await f.$eval('.hm-facts', (e) => e.innerText.replace(/\s+/g, ' ')).catch(() => '');
  }
  check('the commit heatmap shows the open repository', facts.startsWith('1 commit 1 active day 1 author'), facts);
  await page.screenshot({ path: join(outDir, 'commit-heatmap.png') });
  shots.push({ file: 'ui/commit-heatmap.png', label: 'Commit heatmap of the open folder in VS Code' });
} catch (e) {
  check('run', false, String(e));
} finally {
  await browser?.close().catch(() => {});
  proc?.kill();
  await sleep(1000);
  await rm(work, { recursive: true, force: true }).catch(() => {});
}

const passed = results.filter((r) => r.ok).length;
await writeFile(
  join(root, 'test-results/ui-e2e.json'),
  JSON.stringify({ suite: 'ui-e2e', when: new Date().toISOString(), vsix, passed, failed: results.length - passed, results, shots }, null, 2),
);
console.log(`${passed}/${results.length} UI checks passed.`);
process.exit(passed === results.length ? 0 : 1);

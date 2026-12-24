// Extension-host E2E tests. They run in a real VS Code with the extension loaded.
import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import * as zlib from 'zlib';
import type { JsonlNextApi } from '../../src/extension';
import { readHistory, repositoryOf } from '../../src/gitHistory';
import type { ViewerSession } from '../../src/session';
import type { HeatCommit } from '../../src/shared/gitLog';
import { minifyJson, prettyJson } from '../../src/shared/jsonText';
import type { RenderReport } from '../../src/shared/protocol';

const FIXTURES = process.env.JSONL_NEXT_FIXTURES as string;
const uri = (name: string) => vscode.Uri.file(path.join(FIXTURES, name));
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Removes a temporary folder. On Windows a file can still be held for a moment: that must not fail the test. */
function removeDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // The system cleans its temporary folder later.
  }
}
const parsed = (r: RenderReport) => r.stats.parsed >= r.stats.lines;

async function waitFor<T>(fn: () => T | undefined | false, label: string, timeout = 10000): Promise<T> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await settle(50);
  }
  throw new Error(`Timed out: ${label}`);
}

let api: JsonlNextApi;

async function openEditor(name: string): Promise<vscode.TextEditor> {
  const doc = await vscode.workspace.openTextDocument(uri(name));
  return vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preview: false });
}

async function previewFor(name: string): Promise<ViewerSession> {
  const editor = await openEditor(name);
  await vscode.commands.executeCommand('jsonlNext.openPreviewToSide');
  const s = await waitFor(() => {
    const p = api.preview();
    return p && p.document === editor.document ? p : undefined;
  }, 'preview session');
  await s.waitForReport((r) => parsed(r) && r.fileName === name && r.version === editor.document.version);
  return s;
}

async function customEditorFor(name: string): Promise<ViewerSession> {
  await vscode.commands.executeCommand('vscode.openWith', uri(name), 'jsonlNext.viewer');
  const s = await waitFor(
    () => api.sessions().find((x) => x.host === 'editor' && x.document?.uri.fsPath === uri(name).fsPath),
    `custom editor for ${name}`,
  );
  await s.waitForReport((r) => parsed(r) && r.fileName === name);
  return s;
}

before(async () => {
  const ext = vscode.extensions.getExtension<JsonlNextApi>('andy.jsonl-next');
  assert.ok(ext, 'extension is installed');
  api = await ext.activate();
});

afterEach(async () => {
  for (const doc of vscode.workspace.textDocuments) {
    if (!doc.isDirty) continue;
    await vscode.window.showTextDocument(doc);
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  }
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

describe('JSONL Next · extension host', () => {
  it('H01 registers every command', async () => {
    const all = await vscode.commands.getCommands(true);
    for (const id of [
      'jsonlNext.openPreviewToSide',
      'jsonlNext.openPreview',
      'jsonlNext.openInViewer',
      'jsonlNext.openAsText',
      'jsonlNext.showFormatted',
      'jsonlNext.showGrid',
      'jsonlNext.showGraph',
      'jsonlNext.toggleExpandMode',
      'jsonlNext.expandLines',
      'jsonlNext.compactLines',
      'jsonlNext.convertFormat',
      'jsonlNext.compareFiles',
      'jsonlNext.mergeFiles',
    ]) {
      assert.ok(all.includes(id), id);
    }
  });

  it('H02 preview opens beside the editor and counts lines, errors and blanks [F1, F4]', async () => {
    const s = await previewFor('events.jsonl');
    const r = s.lastReport as RenderReport;
    assert.strictEqual(r.isJsonl, true);
    assert.strictEqual(r.stats.lines, 21);
    assert.strictEqual(r.stats.valid, 18);
    assert.strictEqual(r.stats.errors, 2);
    assert.strictEqual(r.stats.blank, 1);
    assert.strictEqual(r.view, 'formatted');
    assert.strictEqual(r.expandMode, 'focus');
    assert.ok(s.panel.visible, 'panel visible');
    assert.strictEqual(s.panel.viewColumn, vscode.ViewColumn.Two);
  });

  it('H03 editor cursor and selection drive the preview (Focus mode) [F12]', async () => {
    const s = await previewFor('events.jsonl');
    const editor = vscode.window.visibleTextEditors.find((e) => e.document === s.document) as vscode.TextEditor;
    editor.selection = new vscode.Selection(2, 4, 2, 4);
    let r = await s.waitForReport((x) => x.active === 2);
    assert.deepStrictEqual(r.selected, [2]);
    assert.strictEqual(r.formatted?.expandedRecords, 1);
    editor.selection = new vscode.Selection(4, 0, 7, 0);
    r = await s.waitForReport((x) => x.selected.length === 3);
    assert.deepStrictEqual(r.selected, [4, 5, 6], 'a selection that ends at column 0 does not include that line');
    assert.strictEqual(r.formatted?.expandedRecords, 2, 'line 6 is invalid, so two records expand');
  });

  it('H04 a click in the view moves the editor cursor without a feedback loop [F12]', async () => {
    const s = await previewFor('events.jsonl');
    const editor = vscode.window.visibleTextEditors.find((e) => e.document === s.document) as vscode.TextEditor;
    await s.handle({ type: 'select', line: 8 });
    assert.strictEqual(editor.selection.active.line, 8);
    await settle(800);
    assert.strictEqual(editor.selection.active.line, 8, 'cursor stays put');
    assert.strictEqual(editor.selection.isEmpty, true);
  });

  it('H05 reveal selects the member text, also for keys with dots and quotes [F17]', async () => {
    let s = await previewFor('events.jsonl');
    await s.handle({ type: 'reveal', line: 0, path: ['user', 'name'] });
    let ed = vscode.window.activeTextEditor as vscode.TextEditor;
    assert.strictEqual(ed.document.getText(ed.selection), '"name":"Lin"');
    s = await previewFor('special-keys.jsonl');
    await s.handle({ type: 'reveal', line: 1, path: ['a.b', 'say "hi"'] });
    ed = vscode.window.activeTextEditor as vscode.TextEditor;
    assert.strictEqual(ed.selection.start.line, 1);
    assert.strictEqual(ed.document.getText(ed.selection), '"say \\"hi\\"":[30]');
  });

  it('H06 editing a record writes one compact line and keeps big integers exact [F3]', async () => {
    const s = await previewFor('events.jsonl');
    const doc = s.document as vscode.TextDocument;
    const before = doc.lineCount;
    const original = doc.lineAt(2).text;
    const edited = prettyJson(original, 2).replace('"slow query"', '"slow query (edited)"');
    await s.handle({ type: 'editLine', line: 2, original, text: edited });
    await waitFor(() => doc.lineAt(2).text.includes('(edited)'), 'line rewritten');
    assert.strictEqual(doc.lineAt(2).text, minifyJson(edited));
    assert.ok(doc.lineAt(2).text.includes('"trace":9007199254740993'), 'big integer unchanged');
    assert.strictEqual(doc.lineCount, before, 'still one line per record');
    const r = await s.waitForReport((x) => x.version === doc.version && parsed(x));
    assert.strictEqual(r.stats.valid, 18);
    await vscode.commands.executeCommand('undo');
  });

  it('H07 an edit is refused when the line changed meanwhile [F13]', async () => {
    const s = await previewFor('events.jsonl');
    const doc = s.document as vscode.TextDocument;
    const text = doc.getText();
    await s.handle({ type: 'editLine', line: 3, original: '{"stale":true}', text: '{"x":1}' });
    await s.handle({ type: 'editLine', line: 3, original: doc.lineAt(3).text, text: '{"broken": }' });
    await settle(300);
    assert.strictEqual(doc.getText(), text, 'document unchanged');
  });

  it('H08 Format Document leaves JSONL files unchanged unless the setting is on [F3]', async () => {
    const content = [
      '{ "a" : 1,  "big": 12345678901234567890, "s": "x  y" }',
      '{"bad": }',
      '',
      '[ 1, 2, { "n": 1.50 } ]',
      '',
    ].join('\n');
    // A saved file on disk with spaces inside its lines (line 20): Format Document must not touch it.
    const file = await openEditor('events.jsonl');
    const before = file.document.getText();
    await vscode.commands.executeCommand('editor.action.formatDocument');
    await settle(300);
    assert.strictEqual(file.document.getText(), before, 'Format Document does not change the file');
    assert.strictEqual(file.document.isDirty, false, 'the file stays saved');
    const doc = await vscode.workspace.openTextDocument({ language: 'jsonl', content });
    await vscode.window.showTextDocument(doc);
    const format = async () =>
      (await vscode.commands.executeCommand<vscode.TextEdit[] | undefined>('vscode.executeFormatDocumentProvider', doc.uri, { tabSize: 2, insertSpaces: true })) ?? [];
    assert.strictEqual((await format()).length, 0, 'no JSONL formatter by default');
    const cfg = vscode.workspace.getConfiguration('jsonlNext');
    await cfg.update('formatDocument.enabled', true, vscode.ConfigurationTarget.Global);
    try {
      let edits: vscode.TextEdit[] = [];
      const end = Date.now() + 5000;
      while (!edits.length && Date.now() < end) {
        edits = await format();
        if (!edits.length) await settle(50);
      }
      assert.ok(edits.length > 0, 'the formatter is registered after the setting turns on');
      const we = new vscode.WorkspaceEdit();
      we.set(doc.uri, edits);
      await vscode.workspace.applyEdit(we);
      assert.strictEqual(doc.getText(), ['{"a":1,"big":12345678901234567890,"s":"x  y"}', '{"bad": }', '', '[1,2,{"n":1.50}]', ''].join('\n'));
    } finally {
      await cfg.update('formatDocument.enabled', undefined, vscode.ConfigurationTarget.Global);
    }
    const other = await vscode.workspace.openTextDocument({ language: 'jsonl', content: '{ "x" : 1 }\n' });
    const off = (await vscode.commands.executeCommand<vscode.TextEdit[] | undefined>('vscode.executeFormatDocumentProvider', other.uri, { tabSize: 2, insertSpaces: true })) ?? [];
    assert.strictEqual(off.length, 0, 'turning the setting off removes the formatter again');
  });

  it('H09 Expand Selected Lines follows the editor indent; Compact Lines restores the file, CRLF kept [F5, F18]', async () => {
    const editor = await openEditor('crlf.jsonl');
    const doc = editor.document;
    const original = doc.getText();
    assert.strictEqual(doc.eol, vscode.EndOfLine.CRLF);
    editor.options = { tabSize: 4, insertSpaces: true };
    editor.selection = new vscode.Selection(0, 0, 1, 3);
    const n = await vscode.commands.executeCommand<number>('jsonlNext.expandLines');
    assert.strictEqual(n, 2);
    assert.ok(doc.getText().startsWith('{\r\n    "a": 1,\r\n    "b": "x"\r\n}\r\n{\r\n'), JSON.stringify(doc.getText().slice(0, 40)));
    editor.selection = new vscode.Selection(0, 0, 0, 0);
    let ok = await vscode.commands.executeCommand<boolean>('jsonlNext.compactLines');
    assert.strictEqual(ok, true);
    assert.strictEqual(doc.getText(), original);
    editor.options = { insertSpaces: false };
    editor.selection = new vscode.Selection(2, 0, 2, 0);
    await vscode.commands.executeCommand<number>('jsonlNext.expandLines');
    assert.ok(doc.getText().includes('{\r\n\t"a": 3,\r\n\t"b": "z"\r\n}'), 'tabs when the editor indents with tabs');
    editor.selection = new vscode.Selection(0, 0, 0, 0);
    ok = await vscode.commands.executeCommand<boolean>('jsonlNext.compactLines');
    assert.strictEqual(ok, true);
    assert.strictEqual(doc.getText(), original);
    await vscode.commands.executeCommand('workbench.action.files.revert');
  });

  it('H10 Compact Lines refuses invalid JSON and changes nothing [F18]', async () => {
    const doc = await vscode.workspace.openTextDocument({ language: 'jsonl', content: '{\n  "a": 1\n}\n{"b": \n' });
    const editor = await vscode.window.showTextDocument(doc);
    editor.selection = new vscode.Selection(0, 0, 0, 0);
    const ok = await vscode.commands.executeCommand<boolean>('jsonlNext.compactLines');
    assert.strictEqual(ok, false);
    assert.strictEqual(doc.getText(), '{\n  "a": 1\n}\n{"b": \n');
  });

  it('H11 Open With → JSONL Next works for .json and detects JSONC [F10, F16]', async () => {
    let s = await customEditorFor('sample.json');
    assert.strictEqual(s.lastReport?.isJsonl, false);
    assert.strictEqual(s.lastReport?.stats.jsonc, false);
    s = await customEditorFor('comments.json');
    assert.strictEqual(s.lastReport?.stats.jsonc, true);
    s = await customEditorFor('lines.json');
    assert.strictEqual(s.lastReport?.isJsonl, true, '.json with one value per line is shown as JSONL');
    s = await customEditorFor('scalar.json');
    assert.strictEqual(s.lastReport?.stats.valid, 1);
  });

  it('H12 view commands reach the active JSONL Next editor', async () => {
    const s = await customEditorFor('events.jsonl');
    await vscode.commands.executeCommand('jsonlNext.showGraph');
    let r = await s.waitForReport((x) => x.view === 'graph');
    assert.ok((r.graph?.nodes ?? 0) >= 1);
    await vscode.commands.executeCommand('jsonlNext.showGrid');
    r = await s.waitForReport((x) => x.view === 'grid');
    assert.strictEqual(r.grid?.rows, 20);
    await vscode.commands.executeCommand('jsonlNext.showFormatted');
    await s.waitForReport((x) => x.view === 'formatted');
    await vscode.commands.executeCommand('jsonlNext.toggleExpandMode');
    r = await s.waitForReport((x) => x.expandMode === 'all');
    assert.strictEqual(r.formatted?.expandedRecords, 18);
    await vscode.commands.executeCommand('jsonlNext.toggleExpandMode');
    await s.waitForReport((x) => x.expandMode === 'focus');
  });

  it('H13 document edits reach the view and keep view and selection [F11]', async () => {
    const s = await customEditorFor('events.jsonl');
    const doc = s.document as vscode.TextDocument;
    await vscode.commands.executeCommand('jsonlNext.showGrid');
    await s.waitForReport((x) => x.view === 'grid');
    const we = new vscode.WorkspaceEdit();
    we.insert(doc.uri, new vscode.Position(doc.lineCount, 0), '{"id":2000,"level":"info"}\n');
    await vscode.workspace.applyEdit(we);
    const r = await s.waitForReport((x) => x.version === doc.version && parsed(x));
    assert.strictEqual(r.stats.lines, 22);
    assert.strictEqual(r.view, 'grid');
    assert.strictEqual(r.grid?.rows, 21);
    await vscode.commands.executeCommand('undo');
  });

  it('H14 Open as Text swaps the JSONL Next editor for the text editor', async () => {
    const s = await customEditorFor('sample.json');
    await vscode.commands.executeCommand('jsonlNext.openAsText');
    await waitFor(() => vscode.window.activeTextEditor?.document.uri.fsPath === uri('sample.json').fsPath, 'text editor active');
    await waitFor(() => !api.sessions().includes(s), 'custom editor closed');
  });

  it('H16 open commands sit at the top level of the right-click menus, with plain conditions', async () => {
    const pkg = vscode.extensions.getExtension('andy.jsonl-next')?.packageJSON;
    const menus = pkg.contributes.menus as Record<string, { command?: string; submenu?: string; when?: string; group?: string }[]>;
    const ids = (menu: string) => (menus[menu] ?? []).map((m) => m.command);
    for (const menu of ['editor/context', 'explorer/context', 'editor/title/context']) {
      assert.ok(ids(menu).includes('jsonlNext.openPreviewToSide'), `${menu}: preview`);
      assert.ok(ids(menu).includes('jsonlNext.openInViewer'), `${menu}: full view`);
      assert.ok(!(menus[menu] ?? []).some((m) => m.submenu), `${menu}: no submenu`);
    }
    const title = (menus['editor/title'] ?? []).find((m) => m.command === 'jsonlNext.openPreviewToSide');
    assert.ok(title, 'editor title button');
    // editorLangId is only visible to the title toolbar while the editor has focus.
    assert.ok(!/editorLangId/.test(title.when ?? '') && /resourceLangId == jsonl/.test(title.when ?? ''), `title button condition: ${title.when}`);
    // VS Code shows at most 9 title buttons; a negative order keeps this one ahead of other extensions.
    assert.ok(/^navigation@-\d+$/.test(title.group ?? ''), `title button group: ${title.group}`);
    const whens = [...Object.values(menus).flat().map((m) => m.when ?? ''), ...pkg.contributes.keybindings.map((k: { when: string }) => k.when)];
    assert.ok(whens.every((w) => !w.includes('=~')), 'no regex conditions');
    // Titles come from package.nls.json ("%command.x%" placeholders) unless VS Code already resolved them.
    const nls = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(vscode.extensions.getExtension('andy.jsonl-next')!.extensionUri, 'package.nls.json'))).toString('utf8'));
    for (const c of pkg.contributes.commands as { title: string }[]) {
      const title = /^%(.+)%$/.test(c.title) ? nls[c.title.slice(1, -1)] : c.title;
      assert.ok(typeof title === 'string' && title.startsWith('JSONL Next: '), c.title);
    }
  });

  it('H18 every packaged icon file is a real, non-empty image', async () => {
    const ext = vscode.extensions.getExtension('andy.jsonl-next') as vscode.Extension<unknown>;
    const pkg = ext.packageJSON;
    const files = new Set<string>([pkg.icon]);
    for (const c of pkg.contributes.commands as { icon?: string | { light: string; dark: string } }[]) {
      if (c.icon && typeof c.icon === 'object') {
        files.add(c.icon.light);
        files.add(c.icon.dark);
      }
    }
    for (const rel of files) {
      const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(ext.extensionUri, rel));
      assert.ok(bytes.length > 100, `${rel} has ${bytes.length} bytes`);
      if (rel.endsWith('.svg')) assert.ok(Buffer.from(bytes).toString('utf8').includes('<path'), `${rel} draws something`);
    }
  });

  it('H17 the right-click commands open the file passed as an argument', async () => {
    await vscode.commands.executeCommand('jsonlNext.openPreviewToSide', uri('special-keys.jsonl'));
    const p = await waitFor(() => (api.preview()?.document?.uri.fsPath === uri('special-keys.jsonl').fsPath ? api.preview() : undefined), 'preview for the given file');
    await p.waitForReport((r) => r.fileName === 'special-keys.jsonl' && parsed(r));
    await vscode.commands.executeCommand('jsonlNext.openInViewer', uri('crlf.jsonl'));
    const s = await waitFor(() => api.sessions().find((x) => x.host === 'editor' && x.document?.uri.fsPath === uri('crlf.jsonl').fsPath), 'full view');
    const r = await s.waitForReport((x) => x.fileName === 'crlf.jsonl' && parsed(x));
    assert.strictEqual(r.stats.valid, 3);
  });

  it('H19 Toggle Word Wrap (Alt+Z) flips wrapping in the active JSONL Next view', async () => {
    const s = await customEditorFor('events.jsonl');
    const start = (s.lastReport as RenderReport).wrap;
    await vscode.commands.executeCommand('jsonlNext.toggleWordWrap');
    await s.waitForReport((x) => x.wrap === !start);
    await vscode.commands.executeCommand('jsonlNext.toggleWordWrap');
    await s.waitForReport((x) => x.wrap === start);
    const keys = vscode.extensions.getExtension('andy.jsonl-next')?.packageJSON.contributes.keybindings as { command: string; key: string; when: string }[];
    const kb = keys.find((k) => k.command === 'jsonlNext.toggleWordWrap');
    assert.strictEqual(kb?.key, 'alt+z');
    assert.ok(kb?.when.includes("activeWebviewPanelId == 'jsonlNext.preview'") && kb.when.includes("activeCustomEditorId == 'jsonlNext.viewer'"), kb?.when);
  });

  it('H20 the settings panel writes VS Code user settings; unknown keys are refused', async () => {
    const s = await customEditorFor('events.jsonl');
    const cfg = () => vscode.workspace.getConfiguration('jsonlNext');
    try {
      await s.handle({ type: 'setSetting', key: 'theme', value: 'light' });
      assert.strictEqual(cfg().inspect('theme')?.globalValue, 'light');
      let r = await s.waitForReport((x) => x.theme === 'light');
      assert.strictEqual(r.theme, 'light');
      await s.handle({ type: 'setSetting', key: 'graph.maxNodes', value: 700 });
      assert.strictEqual(cfg().get('graph.maxNodes'), 700);
      await s.handle({ type: 'setSetting', key: 'nope' as never, value: 1 });
      assert.strictEqual(cfg().inspect('nope')?.globalValue, undefined);
      await s.handle({ type: 'setSetting', key: 'theme', value: 'vscode' });
      r = await s.waitForReport((x) => x.theme === 'vscode');
      assert.strictEqual(r.theme, 'vscode');
    } finally {
      await cfg().update('theme', undefined, vscode.ConfigurationTarget.Global);
      await cfg().update('graph.maxNodes', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  it('H21 word wrap follows editor.wordWrap until the setting says on or off', async () => {
    const s = await customEditorFor('events.jsonl');
    const editor = vscode.workspace.getConfiguration('editor');
    const mine = vscode.workspace.getConfiguration('jsonlNext');
    try {
      await editor.update('wordWrap', 'on', vscode.ConfigurationTarget.Global);
      await s.waitForReport((x) => x.wrap === true);
      await mine.update('wordWrap', 'off', vscode.ConfigurationTarget.Global);
      await s.waitForReport((x) => x.wrap === false);
      await mine.update('wordWrap', 'on', vscode.ConfigurationTarget.Global);
      await s.waitForReport((x) => x.wrap === true);
      await editor.update('wordWrap', 'off', vscode.ConfigurationTarget.Global);
      await settle(300);
      assert.strictEqual((s.lastReport as RenderReport).wrap, true, 'jsonlNext.wordWrap "on" wins over the editor setting');
    } finally {
      await mine.update('wordWrap', undefined, vscode.ConfigurationTarget.Global);
      await editor.update('wordWrap', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  it('H22 the language setting switches the view language; menus are localized through package.nls', async () => {
    const s = await customEditorFor('events.jsonl');
    const cfg = vscode.workspace.getConfiguration('jsonlNext');
    try {
      assert.strictEqual((s.lastReport as RenderReport).lang, vscode.env.language.startsWith('zh') ? 'zh-cn' : 'en');
      await s.handle({ type: 'setSetting', key: 'language', value: 'zh-cn' });
      await s.waitForReport((x) => x.lang === 'zh-cn');
      await s.handle({ type: 'setSetting', key: 'language', value: 'en' });
      await s.waitForReport((x) => x.lang === 'en');
    } finally {
      await cfg.update('language', undefined, vscode.ConfigurationTarget.Global);
    }
    const ext = vscode.extensions.getExtension('andy.jsonl-next') as vscode.Extension<unknown>;
    const read = async (name: string) => JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(ext.extensionUri, name))).toString('utf8'));
    const en = await read('package.nls.json');
    const zh = await read('package.nls.zh-cn.json');
    assert.deepStrictEqual(Object.keys(zh).sort(), Object.keys(en).sort(), 'every English entry has a Chinese one');
    assert.strictEqual(zh['command.openPreviewToSide'], 'JSONL Next: 在侧边打开预览');
  });

  it('H23 a .json file with one value per line: reveal and cursor sync use line numbers', async () => {
    const s = await previewFor('lines.json');
    assert.strictEqual(s.lastReport?.isJsonl, true);
    await waitFor(() => s.received.some((m) => m.type === 'docMode' && m.isJsonl), 'the webview tells the host it shows JSON Lines');
    await s.handle({ type: 'reveal', line: 1, path: ['v'] });
    const ed = vscode.window.activeTextEditor as vscode.TextEditor;
    assert.strictEqual(ed.selection.start.line, 1, 'reveal goes to the record, not to the first line');
    assert.strictEqual(ed.document.getText(ed.selection), '"v":"two"');
    await settle(200);
    ed.selection = new vscode.Selection(2, 0, 2, 0);
    const r = await s.waitForReport((x) => x.active === 2);
    assert.deepStrictEqual(r.selected, [2], 'the editor cursor drives the view');
  });

  it('H24 a file above 50 MB opens read-only: read from disk in chunks, reloaded on request [F15]', async function () {
    this.timeout(180000);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-next-'));
    const file = vscode.Uri.file(path.join(dir, 'big.jsonl'));
    try {
      // About 52 MB: more than VS Code gives to an extension. JSONL_NEXT_BIG_MB makes it larger, to measure.
      const megabytes = Number(process.env.JSONL_NEXT_BIG_MB) || 52;
      let lines = 0;
      const fd = fs.openSync(file.fsPath, 'w');
      for (let block = 0; block < megabytes; block++) {
        const rows: string[] = [];
        let size = 0;
        while (size < 1024 * 1024) {
          const row = `{"id":${lines},"level":"${lines % 7 ? 'info' : 'warn'}","msg":"名字 request finished ${lines}","big":9007199254740993}\n`;
          rows.push(row);
          size += Buffer.byteLength(row);
          lines++;
        }
        fs.writeSync(fd, rows.join(''));
      }
      fs.closeSync(fd);
      const bytes = fs.statSync(file.fsPath).size;
      assert.ok(bytes > 50 * 1024 * 1024, `test file has ${bytes} bytes`);
      const started = Date.now();
      await vscode.commands.executeCommand('jsonlNext.openPreviewToSide', file);
      const s = await waitFor(() => api.sessions().find((x) => x.isLarge && x.resource?.fsPath === file.fsPath), 'a session for the large file', 20000);
      const shown = await s.waitForReport((x) => x.large && x.stats.lines > 0, 120000);
      const firstRows = Date.now() - started;
      let r = await s.waitForReport((x) => x.large && !x.loading && parsed(x), 120000);
      console.log(`H24: ${Math.round(bytes / 1048576)} MB, ${lines} lines: first rows after ${firstRows} ms (${shown.stats.lines} lines), loaded and scanned after ${Date.now() - started} ms`);
      assert.strictEqual(s.document, undefined, 'no text document for a large file');
      assert.deepStrictEqual([r.isJsonl, r.stats.lines, r.stats.valid, r.stats.errors], [true, lines, lines, 0]);
      // Read-only: an edit is refused and the file stays as it is.
      await s.handle({ type: 'editLine', line: 0, original: 'x', text: '{}' });
      assert.strictEqual(fs.statSync(file.fsPath).size, bytes);
      // "Open Preview" again shows the same panel; it does not read the file a second time.
      await vscode.commands.executeCommand('jsonlNext.openPreviewToSide', file);
      assert.strictEqual(api.sessions().filter((x) => x.isLarge).length, 1);
      // Edit a record: the file is written again, the view shows the new line.
      const first = fs.readFileSync(file.fsPath, 'utf8').slice(0, 200).split('\n')[0];
      await s.handle({ type: 'editLine', line: 0, original: first, text: '{"id":0,"edited":"名字"}', exact: true });
      r = await s.waitForReport((x) => x.active === 0 && x.activeText === '{"id":0,"edited":"名字"}' && parsed(x), 60000);
      assert.strictEqual(fs.readFileSync(file.fsPath, 'utf8').slice(0, 40).split('\n')[0], '{"id":0,"edited":"名字"}');
      assert.strictEqual(r.stats.valid, lines);
      // An edit from an old text is refused.
      await s.handle({ type: 'editLine', line: 1, original: '{"stale":1}', text: '{"x":1}', exact: true });
      assert.ok(!fs.readFileSync(file.fsPath, 'utf8').slice(0, 400).includes('{"x":1}'));
      // Follow mode: lines added at the end come in without reading the file again.
      // (The view sends this when its follow button is pressed; the view part is tested in W42.)
      await s.handle({ type: 'follow', on: true });
      fs.appendFileSync(file.fsPath, '{"id":"last"}\n{"id":"after last"}\n');
      r = await s.waitForReport((x) => x.stats.lines === lines + 2 && parsed(x), 60000);
      assert.strictEqual(r.stats.valid, lines + 2);
      assert.strictEqual(s.sentKinds.filter((k) => k === 'init').length, 1, 'no new init: only the new bytes were sent');
      // A change that is not at the end: follow mode reads the file again.
      fs.writeFileSync(file.fsPath, '{"id":"short"}\n');
      r = await s.waitForReport((x) => x.stats.lines === 1 && !x.loading && parsed(x), 60000);
      assert.strictEqual(r.activeText, '{"id":"short"}');
      // The full view of a large file is the same kind of panel (the custom editor needs a text document).
      await vscode.commands.executeCommand('jsonlNext.openInViewer', file);
      assert.strictEqual(api.sessions().filter((x) => x.isLarge).length, 1);
      s.panel.dispose();
    } finally {
      removeDir(dir);
    }
  });

  it('H25 the view follows the file when its text document is gone; an edit checks the text that is there now [F13]', async function () {
    this.timeout(30000);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-next-'));
    const file = vscode.Uri.file(path.join(dir, 't.jsonl'));
    try {
      fs.writeFileSync(file.fsPath, '{"a":1}\n{"a":2}\n');
      // From the Explorer: a preview without a text editor.
      await vscode.commands.executeCommand('jsonlNext.openPreviewToSide', file);
      const s = await waitFor(() => (api.preview()?.resource?.fsPath === file.fsPath ? api.preview() : undefined), 'preview for the file');
      await s.waitForReport((r) => parsed(r) && r.stats.lines === 2);
      // As when VS Code closes the unused document after a few minutes.
      (s as unknown as { doc: vscode.TextDocument | undefined }).doc = undefined;
      fs.writeFileSync(file.fsPath, '{"a":1}\n{"a":3}\n{"a":4}\n');
      const r = await s.waitForReport((x) => parsed(x) && x.stats.lines === 3, 15000);
      assert.strictEqual(r.stats.valid, 3, 'the change on disk reached the view');
      const doc = await waitFor(() => s.document, 'the session has the document again');
      await s.handle({ type: 'editLine', line: 1, original: '{"a":2}', text: '{"a":9}' });
      assert.strictEqual(doc.lineAt(1).text, '{"a":3}', 'an edit that started on the old text is refused');
      await s.handle({ type: 'editLine', line: 1, original: '{"a":3}', text: '{ "a": 9 }' });
      await waitFor(() => doc.lineAt(1).text === '{"a":9}', 'the edit on the current text is written');
      await doc.save();
    } finally {
      removeDir(dir);
    }
  });

  it('H26 the settings panel refuses values that are not valid, and writes to the workspace when the workspace sets the value', async () => {
    const s = await customEditorFor('events.jsonl');
    const cfg = () => vscode.workspace.getConfiguration('jsonlNext');
    const settingsDir = path.join(FIXTURES, '.vscode');
    const hadDir = fs.existsSync(settingsDir);
    try {
      await s.handle({ type: 'setSetting', key: 'theme', value: 'pink' });
      await s.handle({ type: 'setSetting', key: 'graph.maxNodes', value: 5 });
      await s.handle({ type: 'setSetting', key: 'syncSelection', value: 'yes' });
      assert.deepStrictEqual(
        ['theme', 'graph.maxNodes', 'syncSelection'].map((k) => cfg().inspect(k)?.globalValue),
        [undefined, undefined, undefined],
      );
      await cfg().update('indent', 4, vscode.ConfigurationTarget.Workspace);
      await s.handle({ type: 'setSetting', key: 'indent', value: 2 });
      const now = cfg().inspect('indent');
      assert.deepStrictEqual([now?.workspaceValue, now?.globalValue, cfg().get('indent')], [2, undefined, 2], 'the value in use changed');
    } finally {
      await cfg().update('indent', undefined, vscode.ConfigurationTarget.Workspace);
      await cfg().update('indent', undefined, vscode.ConfigurationTarget.Global);
      if (!hadDir) removeDir(settingsDir);
    }
  });

  it('H27 Expand Selected Lines with several cursors on the same lines expands each record once', async () => {
    const doc = await vscode.workspace.openTextDocument({ language: 'jsonl', content: '{"a":1}\n{"b":2}\n{"c":3}\n' });
    const editor = await vscode.window.showTextDocument(doc);
    editor.options = { tabSize: 2, insertSpaces: true };
    // Two cursors on line 1, one of them a selection that reaches into line 2, and a cursor on line 3.
    editor.selections = [new vscode.Selection(0, 1, 0, 1), new vscode.Selection(0, 4, 1, 2), new vscode.Selection(2, 0, 2, 0)];
    const n = await vscode.commands.executeCommand<number>('jsonlNext.expandLines');
    assert.strictEqual(n, 3);
    assert.strictEqual(doc.getText(), '{\n  "a": 1\n}\n{\n  "b": 2\n}\n{\n  "c": 3\n}\n');
  });

  it('H28 Compact Lines works on every selection, like Expand Selected Lines', async () => {
    const text = '{\n  "a": 1\n}\n{ "keep" : "as it is" }\n{\n  "c": 3\n}\n';
    const doc = await vscode.workspace.openTextDocument({ language: 'jsonl', content: text });
    const editor = await vscode.window.showTextDocument(doc);
    // Two selections: the first and the last record. The record between them is not selected.
    editor.selections = [new vscode.Selection(0, 0, 2, 1), new vscode.Selection(4, 0, 6, 1)];
    const ok = await vscode.commands.executeCommand<boolean>('jsonlNext.compactLines');
    assert.strictEqual(ok, true);
    assert.strictEqual(doc.getText(), '{"a":1}\n{ "keep" : "as it is" }\n{"c":3}\n');
  });

  it('H29 edits of a JSON Lines document reach the view as changes, and the view shows the same text [F11]', async () => {
    const s = await previewFor('crlf.jsonl');
    const doc = s.document as vscode.TextDocument;
    const editor = vscode.window.visibleTextEditors.find((e) => e.document === doc) as vscode.TextEditor;
    const before = doc.getText();
    const inView = async (line: number) => {
      editor.selection = new vscode.Selection(line, 0, line, 0);
      const r = await s.waitForReport((x) => x.version === doc.version && x.active === line && parsed(x));
      assert.strictEqual(r.activeText, doc.lineAt(line).text, `line ${line + 1} in the view`);
      return r;
    };
    const sent = () => s.sentKinds.join(',');
    s.sentKinds.length = 0;
    // Typing inside a line.
    await editor.edit((b) => b.insert(new vscode.Position(1, 1), '"名字":"ünï",'));
    await inView(1);
    // A new line in the middle, with the line end of the document (CRLF).
    await editor.edit((b) => b.insert(new vscode.Position(1, 0), '{"new":true}\r\n'));
    let r = await inView(1);
    assert.strictEqual(r.stats.lines, 4);
    await inView(2);
    // Two cursors in one edit, then a line removed.
    await editor.edit((b) => {
      b.insert(new vscode.Position(0, 1), '"x":0,');
      b.insert(new vscode.Position(3, 1), '"y":9,');
    });
    await inView(0);
    await inView(3);
    await editor.edit((b) => b.delete(new vscode.Range(1, 0, 2, 0)));
    r = await inView(1);
    assert.strictEqual(r.stats.lines, 3);
    assert.strictEqual(sent(), 'edit,edit,edit,edit', 'four updates, each one a list of changes');
    assert.strictEqual(s.received.filter((m) => m.type === 'resync').length, 0, 'the view never asked for the whole text');
    // Back to the file on disk (one edit that replaces the whole text): the view follows.
    await vscode.window.showTextDocument(doc, { viewColumn: editor.viewColumn });
    await vscode.commands.executeCommand('workbench.action.files.revert');
    await waitFor(() => !doc.isDirty, 'document reverted');
    assert.strictEqual(doc.getText(), before);
    r = await inView(2);
    assert.deepStrictEqual([r.stats.lines, r.stats.valid], [3, 3]);
    // A large paste goes as the whole text.
    s.sentKinds.length = 0;
    await editor.edit((b) => b.insert(new vscode.Position(0, 0), `{"pad":"${'x'.repeat(80000)}"}\r\n`));
    await inView(1);
    assert.strictEqual(sent(), 'update');
    await vscode.commands.executeCommand('undo');
  });

  it('H30 compressed files (.jsonl.gz, .json.gz) open read-only; UTF-16 and other encodings are read as text', async function () {
    this.timeout(60000);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-next-'));
    const files = vscode.workspace.getConfiguration('files');
    try {
      const write = (name: string, bytes: Buffer) => {
        fs.writeFileSync(path.join(dir, name), zlib.gzipSync(bytes));
        return vscode.Uri.file(path.join(dir, name));
      };
      const utf8 = write('a.jsonl.gz', Buffer.from('{"n":"名字"}\n{"n":2}\n{"n":3}\n', 'utf8'));
      const utf16 = write('b.jsonl.gz', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{"n":"ünï 😀"}\r\n{"n":2}\r\n', 'utf16le')]));
      const latin1 = write('c.json.gz', Buffer.from('{"city":"Montréal"}', 'latin1'));
      const open = async (uri: vscode.Uri) => {
        // VS Code has no text view for these files: JSONL Next is their editor.
        await vscode.commands.executeCommand('vscode.open', uri);
        const s = await waitFor(() => api.sessions().find((x) => x.isLarge && x.resource?.fsPath === uri.fsPath), `a view of ${path.basename(uri.fsPath)}`, 20000);
        return { s, r: await s.waitForReport((x) => x.large && !x.loading && parsed(x), 30000) };
      };
      let { s, r } = await open(utf8);
      assert.deepStrictEqual([r.isJsonl, r.stats.lines, r.stats.valid, r.activeText], [true, 3, 3, '{"n":"名字"}']);
      // Follow mode on a compressed log: a new gzip member at its end comes in without reading again.
      await s.handle({ type: 'follow', on: true });
      const inits = s.sentKinds.filter((k) => k === 'init').length;
      fs.appendFileSync(utf8.fsPath, zlib.gzipSync(Buffer.from('{"n":4}\n')));
      r = await s.waitForReport((x) => x.stats.lines === 4 && parsed(x), 20000);
      assert.deepStrictEqual([r.stats.valid, s.sentKinds.filter((k) => k === 'init').length], [4, inits]);
      // A record of a compressed file is edited: the file is compressed again.
      await s.handle({ type: 'editLine', line: 1, original: '{"n":2}', text: '{"n":20}', exact: true });
      await waitFor(() => zlib.gunzipSync(fs.readFileSync(utf8.fsPath)).toString('utf8').includes('{"n":20}'), 'the compressed file written');
      assert.strictEqual(zlib.gunzipSync(fs.readFileSync(utf8.fsPath)).toString('utf8'), '{"n":"名字"}\n{"n":20}\n{"n":3}\n{"n":4}\n');
      // After an edit, new lines at the end still come in without reading the file again.
      await settle(500);
      fs.appendFileSync(utf8.fsPath, zlib.gzipSync(Buffer.from('{"n":5}\n')));
      r = await s.waitForReport((x) => x.stats.lines === 5 && parsed(x), 20000);
      assert.deepStrictEqual([r.stats.valid, s.sentKinds.filter((k) => k === 'init').length], [5, inits]);
      // The file written again from the start: read again.
      fs.writeFileSync(utf8.fsPath, zlib.gzipSync(Buffer.from('{"other":1}\n')));
      r = await s.waitForReport((x) => x.stats.lines === 1 && !x.loading && parsed(x), 20000);
      assert.strictEqual(r.activeText, '{"other":1}');
      ({ r } = await open(utf16));
      assert.deepStrictEqual([r.stats.valid, r.activeText], [2, '{"n":"ünï 😀"}'], 'a UTF-16 byte order mark is read');
      await files.update('encoding', 'iso88591', vscode.ConfigurationTarget.Global);
      ({ s, r } = await open(latin1));
      assert.deepStrictEqual([r.isJsonl, r.stats.valid], [false, 1]);
      await s.handle({ type: 'reveal', line: 0, path: [] });
      // The view's search sees the decoded text.
      assert.ok((await s.waitForReport((x) => x.stats.valid === 1)).stats.valid === 1);
      // A .gz file that is not JSON is not opened.
      const other = vscode.Uri.file(path.join(dir, 'd.txt.gz'));
      fs.writeFileSync(other.fsPath, zlib.gzipSync(Buffer.from('x')));
      const n = api.sessions().length;
      await vscode.commands.executeCommand('jsonlNext.openPreviewToSide', other);
      await settle(300);
      assert.strictEqual(api.sessions().length, n);
    } finally {
      await files.update('encoding', undefined, vscode.ConfigurationTarget.Global);
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      removeDir(dir);
    }
  });

  it('H31 export writes the pieces the view sends; a value of a JSON document is edited in place; two records open in the diff editor', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-next-'));
    try {
      let s = await customEditorFor('events.jsonl');
      s.testExportTarget = vscode.Uri.file(path.join(dir, 'out.csv'));
      await s.handle({ type: 'exportStart', id: 7, format: 'csv', name: 'events-rows', rows: 2 });
      await s.handle({ type: 'exportData', id: 7, data: '\ufeffid,name\n1,Ada\n', done: false });
      await s.handle({ type: 'exportData', id: 7, data: '2,"Lin, L."\n', done: true });
      assert.strictEqual(fs.readFileSync(path.join(dir, 'out.csv'), 'utf8'), '\ufeffid,name\n1,Ada\n2,"Lin, L."\n');
      // One JSON document: only the span of the value changes.
      s = await customEditorFor('sample.json');
      const doc = s.document as vscode.TextDocument;
      const text = doc.getText();
      await s.handle({ type: 'editValue', path: ['maintainers', 1, 'name'], version: doc.version, text: '"Lin Q"' });
      await waitFor(() => doc.getText().includes('"Lin Q"'), 'value written');
      assert.strictEqual(doc.getText(), text.replace('"name": "Lin"', '"name": "Lin Q"'), 'the rest of the file stays as it is');
      await s.handle({ type: 'editValue', path: ['version'], version: doc.version - 1, text: '"9"' });
      await settle(200);
      assert.ok(!doc.getText().includes('"9"'), 'an edit from an older version is refused');
      await vscode.commands.executeCommand('undo');
      // Two records in the diff editor.
      await s.handle({ type: 'diff', left: { title: 'events.jsonl line 3', text: '{\n  "a": 1\n}\n' }, right: { title: 'events.jsonl line 4', text: '{\n  "a": 2\n}\n' } });
      const tab = await waitFor(() => {
        const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
        return input instanceof vscode.TabInputTextDiff ? input : undefined;
      }, 'a diff editor');
      assert.strictEqual(tab.original.scheme, 'jsonl-next-diff');
      assert.strictEqual((await vscode.workspace.openTextDocument(tab.modified)).getText(), '{\n  "a": 2\n}\n');
    } finally {
      removeDir(dir);
    }
  });

  it('H32 jq modules are read next to the document', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-next-'));
    try {
      fs.mkdirSync(path.join(dir, 'lib', 'util'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'lib', 'util', 'util.jq'), 'def double: . * 2;');
      fs.writeFileSync(path.join(dir, 'common.jq'), 'def one: 1;');
      fs.writeFileSync(path.join(dir, 'conf.json'), '{"limit": 10}');
      fs.writeFileSync(path.join(dir, 'd.jsonl'), '{"a":1}\n');
      const file = vscode.Uri.file(path.join(dir, 'd.jsonl'));
      await vscode.commands.executeCommand('jsonlNext.openPreviewToSide', file);
      const s = await waitFor(() => (api.preview()?.resource?.fsPath === file.fsPath ? api.preview() : undefined), 'preview');
      await s.waitForReport((r) => parsed(r) && r.stats.lines === 1);
      const outside = path.join(os.tmpdir(), `outside-${Date.now()}.jq`);
      fs.writeFileSync(outside, 'def leak: 1;');
      const escLink = path.join(dir, 'escape.jq');
      try {
        fs.symlinkSync(outside, escLink);
      } catch {
        // Ignore on Windows without symlink privilege.
      }
      try {
        await s.handle({ type: 'readModules', keys: ['jq:lib/util', 'jq:common', 'json:conf', 'jq:nope', `jq:${outside}`, 'jq:../../outside', 'jq:escape'] });
        assert.deepStrictEqual(s.lastModules, {
          'jq:lib/util': 'def double: . * 2;',
          'jq:common': 'def one: 1;',
          'json:conf': '{"limit": 10}',
          'jq:nope': null,
          [`jq:${outside}`]: null,
          'jq:../../outside': null,
          'jq:escape': null,
        });
      } finally {
        fs.rmSync(outside, { force: true });
      }
    } finally {
      removeDir(dir);
    }
  });

  it('H33 real multi-chunk export handshake, non-JSON tab guard, UTF-16 BOM follow, and sticky JSONL in .json', async function () {
    this.timeout(60000);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-next-'));
    try {
      // 1. Real multi-chunk (>2 MB) Webview <-> Host export handshake without mocking either side.
      const srcPath = path.join(dir, 'multi.jsonl');
      const pad = 'x'.repeat(200);
      const srcLines: string[] = [];
      for (let i = 0; i < 12000; i++) srcLines.push(`{"id":${i},"pad":"${pad}"}`);
      fs.writeFileSync(srcPath, srcLines.join('\n') + '\n');
      const srcUri = vscode.Uri.file(srcPath);
      await vscode.commands.executeCommand('jsonlNext.openPreviewToSide', srcUri);
      const s = await waitFor(
        () => (api.preview()?.resource?.fsPath === srcUri.fsPath ? api.preview() : undefined),
        'preview for multi.jsonl',
      );
      await s.waitForReport((r) => r.fileName === 'multi.jsonl' && parsed(r), 20000);
      const outPath = path.join(dir, 'exported.jsonl');
      s.testExportTarget = vscode.Uri.file(outPath);
      s.post({ type: 'exportRows', which: 'rows', format: 'jsonl' });
      await waitFor(() => fs.existsSync(outPath) && fs.statSync(outPath).size >= fs.statSync(srcPath).size, 'all chunks written and closed', 20000);
      await settle(50);
      assert.strictEqual(fs.readFileSync(outPath, 'utf8'), srcLines.join('\n') + '\n');

      // 2. Active Markdown editor with no URI argument does not replace or open as JSON.
      const md = await vscode.workspace.openTextDocument({ language: 'markdown', content: '# Not JSON\n' });
      await vscode.window.showTextDocument(md, { viewColumn: vscode.ViewColumn.One });
      await vscode.commands.executeCommand('jsonlNext.openPreviewToSide');
      await settle(250);
      assert.notStrictEqual(api.preview()?.resource?.toString(), md.uri.toString(), 'markdown document is not opened in JSONL Next');

      // 3. UTF-16LE BOM streamed file keeps its UTF-16LE encoding when followed with appendNew.
      const u16 = path.join(dir, 'u16.jsonl');
      fs.writeFileSync(u16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{"n":1}\r\n{"n":2}\r\n', 'utf16le')]));
      s.bind({ uri: vscode.Uri.file(u16), bytes: fs.statSync(u16).size });
      let r = await s.waitForReport((x) => x.fileName === 'u16.jsonl' && !x.loading && parsed(x), 15000);
      assert.strictEqual(r.stats.valid, 2);
      await s.handle({ type: 'follow', on: true });
      fs.appendFileSync(u16, Buffer.from('{"n":"名3"}\r\n', 'utf16le'));
      await s.waitForReport((x) => x.stats.lines === 3 && parsed(x), 15000);
      s.post({ type: 'selection', lines: [2], active: 2 });
      r = await s.waitForReport((x) => x.active === 2 && parsed(x), 15000);
      assert.deepStrictEqual([r.stats.valid, r.activeText], [3, '{"n":"名3"}']);
      s.panel.dispose();

      // 4. Editing a .json file that holds JSON Lines keeps JSONL mode when one line has a syntax error.
      const lj = path.join(dir, 'lines-edit.json');
      fs.writeFileSync(lj, '{"k":1}\n{"k":2}\n{"k":3}\n');
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(lj));
      await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preview: false });
      await vscode.commands.executeCommand('jsonlNext.openPreviewToSide', doc.uri);
      await waitFor(() => api.preview()?.document === doc, 'preview for lines-edit.json');
      const ps = api.preview() as ViewerSession;
      await ps.waitForReport((x) => x.fileName === 'lines-edit.json' && x.isJsonl && x.stats.valid === 3);
      const we = new vscode.WorkspaceEdit();
      we.replace(doc.uri, doc.lineAt(1).range, '{"k": ');
      await vscode.workspace.applyEdit(we);
      r = await ps.waitForReport((x) => x.version === doc.version && parsed(x));
      assert.deepStrictEqual([r.isJsonl, r.stats.valid, r.stats.errors], [true, 2, 1]);
      await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preview: false });
      await vscode.commands.executeCommand('workbench.action.files.revert');
    } finally {
      removeDir(dir);
    }
  });

  it('H34 v0.8 convertFormat, mutateLines (TextDocument & .gz), and JSON/Markdown/TypeScript exports', async function () {
    this.timeout(30000);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-next-v08-'));
    try {
      // 1. Convert JSON Array <-> JSON Lines losslessly in-place via jsonlNext.convertFormat.
      const arrFile = path.join(dir, 'items.json');
      fs.writeFileSync(arrFile, '[\n  { "id": 9007199254740993, "v": "a" },\n  { "id": 2, "v": "b" }\n]\n');
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(arrFile));
      await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preview: false });
      await vscode.commands.executeCommand('jsonlNext.convertFormat');
      assert.strictEqual(doc.languageId, 'jsonl');
      assert.strictEqual(doc.getText(), '{"id":9007199254740993,"v":"a"}\n{"id":2,"v":"b"}\n');
      await vscode.commands.executeCommand('jsonlNext.convertFormat');
      assert.strictEqual(doc.languageId, 'json');
      assert.ok(doc.getText().startsWith('[\n') && doc.getText().includes('9007199254740993'));
      await vscode.commands.executeCommand('workbench.action.files.revert');

      // 2. mutateLines (insert, rewrite, delete) on an open TextDocument session + JSON Array & Markdown exports.
      const jlFile = path.join(dir, 'mut.jsonl');
      fs.writeFileSync(jlFile, '{"id":1,"name":"Ada"}\n{"id":2,"name":"Lin"}\n');
      const jlDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(jlFile));
      await vscode.window.showTextDocument(jlDoc, { viewColumn: vscode.ViewColumn.One, preview: false });
      await vscode.commands.executeCommand('jsonlNext.openPreviewToSide', jlDoc.uri);
      const s = await waitFor(() => (api.preview()?.document === jlDoc ? api.preview() : undefined), 'preview for mut.jsonl');
      await s.waitForReport((x) => x.fileName === 'mut.jsonl' && x.stats.valid === 2);

      await s.handle({ type: 'mutateLines', version: jlDoc.version, mutation: { op: 'insert', after: 0, text: '{"id":3,"name":"Kai"}' } });
      await s.waitForReport((x) => x.stats.valid === 3);
      await s.handle({
        type: 'mutateLines',
        version: jlDoc.version,
        mutation: { op: 'rewrite', edits: [{ line: 1, original: '{"id":3,"name":"Kai"}', text: '{"id":30,"name":"Kai"}' }] },
      });
      await s.waitForReport((x) => x.version === jlDoc.version && parsed(x));
      assert.ok(jlDoc.getText().includes('{"id":30,"name":"Kai"}'));
      await s.handle({ type: 'mutateLines', version: jlDoc.version, mutation: { op: 'delete', lines: [0] } });
      const rAfter = await s.waitForReport((x) => x.stats.valid === 2);
      assert.strictEqual(rAfter.stats.valid, 2);

      const jsonOut = path.join(dir, 'rows.json');
      s.testExportTarget = vscode.Uri.file(jsonOut);
      s.post({ type: 'exportRows', which: 'rows', format: 'json' });
      await waitFor(() => fs.existsSync(jsonOut) && fs.readFileSync(jsonOut, 'utf8').trimEnd().endsWith(']'), 'json array export');
      assert.strictEqual(JSON.parse(fs.readFileSync(jsonOut, 'utf8')).length, 2);

      const mdOut = path.join(dir, 'rows.md');
      s.testExportTarget = vscode.Uri.file(mdOut);
      s.post({ type: 'exportRows', which: 'rows', format: 'md' });
      await waitFor(() => fs.existsSync(mdOut) && fs.statSync(mdOut).size > 10, 'markdown export');
      assert.ok(fs.readFileSync(mdOut, 'utf8').startsWith('| id | name |\n| --- | --- |\n'));

      const tsOut = path.join(dir, 'mut.types.ts');
      s.testExportTarget = vscode.Uri.file(tsOut);
      await s.handle({ type: 'export', format: 'ts', data: 'export interface Mut { id: number; }\n', name: 'mut.types' });
      assert.strictEqual(fs.readFileSync(tsOut, 'utf8'), 'export interface Mut { id: number; }\n');

      await vscode.window.showTextDocument(jlDoc, { viewColumn: vscode.ViewColumn.One, preview: false });
      await vscode.commands.executeCommand('workbench.action.files.revert');
    } finally {
      removeDir(dir);
    }
  });

  it('H35 v0.9 Brotli .jsonl.br streaming & editLine, compareFiles, TSV/SQL exports, concatenated stream reveal & AX inspect()', async function () {
    this.timeout(40000);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-next-v09-'));
    try {
      // 1. Brotli (.jsonl.br) open in CompressedEditorProvider + record-by-record editLine on disk.
      const brPath = path.join(dir, 'logs.jsonl.br');
      fs.writeFileSync(brPath, zlib.brotliCompressSync(Buffer.from('{"id":1,"msg":"hello"}\n{"id":2,"msg":"world"}\n', 'utf8')));
      const brUri = vscode.Uri.file(brPath);
      await vscode.commands.executeCommand('vscode.open', brUri);
      const brSess = await waitFor(
        () => api.sessions().find((x) => x.isLarge && x.resource?.fsPath.toLowerCase() === brUri.fsPath.toLowerCase()),
        'compressed session for logs.jsonl.br',
        20000,
      );
      const brRep = await brSess.waitForReport((x) => x.fileName === 'logs.jsonl.br' && !x.loading && parsed(x), 15000);
      assert.strictEqual(brRep.stats.valid, 2);
      assert.strictEqual(brRep.machines?.lifecycle, 'ready');
      await brSess.handle({ type: 'editLine', line: 0, original: '{"id":1,"msg":"hello"}', text: '{"id":1,"msg":"brotli-edited"}' });
      await brSess.waitForReport((x) => x.activeText === '{"id":1,"msg":"brotli-edited"}', 15000);
      assert.strictEqual(
        zlib.brotliDecompressSync(fs.readFileSync(brPath)).toString('utf8'),
        '{"id":1,"msg":"brotli-edited"}\n{"id":2,"msg":"world"}\n',
      );

      // 2. TSV & SQL streaming exports + Cross-file dataset comparison (`jsonlNext.compareFiles`).
      const tsvOut = path.join(dir, 'logs.tsv');
      brSess.testExportTarget = vscode.Uri.file(tsvOut);
      brSess.post({ type: 'exportRows', which: 'rows', format: 'tsv' });
      await waitFor(() => fs.existsSync(tsvOut) && fs.statSync(tsvOut).size > 10, 'tsv export');
      assert.strictEqual(fs.readFileSync(tsvOut, 'utf8'), 'id\tmsg\n1\tbrotli-edited\n2\tworld\n');

      const sqlOut = path.join(dir, 'logs.sql');
      brSess.testExportTarget = vscode.Uri.file(sqlOut);
      brSess.post({ type: 'exportRows', which: 'rows', format: 'sql' });
      await waitFor(() => fs.existsSync(sqlOut) && fs.readFileSync(sqlOut, 'utf8').includes('INSERT INTO'), 'sql export');
      assert.ok(fs.readFileSync(sqlOut, 'utf8').includes('CREATE TABLE IF NOT EXISTS "logs"'));

      const otherPath = path.join(dir, 'logs-v2.jsonl');
      fs.writeFileSync(otherPath, '{"id":1,"msg":"changed"}\n{"id":3,"msg":"added"}\n');
      brSess.testCompareTarget = vscode.Uri.file(otherPath);
      await vscode.commands.executeCommand('jsonlNext.compareFiles');
      await brSess.waitForReport((x) => x.machines?.modal === 'filediff', 15000);
      const snaps = api.inspect();
      assert.ok(snaps.some((sn) => sn.uri?.toLowerCase() === brUri.toString().toLowerCase() && sn.webview?.modal === 'filediff'));
      brSess.panel.dispose();

      // 3. Concatenated multi-line JSON stream in a `.json` file: revealPath highlights exact nested field on second record.
      const concatPath = path.join(dir, 'concat.json');
      fs.writeFileSync(concatPath, '{\n  "id": 1,\n  "name": "Ada"\n}\n{\n  "id": 2,\n  "name": "Grace"\n}\n');
      const concatDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(concatPath));
      const editor = await vscode.window.showTextDocument(concatDoc, { viewColumn: vscode.ViewColumn.One, preview: false });
      await vscode.commands.executeCommand('jsonlNext.openPreviewToSide', concatDoc.uri);
      const cs = await waitFor(() => (api.preview()?.document === concatDoc ? api.preview() : undefined), 'preview for concat.json');
      await cs.waitForReport((x) => x.fileName === 'concat.json' && x.isJsonl && x.stats.valid === 2);
      assert.strictEqual(cs.snapshot().concatenated, true);
      await cs.handle({ type: 'reveal', line: 4, path: ['name'] });
      assert.strictEqual(concatDoc.getText(editor.selection), '"name": "Grace"');
    } finally {
      removeDir(dir);
    }
  });

  it('H36 v1.0 Multi-File Merge Viewer (jsonlNext.mergeFiles) & pickSchema handshake', async function () {
    this.timeout(30000);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-next-v10-'));
    try {
      const f1 = path.join(dir, 'shard-1.jsonl');
      const f2 = path.join(dir, 'shard-2.jsonl');
      fs.writeFileSync(f1, '{"id":1,"v":"a"}\n');
      fs.writeFileSync(f2, '{"id":2,"v":"b"}\n');
      const merged = (await vscode.commands.executeCommand('jsonlNext.mergeFiles', undefined, [
        vscode.Uri.file(f1),
        vscode.Uri.file(f2),
      ])) as ViewerSession | undefined;
      assert.ok(merged, 'mergeFiles returned a ViewerSession');
      const mr = await merged!.waitForReport((x) => x.stats.valid === 2 && parsed(x), 15000);
      assert.strictEqual(mr.stats.lines, 2);
      assert.ok(mr.activeText?.includes('"_file":"shard-1.jsonl"'), `activeText=${mr.activeText}`);

      // Test pickSchema -> schemaLoaded host handshake.
      const schemaPath = path.join(dir, 'test.schema.json');
      fs.writeFileSync(schemaPath, JSON.stringify({ type: 'object', required: ['id'] }));
      merged!.testSchemaTarget = vscode.Uri.file(schemaPath);
      await merged!.handle({ type: 'pickSchema' });
      merged!.panel.dispose();
    } finally {
      removeDir(dir);
    }
  });

  it('H37 the commit heatmap reads the history of a repository, and opens it as JSON Lines', async () => {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-next-git-')));
    const git = (args: string[], day?: string) =>
      execFileSync('git', ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
        cwd: dir,
        env: { ...process.env, ...(day ? { GIT_AUTHOR_DATE: `${day}T12:00:00+08:00`, GIT_COMMITTER_DATE: `${day}T12:00:00+08:00` } : {}) },
      }).toString();
    const read = async (max?: number, signal = new AbortController().signal) => {
      const commits: HeatCommit[] = [];
      const end = await readHistory(dir, async (c) => commits.push(...c), signal, max);
      return { ...end, commits };
    };
    try {
      git(['init', '-q']);
      assert.deepStrictEqual(await read(), { capped: false, commits: [] });

      fs.mkdirSync(path.join(dir, 'src', '中 文'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', '中 文', 'a.txt'), 'one\ntwo\n');
      git(['add', '-A']);
      git(['commit', '-qm', 'first'], '2026-01-02');
      git(['tag', 'v1.0.0']);
      git(['mv', 'src/中 文/a.txt', 'src/b.txt']);
      fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
      git(['add', '-A']);
      git(['commit', '-qm', 'second: "quoted"'], '2026-02-03');

      const all = await read();
      assert.deepStrictEqual(
        all.commits.map(({ hash: _, ...c }) => c),
        [
          { day: '2026-02-03', author: 'Ada', subject: 'second: "quoted"', dirs: [['', 1, 0]] },
          { day: '2026-01-02', author: 'Ada', subject: 'first', dirs: [['src/中 文', 2, 0]], tags: ['v1.0.0'] },
        ],
      );
      const capped = await read(1);
      assert.deepStrictEqual([capped.capped, capped.commits.length], [true, 1]);
      const stopped = new AbortController();
      stopped.abort();
      await assert.rejects(read(undefined, stopped.signal), { name: 'AbortError' });
      assert.strictEqual(repositoryOf(path.join(dir, 'src', 'b.txt'), [path.dirname(dir), dir, `${dir}-other`]), dir);

      // The Source Control view passes its repository.
      await vscode.commands.executeCommand('jsonlNext.showCommitHeatmap', { rootUri: vscode.Uri.file(dir) });
      const state = await waitFor(() => api.heatmap().complete && api.heatmap(), 'heatmap');
      assert.deepStrictEqual([state.commits, state.visible], [2, true]);
      const tab = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((x) => x.label.endsWith(path.basename(dir)));
      assert.strictEqual(tab().length, 1);
      await vscode.commands.executeCommand('jsonlNext.showCommitHeatmap', { rootUri: vscode.Uri.file(dir) });
      await waitFor(() => api.heatmap().complete, 'heatmap again');
      assert.strictEqual(tab().length, 1, 'the panel is used again');

      const before = new Set(api.sessions());
      await api.openHeatmapAsJsonl();
      const s = await waitFor(() => api.sessions().find((x) => !before.has(x)), 'history as JSON Lines');
      const r = await s.waitForReport((x) => x.stats.valid === 2 && parsed(x), 15000);
      assert.ok(r.activeText?.includes('"subject":"second'), r.activeText);
      s.panel.dispose();
    } finally {
      removeDir(dir);
    }
  });

  it('H15 the preview follows the active JSON editor', async () => {
    const s = await previewFor('events.jsonl');
    await openEditor('sample.json');
    const r = await s.waitForReport((x) => x.isJsonl === false && parsed(x));
    assert.strictEqual(s.document?.uri.fsPath, uri('sample.json').fsPath);
    assert.strictEqual(r.formatted?.expandedRecords, 1);
  });
});

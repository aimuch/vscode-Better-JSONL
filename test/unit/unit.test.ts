// Unit and property tests for the pure parts: the text-level JSON helpers (the "lossless"
// promise, F3), the byte store of large files, the lazy document model and the fold rules.
// Run: npm run test:unit
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactText, convertJsonAndJsonl, minifyJson, prettyJson, splitJsonValues } from '../../src/shared/jsonText';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { EncodeError, encodeText } from '../../src/encoding';
import { compare, fileState, LineConflict, mutateFileLines, replaceLine } from '../../src/fileEdit';
import { locatePath, valueSpan } from '../../src/locate';
import { indexItems, ItemStore } from '../../src/webview/items';
import { ByteJsonError, parseJsonBytes } from '../../src/webview/byteJson';
import { diffValues } from '../../src/webview/diff';
import { facetQuery, isUniqueLike, profileFields, rangeClause, sampleIds, suggestGroup, suggestMetric, valueClause } from '../../src/webview/fields';
import { csvField, csvRow, inferSqlColumnTypes, mdDivider, mdRow, sqlCreateTable, sqlInsertBatch, tsvRow } from '../../src/webview/exporter';
import { collectFieldCandidates, getSearchCompletions } from '../../src/webview/autocomplete';
import { detectConversation, renderConversationHtml } from '../../src/webview/chatReader';
import { diffDatasets, parseDatasetRecords } from '../../src/webview/datasetDiff';
import { computePivot, discoverFieldPaths } from '../../src/webview/pivot';
import { analyzeDataQuality } from '../../src/webview/quality';
import { redactJsonLine, redactValue } from '../../src/webview/redact';
import { buildTraceWaterfall, isTraceCandidate } from '../../src/webview/waterfall';
import { DistinctCounter, QuantileSketch } from '../../src/webview/sketch';
import { runSliced } from '../../src/webview/compute';
import { executeSql, isSqlQueryText, parseSql } from '../../src/webview/sql';
import { validateRecordsAgainstSchema } from '../../src/webview/schemaValidate';
import { buildChartSvg } from '../../src/webview/charts';
import { computeCrossTab } from '../../src/webview/pivot';
import { emitDuckDbSnippet, emitGoStruct, emitPolarsSnippet, emitRustSerde } from '../../src/webview/schema';
import { detectImageDataUrl } from '../../src/webview/inspect';
import {
  buildMachineSnapshot,
  deriveDocLifecycle,
  normalizeQuerySyntax,
  OverlayController,
  startExportStream,
  syntaxToFlags,
  toggleQuerySyntax,
} from '../../src/webview/stateMachines';
import { decodeSmartValue, renderMarkdownSafe, resolveAtPathKey, tryUnpackJsonString } from '../../src/webview/inspect';
import { emitJsonSchema, emitPydantic, emitTypeScript, emitZod, inferSchema } from '../../src/webview/schema';
import { buildTimeline, detectTimeColumn } from '../../src/webview/timeline';
import { compactJson, compileJq, compileJsonPath, compileQuery, formatValue, pathOf } from '../../src/webview/query';
import { ByteStore, DocModel, K_ERROR, K_UNKNOWN, K_VALUE, lowerBound, matchesRecord, parseQuery, patchLines, stepIn, TreeSearch } from '../../src/webview/model';
import { buildLines, countLines, lineText } from '../../src/webview/views/lines';
import { childKey, compareNumbers, decodeKey, parseJson, parseNumLiteral, pathToJq, parsePath, RawNum, type JVal } from '../../src/webview/json';
import { isHostShortcut } from '../../src/webview/keys';

/** A small seeded generator, so a failure can be repeated. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

const STRINGS = ['""', '"a"', '"x  y"', '"tab\\tnew\\nline"', '"quote \\" and \\\\ slash"', '"\\u00e9\\ud83d\\ude00"', '"名字 ünï 😀"', '"{[,:]}"', '" lead and trail "'];
const NUMBERS = ['0', '-0', '1', '-12', '1.50', '1e5', '1E-7', '12345678901234567890', '9007199254740993', '0.1000000000000000055', '-1.0e+10'];
const WS = ['', '', ' ', '  ', '\t', '\n', '\r\n', ' \n  '];

/** Random JSON text: odd white space, numbers and escapes that JSON.parse → stringify would change, duplicate keys. */
function randomJson(r: () => number, depth = 0): string {
  const pick = <T>(a: T[]) => a[Math.floor(r() * a.length)];
  const ws = () => pick(WS);
  const kind = depth > 4 ? Math.floor(r() * 4) : Math.floor(r() * 6);
  if (kind === 0) return pick(STRINGS);
  if (kind === 1) return pick(NUMBERS);
  if (kind === 2) return pick(['true', 'false', 'null']);
  if (kind === 3) return r() < 0.5 ? `[${ws()}]` : `{${ws()}}`;
  const n = Math.floor(r() * 4);
  if (kind === 4) {
    const items = Array.from({ length: n }, () => ws() + randomJson(r, depth + 1) + ws());
    return `[${items.join(',')}${n ? '' : ws()}]`;
  }
  const keys = ['"a"', '"b"', '"a"', '"k k"', '"\\u0041"', '""'];
  const members = Array.from({ length: n }, () => `${ws()}${pick(keys)}${ws()}:${ws()}${randomJson(r, depth + 1)}${ws()}`);
  return `{${members.join(',')}${n ? '' : ws()}}`;
}

/** The strings, numbers and literals of JSON text, in order. Lossless formatting never changes them. */
function tokens(src: string): string[] {
  return src.match(/"(?:[^"\\]|\\.)*"|-?\d[\d.eE+-]*|true|false|null|[{}[\],:]/g) ?? [];
}

test('minifyJson and prettyJson never change a token (F3)', () => {
  const r = rng(20260101);
  for (let i = 0; i < 3000; i++) {
    const src = randomJson(r);
    const min = minifyJson(src);
    assert.deepEqual(tokens(min), tokens(src), `tokens of ${JSON.stringify(src)}`);
    assert.deepEqual(JSON.parse(min), JSON.parse(src));
    assert.equal(minifyJson(min), min, 'minify is stable');
    assert.equal(min.replace(/"(?:[^"\\]|\\.)*"/g, '').search(/\s/), -1, `no white space outside strings: ${JSON.stringify(min)}`);
    for (const indent of [1, 2, 4, '\t'] as const) {
      const pretty = prettyJson(src, indent);
      assert.equal(minifyJson(pretty), min, `pretty(${JSON.stringify(indent)}) then minify`);
      assert.deepEqual(tokens(pretty), tokens(src));
    }
  }
});

test('compactText: one value per line again, blank lines stay, an invalid value changes nothing', () => {
  const r = rng(7);
  for (let i = 0; i < 300; i++) {
    const values = Array.from({ length: 1 + Math.floor(r() * 6) }, () => randomJson(r));
    // Records, some of them pretty-printed over several lines, with blank lines between some.
    const lines: string[] = [];
    const want: string[] = [];
    for (const v of values) {
      if (r() < 0.3) {
        lines.push('');
        want.push('');
      }
      lines.push(r() < 0.5 ? prettyJson(v, 2) : minifyJson(v));
      want.push(minifyJson(v));
    }
    const res = compactText(lines.join('\n'));
    assert.ok(res.ok, lines.join('\n'));
    assert.equal(res.ok && res.text, want.join('\n'));
    assert.equal(res.ok && res.count, values.length);
  }
  const bad = compactText('{"a":1}\n{\n  "b": \n}\n');
  assert.deepEqual(bad.ok ? null : bad.line, 2);
  assert.equal(compactText('{"a":1}\r\n\r\n[1,\r\n 2]\r\n', '\r\n').ok && (compactText('{"a":1}\r\n\r\n[1,\r\n 2]\r\n', '\r\n') as { text: string }).text, '{"a":1}\r\n\r\n[1,2]');
  assert.deepEqual(splitJsonValues('1 "a" {"x":[1]}[2]').length, 4);
});

const encode = (s: string) => new TextEncoder().encode(s);

function storeOf(text: string, r: () => number, maxChunk: number): ByteStore {
  const bytes = encode(text);
  const store = new ByteStore();
  let p = 0;
  while (p < bytes.length) {
    const n = 1 + Math.floor(r() * maxChunk);
    store.append(bytes.slice(p, p + n), p + n >= bytes.length);
    p += n;
  }
  if (!bytes.length) store.append(new Uint8Array(0), true);
  return store;
}

test('ByteStore: lines match the text for any chunk size (BOM, CRLF, multi-byte characters, no last line feed)', () => {
  const r = rng(99);
  const pieces = ['', ' ', '{"a":1}', '{"名字":"ünï 😀"}', 'x'.repeat(300), '   \t ', '[1,2,3]', '"é"'];
  for (let i = 0; i < 400; i++) {
    const lines = Array.from({ length: Math.floor(r() * 12) }, () => pieces[Math.floor(r() * pieces.length)]);
    const eol = r() < 0.5 ? '\n' : '\r\n';
    const bom = r() < 0.3 ? '﻿' : '';
    const endsWithEol = r() < 0.6;
    const text = bom + lines.join(eol) + (endsWithEol && lines.length ? eol : '');
    const store = storeOf(text, r, 1 + Math.floor(r() * 40));
    // The same rule as the text path: split at line feeds; a last empty piece is not a line.
    const want = lines.slice();
    if (!endsWithEol && want.length && want[want.length - 1] === '') want.pop();
    assert.equal(store.count, want.length, JSON.stringify(text));
    for (let k = 0; k < want.length; k++) {
      assert.equal(store.text(k), want[k], `line ${k} of ${JSON.stringify(text)}`);
      assert.equal(store.blank(k), !/\S/.test(want[k]));
      assert.equal(store.head(k, 5), want[k].slice(0, 5), `head of line ${k} of ${JSON.stringify(text)}`);
    }
  }
});

test('ByteStore: lines are complete only up to the last line feed while the file loads', () => {
  const store = new ByteStore();
  store.append(encode('{"a":1}\n{"b"'), false);
  assert.equal(store.count, 1);
  store.append(encode(':2}'), false);
  assert.equal(store.count, 1);
  store.append(encode('\n{"c":3}'), true);
  assert.equal(store.count, 3);
  assert.deepEqual([store.text(0), store.text(1), store.text(2)], ['{"a":1}', '{"b":2}', '{"c":3}']);
  assert.equal(store.firstLine(100), '{"a":1}');
  assert.equal(store.hasMoreThanOneLine(), true);
  assert.equal(store.takeText(), '{"a":1}\n{"b":2}\n{"c":3}');
});

test('DocModel: nothing is parsed until it is needed; the scan gives counts and columns in file order', () => {
  const m = new DocModel('{"b":1,"a":2}\n\n{"bad": }\n{"c":3,"a":4}\n[1]\n', true);
  assert.equal(m.count, 5);
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => m.kind(i)), [K_UNKNOWN, K_UNKNOWN, K_UNKNOWN, K_UNKNOWN, K_UNKNOWN]);
  assert.equal(m.get(3).kind, 'value');
  assert.deepEqual([m.kind(2), m.kind(3), m.valid, m.complete], [K_UNKNOWN, K_VALUE, 1, false]);
  assert.deepEqual(m.columns, ['c', 'a'], 'columns found so far');
  assert.equal(m.parseSome(1000), true);
  assert.deepEqual([m.valid, m.errors, m.blank, m.parsed, m.complete], [3, 1, 1, 5, true]);
  assert.deepEqual(m.columns, ['b', 'a', 'c'], 'file order after the scan');
  assert.deepEqual([m.kind(2), m.hasNonObject, m.errorRecords()], [K_ERROR, true, [2]]);
});

test('DocModel on bytes gives the same result as on text', () => {
  const r = rng(5);
  const lines = Array.from({ length: 500 }, (_, i) => (i % 50 === 7 ? '{"bad"' : i % 60 === 9 ? '' : `{"id":${i},"名":"v${i}","n":9007199254740993}`));
  const text = lines.join('\n') + '\n';
  const a = new DocModel(text, true);
  const b = new DocModel(storeOf(text, r, 300), true);
  a.parseSome(1000);
  b.parseSome(1000);
  assert.deepEqual([b.count, b.valid, b.errors, b.blank, b.columns], [a.count, a.valid, a.errors, a.blank, a.columns]);
  assert.deepEqual(b.get(123), a.get(123));
  assert.equal(b.large && !b.keepsAll, true);
});

test('DocModel.adopt: records that did not change keep their place in the new document', () => {
  const r = rng(11);
  for (let i = 0; i < 300; i++) {
    const old = Array.from({ length: 5 + Math.floor(r() * 30) }, (_, k) => (r() < 0.1 ? '{"bad"' : r() < 0.1 ? '' : `{"k":${k},"r":${Math.floor(r() * 1e6)}}`));
    // The last two lines are never edited, and the last one is not blank (a last blank line is not a record).
    old.push('{"k":"before-end"}', '{"k":"end"}');
    const next = old.slice();
    const at = Math.floor(r() * (old.length - 3));
    const kind = Math.floor(r() * 3);
    if (kind === 0) next.splice(at, 0, '{"new":true}', '{"new":2}');
    else if (kind === 1) next.splice(at, 1 + Math.floor(r() * 2));
    else next[at] = '{"changed":1}';
    const a = new DocModel(old.join('\n'), true);
    a.parseSome(1000);
    const b = new DocModel(next.join('\n'), true);
    const map = b.adopt(a);
    for (let k = 0; k < old.length; k++) {
      const to = map(k);
      if (to >= 0) assert.equal(next[to], old[k], `record ${k} -> ${to}`);
    }
    // Unique lines: every record outside the edit keeps a place.
    const kept = old.filter((_, k) => map(k) >= 0).length;
    assert.ok(kept >= old.length - (kind === 0 ? 0 : 2), `kept ${kept} of ${old.length}`);
    b.parseSome(1000);
    const fresh = new DocModel(next.join('\n'), true);
    fresh.parseSome(1000);
    assert.deepEqual([b.valid, b.errors, b.blank, b.columns], [fresh.valid, fresh.errors, fresh.blank, fresh.columns]);
  }
});

function randomValue(r: () => number, depth = 0): JVal {
  const k = depth > 3 ? Math.floor(r() * 3) : Math.floor(r() * 5);
  if (k === 0) return Math.floor(r() * 100);
  if (k === 1) return 's' + Math.floor(r() * 100);
  if (k === 2) return r() < 0.5 ? [] : {};
  const n = Math.floor(r() * 4);
  if (k === 3) return Array.from({ length: n }, () => randomValue(r, depth + 1));
  const o: { [k: string]: JVal } = {};
  for (let i = 0; i < n; i++) o['k' + i] = randomValue(r, depth + 1);
  return o;
}

test('folds: countLines equals the number of built lines, for any toggles and fold depth', () => {
  const r = rng(3);
  for (let i = 0; i < 1500; i++) {
    const v = randomValue(r);
    const all = buildLines(v, new Set());
    const paths = all.filter((l) => l.kind === 'open').map((l) => l.path);
    const toggles = new Set(paths.filter(() => r() < 0.3));
    for (const depth of [Infinity, 1, 2]) {
      const lines = buildLines(v, toggles, depth);
      assert.equal(countLines(v, toggles, depth), lines.length);
    }
    // Depth 1 with no toggles: the root is open and every container below it is one folded line.
    const top = buildLines(v, new Set(), 1);
    assert.ok(top.every((l) => l.d <= 1 && (l.d === 0 || l.kind !== 'open')));
  }
  // A toggle below the fold depth opens that container; its own children stay folded.
  const doc: JVal = { rows: [{ a: [1] }, { a: [2] }] };
  const rows = childKey('', 'rows');
  assert.equal(buildLines(doc, new Set(), 1).length, 3);
  assert.equal(buildLines(doc, new Set([rows]), 1).length, 6);
});

test('path keys: every path has its own key, also for keys with control characters (F17)', () => {
  const odd = ['a', 'a.b', '', '0', '\u001f', '\u001e1', 'a\u001fb', '\u001d', '\u001d_', 'say "hi"'];
  const paths: (string | number)[][] = [[]];
  for (const a of odd) {
    paths.push([a], [0, a], [a, 1]);
    for (const b of odd) paths.push([a, b]);
  }
  const keys = new Set<string>();
  for (const p of paths) {
    const key = p.reduce<string>((k, seg) => childKey(k, seg), '');
    assert.deepEqual(decodeKey(key), p);
    keys.add(key);
  }
  assert.equal(keys.size, paths.length);
});

test('stepIn: the next and the previous match, going round at the ends', () => {
  const ms = [3, 8, 9, 20];
  assert.deepEqual([0, 3, 4, 8, 19, 20, 99].map((from) => stepIn(ms, from, 1)), [3, 8, 8, 9, 20, 3, 3]);
  assert.deepEqual([0, 3, 4, 8, 19, 20, 99].map((from) => stepIn(ms, from, -1)), [20, 20, 3, 3, 9, 9, 20]);
  assert.deepEqual([lowerBound(ms, -1), lowerBound(ms, 8), lowerBound(ms, 21), lowerBound([], 1)], [0, 1, 4, 0]);
  assert.equal(stepIn([5], 5, 1), 5);
});

test('TreeSearch finds what a search over the fully open lines finds, in the same order, also in slices', () => {
  const r = rng(42);
  for (let i = 0; i < 800; i++) {
    const v = randomValue(r);
    const q = ['s1', 'k0', '"k1": ', '7', '{', '[]', '"k2": s'][Math.floor(r() * 7)];
    const want = buildLines(v, new Set())
      .filter((l) => l.kind !== 'close' && lineText(l).toLowerCase().includes(q))
      .map((l) => l.path);
    const all = new TreeSearch(v, q, 1e9);
    assert.equal(all.step(Infinity), true);
    assert.deepEqual(all.matches, want, `query ${q} in ${JSON.stringify(v)}`);
    const sliced = new TreeSearch(v, q, 1e9);
    let turns = 0;
    while (!sliced.step(0) && turns++ < 1e6);
    assert.deepEqual(sliced.matches, want);
    assert.equal(sliced.capped, false);
  }
  const many = new TreeSearch(Array.from({ length: 5000 }, (_, i) => ({ id: i })), 'id', 100);
  many.step(Infinity);
  assert.deepEqual([many.matches.length, many.capped, many.done], [100, true, true]);
  assert.deepEqual(decodeKey(many.matches[99]), [99, 'id']);
});

test('parseJson keeps numbers that a JavaScript number cannot hold (F2)', () => {
  const big = (v: JVal | undefined) => (v instanceof RawNum ? v.src : v);
  assert.equal(big(parseJson('12345678901234567890')), '12345678901234567890');
  assert.deepEqual((parseJson('[1,12345678901234567890, -9007199254740993]') as JVal[]).map(big), [1, '12345678901234567890', '-9007199254740993']);
  assert.equal(big((parseJson('{"a":9007199254740993}') as { a: JVal }).a), '9007199254740993');
  assert.equal(big((parseJson('{"a":\n\t9007199254740993}') as { a: JVal }).a), '9007199254740993');
  assert.equal(big(parseJson('0.1234567890123456789')), '0.1234567890123456789');
  // Digits inside a string are text: nothing to keep, and the fast parse is used.
  assert.deepEqual(parseJson('{"ts":"20260101000000000123","n":5}'), { ts: '20260101000000000123', n: 5 });
});

test('locatePath: with the same key twice, the last one is found (the value JSON.parse keeps)', () => {
  const text = '{"a":1,"b":{"x":1},"a":2,"b":{"x":[10,20]}}';
  const at = (path: (string | number)[]) => {
    const span = locatePath(text, path);
    return span && text.slice(span.offset, span.offset + span.length);
  };
  assert.equal(at(['a']), '"a":2');
  assert.equal(at(['b', 'x', 1]), '20');
  assert.equal(at(['b', 'x']), '"x":[10,20]');
  assert.equal(at([]), text);
  assert.equal(at(['missing']), undefined);
  assert.equal(at(['a', 0]), undefined);
});

test('patchLines: changes applied to the lines give the lines of the changed text, and its size', () => {
  const r = rng(77);
  const pick = <T>(a: T[]) => a[Math.floor(r() * a.length)];
  // No characters outside the BMP here: a random range could cut one in two halves.
  const words = ['', 'a', '{"k":1}', '名字', 'ünï', 'x y', '[1,2]'];
  for (let i = 0; i < 2000; i++) {
    const eol = r() < 0.5 ? '\n' : '\r\n';
    let text = Array.from({ length: Math.floor(r() * 6) }, () => pick(words)).join(eol) + (r() < 0.5 ? eol : '');
    const lines = text.split(/\r\n|\r|\n/);
    const changes = [];
    let chars = text.length;
    let bytes = new TextEncoder().encode(text).length;
    const want = { chars: 0, bytes: 0 };
    for (let k = 0; k < 1 + Math.floor(r() * 3); k++) {
      // A range in the text as it is now, by offsets and by line and character.
      const now = text.split(/\r\n|\r|\n/);
      const sl = Math.floor(r() * now.length);
      const el = Math.min(now.length - 1, sl + Math.floor(r() * 3));
      const sc = Math.floor(r() * (now[sl].length + 1));
      const ec = sl === el ? sc + Math.floor(r() * (now[el].length - sc + 1)) : Math.floor(r() * (now[el].length + 1));
      const offset = (line: number, ch: number) => now.slice(0, line).reduce((n, l) => n + l.length + eol.length, 0) + ch;
      // The new text may use another line end: the editor stores it as the document's own.
      const typed = Array.from({ length: Math.floor(r() * 3) }, () => pick(words)).join(pick(['\n', '\r\n', '\r']));
      text = text.slice(0, offset(sl, sc)) + typed.replace(/\r\n|\r|\n/g, eol) + text.slice(offset(el, ec));
      changes.push({ sl, sc, el, ec, text: typed });
    }
    want.chars = text.length - chars;
    want.bytes = new TextEncoder().encode(text).length - bytes;
    const grown = patchLines(lines, changes, eol.length);
    assert.deepEqual(lines, text.split(/\r\n|\r|\n/), `changes ${JSON.stringify(changes)}`);
    assert.deepEqual(grown, want);
  }
  const emoji = ['a😀b'];
  assert.deepEqual(patchLines(emoji, [{ sl: 0, sc: 1, el: 0, ec: 3, text: '😀😀' }], 1), { chars: 2, bytes: 4 });
  assert.deepEqual(emoji, ['a😀😀b']);
  // A change that does not fit: the caller asks for the whole text.
  assert.equal(patchLines(['a', 'b'], [{ sl: 2, sc: 0, el: 2, ec: 0, text: 'x' }], 1), undefined);
  assert.equal(patchLines(['a', 'b'], [{ sl: 0, sc: 5, el: 0, ec: 5, text: 'x' }], 1), undefined);
  assert.equal(patchLines(['abc'], [{ sl: 0, sc: 2, el: 0, ec: 1, text: '' }], 1), undefined);
});

test('DocModel from records gives the same document as from the text', () => {
  const text = '{"a":1}\r\n\r\n{"bad"\r\n{"b":2}\r\n';
  const a = new DocModel(text, true);
  const lines = a.editorLines() as string[];
  assert.deepEqual(lines, ['{"a":1}', '', '{"bad"', '{"b":2}', '']);
  const b = new DocModel(lines.slice(0, -1), true, text.length, true);
  a.parseSome(1000);
  b.parseSome(1000);
  assert.deepEqual([b.count, b.valid, b.errors, b.blank, b.columns, b.bytes], [a.count, a.valid, a.errors, a.blank, a.columns, a.bytes]);
  assert.deepEqual(b.editorLines(), lines);
  // A carriage return alone ends a line, as in the text editor.
  assert.equal(new DocModel('{"a":1}\r{"b":2}', true).count, 2);
});

const DOC = parseJson(`{"store":{"book":[
  {"category":"reference","author":"Nigel Rees","title":"Sayings of the Century","price":8.95},
  {"category":"fiction","author":"Evelyn Waugh","title":"Sword of Honour","price":12.99},
  {"category":"fiction","author":"Herman Melville","title":"Moby Dick","isbn":"0-553-21311-3","price":8.99},
  {"category":"fiction","author":"J. R. R. Tolkien","title":"The Lord of the Rings","isbn":"0-395-19395-8","price":22.99}],
  "bicycle":{"color":"red","price":399}},"big":12345678901234567890,"a.b":{"c d":[1,2,3]}}`);

const values = (src: string, doc: JVal = DOC) => compileJsonPath(src).run(doc).outs.map((o) => compactJson(o.v));
const paths = (src: string, doc: JVal = DOC) => compileJsonPath(src).run(doc).outs.map((o) => JSON.stringify(pathOf(o.p ?? null)));
const jq = (src: string, doc: JVal = DOC) => compileJq(src).run(doc).outs.map((o) => compactJson(o.v));

test('JSONPath (RFC 9535): names, wildcards, descendants, indexes, slices, unions', () => {
  assert.deepEqual(values('$.store.book[*].author'), ['"Nigel Rees"', '"Evelyn Waugh"', '"Herman Melville"', '"J. R. R. Tolkien"']);
  assert.deepEqual(values('$..author').length, 4);
  assert.deepEqual(values('$.store.*').length, 2);
  assert.deepEqual(values('$..price'), ['8.95', '12.99', '8.99', '22.99', '399']);
  assert.deepEqual(values('$..book[2].title'), ['"Moby Dick"']);
  assert.deepEqual(values('$..book[-1].title'), ['"The Lord of the Rings"']);
  assert.deepEqual(values('$..book[0,1].price'), ['8.95', '12.99']);
  assert.deepEqual(values('$..book[:2].price'), ['8.95', '12.99']);
  assert.deepEqual(values('$..book[::-2].price'), ['22.99', '12.99']);
  assert.deepEqual(values("$['a.b']['c d'][1:]"), ['2', '3']);
  assert.deepEqual(values('$.big'), ['12345678901234567890'], 'a big integer keeps its text');
  assert.deepEqual(paths('$..book[?@.isbn].title'), ['["store","book",2,"title"]', '["store","book",3,"title"]']);
});

test('JSONPath filters: comparisons, logic, functions, the legacy ?( ) form', () => {
  assert.deepEqual(values('$..book[?@.price < 10].title'), ['"Sayings of the Century"', '"Moby Dick"']);
  assert.deepEqual(values('$..book[?(@.price < 10 && @.category == "fiction")].title'), ['"Moby Dick"']);
  assert.deepEqual(values("$..book[?@.category != 'fiction' || @.price > 20].title"), ['"Sayings of the Century"', '"The Lord of the Rings"']);
  assert.deepEqual(values('$..book[?!@.isbn].price'), ['8.95', '12.99']);
  assert.deepEqual(values('$..book[?length(@.title) > 15].price'), ['8.95', '22.99']);
  assert.deepEqual(values("$..book[?match(@.author, 'J.*')].price"), ['22.99']);
  assert.deepEqual(values("$..book[?search(@.title, 'of')].price"), ['8.95', '12.99', '22.99']);
  assert.deepEqual(paths('$.store[?count(@.*) > 2]'), ['["store","book"]'], 'book has 4 members, bicycle 2');
  assert.deepEqual(values('$..book[?@.price == $.store.book[0].price].title'), ['"Sayings of the Century"']);
  // A JSON Lines record is the root; "$[?…]" tests the record itself.
  const p = compileJsonPath('$[?@.level == "warn"]');
  assert.equal(p.matches({ level: 'warn' }), true);
  assert.equal(p.matches({ level: 'info' }), false);
  assert.equal(compileJsonPath('$.user.name').matches({ user: { name: null } }), true, 'existence, even of null');
  assert.throws(() => compileJsonPath('$..book[?@.price <]'), /column/);
  assert.throws(() => compileJsonPath('$.a b'), /unexpected/);
});

test('jq: paths, pipes, select, comparisons, arithmetic, builtins', () => {
  assert.deepEqual(jq('.store.book[] | select(.price > 10) | .title'), ['"Sword of Honour"', '"The Lord of the Rings"']);
  assert.deepEqual(jq('.store.book | map(.price) | add'), ['53.92']);
  assert.deepEqual(jq('[.store.book[].category] | unique'), ['["fiction","reference"]']);
  assert.deepEqual(jq('.store.book | length'), ['4']);
  assert.deepEqual(jq('.store.bicycle | keys'), ['["color","price"]']);
  assert.deepEqual(jq('.store.book[0] | has("isbn"), has("title")'), ['false', 'true']);
  assert.deepEqual(jq('.store.book[] | select(.author | test("^j"; "i")) | .price'), ['22.99']);
  assert.deepEqual(jq('.store.book[1:3] | map(.title)'), ['["Sword of Honour","Moby Dick"]']);
  assert.deepEqual(jq('.store.book[-1].title | ascii_downcase'), ['"the lord of the rings"']);
  assert.deepEqual(jq('.missing.deeper'), ['null'], '.a on null is null');
  assert.deepEqual(jq('.missing // "default"'), ['"default"']);
  assert.deepEqual(jq('if .big then "yes" else "no" end'), ['"yes"']);
  assert.deepEqual(jq('.big'), ['12345678901234567890']);
  assert.deepEqual(jq('[..|numbers] | length'), ['9']);
  assert.deepEqual(jq('{t: .store.bicycle.color, p: .store.bicycle.price}'), ['{"t":"red","p":399}']);
  assert.deepEqual(jq('.store.book | sort_by(.price) | first.title'), ['"Sayings of the Century"']);
  assert.deepEqual(jq('[.store.book[] | .price] | min, max'), ['8.95', '22.99']);
  assert.deepEqual(jq('"a,b" / ","'), ['["a","b"]']);
  assert.deepEqual(jq('[paths] | length'), [String(jq('[..] | length').map(Number)[0] - 1)]);
  assert.deepEqual(jq('path(.store.book[0].title)'), ['["store","book",0,"title"]']);
  assert.deepEqual(jq('.store.book[0] | to_entries[0]'), ['{"key":"category","value":"reference"}']);
  assert.deepEqual(jq('.store.book[] | .title | select(contains("of"))'), ['"Sayings of the Century"', '"Sword of Honour"', '"The Lord of the Rings"']);
  assert.deepEqual(jq('[limit(2; .store.book[])] | length'), ['2']);
  assert.deepEqual(jq('[range(3)]'), ['[0,1,2]']);
  // Results keep their place in the document.
  const outs = compileJq('.store.book[] | select(.price > 20)').run(DOC).outs;
  assert.deepEqual(outs.map((o) => pathOf(o.p ?? null)), [['store', 'book', 3]]);
  assert.equal(compileJq('.price > 10').run({ price: 12 }).outs[0].p, undefined, 'a computed value has no place');
});

test('jq: errors, the ? operator, and record matching', () => {
  assert.throws(() => compileJq('.store.book[0].title.x').run(DOC), /cannot index string/);
  assert.deepEqual(jq('[.store.book[].title.x?]'), ['[]']);
  assert.throws(() => compileJq('.a |'), /ends too soon/);
  assert.throws(() => compileJq('$x'), /\$x is not defined/);
  assert.deepEqual(compileQuery('import "a" as a; .').needs, ['jq:a'], 'a module is read first');
  assert.throws(() => compileJq('nosuch(1)'), /unknown function nosuch\/1/);
  const p = compileJq('.level == "warn" and .ms > 100');
  assert.deepEqual([p.matches({ level: 'warn', ms: 200 }), p.matches({ level: 'warn', ms: 50 }), p.matches('text')], [true, false, false]);
  assert.equal(compileJq('select(.user.name | startswith("A"))').matches({ user: { name: 'Ada' } }), true);
  assert.equal(compileJq('select(.tags | index("x"))').matches({ tags: ['a', 'x'] }), true);
  assert.equal(compileJq('select(.tags | index("x"))').matches({ tags: ['a', 'b'] }), false);
  assert.throws(() => compileJq('.tags | nosuch("x")'), /unknown function nosuch\/1/, 'an unknown function is an error before the search runs');
});

test('compileQuery: what is a query, and what is text', () => {
  assert.equal(compileQuery('timeout').program, undefined);
  assert.equal(compileQuery('length of stay').program, undefined, 'a word that is also a function is text');
  assert.equal(compileQuery('.level == "warn"').program?.kind, 'jq');
  assert.equal(compileQuery('select(.a)').program?.kind, 'jq');
  assert.equal(compileQuery('$..name').program?.kind, 'jsonpath');
  assert.match(compileQuery('.a ==').error ?? '', /^jq: /);
  assert.match(compileQuery('$[?').error ?? '', /^JSONPath: /);
});

/** The bytes of `text`, cut at random places (also inside multi-byte characters and escapes). */
function pieces(text: string, r: () => number, max: number): Uint8Array[] {
  const bytes = encode(text);
  const out: Uint8Array[] = [];
  for (let p = 0; p < bytes.length; ) {
    const n = 1 + Math.floor(r() * max);
    out.push(bytes.slice(p, p + n));
    p += n;
  }
  return out;
}

test('parseJsonBytes gives what JSON.parse gives, for any cuts between pieces', () => {
  const r = rng(2024);
  for (let i = 0; i < 2000; i++) {
    const text = randomJson(r);
    const want = parseJson(text);
    for (const max of [1, 3, 64, 100000]) assert.deepEqual(parseJsonBytes(pieces(text, r, max)), want, `${JSON.stringify(text)} in pieces of up to ${max}`);
  }
  // Long strings, escapes and non-ASCII across pieces; a byte order mark; a key named __proto__.
  const long = JSON.stringify({ s: 'é😀名'.repeat(500) + '\\n"x"', ['__proto__']: { a: 1 } });
  const got = parseJsonBytes([new Uint8Array([0xef, 0xbb, 0xbf]), ...pieces(long, r, 7)]) as { s: string; __proto__: unknown };
  assert.equal(got.s, JSON.parse(long).s);
  assert.deepEqual(Object.getOwnPropertyDescriptor(got, '__proto__')?.value, { a: 1 });
  assert.equal(Object.getPrototypeOf(got), Object.prototype);
  // Deep nesting does not overflow the call stack.
  const deep = '['.repeat(100000) + ']'.repeat(100000);
  let v = parseJsonBytes([encode(deep)]) as unknown[];
  for (let d = 1; d < 100000; d++) v = v[0] as unknown[];
  assert.deepEqual(v, []);
  for (const bad of ['{"a":}', '[1,]', '{"a" 1}', 'tru', '"open', '01', '[1] x', '']) {
    assert.throws(() => parseJsonBytes([encode(bad)]), ByteJsonError, bad);
  }
});

test('diffValues: added, removed and changed members, in document order', () => {
  const a = { id: 1, user: { name: 'Ada', roles: ['a', 'b'] }, gone: true, big: parseJson('12345678901234567890') as JVal };
  const b = { id: 2, user: { name: 'Ada', roles: ['a'], age: 3 }, big: parseJson('12345678901234567890') as JVal, tags: [] };
  const { rows, more } = diffValues(a, b);
  assert.equal(more, false);
  assert.deepEqual(
    rows.map((d) => [d.kind, d.path.join('.')]),
    [
      ['changed', 'id'],
      ['removed', 'user.roles.1'],
      ['added', 'user.age'],
      ['removed', 'gone'],
      ['added', 'tags'],
    ],
  );
  assert.deepEqual(diffValues({ a: [1] }, { a: { 0: 1 } }).rows.map((d) => d.kind), ['changed'], 'array to object is one change');
  assert.deepEqual(diffValues(a, a).rows, []);
  assert.equal(diffValues(Array.from({ length: 50 }, (_, i) => i), [], 10).more, true);
});

test('CSV fields are quoted only when they must be', () => {
  assert.equal(csvRow(['a', 'b c', '', 'x,y', 'say "hi"', 'two\nlines', ' pad', '名字']), 'a,b c,,"x,y","say ""hi""","two\nlines"," pad",名字');
  assert.equal(csvField('plain'), 'plain');
});

test('valueSpan: the value only, without its key; the last of two equal keys', () => {
  const line = '{"a":1,"u":{"n":"Ada","n":"Lin"},"t":[1, 2]}';
  const at = (path: (string | number)[]) => {
    const s = valueSpan(line, path);
    return s && line.slice(s.offset, s.offset + s.length);
  };
  assert.deepEqual([at(['a']), at(['u', 'n']), at(['t', 1]), at(['x'])], ['1', '"Lin"', '2', undefined]);
});

test('a large file: an edited line, and bytes added at the end', () => {
  const r = rng(8);
  const text = '{"a":1}\n{"bad"\n{"c":3';
  const store = new ByteStore();
  for (const p of pieces(text, r, 4)) store.append(p, false);
  store.append(new Uint8Array(0), true);
  const m = new DocModel(store, true);
  m.parseSome(1000);
  assert.deepEqual([m.count, m.valid, m.errors, store.openEnd], [3, 1, 2, true]);
  // The invalid line is fixed (as the host wrote it on disk).
  m.replaceLine(1, '{"b":2,"名":"ü"}');
  m.parseSome(1000);
  assert.deepEqual([m.valid, m.errors, m.line(1), m.bytes], [2, 1, '{"b":2,"名":"ü"}', text.length + encode('{"b":2,"名":"ü"}').length - '{"bad"'.length]);
  // The last line had no line end: new bytes go on with it, then new lines follow.
  m.append(encode(',"d":4}\n{"e":5}\n'));
  m.parseSome(1000);
  assert.deepEqual([m.count, m.valid, m.errors, m.line(2), m.line(3)], [4, 4, 0, '{"c":3,"d":4}', '{"e":5}']);
  assert.deepEqual(m.columns, ['a', 'b', '名', 'c', 'd', 'e']);
});

test('DocModel.fromValue: one JSON value parsed from bytes', () => {
  const m = DocModel.fromValue({ rows: [1, 2] }, 1234);
  assert.deepEqual([m.isJsonl, m.count, m.valid, m.blank, m.bytes, m.complete], [false, 1, 1, 0, 1234, true]);
  assert.deepEqual(m.value(0), { rows: [1, 2] });
});

test('jq: variables, destructuring, def, reduce, foreach, assignment, try/catch, label/break', () => {
  const one = (src: string, doc: JVal = DOC) => jq(src, doc);
  // Variables and patterns.
  assert.deepEqual(one('.store.bicycle.price as $p | .store.book[] | select(.price * 40 > $p) | .title'), ['"Sword of Honour"', '"The Lord of the Rings"']);
  assert.deepEqual(one('[1, [2, 3]] as [$a, [$b, $c]] | $a + $b + $c'), ['6']);
  assert.deepEqual(one('{"a": 1, "b": {"c": 2}} as {a: $x, $b, b: {c: $y}} | [$x, $b, $y]'), ['[1,{"c":2},2]']);
  assert.deepEqual(one('1 as $x | {$x, y: 2}'), ['{"x":1,"y":2}']);
  assert.deepEqual(one('$ENV | type'), ['"object"']);
  // def: filter and $value parameters, recursion, closures over the caller's scope.
  assert.deepEqual(one('def inc(f): f + 1; [.store.book[].price | inc(.)] | length'), ['4']);
  assert.deepEqual(one('def fac: if . <= 1 then 1 else . * (. - 1 | fac) end; 5 | fac'), ['120']);
  assert.deepEqual(one('def add2($a; $b): $a + $b; add2(1; 2, 3)'), ['3', '4']);
  assert.deepEqual(one('10 as $k | def addk(f): f + $k; 1 | addk(.)'), ['11']);
  assert.deepEqual(one('def f: def g: 3; g * 2; f'), ['6']);
  // reduce and foreach.
  assert.deepEqual(one('reduce .store.book[] as $b (0; . + $b.price)'), ['53.92']);
  assert.deepEqual(one('reduce range(5) as $i ([]; . + [$i * $i])'), ['[0,1,4,9,16]']);
  assert.deepEqual(one('[foreach (1, 2, 3) as $x (0; . + $x)]'), ['[1,3,6]']);
  assert.deepEqual(one('[foreach (1, 2, 3) as $x (0; . + $x; [$x, .])]'), ['[[1,1],[2,3],[3,6]]']);
  // Assignment (the value is changed in a copy; the document stays as it is).
  assert.deepEqual(one('.a.b = 1', {}), ['{"a":{"b":1}}']);
  assert.deepEqual(one('.store.book[].price |= . * 2 | [.store.book[].price]'), ['[17.9,25.98,17.98,45.98]']);
  assert.deepEqual(one('.n += 1 | .n', { n: 1 }), ['2']);
  assert.deepEqual(one('.xs[1] -= 10 | .xs', { xs: [1, 20] }), ['[1,10]']);
  assert.deepEqual(one('.a //= "d" | .b //= "d"', { a: 'x', b: null }), ['{"a":"x","b":"d"}']);
  assert.deepEqual(one('.a = (1, 2) | .a', {}), ['1', '2']);
  assert.deepEqual(one('.xs[] |= empty', { xs: [1, 2, 3] }), ['{"xs":[]}'], 'jq 1.7: an empty update deletes all matching elements');
  assert.deepEqual(one('.xs[] |= select(. % 2 == 0)', { xs: [1, 2, 3, 4] }), ['{"xs":[2,4]}']);
  assert.deepEqual(one('del(.a, .c) | keys', { a: 1, b: 2, c: 3 }), ['["b"]']);
  assert.deepEqual(one('to_entries | map(.value += 1) | from_entries', { a: 1 }), ['{"a":2}']);
  assert.deepEqual(one('with_entries(.key |= ascii_upcase)', { a: 1 }), ['{"A":1}']);
  assert.deepEqual(one('setpath(["a", 0]; 7)', null), ['{"a":[7]}']);
  assert.deepEqual(one('getpath(["store", "bicycle", "color"])'), ['"red"']);
  assert.deepEqual(one('[paths(type == "number")] | length'), ['9']);
  assert.throws(() => compileJq('(1 + 1) = 3').run({}), /invalid path expression/);
  assert.equal(compileJq('.["__proto__"] = 1').run({}).outs[0].v && Object.getPrototypeOf(compileJq('.["__proto__"] = 1').run({}).outs[0].v), Object.prototype);
  // try/catch and error values.
  assert.deepEqual(one('try error("bad") catch .'), ['"bad"']);
  assert.deepEqual(one('try error({"code": 7}) catch .code'), ['7']);
  assert.deepEqual(one('[.[] | try (if . > 1 then error("x") else . end)]', [1, 2, 3]), ['[1]']);
  assert.deepEqual(one('try (1 / 0) catch "div"'), ['"div"']);
  // label and break keep the outputs made before the break.
  assert.deepEqual(one('[label $out | 1, 2, break $out, 3]'), ['[1,2]']);
  assert.deepEqual(one('[label $f | range(10) | ., (select(. == 2) | break $f)]'), ['[0,1,2]']);
  assert.throws(() => compileJq('break $nope'), /label/);
  // Matching records still works with all of it.
  assert.equal(compileJq('def big: .ms > 100; select(big)').matches({ ms: 200 }), true);
  assert.equal(compileJq('reduce .tags[] as $t (false; . or ($t == "db"))').matches({ tags: ['x', 'db'] }), true);
});

test('encodeText: UTF-8, UTF-16, single-byte and two-byte encodings; a character with no bytes is refused', () => {
  const back = (b: Buffer, label: string) => new TextDecoder(label).decode(b);
  for (const [label, text] of [
    ['utf-8', '{"名":"ünï 😀"}'],
    ['utf-16le', '{"n":"ünï 😀"}'],
    ['utf-16be', '{"n":"ünï"}'],
    ['windows-1252', '{"city":"Montréal €"}'],
    ['gbk', '{"名字":"测试"}'],
    ['shift_jis', '{"名前":"テスト"}'],
    ['big5', '{"名字":"測試"}'],
    ['euc-kr', '{"이름":"테스트"}'],
  ] as const) {
    assert.equal(back(encodeText(text, label), label), text, label);
  }
  assert.deepEqual([...encodeText('é', 'windows-1252')], [0xe9]);
  assert.throws(() => encodeText('名', 'windows-1252'), EncodeError);
  assert.throws(() => encodeText('😀', 'gbk'), EncodeError);
});

test('replaceLine: plain and gzip files, UTF-8 / UTF-16 / GBK, byte order marks, CR LF, the last line', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bj-unit-'));
  try {
    const cases: { name: string; bytes: Buffer; gzip: boolean; encoding: string; read: (b: Buffer) => string }[] = [
      { name: 'a.jsonl', bytes: Buffer.from('﻿{"a":1}\r\n{"b":"名"}\r\n{"c":3}', 'utf8'), gzip: false, encoding: 'utf-8', read: (b) => b.toString('utf8') },
      { name: 'b.jsonl', bytes: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{"a":1}\n{"b":"名"}\n{"c":3}\n', 'utf16le')]), gzip: false, encoding: 'utf-8', read: (b) => new TextDecoder('utf-16le').decode(b) },
      { name: 'c.jsonl', bytes: encodeText('{"a":1}\n{"b":"名"}\n{"c":3}\n', 'gbk'), gzip: false, encoding: 'gbk', read: (b) => new TextDecoder('gbk').decode(b) },
      { name: 'd.jsonl.gz', bytes: zlib.gzipSync(Buffer.from('{"a":1}\n{"b":"名"}\n{"c":3}\n')), gzip: true, encoding: 'utf-8', read: (b) => zlib.gunzipSync(b).toString('utf8') },
      { name: 'e.jsonl.gz', bytes: zlib.gzipSync(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('{"a":1}\r\n{"b":"名"}\r\n{"c":3}', 'utf16le').swap16()])), gzip: true, encoding: 'utf-8', read: (b) => new TextDecoder('utf-16be').decode(zlib.gunzipSync(b)) },
    ];
    for (const c of cases) {
      const file = path.join(dir, c.name);
      fs.writeFileSync(file, c.bytes);
      const before = c.read(fs.readFileSync(file));
      await replaceLine(file, 1, '{"b":"名"}', '{"b":"新的"}', { gzip: c.gzip, encoding: c.encoding });
      assert.equal(c.read(fs.readFileSync(file)), before.replace('{"b":"名"}', '{"b":"新的"}'), c.name);
      await replaceLine(file, 2, '{"c":3}', '{"c":4}', { gzip: c.gzip, encoding: c.encoding });
      await replaceLine(file, 0, '{"a":1}', '{"a":0}', { gzip: c.gzip, encoding: c.encoding });
      assert.equal(c.read(fs.readFileSync(file)), before.replace('{"b":"名"}', '{"b":"新的"}').replace('{"c":3}', '{"c":4}').replace('{"a":1}', '{"a":0}'), `${c.name}: first and last lines, line ends and byte order mark kept`);
      const now = fs.readFileSync(file);
      await assert.rejects(replaceLine(file, 1, '{"b":"old"}', '{}', { gzip: c.gzip, encoding: c.encoding }), LineConflict);
      await assert.rejects(replaceLine(file, 9, '', '{}', { gzip: c.gzip, encoding: c.encoding }), LineConflict);
      assert.ok(fs.readFileSync(file).equals(now), `${c.name}: a refused edit changes nothing`);
    }
    await assert.rejects(replaceLine(path.join(dir, 'c.jsonl'), 0, '{"a":0}', '{"a":"😀"}', { gzip: false, encoding: 'gbk' }), EncodeError);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'no temporary files are left');
    // A file that only grew, and one that changed.
    const log = path.join(dir, 'log.jsonl');
    fs.writeFileSync(log, '{"a":1}\n');
    const st = await fileState(log);
    fs.appendFileSync(log, '{"a":2}\n');
    assert.equal(await compare(log, st), 'grew');
    fs.writeFileSync(log, '{"x":1}\n{"a":2}\n');
    assert.equal(await compare(log, st), 'changed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('indexItems: the items of a huge array are records, for any cuts between pieces', () => {
  const r = rng(31);
  for (let i = 0; i < 300; i++) {
    const items = Array.from({ length: Math.floor(r() * 12) }, () => randomJson(r));
    const pretty = r() < 0.5;
    const text = `${r() < 0.3 ? '﻿' : ''}${pretty ? '[\n  ' : '['}${items.join(pretty ? ',\n  ' : ',')}${pretty ? '\n]\n' : ']'}`;
    const store = storeOf(text, r, 1 + Math.floor(r() * 50));
    const idx = indexItems(store);
    assert.ok(idx, text);
    const s = new ItemStore(store, idx);
    assert.equal(s.count, items.length);
    for (let k = 0; k < items.length; k++) {
      assert.deepEqual(parseJson(s.text(k)), parseJson(items[k]), `item ${k} of ${JSON.stringify(text)}`);
      assert.equal(s.text(k).includes('\n'), false, 'one line per record');
    }
    if (pretty) for (let k = 0; k < items.length; k++) assert.ok(s.fileLine(k) >= k + 1, 'items start on their own lines');
  }
  // An object that is mostly one array: that array's items.
  const big = JSON.stringify({ meta: { n: 3 }, data: [{ a: 1 }, { a: 2 }, { a: '3,]}' }, { long: 'x'.repeat(100) }], tail: 1 });
  const idx = indexItems(storeOf(big, r, 5)) as NonNullable<ReturnType<typeof indexItems>>;
  assert.deepEqual([idx.path, idx.count], [['data'], 4]);
  assert.equal(new ItemStore(storeOf(big, r, 5), idx).text(2), '{"a":"3,]}"}');
  // Other shapes are parsed as one value.
  assert.equal(indexItems(storeOf('{"a": 1, "b": [1]}', r, 3)), undefined, 'the array is not most of the bytes');
  assert.equal(indexItems(storeOf('"just a string"', r, 3)), undefined);
  assert.equal(indexItems(storeOf('[1, 2', r, 3)), undefined, 'an array without its end');
  // The model on top: records read when needed.
  const m = new DocModel(new ItemStore(storeOf('[{"x":1},\n{"x":2,"y":[1]},\n"z"]', r, 4), indexItems(storeOf('[{"x":1},\n{"x":2,"y":[1]},\n"z"]', r, 4)) as NonNullable<ReturnType<typeof indexItems>>), true);
  m.parseSome(1000);
  assert.deepEqual([m.count, m.valid, m.columns, m.hasNonObject, m.items?.count, m.fileLine(2)], [3, 3, ['x', 'y'], true, 3, 2]);
});

test('jq: string interpolation, @formats, ?// alternatives', () => {
  const one = (src: string, doc: JVal = DOC) => jq(src, doc);
  assert.deepEqual(one('"\\(.store.bicycle.color) bike for \\(.store.bicycle.price)"'), ['"red bike for 399"']);
  assert.deepEqual(one('"a\\(1, 2)b\\(3, 4)"'), ['"a1b3"', '"a2b3"', '"a1b4"', '"a2b4"'], 'every combination, the first varies fastest');
  assert.deepEqual(one('"x \\("nested \\(1 + 1)") y"'), ['"x nested 2 y"']);
  assert.deepEqual(one('.store.bicycle as $b | "\\($b.color)!"'), ['"red!"'], 'variables in scope');
  assert.deepEqual(one('def f: 7; "\\(f)"'), ['"7"'], 'functions in scope');
  assert.deepEqual(one('"\\({a: [1]})"'), ['"{\\"a\\":[1]}"'], 'non-strings as compact JSON');
  assert.deepEqual(one('[1, "a,b", "say \\"hi\\"", null, true] | @csv'), ['"1,\\"a,b\\",\\"say \\"\\"hi\\"\\"\\",,true"']);
  assert.deepEqual(one('["a\\tb", "c"] | @tsv'), ['"a\\\\tb\\tc"']);
  assert.deepEqual(one('"<a href=\'x\'>&" | @html'), ['"&lt;a href=&#39;x&#39;&gt;&amp;"']);
  assert.deepEqual(one('"a b/é" | @uri'), ['"a%20b%2F%C3%A9"']);
  assert.deepEqual(one('["it\'s", 1] | @sh'), [JSON.stringify("'it'\\''s' 1")]);
  assert.deepEqual(one('"名字 ü" | @base64 | ., @base64d'), [JSON.stringify(Buffer.from('名字 ü').toString('base64')), '"名字 ü"']);
  assert.deepEqual(one('"foobar" | @base32 | ., @base32d'), ['"MZXW6YTBOI======"', '"foobar"']);
  assert.deepEqual(one('{a: 1} | @json'), ['"{\\"a\\":1}"']);
  assert.deepEqual(one('.store.bicycle | @html "<b>\\(.color)</b> & \\("<i>")"'), ['"<b>red</b> & &lt;i&gt;"'], 'a format string applies to the interpolated values only');
  assert.throws(() => compileJq('@nope'), /not a valid format/);
  // ?// : the next pattern when one fails; every variable exists (null when not set).
  assert.deepEqual(one('[[1, 2], {"a": 3}] | .[] as [$x, $y] ?// {a: $x} | [$x, $y]'), ['[1,2]', '[3,null]']);
  assert.deepEqual(one('{"a": [5]} | . as {a: [$x]} ?// {a: $x} | $x'), ['5']);
  assert.deepEqual(one('{"a": "s"} | . as {a: [$x]} ?// {a: $x} | $x'), ['"s"']);
  assert.deepEqual(one('[reduce ([1], {"v": 2}) as [$n] ?// {v: $n} (0; . + $n)]'), ['[3]']);
  assert.equal(formatValue('text', 'x'), 'x');
});

test('jq: import and include read module files; input and inputs read the stream', () => {
  // A query that imports a module it does not have asks for it first.
  assert.deepEqual(compileQuery('import "lib/util" as u; include "common"; .a | u::double').needs, ['jq:lib/util', 'jq:common']);
  assert.deepEqual(compileQuery('import "conf" as $conf; .').needs, ['json:conf']);
  const modules = new Map<string, string | null>([
    ['jq:lib/util', 'def double: . * 2; def quad: double | double; def addk($k): . + $k;'],
    ['jq:common', 'include "deep"; def inc: . + one;'],
    ['jq:deep', 'def one: 1;'],
    ['json:conf', '{"limit": 10}\n{"limit": 20}'],
    ['jq:missing', null],
  ]);
  const run = (src: string, doc: JVal) => (compileQuery(src, modules).program as NonNullable<ReturnType<typeof compileQuery>['program']>).run(doc).outs.map((o) => compactJson(o.v));
  assert.deepEqual(run('import "lib/util" as u; .a | u::quad, u::addk(5)', { a: 3 }), ['12', '8']);
  assert.deepEqual(run('include "common"; .a | inc', { a: 3 }), ['4'], 'a module can include another one');
  assert.deepEqual(run('import "conf" as $conf; [$conf[].limit, $conf::conf[0].limit]', null), ['[10,20,10]']);
  assert.throws(() => compileJq('import "lib/util" as u; .a | double', modules), /unknown function double/, 'an imported module stays behind its prefix');
  assert.match(compileQuery('include "missing"; .', modules).error ?? '', /module not found: missing/);
  assert.match(compileQuery('.a | import "x" as y; .', modules).error ?? '', /import must come first/);
  // input / inputs: the query runs once over the stream (as jq -n).
  const p = compileJq('[inputs | .n] | add');
  assert.equal(p.usesInputs, true);
  const stream = [{ n: 1 }, { n: 2 }, { n: 3 }].map((v, i) => ({ v: v as JVal, p: { up: null, k: i } }));
  assert.deepEqual(p.runWith?.(null, stream).outs.map((o) => o.v), [6]);
  const pick = compileJq('inputs | select(.n > 1)').runWith?.(null, stream).outs ?? [];
  assert.deepEqual(pick.map((o) => pathOf(o.p ?? null)), [[1], [2]], 'records keep their place: they can be matches');
  assert.deepEqual(compileJq('input, input | .n').runWith?.(null, stream).outs.map((o) => o.v), [1, 2]);
  assert.throws(() => compileJq('input').runWith?.(null, []), /No more inputs/);
  assert.equal(compileJq('.a').usesInputs, false);
});

test('exact big integers (>2^53) in compareNumbers, jq, JSONPath, and path queries', () => {
  const n1 = parseJson('9007199254740992') as number | RawNum;
  const n2 = parseJson('9007199254740993') as number | RawNum;
  const n3 = parseJson('12345678901234567891') as number | RawNum;
  const n4 = parseJson('12345678901234567892') as number | RawNum;
  assert.equal(compareNumbers(n1, n2), -1);
  assert.equal(compareNumbers(n2, n1), 1);
  assert.equal(compareNumbers(n3, n4), -1);
  assert.equal(compareNumbers(parseNumLiteral('-9007199254740993'), parseNumLiteral('-9007199254740992')), -1);
  assert.equal(compareNumbers(parseNumLiteral('1e20'), parseNumLiteral('100000000000000000000')), 0);
  assert.equal(compareNumbers(parseNumLiteral('0.1000000000000000055'), parseNumLiteral('0.1')), 1);

  const rec = parseJson('{"trace":9007199254740993}');
  assert.equal(compileJq('.trace == 9007199254740992').matches(rec), false);
  assert.equal(compileJq('.trace == 9007199254740993').matches(rec), true);
  assert.equal(compileJq('.trace > 9007199254740992').matches(rec), true);
  assert.equal(compileJsonPath('$[?@.trace == 9007199254740992]').matches(rec), false);
  assert.equal(compileJsonPath('$[?@.trace == 9007199254740993]').matches(rec), true);
  const arr = parseJson('[9007199254740993, 9007199254740992, 9007199254740993]');
  assert.deepEqual(jq('unique', arr), ['[9007199254740992,9007199254740993]']);

  const m = new DocModel('{"trace":9007199254740992}\n{"trace":9007199254740993}\n', true);
  m.parseSome(1000);
  const q = parseQuery('trace>9007199254740992', m);
  assert.deepEqual([matchesRecord(m, 0, q), matchesRecord(m, 1, q)], [false, true]);
});

test('jq: index, rindex, indices, and extended regex flag x', () => {
  assert.deepEqual(jq('["a","x","b","x"] | [index("x"), rindex("x"), indices("x")]', null), ['[1,3,[1,3]]']);
  assert.deepEqual(jq('"ababa" | indices("aba")', null), ['[0,2]']);
  assert.deepEqual(jq('"abc" | indices("")', null), ['[]']);
  assert.deepEqual(jq('[1,2,3,1,2] | indices([1,2])', null), ['[0,3]']);
  assert.deepEqual(jq('[[1,2],[3,4]] | index([1,2])', null), ['null']);
  assert.deepEqual(jq('"a # b" | test("a \\\\  [ #] \\\\  b # comment"; "x")', null), ['true']);
});

test('ByteStore standalone CR line ends, DocModel sticky JSONL, hasNonObject reset, gb18030 4-byte, tiny replaceLine and symlinks', async () => {
  const r = rng(123);
  const crText = '{"a":1}\r{"b":2}\r\n\r{"c":3}';
  for (let i = 0; i < 50; i++) {
    const store = storeOf(crText, r, 1 + (i % 5));
    assert.equal(store.count, 4);
    assert.deepEqual([0, 1, 2, 3].map((k) => store.text(k)), ['{"a":1}', '{"b":2}', '', '{"c":3}']);
  }

  // Sticky JSONL mode on a .json file when one line is temporarily invalid during editing.
  const brokenLinesJson = new DocModel('{"a":1}\n{"b": \n{"c":3}\n', false, undefined, false, true);
  brokenLinesJson.parseSome(1000);
  assert.deepEqual([brokenLinesJson.isJsonl, brokenLinesJson.detectedJsonl, brokenLinesJson.valid, brokenLinesJson.errors], [true, true, 2, 1]);

  // hasNonObject resets once non-object lines are removed; adopt keeps unchanged middle lines on in-place edits.
  const m1 = new DocModel('{"a":1}\n[1,2]\n{"b":2}\n', true);
  m1.parseSome(1000);
  assert.equal(m1.hasNonObject, true);
  const m2 = new DocModel('{"a":1}\n{"c":3}\n{"b":2}\n', true);
  m2.adopt(m1);
  m2.parseSome(1000);
  assert.equal(m2.hasNonObject, false);

  const mMid1 = new DocModel('{"a":0}\n{"keep":1}\n{"keep":2}\n{"z":0}\n', true);
  mMid1.parseSome(1000);
  const mMid2 = new DocModel('{"a":9}\n{"keep":1}\n{"keep":2}\n{"z":9}\n', true);
  const mapMid = mMid2.adopt(mMid1);
  assert.deepEqual([mapMid(0), mapMid(1), mapMid(2), mapMid(3)], [-1, 1, 2, -1]);

  // gb18030 4-byte BMP and non-BMP round-trip; euc-jp 3-byte JIS X 0212 round-trip.
  const gbText = '{"msg":"€ 😀 名字"}';
  assert.equal(new TextDecoder('gb18030').decode(encodeText(gbText, 'gb18030')), gbText);
  const euc3 = new TextDecoder('euc-jp').decode(new Uint8Array([0x8f, 0xa2, 0xaf]));
  if (euc3 && euc3 !== '\ufffd') assert.equal(new TextDecoder('euc-jp').decode(encodeText(euc3, 'euc-jp')), euc3);

  // replaceLine on <3-byte files with line breaks, standalone CR, and symbolic links.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bj-edge-'));
  try {
    const tiny = path.join(dir, 'tiny.jsonl');
    fs.writeFileSync(tiny, '1\n');
    await replaceLine(tiny, 0, '1', '22', { gzip: false, encoding: 'utf-8' });
    assert.equal(fs.readFileSync(tiny, 'utf8'), '22\n');

    const tiny2 = path.join(dir, 'tiny2.jsonl');
    fs.writeFileSync(tiny2, '\n1');
    await replaceLine(tiny2, 1, '1', '9', { gzip: false, encoding: 'utf-8' });
    assert.equal(fs.readFileSync(tiny2, 'utf8'), '\n9');

    const crFile = path.join(dir, 'cr.jsonl');
    fs.writeFileSync(crFile, '{"a":1}\r{"b":2}\r');
    const link = path.join(dir, 'link.jsonl');
    fs.symlinkSync(crFile, link);
    await replaceLine(link, 0, '{"a":1}', '{"a":10}', { gzip: false, encoding: 'utf-8' });
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true, 'symlink preserved');
    assert.equal(fs.readFileSync(crFile, 'utf8'), '{"a":10}\r{"b":2}\r');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.8 number precision, parsePath brackets, byteJson control bytes, and jq safety/semantics', () => {
  // 1. Split decimals (>= 16 digits across `.`) and overflow exponents (`1e500`) stay exact RawNum.
  const decA = parseJson('{"t":1731899999.12345678}') as { t: RawNum };
  const decB = parseJson('{"t":1731899999.12345679}') as { t: RawNum };
  assert.equal(decA.t instanceof RawNum, true);
  assert.equal(decA.t.src, '1731899999.12345678');
  assert.equal(compareNumbers(decA.t, decB.t), -1);
  const hugeExp = parseJson('1e500') as RawNum;
  assert.equal(hugeExp instanceof RawNum && hugeExp.src === '1e500', true);
  assert.equal(compareNumbers(hugeExp, parseNumLiteral('1e499')), 1);

  // 2. parsePath with `]` inside quoted keys, and pathToJq formatting.
  assert.deepEqual(parsePath('$["a]b"][0].x'), ['a]b', 0, 'x']);
  assert.equal(pathToJq(['user', 'a.b', 0, 'say "hi"']), '.user["a.b"][0]["say \\"hi\\""]');

  // 3. byteJson rejects unescaped ASCII control bytes (< 0x20) inside JSON strings.
  assert.throws(() => parseJsonBytes([new TextEncoder().encode('"hello\nworld"')]), ByteJsonError);
  assert.throws(() => parseJsonBytes([new TextEncoder().encode('"tab\there"')]), ByteJsonError);

  // 4. jq recursion budget, string repeat caps/rounding, recursive object `*`, del/delpaths, emoji slice, tonumber RawNum, from_entries __proto__.
  assert.equal(compileJq('def inf: inf; inf').run(null).capped, true);
  assert.equal(compileJq('def inf: inf; inf').matches(null), false);
  assert.equal(compileJq('recurse(.)').run({ a: 1 }).capped, true);
  assert.deepEqual(jq('"ab" * 0, "ab" * 2.9, "ab" * -1', null), ['""', '"abab"', 'null']);
  assert.throws(() => compileJq('"x" * 2000000').run(null), /repeated string is too long/);
  assert.deepEqual(jq('{"a":{"x":1,"y":2},"k":1} * {"a":{"y":9,"z":3}}', null), ['{"a":{"x":1,"y":9,"z":3},"k":1}']);
  assert.deepEqual(jq('del(.[0], .[0])', [10, 20, 30]), ['[20,30]']);
  assert.deepEqual(jq('delpaths([[-1], [-2]])', [10, 20, 30, 40]), ['[10,20]']);
  assert.deepEqual(jq('.[0:2]', '😀abc'), ['"😀a"']);
  assert.deepEqual(jq('"9007199254740993" | tonumber', null), ['9007199254740993']);
  assert.deepEqual(jq('[{"key":"__proto__","value":42},{"key":"a","value":1}] | from_entries', null), ['{"__proto__":42,"a":1}']);
});

test('v0.8 search modes, >= / <= path queries, unpacked/multiline lines, inspect, schema, timeline, convert & mutate', async () => {
  const m = new DocModel('{"id":1,"ms":100,"msg":"Hello World"}\n{"id":2,"ms":250,"msg":"hello [regex]+"}\n', true);
  m.parseSome(1000);

  // >=, <=, == path queries + SearchOptions (caseSensitive, regex, literal) + `": "` copy-paste fallback
  assert.deepEqual([0, 1].map((i) => matchesRecord(m, i, parseQuery('ms>=100', m))), [true, true]);
  assert.deepEqual([0, 1].map((i) => matchesRecord(m, i, parseQuery('ms<=100', m))), [true, false]);
  assert.deepEqual([0, 1].map((i) => matchesRecord(m, i, parseQuery('id==2', m))), [false, true]);
  assert.deepEqual([0, 1].map((i) => matchesRecord(m, i, parseQuery('Hello', m, undefined, { caseSensitive: true }))), [true, false]);
  assert.deepEqual([0, 1].map((i) => matchesRecord(m, i, parseQuery('\\[regex\\]\\+', m, undefined, { regex: true }))), [false, true]);
  assert.deepEqual([0, 1].map((i) => matchesRecord(m, i, parseQuery('[regex]+', m, undefined, { literal: true }))), [false, true]);
  assert.equal(matchesRecord(m, 0, parseQuery('"id": 1', m)), true);

  // ByteStore CRLF lineSize excludes \r
  const crlfStore = new ByteStore();
  crlfStore.append(new TextEncoder().encode('{"a":1}\r\n{"b":22}\r\n'), true);
  assert.deepEqual([crlfStore.size(0), crlfStore.size(1)], [7, 8]);

  // Unpacked JSON-in-string & multiline string expansion preserve countLines === buildLines.length
  assert.deepEqual(tryUnpackJsonString('{"x":1}'), { x: 1 });
  assert.deepEqual(tryUnpackJsonString('{"a":1}\n{"b":2}'), [{ a: 1 }, { b: 2 }]);
  const nestedDoc: JVal = { payload: '{"nested":{"k":1},"arr":[1,2]}', stack: 'Error: boom\n  at fn (a.ts:1)\n  at main (b.ts:2)' };
  const pPayload = childKey('', 'payload');
  const pStack = childKey('', 'stack');
  const unpacked = new Set([pPayload]);
  const multiline = new Set([pStack]);
  const lines = buildLines(nestedDoc, new Set(), Infinity, unpacked, multiline);
  assert.equal(countLines(nestedDoc, new Set(), Infinity, unpacked, multiline), lines.length);
  assert.equal(resolveAtPathKey(nestedDoc, childKey(childKey(pPayload, 'nested'), 'k'), unpacked), 1);

  // Smart Value Decoder (Timestamp + delta, JWT, Base64, URL) & XSS-safe Markdown
  const tsDec = decodeSmartValue(1730000005, 1730000000_000);
  assert.equal(tsDec[0]?.kind, 'timestamp');
  if (tsDec[0]?.kind === 'timestamp') assert.equal(tsDec[0].delta, '+5.00 s');

  const jwtHeader = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const jwtPayload = Buffer.from(JSON.stringify({ sub: 'u_1', exp: 1893456000 })).toString('base64url');
  const jwtDec = decodeSmartValue(`${jwtHeader}.${jwtPayload}.sig`);
  assert.equal(jwtDec.some((d) => d.kind === 'jwt'), true);

  const b64Dec = decodeSmartValue(Buffer.from('{"hello":"world","n":42}').toString('base64'));
  assert.equal(b64Dec.some((d) => d.kind === 'base64' && d.json !== undefined), true);

  const urlDec = decodeSmartValue('https://example.com/cb?q=hello%20world&lang=zh');
  assert.equal(urlDec.some((d) => d.kind === 'url' && d.params.length === 2), true);

  const md = renderMarkdownSafe('# Title\n\n<script>alert(1)</script>\n\n| A | B |\n|---|---|\n| **1** | `2` |');
  assert.equal(md.includes('<script>'), false);
  assert.equal(md.includes('&#60;script&#62;'), true);
  assert.equal(md.includes('<table class="md-tbl">'), true);

  // Schema inference (TypeScript, JSON Schema, Pydantic, Zod) & Markdown table export
  const { schema, sampled } = inferSchema([
    { id: 1, name: 'Ada', tags: ['a'] },
    { id: 2, score: 9.5, tags: [] },
  ]);
  assert.equal(sampled, 2);
  assert.match(emitTypeScript(schema, 'Event'), /name\?: string;/);
  assert.match(emitJsonSchema(schema, 'Event'), /"required": \[\s*"id",\s*"tags"\s*\]/);
  assert.match(emitPydantic(schema, 'Event'), /class Event\(BaseModel\):/);
  assert.match(emitZod(schema, 'EventSchema'), /z\.object/);
  assert.equal(mdRow(['a|b', 'line1\nline2']), '| a\\|b | line1<br>line2 |');
  assert.equal(mdDivider(2), '| --- | --- |');

  // Timeline detection & bucketing
  const tlModel = new DocModel('{"ts":"2026-10-27T09:00:00Z","v":1}\n{"ts":"2026-10-27T09:10:00Z","v":2}\n{bad}\n', true);
  tlModel.parseSome(1000);
  const tcol = detectTimeColumn(tlModel);
  assert.equal(tcol, 'ts');
  const tl = buildTimeline(tlModel, tcol!, 8);
  assert.ok(tl && tl.counts[0] === 1 && tl.counts[7] === 1 && tl.errors.reduce((a, b) => a + b, 0) === 1);

  // Lossless JSON Array <-> JSONL conversion (preserving >53-bit integers)
  const arrSrc = '[\n  { "id": 9007199254740993, "k": "a" },\n  { "id": 2, "k": "b" }\n]\n';
  const toJl = convertJsonAndJsonl(arrSrc, '  ', '\n');
  assert.ok(toJl.ok && toJl.to === 'jsonl' && toJl.count === 2);
  assert.equal(toJl.text, '{"id":9007199254740993,"k":"a"}\n{"id":2,"k":"b"}\n');
  const backToArr = convertJsonAndJsonl(toJl.text, '  ', '\n');
  assert.ok(backToArr.ok && backToArr.to === 'json' && backToArr.text.includes('9007199254740993'));

  // Streaming mutateFileLines (insert, rewrite, delete) on plain & .gz files
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bj-mut-'));
  try {
    const f = path.join(dir, 'data.jsonl');
    fs.writeFileSync(f, '{"id":1}\r\n{"id":2}\r\n{"id":3}\r\n');
    await mutateFileLines(f, { op: 'insert', after: 0, text: '{"id":1.5}' }, { gzip: false, encoding: 'utf-8' });
    assert.equal(fs.readFileSync(f, 'utf8'), '{"id":1}\r\n{"id":1.5}\r\n{"id":2}\r\n{"id":3}\r\n');
    await mutateFileLines(
      f,
      { op: 'rewrite', edits: [{ line: 2, original: '{"id":2}', text: '{"id":20}' }] },
      { gzip: false, encoding: 'utf-8' },
    );
    await mutateFileLines(f, { op: 'delete', lines: [0, 3] }, { gzip: false, encoding: 'utf-8' });
    assert.equal(fs.readFileSync(f, 'utf8'), '{"id":1.5}\r\n{"id":20}\r\n');

    const gz = path.join(dir, 'data.jsonl.gz');
    fs.writeFileSync(gz, zlib.gzipSync('{"a":1}\n{"a":2}\n'));
    await mutateFileLines(gz, { op: 'insert', after: 1, text: '{"a":3}' }, { gzip: true, encoding: 'utf-8' });
    assert.equal(zlib.gunzipSync(fs.readFileSync(gz)).toString('utf8'), '{"a":1}\n{"a":2}\n{"a":3}\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.9 redaction, TSV/SQL export, LLM conversation reader, pivot & autocomplete', () => {
  // 1. PII & Secret Redaction (masks secrets/PII, preserves token count numbers & RawNum)
  const sampleSecret: JVal = {
    id: parseNumLiteral('9007199254740993'),
    api_key: 'sk-1234567890abcdefghijklmnop',
    usage: { total_tokens: 512, input_tokens: 400 },
    auth: 'Bearer secret_live_token_987654321',
    contact: 'Email alice.smith@example.com or https://api.example.com/v1?access_token=xyz12345&ok=1',
  };
  const red = redactValue(sampleSecret) as Record<string, unknown>;
  assert.equal(red.id instanceof RawNum && red.id.src === '9007199254740993', true);
  assert.equal(red.api_key, '***REDACTED***');
  assert.deepEqual(red.usage, { total_tokens: 512, input_tokens: 400 });
  assert.equal(red.auth, 'Bearer ***REDACTED***');
  assert.equal(String(red.contact).includes('alice.smith'), false);
  assert.equal(String(red.contact).includes('xyz12345'), false);
  assert.equal(String(red.contact).includes('ok=1'), true);
  const redLine = redactJsonLine('{"password":"my-super-secret","user":"bob"}');
  assert.equal(redLine, '{"password":"***REDACTED***","user":"bob"}');

  // 2. TSV & SQL (CREATE TABLE + INSERT) export helpers
  assert.equal(tsvRow(['a\tb', 'c\nd', 'ok']), 'a b\tc d\tok');
  const sqlRows: (JVal | undefined)[][] = [
    [parseNumLiteral('9007199254740993'), 'Ada\'s "log"', 12.5, true, { k: 1 }],
    [2, 'Bob', 8, false, null],
  ];
  const types = inferSqlColumnTypes(5, sqlRows);
  assert.deepEqual(types, ['BIGINT', 'TEXT', 'DOUBLE PRECISION', 'BOOLEAN', 'JSON']);
  const ddl = sqlCreateTable('app-events', ['id', 'name', 'latency', 'ok', 'meta'], types);
  assert.match(ddl, /CREATE TABLE IF NOT EXISTS "app_events"/);
  assert.match(ddl, /"id" BIGINT/);
  const ins = sqlInsertBatch('app-events', ['id', 'name', 'latency', 'ok', 'meta'], sqlRows);
  assert.match(ins, /9007199254740993, 'Ada''s "log"', 12\.5, TRUE, '\{"k":1\}'/);

  // 3. LLM Conversation & Agent Trace Reader (OpenAI + Anthropic thinking/tool_use + DPO)
  const oaiSample = parseJson(
    JSON.stringify({
      model: 'gpt-4o',
      system: 'You are helpful.',
      messages: [
        { role: 'user', content: 'Run weather tool' },
        {
          role: 'assistant',
          thinking: 'Need city weather',
          content: '',
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Tokyo"}' } }],
        },
        { role: 'tool', tool_call_id: 'call_1', name: 'get_weather', content: '{"temp":22}' },
      ],
      usage: { total_tokens: 128 },
    }),
  );
  const conv = detectConversation(oaiSample);
  assert.ok(conv);
  assert.equal(conv.model, 'gpt-4o');
  assert.equal(conv.actualTokens, 128);
  assert.equal(conv.turns.length, 4);
  const chatHtml = renderConversationHtml(conv);
  assert.match(chatHtml, /chat-think/);
  assert.match(chatHtml, /get_weather/);

  const dpoSample = parseJson(JSON.stringify({ prompt: '2+2?', chosen: '4', rejected: '5' }));
  const dpoConv = detectConversation(dpoSample);
  assert.ok(dpoConv && dpoConv.turns.length === 3 && dpoConv.turns[1].role === 'chosen' && dpoConv.turns[2].role === 'rejected');

  // 4. Pivot & Group-By aggregation (nested paths, share, sum/avg/p50/p95)
  const pivRecords = [
    parseJson('{"service":"auth","meta":{"tier":"pro"},"ms":10}'),
    parseJson('{"service":"auth","meta":{"tier":"pro"},"ms":30}'),
    parseJson('{"service":"pay","meta":{"tier":"free"},"ms":100}'),
  ];
  const paths = discoverFieldPaths(pivRecords);
  assert.equal(paths.some((p) => p.label === 'meta.tier'), true);
  const piv = computePivot(pivRecords, ['meta', 'tier'], ['ms'], 'count');
  assert.equal(piv.groups.length, 2);
  assert.equal(piv.groups[0].label, 'pro');
  assert.equal(piv.groups[0].count, 2);
  assert.equal(piv.groups[0].sum, 40);
  assert.equal(piv.groups[0].avg, 20);
  assert.equal(piv.groups[0].filterQuery, '.meta.tier == "pro"');

  // 5. Schema-Aware Search & jq Autocomplete
  const acRecs = [
    parseJson('{"user":{"name":"Ada"},"level":"info"}'),
    parseJson('{"user":{"name":"Grace"},"level":"error"}'),
  ];
  const fields = collectFieldCandidates(acRecs);
  const dotSuggestions = getSearchCompletions('.u', 2, fields);
  assert.equal(dotSuggestions.some((s) => s.insertText === '.user.name'), true);
  const valSuggestions = getSearchCompletions('.level == ', 10, fields);
  assert.equal(valSuggestions.some((s) => s.insertText === '"error"'), true);
  const fnSuggestions = getSearchCompletions('sel', 3, fields);
  assert.equal(fnSuggestions.some((s) => s.insertText === 'select('), true);
});

test('v0.9 data quality, dataset diff, trace waterfall, concatenated JSON stream & Brotli .br', async () => {
  // 1. Data Quality & Duplicate / Anomaly Detector
  const qLines = [
    '{"id":1,"ms":10,"host":"h1"}',
    '{"id":1,"ms":10,"host":"h1"}', // exact duplicate + dup id
    '{"id":2,"ms":20,"host":"h1"}',
    '{"id":3,"ms":25,"host":"h2"}',
    '{"id":4,"ms":30,"host":"h2"}',
    '{"id":5,"ms":"slow"}', // minority type drift on `ms` + missing `host`
    '{broken',
  ].join('\n');
  const qm = new DocModel(qLines, true);
  qm.parseSome(1000);
  const qrep = analyzeDataQuality(qm);
  assert.equal(qrep.issues.some((i) => i.kind === 'syntax' && i.recordIds.includes(6)), true);
  assert.equal(qrep.issues.some((i) => i.kind === 'dup-line' && i.deletableIds?.includes(1)), true);
  assert.equal(qrep.issues.some((i) => i.kind === 'dup-key' && i.title.includes('id')), true);
  assert.equal(qrep.issues.some((i) => i.kind === 'type-drift' && i.title.includes('ms')), true);
  assert.equal(qrep.issues.some((i) => i.kind === 'missing-field' && i.title.includes('host')), true);

  // 2. Cross-File Dataset Diff (aligned by primary key `id`)
  const leftRecs = parseDatasetRecords('{"id":"r1","ms":10,"status":200}\n{"id":"r2","ms":20,"status":200}\n');
  const rightRecs = parseDatasetRecords('{"id":"r1","ms":15,"status":500}\n{"id":"r3","ms":30,"status":200}\n');
  const ddiff = diffDatasets(leftRecs, rightRecs);
  assert.equal(ddiff.keyField, 'id');
  assert.deepEqual([ddiff.modified, ddiff.added, ddiff.removed], [1, 1, 1]);
  assert.equal(ddiff.metrics.some((m) => m.field === 'ms'), true);

  // 3. Trace / Request Waterfall View
  const wfModel = new DocModel(
    [
      '{"ts":"2026-10-27T09:00:00.000Z","trace_id":"tr-99","service":"gateway","ms":120}',
      '{"ts":"2026-10-27T09:00:00.020Z","trace_id":"tr-99","service":"db","ms":60,"level":"error"}',
      '{"ts":"2026-10-27T09:00:01.000Z","trace_id":"tr-other","service":"gateway","ms":10}',
    ].join('\n'),
    true,
  );
  wfModel.parseSome(1000);
  assert.equal(isTraceCandidate(['trace_id'], 'tr-99'), true);
  const wf = buildTraceWaterfall(wfModel, ['trace_id'], 'tr-99');
  assert.equal(wf.spans.length, 2);
  assert.equal(wf.spans[0].offsetMs, 0);
  assert.equal(wf.spans[1].offsetMs, 20);
  assert.equal(wf.spans[1].isError, true);
  assert.equal(wf.totalDurationMs, 120);

  // 4. Concatenated multi-line JSON stream auto-detection & line mapping
  const concatSrc = '{\n  "id": 1,\n  "name": "Ada"\n}\n{\n  "id": 2,\n  "name": "Alan"\n}\n';
  const cm = new DocModel(concatSrc, false);
  cm.parseSome(1000);
  assert.equal(cm.isJsonl, true);
  assert.equal(cm.concatenated, true);
  assert.equal(cm.count, 2);
  assert.deepEqual([cm.fileLine(0), cm.fileLine(1)], [0, 4]);
  assert.deepEqual([cm.recordForFileLine(2), cm.recordForFileLine(5)], [0, 1]);

  // 5. Brotli (.jsonl.br) replaceLine & mutateFileLines round-trip
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bj-br-'));
  try {
    const brFile = path.join(dir, 'events.jsonl.br');
    fs.writeFileSync(brFile, zlib.brotliCompressSync(Buffer.from('{"id":1,"v":"a"}\n{"id":2,"v":"b"}\n', 'utf8')));
    await replaceLine(brFile, 0, '{"id":1,"v":"a"}', '{"id":1,"v":"updated"}', { compression: 'brotli', encoding: 'utf-8' });
    await mutateFileLines(brFile, { op: 'insert', after: 1, text: '{"id":3,"v":"c"}' }, { compression: 'brotli', encoding: 'utf-8' });
    assert.equal(
      zlib.brotliDecompressSync(fs.readFileSync(brFile)).toString('utf8'),
      '{"id":1,"v":"updated"}\n{"id":2,"v":"b"}\n{"id":3,"v":"c"}\n',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('explicit state machines: OverlayController, QuerySyntaxMode, DocLifecycle, ExportStream & AX snapshot', () => {
  // 1. QuerySyntaxMode prevents impossible {regex: true, literal: true} state
  assert.equal(normalizeQuerySyntax(true, true), 'regex');
  assert.equal(normalizeQuerySyntax(false, true), 'literal');
  assert.equal(normalizeQuerySyntax(false, false), 'auto');
  assert.equal(toggleQuerySyntax('regex', 'literal'), 'literal');
  assert.equal(toggleQuerySyntax('literal', 'literal'), 'auto');
  assert.deepEqual(syntaxToFlags('literal'), { regex: false, literal: true, sql: false });

  // 2. OverlayController enforces single-modal & single-popover exclusivity
  const ov = new OverlayController();
  assert.deepEqual(ov.openPopover('export-menu'), { closePopover: undefined });
  assert.deepEqual(ov.openPopover('hist-menu'), { closePopover: 'export-menu' });
  assert.equal(ov.popover, 'hist-menu');
  const m1 = ov.openModal('schema', null);
  assert.equal(m1.closePopover, 'hist-menu');
  assert.equal(ov.popover, null);
  assert.equal(ov.modal, 'schema');
  const m2 = ov.openModal('pivot', null);
  assert.equal(m2.closeModal, 'schema');
  assert.equal(ov.modal, 'pivot');
  assert.equal(ov.closeModal('schema').closeModal, undefined); // non-matching close is a safe no-op
  assert.equal(ov.closeModal('pivot').closeModal, 'pivot');
  assert.equal(ov.hasModal, false);

  // 3. ExportStreamState cancels any superseded in-flight export
  const e0 = startExportStream({ kind: 'idle' }, 1, 'csv', () => null);
  assert.equal(e0.cancelPreviousId, undefined);
  const e1 = startExportStream(e0.nextState, 2, 'sql', () => null);
  assert.equal(e1.cancelPreviousId, 1);
  assert.equal(e1.nextState.kind === 'streaming' && e1.nextState.id, 2);

  // 4. DocLifecyclePhase & AX machine snapshot
  assert.equal(
    deriveDocLifecycle({ hasViews: false, hasLoadStore: true, parsingJson: false, bootError: false, modelLoading: false, modelComplete: false }),
    'streaming',
  );
  assert.equal(
    deriveDocLifecycle({ hasViews: true, hasLoadStore: false, parsingJson: false, bootError: false, modelLoading: false, modelComplete: false }),
    'scanning',
  );
  assert.equal(
    deriveDocLifecycle({ hasViews: true, hasLoadStore: false, parsingJson: false, bootError: false, modelLoading: false, modelComplete: true }),
    'ready',
  );
  const snap = buildMachineSnapshot({
    lifecycle: 'ready',
    querySyntax: 'auto',
    projection: 'projected',
    searching: false,
    awaitingModules: false,
    modal: null,
    popover: null,
    mutation: 'idle',
    exporting: false,
  });
  assert.deepEqual(snap, {
    lifecycle: 'ready',
    querySyntax: 'auto',
    projection: 'projected',
    search: 'idle',
    modal: null,
    popover: null,
    mutation: 'idle',
    export: 'idle',
  });
});

test('v1.0 engines: QuantileSketch, DistinctCounter, SQL, CrossTab, SchemaValidate, Charts, Go/Rust/DuckDB/Polars, ImageDataUrl & runSliced', async () => {
  // 1. Streaming QuantileSketch & DistinctCounter (O4)
  const sk = new QuantileSketch(0.01);
  for (let i = 1; i <= 1000; i++) sk.add(i);
  assert.equal(sk.count, 1000);
  assert.ok(Math.abs(sk.quantile(0.5) - 500) <= 10, `p50=${sk.quantile(0.5)}`);
  assert.ok(Math.abs(sk.quantile(0.95) - 950) <= 20, `p95=${sk.quantile(0.95)}`);
  const dc = new DistinctCounter();
  for (let i = 0; i < 600; i++) dc.add(`k${i % 350}`);
  assert.ok(Math.abs(dc.estimate() - 350) < 40, `hll=${dc.estimate()}`);

  // 2. Lightweight SQL query mode (F1)
  assert.equal(isSqlQueryText('SELECT service, COUNT(*) AS n FROM logs GROUP BY service'), true);
  const recs = [
    { id: 1, service: 'auth', region: 'us', ms: 40, ok: true },
    { id: 2, service: 'auth', region: 'eu', ms: 80, ok: false },
    { id: 3, service: 'pay', region: 'us', ms: 120, ok: true },
    { id: 4, service: 'pay', region: 'us', ms: 200, ok: true },
  ];
  const q1 = parseSql('SELECT service, COUNT(*) AS n, AVG(ms) AS avg_ms WHERE ms >= 40 GROUP BY service ORDER BY avg_ms DESC LIMIT 2');
  const r1 = executeSql(q1, recs);
  assert.equal(r1.rows.length, 2);
  assert.equal(r1.rows[0].service, 'pay');
  assert.equal(r1.rows[0].n, 2);
  assert.equal(r1.rows[0].avg_ms, 160);
  // SQL zero-row aggregate (FN-3) + normalized JsonPath GROUP BY
  const rEmpty = executeSql(parseSql('SELECT COUNT(*) AS n, AVG(ms) AS a WHERE ms > 9999'), recs);
  assert.equal(rEmpty.rows.length, 1);
  assert.equal(rEmpty.rows[0].n, 0);
  assert.equal(rEmpty.rows[0].a, null);
  const rNorm = executeSql(parseSql('SELECT .service AS svc, COUNT(*) AS n GROUP BY service'), recs);
  assert.equal(rNorm.rows.length, 2);
  assert.ok(rNorm.rows.every((row) => row.svc === 'auth' || row.svc === 'pay'));

  // 3. 2D Cross-Tab Pivot (F2)
  const xtab = computeCrossTab(recs, ['service'], ['region'], ['ms']);
  assert.deepEqual(xtab.rowLabels.sort(), ['auth', 'pay']);
  assert.deepEqual(xtab.colLabels.sort(), ['eu', 'us']);
  assert.equal(xtab.totalRecords, 4);

  // 4. JSON Schema Validation (F7)
  const schema = {
    type: 'object',
    required: ['id', 'service'],
    properties: {
      id: { type: 'integer', minimum: 1 },
      service: { enum: ['auth', 'pay'] },
      ms: { type: 'number', maximum: 150 },
    },
  };
  const valRep = validateRecordsAgainstSchema(
    recs.map((value, line) => ({ line, value })),
    schema,
  );
  assert.equal(valRep.validLines, 3);
  assert.deepEqual(valRep.invalidLines, [3]);
  assert.equal(valRep.violations[0].rule, 'maximum');
  const fmtRep = validateRecordsAgainstSchema(
    [{ line: 0, value: { email: 'not-an-email', id: '550e8400-e29b-41d4-a716-446655440000' } }],
    { type: 'object', properties: { email: { type: 'string', format: 'email' }, id: { type: 'string', format: 'uuid' } } },
  );
  assert.equal(fmtRep.invalidLines.length, 1);
  assert.equal(fmtRep.violations[0].rule, 'format');

  // 5. Charts SVG builder (F3)
  const scatter = buildChartSvg(
    recs,
    { kind: 'scatter', xPath: ['id'], yPath: ['ms'] },
  );
  assert.equal(scatter.pointCount, 4);
  assert.ok(scatter.svg.includes('data-chart-line="3"'));

  // 6. Extended Schema & Code Emitters (F9)
  const { schema: inferred } = inferSchema(recs);
  assert.ok(emitGoStruct(inferred, 'Event').includes('type Event struct'));
  assert.ok(emitRustSerde(inferred, 'Event').includes('pub struct Event'));
  assert.ok(emitDuckDbSnippet(inferred, 'events.jsonl').includes('read_json_auto("events.jsonl")'));
  assert.ok(emitPolarsSnippet(inferred, 'events.jsonl').includes('pl.scan_ndjson("events.jsonl")'));

  // 7. Multimodal Image Data-URL detector (F8) & runSliced (O1)
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  assert.equal(detectImageDataUrl(tinyPng)?.mime, 'image/png');
  assert.equal(detectImageDataUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='), null);
  let sum = 0;
  const done = await runSliced(100, (i) => {
    sum += i;
  });
  assert.equal(done, true);
  assert.equal(sum, 4950);
});

test('field profile: types, fill rate, top values, histogram, defaults and filters', () => {
  const recs = Array.from({ length: 100 }, (_, i) => ({
    id: 5000 + i,
    ts: 1_790_000_000 + i,
    level: i % 10 === 0 ? 'error' : 'info',
    latency_ms: i,
    'a.b': i % 2,
    user: { name: i % 3 ? 'Ada' : 'Mo' },
    ...(i < 25 ? { code: i % 2 ? '1' : 1 } : {}),
  })) as never[];
  const fields = profileFields(recs);
  const by = (label: string) => fields.find((f) => f.label === label)!;
  assert.deepEqual(by('level').values.map((v) => [v.label, v.count]), [['info', 90], ['error', 10]]);
  assert.equal(by('code').count, 25);
  assert.equal(by('code').distinct, 2, 'the string "1" and the number 1 are different values');
  const num = by('latency_ms').num!;
  assert.deepEqual([num.min, num.max, num.avg], [0, 99, 49.5]);
  assert.equal(num.bins.reduce((n, b) => n + b.count, 0), 100);
  assert.ok(isUniqueLike(by('id')) && !isUniqueLike(by('level')));
  assert.equal(suggestGroup(fields, 100)?.label, 'level');
  assert.equal(suggestMetric(fields, 100)?.label, 'latency_ms');
  assert.equal(suggestMetric(profileFields([{ id: 1 }, { id: 2 }] as never[]), 2)?.label, 'id', 'an id is still better than nothing');

  // The filter that the sidebar writes selects exactly these records.
  const count = (q: string) => {
    const { program, error } = compileQuery(q);
    assert.ok(program, `${q}: ${error ?? 'not read as jq'}`);
    return recs.filter((r) => program.matches(r)).length;
  };
  const q = facetQuery([[valueClause(['level'], 'error'), valueClause(['level'], 'info')], [valueClause(['user', 'name'], 'Mo')]]);
  assert.equal(q, '(.level == "error" or .level == "info") and .user.name == "Mo"');
  assert.equal(count(q), 34);
  assert.equal(count(valueClause(['a.b'], 1)), 50);
  const { bins } = num;
  assert.equal(bins.reduce((n, b, i) => n + count(rangeClause(['latency_ms'], b.from, b.to, i === bins.length - 1)), 0), 100, 'the bars cover every record once');
});

test('random sample: distinct ids in file order', () => {
  const ids = Array.from({ length: 1000 }, (_, i) => i * 2);
  const pick = sampleIds(ids, 50);
  assert.equal(new Set(pick).size, 50);
  assert.deepEqual(pick, [...pick].sort((a, b) => a - b));
  assert.ok(pick.every((x) => x % 2 === 0 && x < 2000));
  assert.deepEqual(sampleIds([3, 1], 5), [3, 1]);
});

test('text boxes: which keys are shortcuts of VS Code', () => {
  const host = (combo: string, mac: boolean, o: { altGraph?: boolean; key?: string; isComposing?: boolean } = {}) => {
    const parts = combo.split('+');
    const k = parts.pop() as string;
    return isHostShortcut(
      {
        key: o.key ?? k,
        keyCode: /^[a-z]$/.test(k) ? k.toUpperCase().charCodeAt(0) : 0,
        ctrlKey: parts.includes('Ctrl'),
        metaKey: parts.includes('Cmd'),
        altKey: parts.includes('Alt'),
        shiftKey: parts.includes('Shift'),
        isComposing: !!o.isComposing,
        getModifierState: (m: string) => m === 'AltGraph' && !!o.altGraph,
      },
      mac,
    );
  };
  const only = (mac: boolean, keys: string[]) => keys.filter((k) => host(k, mac));
  const always = ['F1', 'Shift+F12', 'Ctrl+Tab', 'Ctrl+`'];
  assert.deepEqual(only(true, always), always);
  assert.deepEqual(only(false, always), always);
  const pc = ['Ctrl+p', 'Ctrl+Shift+p', 'Ctrl+s', 'Ctrl+w', 'Ctrl+b', 'Ctrl+k', 'Ctrl+Shift+f', 'Alt+z'];
  assert.deepEqual(only(false, pc), pc);
  const apple = ['Cmd+p', 'Cmd+Shift+p', 'Cmd+s', 'Cmd+w', 'Cmd+b', 'Cmd+k', 'Cmd+Shift+f', 'Ctrl+g', 'Ctrl+w'];
  assert.deepEqual(only(true, apple), apple);
  const typing = ['a', 'Shift+a', '?', 'Enter', 'Escape', 'Tab', 'Shift+Tab', 'ArrowLeft', 'Home', 'Shift'];
  assert.deepEqual(only(false, [...typing, 'Ctrl+a', 'Ctrl+c', 'Ctrl+v', 'Ctrl+x', 'Ctrl+z', 'Ctrl+Shift+z', 'Ctrl+y', 'Ctrl+f', 'Ctrl+g', 'Ctrl+ArrowLeft', 'Ctrl+Backspace', 'Ctrl+Enter']), []);
  // macOS: Option types characters, and Ctrl with a letter moves the caret.
  assert.deepEqual(only(true, [...typing, 'Cmd+c', 'Cmd+Shift+v', 'Cmd+z', 'Cmd+ArrowLeft', 'Alt+z', 'Alt+ArrowLeft', 'Ctrl+a', 'Ctrl+e', 'Ctrl+k', 'Ctrl+p']), []);
  assert.equal(host('Ctrl+Alt+q', false, { altGraph: true, key: '@' }), false);
  assert.equal(host('Ctrl+z', false, { key: 'я' }), false, 'undo in a Russian keyboard layout');
  assert.equal(host('F1', false, { isComposing: true }), false);
});

// The fast paths of large files (typed columns, scans in pieces, search in blocks) must give the
// same answers as reading every record. The files here are random, with everything that has its
// own rule: missing fields, null, mixed types, large integers, bad and blank lines, all line ends.
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterOf, filterOfWhere, planFilter } from '../../src/webview/filterPlan';
import { getAt, isObj, parseJson, RawNum, type JVal } from '../../src/webview/json';
import { type DocModel, K_VALUE, matchesRecord, parseQuery } from '../../src/webview/model';
import { parseSql } from '../../src/webview/sql';
import { evalWhere } from '../../src/webview/sqlWhere';
import { JQ, PATH_QUERIES } from './queries';
import { load, plainLines, randomFile, randomLine, rng } from './random';

function same(a: JVal | undefined, b: JVal | undefined): boolean {
  if (a instanceof RawNum || b instanceof RawNum) return a instanceof RawNum && b instanceof RawNum && a.src === b.src;
  return a === b || (a !== a && b !== b);
}

const PATHS = [['level'], ['n'], ['ms'], ['id'], ['mixed'], ['big'], ['frac'], ['user'], ['user', 'name'], ['user', 'age'], ['user', 'geo', 'lat'], ['loose'], ['loose', 'a'], ['tags'], ['ts'], ['nothing'], ['nothing', 'x']];

function checkColumns(m: DocModel, lines: string[], where: string): number {
  assert.equal(m.count, lines.length, where);
  const values = lines.map((l) => {
    try {
      return parseJson(l);
    } catch {
      return undefined;
    }
  });
  const names: string[] = [];
  let nonObject = false;
  values.forEach((v, i) => {
    assert.equal(m.scanText(i), lines[i], `${where} line ${i}`);
    if (v === undefined) return;
    if (!isObj(v)) nonObject = true;
    else for (const k in v) if (!names.includes(k)) names.push(k);
  });
  assert.deepEqual(m.columns, names, where);
  assert.equal(m.hasNonObject, nonObject, where);
  assert.equal(m.valid, values.filter((v) => v !== undefined).length, where);
  const store = m.columnStore;
  assert.equal(!!store, !nonObject, where);
  if (!store) return 0;
  let columns = 0;
  for (const path of PATHS) {
    const col = store.get(path);
    if (!col) continue;
    columns++;
    for (let i = 0; i < lines.length; i++) {
      const want = values[i] === undefined ? undefined : getAt(values[i] as JVal, path);
      const got = col.value(i);
      assert.ok(same(got, want), `${where} ${path.join('.')} line ${i}: ${String(got)} is not ${JSON.stringify(want)}`);
    }
  }
  return columns;
}

test('columns hold the same values as the records', () => {
  for (let seed = 1; seed <= 60; seed++) {
    const rand = rng(seed);
    const data = randomFile(rand, 20 + Math.floor(rand() * 1500), {
      eol: seed % 4 === 0 ? ['\r\n'] : seed % 4 === 1 ? ['\n', '\r\n', '\r'] : ['\n'],
      bom: seed % 5 === 0,
      objects: seed % 7 !== 0,
    });
    const m = load(rand, data, seed % 3 === 0 ? 300 : 20_000, seed % 2);
    const columns = checkColumns(m, plainLines(data), `seed ${seed}`);
    if (seed % 7) assert.ok(columns >= 6, `seed ${seed}: ${columns} columns`);
  }
});

const SQL = ["level = 'error'", 'n > 100 AND ms < 50', "level LIKE 'e%'", 'mixed IS NULL', 'mixed IS NOT NULL OR n < 5', "NOT (level = 'error')", "level IN ('warn','info')", 'mixed = 1', 'mixed != 1', "mixed = '1'", 'user.age >= 10 AND user.age <= 20', 'big > 5', "nothing = 'x'", 'ms = 0'];

test('filters on columns give the same answer as filters on records', () => {
  let exact = 0;
  let cut = 0;
  for (let seed = 100; seed < 130; seed++) {
    const rand = rng(seed);
    const data = randomFile(rand, 1200, { objects: true });
    const m = load(rand, data, 20_000, 0.7);
    const kinds = m.recordKinds();
    const store = m.columnStore;
    assert.ok(store);
    const check = (name: string, plan: ReturnType<typeof planFilter>, want: (i: number) => boolean) => {
      const marks = new Uint8Array(m.count).fill(1);
      if (plan.mark) {
        for (let from = 0; from < m.count; from += 500) {
          const to = Math.min(m.count, from + 500);
          plan.mark(from, to, marks.subarray(from, to));
        }
        if (plan.exact) exact++;
        else cut++;
      }
      for (let i = 0; i < m.count; i++) {
        if (kinds[i] !== K_VALUE) continue;
        const yes = want(i);
        const right = plan.exact ? (marks[i] === 1) === yes : !yes || marks[i] === 1;
        // The line is read for the message only when the check fails.
        if (!right) assert.fail(`seed ${seed}: ${name} line ${i}: ${m.line(i)}`);
        if (!yes || !plan.needles.length) continue;
        const line = m.line(i);
        if (!line.includes('\\')) for (const x of plan.needles) if (!line.includes(x)) assert.fail(`seed ${seed}: ${name} needle ${x} line ${i}: ${line}`);
      }
    };
    for (const text of [...JQ, ...PATH_QUERIES]) {
      const q = parseQuery(text, m);
      assert.ok(!q.error, `${text}: ${q.error}`);
      const f = filterOf(q);
      if (f) check(text, planFilter(f, store), (i) => matchesRecord(m, i, q));
    }
    for (const text of SQL) {
      const where = parseSql(`SELECT * FROM rows WHERE ${text}`).where;
      assert.ok(where, text);
      check(text, planFilter(filterOfWhere(where), store), (i) => evalWhere(where, m.scanValue(i) as JVal));
    }
  }
  assert.ok(exact > 1200, `${exact} exact plans`);
  assert.ok(cut > 20, `${cut} first cuts`);
});

test('columns stay right when lines change and the file grows', () => {
  for (let seed = 200; seed < 240; seed++) {
    const rand = rng(seed);
    const lines = Array.from({ length: 300 }, (_, i) => randomLine(rand, i, true, seed % 5 !== 0));
    let open = rand() < 0.5;
    const data = new TextEncoder().encode(lines.join('\n') + (open ? '' : '\n'));
    const m = load(rand, data, 2000, 0.6);
    let total = lines.join('\n') + (open ? '' : '\n');
    const text = () => {
      const l = total.split('\n');
      if (l[l.length - 1] === '') l.pop();
      return l;
    };
    // After an edit the model keeps its own text of the line; the file grows after the old bytes.
    const edits = new Map<number, string>();
    for (let round = 0; round < 12; round++) {
      if (rand() < 0.5) {
        const i = Math.floor(rand() * m.count);
        if (i === m.count - 1) continue;
        const next = randomLine(rand, i, true, seed % 5 !== 0);
        m.replaceLine(i, next);
        edits.set(i, next);
      } else {
        open = rand() < 0.5;
        const more = randomLine(rand, 1000 + round, false, true);
        const cut = open ? Math.floor(rand() * more.length) + 1 : more.length;
        const add = more.slice(0, cut) + (open ? '' : '\n');
        total += add;
        m.append(new TextEncoder().encode(add));
      }
      if (rand() < 0.3) continue;
      while (!m.parseSome(50));
      const now = text().map((l, i) => edits.get(i) ?? l);
      checkColumns(m, now, `seed ${seed} round ${round}`);
    }
  }
});

// The analysis panels and the grid on large files: they look at every record, in slices, and give
// the same answers as plain code over all records.
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChartJob } from '../../src/webview/charts';
import { StepsJob, type Job } from '../../src/webview/compute';
import { diffDatasets, diffSteps } from '../../src/webview/datasetDiff';
import { FieldProfiler, profileSteps, type Profile } from '../../src/webview/fields';
import { TimeSearch } from '../../src/webview/goto';
import { columnTotals, columnValues, compare, filterRows, filterTest, sortRows, valueKey, type Cell } from '../../src/webview/gridRows';
import { extractRecordEpochMs } from '../../src/webview/inspect';
import { getAt, isObj, parseJson, type JObj, type JVal } from '../../src/webview/json';
import { ByteStore, DocModel, K_VALUE } from '../../src/webview/model';
import { CrossTabJob, PivotJob } from '../../src/webview/pivot';
import { QualityJob } from '../../src/webview/quality';
import { ListRows, ModelRows } from '../../src/webview/rows';
import { scanChunk } from '../../src/webview/scan';
import { SchemaJob } from '../../src/webview/schema';
import { parseSql, SqlJob } from '../../src/webview/sql';
import { TimelineJob } from '../../src/webview/timeline';
import { TraceJob } from '../../src/webview/waterfall';
import { load, plainLines, randomFile, rng } from './random';

/** Runs a job in slices, like the view does. */
function run<J extends Job>(job: J, ms = 5): J {
  while (!job.step(ms));
  return job;
}

const steps = <T>(g: Generator<number, T>): T => run(new StepsJob(g)).value as T;

// ---------- one large file ----------

const N = 320_000;
const LEVELS = ['info', 'warn', 'error', 'debug'];
const START = Date.UTC(2026, 0, 1);
const level = (i: number) => LEVELS[(i * 7) % 11 % 4];
const ms = (i: number) => (i * 7919) % 5003;
const user = (i: number) => (i * 31) % 40_000;
const time = (i: number) => START + i * 250;
/** Every 1000th record is a copy of the one before it. */
const src = (i: number) => (i % 1000 === 999 ? i - 1 : i);

function bigModel(): DocModel {
  const store = new ByteStore();
  const m = new DocModel(store, true);
  const PART = 20_000;
  for (let from = 0; from < N; from += PART) {
    let text = '';
    for (let k = from; k < from + PART; k++) {
      const i = src(k);
      text += `{"ts":"${new Date(time(i)).toISOString()}","level":"${level(i)}","ms":${ms(i)},"user":${user(i)},"id":"r${i}"${i === N - 2 ? ',"late":1' : ''}}\n`;
    }
    const data = new TextEncoder().encode(text);
    m.appendScanned(data, scanChunk(data), from + PART >= N);
  }
  while (!m.parseSome(1000));
  return m;
}

const big = bigModel();
const all = Array.from({ length: N }, (_, k) => src(k));

test('large file: the columns are there', () => {
  assert.equal(big.count, N);
  assert.ok(big.columnStore);
});

test('large file: SQL reads every record', () => {
  const sql = (q: string, m = big) => run(new SqlJob(parseSql(q), new ModelRows(m))).result();
  assert.deepEqual(sql('SELECT COUNT(*) AS n FROM t').rows, [{ n: N }]);
  const users = new Set(all.map(user)).size;
  const distinct = sql('SELECT COUNT(DISTINCT user) AS n FROM t');
  assert.deepEqual([distinct.rows, distinct.estimated], [[{ n: users }], false]);
  const byLevel = sql("SELECT level, COUNT(*) AS n, SUM(ms) AS s FROM t WHERE ms > 100 GROUP BY level ORDER BY level");
  const want = [...LEVELS].sort().map((l) => {
    const hit = all.filter((i) => level(i) === l && ms(i) > 100);
    return { level: l, n: hit.length, s: hit.reduce((x, i) => x + ms(i), 0) };
  });
  assert.deepEqual(byLevel.rows, want);
  // The first rows of an order come from the whole file, and equal ones keep the order of the file.
  const top = sql('SELECT id, ms FROM t ORDER BY ms DESC LIMIT 5');
  const order = all.map((i) => ({ id: `r${i}`, ms: ms(i) })).sort((a, b) => b.ms - a.ms);
  assert.deepEqual(top.rows, order.slice(0, 5));
  assert.equal(top.totalMatched, N);
  assert.equal(top.capped, false);
  const rows = sql('SELECT id FROM t');
  assert.deepEqual([rows.rows.length, rows.capped], [250_000, true]);
});

test('large file: pivot and cross-tab count every record', () => {
  const p = run(new PivotJob(new ModelRows(big), ['level'], ['ms'])).result();
  assert.equal(p.totalRecords, N);
  for (const g of p.groups) {
    const hit = all.filter((i) => `${level(i)}` === g.label.replace(/"/g, ''));
    assert.equal(g.count, hit.length);
    assert.equal(g.sum, hit.reduce((x, i) => x + ms(i), 0));
    const sorted = hit.map(ms).sort((a, b) => a - b);
    assert.ok(Math.abs(g.p50 - sorted[Math.floor(sorted.length / 2)]) <= g.p50 * 0.02 + 1, `p50 ${g.p50}`);
  }
  const wide = run(new PivotJob(new ModelRows(big), ['user'], null)).result();
  assert.equal(wide.groups.length, new Set(all.map(user)).size);
  const x = run(new CrossTabJob(new ModelRows(big), ['level'], ['user'], null)).result();
  assert.equal(x.totalRecords, N);
  assert.equal(x.colCount, wide.groups.length);
  assert.equal(x.rowTotals.reduce((a, b) => a + b, 0), N);
});

test('large file: timeline, go to time, trace and schema reach the last record', () => {
  const td = run(new TimelineJob(big, 'ts')).result();
  assert.ok(td);
  assert.equal(td.counts.reduce((a, b) => a + b, 0), N);
  assert.deepEqual([td.minMs, td.maxMs], [time(0), time(src(N - 1))]);
  assert.equal(td.rowTimes[N - 5], time(src(N - 5)));
  const go = TimeSearch.of(big, new Date(time(N - 10)).toISOString());
  assert.equal(go && run(go).target, all.findIndex((i) => time(i) >= time(N - 10)));
  const trace = run(new TraceJob(big, ['user'], user(5))).result();
  assert.equal(trace.total, all.filter((i) => user(i) === user(5)).length);
  const same = run(new TraceJob(big, ['level'], 'error')).result();
  assert.deepEqual([same.total, same.spans.length], [all.filter((i) => level(i) === 'error').length, 2000]);
  const schema = run(new SchemaJob(new ModelRows(big)));
  assert.equal(schema.records, N);
  assert.ok(JSON.stringify([...(schema.schema.objectFields?.keys() ?? [])]).includes('late'));
});

test('large file: quality finds all duplicates', () => {
  const rep = run(new QualityJob(big)).result();
  assert.equal(rep.scannedRecords, N);
  const copies = all.flatMap((i, k) => (i === k ? [] : [k]));
  assert.deepEqual(rep.issues.find((x) => x.kind === 'dup-line')?.deletableIds, copies);
  assert.deepEqual(rep.issues.find((x) => x.kind === 'dup-key')?.deletableIds, copies);
});

test('large file: charts use every record', () => {
  const bar = run(new ChartJob(new ModelRows(big), { kind: 'bar', xPath: ['level'], yPath: ['ms'], metric: 'sum' }));
  assert.equal([...bar.bars.values()].reduce((a, b) => a + b.count, 0), N);
  assert.equal([...bar.bars.values()].reduce((a, b) => a + b.sum, 0), all.reduce((a, i) => a + ms(i), 0));
  const points = run(new ChartJob(new ModelRows(big), { kind: 'scatter', xPath: ['user'], yPath: ['ms'] }));
  assert.deepEqual([points.pointCount, points.points.length], [N, 2500]);
  // A fair sample has points from every part of the file.
  const late = points.points.filter((p) => p.line >= N / 2).length;
  assert.ok(late > 1100 && late < 1400, `${late} of 2500 points are from the second half`);
  const line = run(new ChartJob(new ModelRows(big), { kind: 'timeseries', xPath: ['ts'], yPath: ['ms'] }));
  assert.equal(line.samples.n, N);
  assert.ok(line.result().svg.includes('<svg'));
});

test('large file: sort, filter, values and totals of the grid', () => {
  const ids = Array.from({ length: N }, (_, i) => i);
  const read = (path: string) => {
    const c = big.columnStore?.get([path]);
    assert.ok(c, path);
    return (id: number) => c.value(id);
  };
  const byLevel = steps(sortRows(ids, [{ read: read('level'), dir: 1 }, { read: read('ms'), dir: -1 }]));
  const want = [...ids].sort((a, b) => level(src(a)).localeCompare(level(src(b))) || ms(src(b)) - ms(src(a)) || a - b);
  assert.deepEqual(byLevel, want);
  const f = { read: read('ms'), test: filterTest({ text: '', exclude: new Set(), min: '100', max: '200' }) };
  assert.deepEqual(steps(filterRows(ids, [f])), ids.filter((i) => ms(src(i)) >= 100 && ms(src(i)) <= 200));
  const values = steps(columnValues(ids, read('level'), [f]));
  assert.deepEqual(values.map((v) => [v.v, v.n]), [...LEVELS].sort().map((l) => [l, ids.filter((i) => level(src(i)) === l && ms(src(i)) >= 100 && ms(src(i)) <= 200).length]));
  assert.deepEqual(steps(columnTotals(ids, [read('ms')])), [{ filled: N, numbers: N, sum: all.reduce((a, i) => a + ms(i), 0) }]);
});

const profileOf = (m: DocModel, preview: (p: Profile) => void = () => undefined): Profile =>
  steps(
    profileSteps(
      {
        count: () => m.count,
        isBlank: (i) => m.isBlank(i),
        value: (i) => m.scanValue(i),
        columns: () => (m.columnStore ? { store: m.columnStore, records: m.valid } : undefined),
        complete: () => m.complete,
      },
      preview,
    ),
  );

test('large file: the field profile counts every record', () => {
  let previews = 0;
  const p = profileOf(big, (x) => {
    previews++;
    assert.equal(x.sampled, true);
  });
  assert.deepEqual([previews, p.sampled, p.records], [1, false, N]);
  const f = new Map(p.fields.map((x) => [x.label, x]));
  assert.deepEqual([...f.keys()], ['ts', 'level', 'ms', 'user', 'id', 'late']);
  assert.equal(f.get('late')?.count, 2);
  const byLevel = new Map(f.get('level')?.values.map((v) => [v.value, v.count]));
  for (const l of LEVELS) assert.equal(byLevel.get(l), all.filter((i) => level(i) === l).length);
  const n = f.get('ms')?.num;
  assert.ok(n);
  assert.equal(n.count, N);
  assert.equal(n.bins.reduce((a, b) => a + b.count, 0), N);
  assert.ok(Math.abs(n.avg - all.reduce((a, i) => a + ms(i), 0) / N) < 1e-6);
  assert.equal(f.get('id')?.sampled, true);
});

test('random files: the field profile is the same from columns and from records', () => {
  for (let seed = 600; seed < 603; seed++) {
    const rand = rng(seed);
    const lines = 24_000;
    const m = load(rand, randomFile(rand, lines, { wild: true }), 200_000, 0.7);
    const got = profileOf(m);
    const want = new FieldProfiler();
    for (let i = 0; i < m.count; i++) if (m.kind(i) === K_VALUE) want.add(m.scanValue(i) as JVal);
    assert.equal(got.records, want.records);
    const plain = (f: Profile['fields']) =>
      f
        .map((x) => ({
          label: x.label,
          count: x.count,
          type: x.type,
          types: Object.entries(x.types).sort(),
          num: x.num && !x.sampled ? [x.num.count, x.num.min + 0, x.num.max + 0, x.num.avg.toPrecision(9), x.num.bins.map((b) => b.count)] : undefined,
          top: x.sampled || x.distinctCapped ? undefined : x.values.map((v) => v.count),
        }))
        .sort((a, b) => (a.label < b.label ? -1 : 1));
    const g = plain(got.fields);
    const w = plain(want.result());
    g.forEach((x, i) => {
      if (x.num === undefined) w[i].num = undefined;
      if (x.top === undefined) w[i].top = undefined;
    });
    assert.deepEqual(g, w, `seed ${seed}`);
  }
});

test('two files with 300,000 records are compared', () => {
  const left: JVal[] = Array.from({ length: 300_000 }, (_, i) => ({ id: `k${i}`, ms: i % 100 }));
  const right: JVal[] = left.map((r, i) => (i === 299_999 ? { id: `k${i}`, ms: -1 } : r)).slice(1);
  const d = steps(diffSteps(left, right));
  assert.deepEqual([d.added, d.removed, d.modified], [0, 1, 1]);
  const few = diffDatasets(left.slice(0, 50), right.slice(0, 50));
  assert.deepEqual([few.added, few.removed], [1, 1]);
});

// ---------- random files ----------

const QUERIES = [
  'SELECT * FROM t',
  'SELECT level, n FROM t WHERE n > 100 ORDER BY n DESC, level LIMIT 40',
  'SELECT level, mixed, COUNT(*) AS c, SUM(ms) AS s, MIN(n) AS lo, MAX(n) AS hi, AVG(ms) AS a FROM t GROUP BY level, mixed ORDER BY c DESC',
  'SELECT COUNT(DISTINCT level) AS l, COUNT(DISTINCT id) AS i, COUNT(user.age) AS u FROM t',
  "SELECT user.name, COUNT(*) AS c FROM t WHERE level LIKE '%r%' OR mixed IS NULL GROUP BY user.name",
  'SELECT big, frac, loose FROM t WHERE big > 5 LIMIT 25',
];

test('random files: an analysis gives the same result with columns and without', () => {
  for (let seed = 400; seed < 424; seed++) {
    const rand = rng(seed);
    const data = randomFile(rand, 900, { objects: seed % 6 !== 0 });
    const m = load(rand, data, 20_000, 0.7);
    const values: JVal[] = [];
    const ids: number[] = [];
    plainLines(data).forEach((l, i) => {
      if (m.kind(i) !== K_VALUE) return;
      values.push(parseJson(l));
      ids.push(i);
    });
    const list = () => new ListRows(values);
    const rows = () => new ModelRows(m);
    for (const q of QUERIES) {
      const sql = parseSql(q);
      assert.deepEqual(run(new SqlJob(sql, rows()), 0).result(), run(new SqlJob(sql, list())).result(), `seed ${seed} ${q}`);
    }
    for (const [group, col, metric] of [
      [['level'], ['mixed'], ['ms']],
      [['mixed'], ['user', 'name'], null],
      [['loose'], ['big'], ['n']],
      [['frac'], ['nothing'], ['mixed']],
    ] as [string[], string[], string[] | null][]) {
      const where = `seed ${seed} ${group.join('.')}`;
      assert.deepEqual(run(new PivotJob(rows(), group, metric)).result(), run(new PivotJob(list(), group, metric)).result(), where);
      assert.deepEqual(run(new CrossTabJob(rows(), group, col, metric)).result(), run(new CrossTabJob(list(), group, col, metric)).result(), where);
      for (const kind of ['bar', 'timeseries'] as const) {
        const cfg = { kind, xPath: kind === 'bar' ? group : ['ts'], yPath: metric, metric: 'p95' as const };
        const [a, b] = [run(new ChartJob(rows(), cfg)), run(new ChartJob(list(), cfg))];
        assert.deepEqual(a.bars, b.bars, where);
        assert.deepEqual([a.samples.x, a.samples.y], [b.samples.x, b.samples.y], where);
      }
    }
    const at = values.map((v) => extractRecordEpochMs(v));
    const want = at.findIndex((x) => x !== undefined && x >= 1.7e12 + 400_000);
    const go = TimeSearch.of(m, new Date(1.7e12 + 400_000).toISOString());
    assert.equal(go && run(go).target, ids[want], `seed ${seed}`);
  }
});

test('random cells: the grid sorts like a comparison of two rows', () => {
  const pathsOf: string[][] = [['level'], ['n'], ['ms'], ['mixed'], ['big'], ['frac'], ['user'], ['loose'], ['nothing']];
  for (let seed = 500; seed < 530; seed++) {
    const rand = rng(seed);
    const size = seed % 3 ? 300 : 4000;
    const recs = plainLines(randomFile(rand, size, { wild: false })).map((l) => parseJson(l) as JObj);
    const ids = recs.map((_, i) => i).filter(() => rand() < 0.8);
    const sorts = Array.from({ length: 1 + (seed % 3) }, () => {
      const path = pathsOf[Math.floor(rand() * pathsOf.length)];
      const byRow = rand() < 0.1;
      return { read: byRow ? undefined : (id: number): Cell => getAt(recs[id], path), dir: (rand() < 0.5 ? 1 : -1) as 1 | -1 };
    });
    const want = [...ids].sort((a, b) => {
      for (const s of sorts) {
        const [x, y] = [s.read ? s.read(a) : a, s.read ? s.read(b) : b];
        if ((x === undefined) !== (y === undefined)) return x === undefined ? 1 : -1;
        const c = s.dir * compare(x, y);
        if (c) return c;
      }
      return a - b;
    });
    assert.deepEqual(steps(sortRows(ids, sorts)), want, `seed ${seed}`);
    const read = (id: number): Cell => getAt(recs[id], ['mixed']);
    const counts = new Map<string, number>();
    for (const id of ids) counts.set(valueKey(read(id)), (counts.get(valueKey(read(id))) ?? 0) + 1);
    assert.deepEqual(new Map(steps(columnValues(ids, read, [])).map((v) => [v.key, v.n])), counts, `seed ${seed}`);
    assert.ok(recs.every(isObj));
  }
});

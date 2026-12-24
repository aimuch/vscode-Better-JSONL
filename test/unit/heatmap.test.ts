// Commit heatmap: the git log parser and the counts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commitsToJsonl, GitLogParser, type HeatCommit } from '../../src/shared/gitLog';
import { bestPeriod, chooseModules, columnsOf, dayNumber, levelLimits, levelOf, MAX_COLUMNS, moduleTable, weekday } from '../../src/webview/heatmap/stats';
import { rng } from './random';

const head = (hash: string, day: string, subject: string, o: { parents?: string; refs?: string; author?: string } = {}) =>
  `\x01${hash}\x02${o.parents ?? 'p'}\x02${day}T23:30:00+08:00\x02${o.author ?? 'Ada'}\x02${o.refs ?? ''}\x02${subject}\0`;

const LOG =
  head('c4', '2026-03-04', 'Merge branch', { parents: 'a b', refs: 'tag: v2.0.0' }) +
  head('c3', '2026-03-03', 'move, "quotes" and 中文', { author: '王 小明' }) +
  '\n5\t1\t\0src/old/a.ts\0src/new/deep/er/a.ts\0' +
  '-\t-\tmedia/icon.png\0' +
  '900\t800\tpackage-lock.json\0' +
  '2\t0\t文档/说明 一.md\0' +
  '\0' +
  head('c2', '2026-02-28', 'no files') +
  head('c1', '2026-01-01', 'first', { parents: '', refs: 'tag: nightly, tag: v1.0.0' }) +
  '\n10\t0\tREADME.md\0' +
  '7\t3\tsrc/new/b.ts\0';

const commits: HeatCommit[] = [
  { hash: 'c4', day: '2026-03-04', author: 'Ada', subject: 'Merge branch', dirs: [], tags: ['v2.0.0'], merge: true },
  { hash: 'c3', day: '2026-03-03', author: '王 小明', subject: 'move, "quotes" and 中文', dirs: [['src/new/deep', 5, 1], ['文档', 2, 0]] },
  { hash: 'c2', day: '2026-02-28', author: 'Ada', subject: 'no files', dirs: [] },
  { hash: 'c1', day: '2026-01-01', author: 'Ada', subject: 'first', dirs: [['', 10, 0], ['src/new', 7, 3]], tags: ['nightly', 'v1.0.0'] },
];

test('git log: renames, binary files, lock files, tags, merges and any file name, in pieces of any size', () => {
  const next = rng(7);
  for (let round = 0; round < 200; round++) {
    const p = new GitLogParser();
    const out: HeatCommit[] = [];
    for (let i = 0; i < LOG.length; ) {
      const n = round ? 1 + Math.floor(next() * 40) : LOG.length;
      out.push(...p.push(LOG.slice(i, i + n)));
      i += n;
    }
    out.push(...p.end());
    assert.deepEqual(out, commits);
  }
});

test('git log: the history as JSON Lines', () => {
  const rows = commitsToJsonl(commits)
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[3], {
    date: '2026-01-01', hash: 'c1', author: 'Ada', subject: 'first', added: 17, deleted: 3, merge: false, tags: ['nightly', 'v1.0.0'],
    folders: [{ folder: '.', added: 10, deleted: 0 }, { folder: 'src/new', added: 7, deleted: 3 }],
  });
});

test('heatmap: a commit belongs to the next release, also when the tag is on a merge', () => {
  const cols = columnsOf([{ hash: 'c5', day: '2026-03-09', author: 'Ada', subject: 'new', dirs: [] }, ...commits], 'release');
  assert.deepEqual(cols.map((c) => [c.label, c.special ?? '', c.commits.map((x) => x.hash).join()]), [
    ['v1.0.0', '', 'c1'],
    ['v2.0.0', '', 'c3,c2'],
    ['', 'unreleased', 'c5'],
  ]);
});

test('heatmap: months and weeks, with the oldest ones together', () => {
  const list: HeatCommit[] = Array.from({ length: 40 }, (_, i) => ({ hash: `h${i}`, day: `${2026 - Math.floor(i / 12)}-${String(12 - (i % 12)).padStart(2, '0')}-15`, author: 'Ada', subject: '', dirs: [['a', 1, 0]] }));
  const cols = columnsOf(list, 'month');
  assert.equal(cols.length, MAX_COLUMNS);
  assert.deepEqual([cols[0].special, cols[0].from, cols[0].commits.length], ['earlier', '2023-09-15', 40 - MAX_COLUMNS + 1]);
  assert.equal(cols.at(-1)?.label, '2026-12');
  assert.deepEqual(columnsOf(commits, 'week').map((c) => c.label), ['2025-12-29', '2026-02-23', '2026-03-02']);
  assert.equal(weekday(dayNumber('2026-12-21')), 0);
  assert.equal(weekday(dayNumber('1969-12-29')), 0);
});

test('heatmap: large folders are split, and no changed line is lost', () => {
  const next = rng(11);
  const names = ['src', 'test', 'docs', 'src/app', 'src/app/ui', 'src/app/db', 'src/lib', '', ...Array.from({ length: 15 }, (_, i) => `pkg${i}`)];
  const list: HeatCommit[] = Array.from({ length: 3000 }, (_, i) => ({
    hash: String(i),
    day: new Date(Date.UTC(2026, 11, 20) - i * 3_600_000 * 5).toISOString().slice(0, 10),
    author: 'Ada',
    subject: '',
    dirs: [...new Set(Array.from({ length: 3 }, () => names[Math.floor(next() ** 2 * names.length)]))].map((d) => [d, Math.floor(next() * 50) * (d.startsWith('src') ? 9 : 1), Math.floor(next() * 20)] as [string, number, number]),
  }));
  const sum = (k: 1 | 2) => list.reduce((n, c) => n + c.dirs.reduce((m, d) => m + d[k], 0), 0);
  const chosen = chooseModules(list).map((m) => (m.direct ? `${m.path}/*` : m.path));
  assert.ok(chosen.includes('src/*') && chosen.includes('src/lib'), chosen.join());
  for (const period of ['release', 'month', 'week'] as const) {
    const { modules, columns } = moduleTable(list, period);
    assert.equal(modules.length, 10);
    assert.ok(modules[9].other);
    assert.deepEqual([modules.reduce((n, m) => n + m.added, 0), modules.reduce((n, m) => n + m.deleted, 0)], [sum(1), sum(2)]);
    columns.forEach((c, k) => assert.equal(modules.reduce((n, m) => n + m.cells[k].added + m.cells[k].deleted, 0), c.total));
  }
});

test('heatmap: color levels', () => {
  assert.deepEqual(levelLimits([0, 0], 4), []);
  assert.equal(levelOf(0, [], 4), 0);
  // One huge value does not make the others pale.
  const limits = levelLimits([1, 2, 3, 4, 5, 6, 7, 100000], 4);
  assert.deepEqual([1, 3, 5, 7, 100000].map((v) => levelOf(v, limits, 4)), [1, 2, 3, 4, 4]);
  // Few different values: the largest still gets the strongest color.
  assert.equal(levelOf(1, levelLimits([1, 1], 4), 4), 4);
  assert.deepEqual([1, 2].map((v) => levelOf(v, levelLimits([1, 1, 2], 4), 4)), [3, 4]);
});

test('heatmap: the first choice of columns fits the history', () => {
  assert.equal(bestPeriod(commits), 'release');
  const bare = commits.map(({ tags: _, ...c }) => c);
  assert.equal(bestPeriod(bare), 'week');
  assert.equal(bestPeriod([...bare, { ...bare[0], day: '2025-06-01' }]), 'month');
  assert.equal(bestPeriod([]), 'week');
});

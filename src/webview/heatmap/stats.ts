// Counts for the commit heatmap: days, and modules by release, month or week. No DOM here.
import type { HeatCommit } from '../../shared/gitLog';

export interface Lines {
  added: number;
  deleted: number;
}

export type Period = 'release' | 'month' | 'week';

export interface Column {
  key: string;
  /** Release, "2026-10" or the Monday of the week. Empty for the special columns. */
  label: string;
  special?: 'earlier' | 'unreleased';
  from: string;
  to: string;
  commits: HeatCommit[];
  total: number;
}

export interface Module extends Lines {
  /** Folder path; '' holds the files in the root folder. */
  path: string;
  /** Holds the small modules together. */
  other?: boolean;
  /** Holds the files directly in the folder: its subfolders are modules themselves. */
  direct?: boolean;
  cells: Lines[];
}

export interface ModuleTable {
  columns: Column[];
  modules: Module[];
}

const MAX_MODULES = 10;
export const MAX_COLUMNS = 16;

export const linesOf = (c: HeatCommit): Lines => {
  let added = 0;
  let deleted = 0;
  for (const d of c.dirs) {
    added += d[1];
    deleted += d[2];
  }
  return { added, deleted };
};

const DAY = 86_400_000;
/** Days are counted in UTC, so daylight saving time never makes one longer. */
export const dayNumber = (day: string): number => Date.parse(`${day}T00:00:00Z`) / DAY;
export const dayName = (n: number): string => new Date(n * DAY).toISOString().slice(0, 10);
/** 0 is Monday. */
export const weekday = (n: number): number => (((n + 3) % 7) + 7) % 7;

/**
 * Limits of the color levels: the quarters of the values above zero. One huge commit
 * then does not make all the other days pale. Level k (from 1) starts at limits[k - 1].
 */
export function levelLimits(values: number[], levels: number): number[] {
  const v = values.filter((x) => x > 0).sort((a, b) => a - b);
  if (!v.length) return [];
  const out = [v[0]];
  for (let k = 1; k < levels; k++) {
    const x = v[Math.min(v.length - 1, Math.floor((k * v.length) / levels))];
    if (x > out[out.length - 1]) out.push(x);
  }
  return out;
}

/** 0 for nothing, else 1 to `levels`; the largest values always get the strongest color. */
export function levelOf(value: number, limits: number[], levels: number): number {
  if (value <= 0 || !limits.length) return 0;
  let k = 0;
  while (k < limits.length && value >= limits[k]) k++;
  return Math.max(1, k + (levels - limits.length));
}

/**
 * Chooses the folders to show: the folders of the root, and in place of a folder with a large part
 * of all changes, its subfolders.
 */
export function chooseModules(commits: readonly HeatCommit[]): { path: string; direct?: boolean }[] {
  const totals = new Map<string, number>();
  let all = 0;
  for (const c of commits) {
    for (const [dir, a, d] of c.dirs) {
      all += a + d;
      // A folder holds its subfolders; '' stands only for files in the root folder.
      if (!dir) totals.set('', (totals.get('') ?? 0) + a + d);
      for (let i = dir.length; i > 0; i = dir.lastIndexOf('/', i - 1)) {
        const p = dir.slice(0, i);
        totals.set(p, (totals.get(p) ?? 0) + a + d);
      }
    }
  }
  const children = new Map<string, string[]>();
  for (const p of totals.keys()) {
    const cut = p.lastIndexOf('/');
    if (cut < 0) continue;
    const parent = p.slice(0, cut);
    children.set(parent, [...(children.get(parent) ?? []), p]);
  }
  const chosen = new Map<string, { path: string; direct?: boolean }>();
  for (const p of totals.keys()) if (!p.includes('/')) chosen.set(p, { path: p });
  const size = (p: string) => totals.get(p) ?? 0;
  // Folders that do not fit are shown together as "Other", so a split may give more than there is room for.
  for (let splits = 0; splits < 8; splits++) {
    const big = [...chosen.values()]
      .filter((m) => !m.direct && size(m.path) > all * 0.35 && children.has(m.path))
      .sort((a, b) => size(b.path) - size(a.path))[0];
    if (!big) break;
    const kids = children.get(big.path) as string[];
    // What is left are the files directly in the folder.
    if (size(big.path) > kids.reduce((n, k) => n + size(k), 0)) chosen.set(big.path, { path: big.path, direct: true });
    else chosen.delete(big.path);
    for (const k of kids) chosen.set(k, { path: k });
  }
  return [...chosen.values()];
}

/** The columns, oldest first. `commits` come newest first, as `git log` gives them. */
export function columnsOf(commits: readonly HeatCommit[], period: Period): Column[] {
  const cols: Column[] = [];
  const byKey = new Map<string, Column>();
  let release = '';
  for (const c of commits) {
    if (period === 'release' && c.tags) release = c.tags.find((x) => /^v?\d/.test(x)) ?? c.tags[0];
    if (c.merge) continue;
    const key = period === 'release' ? release : period === 'month' ? c.day.slice(0, 7) : dayName(dayNumber(c.day) - weekday(dayNumber(c.day)));
    let col = byKey.get(key);
    if (!col) {
      col = { key, label: key, from: c.day, to: c.day, commits: [], total: 0 };
      if (!key) col.special = 'unreleased';
      byKey.set(key, col);
      cols.push(col);
    }
    col.commits.push(c);
    if (c.day < col.from) col.from = c.day;
    if (c.day > col.to) col.to = c.day;
  }
  // Author dates are not in log order.
  if (period !== 'release') cols.sort((a, b) => (a.key < b.key ? 1 : -1));
  if (cols.length > MAX_COLUMNS) {
    const old = cols.splice(MAX_COLUMNS - 1);
    cols.push({
      key: '<earlier>',
      label: '',
      special: 'earlier',
      from: old.reduce((x, c) => (c.from < x ? c.from : x), old[0].from),
      to: old.reduce((x, c) => (c.to > x ? c.to : x), old[0].to),
      commits: old.flatMap((c) => c.commits),
      total: 0,
    });
  }
  return cols.reverse();
}

/** Which module each folder belongs to: the nearest one above it. */
export function moduleFinder(modules: readonly { path: string }[]): (dir: string) => number {
  const index = new Map(modules.map((m, i) => [m.path, i]));
  const known = new Map<string, number>();
  return (dir) => {
    let at = known.get(dir);
    if (at === undefined) {
      at = index.get(dir) ?? -1;
      for (let i = dir.lastIndexOf('/'); at < 0 && i > 0; i = dir.lastIndexOf('/', i - 1)) at = index.get(dir.slice(0, i)) ?? -1;
      known.set(dir, at);
    }
    return at;
  };
}

export function moduleTable(commits: readonly HeatCommit[], period: Period): ModuleTable {
  const columns = columnsOf(commits, period);
  const chosen = chooseModules(commits.filter((c) => !c.merge));
  const find = moduleFinder(chosen);
  const rows: Module[] = chosen.map((m) => ({ ...m, added: 0, deleted: 0, cells: columns.map(() => ({ added: 0, deleted: 0 })) }));
  columns.forEach((col, k) => {
    for (const c of col.commits) {
      for (const [dir, a, d] of c.dirs) {
        const row = rows[find(dir)];
        row.cells[k].added += a;
        row.cells[k].deleted += d;
        row.added += a;
        row.deleted += d;
        col.total += a + d;
      }
    }
  });
  rows.sort((a, b) => b.added + b.deleted - (a.added + a.deleted));
  if (rows.length > MAX_MODULES) {
    const rest = rows.splice(MAX_MODULES - 1);
    const other: Module = { path: '', other: true, added: 0, deleted: 0, cells: columns.map(() => ({ added: 0, deleted: 0 })) };
    for (const r of rest) {
      other.added += r.added;
      other.deleted += r.deleted;
      r.cells.forEach((c, k) => {
        other.cells[k].added += c.added;
        other.cells[k].deleted += c.deleted;
      });
    }
    rows.push(other);
  }
  return { columns, modules: rows };
}

/** The most useful columns for this history. */
export function bestPeriod(commits: readonly HeatCommit[]): Period {
  const releases = commits.filter((c) => c.tags).length;
  if (releases >= 2) return 'release';
  if (commits.length < 2) return 'week';
  let from = commits[0].day;
  let to = from;
  for (const c of commits) {
    if (c.day < from) from = c.day;
    if (c.day > to) to = c.day;
  }
  return dayNumber(to) - dayNumber(from) > 100 ? 'month' : 'week';
}

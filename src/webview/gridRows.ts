// What the grid does with every row: filter, sort, the values of a column, and the totals.
// All of it runs in steps (see StepsJob), so a table with millions of rows never blocks the view.
import type { ColFilter } from './app';
import { compareNumbers, isContainer, parseNumLiteral, plainText, RawNum, sizeOf, type JObj, type JVal } from './json';
import { compactJson } from './query';
import { t } from '../shared/i18n';

/**
 * An object or array in a column that was read for sorting or filtering: its size and compact text
 * (cut at 2 000 characters), not the value itself, so a column of a large file stays small.
 */
export class Shape {
  constructor(
    readonly arr: boolean,
    readonly size: number,
    readonly text: string,
  ) {}
}

export type Cell = JVal | Shape | undefined;

/** Reads the cell of a row in one column. */
export type CellReader = (id: number) => Cell;

export function shapeOf(v: JVal | undefined): Cell {
  return v !== undefined && isContainer(v) ? new Shape(Array.isArray(v), sizeOf(v), compactJson(v).slice(0, 2000)) : v;
}

/** Filter key of a missing cell. */
const MISSING = '\u0000';

/** Rows between two looks at the clock. */
const STEP = 512;

/** Key that groups equal cells in a column filter. Strings and numbers never share a key. */
export function valueKey(v: Cell): string {
  if (v === undefined) return MISSING;
  if (v instanceof Shape) return 'j' + v.text;
  if (v === null) return 'z';
  if (typeof v === 'boolean') return v ? 'b1' : 'b0';
  if (typeof v === 'number' || v instanceof RawNum) return 'n' + plainText(v);
  if (typeof v === 'string') return 's' + v;
  return 'j' + compactJson(v);
}

/** Text a column filter searches: the shown text, or compact JSON for objects and arrays. */
export function cellText(v: Cell): string {
  if (v === undefined) return '';
  if (v instanceof Shape) return v.text;
  return isContainer(v) ? compactJson(v) : plainText(v);
}

export function valueLabel(v: Cell): string {
  if (v === undefined) return t('(missing)');
  if (v === '') return t('(empty string)');
  return cellText(v);
}

// ---------- order ----------

const NUMBER = 0;
const STRING = 1;
const GONE = 6;

/** Types sort in this order. */
function rank(v: Cell): number {
  if (v === undefined) return GONE;
  if (v === null) return 5;
  if (typeof v === 'number' || v instanceof RawNum) return NUMBER;
  if (typeof v === 'string') return STRING;
  if (typeof v === 'boolean') return 2;
  return 3;
}

const collator = new Intl.Collator();

/** The order of two cells. */
export function compare(a: Cell, b: Cell): number {
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (ra === NUMBER) return compareNumbers(a as number | RawNum, b as number | RawNum);
  if (ra === STRING) return collator.compare(a as string, b as string);
  if (ra === 2) return Number(a) - Number(b);
  if (ra === 3) return sizeOfCell(a) - sizeOfCell(b);
  return 0;
}

const sizeOfCell = (v: Cell): number => (v instanceof Shape ? v.size : sizeOf(v as JObj));

/** Sorts in steps: parts with the built-in sort, then merges. Stable. */
export function* sortSteps<T>(items: T[], cmp: (a: T, b: T) => number): Generator<number, T[]> {
  const n = items.length;
  const PART = 1024;
  let from = new Array<T>(n);
  for (let i = 0; i < n; i += PART) {
    const part = items.slice(i, i + PART).sort(cmp);
    for (let k = 0; k < part.length; k++) from[i + k] = part[k];
    yield 0;
  }
  let to = new Array<T>(n);
  for (let size = PART; size < n; size *= 2) {
    for (let lo = 0; lo < n; lo += size * 2) {
      const mid = Math.min(lo + size, n);
      const hi = Math.min(lo + size * 2, n);
      let a = lo;
      let b = mid;
      for (let k = lo; k < hi; k++) {
        to[k] = b >= hi || (a < mid && cmp(from[a], from[b]) <= 0) ? from[a++] : from[b++];
        if ((k & 1023) === 1023) yield 0;
      }
    }
    [from, to] = [to, from];
  }
  return from;
}

export interface RowSort {
  /** Undefined: by the row number. */
  read: CellReader | undefined;
  dir: 1 | -1;
}

/** Numbers that sort like the cells of a column: first by type, then by value. */
interface SortKeys {
  types: Uint8Array;
  values: Float64Array;
}

function* sortKeys(ids: readonly number[], read: CellReader): Generator<number, SortKeys> {
  const n = ids.length;
  const types = new Uint8Array(n);
  const values = new Float64Array(n);
  // Different texts, and numbers that a double cannot hold exactly, get their place in the order.
  const texts = new Map<string, number>();
  const exact: { v: RawNum; at: number }[] = [];
  for (let i = 0; i < n; i++) {
    if ((i & (STEP - 1)) === 0) yield (i / n) * 0.7;
    const v = read(ids[i]);
    const type = (types[i] = rank(v));
    if (typeof v === 'number') values[i] = v;
    else if (type === STRING) {
      let k = texts.get(v as string);
      if (k === undefined) texts.set(v as string, (k = texts.size));
      values[i] = k;
    } else if (type === 2) values[i] = Number(v);
    else if (type === 3) values[i] = sizeOfCell(v);
    else if (v instanceof RawNum) exact.push({ v, at: i });
  }
  if (texts.size) {
    const place = yield* places([...texts.keys()], collator.compare);
    for (let i = 0; i < n; i++) {
      if (types[i] === STRING) values[i] = place[values[i]];
      if ((i & 65535) === 65535) yield 0.85;
    }
  }
  if (exact.length) {
    const all = new Map<string, { v: number | RawNum; k: number }>();
    const kOf = (v: number | RawNum): number => {
      const key = plainText(v);
      let e = all.get(key);
      if (!e) all.set(key, (e = { v, k: all.size }));
      return e.k;
    };
    const raw = new Map(exact.map((x) => [x.at, x.v]));
    for (let i = 0; i < n; i++) {
      if (types[i] === NUMBER) values[i] = kOf(raw.get(i) ?? values[i]);
      if ((i & (STEP - 1)) === 0) yield 0.85;
    }
    const place = yield* places([...all.values()].map((e) => e.v), compareNumbers);
    for (let i = 0; i < n; i++) if (types[i] === NUMBER) values[i] = place[values[i]];
  }
  return { types, values };
}

/** The place of every item in the order. Items that compare equal share a place. */
function* places<T>(items: T[], cmp: (a: T, b: T) => number): Generator<number, Float64Array> {
  const order = yield* sortSteps(
    items.map((_, k) => k),
    (a, b) => cmp(items[a], items[b]),
  );
  const out = new Float64Array(items.length);
  let place = 0;
  for (let i = 0; i < order.length; i++) {
    if (i && cmp(items[order[i - 1]], items[order[i]]) !== 0) place = i;
    out[order[i]] = place;
    if ((i & 1023) === 1023) yield 0.8;
  }
  return out;
}

/**
 * Sorts rows. The key of each cell is a number, so this is a radix sort: it does not compare rows,
 * and rows that are equal keep their order. The last sort goes first, the main one last.
 */
export function* sortRows(ids: readonly number[], sorts: readonly RowSort[]): Generator<number, number[]> {
  const n = ids.length;
  let order = new Uint32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  let spare = new Uint32Array(n);

  const pass = function* (digit: (k: number) => number, counts: Uint32Array): Generator<number, void> {
    let at = 0;
    for (let d = 0; d < counts.length; d++) {
      const c = counts[d];
      counts[d] = at;
      at += c;
    }
    for (let i = 0; i < n; i++) {
      const k = order[i];
      spare[counts[digit(k)]++] = k;
      if ((i & 65535) === 65535) yield 0.9;
    }
    [order, spare] = [spare, order];
  };

  for (let s = sorts.length - 1; s >= 0; s--) {
    const { read, dir } = sorts[s];
    let types: Uint8Array | undefined;
    let values: Float64Array;
    if (read) ({ types, values } = yield* sortKeys(ids, read));
    else values = Float64Array.from(ids);
    // The bits of a double, changed so that they sort as an unsigned number.
    const bits = new Uint32Array(values.buffer);
    for (let i = 0; i < n; i++) {
      values[i] += 0; // -0 is equal to 0
      const down = types && types[i] === GONE ? false : dir < 0;
      const neg = bits[i * 2 + 1] >>> 31 === 1;
      const flip = neg !== down ? 0xffffffff : 0;
      bits[i * 2] ^= flip;
      bits[i * 2 + 1] ^= down ? flip ^ 0x80000000 : neg ? flip : 0x80000000;
      if ((i & 65535) === 65535) yield 0.88;
    }
    for (let word = 0; word < 2; word++) {
      for (let shift = 0; shift < 32; shift += 11) {
        const digit = (k: number) => (bits[k * 2 + word] >>> shift) & 2047;
        const counts = new Uint32Array(2048);
        for (let i = 0; i < n; i++) counts[digit(i)]++;
        yield 0.9;
        if (n && counts[digit(0)] !== n) yield* pass(digit, counts);
      }
    }
    if (types) {
      const byType = types;
      // Missing cells stay at the end in both directions.
      const digit = (k: number) => (byType[k] === GONE ? 7 : dir < 0 ? GONE - byType[k] : byType[k]);
      const counts = new Uint32Array(8);
      for (let i = 0; i < n; i++) counts[digit(i)]++;
      if (n && counts[digit(0)] !== n) yield* pass(digit, counts);
    }
  }
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) out[i] = ids[order[i]];
  return out;
}

// ---------- filters ----------

/** Different values a filter remembers its answer for. */
const REMEMBER = 100_000;

/** The test of a column filter. A value that comes again is not tested again. */
export function filterTest(f: ColFilter): (v: Cell) => boolean {
  const text = f.text.toLowerCase();
  const bound = (s: string | undefined) => (s !== undefined && s !== '' && !Number.isNaN(Number(s)) ? parseNumLiteral(s) : undefined);
  const min = bound(f.min);
  const max = bound(f.max);
  const test = (v: Cell): boolean => {
    if (min !== undefined || max !== undefined) {
      if (typeof v !== 'number' && !(v instanceof RawNum)) return false;
      if (min !== undefined && compareNumbers(v, min) < 0) return false;
      if (max !== undefined && compareNumbers(v, max) > 0) return false;
    }
    if (f.exclude.size && f.exclude.has(valueKey(v))) return false;
    return !text || cellText(v).toLowerCase().includes(text) || valueLabel(v).toLowerCase().includes(text);
  };
  const known = new Map<Cell, boolean>();
  return (v) => {
    if (typeof v === 'object' && v !== null) return test(v);
    let ok = known.get(v);
    if (ok === undefined) {
      ok = test(v);
      if (known.size < REMEMBER) known.set(v, ok);
    }
    return ok;
  };
}

export interface RowFilter {
  read: CellReader;
  test: (v: Cell) => boolean;
}

export function* filterRows(ids: readonly number[], filters: readonly RowFilter[]): Generator<number, readonly number[]> {
  if (!filters.length) return ids;
  const out: number[] = [];
  for (let i = 0; i < ids.length; i++) {
    if ((i & (STEP - 1)) === 0) yield i / ids.length;
    const id = ids[i];
    if (filters.every((f) => f.test(f.read(id)))) out.push(id);
  }
  return out;
}

export interface FilterValue {
  key: string;
  v: Cell;
  n: number;
  /** Position in the sorted list. */
  i: number;
  /** Lower-case cell text, for the search box. */
  text: string;
}

/** The different values of a column, sorted, with their counts, among the rows that pass `others`. */
export function* columnValues(ids: readonly number[], read: CellReader, others: readonly RowFilter[]): Generator<number, FilterValue[]> {
  const byKey = new Map<string, FilterValue>();
  const byValue = new Map<Cell, FilterValue>();
  for (let i = 0; i < ids.length; i++) {
    if ((i & (STEP - 1)) === 0) yield (i / ids.length) * 0.8;
    const id = ids[i];
    if (others.length && !others.every((f) => f.test(f.read(id)))) continue;
    const v = read(id);
    let e = byValue.get(v);
    if (!e) {
      const key = valueKey(v);
      e = byKey.get(key);
      if (!e) byKey.set(key, (e = { key, v, n: 0, i: 0, text: cellText(v).toLowerCase() }));
      if (typeof v !== 'object' || v === null) byValue.set(v, e);
    }
    e.n++;
  }
  // A missing cell has the last rank, so it is at the end.
  const out = yield* sortSteps([...byKey.values()], (a, b) => compare(a.v, b.v) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  out.forEach((x, i) => (x.i = i));
  return out;
}

// ---------- totals ----------

export interface ColumnTotal {
  /** Cells that are there and not null. */
  filled: number;
  numbers: number;
  sum: number;
}

export function* columnTotals(ids: readonly number[], reads: readonly CellReader[]): Generator<number, ColumnTotal[]> {
  const out = reads.map(() => ({ filled: 0, numbers: 0, sum: 0 }));
  // Few rows at a time: a row can have hundreds of columns.
  const every = Math.max(1, Math.floor(STEP / Math.max(1, reads.length)));
  for (let i = 0; i < ids.length; i++) {
    if (i % every === 0) yield i / ids.length;
    for (let c = 0; c < reads.length; c++) {
      const v = reads[c](ids[i]);
      if (v === undefined || v === null) continue;
      const o = out[c];
      o.filled++;
      const x = typeof v === 'number' ? v : v instanceof RawNum ? Number(v.src) : NaN;
      if (!Number.isFinite(x)) continue;
      o.numbers++;
      o.sum += x;
    }
  }
  return out;
}

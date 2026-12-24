// Field profile of a JSON Lines file: which fields exist, how often, their types, top values and number
// distribution. The Fields sidebar shows it, and Pivot / Charts use it to pick useful default fields.
import type { JsonPath } from '../shared/protocol';
import { COLUMN_DEPTH, T_OBJECT, type Column, type ColumnStore } from './columns';
import { isObj, pathToJq, RawNum, type JObj, type JVal } from './json';
import { formatPathLabel } from './pivot';

export type FieldType = 'string' | 'number' | 'boolean' | 'null' | 'object' | 'array';

export interface FieldValue {
  /** Type-tagged key: the string "1" and the number 1 are different values. */
  key: string;
  label: string;
  value: JVal;
  count: number;
}

export interface FieldStat {
  path: JsonPath;
  label: string;
  /** Records that have this field. */
  count: number;
  types: Partial<Record<FieldType, number>>;
  /** The type most values have. */
  type: FieldType;
  /** Different values seen; a lower bound when `distinctCapped`. */
  distinct: number;
  distinctCapped: boolean;
  /** The values come from a sample of the records (the counts of the field do not). */
  sampled?: boolean;
  /** Most frequent values first. */
  values: FieldValue[];
  num?: { count: number; min: number; max: number; avg: number; bins: NumberBin[] };
}

export interface NumberBin {
  from: number;
  to: number;
  count: number;
}

/** The types of a column, in the order of its counters. */
const TYPE_OF_COLUMN: readonly FieldType[] = ['string', 'number', 'boolean', 'null', 'object', 'array'];

const MAX_DEPTH = 4;
const MAX_FIELDS = 400;
const MAX_DISTINCT = 2000;
/** Numbers kept per field for the histogram, when the records are read one by one. */
const MAX_NUMBERS = 200_000;
/** Longer strings are text, not categories: they are counted but not kept as values. */
const MAX_VALUE_LEN = 160;
const TOP_VALUES = 8;
const BINS = 16;

interface Acc {
  path: JsonPath;
  count: number;
  types: Partial<Record<FieldType, number>>;
  values: Map<string, FieldValue>;
  capped: boolean;
  nums: number[];
  numCount: number;
  sum: number;
  min: number;
  max: number;
  bins?: NumberBin[];
  sampled?: boolean;
}

const newAcc = (path: JsonPath): Acc => ({ path, count: 0, types: {}, values: new Map(), capped: false, nums: [], numCount: 0, sum: 0, min: Infinity, max: -Infinity });

function typeOf(v: JVal): FieldType {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (v instanceof RawNum) return 'number';
  return typeof v as FieldType;
}

export class FieldProfiler {
  private readonly acc = new Map<string, Acc>();
  /** Records added so far. */
  records = 0;

  add(record: JVal): void {
    this.records++;
    if (isObj(record)) this.walk(record, [], '', 1);
  }

  private walk(obj: JObj, parent: JsonPath, parentKey: string, depth: number): void {
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      const key = `${parentKey}\u0000${k}`;
      let a = this.acc.get(key);
      if (!a) {
        if (this.acc.size >= MAX_FIELDS) continue;
        a = newAcc([...parent, k]);
        this.acc.set(key, a);
      }
      a.count++;
      const type = typeOf(v);
      a.types[type] = (a.types[type] ?? 0) + 1;
      if (isObj(v)) {
        if (depth < MAX_DEPTH) this.walk(v, a.path, key, depth + 1);
        continue;
      }
      if (type === 'array') continue;
      this.tally(a, v, type);
    }
  }

  private tally(a: Acc, v: JVal, type: FieldType): void {
    if (type === 'number') {
      const n = v instanceof RawNum ? Number(v.src) : (v as number);
      if (Number.isFinite(n)) {
        a.numCount++;
        a.sum += n;
        if (n < a.min) a.min = n;
        if (n > a.max) a.max = n;
        // Reservoir sample: the histogram stays fair for files with millions of numbers.
        if (a.nums.length < MAX_NUMBERS) a.nums.push(n);
        else {
          const j = Math.floor(Math.random() * a.numCount);
          if (j < MAX_NUMBERS) a.nums[j] = n;
        }
      }
    }
    this.addValue(a, v, type, 1);
  }

  /** `n` more records have the value `v`. */
  private addValue(a: Acc, v: JVal, type: FieldType, n: number): void {
    const label = typeof v === 'string' ? v : v instanceof RawNum ? v.src : String(v);
    if (label.length > MAX_VALUE_LEN) {
      a.capped = true;
      return;
    }
    const key = `${type[0]}${type[1]}:${label}`;
    const cur = a.values.get(key);
    if (cur) cur.count += n;
    else if (a.values.size < MAX_DISTINCT) a.values.set(key, { key, label, value: v, count: n });
    else a.capped = true;
  }

  /** Every field that was found is in the store, so its counts can come from there. */
  private covers(store: ColumnStore): boolean {
    if (!store.knowsAllFields) return false;
    for (const a of this.acc.values()) if (!store.stats(a.path)) return false;
    // Objects at the deepest level of the store can have fields it does not know.
    for (const c of store.all()) if (c.path.length >= COLUMN_DEPTH && c.path.length < MAX_DEPTH && c.types[T_OBJECT]) return false;
    return true;
  }

  /**
   * Takes the numbers of all records from the columns: `this` holds a sample of the records, which
   * gives the order of the fields. A column with too many different texts keeps the values of the sample.
   */
  *addColumns(store: ColumnStore, records: number): Generator<number, boolean> {
    if (!this.covers(store)) return false;
    this.records = records;
    const columns = [...store.all()].filter((c) => c.count > 0);
    for (let k = 0; k < columns.length; k++) {
      const c = columns[k];
      const key = c.path.map((x) => `\u0000${x}`).join('');
      const before = this.acc.get(key);
      if (!before && this.acc.size >= MAX_FIELDS) continue;
      const a = before && c.dead ? before : newAcc(c.path);
      a.count = c.count;
      a.types = {};
      c.types.forEach((n, i) => {
        if (n) a.types[TYPE_OF_COLUMN[i]] = n;
      });
      if (c.dead) a.sampled = a.capped = true;
      else yield* this.readColumn(a, c, store.rows, k / columns.length);
      this.acc.set(key, a);
    }
    return true;
  }

  private *readColumn(a: Acc, c: Column, rows: number, share: number): Generator<number, void> {
    // Each different value once, with its count.
    const counts = new Map<JVal, number>();
    const numbers: { v: number; n: number }[] = [];
    let others = false;
    const note = (v: number, n: number) => {
      a.numCount += n;
      a.sum += v * n;
      if (v < a.min) a.min = v;
      if (v > a.max) a.max = v;
    };
    if (c.codes) {
      const byCode = new Uint32Array(c.values.length);
      for (let i = 0; i < rows; i++) {
        byCode[c.codes[i]]++;
        if ((i & 65535) === 65535) yield share;
      }
      c.values.forEach((v, i) => {
        if (v !== undefined && byCode[i]) counts.set(v, byCode[i]);
      });
    } else {
      for (let i = 0; i < rows; i++) {
        if ((i & 8191) === 8191) yield share;
        const v = c.value(i);
        if (v === undefined) continue;
        if (typeof v === 'number') note(v, 1);
        const n = counts.get(v);
        if (n !== undefined) counts.set(v, n + 1);
        else if (counts.size < MAX_DISTINCT) counts.set(v, 1);
        else others = true;
      }
    }
    for (const [v, n] of counts) {
      const type = typeOf(v);
      if (type === 'object' || type === 'array') continue;
      if (type === 'number' && (c.codes || v instanceof RawNum)) {
        const x = v instanceof RawNum ? Number(v.src) : (v as number);
        if (Number.isFinite(x)) {
          note(x, n);
          numbers.push({ v: x, n });
        }
      }
      this.addValue(a, v, type, n);
    }
    if (others) a.capped = true;
    if (!a.numCount) return;
    a.bins = emptyBins(a.min, a.max);
    if (!a.bins.length) return;
    for (const { v, n } of numbers) a.bins[binOf(v, a.min, a.max)].count += n;
    if (c.codes) return;
    for (let i = 0; i < rows; i++) {
      if ((i & 8191) === 8191) yield share;
      const v = c.value(i);
      if (typeof v === 'number') a.bins[binOf(v, a.min, a.max)].count++;
    }
  }

  /** The fields in the order the file has them. */
  result(): FieldStat[] {
    return [...this.acc.values()].map((a) => {
      const type = (Object.entries(a.types) as [FieldType, number][]).reduce((best, e) => (e[1] > best[1] ? e : best), ['null', 0] as [FieldType, number])[0];
      const values = [...a.values.values()].sort((x, y) => y.count - x.count).slice(0, TOP_VALUES);
      const stat: FieldStat = {
        path: a.path,
        label: formatPathLabel(a.path),
        count: a.count,
        types: a.types,
        type,
        distinct: a.values.size,
        distinctCapped: a.capped,
        values,
      };
      if (a.numCount) stat.num = { count: a.numCount, min: a.min, max: a.max, avg: a.sum / a.numCount, bins: a.bins ?? binsOf(a.nums, a.min, a.max, a.numCount) };
      if (a.sampled) stat.sampled = true;
      return stat;
    });
  }
}

const binOf = (v: number, min: number, max: number): number => Math.min(BINS - 1, Math.max(0, Math.floor((v - min) / ((max - min) / BINS))));

function emptyBins(min: number, max: number): NumberBin[] {
  if (!(max > min) || !Number.isFinite(max - min)) return [];
  const step = (max - min) / BINS;
  return Array.from({ length: BINS }, (_, i) => ({ from: min + i * step, to: i === BINS - 1 ? max : min + (i + 1) * step, count: 0 }));
}

/** `total`: how many numbers there are, when `nums` is a sample of them. */
function binsOf(nums: number[], min: number, max: number, total: number): NumberBin[] {
  const bins = emptyBins(min, max);
  if (!bins.length) return bins;
  for (const n of nums) bins[binOf(n, min, max)].count++;
  if (total > nums.length) for (const b of bins) b.count = Math.round((b.count / nums.length) * total);
  return bins;
}

/** The records a profile is made of. */
export interface ProfileSource {
  count(): number;
  isBlank(i: number): boolean;
  value(i: number): JVal | undefined;
  /** Columns of all records, and how many records there are. Undefined: the records are read. */
  columns(): { store: ColumnStore; records: number } | undefined;
  /** False while the file is still being read. */
  complete(): boolean;
}

export interface Profile {
  fields: FieldStat[];
  records: number;
  /** The numbers are of a part of the records. */
  sampled: boolean;
}

/** An even sample of this many records gives a first answer. */
const SAMPLE = 20_000;

/** The profile of all records. `preview` gets the profile of a sample first, when there are many records. */
export function* profileSteps(src: ProfileSource, preview: (p: Profile) => void): Generator<number, Profile> {
  const read = function* (n: number, step: number, of: number): Generator<number, FieldProfiler> {
    const p = new FieldProfiler();
    for (let i = 0; i < n; i++) {
      if ((i & 31) === 31) yield (i / n) * of;
      const r = Math.floor(i * step);
      const v = src.isBlank(r) ? undefined : src.value(r);
      if (v !== undefined) p.add(v);
    }
    return p;
  };
  const profile = (p: FieldProfiler, sampled: boolean): Profile => ({ fields: p.result(), records: p.records, sampled });
  const count = src.count();
  if (count <= SAMPLE) return profile(yield* read(count, 1, 1), false);
  const sample = yield* read(SAMPLE, count / SAMPLE, 0.1);
  if (!src.complete()) return profile(sample, true);
  preview(profile(sample, true));
  const columns = src.columns();
  if (columns && (yield* sample.addColumns(columns.store, columns.records))) return profile(sample, false);
  return profile(yield* read(count, 1, 1), false);
}

export function profileFields(records: Iterable<JVal>, maxRecords = 400): FieldStat[] {
  const p = new FieldProfiler();
  for (const r of records) {
    p.add(r);
    if (p.records >= maxRecords) break;
  }
  return p.result();
}

/** Many different numbers: a histogram says more than the most frequent values. */
export function showsAsHistogram(f: FieldStat): boolean {
  return f.type === 'number' && f.distinct > 12 && !!f.num && f.num.bins.length > 0;
}

/** Almost every record has its own value (an id, a timestamp, free text). */
export function isUniqueLike(f: FieldStat): boolean {
  return f.count >= 10 && (f.distinctCapped || f.distinct > f.count * 0.8);
}

// ---------- default fields for Pivot and Charts ----------

const ID_NAME = /(^|[._])(id|uuid|guid|key|hash|index|idx|line|seq|no|port|year)$|[a-z]I[dD]$|_id$/i;
const CODE_NAME = /(^|[._])(status|code|status_?code|level|version)$/i;
const TIME_NAME = /(^|[._])(ts|time|date|timestamp|epoch)$|_at$|[a-z]At$|time_?stamp|(date|_time)$/i;
const GROUP_NAME = /(^|[._])(level|severity|status|type|kind|category|service|role|model|method|region|source|env|event|label|state)$/i;
const METRIC_NAME = /(^|[._])(ms|sec|seconds|duration|latency|elapsed|cost|price|amount|total|tokens?|size|bytes|score|count|value|loss)$|_ms$|(duration|latency|tokens|cost|price|score)/i;

/** The field most worth grouping by: a few repeating values, present in most records. */
export function suggestGroup(fields: readonly FieldStat[], records: number): FieldStat | undefined {
  let best: FieldStat | undefined;
  let bestScore = -Infinity;
  for (const f of fields) {
    if (f.type === 'object' || f.type === 'array' || f.type === 'null' || f.distinctCapped) continue;
    if (f.distinct < 2 || f.distinct > 60 || (f.count >= 10 && f.distinct > f.count * 0.5)) continue;
    let score = (f.count / Math.max(1, records)) * 3 - Math.log2(f.distinct) * 0.4;
    if (GROUP_NAME.test(f.label)) score += 3;
    if (f.type === 'number') score -= 1.5;
    if (ID_NAME.test(f.label) || TIME_NAME.test(f.label)) score -= 4;
    if (score > bestScore) {
      best = f;
      bestScore = score;
    }
  }
  return best;
}

/** The number most worth averaging: a measure, not an id, a code or a time. */
export function suggestMetric(fields: readonly FieldStat[], records: number): FieldStat | undefined {
  let best: FieldStat | undefined;
  let bestScore = -Infinity;
  for (const f of fields) {
    if (f.type !== 'number' || TIME_NAME.test(f.label)) continue;
    let score = (f.count / Math.max(1, records)) * 2 + Math.min(1, f.distinct / 20);
    if (METRIC_NAME.test(f.label)) score += 3;
    if (CODE_NAME.test(f.label)) score -= 3;
    if (ID_NAME.test(f.label)) score -= 5;
    if (score > bestScore) {
      best = f;
      bestScore = score;
    }
  }
  return best;
}

// ---------- filters from the sidebar: one jq expression, shown in the search box ----------

export function valueClause(path: JsonPath, v: JVal): string {
  return `${pathToJq(path)} == ${v instanceof RawNum ? v.src : JSON.stringify(v)}`;
}

/** Numbers are written so that jq reads the same value back. */
export function rangeClause(path: JsonPath, from: number, to: number, last: boolean): string {
  const p = pathToJq(path);
  return `(${p} >= ${from} and ${p} ${last ? '<=' : '<'} ${to})`;
}

/** Values of one field are alternatives (or); different fields must all match (and). */
export function facetQuery(groups: Iterable<readonly string[]>): string {
  const parts: string[] = [];
  for (const g of groups) if (g.length) parts.push(g.length === 1 ? g[0] : `(${g.join(' or ')})`);
  return parts.join(' and ');
}

/** `size` different indices out of `ids`, in file order (a partial Fisher–Yates shuffle). */
export function sampleIds(ids: readonly number[], size: number, random: () => number = Math.random): number[] {
  if (ids.length <= size) return [...ids];
  const pool = [...ids];
  for (let i = 0; i < size; i++) {
    const j = i + Math.floor(random() * (pool.length - i));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, size).sort((a, b) => a - b);
}

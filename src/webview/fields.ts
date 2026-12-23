// Field profile of a JSON Lines file: which fields exist, how often, their types, top values and number
// distribution. The Fields sidebar shows it, and Pivot / Charts use it to pick useful default fields.
import type { JsonPath } from '../shared/protocol';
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
  /** Most frequent values first. */
  values: FieldValue[];
  num?: { count: number; min: number; max: number; avg: number; bins: { from: number; to: number; count: number }[] };
}

const MAX_DEPTH = 4;
const MAX_FIELDS = 400;
const MAX_DISTINCT = 2000;
const MAX_NUMBERS = 20_000;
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
}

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
        a = { path: [...parent, k], count: 0, types: {}, values: new Map(), capped: false, nums: [], numCount: 0, sum: 0, min: Infinity, max: -Infinity };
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
    const label = typeof v === 'string' ? v : v instanceof RawNum ? v.src : String(v);
    if (label.length > MAX_VALUE_LEN) {
      a.capped = true;
      return;
    }
    const key = `${type[0]}${type[1]}:${label}`;
    const cur = a.values.get(key);
    if (cur) cur.count++;
    else if (a.values.size < MAX_DISTINCT) a.values.set(key, { key, label, value: v, count: 1 });
    else a.capped = true;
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
      if (a.numCount) stat.num = { count: a.numCount, min: a.min, max: a.max, avg: a.sum / a.numCount, bins: binsOf(a.nums, a.min, a.max) };
      return stat;
    });
  }
}

function binsOf(nums: number[], min: number, max: number): { from: number; to: number; count: number }[] {
  if (!(max > min) || !Number.isFinite(max - min)) return [];
  const step = (max - min) / BINS;
  const bins = Array.from({ length: BINS }, (_, i) => ({ from: min + i * step, to: i === BINS - 1 ? max : min + (i + 1) * step, count: 0 }));
  for (const n of nums) bins[Math.min(BINS - 1, Math.max(0, Math.floor((n - min) / step)))].count++;
  return bins;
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

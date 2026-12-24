// Typed columns of a large JSON Lines file, filled while the file is scanned.
//
// A filter, sort or group-by needs one or two fields of every record. Parsing the whole file again
// for that is what made them slow, so the scan also keeps each scalar field as a compact column:
//   - few different values: a dictionary and one small code per record;
//   - many different numbers: a typed array, with a tag per record when some records differ;
//   - time stamps written as text: their epoch milliseconds (for the timeline and "go to time").
// A field that fits none of these (long or mostly different texts, arrays, numbers JavaScript cannot
// hold) has no column: the caller reads the records as before. A column never holds an approximation.
import type { JsonPath } from '../shared/protocol';
import { parseTimestampMs } from './inspect';
import { RawNum, type JObj, type JVal } from './json';

export const COLUMN_DEPTH = 4;
const MAX_PATHS = 400;
/** Longer texts are not categories. */
const MAX_TEXT = 160;
/** Different values one byte per record can number (code 0 is "missing"). */
const SMALL_DICT = 255;
const MAX_DICT = 60_000;
/** From this many different texts on, a column where they hardly repeat is given up. */
const UNIQUE_CHECK = 2048;
const UNIQUE_SHARE = 0.95;
const MAX_TIME_COLUMNS = 2;
const TIME_NAME = /(?:time|date|_at|^ts$)|[a-z]At$/i;

export const T_STRING = 0;
export const T_NUMBER = 1;
export const T_BOOLEAN = 2;
export const T_NULL = 3;
export const T_OBJECT = 4;
export const T_ARRAY = 5;

/** Tags of a number column: 0 missing, 1 a number, 2 and up: `specials[tag - 2]`. */
const TAG_NUMBER = 1;
const MAX_SPECIALS = 250;

type Codes = Uint8Array | Uint16Array;
type Nums = Uint8Array | Uint16Array | Int32Array | Float64Array;
type NumsType = { new (n: number): Nums; readonly BYTES_PER_ELEMENT: number };

export const columnKey = (path: JsonPath): string => JSON.stringify(path);

/** One column of a run of records. Plain data: a worker sends it to the view. */
export interface SegmentColumn {
  path: string[];
  count: number;
  types: number[];
  /** No column for this field (see the top of the file). `count` and `types` are still right. */
  dead: boolean;
  values?: JVal[];
  codes?: Codes;
  nums?: Nums;
  tags?: Uint8Array;
  specials?: JVal[];
  min?: number;
  max?: number;
  int?: boolean;
  time?: Float64Array;
  /** Time stamps were found, but two other fields have theirs already. */
  timeLost?: boolean;
}

export interface Segment {
  rows: number;
  columns: SegmentColumn[];
  /** There were more fields than the scan follows. */
  overflow: boolean;
}

// ---------- building a segment ----------

class Building {
  readonly types = [0, 0, 0, 0, 0, 0];
  count = 0;
  dead = false;
  readonly values: JVal[] = [];
  readonly dict = new Map<JVal, number>();
  codes: Uint16Array | undefined;
  nums: Float64Array | undefined;
  tags: Uint8Array | undefined;
  specials: JVal[] = [];
  min = Infinity;
  max = -Infinity;
  int = true;
  numbers = 0;
  time: Float64Array | undefined;
  timeLost = false;
  child: Level | undefined;
  lastValue: JVal | undefined;
  lastCode = 0;

  constructor(
    readonly name: string,
    readonly path: string[],
    readonly pos: number,
  ) {}

  kill(): void {
    this.dead = true;
    this.codes = this.nums = this.tags = undefined;
    this.values.length = 0;
    this.dict.clear();
  }
}

class Level {
  readonly list: Building[] = [];
  readonly map = new Map<string, Building>();
}

/** Collects the columns of up to `rows` records. */
export class SegmentBuilder {
  private readonly root = new Level();
  private readonly all: Building[] = [];
  private overflow = false;
  private timeColumns = 0;

  constructor(readonly rows: number) {}

  /**
   * Record number `row` of this run. `risky`: the text holds a number that JavaScript may have
   * rounded, so unsafe integers are not trusted.
   */
  add(row: number, record: JObj, risky: boolean): void {
    this.walk(this.root, record, row, risky, 1, undefined);
  }

  private walk(level: Level, obj: JObj, row: number, risky: boolean, depth: number, parent: Building | undefined): void {
    const list = level.list;
    // Records mostly have the same fields in the same order: the next field is usually the next column.
    let at = 0;
    for (const k in obj) {
      let c = at < list.length ? list[at] : undefined;
      if (!c || c.name !== k) {
        c = level.map.get(k);
        if (!c) {
          if (k === '__proto__' || this.all.length >= MAX_PATHS) {
            this.overflow = true;
            continue;
          }
          c = new Building(k, parent ? [...parent.path, k] : [k], list.length);
          level.map.set(k, c);
          list.push(c);
          this.all.push(c);
        }
      }
      at = c.pos + 1;
      c.count++;
      const v = obj[k];
      if (typeof v === 'string') {
        c.types[T_STRING]++;
        if (depth === 1 && TIME_NAME.test(k)) this.putTime(c, row, v);
        if (c.dead) continue;
        if (v.length > MAX_TEXT) c.kill();
        else this.put(c, row, v);
      } else if (typeof v === 'number') {
        c.types[T_NUMBER]++;
        if (c.dead) continue;
        if (risky && !(Math.abs(v) < 9007199254740992)) c.kill();
        else this.putNumber(c, row, v);
      } else if (v === null || typeof v === 'boolean') {
        c.types[v === null ? T_NULL : T_BOOLEAN]++;
        if (!c.dead) this.put(c, row, v);
      } else if (Array.isArray(v)) {
        c.types[T_ARRAY]++;
        c.kill();
      } else if (v instanceof RawNum) {
        c.types[T_NUMBER]++;
        c.kill();
      } else {
        c.types[T_OBJECT]++;
        c.kill();
        if (depth < COLUMN_DEPTH) this.walk((c.child ??= new Level()), v, row, risky, depth + 1, c);
        else this.overflow = true;
      }
    }
  }

  private putTime(c: Building, row: number, v: string): void {
    if (c.timeLost) return;
    const ms = parseTimestampMs(v);
    if (!ms) return;
    if (!c.time) {
      if (this.timeColumns >= MAX_TIME_COLUMNS) {
        c.timeLost = true;
        return;
      }
      this.timeColumns++;
      c.time = new Float64Array(this.rows).fill(Number.NaN);
    }
    c.time[row] = ms.epochMs;
  }

  private putNumber(c: Building, row: number, v: number): void {
    c.numbers++;
    if (v < c.min) c.min = v;
    if (v > c.max) c.max = v;
    if (c.int && !Number.isInteger(v)) c.int = false;
    if (c.nums) {
      c.nums[row] = v;
      (c.tags as Uint8Array)[row] = TAG_NUMBER;
    } else this.put(c, row, v);
  }

  private put(c: Building, row: number, v: JVal): void {
    if (c.nums) {
      let s = c.dict.get(v);
      if (s === undefined) {
        if (c.specials.length >= MAX_SPECIALS) {
          c.kill();
          return;
        }
        s = c.specials.push(v) + 1;
        c.dict.set(v, s);
      }
      (c.tags as Uint8Array)[row] = s;
      return;
    }
    if (v === c.lastValue && c.lastCode) {
      (c.codes as Uint16Array)[row] = c.lastCode;
      return;
    }
    let code = c.dict.get(v);
    if (code === undefined) {
      const n = c.values.length;
      if (n >= SMALL_DICT && c.numbers * 2 >= c.count) {
        this.toNumbers(c);
        if (c.dead) return;
        if (typeof v === 'number') {
          (c.nums as unknown as Float64Array)[row] = v;
          (c.tags as unknown as Uint8Array)[row] = TAG_NUMBER;
        } else this.put(c, row, v);
        return;
      }
      if (n >= MAX_DICT || (n >= UNIQUE_CHECK && n > c.count * UNIQUE_SHARE)) {
        c.kill();
        return;
      }
      code = c.values.push(v);
      c.dict.set(v, code);
    }
    c.codes ??= new Uint16Array(this.rows);
    c.codes[row] = code;
    c.lastValue = v;
    c.lastCode = code;
  }

  /** Many different numbers: they are kept as numbers, not as codes. */
  private toNumbers(c: Building): void {
    const { codes, values } = c;
    const table = numberTable(values, c.specials);
    if (!table || !codes) {
      c.kill();
      return;
    }
    const nums = new Float64Array(this.rows);
    const tags = new Uint8Array(this.rows);
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      if (!code) continue;
      nums[i] = table.nums[code];
      tags[i] = table.tags[code];
    }
    c.nums = nums;
    c.tags = tags;
    c.codes = undefined;
    c.values.length = 0;
    c.dict.clear();
    c.specials.forEach((v, i) => c.dict.set(v, i + 2));
  }

  /** `rows`: how many records were added, when that is less than there was room for. */
  finish(rows = this.rows): Segment {
    return { rows, overflow: this.overflow, columns: this.all.map((c) => this.close(c, rows)) };
  }

  private close(c: Building, rows: number): SegmentColumn {
    const out: SegmentColumn = { path: c.path, count: c.count, types: c.types, dead: c.dead };
    if (c.time) out.time = c.time.subarray(0, rows);
    if (c.timeLost) out.timeLost = true;
    if (c.dead) return out;
    if (c.nums) {
      out.min = c.min;
      out.max = c.max;
      out.int = c.int;
      out.nums = narrow(c.nums.subarray(0, rows), c.min, c.max, c.int);
      const tags = (c.tags as Uint8Array).subarray(0, rows);
      if (tags.some((x) => x !== TAG_NUMBER)) out.tags = tags;
      out.specials = c.specials;
      return out;
    }
    const codes = c.codes?.subarray(0, rows) ?? new Uint16Array(rows);
    out.values = c.values;
    out.codes = c.values.length <= SMALL_DICT ? Uint8Array.from(codes) : codes;
    return out;
  }
}

/** For each code of a dictionary: the number it stands for, or the tag of another value. */
function numberTable(values: readonly JVal[], specials: JVal[]): { nums: Float64Array; tags: Uint8Array } | undefined {
  const nums = new Float64Array(values.length + 1);
  const tags = new Uint8Array(values.length + 1);
  for (let k = 0; k < values.length; k++) {
    const v = values[k];
    if (typeof v === 'number') {
      nums[k + 1] = v;
      tags[k + 1] = TAG_NUMBER;
      continue;
    }
    let s = specials.indexOf(v);
    if (s < 0) {
      if (specials.length >= MAX_SPECIALS) return undefined;
      s = specials.push(v) - 1;
    }
    tags[k + 1] = s + 2;
  }
  return { nums, tags };
}

/** The smallest array type that holds these numbers exactly. (-0 becomes 0: JSON shows and compares both as 0.) */
function numsType(min: number, max: number, int: boolean): NumsType {
  if (!int) return Float64Array;
  if (min >= 0 && max <= 0xff) return Uint8Array;
  if (min >= 0 && max <= 0xffff) return Uint16Array;
  if (min >= -0x80000000 && max <= 0x7fffffff) return Int32Array;
  return Float64Array;
}

function narrow(src: Float64Array, min: number, max: number, int: boolean): Nums {
  const Type = numsType(min, max, int);
  if (Type === Float64Array) return src;
  const out = new Type(src.length);
  out.set(src);
  return out;
}

/** Buffers of a segment, to move them out of a worker without a copy. */
export function segmentBuffers(seg: Segment): ArrayBuffer[] {
  const out: ArrayBuffer[] = [];
  for (const c of seg.columns) for (const a of [c.codes, c.nums, c.tags, c.time]) if (a) out.push(a.buffer as ArrayBuffer);
  return out;
}

// ---------- the columns of the file ----------

function grown<T extends Codes | Nums>(a: T, n: number): T {
  if (a.length >= n) return a;
  const out = new (a.constructor as new (n: number) => T)(Math.max(n, Math.ceil(a.length * 1.5), 1024));
  out.set(a);
  return out;
}

/** One field of every record. `values[0]` is the missing value (undefined). */
export class Column {
  count = 0;
  readonly types = [0, 0, 0, 0, 0, 0];
  dead = false;
  /** Dictionary form: codes[row] is an index of `values`. */
  values: (JVal | undefined)[] = [undefined];
  codes: Codes | undefined = new Uint8Array(0);
  private dict: Map<JVal, number> | undefined = new Map();
  /** Number form: nums[row], when tags[row] says it is a number (no tags: every record has one). */
  nums: Nums | undefined;
  tags: Uint8Array | undefined;
  specials: JVal[] = [];
  /** Epoch milliseconds of texts that are time stamps (NaN: not one). */
  time: Float64Array | undefined;
  timeLost = false;
  private n = 0;

  constructor(readonly path: JsonPath) {}

  get bytes(): number {
    return (this.codes?.byteLength ?? 0) + (this.nums?.byteLength ?? 0) + (this.tags?.byteLength ?? 0) + (this.time?.byteLength ?? 0) + (this.values.length > SMALL_DICT + 1 ? this.values.length * 80 : 0);
  }

  value(row: number): JVal | undefined {
    if (this.codes) return this.values[this.codes[row]];
    const tag = this.tags ? this.tags[row] : TAG_NUMBER;
    return tag === TAG_NUMBER ? (this.nums as Nums)[row] : tag ? this.specials[tag - 2] : undefined;
  }

  isNumber(row: number): boolean {
    return !this.tags || this.tags[row] === TAG_NUMBER;
  }

  kill(): void {
    this.dead = true;
    this.values = [undefined];
    this.codes = this.nums = this.tags = undefined;
    this.dict = undefined;
    this.specials = [];
  }

  /** The time stamps are not kept: from now on nobody may read them from here. */
  dropTime(): void {
    this.time = undefined;
    this.timeLost = true;
  }

  /** Adds the records [at, at + rows). */
  merge(seg: SegmentColumn, at: number, rows: number): void {
    this.count += seg.count;
    for (let k = 0; k < 6; k++) this.types[k] += seg.types[k];
    if (seg.timeLost) this.dropTime();
    if (seg.time && !this.timeLost) {
      const old = this.time?.length ?? 0;
      this.time = grown(this.time ?? new Float64Array(0), at + rows);
      if (this.time.length > old) this.time.fill(Number.NaN, old);
      this.time.set(seg.time, at);
    } else if (this.time) this.pad(at + rows);
    if (this.dead) return;
    if (seg.dead) {
      this.kill();
      return;
    }
    if (seg.nums) this.mergeNumbers(seg, at, rows);
    else this.mergeCodes(seg, at, rows);
    this.n = Math.max(this.n, at + rows);
  }

  /** Room for `n` records. The new ones have no value. */
  pad(n: number): void {
    if (this.time && this.time.length < n) {
      const old = this.time.length;
      this.time = grown(this.time, n).fill(Number.NaN, old);
    }
    if (this.dead || this.n >= n) return;
    if (this.codes) this.codes = grown(this.codes, n);
    else {
      this.nums = grown(this.nums as Nums, n);
      this.tags = this.tagsFor(n);
    }
    this.n = n;
  }

  private tagsFor(n: number): Uint8Array {
    if (this.tags) return (this.tags = grown(this.tags, n));
    this.tags = new Uint8Array(Math.max(n, (this.nums as Nums).length)).fill(TAG_NUMBER, 0, this.n);
    return this.tags;
  }

  private mergeCodes(seg: SegmentColumn, at: number, rows: number): void {
    const values = seg.values as JVal[];
    const src = seg.codes as Codes;
    if (!this.codes) {
      const table = numberTable(values, this.specials);
      if (!table) {
        this.kill();
        return;
      }
      let min = Infinity;
      let max = -Infinity;
      let int = true;
      for (const v of values) {
        if (typeof v !== 'number') continue;
        if (v < min) min = v;
        if (v > max) max = v;
        if (!Number.isInteger(v)) int = false;
      }
      this.widen(min, max, int, at + rows);
      const nums = this.nums as unknown as Nums;
      const tags = this.tagsFor(at + rows);
      for (let i = 0; i < rows; i++) {
        const code = src[i];
        nums[at + i] = table.nums[code];
        tags[at + i] = table.tags[code];
      }
      return;
    }
    const dict = this.dict as Map<JVal, number>;
    const map = new Uint16Array(values.length + 1);
    let numbers = 0;
    for (let k = 0; k < values.length; k++) {
      let code = dict.get(values[k]);
      if (code === undefined) {
        if (this.values.length > MAX_DICT) {
          this.kill();
          return;
        }
        code = this.values.push(values[k]) - 1;
        dict.set(values[k], code);
      }
      map[k + 1] = code;
    }
    const n = this.values.length - 1;
    if (n > SMALL_DICT) {
      for (const v of this.values) if (typeof v === 'number') numbers++;
      if (numbers * 2 >= n) {
        this.toNumbers();
        if (!this.dead) this.mergeCodes(seg, at, rows);
        return;
      }
      if (n > UNIQUE_CHECK && n > this.count * UNIQUE_SHARE) {
        this.kill();
        return;
      }
      if (this.codes instanceof Uint8Array) this.codes = Uint16Array.from(this.codes);
    }
    this.codes = grown(this.codes, at + rows);
    const codes = this.codes;
    for (let i = 0; i < rows; i++) codes[at + i] = map[src[i]];
  }

  private mergeNumbers(seg: SegmentColumn, at: number, rows: number): void {
    if (this.codes) this.toNumbers();
    if (this.dead) return;
    this.widen(seg.min as number, seg.max as number, !!seg.int, at + rows);
    (this.nums as Nums).set(seg.nums as Nums, at);
    // A gap before these records (the field was not there) needs tags as well.
    if (!seg.tags && !this.tags && this.n >= at) return;
    const tags = this.tagsFor(at + rows);
    if (!seg.tags) {
      tags.fill(TAG_NUMBER, at, at + rows);
      return;
    }
    const map = new Uint8Array(256);
    map[TAG_NUMBER] = TAG_NUMBER;
    const specials = seg.specials ?? [];
    for (let k = 0; k < specials.length; k++) {
      let s = this.specials.indexOf(specials[k]);
      if (s < 0) {
        if (this.specials.length >= MAX_SPECIALS) {
          this.kill();
          return;
        }
        s = this.specials.push(specials[k]) - 1;
      }
      map[k + 2] = s + 2;
    }
    for (let i = 0; i < rows; i++) tags[at + i] = map[seg.tags[i]];
  }

  private widen(min: number, max: number, int: boolean, n: number): void {
    const old = this.nums as Nums;
    const Need = min > max ? Uint8Array : numsType(min, max, int);
    // From narrow to wide; an Int32Array also holds what the unsigned ones do.
    const order: NumsType[] = [Uint8Array, Uint16Array, Int32Array, Float64Array];
    const have = order.indexOf(old.constructor as NumsType);
    const want = Math.max(have, order.indexOf(Need));
    if (want === have) {
      this.nums = grown(old, n);
      return;
    }
    const out = new order[want](Math.max(n, old.length));
    out.set(old);
    this.nums = out;
  }

  private toNumbers(): void {
    const table = numberTable(this.values.slice(1) as JVal[], this.specials);
    const codes = this.codes as Codes;
    if (!table) {
      this.kill();
      return;
    }
    let min = Infinity;
    let max = -Infinity;
    let int = true;
    for (const v of this.values) {
      if (typeof v !== 'number') continue;
      if (v < min) min = v;
      if (v > max) max = v;
      if (!Number.isInteger(v)) int = false;
    }
    const Type = min > max ? Uint8Array : numsType(min, max, int);
    const nums = new Type(codes.length);
    const tags = new Uint8Array(codes.length);
    let plain = true;
    for (let i = 0; i < this.n; i++) {
      nums[i] = table.nums[codes[i]];
      tags[i] = table.tags[codes[i]];
      if (tags[i] !== TAG_NUMBER) plain = false;
    }
    this.nums = nums;
    this.tags = plain ? undefined : tags;
    this.codes = undefined;
    this.values = [undefined];
    this.dict = undefined;
  }

  /** Record `row` has no value any more. */
  clear(row: number): void {
    if (this.time && row < this.time.length) this.time[row] = Number.NaN;
    if (this.dead || row >= this.n) return;
    if (this.codes) this.codes[row] = 0;
    else this.tagsFor(this.n)[row] = 0;
  }

  /** Cuts the spare room off after the scan. */
  trim(n: number): void {
    const cut = <T extends Codes | Nums>(a: T | undefined): T | undefined => (a && a.length > n * 1.05 + 1024 ? (a.slice(0, n) as T) : a);
    this.codes = cut(this.codes);
    this.nums = cut(this.nums);
    this.tags = cut(this.tags);
    this.time = cut(this.time);
  }
}

/** A field no record has. */
class MissingColumn extends Column {
  override value(): undefined {
    return undefined;
  }
}

/** The columns of a file, by path. */
export class ColumnStore {
  private readonly map = new Map<string, Column>();
  /** Records merged so far, from the first one on. */
  rows = 0;
  private overflow = false;
  private dropped = false;

  /** `budget`: the most bytes the columns may take. The largest ones go first. */
  constructor(private budget: number) {}

  get bytes(): number {
    let n = 0;
    for (const c of this.map.values()) n += c.bytes;
    return n;
  }

  /** The file turned out to be this large (it is still loading at the start). */
  setBudget(bytes: number): void {
    this.budget = bytes;
  }

  all(): Iterable<Column> {
    return this.map.values();
  }

  /** Every field is known (else "never seen" does not mean "in no record"). */
  get knowsAllFields(): boolean {
    return !this.overflow;
  }

  /** `seg` holds the records from `at` on. Records between the last ones and `at` have no fields. */
  merge(seg: Segment, at: number): void {
    if (seg.overflow) this.overflow = true;
    const end = at + seg.rows;
    for (const s of seg.columns) {
      const key = columnKey(s.path);
      let c = this.map.get(key);
      if (!c) {
        if (this.map.size >= MAX_PATHS) {
          this.overflow = true;
          continue;
        }
        c = new Column(s.path);
        this.map.set(key, c);
      }
      c.pad(Math.max(at, Math.min(this.rows, end)));
      c.merge(s, at, seg.rows);
    }
    this.rows = Math.max(this.rows, end);
    for (const c of this.map.values()) c.pad(this.rows);
    this.fit();
  }

  private fit(): void {
    for (;;) {
      if (this.bytes <= this.budget) return;
      let worst: Column | undefined;
      for (const c of this.map.values()) if (c.bytes && (!worst || c.bytes > worst.bytes)) worst = c;
      if (!worst) return;
      this.dropped = true;
      if (worst.dead) worst.dropTime();
      else worst.kill();
    }
  }

  /** Some columns did not fit the memory budget. */
  get overBudget(): boolean {
    return this.dropped;
  }

  /** One record changed: `old` and `next` are one-record segments (undefined: not an object). */
  replaceRow(row: number, old: Segment | undefined, next: Segment | undefined): void {
    for (const c of this.map.values()) c.clear(row);
    for (const s of old?.columns ?? []) {
      const c = this.map.get(columnKey(s.path));
      if (!c) continue;
      c.count -= s.count;
      for (let k = 0; k < 6; k++) c.types[k] -= s.types[k];
    }
    this.merge(next ?? { rows: 1, columns: [], overflow: false }, row);
  }

  trim(): void {
    for (const c of this.map.values()) c.trim(this.rows);
  }

  /** What the scan counted for a field, with or without a column. */
  stats(path: JsonPath): Column | undefined {
    return this.map.get(columnKey(path));
  }

  /**
   * The column of `path`, or undefined when the records must be read. The parents of a nested field
   * are objects, null or missing in every record; else `.a.b` could mean something else there.
   */
  get(path: JsonPath): Column | undefined {
    if (!path.length || path.length > COLUMN_DEPTH || path.some((k) => typeof k !== 'string' || k === '__proto__')) return undefined;
    for (let d = 1; d < path.length; d++) {
      const p = this.map.get(columnKey(path.slice(0, d)));
      if (!p) return this.overflow ? undefined : this.missing(path);
      if (p.types[T_STRING] || p.types[T_NUMBER] || p.types[T_BOOLEAN] || p.types[T_ARRAY]) return undefined;
    }
    const c = this.map.get(columnKey(path));
    if (!c) return this.overflow ? undefined : this.missing(path);
    return c.dead ? undefined : c;
  }

  private missing(path: JsonPath): Column {
    const c = new MissingColumn(path);
    c.codes = new Uint8Array(this.rows);
    return c;
  }

  /** Epoch milliseconds of a top-level field, or undefined when the records must be read. */
  times(name: string): ((row: number) => number) | undefined {
    const c = this.map.get(columnKey([name]));
    if (!c || c.timeLost) return undefined;
    const ofValue = (v: JVal | undefined) => (v === undefined ? Number.NaN : (parseTimestampMs(v)?.epochMs ?? Number.NaN));
    const time = c.time;
    // Text time stamps have their own array, but only while no record holds a number instead.
    if (time && !c.types[T_NUMBER]) return (row) => time[row];
    if (c.dead) return undefined;
    if (c.codes) {
      const table = Float64Array.from(c.values, ofValue);
      const codes = c.codes;
      return (row) => table[codes[row]];
    }
    return (row) => ofValue(c.value(row));
  }
}

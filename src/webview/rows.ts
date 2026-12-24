// The records an analysis runs over, one after another: SQL, pivot, charts, quality checks.
// A large file answers field reads from its typed columns; a record is parsed only when something
// else is needed. Every analysis is a Job that works in slices, so no record count is too large.
import type { JsonPath } from '../shared/protocol';
import type { Job } from './compute';
import { filterOfWhere, planFilter, type Filter, type FilterPlan } from './filterPlan';
import { parseTimestampMs } from './inspect';
import { getAt, type JVal } from './json';
import { K_VALUE, type DocModel } from './model';
import { evalWhere, type WhereExpr } from './sqlWhere';

export type FieldReader = () => JVal | undefined;

export interface Rows {
  /** Number of the current record. */
  readonly line: number;
  /** 0 to 1. */
  readonly progress: number;
  /** Goes to the next record. False: there is none. */
  next(): boolean;
  /** The current record. */
  record(): JVal;
  /** Reads a field of the current record. Ask for the reader once, before the first record. */
  field(path: JsonPath): FieldReader;
  /** Reads a field of the current record as a time stamp (epoch milliseconds; NaN: it is none). */
  time(path: JsonPath): () => number;
  /** Leaves out records that do not match. */
  where(e: WhereExpr): void;
}

const timeOf = (read: FieldReader) => (): number => {
  const v = read();
  return v === undefined ? Number.NaN : (parseTimestampMs(v)?.epochMs ?? Number.NaN);
};

/** Records that are in memory. */
export class ListRows implements Rows {
  line = -1;
  private cur: JVal = null;
  private readonly it: Iterator<JVal>;
  private readonly tests: WhereExpr[] = [];

  constructor(
    records: Iterable<JVal>,
    private readonly total = Array.isArray(records) ? records.length : 0,
  ) {
    this.it = records[Symbol.iterator]();
  }

  get progress(): number {
    return this.total ? Math.min(1, this.line / this.total) : 0;
  }

  next(): boolean {
    for (;;) {
      const r = this.it.next();
      if (r.done) return false;
      this.line++;
      this.cur = r.value;
      if (this.tests.every((e) => evalWhere(e, this.cur))) return true;
    }
  }

  record(): JVal {
    return this.cur;
  }

  field(path: JsonPath): FieldReader {
    return path.length ? () => getAt(this.cur, path) : () => this.cur;
  }

  time(path: JsonPath): () => number {
    return timeOf(this.field(path));
  }

  where(e: WhereExpr): void {
    this.tests.push(e);
  }
}

export interface ModelRowsOptions {
  /** Only these records, in this order. */
  ids?: ArrayLike<number>;
  /** Leaves out records by their number. */
  pass?: (r: number) => boolean;
}

const MARK_ROWS = 16_384;

/** The records of a JSON Lines document. Blank lines and lines that are not valid are left out. */
export class ModelRows implements Rows {
  line = -1;
  private i = 0;
  private cur: JVal | undefined;
  private plan: FilterPlan | undefined;
  private readonly tests: ((rec: JVal) => boolean)[] = [];
  private needles: string[] = [];
  private marks = new Uint8Array(0);
  private marked = 0;
  private markedTo = 0;
  private readonly n: number;
  private readonly store;

  constructor(
    private readonly model: DocModel,
    private readonly opts: ModelRowsOptions = {},
  ) {
    this.n = opts.ids ? opts.ids.length : model.count;
    this.store = model.columnStore;
  }

  get progress(): number {
    return this.n ? this.i / this.n : 1;
  }

  where(e: WhereExpr): void {
    this.filter(filterOfWhere(e), (rec) => evalWhere(e, rec));
  }

  /** `test` is the filter for a whole record. `needles`: texts of which a matching line holds all (or it has an escape). */
  filter(f: Filter, test: (rec: JVal) => boolean): void {
    const plan = planFilter(f, this.store);
    if (plan.mark && !this.plan) {
      this.plan = plan;
      if (plan.exact) return;
    }
    this.needles.push(...plan.needles);
    this.tests.push(test);
  }

  next(): boolean {
    const { model, n } = this;
    const { ids, pass } = this.opts;
    while (this.i < n) {
      const r = ids ? ids[this.i++] : this.i++;
      if (this.plan && !this.isMarked(r)) continue;
      this.cur = undefined;
      const kind = model.kind(r);
      if (kind) {
        if (kind !== K_VALUE) continue;
      } else {
        this.cur = model.scanValue(r);
        if (this.cur === undefined) continue;
      }
      if (pass && !pass(r)) continue;
      this.line = r;
      if (this.tests.length && !this.passesTests(r)) continue;
      return true;
    }
    return false;
  }

  private passesTests(r: number): boolean {
    if (this.needles.length && this.model.large && this.cur === undefined) {
      const text = this.model.scanText(r);
      if (!text.includes('\\') && !this.needles.every((x) => text.includes(x))) return false;
    }
    const rec = this.record();
    return this.tests.every((f) => f(rec));
  }

  private isMarked(r: number): boolean {
    if (r < this.marked || r >= this.markedTo) {
      this.marked = r - (r % MARK_ROWS);
      this.markedTo = Math.min(this.model.count, this.marked + MARK_ROWS);
      if (!this.marks.length) this.marks = new Uint8Array(MARK_ROWS);
      this.plan?.mark?.(this.marked, this.markedTo, this.marks);
    }
    return this.marks[r - this.marked] === 1;
  }

  record(): JVal {
    return (this.cur ??= this.model.scanValue(this.line)) as JVal;
  }

  field(path: JsonPath): FieldReader {
    if (!path.length) return () => this.record();
    const col = this.store?.get(path);
    if (col) return () => col.value(this.line);
    return () => getAt(this.record(), path);
  }

  time(path: JsonPath): () => number {
    const at = path.length === 1 ? this.store?.times(String(path[0])) : undefined;
    return at ? () => at(this.line) : timeOf(this.field(path));
  }
}

/** An analysis that looks at each record once. */
export abstract class RowJob implements Job {
  private ended = false;

  constructor(protected readonly rows: Rows) {}

  /** Takes the current record. False: no more records are needed. */
  protected abstract add(): boolean | void;

  get progress(): number {
    return this.ended ? 1 : this.rows.progress;
  }

  step(budgetMs: number): boolean {
    const end = performance.now() + budgetMs;
    const { rows } = this;
    let k = 0;
    while (!this.ended) {
      if (!rows.next() || this.add() === false) this.ended = true;
      else if ((++k & 63) === 0 && performance.now() > end) return false;
    }
    return true;
  }
}

/** Runs a job to its end at once. */
export function finish<J extends Job>(job: J): J {
  while (!job.step(Infinity));
  return job;
}

// Finds the records of a JSON Lines document that match a query, in slices.
//
// A large file has faster ways than reading every record, with the same result: the typed columns
// for filters on fields, and a search in whole blocks of text for everything that is text.
import { filterOf, planFilter, type FilterPlan } from './filterPlan';
import { isTextQuery, K_VALUE, matchesRecord, type ByteStore, type DocModel, type Query } from './model';
import type { LineBlock } from './scan';

/** Records tested with the columns before the clock is read again. */
const MARK_ROWS = 65_536;
const SEARCH_BLOCK = 1024 * 1024;

/** Marks the lines of `block` that contain one of `needles`. */
export function markLines(block: LineBlock, needles: readonly string[], out: Uint8Array): void {
  const { text } = block;
  for (const needle of needles) {
    let line = 0;
    let pos = text.indexOf(needle);
    while (pos >= 0) {
      line = block.lineOf(pos, line);
      out[line] = 1;
      if (++line >= block.lines) break;
      pos = text.indexOf(needle, block.at(line));
    }
  }
}

export class RecordSearch {
  readonly matches: number[] = [];
  /** How much of the file is searched, 0 to 1. */
  progress = 0;
  private i = 0;
  private plan: FilterPlan | undefined;
  private readonly store: ByteStore | undefined;
  /** One of these texts is in every matching line. */
  private texts: string[] = [];
  /** A line with one of the texts is a match; else it is read again to be sure. */
  private textIsAll = false;
  private lower = false;
  private marks = new Uint8Array(0);
  private edited = new Set<number>();
  private started = false;

  constructor(
    private readonly model: DocModel,
    private readonly q: Query,
  ) {
    this.store = model.byteStore;
  }

  /**
   * The scan of the file is about to end, and the columns it makes answer this query much faster than
   * a second pass over the records: wait for it.
   */
  waitsForScan(): boolean {
    const m = this.model;
    return !this.started && m.large && !m.loading && !m.complete && !isTextQuery(this.q) && !!filterOf(this.q);
  }

  private start(): void {
    this.started = true;
    const { q, store, model } = this;
    if (!store || !q.text) return;
    this.edited = new Set(store.editedLines());
    if (isTextQuery(q)) {
      if (q.re || q.regex || /[\r\n\ufeff]/.test(q.text)) return;
      this.texts = [q.text];
      if (!q.literal && q.text.includes('": ')) this.texts.push(q.text.replace(/":\s+/g, '":'));
      this.textIsAll = true;
      this.lower = !q.caseSensitive;
      return;
    }
    const filter = filterOf(q);
    if (!filter) return;
    this.plan = planFilter(filter, model.columnStore);
    // Without a column, the line must at least hold the text (or an escape that could stand for it).
    if (!this.plan.mark && this.plan.needles.length) this.texts = [this.plan.needles[0], '\\'];
  }

  /** Searches until the time is over. Returns true when all records are searched. */
  step(budgetMs: number): boolean {
    if (!this.started) this.start();
    const end = performance.now() + budgetMs;
    const n = this.model.count;
    while (this.i < n) {
      if (this.plan?.mark) this.byColumns(n);
      else if (this.texts.length) this.byBlock(n);
      else this.byRecord(n);
      if (performance.now() > end) break;
    }
    this.progress = n ? this.i / n : 1;
    return this.i >= n;
  }

  private byRecord(n: number): void {
    const to = Math.min(n, this.i + 64);
    for (; this.i < to; this.i++) if (matchesRecord(this.model, this.i, this.q)) this.matches.push(this.i);
  }

  private byColumns(n: number): void {
    const plan = this.plan as FilterPlan;
    const kinds = this.model.recordKinds();
    // Reading records is slow: fewer of them between two looks at the clock.
    const to = Math.min(n, this.i + (plan.exact ? MARK_ROWS : 512));
    const from = this.i;
    const marks = this.room(to - from);
    plan.mark?.(from, to, marks);
    for (let r = from; r < to; r++) {
      if (marks[r - from] && kinds[r] === K_VALUE && (plan.exact || matchesRecord(this.model, r, this.q))) this.matches.push(r);
    }
    this.i = to;
  }

  private byBlock(n: number): void {
    const from = this.i;
    const block = this.store?.block(from, SEARCH_BLOCK);
    if (!block) {
      // The line is split over two pieces of the file.
      if (matchesRecord(this.model, from, this.q)) this.matches.push(from);
      this.i++;
      return;
    }
    const lines = Math.min(block.lines, n - from);
    const marks = this.room(block.lines);
    marks.fill(0);
    markLines(this.lower ? block.lowerCase() : block, this.texts, marks);
    for (let k = 0; k < lines; k++) {
      const r = from + k;
      const hit = this.edited.has(r) ? matchesRecord(this.model, r, this.q) : marks[k] === 1 && (this.textIsAll || matchesRecord(this.model, r, this.q));
      if (hit) this.matches.push(r);
    }
    this.i = from + lines;
  }

  private room(n: number): Uint8Array {
    if (this.marks.length < n) this.marks = new Uint8Array(Math.max(n, 4096));
    return this.marks.subarray(0, n);
  }
}

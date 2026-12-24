// The first pass over JSON Lines: line starts, which lines are valid, the field names and the columns.
// The worker runs it on whole pieces of a large file; the view runs the same code when there is no worker.
import { SegmentBuilder, segmentBuffers, type Segment } from './columns';
import { isObj, isRisky, parseJson, type JVal } from './json';

/** What is known about a record without parsing it again. */
export const K_UNKNOWN = 0;
export const K_VALUE = 1;
export const K_ERROR = 2;
export const K_BLANK = 3;

export interface LineStarts {
  /** Offsets right after each line end. */
  starts: Uint32Array;
  count: number;
  /** The data ends with CR: a leading LF of the next piece belongs to this line end. */
  endsWithCr: boolean;
}

/** Line ends as the text editor reads them: CR LF, LF, or a CR alone. */
export function lineStarts(data: Uint8Array, from = 0): LineStarts {
  let starts = new Uint32Array(Math.max(64, data.length >> 6));
  let count = 0;
  const push = (pos: number) => {
    if (count === starts.length) {
      const bigger = new Uint32Array(starts.length * 2);
      bigger.set(starts);
      starts = bigger;
    }
    starts[count++] = pos;
  };
  let endsWithCr = false;
  if (data.indexOf(13, from) < 0) {
    for (let p = data.indexOf(10, from); p >= 0; p = data.indexOf(10, p + 1)) push(p + 1);
  } else {
    for (let i = from; i < data.length; i++) {
      const b = data[i];
      if (b === 10) push(i + 1);
      else if (b === 13) {
        if (i + 1 === data.length) endsWithCr = true;
        else if (data[i + 1] === 10) i++;
        push(i + 1);
      }
    }
  }
  return { starts, count, endsWithCr };
}

/**
 * Text of whole lines, decoded at once: much faster than one decode per line. `at(k)` is where line k
 * starts in the text; the text of a line does not include its line end.
 */
export class LineBlock {
  /** One character per byte: byte offsets are character offsets. */
  readonly plain: boolean;
  /** Where the lines start in the text, when that is not the same as in the bytes. */
  private readonly offsets: Uint32Array | undefined;

  /** Line k starts at `starts[first + k] - base` in `data`. `starts` also holds the end of the last line. */
  constructor(
    readonly text: string,
    private readonly data: Uint8Array,
    private readonly starts: ArrayLike<number>,
    private readonly first: number,
    private readonly base: number,
    readonly lines: number,
    offsets?: Uint32Array,
  ) {
    this.plain = text.length === data.length;
    if (this.plain || offsets) {
      this.offsets = offsets;
      return;
    }
    const out = new Uint32Array(lines + 1);
    let n = 0;
    let i = 0;
    out[n++] = 0;
    // The line ends are the same characters in the text as in the bytes.
    const cr = text.includes('\r');
    while (n <= lines) {
      if (!cr) {
        const p = text.indexOf('\n', i);
        i = p < 0 ? text.length + 1 : p + 1;
      } else {
        for (;;) {
          if (i >= text.length) {
            i = text.length + 1;
            break;
          }
          const c = text.charCodeAt(i++);
          if (c === 10) break;
          if (c === 13) {
            if (text.charCodeAt(i) === 10) i++;
            break;
          }
        }
      }
      out[n++] = i;
    }
    this.offsets = out;
  }

  /** The same lines in lower case. (Some letters get longer, so the lines can start elsewhere.) */
  lowerCase(): LineBlock {
    const lower = this.text.toLowerCase();
    if (lower === this.text) return this;
    return lower.length === this.text.length ? new LineBlock(lower, this.data, this.starts, this.first, this.base, this.lines, this.offsets) : new LineBlock(lower, this.data, this.starts, this.first, this.base, this.lines);
  }

  at(k: number): number {
    return this.offsets ? this.offsets[k] : this.starts[this.first + k] - this.base;
  }

  line(k: number): string {
    const a = this.at(k);
    let b = this.at(k + 1) - 1;
    if (b > a && this.text.charCodeAt(b - 1) === 13) b--;
    // A decoder that reads one line drops a byte order mark at its start.
    return this.text.slice(this.text.charCodeAt(a) === 0xfeff ? a + 1 : a, b);
  }

  /** The line that holds character `pos`, looking from line `from` on. */
  lineOf(pos: number, from: number): number {
    let lo = from;
    let hi = this.lines - 1;
    // Matches are often close together: widen the range step by step before halving it.
    for (let step = 1; lo + step <= hi && this.at(lo + step) <= pos; step *= 2) lo += step;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.at(mid) <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
}

export type Scanned = { kind: typeof K_VALUE; value: JVal; risky: boolean } | { kind: typeof K_ERROR } | { kind: typeof K_BLANK };

const ERROR: Scanned = { kind: K_ERROR };
const BLANK_LINE: Scanned = { kind: K_BLANK };

/**
 * Parses a line for the scan. Keeping the text of numbers JavaScript cannot hold is slow, and the scan
 * does not show them: it only marks the record as risky (the columns then leave such a field out).
 */
export function scanLine(text: string): Scanned {
  try {
    const risk = isRisky(text);
    if (risk === 'fraction') return { kind: K_VALUE, value: parseJson(text), risky: true };
    return { kind: K_VALUE, value: JSON.parse(text) as JVal, risky: risk !== undefined };
  } catch {
    return /\S/.test(text) ? ERROR : BLANK_LINE;
  }
}

/** Field names in the order they were found. */
export class NameList {
  readonly names: string[] = [];
  private readonly seen = new Set<string>();
  private last: string[] = [];

  add(record: { [k: string]: JVal }): void {
    let i = 0;
    const last = this.last;
    for (const k in record) {
      // The same fields in the same order as before: nothing new.
      if (last[i] !== k) {
        if (!this.seen.has(k)) {
          this.seen.add(k);
          this.names.push(k);
        }
        last[i] = k;
      }
      i++;
    }
  }

  addNames(names: readonly string[]): void {
    for (const k of names) {
      if (this.seen.has(k)) continue;
      this.seen.add(k);
      this.names.push(k);
    }
  }
}

/** Result of one piece of the file. Only lines that are complete inside the piece are in it. */
export interface ChunkScan {
  starts: Uint32Array;
  endsWithCr: boolean;
  /** K_* of the lines that start at starts[0], starts[1], … (one less than `starts`). */
  kinds: Uint8Array;
  names: string[];
  nonObject: boolean;
  segment: Segment;
}

export function scanChunk(data: Uint8Array): ChunkScan {
  const found = lineStarts(data);
  const starts = found.starts.slice(0, found.count);
  const lines = Math.max(0, found.count - 1);
  const kinds = new Uint8Array(lines);
  const names = new NameList();
  const builder = new SegmentBuilder(lines);
  let nonObject = false;
  if (lines) {
    const from = starts[0];
    const part = data.subarray(from, starts[lines]);
    const block = new LineBlock(new TextDecoder('utf-8', { ignoreBOM: true }).decode(part), part, starts, 0, from, lines);
    for (let k = 0; k < lines; k++) {
      const p = scanLine(block.line(k));
      kinds[k] = p.kind;
      if (p.kind !== K_VALUE) continue;
      if (isObj(p.value)) {
        names.add(p.value);
        builder.add(k, p.value, p.risky);
      } else nonObject = true;
    }
  }
  return { starts, endsWithCr: found.endsWithCr, kinds, names: names.names, nonObject, segment: builder.finish() };
}

export function scanBuffers(s: ChunkScan): ArrayBuffer[] {
  return [s.starts.buffer as ArrayBuffer, s.kinds.buffer as ArrayBuffer, ...segmentBuffers(s.segment)];
}

// Answers filters from the typed columns (columns.ts) instead of reading every record.
//
// A filter is split at its and / or / not into tests of one field each. Every test is run by the same
// code that tests whole records: on a record that holds just that field, once per different value.
// So a column gives the same answer as the records do, and only the reading is saved. What cannot be
// split like that has no plan, and a part without a column makes the plan a first cut: it only says
// which records are worth reading.
import type { JsonPath } from '../shared/protocol';
import type { Column, ColumnStore } from './columns';
import { getAt, parseNumLiteral, type JObj, type JVal } from './json';
import { matchesPathValue, type Query } from './model';
import { compileJq, type Program } from './query';
import { evalWhere, type WhereExpr } from './sqlWhere';

type CompareOp = '==' | '!=' | '<' | '<=' | '>' | '>=';

/** A test of one field. */
interface FieldTest {
  kind: 'test';
  path: JsonPath;
  /** Tests a record that holds only this field (or nothing). */
  matches: (record: JObj) => boolean;
  /** What the test means for a plain number, when that is a simple comparison. */
  number?: { op: CompareOp; to: number };
  /** The field must be this text: the line then holds it, or an escape. */
  text?: string;
}

export type Filter = FieldTest | { kind: 'and' | 'or'; left: Filter; right: Filter } | { kind: 'not'; of: Filter };

// ---------- the part of jq that only tests fields ----------

const NAME = /^[A-Za-z_][A-Za-z0-9_]*/;
const STRING = /^"(?:[^"\\\u0000-\u001f]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*"/;
const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?(?![\w.])/;
const FLIP: Record<CompareOp, CompareOp> = { '==': '==', '!=': '!=', '<': '>', '<=': '>=', '>': '<', '>=': '<=' };
const TEXT_TESTS = /^(test|startswith|endswith|contains)\s*\(\s*/;

class NotSimple extends Error {}

/**
 * Reads `select(…)`, `and`, `or`, `| not`, comparisons of a field with a constant, a field on its own,
 * `has("x")` and text tests. Anything else is not simple: undefined.
 */
class SimpleJq {
  private i = 0;
  constructor(private readonly s: string) {}

  parse(): Filter | undefined {
    try {
      this.ws();
      const whole = this.eat('select(') ? this.closed(true) : this.pipe(true);
      this.ws();
      return this.i === this.s.length ? whole : undefined;
    } catch (e) {
      if (e instanceof NotSimple) return undefined;
      throw e;
    }
  }

  private ws(): void {
    while (/\s/.test(this.s[this.i] ?? '')) this.i++;
  }

  private eat(t: string): boolean {
    if (!this.s.startsWith(t, this.i)) return false;
    this.i += t.length;
    return true;
  }

  private word(w: string): boolean {
    if (!this.s.startsWith(w, this.i) || /[\w:]/.test(this.s[this.i + w.length] ?? '')) return false;
    this.i += w.length;
    return true;
  }

  private match(re: RegExp): string | undefined {
    const m = re.exec(this.s.slice(this.i));
    if (!m) return undefined;
    this.i += m[0].length;
    return m[0];
  }

  private closed(must: boolean): Filter {
    const f = this.pipe(must);
    this.ws();
    if (!this.eat(')')) throw new NotSimple();
    return f;
  }

  /** `must`: the whole filter fails when this part does. Only there may a test raise an error. */
  private pipe(must: boolean): Filter {
    const from = this.i;
    let f: Filter;
    let safe = !must;
    try {
      f = this.or(must);
    } catch (e) {
      if (!(e instanceof NotSimple) || !must) throw e;
      this.i = from;
      return this.textTest();
    }
    for (;;) {
      this.ws();
      if (this.s[this.i] !== '|' || this.s[this.i + 1] === '=') return f;
      if (f.kind === 'test' && !safe) {
        const back = this.i;
        this.i = from;
        const t = this.tryTextTest();
        if (t) return t;
        this.i = back;
      }
      this.i++;
      this.ws();
      if (!this.word('not')) throw new NotSimple();
      // An error is "no match", and "not" does not turn that around: the inside must not raise one.
      if (!safe) {
        const end = this.i;
        this.i = from;
        f = this.or(false);
        this.i = end;
        safe = true;
      }
      f = { kind: 'not', of: f };
    }
  }

  private or(must: boolean): Filter {
    const from = this.i;
    let left = this.and(must);
    this.ws();
    if (must && this.peekWord('or')) {
      this.i = from;
      left = this.and(false);
      this.ws();
    }
    while (this.word('or')) {
      left = { kind: 'or', left, right: this.and(false) };
      this.ws();
    }
    return left;
  }

  private peekWord(w: string): boolean {
    const at = this.i;
    const yes = this.word(w);
    this.i = at;
    return yes;
  }

  private and(must: boolean): Filter {
    let left = this.test(must);
    this.ws();
    while (this.word('and')) {
      left = { kind: 'and', left, right: this.test(must) };
      this.ws();
    }
    return left;
  }

  private test(must: boolean): Filter {
    this.ws();
    if (this.eat('(')) return this.closed(must);
    const from = this.i;
    if (this.eat('has(')) {
      this.ws();
      const name = this.match(STRING);
      this.ws();
      if (!name || !this.eat(')')) throw new NotSimple();
      return this.leaf(from, [JSON.parse(name) as string]);
    }
    if (this.s[this.i] === '.') {
      const path = this.path();
      this.ws();
      const op = this.op();
      if (!op) return this.leaf(from, path);
      this.ws();
      const c = this.constant();
      return { ...this.leaf(from, path), ...(typeof c === 'number' ? { number: { op, to: c } } : {}), ...(typeof c === 'string' && op === '==' ? { text: c } : {}) };
    }
    const c = this.constant();
    this.ws();
    const op = this.op();
    if (!op) throw new NotSimple();
    this.ws();
    const path = this.path();
    return { ...this.leaf(from, path), ...(typeof c === 'number' ? { number: { op: FLIP[op], to: c } } : {}), ...(typeof c === 'string' && op === '==' ? { text: c } : {}) };
  }

  private tryTextTest(): Filter | undefined {
    try {
      return this.textTest();
    } catch (e) {
      if (e instanceof NotSimple) return undefined;
      throw e;
    }
  }

  /** `.msg | test("timeout"; "i")` and the like. */
  private textTest(): Filter {
    this.ws();
    const from = this.i;
    const path = this.path();
    this.ws();
    if (!this.eat('|')) throw new NotSimple();
    this.ws();
    const name = this.match(TEXT_TESTS);
    if (!name || !this.match(STRING)) throw new NotSimple();
    this.ws();
    if (name.startsWith('test') && this.eat(';')) {
      this.ws();
      if (!this.match(STRING)) throw new NotSimple();
      this.ws();
    }
    if (!this.eat(')')) throw new NotSimple();
    return this.leaf(from, path);
  }

  private op(): CompareOp | undefined {
    const op = (['==', '!=', '<=', '>=', '<', '>'] as const).find((o) => this.s.startsWith(o, this.i));
    if (op) this.i += op.length;
    return op;
  }

  private constant(): JVal {
    const s = this.match(STRING);
    if (s) return JSON.parse(s) as string;
    const n = this.match(NUMBER);
    if (n) return parseNumLiteral(n);
    if (this.word('true')) return true;
    if (this.word('false')) return false;
    if (this.word('null')) return null;
    throw new NotSimple();
  }

  private path(): JsonPath {
    const out: JsonPath = [];
    while (this.s[this.i] === '.' || (out.length && this.s[this.i] === '[')) {
      if (this.s[this.i] === '.') this.i++;
      if (this.s[this.i] === '[') {
        this.i++;
        const key = this.match(STRING);
        if (!key || !this.eat(']')) throw new NotSimple();
        out.push(JSON.parse(key) as string);
        continue;
      }
      const key = this.s[this.i] === '"' ? this.match(STRING) : this.match(NAME);
      if (!key) throw new NotSimple();
      out.push(key[0] === '"' ? (JSON.parse(key) as string) : key);
    }
    // `.a?`, `.a:` and other things that go on are not a plain field.
    if (!out.length || /[?:[$]/.test(this.s[this.i] ?? '')) throw new NotSimple();
    return out;
  }

  private leaf(from: number, path: JsonPath): FieldTest {
    let program: Program;
    try {
      program = compileJq(this.s.slice(from, this.i));
    } catch {
      throw new NotSimple();
    }
    return { kind: 'test', path, matches: (rec) => program.matches(rec) };
  }
}

/** The filter as tests of single fields, or undefined when it does more than that. */
export function filterOf(q: Query): Filter | undefined {
  if (q.path) {
    const { path, op, caseSensitive } = q;
    const want = q.value ?? '';
    const test: FieldTest = { kind: 'test', path, matches: (rec) => matchesPathValue(getAt(rec, path), op, want, caseSensitive) };
    const n = want && !want.startsWith('"') ? parseNumLiteral(want) : undefined;
    if (typeof n === 'number' && !Number.isNaN(Number(want)) && op !== ':') test.number = { op: op === '=' ? '==' : (op as CompareOp), to: n };
    else if (op === '=' || op === '==') {
      const text = want.length >= 2 && want.startsWith('"') && want.endsWith('"') ? want.slice(1, -1) : want;
      // Without quotes, true / null / [1] / {} also match values that are not text.
      if (want.startsWith('"') ? !/^(?:-?\d|true$|false$|null$|\[|\{)/.test(text) : /^[A-Za-z_]/.test(text) && !/^(?:true|false|null)$/.test(text)) test.text = text;
    }
    return test;
  }
  if (q.program?.kind !== 'jq' || q.program.usesInputs) return undefined;
  return new SimpleJq(q.raw.trim()).parse();
}

/** A SQL WHERE clause. Its tests never fail, so every clause can be split. */
export function filterOfWhere(e: WhereExpr): Filter {
  switch (e.kind) {
    case 'and':
    case 'or':
      return { kind: e.kind, left: filterOfWhere(e.left), right: filterOfWhere(e.right) };
    case 'not':
      return { kind: 'not', of: filterOfWhere(e.expr) };
    default: {
      const test: FieldTest = { kind: 'test', path: e.path, matches: (rec) => evalWhere(e, rec) };
      if (e.kind === 'cmp' && e.op !== 'LIKE' && typeof e.value === 'number') test.number = { op: e.op === '=' ? '==' : e.op, to: e.value };
      if (e.kind === 'cmp' && e.op === '=' && typeof e.value === 'string' && !/^(?:-?\d|true$|false$|\[|\{)/.test(e.value)) test.text = e.value;
      return test;
    }
  }
}

// ---------- running a filter on the columns ----------

/** Marks the records [from, to) that match: out[k] is 1 for record from + k. */
type Marker = (from: number, to: number, out: Uint8Array) => void;

/** A record that holds one field. */
function recordWith(path: JsonPath, v: JVal | undefined): JObj {
  if (v === undefined) return {};
  const root: JObj = {};
  let cur = root;
  for (let d = 0; d < path.length - 1; d++) cur = cur[path[d]] = {};
  cur[path[path.length - 1]] = v;
  return root;
}

function compareNumber(op: CompareOp, to: number): (v: number) => boolean {
  switch (op) {
    case '==':
      return (v) => v === to;
    case '!=':
      return (v) => v !== to;
    case '<':
      return (v) => v < to;
    case '<=':
      return (v) => v <= to;
    case '>':
      return (v) => v > to;
    default:
      return (v) => v >= to;
  }
}

function markField(test: FieldTest, col: Column): Marker {
  const { path } = test;
  const ask = (v: JVal | undefined) => (test.matches(recordWith(path, v)) ? 1 : 0);
  if (col.codes) {
    const codes = col.codes;
    const answer = Uint8Array.from(col.values, ask);
    return (from, to, out) => {
      for (let r = from; r < to; r++) out[r - from] = answer[codes[r]];
    };
  }
  const nums = col.nums as ArrayLike<number>;
  const tags = col.tags;
  // Tag 0 is a missing value, 1 a number, the others stand for one value each.
  const answer = Uint8Array.from([ask(undefined), 0, ...col.specials.map(ask)]);
  const plain = test.number ? compareNumber(test.number.op, test.number.to) : undefined;
  const known = new Map<number, number>();
  const number =
    plain ??
    ((v: number): boolean => {
      let a = known.get(v);
      if (a === undefined) {
        a = ask(v);
        if (known.size < 100_000) known.set(v, a);
      }
      return a === 1;
    });
  return (from, to, out) => {
    for (let r = from; r < to; r++) {
      const tag = tags ? tags[r] : 1;
      out[r - from] = tag === 1 ? (number(nums[r]) ? 1 : 0) : answer[tag];
    }
  };
}

/** Undefined: some field has no column, so nothing is known. */
function marker(f: Filter, store: ColumnStore, partial: { is: boolean }): Marker | undefined {
  if (f.kind === 'test') {
    const col = store.get(f.path);
    if (!col) partial.is = true;
    return col && markField(f, col);
  }
  if (f.kind === 'not') {
    const inner = { is: false };
    const m = marker(f.of, store, inner);
    if (!m || inner.is) {
      partial.is = true;
      return undefined;
    }
    return (from, to, out) => {
      m(from, to, out);
      for (let k = to - from - 1; k >= 0; k--) out[k] ^= 1;
    };
  }
  const a = marker(f.left, store, partial);
  const b = marker(f.right, store, partial);
  if (!a || !b) return f.kind === 'and' ? (a ?? b) : undefined;
  let second = new Uint8Array(0);
  const and = f.kind === 'and';
  return (from, to, out) => {
    const n = to - from;
    if (second.length < n) second = new Uint8Array(n);
    a(from, to, out);
    b(from, to, second);
    if (and) for (let k = 0; k < n; k++) out[k] &= second[k];
    else for (let k = 0; k < n; k++) out[k] |= second[k];
  };
}

export interface FilterPlan {
  /** Marks records as in Marker. Undefined: the columns say nothing about this filter. */
  mark?: Marker;
  /** The marks are the answer. Else a marked record still has to be read. */
  exact: boolean;
  /** Texts a matching line holds (as they are, or with an escape in the line). */
  needles: string[];
}

export function planFilter(f: Filter, store: ColumnStore | undefined): FilterPlan {
  const partial = { is: false };
  const mark = store ? marker(f, store, partial) : undefined;
  return { mark, exact: !!mark && !partial.is, needles: needlesOf(f) };
}

function needlesOf(f: Filter): string[] {
  if (f.kind === 'and') return [...needlesOf(f.left), ...needlesOf(f.right)];
  if (f.kind !== 'test' || f.text === undefined) return [];
  const json = JSON.stringify(f.text);
  return json === `"${f.text}"` && f.text.length > 1 ? [json] : [];
}

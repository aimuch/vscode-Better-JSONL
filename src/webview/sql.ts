// Zero-dependency lightweight SQL query engine for JSON / JSON Lines datasets.
// Supports: SELECT <cols | aggregates> [FROM ...] [WHERE <expr>] [GROUP BY <cols>] [ORDER BY <col|pos> [ASC|DESC]] [LIMIT <n>]
import type { JsonPath } from '../shared/protocol';
import { compareNumbers, isContainer, isObj, parsePath, plainText, RawNum, type JObj, type JVal } from './json';
import { compactJson } from './query';
import { finish, ListRows, RowJob, type FieldReader, type Rows } from './rows';
import { DistinctCounter } from './sketch';
import { asNum, type WhereExpr } from './sqlWhere';

export type AggFn = 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX';

export interface SelectItem {
  kind: 'star' | 'field' | 'agg';
  path?: JsonPath;
  rawPath?: string;
  agg?: AggFn;
  distinct?: boolean;
  alias: string;
}

export interface OrderSpec {
  target: string | number; // column alias/path or 1-based positional index
  dir: 1 | -1;
}

export interface SqlQuery {
  select: SelectItem[];
  where: WhereExpr | null;
  groupBy: { path: JsonPath; raw: string }[];
  orderBy: OrderSpec[];
  limit: number | null;
  hasAggregate: boolean;
}

export interface SqlResult {
  rows: JObj[];
  totalMatched: number;
  columns: string[];
  /** The query has more rows than are kept. */
  capped: boolean;
  /** A COUNT(DISTINCT …) had too many values to count one by one. */
  estimated: boolean;
}

/** Rows of a result that are kept: each one becomes a record of the view. */
export const MAX_SQL_ROWS = 250_000;
/** COUNT(DISTINCT …) is exact up to this many different values. */
const EXACT_DISTINCT = 100_000;

export function isSqlQueryText(q: string): boolean {
  return /^\s*SELECT\s+/i.test(q);
}

// ---------- Lexer ----------

type TokKind = 'ident' | 'str' | 'num' | 'op' | 'punct' | 'eof';
interface Tok {
  kind: TokKind;
  text: string;
  upper: string;
  pos: number;
}

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      const start = i++;
      let s = '';
      while (i < n) {
        if (src[i] === '\\' && i + 1 < n) {
          s += src[i + 1];
          i += 2;
        } else if (src[i] === q) {
          if (q === "'" && src[i + 1] === "'") {
            s += "'";
            i += 2;
          } else {
            i++;
            break;
          }
        } else {
          s += src[i++];
        }
      }
      out.push({ kind: q === '`' ? 'ident' : 'str', text: s, upper: s.toUpperCase(), pos: start });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '-' && i + 1 < n && /[0-9]/.test(src[i + 1]))) {
      const start = i++;
      while (i < n && /[0-9.eE+-]/.test(src[i])) i++;
      const text = src.slice(start, i);
      out.push({ kind: 'num', text, upper: text, pos: start });
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === '!=' || two === '<>' || two === '>=' || two === '<=') {
      out.push({ kind: 'op', text: two === '<>' ? '!=' : two, upper: two, pos: i });
      i += 2;
      continue;
    }
    if (ch === '=' || ch === '>' || ch === '<') {
      out.push({ kind: 'op', text: ch, upper: ch, pos: i });
      i++;
      continue;
    }
    if ('(),*;'.includes(ch)) {
      out.push({ kind: 'punct', text: ch, upper: ch, pos: i });
      i++;
      continue;
    }
    if (/[A-Za-z_$.]/.test(ch)) {
      const start = i++;
      while (i < n && /[A-Za-z0-9_$.[\]-]/.test(src[i])) i++;
      const text = src.slice(start, i);
      out.push({ kind: 'ident', text, upper: text.toUpperCase(), pos: start });
      continue;
    }
    throw new Error(`Unexpected character "${ch}" at position ${i + 1}`);
  }
  out.push({ kind: 'eof', text: '', upper: '', pos: n });
  return out;
}

const AGG_FNS = new Set<AggFn>(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX']);
const KEYWORDS = new Set(['SELECT', 'FROM', 'WHERE', 'GROUP', 'BY', 'ORDER', 'LIMIT', 'AS', 'ASC', 'DESC', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'LIKE', 'DISTINCT', 'TRUE', 'FALSE']);

// ---------- Parser ----------

export function parseSql(src: string): SqlQuery {
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p];
  const next = () => toks[p++];
  const matchKw = (kw: string): boolean => {
    if (peek().kind === 'ident' && peek().upper === kw) {
      p++;
      return true;
    }
    return false;
  };
  const expectKw = (kw: string) => {
    if (!matchKw(kw)) throw new Error(`Expected ${kw} near "${peek().text || 'end'}"`);
  };

  const toPath = (raw: string): JsonPath => {
    const clean = raw.startsWith('$.') ? raw.slice(2) : raw.startsWith('.') ? raw.slice(1) : raw;
    return parsePath(clean) ?? [clean];
  };

  expectKw('SELECT');
  const select: SelectItem[] = [];
  let hasAggregate = false;

  while (true) {
    if (peek().kind === 'punct' && peek().text === '*') {
      next();
      select.push({ kind: 'star', alias: '*' });
    } else if (peek().kind === 'ident' && AGG_FNS.has(peek().upper as AggFn) && toks[p + 1]?.text === '(') {
      const agg = next().upper as AggFn;
      next(); // '('
      let distinct = false;
      if (matchKw('DISTINCT')) distinct = true;
      let rawPath = '*';
      let path: JsonPath | undefined;
      if (peek().text === '*') {
        next();
      } else if (peek().kind === 'ident') {
        rawPath = next().text;
        path = toPath(rawPath);
      } else {
        throw new Error(`Expected column or * inside ${agg}(...)`);
      }
      if (next().text !== ')') throw new Error(`Expected ")" after ${agg}(...)`);
      let alias = `${agg.toLowerCase()}_${rawPath === '*' ? 'all' : rawPath.replace(/[^A-Za-z0-9_]+/g, '_')}`;
      if (matchKw('AS')) {
        alias = next().text;
      } else if (peek().kind === 'ident' && !KEYWORDS.has(peek().upper)) {
        alias = next().text;
      }
      hasAggregate = true;
      select.push({ kind: 'agg', agg, distinct, path, rawPath, alias });
    } else if (peek().kind === 'ident') {
      const rawPath = next().text;
      let alias = rawPath;
      if (matchKw('AS')) {
        alias = next().text;
      } else if (peek().kind === 'ident' && !KEYWORDS.has(peek().upper)) {
        alias = next().text;
      }
      select.push({ kind: 'field', path: toPath(rawPath), rawPath, alias });
    } else {
      throw new Error(`Expected column expression near "${peek().text || 'end'}"`);
    }
    if (peek().text === ',') {
      next();
      continue;
    }
    break;
  }

  // Optional FROM <table_name>
  if (matchKw('FROM')) {
    if (peek().kind === 'ident' || peek().kind === 'str') next();
  }

  // Optional WHERE
  const parseLiteral = (): JVal => {
    const t = next();
    if (t.kind === 'str') return t.text;
    if (t.kind === 'num') {
      const n = Number(t.text);
      return Number.isFinite(n) ? n : t.text;
    }
    if (t.kind === 'ident') {
      if (t.upper === 'TRUE') return true;
      if (t.upper === 'FALSE') return false;
      if (t.upper === 'NULL') return null;
      return t.text;
    }
    throw new Error(`Expected literal value near "${t.text || 'end'}"`);
  };

  const parsePrimary = (): WhereExpr => {
    if (matchKw('NOT')) return { kind: 'not', expr: parsePrimary() };
    if (peek().text === '(') {
      next();
      const inner = parseOr();
      if (next().text !== ')') throw new Error('Expected closing ")"');
      return inner;
    }
    if (peek().kind !== 'ident') throw new Error(`Expected field name near "${peek().text || 'end'}"`);
    const field = next().text;
    const path = toPath(field);
    if (matchKw('IS')) {
      const negated = matchKw('NOT');
      expectKw('NULL');
      return { kind: 'null', path, negated };
    }
    const negatedIn = matchKw('NOT');
    if (matchKw('IN')) {
      if (next().text !== '(') throw new Error('Expected "(" after IN');
      const values: JVal[] = [];
      while (peek().text !== ')' && peek().kind !== 'eof') {
        values.push(parseLiteral());
        if (peek().text === ',') next();
      }
      if (next().text !== ')') throw new Error('Expected ")" after IN list');
      return { kind: 'in', path, values, negated: negatedIn };
    }
    if (negatedIn) throw new Error('Expected IN after NOT');
    if (matchKw('LIKE')) {
      return { kind: 'cmp', path, op: 'LIKE', value: parseLiteral() };
    }
    if (peek().kind === 'op') {
      const op = next().text as '=' | '!=' | '>' | '>=' | '<' | '<=';
      return { kind: 'cmp', path, op, value: parseLiteral() };
    }
    throw new Error(`Expected comparison operator after "${field}"`);
  };

  const parseAnd = (): WhereExpr => {
    let left = parsePrimary();
    while (matchKw('AND')) left = { kind: 'and', left, right: parsePrimary() };
    return left;
  };

  const parseOr = (): WhereExpr => {
    let left = parseAnd();
    while (matchKw('OR')) left = { kind: 'or', left, right: parseAnd() };
    return left;
  };

  let where: WhereExpr | null = null;
  if (matchKw('WHERE')) where = parseOr();

  // Optional GROUP BY
  const groupBy: { path: JsonPath; raw: string }[] = [];
  if (matchKw('GROUP')) {
    expectKw('BY');
    while (true) {
      if (peek().kind !== 'ident') throw new Error('Expected column name in GROUP BY');
      const raw = next().text;
      groupBy.push({ path: toPath(raw), raw });
      if (peek().text === ',') {
        next();
        continue;
      }
      break;
    }
  }

  // Optional ORDER BY
  const orderBy: OrderSpec[] = [];
  if (matchKw('ORDER')) {
    expectKw('BY');
    while (true) {
      const t = next();
      let target: string | number;
      if (t.kind === 'num') target = Math.max(1, Math.floor(Number(t.text)));
      else if (t.kind === 'ident') target = t.text;
      else throw new Error('Expected column name or position in ORDER BY');
      let dir: 1 | -1 = 1;
      if (matchKw('DESC')) dir = -1;
      else matchKw('ASC');
      orderBy.push({ target, dir });
      if (peek().text === ',') {
        next();
        continue;
      }
      break;
    }
  }

  // Optional LIMIT
  let limit: number | null = null;
  if (matchKw('LIMIT')) {
    const t = next();
    const n = Number(t.text);
    if (t.kind !== 'num' || !Number.isFinite(n) || n < 0) throw new Error('Expected non-negative integer after LIMIT');
    limit = Math.floor(n);
  }

  if (peek().text === ';') next();
  if (peek().kind !== 'eof') throw new Error(`Unexpected token "${peek().text}"`);

  return { select, where, groupBy, orderBy, limit, hasAggregate };
}

// ---------- Evaluator ----------

function keyOfVal(v: JVal | undefined): string {
  if (v === undefined) return 'u:';
  if (v === null) return 'z:';
  if (isContainer(v)) return 'j:' + compactJson(v);
  return `${typeof v}:${plainText(v)}`;
}

function compareCells(a: JVal | undefined, b: JVal | undefined): number {
  if (a === b) return 0;
  if (a === undefined || a === null) return 1;
  if (b === undefined || b === null) return -1;
  if ((typeof a === 'number' || a instanceof RawNum) && (typeof b === 'number' || b instanceof RawNum)) {
    return compareNumbers(a, b);
  }
  return plainText(a).localeCompare(plainText(b));
}

interface AggState {
  count: number;
  sum: number;
  min: number;
  max: number;
  distinct?: DistinctCounter;
  /** Values that are in `distinct` already. */
  seen?: Set<JVal>;
}

interface AggBucket {
  groupVals: JVal[];
  aggs: AggState[];
}

/** Runs a query over all records, in slices. */
export class SqlJob extends RowJob {
  private rowsOut: JObj[] = [];
  private totalMatched = 0;
  private capped = false;
  private readonly grouped: boolean;
  private readonly star: boolean;
  private readonly keep: number;
  private readonly fields: (FieldReader | undefined)[];
  private readonly aggItems: SelectItem[];
  private readonly aggFields: (FieldReader | undefined)[];
  private readonly groupFields: FieldReader[];
  private readonly buckets = new Map<string, AggBucket>();
  /** One field to group by: the bucket of a value, without making its key again. */
  private readonly byValue = new Map<JVal, AggBucket>();

  constructor(
    private readonly query: SqlQuery,
    rows: Rows,
  ) {
    super(rows);
    if (query.where) rows.where(query.where);
    this.grouped = query.groupBy.length > 0 || query.hasAggregate;
    this.star = query.select.length === 1 && query.select[0].kind === 'star';
    this.keep = Math.min(query.limit ?? Infinity, MAX_SQL_ROWS);
    this.fields = query.select.map((s) => (s.kind === 'field' && s.path ? rows.field(s.path) : undefined));
    this.aggItems = query.select.filter((s) => s.kind === 'agg');
    this.aggFields = this.aggItems.map((s) => (s.rawPath === '*' ? undefined : rows.field(s.path ?? [])));
    this.groupFields = query.groupBy.map((g) => rows.field(g.path));
  }

  protected add(): boolean | void {
    this.totalMatched++;
    if (this.grouped) {
      this.addToGroup();
      return;
    }
    const { query, rowsOut } = this;
    if (!query.orderBy.length && rowsOut.length >= this.keep) {
      this.capped = this.keep !== query.limit;
      return false;
    }
    rowsOut.push(this.output());
    // Only the first rows of the order are shown: the others can go as soon as there are enough.
    if (query.orderBy.length && rowsOut.length >= this.keep * 2 + 10_000) this.cut();
  }

  private output(): JObj {
    const rec = this.fields.every((f) => f) ? undefined : this.rows.record();
    if (this.star) return isObj(rec as JVal) ? (rec as JObj) : { value: rec as JVal };
    const out: JObj = {};
    this.query.select.forEach((item, k) => {
      const read = this.fields[k];
      if (read) out[item.alias] = read() ?? null;
      else if (item.kind === 'star') {
        if (isObj(rec as JVal)) Object.assign(out, rec);
        else out.value = rec as JVal;
      }
    });
    return out;
  }

  private newBucket(groupVals: JVal[]): AggBucket {
    return {
      groupVals,
      aggs: this.aggItems.map((it) => ({ count: 0, sum: 0, min: Infinity, max: -Infinity, ...(it.distinct ? { distinct: new DistinctCounter(EXACT_DISTINCT), seen: new Set<JVal>() } : {}) })),
    };
  }

  private bucket(): AggBucket {
    const read = this.groupFields;
    if (read.length === 1) {
      const v = read[0]() ?? null;
      const known = this.byValue.get(v);
      if (known) return known;
      const b = this.bucketOf([v]);
      if (!isContainer(v) && !(v instanceof RawNum)) this.byValue.set(v, b);
      return b;
    }
    return this.bucketOf(read.map((f) => f() ?? null));
  }

  private bucketOf(vals: JVal[]): AggBucket {
    const key = vals.map(keyOfVal).join('\x00');
    let b = this.buckets.get(key);
    if (!b) this.buckets.set(key, (b = this.newBucket(vals)));
    return b;
  }

  private addToGroup(): void {
    const b = this.bucket();
    const items = this.aggItems;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const st = b.aggs[i];
      const read = this.aggFields[i];
      if (it.agg === 'COUNT') {
        if (!read) {
          st.count++;
          continue;
        }
        const v = read();
        if (v === undefined || v === null) continue;
        if (!st.distinct || !st.seen) st.count++;
        else if (!st.seen.has(v)) {
          if (st.seen.size < 4096) st.seen.add(v);
          st.distinct.add(keyOfVal(v));
        }
      } else {
        const n = asNum(read ? read() : undefined);
        if (n === null) continue;
        st.count++;
        st.sum += n;
        if (n < st.min) st.min = n;
        if (n > st.max) st.max = n;
      }
    }
  }

  private columns(): string[] {
    if (!this.star) return this.query.select.map((s) => s.alias);
    return this.rowsOut.length ? Object.keys(this.rowsOut[0]) : [];
  }

  private cut(): void {
    const { orderBy } = this.query;
    const columns = this.columns();
    const keys = orderBy.map((o) => (typeof o.target === 'number' ? (columns[o.target - 1] ?? '') : o.target));
    if (this.rowsOut.length > 1) {
      this.rowsOut.sort((a, b) => {
        for (let k = 0; k < keys.length; k++) {
          const cmp = compareCells(a[keys[k]], b[keys[k]]);
          if (cmp !== 0) return cmp * orderBy[k].dir;
        }
        return 0;
      });
    }
    if (this.rowsOut.length > this.keep) {
      if (this.keep !== this.query.limit) this.capped = true;
      this.rowsOut.length = this.keep;
    }
  }

  result(): SqlResult {
    const { query } = this;
    let estimated = false;
    if (this.grouped) {
      // SQL standard: aggregate over 0 rows with no GROUP BY returns 1 summary row.
      if (!this.buckets.size && !query.groupBy.length) this.buckets.set('', this.newBucket([]));
      const groupPathKeys = query.groupBy.map((g) => JSON.stringify(g.path));
      this.rowsOut = [];
      for (const b of this.buckets.values()) {
        const out: JObj = {};
        let ai = 0;
        for (const item of query.select) {
          if (item.kind === 'field') {
            const gi = groupPathKeys.indexOf(item.path ? JSON.stringify(item.path) : '');
            out[item.alias] = gi >= 0 ? b.groupVals[gi] : null;
          } else if (item.kind === 'agg') {
            const st = b.aggs[ai++];
            if (st.distinct && !st.distinct.isExact) estimated = true;
            if (item.agg === 'COUNT') out[item.alias] = st.distinct ? st.distinct.estimate() : st.count;
            else if (item.agg === 'SUM') out[item.alias] = st.count ? Number(st.sum.toFixed(6)) : 0;
            else if (item.agg === 'AVG') out[item.alias] = st.count ? Number((st.sum / st.count).toFixed(4)) : null;
            else if (item.agg === 'MIN') out[item.alias] = st.count ? st.min : null;
            else if (item.agg === 'MAX') out[item.alias] = st.count ? st.max : null;
          }
        }
        this.rowsOut.push(out);
      }
    }
    const columns = this.columns();
    this.cut();
    return { rows: this.rowsOut, totalMatched: this.totalMatched, columns, capped: this.capped, estimated };
  }
}

export function executeSql(query: SqlQuery, records: Iterable<JVal>): SqlResult {
  return finish(new SqlJob(query, new ListRows(records))).result();
}

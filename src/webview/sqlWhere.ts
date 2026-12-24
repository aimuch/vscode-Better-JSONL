// The WHERE part of the SQL queries.
import type { JsonPath } from '../shared/protocol';
import { compareNumbers, getAt, plainText, RawNum, type JVal } from './json';

export type WhereExpr =
  | { kind: 'and' | 'or'; left: WhereExpr; right: WhereExpr }
  | { kind: 'not'; expr: WhereExpr }
  | { kind: 'cmp'; path: JsonPath; op: '=' | '!=' | '>' | '>=' | '<' | '<=' | 'LIKE'; value: JVal }
  | { kind: 'in'; path: JsonPath; values: JVal[]; negated?: boolean }
  | { kind: 'null'; path: JsonPath; negated: boolean };

/** A finite number, or null. */
export function asNum(v: JVal | undefined): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (v instanceof RawNum) {
    const n = Number(v.src);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function sqlEqual(a: JVal | undefined, b: JVal): boolean {
  if (a === undefined) return b === null;
  if (a === null || b === null) return a === b;
  if ((typeof a === 'number' || a instanceof RawNum) && (typeof b === 'number' || b instanceof RawNum)) {
    return compareNumbers(a, b) === 0;
  }
  if (typeof a === 'string' && typeof b === 'string') return a === b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return a === b;
  return plainText(a) === plainText(b);
}

function sqlLike(val: JVal | undefined, pattern: JVal): boolean {
  if (val === undefined || val === null) return false;
  const s = plainText(val);
  const p = String(pattern ?? '');
  const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.');
  return new RegExp(`^${escaped}$`, 'i').test(s);
}

export function evalWhere(expr: WhereExpr, rec: JVal): boolean {
  switch (expr.kind) {
    case 'and':
      return evalWhere(expr.left, rec) && evalWhere(expr.right, rec);
    case 'or':
      return evalWhere(expr.left, rec) || evalWhere(expr.right, rec);
    case 'not':
      return !evalWhere(expr.expr, rec);
    case 'null': {
      const v = getAt(rec, expr.path);
      const isNull = v === undefined || v === null;
      return expr.negated ? !isNull : isNull;
    }
    case 'in': {
      const v = getAt(rec, expr.path);
      const hit = expr.values.some((x) => sqlEqual(v, x));
      return expr.negated ? !hit : hit;
    }
    case 'cmp': {
      const v = getAt(rec, expr.path);
      if (expr.op === '=') return sqlEqual(v, expr.value);
      if (expr.op === '!=') return !sqlEqual(v, expr.value);
      if (expr.op === 'LIKE') return sqlLike(v, expr.value);
      if (v === undefined || v === null) return false;
      const na = asNum(v);
      const nb = asNum(expr.value);
      if (na !== null && nb !== null) {
        const cmp = compareNumbers(v as number | RawNum, expr.value as number | RawNum);
        return expr.op === '>' ? cmp > 0 : expr.op === '>=' ? cmp >= 0 : expr.op === '<' ? cmp < 0 : cmp <= 0;
      }
      const sa = plainText(v);
      const sb = plainText(expr.value);
      return expr.op === '>' ? sa > sb : expr.op === '>=' ? sa >= sb : expr.op === '<' ? sa < sb : sa <= sb;
    }
  }
}

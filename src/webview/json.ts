// JSON values, parsing and display helpers for the webview.
import type { JsonPath } from '../shared/protocol';

type RawJson = { rawJSON?: (text: string) => unknown };

/** A number whose source text JavaScript cannot hold exactly (for example 9007199254740993). */
export class RawNum {
  constructor(readonly src: string) {}

  /** JSON.stringify writes the exact number. Only used where the engine has JSON.rawJSON. */
  toJSON(): unknown {
    return (JSON as RawJson).rawJSON?.(this.src) ?? Number(this.src);
  }
}

/** JSON.stringify keeps the text of a RawNum. */
export const nativeStringify = typeof (JSON as RawJson).rawJSON === 'function';

export type JVal = null | boolean | number | string | RawNum | JVal[] | { [k: string]: JVal };
export type JObj = { [k: string]: JVal };

const sourceTextSupported = (() => {
  try {
    let ok = false;
    JSON.parse('[1]', function (_k: string, v: unknown, ctx?: { source?: string }) {
      if (ctx && ctx.source === '1') ok = true;
      return v;
    } as never);
    return ok;
  } catch {
    return false;
  }
})();

/**
 * A number that may not fit a JavaScript number: 16 or more digits where a number can start,
 * or a long fraction. Digits inside a string do not count: the slower parse below is only worth
 * it for real numbers (it takes about 6 times as long).
 */
const LONG_NUMBER = /(?:^|[\s:,[])-?(?:\d{16,}|(?=\d+\.\d)[\d.]{17,}|[\d.]+[eE][+-]?\d{3,})/;

/** The numbers of LONG_NUMBER that are not plain integers. */
const LONG_FRACTION = /(?:^|[\s:,[])-?(?:\d{16,}[.eE]|(?=\d+\.\d)[\d.]{17,}|[\d.]+[eE][+-]?\d{3,})/;

/**
 * Whether JSON.parse may round a number in this text. For 'integer' only integers beyond 2^53 can be
 * wrong, so they are easy to tell from the others; for 'fraction' any number can.
 */
export function isRisky(text: string): 'integer' | 'fraction' | undefined {
  if (!sourceTextSupported || !LONG_NUMBER.test(text)) return undefined;
  return LONG_FRACTION.test(text) ? 'fraction' : 'integer';
}

/** Digits in a number's text. A number with fewer than 16 cannot lose precision unless its exponent overflows. */
function digitCount(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 48 && c <= 57) n++;
    else if (c === 101 || c === 69) break;
  }
  return n;
}

function keepSource(_k: string, v: unknown, ctx?: { source?: string }): unknown {
  if (typeof v === 'number' && ctx && ctx.source !== undefined) {
    if (!Number.isFinite(v) || (!Number.isSafeInteger(v) && String(v) !== ctx.source && digitCount(ctx.source) >= 16)) {
      return new RawNum(ctx.source);
    }
  }
  return v;
}

/** Parses a number token and keeps a RawNum when a JavaScript number would lose precision or overflow. */
export function parseNumLiteral(raw: string): number | RawNum {
  const v = Number(raw);
  return !Number.isFinite(v) || (!Number.isSafeInteger(v) && String(v) !== raw && digitCount(raw) >= 16) ? new RawNum(raw) : v;
}

function normDecimal(s: string): { neg: boolean; digits: string; exp: number } {
  let i = 0;
  const neg = s[0] === '-';
  if (neg || s[0] === '+') i++;
  let eIdx = s.indexOf('e', i);
  if (eIdx < 0) eIdx = s.indexOf('E', i);
  const mant = eIdx < 0 ? s.slice(i) : s.slice(i, eIdx);
  const expPart = eIdx < 0 ? 0 : parseInt(s.slice(eIdx + 1), 10);
  const dot = mant.indexOf('.');
  const intPart = dot < 0 ? mant : mant.slice(0, dot);
  const fracPart = dot < 0 ? '' : mant.slice(dot + 1);
  const raw = intPart + fracPart;
  let first = 0;
  while (first < raw.length && raw.charCodeAt(first) === 48) first++;
  if (first === raw.length) return { neg: false, digits: '', exp: 0 };
  let last = raw.length;
  while (last > first && raw.charCodeAt(last - 1) === 48) last--;
  return { neg, digits: raw.slice(first, last), exp: intPart.length - first + expPart };
}

/** Exact numerical order for numbers and RawNum values (including >2^53 integers and long decimals). */
export function compareNumbers(a: number | RawNum, b: number | RawNum): number {
  if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === 'number' && !Number.isFinite(a)) return Number.isNaN(a) ? 0 : a < 0 ? -1 : 1;
  if (typeof b === 'number' && !Number.isFinite(b)) return Number.isNaN(b) ? 0 : b < 0 ? 1 : -1;
  const sa = a instanceof RawNum ? a.src : String(a);
  const sb = b instanceof RawNum ? b.src : String(b);
  if (sa === sb) return 0;
  const A = normDecimal(sa);
  const B = normDecimal(sb);
  if (!A.digits && !B.digits) return 0;
  if (!A.digits) return B.neg ? 1 : -1;
  if (!B.digits) return A.neg ? -1 : 1;
  if (A.neg !== B.neg) return A.neg ? -1 : 1;
  const sign = A.neg ? -1 : 1;
  if (A.exp !== B.exp) return A.exp < B.exp ? -sign : sign;
  return A.digits < B.digits ? -sign : A.digits > B.digits ? sign : 0;
}

/** JSON.parse that keeps the exact text of numbers that would lose precision. */
export function parseJson(text: string): JVal {
  if (sourceTextSupported && LONG_NUMBER.test(text)) return JSON.parse(text, keepSource as never) as JVal;
  return JSON.parse(text) as JVal;
}

export function isArr(v: JVal): v is JVal[] {
  return Array.isArray(v);
}

export function isObj(v: JVal): v is JObj {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof RawNum);
}

export function isContainer(v: JVal): v is JVal[] | JObj {
  return v !== null && typeof v === 'object' && !(v instanceof RawNum);
}

export type Kind = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';

export function kindOf(v: JVal): Kind {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (v instanceof RawNum) return 'number';
  return typeof v === 'object' ? 'object' : (typeof v as Kind);
}

export function entriesOf(v: JVal[] | JObj): [string | number, JVal][] {
  if (Array.isArray(v)) return v.map((x, i) => [i, x]);
  return Object.keys(v).map((k) => [k, v[k]]);
}

/** The first `max` members, without building the list of all of them. */
export function entriesHead(v: JVal[] | JObj, max: number): [string | number, JVal][] {
  const out: [string | number, JVal][] = [];
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length && i < max; i++) out.push([i, v[i]]);
    return out;
  }
  for (const k in v) {
    if (out.length >= max) break;
    out.push([k, v[k]]);
  }
  return out;
}

export function sizeOf(v: JVal[] | JObj): number {
  return Array.isArray(v) ? v.length : Object.keys(v).length;
}

/** Short display text for a primitive value. */
export function primText(v: JVal): string {
  if (v instanceof RawNum) return v.src;
  if (typeof v === 'string') return JSON.stringify(v);
  return String(v);
}

/** Display text without quotes (grid cells). */
export function plainText(v: JVal): string {
  if (v instanceof RawNum) return v.src;
  if (typeof v === 'string') return v;
  return String(v);
}

export function primClass(v: JVal): string {
  if (v === null) return 'tz';
  if (v instanceof RawNum || typeof v === 'number') return 'tn';
  if (typeof v === 'boolean') return 'tb';
  return 'ts';
}

export function summary(v: JVal[] | JObj): string {
  return Array.isArray(v) ? `[${v.length}]` : `{${Object.keys(v).length}}`;
}

/** Pretty JSON text from a parsed value. Stops at `maxLen` characters. */
export function stringifyPretty(v: JVal, indent = 2, maxLen = 200_000): string {
  const out: string[] = [];
  let len = 0;
  const pad = (d: number) => ' '.repeat(d * indent);
  const push = (s: string) => {
    out.push(s);
    len += s.length;
  };
  const walk = (x: JVal, d: number) => {
    if (len > maxLen) return;
    if (!isContainer(x)) return push(primText(x));
    const ents = entriesOf(x);
    const [open, close] = Array.isArray(x) ? ['[', ']'] : ['{', '}'];
    if (!ents.length) return push(open + close);
    if (d > 500) return push(open + ' … ' + close);
    push(open + '\n');
    ents.forEach(([k, c], i) => {
      push(pad(d + 1));
      if (typeof k === 'string') push(JSON.stringify(k) + ': ');
      walk(c, d + 1);
      push(i < ents.length - 1 ? ',\n' : '\n');
    });
    push(pad(d) + close);
  };
  walk(v, 0);
  const s = out.join('');
  return len > maxLen ? s.slice(0, maxLen) + '\n…' : s;
}

export function getAt(v: JVal, path: JsonPath): JVal | undefined {
  let cur: JVal | undefined = v;
  for (const seg of path) {
    if (cur === undefined || !isContainer(cur)) return undefined;
    cur = Array.isArray(cur) ? cur[seg as number] : (cur as JObj)[seg as string];
  }
  return cur;
}

const IDENT = /^[A-Za-z_$][\w$]*$/;

/** JSONPath text such as $.user.roles[0] or $["a.b"]. */
export function pathToString(path: JsonPath): string {
  let s = '$';
  for (const seg of path) {
    if (typeof seg === 'number') s += `[${seg}]`;
    else if (IDENT.test(seg)) s += `.${seg}`;
    else s += `[${JSON.stringify(seg)}]`;
  }
  return s;
}

/** Formats `path` as a jq path expression (for example `.user.roles[0]` or `.["a.b"]`). */
export function pathToJq(path: JsonPath): string {
  if (!path.length) return '.';
  let s = '';
  for (const seg of path) {
    if (typeof seg === 'number') s += `[${seg}]`;
    else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(seg)) s += `.${seg}`;
    else s += `[${JSON.stringify(seg)}]`;
  }
  return s.startsWith('[') ? `.${s}` : s;
}

/** Parses "user.name", "$.tags[0]" or '$["a.b"].c'. */
export function parsePath(text: string): JsonPath | undefined {
  let s = text.trim();
  if (s.startsWith('$')) s = s.slice(1);
  const out: JsonPath = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === '.') {
      i++;
      continue;
    }
    if (s[i] === '[') {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      let end = -1;
      if (s[j] === '"' || s[j] === "'") {
        const quote = s[j];
        j++;
        while (j < s.length) {
          if (s[j] === '\\') {
            j += 2;
            continue;
          }
          if (s[j] === quote) {
            j++;
            break;
          }
          j++;
        }
        while (j < s.length && /\s/.test(s[j])) j++;
        if (s[j] === ']') end = j;
      } else {
        end = s.indexOf(']', i);
      }
      if (end < 0) return undefined;
      const inner = s.slice(i + 1, end).trim();
      if (/^\d+$/.test(inner)) out.push(Number(inner));
      else {
        try {
          const normalized = inner.startsWith("'") && inner.endsWith("'") ? `"${inner.slice(1, -1).replace(/\\'/g, "'").replace(/"/g, '\\"')}"` : inner;
          const parsed: unknown = JSON.parse(normalized);
          if (typeof parsed !== 'string' && typeof parsed !== 'number') return undefined;
          out.push(parsed);
        } catch {
          return undefined;
        }
      }
      i = end + 1;
      continue;
    }
    const m = /^[^.[\]]+/.exec(s.slice(i));
    if (!m) return undefined;
    out.push(m[0]);
    i += m[0].length;
  }
  return out;
}

// Path keys: a compact, typed encoding of a JSON path for maps, sets and
// data-* attributes. The HTML parser keeps U+001D to U+001F (it replaces U+0000).
// A key that holds one of these three characters is escaped, so two paths never share a key.
const SEP = '\u001f';
const NUM = '\u001e';
const ESCAPE = '\u001d';
const SPECIAL = /[\u001d-\u001f]/;

function escapeKey(k: string): string {
  return SPECIAL.test(k) ? k.replace(/[\u001d-\u001f]/g, (c) => ESCAPE + String.fromCharCode(c.charCodeAt(0) + 0x40)) : k;
}

function unescapeKey(k: string): string {
  return k.includes(ESCAPE) ? k.replace(/\u001d(.)/g, (_m, c: string) => String.fromCharCode(c.charCodeAt(0) - 0x40)) : k;
}

export function childKey(parent: string, k: string | number): string {
  return parent + SEP + (typeof k === 'number' ? NUM + k : escapeKey(k));
}

export function decodeKey(key: string): JsonPath {
  if (!key) return [];
  return key
    .split(SEP)
    .slice(1)
    .map((s) => (s[0] === NUM ? Number(s.slice(1)) : unescapeKey(s)));
}

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

const TOKEN = /("(?:[^"\\]|\\.)*"?)(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|(true|false|null)\b|([{}[\],:])|(\s+)|([^\s"{}[\],:]+)/g;

/** Syntax-highlighted HTML for raw JSON text (one line). */
export function highlightRaw(text: string): string {
  const out: string[] = [];
  TOKEN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN.exec(text))) {
    if (m[1] !== undefined) {
      out.push(`<span class="${m[2] ? 'tk' : 'ts'}">${esc(m[1])}</span>`);
      if (m[2]) out.push(`<span class="tp">${esc(m[2])}</span>`);
    } else if (m[3] !== undefined) out.push(`<span class="tn">${m[3]}</span>`);
    else if (m[4] !== undefined) out.push(`<span class="${m[4] === 'null' ? 'tz' : 'tb'}">${m[4]}</span>`);
    else if (m[5] !== undefined) out.push(`<span class="tp">${m[5]}</span>`);
    else if (m[6] !== undefined) out.push(m[6]);
    else out.push(`<span class="tx">${esc(m[7])}</span>`);
  }
  return out.join('');
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

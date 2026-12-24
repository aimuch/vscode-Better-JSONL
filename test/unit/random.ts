// Random JSON Lines files for the tests: the same seed gives the same file.
import { ByteStore, DocModel } from '../../src/webview/model';
import { scanChunk } from '../../src/webview/scan';

export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

const LEVELS = ['info', 'warn', 'error', 'ERROR', '', 'İstanbul', 'ΣΑΣ', '日志', 'a"b', 'tab\t', '5', 'true', 'null', '\u2028x'];

/** One random line. `wild`: also bad lines, blank lines and values that are not objects. */
export function randomLine(rand: () => number, i: number, wild: boolean, objects: boolean): string {
  const pick = <T>(a: readonly T[]): T => a[Math.floor(rand() * a.length)];
  if (wild && rand() < 0.03) return pick(['', '  ', '{"level":', '{bad}', '\t']);
  if (!objects && rand() < 0.02) return pick(['5', '"text"', '[1,2]', 'null', 'true']);
  const f: string[] = [];
  const add = (k: string, v: string) => f.push(`${JSON.stringify(k)}:${rand() < 0.1 ? ' ' : ''}${v}`);
  if (rand() < 0.95) add('level', JSON.stringify(pick(LEVELS)));
  if (rand() < 0.9) add('n', String(Math.floor(rand() * 5000) - 100));
  if (rand() < 0.9) add('ms', rand() < 0.05 ? pick(['null', '"12"', '-0', '1e3', 'true', '-0.0']) : (rand() * 1000).toFixed(3));
  add('id', JSON.stringify(`req-${i}-${Math.floor(rand() * 1e9)}`));
  if (rand() < 0.8) add('mixed', pick(['1', '"1"', 'null', 'false', 'true', '"x"', '1.50', '10', '2']));
  if (rand() < 0.3) add('big', pick(['9007199254740993', '12345678901234567890', '1', '9007199254740992']));
  if (rand() < 0.5) add('frac', pick(['0.1000000000000000055511151231257827', '1', '0.5']));
  if (rand() < 0.7) add('user', rand() < 0.1 ? 'null' : `{"name":${JSON.stringify(pick(LEVELS))},"age":${Math.floor(rand() * 90)}${rand() < 0.2 ? ',"geo":{"lat":1.5}' : ''}}`);
  if (rand() < 0.4) add('loose', pick(['{"a":1}', '{"a":2}', '"text"', '[1]', 'null']));
  if (rand() < 0.3) add('tags', pick(['[]', '["a","b"]', '[1]']));
  if (rand() < 0.05) add('level', '"second"');
  if (rand() < 0.9) add('ts', JSON.stringify(new Date(1.7e12 + i * 1000).toISOString()));
  if (rand() < 0.05) add(`rare${Math.floor(rand() * 20)}`, '1');
  return `{${f.join(',')}}`;
}

export function randomFile(rand: () => number, lines: number, opts: { wild?: boolean; objects?: boolean; eol?: string[]; bom?: boolean } = {}): Uint8Array {
  const eol = opts.eol ?? ['\n'];
  let out = opts.bom ? '\ufeff' : '';
  for (let i = 0; i < lines; i++) {
    out += randomLine(rand, i, opts.wild ?? true, opts.objects ?? true);
    if (i < lines - 1 || rand() < 0.5) out += eol[Math.floor(rand() * eol.length)];
  }
  return new TextEncoder().encode(out);
}

export function pieces(rand: () => number, data: Uint8Array, size: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let p = 0; p < data.length; ) {
    const n = Math.max(1, Math.floor(rand() * 2 * size));
    out.push(data.slice(p, p + n));
    p += n;
  }
  return out;
}

/** Loads a file like the view does. `scanned`: the share of the pieces a worker scans. */
export function load(rand: () => number, data: Uint8Array, size: number, scanned: number): DocModel {
  const parts = pieces(rand, data, size);
  const store = new ByteStore();
  const m = new DocModel(store, true);
  parts.forEach((p, k) => {
    const done = k === parts.length - 1;
    if (k && rand() < scanned) m.appendScanned(p, scanChunk(p), done);
    else store.append(p, done);
    if (rand() < 0.5) m.parseSome(rand() < 0.5 ? 0 : 1);
  });
  while (!m.parseSome(50));
  return m;
}

/** Every line read by itself: what the fast paths must agree with. */
export function plainLines(data: Uint8Array): string[] {
  let text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(data);
  if (text.startsWith('\ufeff')) text = text.slice(1);
  const lines = text.split(/\r\n|\r|\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

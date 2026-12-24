// The search of a large file looks at blocks of text and at typed columns. It must find the same
// records as a look at every line.
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchesRecord, parseQuery } from '../../src/webview/model';
import { RecordSearch } from '../../src/webview/recordSearch';
import { JQ, PATH_QUERIES } from './queries';
import { load, randomFile, randomLine, rng } from './random';

test('a search in blocks finds the same records as a search line by line', () => {
  const texts = ['error', 'ERROR', 'e', 'i\u0307stanbul', 'İstanbul', 'σας', 'ς', '日志', '"level": "error"', '"level":"error"', 'req-1', '\\"', '}', '{"level"', 'nothing here', 'x y', '\ufeff'];
  let found = 0;
  for (let seed = 300; seed < 312; seed++) {
    const rand = rng(seed);
    const data = randomFile(rand, 800, { eol: seed % 3 ? ['\n'] : ['\n', '\r\n', '\r'], bom: seed % 4 === 0, objects: seed % 5 !== 0 });
    const m = load(rand, data, seed % 2 ? 500 : 30_000, 0.5);
    if (seed % 2) {
      for (let k = 0; k < 10; k++) m.replaceLine(Math.floor(rand() * m.count), randomLine(rand, k, true, true));
      while (!m.parseSome(50));
    }
    for (const raw of [...texts, ...JQ, ...PATH_QUERIES]) {
      for (const opts of [{}, { caseSensitive: true }, { literal: true }, { regex: true }]) {
        const q = parseQuery(raw, m, undefined, opts);
        const search = new RecordSearch(m, q);
        while (!search.step(0));
        const want: number[] = [];
        for (let i = 0; i < m.count; i++) if (matchesRecord(m, i, q)) want.push(i);
        assert.deepEqual(search.matches, want, `seed ${seed} ${raw} ${JSON.stringify(opts)}`);
        found += want.length;
      }
    }
  }
  assert.ok(found > 30_000);
});

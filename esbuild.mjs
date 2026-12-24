import * as esbuild from 'esbuild';
import { existsSync } from 'node:fs';
import { workerSource } from './esbuild-worker.mjs';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/** @type {esbuild.BuildOptions[]} */
const builds = [
  {
    entryPoints: ['src/extension.ts'],
    outfile: 'dist/extension.js',
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: ['vscode'],
    // jsonc-parser's UMD build loads files at run time; its ESM build bundles cleanly.
    mainFields: ['module', 'main'],
  },
  {
    entryPoints: ['src/webview/main.ts'],
    outfile: 'dist/webview.js',
    platform: 'browser',
    format: 'iife',
    target: 'chrome114',
  },
  {
    entryPoints: ['src/webview/heatmap/main.ts'],
    outfile: 'dist/heatmap.js',
    platform: 'browser',
    format: 'iife',
    target: 'chrome114',
  },
  {
    entryPoints: ['src/webview/heatmap/heatmap.css'],
    outfile: 'dist/heatmap.css',
  },
  {
    entryPoints: ['src/webview/style.css'],
    outfile: 'dist/webview.css',
  },
  {
    entryPoints: ['test/host/tests.ts'],
    outfile: 'dist-test/host/tests.js',
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: ['vscode', 'mocha'],
    mainFields: ['module', 'main'],
  },
  {
    entryPoints: ['test/unit/unit.test.ts', 'test/unit/engine.test.ts', 'test/unit/search.test.ts', 'test/unit/analysis.test.ts', 'test/unit/heatmap.test.ts'],
    outdir: 'dist-test/unit',
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    mainFields: ['module', 'main'],
  },
  {
    entryPoints: ['test/host/suite.ts'],
    outfile: 'dist-test/host/suite.js',
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: ['vscode', 'mocha'],
  },
];

const common = {
  plugins: [workerSource(production)],
  bundle: true,
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

if (watch) {
  for (const b of builds) {
    const ctx = await esbuild.context({ ...common, ...b });
    await ctx.watch();
  }
} else {
  const list = (production ? builds.filter((b) => !(b.outfile ?? b.outdir).startsWith('dist-test')) : builds).filter((b) => existsSync(b.entryPoints[0]));
  await Promise.all(list.map((b) => esbuild.build({ ...common, ...b })));
}

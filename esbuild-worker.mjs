// Build step for scripts that run in a worker. A webview can only start one from text in the bundle.
import * as esbuild from 'esbuild';
import { resolve } from 'node:path';

/** `import source from 'worker:./x.ts'`: x.ts and what it imports as one script, as text. */
export const workerSource = (minify) => ({
  name: 'worker-source',
  setup(build) {
    build.onResolve({ filter: /^worker:/ }, (a) => ({ path: resolve(a.resolveDir, a.path.slice(7)), namespace: 'worker-source' }));
    build.onLoad({ filter: /.*/, namespace: 'worker-source' }, async (a) => {
      const out = await esbuild.build({ entryPoints: [a.path], bundle: true, write: false, minify, format: 'iife', platform: 'browser', target: 'chrome114', metafile: true });
      return { contents: out.outputFiles[0].text, loader: 'text', watchFiles: Object.keys(out.metafile.inputs).map((f) => resolve(f)) };
    });
  },
});

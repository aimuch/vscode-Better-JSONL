/** A worker script, built and put into the bundle as text (see esbuild.mjs). */
declare module 'worker:*' {
  const source: string;
  export default source;
}

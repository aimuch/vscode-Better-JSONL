// The webview of the extension, with its App object where the benchmark can reach it.
import { App } from '../../src/webview/app';

(globalThis as { app?: App }).app = new App(document.getElementById('app') as HTMLElement);

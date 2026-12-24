// Runs in a worker: scans pieces of a large file (see scan.ts), so the view stays free while a file
// loads. A piece is moved here and back, never copied.
import { scanBuffers, scanChunk, type ChunkScan } from './scan';

export interface ScanJob {
  id: number;
  data: Uint8Array;
}

export interface ScanAnswer {
  id: number;
  data: Uint8Array;
  /** Missing when the scan failed: the view then scans this piece itself. */
  scan?: ChunkScan;
}

interface WorkerScope {
  onmessage: ((e: { data: ScanJob }) => void) | null;
  postMessage(message: ScanAnswer | 'ready', transfer?: ArrayBuffer[]): void;
}

const scope = globalThis as unknown as WorkerScope;

scope.onmessage = (e) => {
  const { id, data } = e.data;
  let scan: ChunkScan | undefined;
  try {
    scan = scanChunk(data);
  } catch {
    scan = undefined;
  }
  scope.postMessage({ id, data, scan }, [data.buffer as ArrayBuffer, ...new Set(scan ? scanBuffers(scan) : [])]);
};
scope.postMessage('ready');

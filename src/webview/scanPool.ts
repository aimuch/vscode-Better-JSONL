// Hands the pieces of a loading file to workers and returns them in file order.
import type { ChunkScan } from './scan';
import type { ScanAnswer, ScanJob } from './scanWorker';
import source from 'worker:./scanWorker.ts';

const MAX_WORKERS = 4;
/** Workers that have not started by then are not waited for. */
const START_MS = 1500;
/** Pieces a worker has at a time: one to work on, one to go on with. */
const PER_WORKER = 2;

interface Piece {
  data: Uint8Array;
  scan?: ChunkScan;
  /** waiting: here, not handed out; out: a worker has it; back: ready to deliver. */
  state: 'waiting' | 'out' | 'back';
}

interface Slot {
  worker: Worker;
  ready: boolean;
  busy: number;
}

export class ScanPool {
  private readonly pieces = new Map<number, Piece>();
  private nextId = 0;
  private nextOut = 0;
  private closed = false;
  private stopped = false;
  private slots: Slot[] = [];
  private startTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * `deliver` gets each piece in file order; without `scan` the view scans it.
   * `lost`: a worker died with a piece of the file, which has to be read again.
   */
  constructor(
    private readonly deliver: (data: Uint8Array, scan: ChunkScan | undefined, done: boolean) => void,
    private readonly lost: () => void,
  ) {
    const cores = navigator.hardwareConcurrency || 2;
    const count = Math.min(MAX_WORKERS, Math.max(1, cores - 2));
    try {
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      for (let k = 0; k < count; k++) this.slots.push(this.open(url));
      this.startTimer = setTimeout(() => {
        this.slots = this.slots.filter((s) => s.ready || (s.worker.terminate(), false));
        this.work();
      }, START_MS);
      // The workers have read the address by the time they answer; until then it must stay.
      setTimeout(() => URL.revokeObjectURL(url), START_MS * 4);
    } catch {
      this.endWorkers();
    }
  }

  private open(url: string): Slot {
    const slot: Slot = { worker: new Worker(url), ready: false, busy: 0 };
    slot.worker.onmessage = (e: MessageEvent<ScanAnswer | 'ready'>) => {
      if (this.stopped) return;
      if (e.data === 'ready') slot.ready = true;
      else {
        const { id, data, scan } = e.data;
        slot.busy--;
        this.pieces.set(id, { data, scan, state: 'back' });
      }
      this.work();
    };
    slot.worker.onerror = (e) => {
      e.preventDefault();
      if (this.stopped) return;
      slot.worker.terminate();
      this.slots = this.slots.filter((s) => s !== slot);
      if (slot.busy) {
        this.stop();
        this.lost();
      } else this.work();
    };
    return slot;
  }

  /** The next piece of the file. `done`: it is the last one. */
  push(data: Uint8Array, done: boolean): void {
    if (this.stopped) return;
    this.closed = done;
    this.pieces.set(this.nextId++, { data, state: data.length ? 'waiting' : 'back' });
    this.work();
  }

  private work(): void {
    for (const [id, p] of this.pieces) {
      if (p.state !== 'waiting') continue;
      if (!this.slots.length) {
        p.state = 'back';
        continue;
      }
      let slot: Slot | undefined;
      for (const s of this.slots) if (s.ready && s.busy < PER_WORKER && (!slot || s.busy < slot.busy)) slot = s;
      if (!slot) break;
      slot.busy++;
      p.state = 'out';
      // The buffer moves to the worker. When it holds more than this piece, the piece is copied out.
      const data = p.data.byteLength === p.data.buffer.byteLength ? p.data : p.data.slice();
      p.data = new Uint8Array(0);
      slot.worker.postMessage({ id, data } satisfies ScanJob, [data.buffer as ArrayBuffer]);
    }
    for (;;) {
      const p = this.pieces.get(this.nextOut);
      if (!p || p.state !== 'back' || this.stopped) return;
      this.pieces.delete(this.nextOut++);
      const done = this.closed && this.nextOut === this.nextId;
      if (done) this.stop();
      this.deliver(p.data, p.scan, done);
    }
  }

  private endWorkers(): void {
    clearTimeout(this.startTimer);
    for (const s of this.slots) s.worker.terminate();
    this.slots = [];
  }

  stop(): void {
    this.stopped = true;
    this.pieces.clear();
    this.endWorkers();
  }
}

// Work in slices: a large file never blocks the view, and a job can be stopped at any time.

/** Work that is done in slices. */
export interface Job {
  /** 0 to 1. */
  readonly progress: number;
  /** Works for about `budgetMs`. Returns true when all is done. */
  step(budgetMs: number): boolean;
}

/** Time of one slice of background work: short enough for smooth scrolling and typing. */
export const SLICE_MS = 12;

const tasks = new Map<number, () => void>();
let nextTask = 0;
let channel: MessageChannel | undefined;

/**
 * Runs `fn` in a later task and returns a function that cancels it.
 * The task is a message, not a timer: the browser slows timers down a lot in a window that is
 * in the background or covered, and a scan or search of a large file would almost stop there.
 * Input and painting still come between two tasks. `waitMs` asks for a real pause (a timer).
 */
export function defer(fn: () => void, waitMs = 0): () => void {
  // Node (the unit tests) would not exit while a message port is open.
  if (waitMs > 0 || typeof document === 'undefined') {
    const timer = setTimeout(fn, waitMs);
    return () => clearTimeout(timer);
  }
  if (!channel) {
    channel = new MessageChannel();
    channel.port1.onmessage = (e: MessageEvent<number>) => {
      const task = tasks.get(e.data);
      tasks.delete(e.data);
      task?.();
    };
  }
  const id = nextTask++;
  tasks.set(id, fn);
  channel.port2.postMessage(id);
  return () => tasks.delete(id);
}

/** A job written as a generator: it yields its progress now and then, and returns the result. */
export class StepsJob<T> implements Job {
  progress = 0;
  value: T | undefined;

  constructor(private readonly steps: Generator<number, T>) {}

  step(budgetMs: number): boolean {
    const end = performance.now() + budgetMs;
    do {
      const s = this.steps.next();
      if (s.done) {
        this.value = s.value;
        this.progress = 1;
        return true;
      }
      this.progress = s.value;
    } while (performance.now() <= end);
    return false;
  }
}

export interface JobEvents<J extends Job> {
  done(job: J): void;
  /** Called after each slice but the last, with the share that is done (0 to 1). */
  progress?(share: number): void;
  failed?(error: unknown): void;
  /** False: the job is not needed any more. */
  wanted?(): boolean;
}

/**
 * Runs a job. The first slice runs now and may take `firstMs`: a small document is done without a
 * progress message in between. Returns a function that stops the job, or undefined when it is over.
 */
export function runJob<J extends Job>(job: J, on: JobEvents<J>, firstMs = 30): (() => void) | undefined {
  let stopped = false;
  let over = false;
  let cancel: () => void = () => undefined;
  const slice = (ms: number) => {
    if (stopped) return;
    if (on.wanted?.() === false) {
      over = true;
      return;
    }
    let done: boolean;
    try {
      done = job.step(ms);
    } catch (e) {
      over = true;
      if (!on.failed) throw e;
      on.failed(e);
      return;
    }
    if (done) {
      over = true;
      on.done(job);
      return;
    }
    on.progress?.(job.progress);
    cancel = defer(() => slice(SLICE_MS));
  };
  slice(firstMs);
  if (over) return undefined;
  return () => {
    stopped = true;
    cancel();
  };
}

export interface SliceOptions {
  /** Target time budget per slice in ms. */
  budgetMs?: number;
  /** Optional AbortSignal to cancel in-flight work. */
  signal?: AbortSignal;
  /** Optional progress callback receiving (processed, total). */
  onProgress?: (done: number, total: number) => void;
}

/**
 * Iterates indices [0, total) in non-blocking time slices, invoking `step(i)`.
 * Returns `true` if completed, `false` if aborted via `signal`.
 */
export async function runSliced(total: number, step: (i: number) => boolean | void, opts: SliceOptions = {}): Promise<boolean> {
  const budget = opts.budgetMs ?? 10;
  const sig = opts.signal;
  let i = 0;
  while (i < total) {
    if (sig?.aborted) return false;
    const end = performance.now() + budget;
    while (i < total) {
      if (step(i) === false) return true;
      i++;
      if ((i & 63) === 0 && (sig?.aborted || performance.now() >= end)) break;
    }
    if (sig?.aborted) return false;
    opts.onProgress?.(i, total);
    if (i < total) await new Promise<void>((resolve) => defer(resolve));
  }
  return !sig?.aborted;
}

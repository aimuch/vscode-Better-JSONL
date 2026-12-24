// "Go to time": finds the record for a time stamp or a time of day, in slices.
import type { Job } from './compute';
import { parseTimestampMs } from './inspect';
import type { DocModel } from './model';
import { recordTimes } from './timeline';

const DAY_MS = 86_400_000;

export class TimeSearch implements Job {
  /** The record that was found. */
  target: number | undefined;
  private i = 0;
  private readonly at: (r: number) => number;
  private bestDiff = Infinity;
  private readonly day: string;

  private constructor(
    private readonly model: DocModel,
    /** Epoch milliseconds, or undefined for a time of day. */
    private readonly time: number | undefined,
    private readonly text: string,
  ) {
    this.at = recordTimes(model);
    this.day = /^\d:/.test(text) ? `0${text}` : text;
  }

  /** Undefined when the text is not a time. */
  static of(model: DocModel, text: string): TimeSearch | undefined {
    const stamp = parseTimestampMs(text);
    if (stamp) return new TimeSearch(model, stamp.epochMs, text);
    return /^\d{1,2}:\d{2}(?::\d{2})?$/.test(text) ? new TimeSearch(model, undefined, text) : undefined;
  }

  get progress(): number {
    return this.model.count ? this.i / this.model.count : 1;
  }

  step(budgetMs: number): boolean {
    const end = performance.now() + budgetMs;
    const n = this.model.count;
    while (this.i < n) {
      const r = this.i++;
      if (this.time === undefined ? this.isTimeOfDay(r) : this.isStamp(r, this.time)) {
        this.target = r;
        return true;
      }
      if ((r & 255) === 255 && performance.now() > end) return this.i >= n;
    }
    return true;
  }

  /** The first record at or after the time; if there is none, the closest one before it. */
  private isStamp(r: number, time: number): boolean {
    const ms = this.at(r);
    if (ms !== ms) return false;
    if (ms >= time) return true;
    if (time - ms < this.bestDiff) {
      this.bestDiff = time - ms;
      this.target = r;
    }
    return false;
  }

  /** The first record that shows this time, or that is at or after it on its day (local time or UTC). */
  private isTimeOfDay(r: number): boolean {
    const ms = this.at(r);
    if (ms === ms) {
      const d = new Date(ms);
      const local = clock((d.getHours() * 60 + d.getMinutes()) * 60 + d.getSeconds());
      if (local >= this.day || clock(Math.floor((((ms % DAY_MS) + DAY_MS) % DAY_MS) / 1000)) >= this.day) return true;
    }
    const line = this.model.scanText(r).slice(0, 300);
    return line.includes(this.day) || line.includes(this.text);
  }
}

function clock(seconds: number): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(Math.floor(seconds / 3600))}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;
}

// Dataset timeline distribution sparkline & interactive time-window brush filter.
import { t } from '../shared/i18n';
import { esc, isObj, type JObj } from './json';
import type { Job } from './compute';
import { extractRecordEpochMs, parseTimestampMs, TIME_KEYS } from './inspect';
import { K_ERROR, type DocModel } from './model';
import { finish } from './rows';

const TIME_CANDIDATES = ['ts', 'timestamp', 'time', '@timestamp', 'created_at', 'createdAt', 'updated_at', 'updatedAt', 'date', 'datetime', 'eventTime'];

export interface TimelineData {
  col: string;
  minMs: number;
  maxMs: number;
  buckets: number;
  counts: Int32Array;
  errors: Int32Array;
  /** Epoch ms per record (`NaN` when missing or unparseable). */
  rowTimes: Float64Array;
}

/** Detects the primary timestamp column in a JSONL model by checking common names and sampling values. */
export function detectTimeColumn(model: DocModel): string | undefined {
  if (!model.isJsonl || model.count < 2) return undefined;
  const cols = model.columns;
  const ordered = [
    ...TIME_CANDIDATES.filter((c) => cols.includes(c)),
    ...cols.filter((c) => !TIME_CANDIDATES.includes(c) && /(?:time|date|_at|^ts$)/i.test(c)),
  ];
  const limit = Math.min(model.count, 40);
  for (const col of ordered) {
    let hits = 0;
    for (let i = 0; i < limit; i++) {
      const v = model.scanValue(i);
      if (v && isObj(v) && Object.prototype.hasOwnProperty.call(v, col) && parseTimestampMs((v as JObj)[col])) {
        if (++hits >= 2 || (model.valid === 1 && hits === 1)) return col;
      }
    }
  }
  return undefined;
}

/** Reads the time stamp of every record of a JSON Lines document, in slices. */
export class TimelineJob implements Job {
  private i = 0;
  private readonly rowTimes: Float64Array;
  private readonly fast: ((row: number) => number) | undefined;

  constructor(
    private readonly model: DocModel,
    private readonly col: string,
    private readonly buckets = 48,
  ) {
    this.rowTimes = new Float64Array(model.count).fill(Number.NaN);
    this.fast = model.columnStore?.times(col);
  }

  get progress(): number {
    return this.rowTimes.length ? this.i / this.rowTimes.length : 1;
  }

  step(budgetMs: number): boolean {
    const end = performance.now() + budgetMs;
    const { model, rowTimes, fast, col } = this;
    const n = rowTimes.length;
    while (this.i < n) {
      const i = this.i++;
      if (fast) rowTimes[i] = fast(i);
      else {
        const v = model.isBlank(i) ? undefined : model.scanValue(i);
        const ts = v !== undefined && isObj(v) ? parseTimestampMs((v as JObj)[col]) : undefined;
        if (ts) rowTimes[i] = ts.epochMs;
      }
      if ((i & (fast ? 8191 : 63)) === 0 && performance.now() > end) return this.i >= n;
    }
    return true;
  }

  result(): TimelineData | undefined {
    const { model, rowTimes, buckets, col } = this;
    let minMs = Infinity;
    let maxMs = -Infinity;
    for (const ms of rowTimes) {
      if (ms < minMs) minMs = ms;
      if (ms > maxMs) maxMs = ms;
    }
    if (minMs > maxMs) return undefined;
    const counts = new Int32Array(buckets);
    const errors = new Int32Array(buckets);
    const span = Math.max(1, maxMs - minMs);
    let lastBucket = 0;
    for (let i = 0; i < rowTimes.length; i++) {
      const ms = rowTimes[i];
      if (ms === ms) {
        const b = Math.min(buckets - 1, Math.max(0, Math.floor(((ms - minMs) / span) * buckets)));
        counts[b]++;
        lastBucket = b;
      } else if (model.kind(i) === K_ERROR) errors[lastBucket]++;
    }
    return { col, minMs, maxMs, buckets, counts, errors, rowTimes };
  }
}

export function buildTimeline(model: DocModel, col: string, buckets = 48): TimelineData | undefined {
  return finish(new TimelineJob(model, col, buckets)).result();
}

/** The time of record r (see extractRecordEpochMs), NaN when it has none. */
export function recordTimes(model: DocModel): (r: number) => number {
  const store = model.columnStore;
  const slow = (r: number) => extractRecordEpochMs(model.scanValue(r)) ?? Number.NaN;
  if (!store) return slow;
  const cols: ((r: number) => number)[] = [];
  for (const k of TIME_KEYS) {
    if (!model.columns.includes(k)) continue;
    const c = store.times(k);
    if (!c) return slow;
    cols.push(c);
  }
  return (r) => {
    for (const c of cols) {
      const ms = c(r);
      if (ms === ms) return ms;
    }
    return Number.NaN;
  };
}

export function formatShortTime(epochMs: number, spanMs: number): string {
  const d = new Date(epochMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  if (spanMs < 86_400_000) {
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** The first and the last bar inside a time window. */
export function selectedBuckets(data: TimelineData, range: [number, number]): [number, number] {
  const span = Math.max(1, data.maxMs - data.minMs);
  const at = (ms: number) => ((ms - data.minMs) / span) * data.buckets;
  const clamp = (b: number) => Math.max(0, Math.min(data.buckets - 1, b));
  const lo = clamp(Math.floor(at(range[0]) + 1e-6));
  return [lo, Math.max(lo, clamp(Math.ceil(at(range[1]) - 1e-6) - 1))];
}

export function renderTimelineHtml(data: TimelineData, selRange: [number, number] | null): string {
  let maxCount = 1;
  for (let i = 0; i < data.buckets; i++) if (data.counts[i] > maxCount) maxCount = data.counts[i];
  const span = Math.max(1, data.maxMs - data.minMs);
  const bars: string[] = [];
  const [first, last] = selRange ? selectedBuckets(data, selRange) : [0, data.buckets - 1];
  for (let i = 0; i < data.buckets; i++) {
    const bStart = data.minMs + (i / data.buckets) * span;
    const inSel = i >= first && i <= last;
    const h = data.counts[i] > 0 ? Math.max(14, Math.round((data.counts[i] / maxCount) * 100)) : 0;
    const errDot = data.errors[i] > 0 ? `<span class="tl-err" title="${data.errors[i]} errors"></span>` : '';
    bars.push(
      `<div class="tl-slot${inSel ? ' in' : ' out'}" data-b="${i}" title="${esc(formatShortTime(bStart, span))} (${data.counts[i]})">${errDot}<span class="tl-bar" style="height:${h}%"></span></div>`,
    );
  }
  const windowText = (a: number, b: number) => t('Time window: {0} – {1}', formatShortTime(a, span), formatShortTime(b, span));
  const allText = `${data.col} · ${formatShortTime(data.minMs, span)} – ${formatShortTime(data.maxMs, span)}`;
  const rangeText = selRange ? windowText(selRange[0], selRange[1]) : allText;
  // The label and the button take the same room with and without a time window: the bars must not
  // move under the pointer while it drags.
  const room = [allText, windowText(data.minMs, data.maxMs)].map((x) => `<span aria-hidden="true">${esc(x)}</span>`).join('');
  const clearBtn = `<button class="chip tl-clear"${selRange ? '' : ' disabled'}>${esc(t('Clear time window'))}</button>`;
  return `<span class="tl-label dim" title="${esc(t('Drag across the bars to filter by time window'))}"><span>${esc(rangeText)}</span>${room}</span><div class="tl-track" role="group" tabindex="0" aria-label="${esc(`${rangeText}. ${t('Arrow keys move the time window, Shift changes its end, Escape clears it')}`)}">${bars.join('')}</div>${clearBtn}`;
}

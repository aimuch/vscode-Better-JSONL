// Zero-dependency interactive SVG chart builder for JSON / JSON Lines datasets.
// Supports: Time-Series Multi-Line (avg/p50/p95/count), Grouped Bar, and 2D Scatter Plot (click point -> jump to line).
import { t } from '../shared/i18n';
import type { JsonPath } from '../shared/protocol';
import { esc, plainText, RawNum, type JVal } from './json';
import { finish, ListRows, RowJob, type FieldReader, type Rows } from './rows';
import { QuantileSketch } from './sketch';

export type ChartKind = 'timeseries' | 'bar' | 'scatter';

export interface ChartConfig {
  kind: ChartKind;
  xPath: JsonPath;
  yPath: JsonPath | null;
  groupPath?: JsonPath | null;
  metric?: 'avg' | 'p50' | 'p95' | 'count' | 'sum';
  width?: number;
  height?: number;
}

export interface ChartResult {
  svg: string;
  pointCount: number;
  summary: string;
}

const PALETTE = ['#4fc1ff', '#f48771', '#89d185', '#cca700', '#c586c0', '#3dc9b0', '#ce9178', '#569cd6'];

function numOf(v: JVal | undefined): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (v instanceof RawNum) {
    const n = Number(v.src);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function fmtShort(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${(n / 1e9).toFixed(1)}G`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, '');
}

function fmtTimeShort(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

/** Points a scatter plot draws. Of more, it draws a random sample. */
const MAX_POINTS = 2500;

/** Numbers one after another, in arrays that grow. */
class Series {
  n = 0;
  x = new Float64Array(1024);
  y = new Float64Array(1024);
  line = new Uint32Array(1024);

  push(x: number, y: number, line: number): void {
    if (this.n === this.x.length) {
      const grow = <T extends Float64Array | Uint32Array>(a: T): T => {
        const b = new (a.constructor as new (n: number) => T)(a.length * 2);
        b.set(a);
        return b;
      };
      this.x = grow(this.x);
      this.y = grow(this.y);
      this.line = grow(this.line);
    }
    this.x[this.n] = x;
    this.y[this.n] = y;
    this.line[this.n++] = line;
  }
}

/** Collects what a chart needs from all records, in slices. */
export class ChartJob extends RowJob {
  /** Scatter: the drawn points, and how many there are. */
  readonly points: { x: number; y: number; line: number; group: string }[] = [];
  pointCount = 0;
  private seed = 1;
  /** Bar chart: one entry per label. */
  readonly bars = new Map<string, { count: number; nums: number; sum: number; sketch?: QuantileSketch }>();
  /** Time series. */
  readonly samples = new Series();
  private readonly fx: FieldReader;
  private readonly ft: () => number;
  private readonly fy: FieldReader | null;
  private readonly fg: FieldReader | null;
  private readonly percentile: boolean;

  constructor(
    rows: Rows,
    readonly cfg: ChartConfig,
  ) {
    super(rows);
    this.fx = rows.field(cfg.xPath);
    this.ft = rows.time(cfg.xPath);
    this.fy = cfg.yPath && rows.field(cfg.yPath);
    this.fg = cfg.groupPath?.length ? rows.field(cfg.groupPath) : null;
    this.percentile = cfg.metric === 'p50' || cfg.metric === 'p95';
  }

  protected add(): void {
    const { kind } = this.cfg;
    if (kind === 'timeseries') {
      const ts = this.ft();
      const y = this.fy ? numOf(this.fy()) : 1;
      if (ts === ts && y !== null) this.samples.push(ts, y, this.rows.line);
      return;
    }
    const xv = this.fx();
    if (kind === 'bar') {
      const label = xv === undefined ? '(missing)' : plainText(xv).slice(0, 32) || '(empty)';
      let b = this.bars.get(label);
      if (!b) this.bars.set(label, (b = { count: 0, nums: 0, sum: 0 }));
      b.count++;
      const yv = this.fy ? numOf(this.fy()) : null;
      if (yv === null) return;
      b.nums++;
      b.sum += yv;
      if (this.percentile) (b.sketch ??= new QuantileSketch()).add(yv);
    } else {
      const x = numOf(xv);
      const y = this.fy ? numOf(this.fy()) : null;
      if (x === null || y === null) return;
      let at = this.pointCount++;
      if (at >= MAX_POINTS) {
        // Reservoir sampling: every point has the same chance to be drawn. The same file gives the same plot.
        this.seed = (Math.imul(this.seed, 1664525) + 1013904223) >>> 0;
        at = Math.floor((this.seed / 4294967296) * this.pointCount);
        if (at >= MAX_POINTS) return;
      }
      this.points[at] = { x, y, line: this.rows.line, group: this.fg ? plainText(this.fg() ?? '') || '(none)' : 'all' };
    }
  }

  result(): ChartResult {
    return chartSvg(this);
  }
}

export function buildChartSvg(records: Iterable<JVal>, cfg: ChartConfig): ChartResult {
  return finish(new ChartJob(new ListRows(records), cfg)).result();
}

function chartSvg(job: ChartJob): ChartResult {
  const { cfg } = job;
  const W = cfg.width ?? 760;
  const H = cfg.height ?? 320;
  const padL = 56;
  const padR = 20;
  const padT = 24;
  const padB = 46;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  if (cfg.kind === 'scatter') {
    const pts = [...job.points].sort((a, b) => a.line - b.line);
    const groups = new Map<string, number>();
    for (const p of pts) if (!groups.has(p.group)) groups.set(p.group, groups.size);
    if (!pts.length) {
      return { svg: `<svg viewBox="0 0 ${W} ${H}" class="chart-svg"><text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="currentColor" opacity="0.6">No numeric X/Y pairs found.</text></svg>`, pointCount: 0, summary: '0 points' };
    }
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of pts) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    const spanX = maxX - minX || 1;
    const spanY = maxY - minY || 1;
    const sx = (x: number) => padL + ((x - minX) / spanX) * plotW;
    const sy = (y: number) => padT + plotH - ((y - minY) / spanY) * plotH;

    const grid: string[] = [];
    for (let i = 0; i <= 4; i++) {
      const gy = padT + (plotH * i) / 4;
      const val = maxY - (spanY * i) / 4;
      grid.push(`<line x1="${padL}" y1="${gy.toFixed(1)}" x2="${W - padR}" y2="${gy.toFixed(1)}" class="ch-grid"/>`);
      grid.push(`<text x="${padL - 8}" y="${(gy + 4).toFixed(1)}" text-anchor="end" class="ch-axis">${esc(fmtShort(val))}</text>`);
      const gx = padL + (plotW * i) / 4;
      const xval = minX + (spanX * i) / 4;
      grid.push(`<text x="${gx.toFixed(1)}" y="${H - padB + 16}" text-anchor="middle" class="ch-axis">${esc(fmtShort(xval))}</text>`);
    }
    const dots = pts.map((p) => {
      const color = PALETTE[(groups.get(p.group) ?? 0) % PALETTE.length];
      return `<circle cx="${sx(p.x).toFixed(1)}" cy="${sy(p.y).toFixed(1)}" r="3.5" fill="${color}" fill-opacity="0.78" class="ch-dot" data-chart-line="${p.line}"><title>Line ${p.line + 1} (${esc(p.group)}): X=${fmtShort(p.x)}, Y=${fmtShort(p.y)}</title></circle>`;
    });
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" class="chart-svg">
      ${grid.join('')}
      <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" class="ch-axis-line"/>
      <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" class="ch-axis-line"/>
      ${dots.join('')}
    </svg>`;
    return { svg, pointCount: pts.length, summary: job.pointCount > pts.length ? t('{0} of {1} points (random sample)', pts.length.toLocaleString(), job.pointCount.toLocaleString()) : `${pts.length.toLocaleString()} points` };
  }

  if (cfg.kind === 'bar') {
    const metric = cfg.metric ?? (cfg.yPath ? 'avg' : 'count');
    const items = [...job.bars.entries()]
      .map(([label, b]) => {
        const val =
          metric === 'count' || !cfg.yPath
            ? b.count
            : metric === 'sum'
              ? b.sum
              : metric === 'p50'
                ? (b.sketch?.quantile(0.5) ?? NaN)
                : metric === 'p95'
                  ? (b.sketch?.quantile(0.95) ?? NaN)
                  : b.sum / b.nums;
        return { label, val: Number.isFinite(val) ? val : 0 };
      })
      .sort((a, b) => b.val - a.val)
      .slice(0, 20);
    if (!items.length) {
      return { svg: `<svg viewBox="0 0 ${W} ${H}" class="chart-svg"><text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="currentColor" opacity="0.6">No data to plot.</text></svg>`, pointCount: 0, summary: '0 groups' };
    }
    const maxV = Math.max(...items.map((i) => Math.abs(i.val)), 1);
    const barW = Math.max(8, Math.min(48, plotW / items.length - 6));
    const step = plotW / items.length;
    const grid: string[] = [];
    for (let i = 0; i <= 4; i++) {
      const gy = padT + (plotH * i) / 4;
      const val = maxV * (1 - i / 4);
      grid.push(`<line x1="${padL}" y1="${gy.toFixed(1)}" x2="${W - padR}" y2="${gy.toFixed(1)}" class="ch-grid"/>`);
      grid.push(`<text x="${padL - 8}" y="${(gy + 4).toFixed(1)}" text-anchor="end" class="ch-axis">${esc(fmtShort(val))}</text>`);
    }
    const bars = items.map((it, idx) => {
      const bh = Math.max(1, (Math.max(0, it.val) / maxV) * plotH);
      const bx = padL + idx * step + (step - barW) / 2;
      const by = padT + plotH - bh;
      const color = PALETTE[idx % PALETTE.length];
      const lbl = it.label.length > 10 ? it.label.slice(0, 9) + '…' : it.label;
      return `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="2" fill="${color}" class="ch-bar"><title>${esc(it.label)}: ${fmtShort(it.val)}</title></rect>
        <text x="${(bx + barW / 2).toFixed(1)}" y="${H - padB + 15}" text-anchor="middle" class="ch-axis">${esc(lbl)}</text>`;
    });
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" class="chart-svg">
      ${grid.join('')}
      <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" class="ch-axis-line"/>
      ${bars.join('')}
    </svg>`;
    return { svg, pointCount: items.length, summary: `Top ${items.length} groups (${metric})` };
  }

  // Time-series multi-line (buckets across [minTs, maxTs])
  const { samples } = job;
  let minTs = Infinity, maxTs = -Infinity;
  for (let i = 0; i < samples.n; i++) {
    if (samples.x[i] < minTs) minTs = samples.x[i];
    if (samples.x[i] > maxTs) maxTs = samples.x[i];
  }
  if (samples.n < 2) {
    return { svg: `<svg viewBox="0 0 ${W} ${H}" class="chart-svg"><text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="currentColor" opacity="0.6">Need at least 2 timestamped records.</text></svg>`, pointCount: samples.n, summary: `${samples.n} points` };
  }
  const B = Math.min(48, Math.max(8, Math.floor(samples.n / 2)));
  const span = maxTs - minTs || 1;
  const buckets = Array.from({ length: B }, () => ({ count: 0, sketch: new QuantileSketch(), firstLine: -1 }));
  for (let i = 0; i < samples.n; i++) {
    const b = buckets[Math.min(B - 1, Math.floor(((samples.x[i] - minTs) / span) * B))];
    b.count++;
    if (cfg.yPath) b.sketch.add(samples.y[i]);
    if (b.firstLine < 0) b.firstLine = samples.line[i];
  }
  const series = cfg.yPath
    ? [
        { name: 'avg', color: PALETTE[0], vals: buckets.map((b) => (b.count ? b.sketch.avg : null)) },
        { name: 'p95', color: PALETTE[1], vals: buckets.map((b) => (b.count ? b.sketch.quantile(0.95) : null)) },
      ]
    : [{ name: 'count', color: PALETTE[0], vals: buckets.map((b) => b.count) }];

  let maxV = 1;
  for (const sr of series) for (const v of sr.vals) if (v !== null && v > maxV) maxV = v;
  const sx = (i: number) => padL + (i / (B - 1)) * plotW;
  const sy = (v: number) => padT + plotH - (v / maxV) * plotH;

  const grid: string[] = [];
  for (let i = 0; i <= 4; i++) {
    const gy = padT + (plotH * i) / 4;
    const val = maxV * (1 - i / 4);
    grid.push(`<line x1="${padL}" y1="${gy.toFixed(1)}" x2="${W - padR}" y2="${gy.toFixed(1)}" class="ch-grid"/>`);
    grid.push(`<text x="${padL - 8}" y="${(gy + 4).toFixed(1)}" text-anchor="end" class="ch-axis">${esc(fmtShort(val))}</text>`);
  }
  for (let i = 0; i <= 3; i++) {
    const gx = padL + (plotW * i) / 3;
    const ts = minTs + (span * i) / 3;
    grid.push(`<text x="${gx.toFixed(1)}" y="${H - padB + 16}" text-anchor="middle" class="ch-axis">${esc(fmtTimeShort(ts))}</text>`);
  }

  const lines: string[] = [];
  const legend: string[] = [];
  series.forEach((sr, sIdx) => {
    const pts: string[] = [];
    sr.vals.forEach((v, i) => {
      if (v === null) return;
      pts.push(`${pts.length ? 'L' : 'M'}${sx(i).toFixed(1)},${sy(v).toFixed(1)}`);
      if (sIdx === 0 && buckets[i].firstLine >= 0) {
        lines.push(`<circle cx="${sx(i).toFixed(1)}" cy="${sy(v).toFixed(1)}" r="3" fill="${sr.color}" class="ch-dot" data-chart-line="${buckets[i].firstLine}"><title>${sr.name}: ${fmtShort(v)} (line ${buckets[i].firstLine + 1})</title></circle>`);
      }
    });
    if (pts.length) lines.push(`<path d="${pts.join(' ')}" fill="none" stroke="${sr.color}" stroke-width="2"/>`);
    legend.push(`<g transform="translate(${padL + sIdx * 70}, 14)"><rect width="10" height="3" y="-4" fill="${sr.color}"/><text x="14" class="ch-axis">${esc(sr.name)}</text></g>`);
  });

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" class="chart-svg">
    ${grid.join('')}
    <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" class="ch-axis-line"/>
    ${lines.join('')}
    ${legend.join('')}
  </svg>`;
  return { svg, pointCount: samples.n, summary: `${samples.n.toLocaleString()} records in ${B} buckets` };
}

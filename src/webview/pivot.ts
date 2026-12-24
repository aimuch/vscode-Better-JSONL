// Nested field discovery and Group-By / Pivot aggregation engine.
import { t } from '../shared/i18n';
import type { JsonPath } from '../shared/protocol';
import { esc, isContainer, isObj, pathToJq, pathToString, plainText, RawNum, type JObj, type JVal } from './json';
import { compactJson } from './query';
import { finish, ListRows, RowJob, type FieldReader, type Rows } from './rows';
import { QuantileSketch } from './sketch';

export interface DiscoveredPath {
  path: JsonPath;
  /** Display label such as `user.name` or `items[0].price`. */
  label: string;
  isNumeric: boolean;
  count: number;
}

export function formatPathLabel(path: JsonPath): string {
  const s = pathToString(path);
  return s.startsWith('$.') ? s.slice(2) : s.startsWith('$') ? s.slice(1) : s;
}

/** Discovers scalar and container paths up to depth 4 from a sample of records. */
export function discoverFieldPaths(records: Iterable<JVal>, maxSample = 400): DiscoveredPath[] {
  const map = new Map<string, { path: JsonPath; numCount: number; count: number }>();
  let seen = 0;
  const walk = (v: JVal, path: JsonPath, depth: number) => {
    if (depth > 4 || map.size > 400) return;
    if (!isContainer(v)) {
      if (!path.length) return;
      const key = JSON.stringify(path);
      let e = map.get(key);
      if (!e) {
        e = { path, numCount: 0, count: 0 };
        map.set(key, e);
      }
      e.count++;
      if (typeof v === 'number' || v instanceof RawNum) e.numCount++;
      return;
    }
    if (Array.isArray(v)) {
      if (path.length) {
        const key = JSON.stringify(path);
        let e = map.get(key);
        if (!e) {
          e = { path, numCount: 0, count: 0 };
          map.set(key, e);
        }
        e.count++;
      }
      if (v.length > 0 && isObj(v[0])) walk(v[0], [...path, 0], depth + 1);
      return;
    }
    for (const k of Object.keys(v as JObj)) {
      walk((v as JObj)[k], [...path, k], depth + 1);
    }
  };
  for (const r of records) {
    walk(r, [], 0);
    if (++seen >= maxSample) break;
  }
  return [...map.values()].map((e) => ({
    path: e.path,
    label: formatPathLabel(e.path),
    isNumeric: e.numCount > 0 && e.numCount >= e.count * 0.5,
    count: e.count,
  }));
}

export interface PivotGroup {
  keyId: string;
  label: string;
  rawVal: JVal | undefined;
  count: number;
  share: number;
  filterQuery: string;
  numCount: number;
  sum: number;
  avg: number;
  min: number;
  max: number;
  p50: number;
  p95: number;
}

export interface PivotResult {
  totalRecords: number;
  groups: PivotGroup[];
  hasMetric: boolean;
  distinctGroups?: number;
}

export interface CrossTabResult {
  totalRecords: number;
  rowLabels: string[];
  colLabels: string[];
  /** All groups there are; the largest ones are in the table. */
  rowCount: number;
  colCount: number;
  rowFilters: string[];
  colFilters: string[];
  /** Matrix[r][c] = { count, sum, avg, numCount } */
  cells: { count: number; sum: number; avg: number; numCount: number }[][];
  rowTotals: number[];
  colTotals: number[];
  maxCell: number;
  hasMetric: boolean;
}

function numOf(v: JVal | undefined): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (v instanceof RawNum) {
    const n = Number(v.src);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function keyAndLabel(gv: JVal | undefined): { keyId: string; label: string } {
  if (gv === undefined) return { keyId: 'u:', label: t('(missing)') };
  if (gv === null) return { keyId: 'z:', label: 'null' };
  if (isContainer(gv)) {
    const cj = compactJson(gv);
    return { keyId: 'j:' + cj, label: cj.length > 100 ? cj.slice(0, 100) + '…' : cj };
  }
  if (typeof gv === 'string') return { keyId: 's:' + gv, label: gv === '' ? '""' : gv };
  if (typeof gv === 'boolean') return { keyId: 'b:' + String(gv), label: String(gv) };
  const s = plainText(gv);
  return { keyId: 'n:' + s, label: s };
}

function jqFilterFor(path: JsonPath, rawVal: JVal | undefined): string {
  const jqPath = pathToJq(path);
  if (rawVal === undefined) {
    const parent = path.slice(0, -1);
    const last = path[path.length - 1];
    return typeof last === 'string'
      ? `${parent.length ? pathToJq(parent) + ' | ' : ''}(has(${JSON.stringify(last)}) | not)`
      : `${jqPath} == null`;
  }
  if (!isContainer(rawVal)) {
    const rhs = rawVal instanceof RawNum ? rawVal.src : JSON.stringify(rawVal);
    return `${jqPath} == ${rhs}`;
  }
  return `${jqPath} == ${compactJson(rawVal)}`;
}

/** Up to this many numbers the percentiles of a group are exact; beyond that they are within 1%. */
export const EXACT_QUANTILE_CAP = 8_192;

/** One entry per different value, found by the value itself when it is a plain one. */
class Groups<E extends { label: string; rawVal: JVal | undefined }> {
  readonly map = new Map<string, E>();
  private readonly byValue = new Map<JVal | undefined, E>();

  constructor(private readonly make: (label: string, rawVal: JVal | undefined) => E) {}

  of(v: JVal | undefined): E {
    const known = this.byValue.get(v);
    if (known) return known;
    const { keyId, label } = keyAndLabel(v);
    let e = this.map.get(keyId);
    if (!e) this.map.set(keyId, (e = this.make(label, v)));
    if (v === undefined || !isContainer(v)) this.byValue.set(v, e);
    return e;
  }
}

interface PivotBucket {
  label: string;
  rawVal: JVal | undefined;
  count: number;
  nums: number[] | null;
  sketch: QuantileSketch | null;
}

export class PivotJob extends RowJob {
  private total = 0;
  private readonly groups = new Groups<PivotBucket>((label, rawVal) => ({ label, rawVal, count: 0, nums: null, sketch: null }));
  private readonly group: FieldReader;
  private readonly metric: FieldReader | null;

  constructor(
    rows: Rows,
    private readonly groupBy: JsonPath,
    metricPath: JsonPath | null,
  ) {
    super(rows);
    this.group = rows.field(groupBy);
    this.metric = metricPath && rows.field(metricPath);
  }

  protected add(): void {
    this.total++;
    const b = this.groups.of(this.group());
    b.count++;
    const mv = this.metric ? numOf(this.metric()) : undefined;
    if (mv === undefined) return;
    if (b.sketch) {
      b.sketch.add(mv);
      return;
    }
    (b.nums ??= []).push(mv);
    if (b.nums.length > EXACT_QUANTILE_CAP) {
      b.sketch = new QuantileSketch(0.01);
      for (const x of b.nums) b.sketch.add(x);
      b.nums = null;
    }
  }

  result(sortBy: 'count' | 'sum' | 'avg' | 'group' = 'count'): PivotResult {
    const { total } = this;
    const groups: PivotGroup[] = [...this.groups.map.entries()].map(([keyId, b]) => {
      const filterQuery = jqFilterFor(this.groupBy, b.rawVal);
      let numCount = 0;
      let sum = 0;
      let min = 0;
      let max = 0;
      let avg = 0;
      let p50 = 0;
      let p95 = 0;
      if (b.sketch) {
        numCount = b.sketch.count;
        sum = b.sketch.sum;
        min = b.sketch.min;
        max = b.sketch.max;
        avg = b.sketch.avg;
        p50 = b.sketch.quantile(0.5);
        p95 = b.sketch.quantile(0.95);
      } else if (b.nums?.length) {
        numCount = b.nums.length;
        const nums = b.nums.sort((x, y) => x - y);
        for (const x of b.nums) sum += x;
        min = b.nums[0];
        max = b.nums[b.nums.length - 1];
        avg = sum / numCount;
        const q = (p: number) => nums[Math.min(numCount - 1, Math.floor((numCount - 1) * p))];
        p50 = q(0.5);
        p95 = q(0.95);
      }
      return {
        keyId,
        label: b.label,
        rawVal: b.rawVal,
        count: b.count,
        share: total > 0 ? b.count / total : 0,
        filterQuery,
        numCount,
        sum,
        avg,
        min,
        max,
        p50,
        p95,
      };
    });

    groups.sort((a, b) => {
      if (sortBy === 'sum') return b.sum - a.sum || b.count - a.count;
      if (sortBy === 'avg') return b.avg - a.avg || b.count - a.count;
      if (sortBy === 'group') return a.label.localeCompare(b.label);
      return b.count - a.count || a.label.localeCompare(b.label);
    });

    return { totalRecords: total, groups, hasMetric: this.metric !== null, distinctGroups: groups.length };
  }
}

export function computePivot(records: Iterable<JVal>, groupBy: JsonPath, metricPath: JsonPath | null, sortBy: 'count' | 'sum' | 'avg' | 'group' = 'count'): PivotResult {
  return finish(new PivotJob(new ListRows(records), groupBy, metricPath)).result(sortBy);
}

interface CrossCell {
  count: number;
  sum: number;
  numCount: number;
}

interface CrossRow {
  label: string;
  rawVal: JVal | undefined;
  count: number;
  cells: Map<CrossCol, CrossCell>;
}

interface CrossCol {
  label: string;
  rawVal: JVal | undefined;
  count: number;
}

/** A 2D pivot: one field gives the rows, another the columns. */
export class CrossTabJob extends RowJob {
  private total = 0;
  private readonly rowGroups = new Groups<CrossRow>((label, rawVal) => ({ label, rawVal, count: 0, cells: new Map() }));
  private readonly colGroups = new Groups<CrossCol>((label, rawVal) => ({ label, rawVal, count: 0 }));
  private readonly read: [FieldReader, FieldReader, FieldReader | null];

  constructor(
    rows: Rows,
    private readonly rowBy: JsonPath,
    private readonly colBy: JsonPath,
    metricPath: JsonPath | null,
  ) {
    super(rows);
    this.read = [rows.field(rowBy), rows.field(colBy), metricPath && rows.field(metricPath)];
  }

  protected add(): void {
    this.total++;
    const [rowOf, colOf, metric] = this.read;
    const r = this.rowGroups.of(rowOf());
    const c = this.colGroups.of(colOf());
    r.count++;
    c.count++;
    let cell = r.cells.get(c);
    if (!cell) r.cells.set(c, (cell = { count: 0, sum: 0, numCount: 0 }));
    cell.count++;
    const mv = metric ? numOf(metric()) : undefined;
    if (mv !== undefined) {
      cell.sum += mv;
      cell.numCount++;
    }
  }

  result(maxRows = 30, maxCols = 12): CrossTabResult {
    const hasMetric = this.read[2] !== null;
    const rows = [...this.rowGroups.map.values()].sort((a, b) => b.count - a.count);
    const cols = [...this.colGroups.map.values()].sort((a, b) => b.count - a.count);
    const topRows = rows.slice(0, maxRows);
    const topCols = cols.slice(0, maxCols);
    let maxCell = 1;
    const cells = topRows.map((r) =>
      topCols.map((c) => {
        const x = r.cells.get(c) ?? { count: 0, sum: 0, numCount: 0 };
        const avg = x.numCount ? x.sum / x.numCount : 0;
        const val = hasMetric ? avg : x.count;
        if (val > maxCell) maxCell = val;
        return { count: x.count, sum: x.sum, avg, numCount: x.numCount };
      }),
    );
    return {
      totalRecords: this.total,
      rowLabels: topRows.map((r) => r.label),
      colLabels: topCols.map((c) => c.label),
      rowCount: rows.length,
      colCount: cols.length,
      rowFilters: topRows.map((r) => jqFilterFor(this.rowBy, r.rawVal)),
      colFilters: topCols.map((c) => jqFilterFor(this.colBy, c.rawVal)),
      cells,
      rowTotals: topRows.map((r) => r.count),
      colTotals: topCols.map((c) => c.count),
      maxCell,
      hasMetric,
    };
  }
}

export function computeCrossTab(records: Iterable<JVal>, rowBy: JsonPath, colBy: JsonPath, metricPath: JsonPath | null): CrossTabResult {
  return finish(new CrossTabJob(new ListRows(records), rowBy, colBy, metricPath)).result();
}

export function renderCrossTabHtml(res: CrossTabResult): string {
  if (!res.rowLabels.length || !res.colLabels.length) return `<div class="empty-note">${esc(t('No rows.'))}</div>`;
  const head = `<tr><th>${esc(t('Row \\ Col'))}</th>${res.colLabels.map((c) => `<th class="num mono">${esc(c.length > 18 ? c.slice(0, 17) + '…' : c)}</th>`).join('')}<th class="num">${esc(t('Total'))}</th></tr>`;
  const body = res.rowLabels.map((rl, ri) => {
    const tds = res.colLabels.map((_, ci) => {
      const c = res.cells[ri][ci];
      if (!c.count) return '<td class="num dim">·</td>';
      const display = res.hasMetric ? (c.numCount ? fmtNum(c.avg) : '–') : c.count.toLocaleString();
      const intensity = Math.min(0.65, Math.max(0.08, ((res.hasMetric ? c.avg : c.count) / res.maxCell) * 0.65));
      return `<td class="num mono piv-cell" data-xrow="${ri}" data-xcol="${ci}" style="background:color-mix(in srgb, var(--accent) ${Math.round(intensity * 100)}%, transparent)" title="${esc(t('Click to filter by row & column'))}">${esc(display)}</td>`;
    });
    return `<tr><td class="mono piv-key">${esc(rl)}</td>${tds.join('')}<td class="num mono dim">${res.rowTotals[ri].toLocaleString()}</td></tr>`;
  });
  return `<table class="cmp piv-tbl piv-xtab"><thead>${head}</thead><tbody>${body.join('')}</tbody></table>`;
}

function fmtNum(n: number): string {
  return Number.isInteger(n) ? n.toLocaleString() : Number(n.toPrecision(6)).toLocaleString();
}

/** Groups the table shows. */
const MAX_PIVOT_ROWS = 500;

export function renderPivotTableHtml(res: PivotResult): string {
  if (!res.groups.length) return `<div class="empty-note">${esc(t('No rows.'))}</div>`;
  let maxCount = 1;
  for (const g of res.groups) if (g.count > maxCount) maxCount = g.count;
  const shown = res.groups.slice(0, MAX_PIVOT_ROWS);
  // Percentiles of very large groups are estimated.
  const about = shown.some((g) => g.numCount > EXACT_QUANTILE_CAP) ? ` title="${esc(t('Within 1% for groups with more than {0} numbers', EXACT_QUANTILE_CAP.toLocaleString()))}"` : '';
  const near = about ? '≈ ' : '';
  const metricHead = res.hasMetric
    ? `<th class="num">${esc(t('Sum'))}</th><th class="num">${esc(t('Avg'))}</th><th class="num">Min</th><th class="num"${about}>${near}p50</th><th class="num"${about}>${near}p95</th><th class="num">Max</th>`
    : '';
  const rows = shown.map((g, idx) => {
    const pct = (g.share * 100).toFixed(1) + '%';
    const barW = Math.max(2, Math.round((g.count / maxCount) * 100));
    const metricCells = res.hasMetric
      ? g.numCount > 0
        ? `<td class="num mono">${fmtNum(g.sum)}</td><td class="num mono">${fmtNum(g.avg)}</td><td class="num mono">${fmtNum(g.min)}</td><td class="num mono">${fmtNum(g.p50)}</td><td class="num mono">${fmtNum(g.p95)}</td><td class="num mono">${fmtNum(g.max)}</td>`
        : '<td class="num dim">–</td><td class="num dim">–</td><td class="num dim">–</td><td class="num dim">–</td><td class="num dim">–</td><td class="num dim">–</td>'
      : '';
    return `<tr class="piv-row" data-pidx="${idx}" title="${esc(t('Click a row to filter by that group'))}">
      <td class="mono piv-key">${esc(g.label)}</td>
      <td class="num mono">${g.count.toLocaleString()}</td>
      <td class="piv-share"><span class="piv-bar-wrap"><span class="piv-bar" style="width:${barW}%"></span></span><span class="mono dim">${pct}</span></td>
      ${metricCells}
    </tr>`;
  });
  return `<table class="cmp piv-tbl"><thead><tr><th>${esc(t('Group'))}</th><th class="num">${esc(t('Count'))}</th><th>${esc(t('Share'))}</th>${metricHead}</tr></thead><tbody>${rows.join('')}</tbody></table>${
    res.groups.length > shown.length ? `<div class="empty-note">${esc(t('The first {0} of {1} groups are shown.', shown.length.toLocaleString(), res.groups.length.toLocaleString()))}</div>` : ''
  }`;
}

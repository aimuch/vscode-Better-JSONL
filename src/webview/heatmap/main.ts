// The commit heatmap: a calendar of days, and where the changes went (modules by release, month or week).
import type { HeatCommit, HeatmapHostMessage, HeatmapInit, HeatmapWebviewMessage } from '../../shared/gitLog';
import { setLang, t } from '../../shared/i18n';
import { icon } from '../icons';
import { esc } from '../json';
import { installTooltips } from '../tooltip';
import { emptyState, toast } from '../ui';
import { bestPeriod, dayName, dayNumber, levelLimits, levelOf, linesOf, moduleTable, weekday, type Column, type Lines, type Module, type ModuleTable, type Period } from './stats';

interface VsCodeApi {
  postMessage(msg: HeatmapWebviewMessage): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

const LEVELS = 5;
/** Share of a column's changes at which each level starts, in percent. */
const SHARE_LIMITS = [0, 5, 15, 30, 50];
const MAX_LISTED = 200;
const LAST_YEAR = 'last';

type Metric = 'commits' | 'lines';
type Sort = 'total' | 'added' | 'deleted';
interface Selection {
  /** Which cell: "d:2026-10-27" or "m:<module>:<column>". */
  key: string;
  title: string;
  commits: HeatCommit[];
}

const api = acquireVsCodeApi();
const app = document.getElementById('app') as HTMLElement;
const num = (n: number) => n.toLocaleString();
const short = (n: number) => (n < 1000 ? String(n) : n < 999_500 ? `${(n / 1000).toFixed(n < 9950 ? 1 : 0)}k` : `${(n / 1e6).toFixed(1)}M`);
const plusMinus = (x: Lines) => `<span class="hm-add">+${num(x.added)}</span> <span class="hm-del">−${num(x.deleted)}</span>`;
const commitCount = (n: number) => (n === 1 ? t('1 commit') : t('{0} commits', num(n)));

class Heatmap {
  private info: HeatmapInit | undefined;
  private commits: HeatCommit[] = [];
  private loading = true;
  private capped = false;
  private author = '';
  private year = LAST_YEAR;
  private metric: Metric = 'commits';
  private period: Period | undefined;
  private share = true;
  private sort: Sort = 'total';
  private selection: Selection | undefined;
  /** The commits of the chosen author, without merges in `own`. */
  private shown: HeatCommit[] = [];
  private own: HeatCommit[] = [];
  private days = new Map<string, HeatCommit[]>();
  private table: ModuleTable = { columns: [], modules: [] };

  constructor() {
    window.addEventListener('message', (e: MessageEvent<HeatmapHostMessage>) => this.onMessage(e.data));
    app.addEventListener('click', (e) => this.onClick(e.target as HTMLElement));
    app.addEventListener('change', (e) => this.onChange(e.target as HTMLSelectElement));
    app.addEventListener('keydown', (e) => this.onKey(e));
    app.addEventListener('mouseover', (e) => this.onHover(e.target as HTMLElement));
    app.addEventListener('mouseout', (e) => this.onHover((e as MouseEvent).relatedTarget as HTMLElement | null));
    installTooltips(app);
    api.postMessage({ type: 'ready' });
  }

  private onMessage(m: HeatmapHostMessage): void {
    if (m.type === 'init') {
      if (this.info?.repo !== m.repo) {
        this.author = '';
        this.year = LAST_YEAR;
        this.period = undefined;
      }
      this.info = m;
      setLang(m.lang);
      const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      const theme = m.theme === 'system' ? (dark ? 'dark' : 'light') : m.theme;
      if (theme === 'light' || theme === 'dark') document.body.dataset.theme = theme;
      else delete document.body.dataset.theme;
      this.commits = [];
      this.selection = undefined;
      this.loading = true;
      this.capped = false;
      this.paintShell();
    } else if (m.type === 'commits') {
      const first = !this.commits.length;
      for (const c of m.commits) this.commits.push(c);
      // The newest commits come first: they show at once, and everything when the reading is over.
      if (first) this.update();
      this.paintProgress(m.progress);
    } else if (m.type === 'done') {
      this.loading = false;
      this.capped = m.capped;
      this.paintProgress(1);
      this.update();
    } else {
      this.loading = false;
      this.paintProgress(1);
      this.main().innerHTML = emptyState({ icon: 'warning', title: t('The history could not be read'), text: m.message });
    }
  }

  private main(): HTMLElement {
    return app.querySelector('.hm-main') as HTMLElement;
  }

  /** Counts again for the chosen author, then paints everything. */
  private update(): void {
    this.shown = this.author ? this.commits.filter((c) => c.author === this.author || c.tags) : this.commits;
    this.own = this.commits.filter((c) => !c.merge && (!this.author || c.author === this.author));
    this.days.clear();
    for (const c of this.own) {
      const day = this.days.get(c.day);
      if (day) day.push(c);
      else this.days.set(c.day, [c]);
    }
    this.countModules();
    this.paintAuthors();
    this.paint();
  }

  private countModules(): void {
    const period = this.period ?? bestPeriod(this.commits);
    // Commits of others with a tag still end a release: only their changes do not count.
    const list = this.author ? this.shown.map((c) => (c.author === this.author ? c : { ...c, merge: true as const })) : this.shown;
    this.table = moduleTable(list, period);
  }

  // ---------- painting ----------

  private paintShell(): void {
    const { repo, branch, several } = this.info as HeatmapInit;
    app.innerHTML = `
      <header class="hm-head">
        <span class="hm-title">${icon('grid', 16)}<strong>${esc(repo)}</strong>${branch ? `<span class="badge">${esc(branch)}</span>` : ''}</span>
        ${several ? `<button class="btn" data-do="pick">${esc(t('Change repository…'))}</button>` : ''}
        <span class="spring"></span>
        <label class="piv-ctl"><span>${esc(t('Author'))}</span><select data-set="author"></select></label>
        <button class="btn" data-do="refresh">${esc(t('Refresh'))}</button>
        <button class="btn" data-do="jsonl" title="${esc(t('Opens the history as JSON Lines, for the grid, SQL and pivot'))}">${esc(t('Open as JSONL'))}</button>
        <div class="hm-progress" role="progressbar" aria-label="${esc(t('Reading the history'))}" aria-valuemin="0" aria-valuemax="100"><i></i></div>
      </header>
      <main class="hm-main"></main>`;
    this.paintAuthors();
    this.paintProgress(0);
    this.main().innerHTML = `<div class="busy dim">${esc(t('Reading the history…'))}</div>`;
  }

  private paintProgress(share: number): void {
    const bar = app.querySelector<HTMLElement>('.hm-progress');
    if (!bar) return;
    bar.hidden = !this.loading;
    bar.setAttribute('aria-valuenow', String(Math.round(share * 100)));
    (bar.firstElementChild as HTMLElement).style.width = `${share * 100}%`;
  }

  private paintAuthors(): void {
    const el = app.querySelector<HTMLSelectElement>('[data-set="author"]');
    if (!el) return;
    const counts = new Map<string, number>();
    for (const c of this.commits) if (!c.merge) counts.set(c.author, (counts.get(c.author) ?? 0) + 1);
    const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 200);
    if (this.author && !top.some(([a]) => a === this.author)) top.push([this.author, counts.get(this.author) ?? 0]);
    el.innerHTML =
      `<option value="">${esc(t('Everyone ({0})', num(counts.size)))}</option>` + top.map(([a, n]) => `<option value="${esc(a)}">${esc(a)} · ${num(n)}</option>`).join('');
    el.value = this.author;
  }

  private paint(): void {
    if (!this.commits.length) {
      this.main().innerHTML = emptyState({ icon: 'grid', title: t('No commits yet'), text: t('The heatmap appears after the first commit.') });
      return;
    }
    const all = sumLines(this.own);
    const authors = new Set(this.own.map((c) => c.author)).size;
    this.main().innerHTML = `
      <div class="hm-facts">
        <span><b>${num(this.own.length)}</b> ${esc(this.own.length === 1 ? t('commit') : t('commits'))}</span>
        <span><b>${num(this.days.size)}</b> ${esc(this.days.size === 1 ? t('active day') : t('active days'))}</span>
        <span><b>${num(authors)}</b> ${esc(authors === 1 ? t('author') : t('authors'))}</span>
        <span>${plusMinus(all)} ${esc(t('lines'))}</span>
      </div>
      <section class="hm-cal" aria-label="${esc(t('Commits per day'))}"></section>
      <section class="hm-mod" aria-label="${esc(t('Where the changes went'))}"></section>
      <section class="hm-list" aria-live="polite"></section>
      <p class="dim hm-note">${esc([t('Merge commits, binary files and lock files are not counted.'), ...(this.capped ? [t('Only the latest {0} commits were read.', num(this.commits.length))] : [])].join(' '))}</p>`;
    this.paintCalendar();
    this.paintModules();
    this.paintList();
  }

  private seg(name: string, options: [value: string, label: string][], value: string): string {
    return `<div class="seg" role="group" aria-label="${esc(name)}">${options
      .map(([v, label]) => `<button class="seg-btn sub${v === value ? ' on' : ''}" data-set="${v}" aria-pressed="${v === value}">${esc(label)}</button>`)
      .join('')}</div>`;
  }

  private legend(titles: string[]): string {
    return `<span class="hm-legend dim">${esc(t('Less'))} ${titles.map((x, i) => `<i data-l="${i}" role="img" aria-label="${esc(x)}" title="${esc(x)}"></i>`).join('')} ${esc(t('More'))}</span>`;
  }

  /** First and last day of the calendar. */
  private range(): [number, number] {
    if (this.year !== LAST_YEAR) return [dayNumber(`${this.year}-01-01`), dayNumber(`${this.year}-12-31`)];
    const now = new Date();
    // The local day, like the days of the commits.
    const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86_400_000;
    // For an author further east it can be tomorrow already.
    const last = this.days.has(dayName(today + 1)) ? today + 1 : today;
    return [last - 364, last];
  }

  private years(): string[] {
    return [...new Set([...this.days.keys()].map((d) => d.slice(0, 4)))].sort().reverse();
  }

  private paintCalendar(): void {
    const el = app.querySelector<HTMLElement>('.hm-cal');
    if (!el) return;
    const years = this.years();
    let [from, to] = this.range();
    const has = (a: number, b: number) => [...this.days.keys()].some((d) => dayNumber(d) >= a && dayNumber(d) <= b);
    // An old project: its last year says more than twelve empty months.
    if (years.length && !this.loading && !has(from, to)) {
      this.year = years[0];
      [from, to] = this.range();
    }
    const value = (list: HeatCommit[] | undefined) => (!list ? 0 : this.metric === 'commits' ? list.length : sumLines(list).added + sumLines(list).deleted);
    const values = new Map<number, number>();
    let commits = 0;
    let active = 0;
    for (let d = from; d <= to; d++) {
      const list = this.days.get(dayName(d));
      if (!list) continue;
      values.set(d, value(list));
      commits += list.length;
      active++;
    }
    const limits = levelLimits([...values.values()], LEVELS - 1);
    const start = from - weekday(from);
    const weeks = Math.floor((to - start) / 7) + 1;
    const locale = this.info?.lang === 'zh-cn' ? 'zh-CN' : 'en';
    const monthName = new Intl.DateTimeFormat(locale, { month: 'short', timeZone: 'UTC' });
    const dayLabel = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' });
    const months: string[] = [];
    for (let w = 0, last = -3; w < weeks; w++) {
      const monday = new Date((start + w * 7) * 86_400_000);
      const isNew = w === 0 || monday.getUTCMonth() !== new Date((start + w * 7 - 7) * 86_400_000).getUTCMonth();
      // A label needs the room of about three weeks.
      if (!isNew || w - last < 3 || w > weeks - 2) continue;
      last = w;
      months.push(`<span style="grid-column:${w + 2}/span 3">${esc(monthName.format(monday))}</span>`);
    }
    const rows: string[] = [];
    for (let wd = 0; wd < 7; wd++) {
      const cells: string[] = [];
      for (let w = 0; w < weeks; w++) {
        const d = start + w * 7 + wd;
        if (d < from || d > to) {
          cells.push('<span></span>');
          continue;
        }
        const day = dayName(d);
        const v = values.get(d) ?? 0;
        const list = this.days.get(day);
        const sum = sumLines(list ?? []);
        const text = list ? `${day} · ${commitCount(list.length)} · +${num(sum.added)} −${num(sum.deleted)}` : `${day} · ${t('No commits')}`;
        const key = `d:${day}`;
        // A day that only has commits without lines (a binary file) still counts as a day with work.
        const level = list ? Math.max(1, levelOf(v, limits, LEVELS - 1)) : 0;
        cells.push(`<span class="hm-day" role="gridcell" id="${key}" data-l="${level}" data-w="${w}" data-key="${key}" data-info="${esc(text)}" aria-label="${esc(text)}"${this.selection?.key === key ? ' aria-selected="true"' : ''}></span>`);
      }
      const label = wd % 2 ? '' : esc(dayLabel.format(new Date((start + wd) * 86_400_000)));
      rows.push(`<div class="hm-row" role="row"><span class="hm-wd dim" aria-hidden="true">${label}</span>${cells.join('')}</div>`);
    }
    const unit = (n: number) => (this.metric === 'commits' ? commitCount(n) : t('{0} lines', num(n)));
    const legend = [t('No commits'), ...Array.from({ length: LEVELS - 1 }, (_, k) => {
      const at = limits[k - (LEVELS - 1 - limits.length)];
      return at === undefined ? '–' : t('from {0}', unit(at));
    })];
    this.put(el, `
      <div class="hm-bar">
        <h2>${esc(t('Commits per day'))}</h2>
        <span class="dim">${esc(active === 1 ? t('{0} on 1 day', commitCount(commits)) : t('{0} on {1} days', commitCount(commits), num(active)))}</span>
        <span class="spring"></span>
        <select class="hm-select" data-set="year" aria-label="${esc(t('Time span'))}"><option value="${LAST_YEAR}">${esc(t('Last 12 months'))}</option>${years.map((y) => `<option value="${y}">${y}</option>`).join('')}</select>
        ${this.seg(t('Color by'), [['commits', t('Commits')], ['lines', t('Changed lines')]], this.metric)}
      </div>
      <div class="hm-scroll">
        <div class="hm-grid hm-days" role="grid" tabindex="0" aria-label="${esc(t('Commits per day'))}" style="--weeks:${weeks}">
          <div class="hm-row hm-months dim" aria-hidden="true">${months.join('')}</div>
          ${rows.join('')}
        </div>
      </div>
      <div class="hm-foot"><span class="hm-info">${esc(this.hint())}</span>${this.legend(legend)}</div>`);
    (el.querySelector('[data-set="year"]') as HTMLSelectElement).value = this.year;
  }

  private hint(): string {
    return t('Point at a square for its numbers, click it for its commits');
  }

  private columnName(c: Column): string {
    if (c.special === 'unreleased') return t('Unreleased');
    if (c.special === 'earlier') return t('Earlier');
    return this.periodNow() === 'week' ? c.label.slice(5) : c.label;
  }

  private moduleName(m: Module): string {
    if (m.other) return t('Other');
    if (!m.path) return t('(root files)');
    return m.direct ? `${m.path}/*` : m.path;
  }

  private periodNow(): Period {
    return this.period ?? bestPeriod(this.commits);
  }

  private paintModules(): void {
    const el = app.querySelector<HTMLElement>('.hm-mod');
    if (!el) return;
    const { columns, modules } = this.table;
    const size = (x: Lines) => (this.sort === 'added' ? x.added : this.sort === 'deleted' ? x.deleted : x.added + x.deleted);
    const rows = modules.map((m, i) => ({ m, i })).sort((a, b) => Number(!!a.m.other) - Number(!!b.m.other) || size(b.m) - size(a.m));
    const limits = levelLimits(modules.flatMap((m) => m.cells.map((c) => c.added + c.deleted)), LEVELS);
    const body = rows
      .map(({ m, i }) => {
        const name = this.moduleName(m);
        const cells = m.cells.map((c, k) => {
          const n = c.added + c.deleted;
          const pct = columns[k].total ? (n / columns[k].total) * 100 : 0;
          const level = !n ? 0 : this.share ? SHARE_LIMITS.filter((x) => pct >= x).length : levelOf(n, limits, LEVELS);
          const text = !n ? '' : !this.share ? short(n) : pct < 1 ? '<1%' : `${Math.round(pct)}%`;
          const info = `${name} · ${this.columnName(columns[k])} (${columns[k].from} – ${columns[k].to}) · +${num(c.added)} −${num(c.deleted)} · ${t('{0}% of the changes', pct.toFixed(1))}`;
          const key = `m:${i}:${k}`;
          return `<span class="hm-cell" role="gridcell" id="${key}" data-l="${level}" data-key="${key}" data-info="${esc(info)}" aria-label="${esc(info)}"${this.selection?.key === key ? ' aria-selected="true"' : ''}>${esc(text)}</span>`;
        });
        return `<div class="hm-row" role="row"><span class="hm-name" role="rowheader" title="${esc(name)}"><bdi>${esc(name)}</bdi></span><span class="hm-sum">${plusMinus(m)}</span>${cells.join('')}</div>`;
      })
      .join('');
    const names: Record<Period, string> = { release: t('Release'), month: t('Month'), week: t('Week') };
    const periods = (['release', 'month', 'week'] as Period[]).filter((p) => p !== 'release' || this.commits.some((c) => c.tags));
    const legend = this.share
      ? [t('No changes'), ...SHARE_LIMITS.map((x, k) => (k ? t('from {0}', `${x}%`) : t('below {0}', `${SHARE_LIMITS[1]}%`)))]
      : [t('No changes'), ...Array.from({ length: LEVELS }, (_, k) => {
          const at = limits[k - (LEVELS - limits.length)];
          return at === undefined ? '–' : t('from {0}', t('{0} lines', num(at)));
        })];
    this.put(el, `
      <div class="hm-bar">
        <h2>${esc(t('Where the changes went'))}</h2>
        <span class="spring"></span>
        ${this.seg(t('One column per'), periods.map((p) => [p, names[p]]), this.periodNow())}
        ${this.seg(t('Color by'), [['share', t('Share')], ['size', t('Changed lines')]], this.share ? 'share' : 'size')}
        ${this.seg(t('Sort by'), [['total', t('Total')], ['added', t('Added')], ['deleted', t('Deleted')]], this.sort)}
      </div>
      <div class="hm-scroll">
        <div class="hm-grid hm-table" role="grid" tabindex="0" aria-label="${esc(t('Where the changes went'))}" style="--cols:${columns.length}">
          <div class="hm-row" role="row"><span class="hm-name" role="columnheader">${esc(t('Folder'))}</span><span class="hm-sum" role="columnheader">${esc(t('Lines'))}</span>${columns
            .map((c) => `<span class="hm-col dim" role="columnheader" title="${esc(`${this.columnName(c)} · ${c.from} – ${c.to} · ${commitCount(c.commits.length)}`)}">${esc(this.columnName(c))}</span>`)
            .join('')}</div>
          ${body}
          <div class="hm-row dim" role="row"><span class="hm-name" role="rowheader">${esc(t('Total'))}</span><span class="hm-sum"></span>${columns.map((c) => `<span class="hm-col" role="gridcell">${short(c.total)}</span>`).join('')}</div>
        </div>
      </div>
      <div class="hm-foot"><span class="hm-info">${esc(this.hint())}</span>${this.legend(legend)}</div>`);
  }

  /** Replaces a chart. The newest columns matter most when not all of them fit, until the user scrolls. */
  private put(el: HTMLElement, html: string): void {
    const old = el.querySelector('.hm-scroll');
    const fromEnd = old ? old.scrollWidth - old.scrollLeft : 0;
    el.innerHTML = html;
    const scroll = el.querySelector('.hm-scroll') as HTMLElement;
    scroll.scrollLeft = scroll.scrollWidth - fromEnd;
  }

  private paintList(): void {
    const el = app.querySelector<HTMLElement>('.hm-list');
    if (!el) return;
    const s = this.selection;
    if (!s) {
      el.innerHTML = '';
      return;
    }
    const rows = s.commits.slice(0, MAX_LISTED).map((c) => {
      const tags = (c.tags ?? []).map((x) => `<span class="badge">${esc(x)}</span>`).join('');
      return `<li><button class="hm-hash" data-copy="${esc(c.hash)}" title="${esc(t('Copy the commit hash'))}">${esc(c.hash.slice(0, 7))}</button><span class="hm-subject">${esc(c.subject)} ${tags}</span><span class="dim">${esc(c.author)}</span><span class="dim hm-date">${esc(c.day)}</span><span class="hm-lines">${plusMinus(linesOf(c))}</span></li>`;
    });
    el.innerHTML = `
      <div class="hm-bar"><h2>${esc(s.title)}</h2><span class="dim">${esc(commitCount(s.commits.length))}</span><span class="spring"></span><button class="btn" data-do="clear">${esc(t('Close'))}</button></div>
      ${rows.length ? `<ul>${rows.join('')}</ul>` : `<p class="dim">${esc(t('No commits'))}</p>`}
      ${s.commits.length > MAX_LISTED ? `<p class="dim">${esc(t('The first {0} are shown.', num(MAX_LISTED)))}</p>` : ''}`;
  }

  // ---------- input ----------

  private select(key: string): void {
    const same = this.selection?.key === key;
    app.querySelectorAll('[aria-selected]').forEach((e) => e.removeAttribute('aria-selected'));
    this.selection = undefined;
    if (!same) {
      const [kind, a, b] = [key[0], ...key.slice(2).split(':')];
      if (kind === 'd') this.selection = { key, title: a, commits: this.days.get(a) ?? [] };
      else {
        const m = this.table.modules[Number(a)];
        const col = this.table.columns[Number(b)];
        this.selection = { key, title: `${this.moduleName(m)} · ${this.columnName(col)}`, commits: col.commits.filter((c) => this.touches(c, m)) };
      }
      document.getElementById(key)?.setAttribute('aria-selected', 'true');
    }
    this.paintList();
    if (this.selection) app.querySelector('.hm-list')?.scrollIntoView({ block: 'nearest' });
  }

  private touches(c: HeatCommit, m: Module): boolean {
    const others = this.table.modules.filter((x) => !x.other && x !== m).map((x) => x.path);
    const within = (dir: string, p: string) => dir === p || (!!p && dir.startsWith(`${p}/`));
    return c.dirs.some(([dir]) => {
      // The nearest module above the folder has it.
      const owner = others.filter((p) => within(dir, p)).sort((a, b) => b.length - a.length)[0];
      if (m.other) return owner === undefined;
      return within(dir, m.path) && (owner === undefined || owner.length < m.path.length);
    });
  }

  private onClick(target: HTMLElement): void {
    const cell = target.closest<HTMLElement>('[data-key]');
    if (cell) {
      const grid = cell.closest<HTMLElement>('.hm-grid') as HTMLElement;
      this.activate(grid, cell);
      this.select(cell.dataset.key as string);
      return;
    }
    const btn = target.closest<HTMLElement>('button');
    if (!btn) return;
    if (btn.dataset.copy) {
      api.postMessage({ type: 'copy', text: btn.dataset.copy });
      toast(t('Copied'));
    } else if (btn.dataset.set) this.set(btn.dataset.set);
    else if (btn.dataset.do === 'refresh') api.postMessage({ type: 'refresh' });
    else if (btn.dataset.do === 'pick') api.postMessage({ type: 'pickRepository' });
    else if (btn.dataset.do === 'jsonl') api.postMessage({ type: 'openAsJsonl' });
    else if (btn.dataset.do === 'clear' && this.selection) this.select(this.selection.key);
  }

  private set(v: string): void {
    const inCalendar = v === 'commits' || v === 'lines';
    if (inCalendar) this.metric = v;
    else if (v === 'share' || v === 'size') this.share = v === 'share';
    else if (v === 'total' || v === 'added' || v === 'deleted') this.sort = v;
    else {
      this.period = v as Period;
      this.countModules();
      if (this.selection?.key.startsWith('m')) this.select(this.selection.key);
    }
    if (inCalendar) this.paintCalendar();
    else this.paintModules();
    app.querySelector<HTMLElement>(`button[data-set="${v}"]`)?.focus();
  }

  private onChange(el: HTMLSelectElement): void {
    this.selection = undefined;
    if (el.dataset.set === 'author') {
      this.author = el.value;
      this.update();
    } else if (el.dataset.set === 'year') {
      this.year = el.value;
      this.paintCalendar();
      this.paintList();
      app.querySelector<HTMLElement>('[data-set="year"]')?.focus();
    }
  }

  private onHover(target: HTMLElement | null): void {
    const cell = target?.closest?.<HTMLElement>('[data-info]');
    const section = cell?.closest('section');
    app.querySelectorAll<HTMLElement>('.hm-info').forEach((e) => {
      const grid = e.closest('section')?.querySelector<HTMLElement>('.hm-grid');
      const active = document.activeElement === grid ? grid?.querySelector<HTMLElement>('.hm-act') : undefined;
      const text = (e.closest('section') === section ? cell?.dataset.info : undefined) ?? active?.dataset.info ?? this.hint();
      if (e.textContent !== text) e.textContent = text;
    });
  }

  private activate(grid: HTMLElement, cell: HTMLElement): void {
    grid.querySelector('.hm-act')?.classList.remove('hm-act');
    cell.classList.add('hm-act');
    grid.setAttribute('aria-activedescendant', cell.id);
    cell.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.onHover(null);
  }

  /** The arrow keys go from cell to cell; Enter or Space shows the commits, Escape closes them. */
  private onKey(e: KeyboardEvent): void {
    if (e.key === 'Escape' && this.selection) {
      this.select(this.selection.key);
      return;
    }
    const grid = e.target as HTMLElement;
    if (!grid.classList.contains('hm-grid') || e.metaKey || e.ctrlKey || e.altKey) return;
    const act = grid.querySelector<HTMLElement>('.hm-act');
    if ((e.key === 'Enter' || e.key === ' ') && act) {
      e.preventDefault();
      this.select(act.dataset.key as string);
      return;
    }
    const step = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0], Home: [0, -Infinity], End: [0, Infinity] }[e.key];
    if (!step) return;
    e.preventDefault();
    const rows = [...grid.querySelectorAll('.hm-row')].map((r) => [...r.children].filter((c) => !(c as HTMLElement).matches('.hm-wd, .hm-name, .hm-sum')) as HTMLElement[]);
    const usable = (c: HTMLElement | undefined) => !!c?.dataset.key;
    if (!act) {
      const cells = [...grid.querySelectorAll<HTMLElement>('[data-key]')];
      const last = Math.max(...cells.map((c) => Number(c.dataset.w ?? 0)));
      this.activate(grid, cells.find((c) => Number(c.dataset.w ?? 0) === last) ?? cells[0]);
      return;
    }
    const r = rows.findIndex((x) => x.includes(act));
    const k = rows[r].indexOf(act);
    if (!Number.isFinite(step[1])) {
      const line = rows[r].filter(usable);
      this.activate(grid, line[step[1] < 0 ? 0 : line.length - 1]);
      return;
    }
    const next = rows[r + step[0]]?.[k + step[1]];
    if (usable(next)) this.activate(grid, next as HTMLElement);
  }
}

function sumLines(commits: readonly HeatCommit[]): Lines {
  const sum = { added: 0, deleted: 0 };
  for (const c of commits) {
    const x = linesOf(c);
    sum.added += x.added;
    sum.deleted += x.deleted;
  }
  return sum;
}

new Heatmap();

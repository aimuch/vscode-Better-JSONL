// Fields sidebar (JSON Lines): every field with its type, fill rate, top values and number distribution.
// Ticking values writes one jq filter into the search box, so the filter stays visible and editable.
import { t } from '../shared/i18n';
import type { JsonPath } from '../shared/protocol';
import { defer, runJob, StepsJob } from './compute';
import {
  facetQuery,
  isUniqueLike,
  profileSteps,
  rangeClause,
  showsAsHistogram,
  valueClause,
  type FieldStat,
  type FieldType,
  type Profile,
  type ProfileSource,
} from './fields';
import { icon } from './icons';
import { esc, pathToString } from './json';
import { emptyState } from './ui';

export interface FieldsHost extends ProfileSource {
  /** Changes when the records change. */
  revision(): string;
  /** False while the view shows computed rows (jq transform, SQL): their fields cannot filter the file. */
  canFilter(): boolean;
  query(): string;
  applyQuery(q: string): void;
  groupBy(label: string): void;
  copy(text: string): void;
  addColumn(path: JsonPath): void;
  close(): void;
}

const TYPE_GLYPH: Record<FieldType, string> = { string: 'Aa', number: '12', boolean: 'T/F', null: '∅', object: '{ }', array: '[ ]' };

const TYPE_LABEL: Record<FieldType, string> = { string: 'text', number: 'number', boolean: 'true / false', null: 'null', object: 'object', array: 'array' };

function num(n: number): string {
  if (Number.isInteger(n)) return n.toLocaleString();
  return Number(n.toPrecision(4)).toLocaleString(undefined, { maximumFractionDigits: 6 });
}

function pct(part: number, whole: number): string {
  if (!whole) return '0%';
  const p = (part / whole) * 100;
  return p > 0 && p < 1 ? '<1%' : p > 99 && p < 100 ? '>99%' : `${Math.round(p)}%`;
}

/** Bar i is in a picked range: "r3" is one bar, "r3-7" are several. */
function inRange(key: string, i: number): boolean {
  const m = /^r(\d+)(?:-(\d+))?$/.exec(key);
  return !!m && i >= Number(m[1]) && i <= Number(m[2] ?? m[1]);
}

export class FieldsPanel {
  private fields: FieldStat[] = [];
  private records = 0;
  private sampled = false;
  private readonly openRows = new Set<string>();
  /** Ticked values by field label: clause key → jq clause. */
  private readonly picked = new Map<string, Map<string, string>>();
  /** The query this panel wrote. When the search box holds something else, nothing is ticked. */
  private written = '';
  private rev = '';
  private search = '';
  /** A drag over a histogram just ended: the click after it is not a click on a bar. */
  private dragged = false;
  private stopRun: (() => void) | undefined;

  constructor(
    readonly el: HTMLElement,
    private readonly host: FieldsHost,
  ) {
    el.innerHTML = `
      <div class="flds-head">
        ${icon('fields', 14)}<span class="flds-title">${esc(t('Fields'))}</span><span class="flds-n dim"></span>
        <span class="spring"></span>
        <button class="icon-btn flds-close" aria-label="${esc(t('Close'))}" title="${esc(t('Close'))}">${icon('close', 13)}</button>
      </div>
      <label class="search flds-search">${icon('search', 13)}<span class="sr">${esc(t('Find a field'))}</span><input type="search" placeholder="${esc(t('Find a field'))}" spellcheck="false"></label>
      <div class="flds-list"></div>
      <div class="flds-foot dim" hidden></div>`;
    el.addEventListener('click', (e) => this.onClick(e));
    el.addEventListener('change', (e) => this.onChange(e));
    el.addEventListener('pointerdown', (e) => this.onHistPointer(e));
    el.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') this.moveFocus(e);
      // Letters typed here are not the view's shortcuts (B, [ and ]).
      if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) e.stopPropagation();
    });
    const input = el.querySelector('input') as HTMLInputElement;
    input.addEventListener('input', () => {
      this.search = input.value.trim().toLowerCase();
      this.paint();
    });
  }

  get open(): boolean {
    return !this.el.hidden;
  }

  show(): void {
    this.el.hidden = false;
    this.rev = '';
    this.sync();
  }

  hide(): void {
    this.stop();
    this.el.hidden = true;
  }

  focusSearch(): void {
    (this.el.querySelector('input') as HTMLInputElement).focus({ preventScroll: true });
  }

  stop(): void {
    this.stopRun?.();
    this.stopRun = undefined;
  }

  /** Called on every repaint of the view: cheap unless the records or the search changed. */
  sync(): void {
    if (this.el.hidden) return;
    if (this.picked.size && this.host.query() !== this.written) {
      this.picked.clear();
      this.written = '';
      this.paint();
    }
    const rev = this.host.revision();
    if (rev === this.rev) return;
    // The numbers on screen stay until the new ones are there; a new list starts with a sample.
    const first = this.rev === '' || !this.fields.length;
    this.rev = rev;
    this.stop();
    this.stopRun = runJob(new StepsJob(profileSteps(this.host, (p) => first && this.showProfile(p))), {
      done: (job) => {
        this.stopRun = undefined;
        this.showProfile(job.value as Profile);
      },
    });
  }

  private showProfile(p: Profile): void {
    this.fields = p.fields;
    this.records = p.records;
    this.sampled = p.sampled;
    this.paint();
  }

  // ---------- painting ----------

  private paint(): void {
    const list = this.el.querySelector('.flds-list') as HTMLElement;
    const top = list.scrollTop;
    const shown = this.search ? this.fields.filter((f) => f.label.toLowerCase().includes(this.search)) : this.fields;
    (this.el.querySelector('.flds-n') as HTMLElement).textContent = this.fields.length ? this.fields.length.toLocaleString() : '';
    const foot = this.el.querySelector('.flds-foot') as HTMLElement;
    foot.hidden = !this.sampled;
    foot.textContent = this.sampled ? t('Counts from a sample of {0} lines', this.records.toLocaleString()) : '';
    list.innerHTML = shown.length
      ? shown.map((f) => this.rowHtml(f)).join('')
      : emptyState({ icon: 'fields', title: t(this.fields.length ? 'No field with this name' : 'No fields yet') });
    list.scrollTop = top;
  }

  private rowHtml(f: FieldStat): string {
    const open = this.openRows.has(f.label);
    const picked = this.picked.get(f.label)?.size ?? 0;
    const cut = f.path.length > 1 ? f.label.length - String(f.path[f.path.length - 1]).length : 0;
    // Nested fields keep their path, with the parents dimmed.
    const name = cut > 0 && f.label.endsWith(String(f.path[f.path.length - 1])) ? `<span class="dim">${esc(f.label.slice(0, cut))}</span>${esc(f.label.slice(cut))}` : esc(f.label);
    const leaf = f.type === 'object';
    return `<div class="flds-item${open ? ' open' : ''}" data-f="${esc(f.label)}">
      <button class="flds-row" aria-expanded="${open}" title="${esc([f.label, t(TYPE_LABEL[f.type]), leaf || f.type === 'array' ? '' : t('{0} distinct', this.distinctText(f))].filter(Boolean).join(' · '))}">
        ${icon('chev-right', 11)}<span class="flds-type t-${f.type}">${TYPE_GLYPH[f.type]}</span>
        <span class="flds-name mono">${name}</span>
        ${picked ? `<span class="flds-picked">${picked}</span>` : ''}
        <span class="flds-fill dim">${f.count < this.records ? pct(f.count, this.records) : leaf ? '' : this.distinctText(f)}</span>
      </button>
      ${open ? this.detailHtml(f) : ''}
    </div>`;
  }

  private distinctText(f: FieldStat): string {
    if (f.type === 'array') return '';
    return `${f.distinct.toLocaleString()}${f.distinctCapped ? '+' : ''}`;
  }

  private detailHtml(f: FieldStat): string {
    const meta: string[] = [];
    if (f.type !== 'object' && f.type !== 'array') meta.push(t('{0} distinct', this.distinctText(f)));
    if (f.count < this.records) meta.push(t('in {0} of lines', pct(f.count, this.records)));
    const mixed = Object.keys(f.types).filter((k) => k !== f.type) as FieldType[];
    if (mixed.length) meta.push(t('also {0}', mixed.map((k) => t(TYPE_LABEL[k])).join(', ')));
    const can = this.host.canFilter();
    const picks = this.picked.get(f.label);
    let body = '';
    if (showsAsHistogram(f) && f.num) {
      const n = f.num;
      const max = n.bins.reduce((m, b) => Math.max(m, b.count), 1);
      body = `<div class="flds-hist" role="group" aria-label="${esc(t('Distribution'))}">${n.bins
        .map((b, i) => {
          const tip = `${num(b.from)} – ${num(b.to)} · ${b.count.toLocaleString()}`;
          return `<button data-bin="${i}" aria-pressed="${[...(picks?.keys() ?? [])].some((k) => inRange(k, i))}"${can && b.count ? '' : ' disabled'} title="${esc(tip)}" aria-label="${esc(tip)}"><i style="height:${b.count ? Math.max(6, (b.count / max) * 100) : 0}%"></i></button>`;
        })
        .join('')}</div>
        <div class="flds-nums mono dim"><span>${esc(num(n.min))}</span><span>${esc(t('avg {0}', num(n.avg)))}</span><span>${esc(num(n.max))}</span></div>`;
    } else if (f.values.length) {
      const max = f.values[0].count;
      body = `<div class="flds-vals">${f.values
        .map((v, i) => {
          const label = v.label === '' ? '""' : v.label;
          return `<label class="flds-val" title="${esc(label)}"><input type="checkbox" data-v="${i}"${picks?.has(v.key) ? ' checked' : ''}${can ? '' : ' disabled'}>
            <span class="flds-vl mono">${esc(label)}</span><span class="flds-vn dim">${isUniqueLike(f) && v.count === 1 ? '' : pct(v.count, f.count)}</span>
            <i style="width:${(v.count / max) * 100}%"></i></label>`;
        })
        .join('')}</div>`;
      if (f.sampled) meta.push(t('values from a sample of the lines'));
      if (f.distinct > f.values.length) meta.push(t('top {0} shown', f.values.length));
    }
    const groupable = f.type !== 'object' && f.type !== 'array';
    return `<div class="flds-body">
      ${meta.length ? `<div class="flds-meta dim">${esc(meta.join(' · '))}</div>` : ''}
      ${body}
      <div class="flds-acts">
        ${groupable ? `<button class="btn" data-act="group">${icon('pivot', 12)}${esc(t('Group rows'))}</button>` : ''}
        ${f.path.length > 1 ? `<button class="btn" data-act="column">${icon('columns', 12)}${esc(t('Add column'))}</button>` : ''}
        <button class="btn" data-act="copy">${icon('copy', 12)}${esc(t('Copy path'))}</button>
      </div>
    </div>`;
  }

  // ---------- events ----------

  private fieldOf(el: HTMLElement): FieldStat | undefined {
    const label = (el.closest('.flds-item') as HTMLElement | null)?.dataset.f;
    return this.fields.find((f) => f.label === label);
  }

  private onClick(e: MouseEvent): void {
    const btn = (e.target as HTMLElement).closest('button') as HTMLButtonElement | null;
    const dragged = this.dragged;
    this.dragged = false;
    if (!btn || dragged) return;
    if (btn.classList.contains('flds-close')) {
      this.host.close();
      return;
    }
    const f = this.fieldOf(btn);
    if (!f) return;
    if (btn.classList.contains('flds-row')) {
      if (!this.openRows.delete(f.label)) this.openRows.add(f.label);
      this.repaintItem(f);
    } else if (btn.dataset.bin !== undefined && f.num) {
      const i = Number(btn.dataset.bin);
      const b = f.num.bins[i];
      const range = [...(this.picked.get(f.label)?.keys() ?? [])].find((k) => k !== `r${i}` && inRange(k, i));
      // A bar inside a dragged range: the click takes the range away.
      this.toggle(f, range ?? `r${i}`, rangeClause(f.path, b.from, b.to, i === f.num.bins.length - 1));
    } else if (btn.dataset.act === 'group') this.host.groupBy(f.label);
    else if (btn.dataset.act === 'column') this.host.addColumn(f.path);
    else if (btn.dataset.act === 'copy') this.host.copy(pathToString(f.path));
  }

  /** Drag over the bars of a histogram: the range filters the lines while the pointer moves. */
  private onHistPointer(e: PointerEvent): void {
    this.dragged = false;
    const btn = (e.target as HTMLElement).closest('[data-bin]') as HTMLButtonElement | null;
    const f = btn && this.fieldOf(btn);
    const box = btn?.parentElement?.getBoundingClientRect();
    if (e.button !== 0 || !f?.num || !box || !this.host.canFilter()) return;
    const { bins } = f.num;
    const from = Number(btn?.dataset.bin);
    let to = from;
    let cancel: (() => void) | undefined;
    const end = new AbortController();
    const move = (m: PointerEvent) => {
      const b = Math.max(0, Math.min(bins.length - 1, Math.floor(((m.clientX - box.left) / Math.max(1, box.width)) * bins.length)));
      if (b === to) return;
      to = b;
      this.dragged = true;
      const [lo, hi] = [Math.min(from, to), Math.max(from, to)];
      cancel?.();
      cancel = defer(() => {
        this.picked.set(f.label, new Map([[`r${lo}-${hi}`, rangeClause(f.path, bins[lo].from, bins[hi].to, hi === bins.length - 1)]]));
        this.applyPicked(f);
      });
    };
    const { signal } = end;
    window.addEventListener('pointermove', move, { signal });
    for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, () => end.abort(), { signal });
  }

  private onChange(e: Event): void {
    const box = e.target as HTMLInputElement;
    if (box.dataset.v === undefined) return;
    const f = this.fieldOf(box);
    const v = f?.values[Number(box.dataset.v)];
    if (f && v) this.toggle(f, v.key, valueClause(f.path, v.value));
  }

  private toggle(f: FieldStat, key: string, clause: string): void {
    const m = this.picked.get(f.label) ?? new Map<string, string>();
    if (!m.delete(key)) m.set(key, clause);
    if (m.size) this.picked.set(f.label, m);
    else this.picked.delete(f.label);
    this.applyPicked(f);
  }

  private applyPicked(f: FieldStat): void {
    this.written = facetQuery([...this.picked.values()].map((x) => [...x.values()]));
    this.repaintItem(f);
    this.host.applyQuery(this.written);
  }

  /** Paints one field again and puts the focus back on the control that had it. */
  private repaintItem(f: FieldStat): void {
    const item = [...this.el.querySelectorAll<HTMLElement>('.flds-item')].find((x) => x.dataset.f === f.label);
    if (!item) return;
    const controls = (root: Element) => [...root.querySelectorAll<HTMLElement>('button, input')];
    const at = controls(item).indexOf(document.activeElement as HTMLElement);
    const box = document.createElement('div');
    box.innerHTML = this.rowHtml(f);
    const next = box.firstElementChild as HTMLElement;
    item.replaceWith(next);
    if (at >= 0) controls(next)[at]?.focus({ preventScroll: true });
  }

  private moveFocus(e: KeyboardEvent): void {
    const stops = [...this.el.querySelectorAll<HTMLElement>('.flds-search input, .flds-row, .flds-val input')];
    const at = stops.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    e.preventDefault();
    stops[Math.min(stops.length - 1, Math.max(0, at + (e.key === 'ArrowDown' ? 1 : -1)))].focus();
  }
}

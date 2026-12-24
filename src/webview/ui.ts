// Small shared UI pieces after shadcn/ui: Empty (icon, title, text, actions) and Sonner-style toasts.
import { t } from '../shared/i18n';
import { icon } from './icons';
import { esc } from './json';

export interface EmptyAction {
  label: string;
  /** Attribute the view's click handler looks for, for example "data-clear-all-filters". */
  attr: string;
  primary?: boolean;
}

/** `width` keeps the block centered in the visible part of a scroller whose content is wider. */
export function emptyState(o: { icon: string; title: string; text?: string; actions?: EmptyAction[]; width?: number }): string {
  const actions = (o.actions ?? []).map((a) => `<button class="btn${a.primary ? ' primary' : ''}" ${a.attr}>${esc(a.label)}</button>`).join('');
  return `<div class="empty-note empty"${o.width ? ` style="width:${o.width}px"` : ''}>
    <span class="empty-media">${icon(o.icon, 18)}</span>
    <span class="empty-title">${esc(o.title)}</span>
    ${o.text ? `<span class="empty-text">${esc(o.text)}</span>` : ''}
    ${actions ? `<span class="empty-actions">${actions}</span>` : ''}
  </div>`;
}

/** Shows how far a job is, in the place of its result. */
export function busyBar(share: number): string {
  const pct = Math.max(0, Math.min(100, Math.floor(share * 100)));
  return `<div class="busy" role="progressbar" aria-label="${esc(t('Reading the records'))}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><span class="busy-track"><i style="width:${pct}%"></i></span><span class="dim">${esc(t('Reading the records… {0}%', pct))}</span></div>`;
}

/** The close button at the end of a panel's header (shadcn DialogClose). */
export function closeX(): string {
  return `<button class="icon-btn ep-x" data-modal-x aria-label="${esc(t('Close'))}">${icon('close', 13)}</button>`;
}

export interface ToastOptions {
  icon?: string;
  action?: { label: string; run: () => void };
  ms?: number;
}

let host: HTMLElement | undefined;

/** One toast at a time: a new one takes the place of the last, so repeated copies do not pile up. */
export function toast(text: string, o: ToastOptions = {}): void {
  if (!host) {
    host = document.createElement('div');
    host.className = 'bj-toasts';
    host.setAttribute('role', 'status');
    host.setAttribute('aria-live', 'polite');
    document.body.appendChild(host);
  }
  const el = document.createElement('div');
  el.className = 'bj-toast';
  el.innerHTML = `${icon(o.icon ?? 'circle-check', 14)}<span>${esc(text)}</span>`;
  let timer = 0;
  const close = (): void => {
    clearTimeout(timer);
    el.remove();
  };
  const arm = (): void => {
    clearTimeout(timer);
    timer = window.setTimeout(close, o.ms ?? (o.action ? 6000 : 1800));
  };
  if (o.action) {
    const act = o.action;
    const btn = document.createElement('button');
    btn.className = 'btn';
    btn.textContent = act.label;
    btn.addEventListener('click', () => {
      close();
      act.run();
    });
    el.appendChild(btn);
    // A toast that asks for a decision waits while the pointer or the focus is on it.
    el.addEventListener('pointerenter', () => clearTimeout(timer));
    el.addEventListener('pointerleave', arm);
    el.addEventListener('focusin', () => clearTimeout(timer));
    el.addEventListener('focusout', arm);
  }
  host.replaceChildren(el);
  arm();
}

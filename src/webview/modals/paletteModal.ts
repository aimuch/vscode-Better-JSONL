// Modular In-View Command Palette & Keyboard Shortcut Cheat-Sheet (Cmd/Ctrl+Shift+P or ?).
import { t } from '../../shared/i18n';
import { esc } from '../json';
import { icon } from '../icons';
import { trapModalTabKey } from '../stateMachines';

/** "⌘⇧P" → ["⌘", "⇧", "P"], "Ctrl+Shift+P" → ["Ctrl", "Shift", "P"]: one <kbd> per key (shadcn KbdGroup). */
function keysOf(shortcut: string): string[] {
  if (shortcut.length > 1 && shortcut.includes('+') && !shortcut.endsWith('+')) return shortcut.split('+');
  return shortcut.match(/[⌘⌥⇧⌃]|[^⌘⌥⇧⌃]+/g) ?? [shortcut];
}

/** Escapes the label and marks the first occurrence of the query in it. */
function highlight(label: string, q: string): string {
  if (!q) return esc(label);
  const i = label.toLowerCase().indexOf(q);
  if (i < 0) return esc(label);
  return `${esc(label.slice(0, i))}<mark>${esc(label.slice(i, i + q.length))}</mark>${esc(label.slice(i + q.length))}`;
}

export interface PaletteCommand {
  id: string;
  icon?: string;
  label: string;
  /** More words that find this command. */
  keywords?: string;
  shortcut?: string;
  category: string;
  run: () => void;
}

export class CommandPaletteModal {
  readonly el: HTMLElement;
  private commands: PaletteCommand[] = [];
  private filtered: PaletteCommand[] = [];
  private activeIdx = 0;
  private query = '';

  constructor(private readonly onClose: () => void) {
    this.el = document.createElement('div');
    this.el.className = 'modal-panel palette-panel';
    this.el.setAttribute('role', 'dialog');
    this.el.setAttribute('aria-modal', 'true');
    this.el.setAttribute('aria-label', t('Command palette & shortcuts'));
    this.el.hidden = true;
    this.el.addEventListener('keydown', (e) => {
      trapModalTabKey(this.el, e);
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (this.filtered.length) {
          this.activeIdx = (this.activeIdx + 1) % this.filtered.length;
          this.paintList();
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (this.filtered.length) {
          this.activeIdx = (this.activeIdx - 1 + this.filtered.length) % this.filtered.length;
          this.paintList();
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const cmd = this.filtered[this.activeIdx];
        if (cmd) {
          this.onClose();
          cmd.run();
        }
      }
    });
  }

  open(commands: PaletteCommand[]): void {
    this.commands = commands;
    this.filtered = commands;
    this.activeIdx = 0;
    this.query = '';
    this.el.innerHTML = `
      <div class="pal-head">
        ${icon('search', 15)}
        <input type="search" class="pal-input" placeholder="${esc(t('Type a command or view shortcuts…'))}" aria-label="${esc(t('Search commands'))}" spellcheck="false">
      </div>
      <div class="pal-list" role="listbox" aria-label="${esc(t('Search commands'))}"></div>
      <div class="pal-foot" aria-hidden="true">
        <span><kbd>↑</kbd><kbd>↓</kbd>${esc(t('to navigate'))}</span>
        <span><kbd>↵</kbd>${esc(t('to run'))}</span>
        <span><kbd>Esc</kbd>${esc(t('to close'))}</span>
        <span class="pal-count"></span>
      </div>`;
    const input = this.el.querySelector('.pal-input') as HTMLInputElement;
    input.addEventListener('input', () => {
      const q = input.value.trim().toLowerCase();
      this.query = q;
      this.filtered = q
        ? this.commands.filter(
            (c) =>
              c.label.toLowerCase().includes(q) ||
              c.category.toLowerCase().includes(q) ||
              (c.keywords ?? '').toLowerCase().includes(q) ||
              (c.shortcut ?? '').toLowerCase().includes(q),
          )
        : this.commands;
      this.activeIdx = 0;
      this.paintList();
    });
    this.el.hidden = false;
    this.paintList();
    input.focus();
  }

  private paintList(): void {
    const list = this.el.querySelector('.pal-list') as HTMLElement | null;
    if (!list) return;
    const count = this.el.querySelector('.pal-count') as HTMLElement | null;
    if (count) count.textContent = `${this.filtered.length} / ${this.commands.length}`;
    if (!this.filtered.length) {
      list.innerHTML = `<div class="pal-empty">${esc(t('No matching command.'))}</div>`;
      return;
    }
    let lastCat = '';
    list.innerHTML = this.filtered
      .map((c, i) => {
        const head = c.category !== lastCat ? `<div class="pal-group" role="presentation">${esc(c.category)}</div>` : '';
        lastCat = c.category;
        const kbd = c.shortcut ? `<span class="pal-kbd">${keysOf(c.shortcut).map((k) => `<kbd>${esc(k)}</kbd>`).join('')}</span>` : '';
        return `${head}<button class="pal-item${i === this.activeIdx ? ' active' : ''}" role="option" aria-selected="${i === this.activeIdx}" data-pidx="${i}">
            ${c.icon ? icon(c.icon, 14) : ''}<span class="pal-lbl">${highlight(c.label, this.query)}</span>${kbd}
          </button>`;
      })
      .join('');
    list.querySelectorAll<HTMLButtonElement>('[data-pidx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cmd = this.filtered[Number(btn.dataset.pidx)];
        if (cmd) {
          this.onClose();
          cmd.run();
        }
      });
      // Pointer and keyboard share one highlight, like cmdk.
      btn.addEventListener('pointermove', () => {
        const idx = Number(btn.dataset.pidx);
        if (idx === this.activeIdx) return;
        list.querySelector('.pal-item.active')?.classList.remove('active');
        list.querySelector('.pal-item[aria-selected="true"]')?.setAttribute('aria-selected', 'false');
        btn.classList.add('active');
        btn.setAttribute('aria-selected', 'true');
        this.activeIdx = idx;
      });
    });
    (list.querySelector('.pal-item.active') as HTMLElement | null)?.scrollIntoView({ block: 'nearest' });
  }

  close(): void {
    this.el.hidden = true;
    this.el.innerHTML = '';
  }
}

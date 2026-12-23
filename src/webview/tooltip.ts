// Tooltips for the webview's controls, after shadcn/ui Tooltip (Radix): a short open delay, no delay while
// moving between controls, shown on keyboard focus too, closed by pointer down, scroll and Escape.
// The text comes from the control's `title`, so every existing label keeps working; the attribute is held
// back only while the custom tooltip owns the hover (the native one would show on top of it) and put back
// on leave, unless the app has written a new title in the meantime.

const CONTROL = 'button[title], [role][title], a[title], .gh[title], [data-goto-open][title]';
const OPEN_DELAY = 450;
const SKIP_WINDOW = 350;
const SHORTCUT = /^(.*\S)\s*\(([^()]{1,20})\)$/;
const KEYISH = /[⌘⌥⇧⌃]|\b(Ctrl|Cmd|Alt|Shift|Option|Enter|Esc|Tab)\b|^\S$/;

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);
}

/** "Word wrap (⌥Z)" → label + <kbd>. Plain parentheses ("(value)") stay text. */
function render(text: string): string {
  const m = SHORTCUT.exec(text);
  if (m && KEYISH.test(m[2])) return `${esc(m[1])}<kbd>${esc(m[2])}</kbd>`;
  return esc(text);
}

export function installTooltips(root: HTMLElement): void {
  const tip = document.createElement('div');
  tip.className = 'bj-tip';
  tip.setAttribute('role', 'tooltip');
  tip.id = 'bj-tip';
  tip.hidden = true;
  document.body.appendChild(tip);

  let owner: HTMLElement | null = null;
  let text = '';
  let openTimer = 0;
  let lastClosed = 0;
  let shown = false;

  const restore = (el: HTMLElement, t: string): void => {
    if (!el.hasAttribute('title')) el.setAttribute('title', t);
    if (el.getAttribute('aria-describedby') === tip.id) el.removeAttribute('aria-describedby');
  };

  const hide = (): void => {
    clearTimeout(openTimer);
    openTimer = 0;
    if (shown) lastClosed = performance.now();
    shown = false;
    tip.classList.remove('show');
    tip.hidden = true;
  };

  const release = (): void => {
    hide();
    if (owner) restore(owner, text);
    owner = null;
  };

  const place = (el: HTMLElement): void => {
    const r = el.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    tip.hidden = false;
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    const cx = r.left + r.width / 2;
    const left = Math.max(6, Math.min(vw - w - 6, cx - w / 2));
    const above = r.bottom + 8 + h > vh - 4 && r.top - 8 - h > 4;
    tip.classList.toggle('above', above);
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(above ? r.top - 8 - h : r.bottom + 8)}px`;
    tip.style.setProperty('--tip-x', `${Math.round(Math.max(8, Math.min(w - 8, cx - left)))}px`);
  };

  const show = (): void => {
    if (!owner || !owner.isConnected || !text) return release();
    tip.innerHTML = render(text);
    place(owner);
    owner.setAttribute('aria-describedby', tip.id);
    shown = true;
    requestAnimationFrame(() => shown && tip.classList.add('show'));
  };

  const claim = (el: HTMLElement, delay: number): void => {
    if (owner === el) return;
    release();
    const t = el.getAttribute('title');
    if (!t) return;
    owner = el;
    text = t;
    el.removeAttribute('title');
    // An icon-only control without aria-label was named by its title: keep that name.
    if (!el.hasAttribute('aria-label') && !el.textContent?.trim()) el.setAttribute('aria-label', t);
    clearTimeout(openTimer);
    const recent = performance.now() - lastClosed < SKIP_WINDOW;
    openTimer = window.setTimeout(show, recent ? 0 : delay);
  };

  root.addEventListener('pointerover', (e) => {
    if ((e as PointerEvent).pointerType === 'touch') return;
    const el = (e.target as HTMLElement).closest?.(CONTROL) as HTMLElement | null;
    if (el && root.contains(el)) claim(el, OPEN_DELAY);
  });
  root.addEventListener('pointerout', (e) => {
    if (!owner) return;
    const to = e.relatedTarget as Node | null;
    if (to && owner.contains(to)) return;
    if (owner.contains(e.target as Node)) release();
  });
  root.addEventListener('focusin', (e) => {
    const el = e.target as HTMLElement;
    if (el.matches?.(CONTROL) && el.matches(':focus-visible')) claim(el, 250);
  });
  root.addEventListener('focusout', (e) => {
    if (owner && e.target === owner) release();
  });
  // Pressing a control, typing, scrolling or zooming closes the tooltip; the next hover opens it again.
  const dismiss = (): void => {
    if (shown || openTimer) hide();
  };
  window.addEventListener('pointerdown', dismiss, true);
  window.addEventListener('click', dismiss, true);
  // A dialog or a menu that opens covers the control the tooltip belongs to.
  new MutationObserver(dismiss).observe(root, { attributes: true, attributeFilter: ['data-modal', 'data-popover'] });
  window.addEventListener('wheel', dismiss, { capture: true, passive: true });
  window.addEventListener('scroll', dismiss, true);
  window.addEventListener('blur', release);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || !e.key.startsWith('Arrow')) dismiss();
  }, true);
}

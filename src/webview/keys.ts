// Keys pressed in a text box. VS Code listens on the window of the webview, so a box that stops every key
// (to keep typed letters away from the view's own shortcuts) also takes F1, Ctrl+P and the like from VS Code.

/** Ctrl/Cmd keys that work on the text, or that the views handle themselves (F, G). */
const TEXT_LETTERS = 'ACFGVXYZ';
/** Ctrl keys that move the caret or delete in every macOS text box. */
const MAC_CTRL_LETTERS = 'ABDEFHKNOPTVY';
const TEXT_KEYS = /^(Arrow(Left|Right|Up|Down)|Home|End|PageUp|PageDown|Backspace|Delete|Insert|Enter|Escape|Control|Meta|Alt|Shift)$/;

type Key = Pick<KeyboardEvent, 'key' | 'keyCode' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'isComposing' | 'getModifierState'>;

/** Whether a key pressed in a text box is a shortcut for VS Code, not typing or editing. */
export function isHostShortcut(e: Key, mac = navigator.platform.includes('Mac')): boolean {
  if (e.isComposing) return false;
  if (/^F\d+$/.test(e.key)) return true;
  // AltGr types characters, and Windows reports it as Ctrl+Alt.
  if (TEXT_KEYS.test(e.key) || e.getModifierState('AltGraph')) return false;
  // Option types characters on macOS.
  if (!e.ctrlKey && !e.metaKey) return e.altKey && !mac;
  // The key code is the Latin letter in every keyboard layout.
  const letter = e.keyCode >= 65 && e.keyCode <= 90 ? String.fromCharCode(e.keyCode) : '';
  if (!letter || e.altKey) return true;
  if (e.shiftKey) return !'VZ'.includes(letter);
  return !(mac && !e.metaKey ? MAC_CTRL_LETTERS : TEXT_LETTERS).includes(letter);
}

const passedOn = new WeakSet<Event>();

/** Call it for the keys of a text box, after its own keys: only the shortcuts of VS Code go further. */
export function keepTyping(e: KeyboardEvent): void {
  if (!e.defaultPrevented && isHostShortcut(e)) passedOn.add(e);
  else e.stopPropagation();
}

/** A key that a text box let through for VS Code: the shortcuts of the view do not apply to it. */
export function isForHost(e: Event): boolean {
  return passedOn.has(e);
}

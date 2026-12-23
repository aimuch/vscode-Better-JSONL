// Inline icons from the Ingot UI icon library (twotone style, 24px grid, round caps).
// Primary strokes use currentColor; the secondary layer has class "ic-2" and reads --ic-2
// (a theme-aware accent) or, when no accent is set, the same color at reduced opacity.
// Paths are inlined so the webview needs no runtime dependency and the CSP stays strict.
const P: Record<string, string> = {
  // views
  formatted: '<path d="M9 4.5h10M9 9.5h5M9 14.5h10M9 19.5h5"/><path class="ic-2" d="M5 3v18"/>',
  grid: '<path d="M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path class="ic-2" d="M3 10h18M10 3v18"/>',
  graph:
    '<g transform="rotate(-90 12 12)"><path d="M10 5a2 2 0 1 0 4 0 2 2 0 1 0-4 0M3 19a2 2 0 1 0 4 0 2 2 0 1 0-4 0M17 19a2 2 0 1 0 4 0 2 2 0 1 0-4 0M6.5 17.5 12 13l5.5 4.5"/><path class="ic-2" d="M12 7v6"/></g>',
  // search & navigation
  search: '<path d="M3 10a7 7 0 1 0 14 0 7 7 0 1 0-14 0"/><path class="ic-2" d="m21 21-6-6"/>',
  'chev-up': '<path d="m6 15 6-6 6 6"/>',
  'chev-down': '<path d="m6 9 6 6 6-6"/>',
  'chev-left': '<path d="m15 6-6 6 6 6"/>',
  'chev-right': '<path d="m9 6 6 6-6 6"/>',
  filter: '<path d="M4 4h16v2.17a2 2 0 0 1-.59 1.42L15 12v7l-6 2v-8.5L4.52 7.57A2 2 0 0 1 4 6.23z"/>',
  warning:
    '<path d="M10.36 3.59 2.26 17.13A1.91 1.91 0 0 0 3.89 20h16.22a1.91 1.91 0 0 0 1.63-2.87L13.64 3.59a1.91 1.91 0 0 0-3.28 0"/><path class="ic-2" d="M12 9v4M12 16h.01"/>',
  // record actions
  edit: '<path d="M4 20h4L18.5 9.5a2.83 2.83 0 1 0-4-4L4 16z"/><path class="ic-2" d="m13.5 6.5 4 4"/>',
  copy:
    '<path d="M7 9.67A2.67 2.67 0 0 1 9.67 7h8.66A2.67 2.67 0 0 1 21 9.67v8.66A2.67 2.67 0 0 1 18.33 21H9.67A2.67 2.67 0 0 1 7 18.33z"/><path class="ic-2" d="M4.01 16.74A2 2 0 0 1 3 15V5c0-1.1.9-2 2-2h10c.75 0 1.16.39 1.5 1"/>',
  goto: '<path d="M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/><path class="ic-2" d="M15 15V9H9M9 15l6-6"/>',
  download: '<path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2M7 11l5 5 5-5"/><path class="ic-2" d="M12 4v12"/>',
  'file-code':
    '<path d="M17 21H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7l5 5v11a2 2 0 0 1-2 2"/><path class="ic-2" d="M14 3v4a1 1 0 0 0 1 1h4M10 13l-1 2 1 2M14 13l1 2-1 2"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  close: '<path d="M18 6 6 18M6 6l12 12"/>',
  follow: '<path d="M4 6h9M4 12h9M4 18h6"/><path class="ic-2" d="M18 5v13M15 15l3 3 3-3"/>',
  compare:
    '<path d="M4 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0M16 18a2 2 0 1 0 4 0 2 2 0 1 0-4 0M11 6h5a2 2 0 0 1 2 2v8M14 9l-3-3 3-3M13 18H8a2 2 0 0 1-2-2V8"/><path class="ic-2" d="m10 15 3 3-3 3"/>',
  fit: '<path d="M4 8V6a2 2 0 0 1 2-2h2M4 16v2a2 2 0 0 0 2 2h2M16 4h2a2 2 0 0 1 2 2v2"/><path class="ic-2" d="M16 20h2a2 2 0 0 0 2-2v-2"/>',
  wrap: '<path d="M4 6h16M4 18h5M4 12h13a3 3 0 0 1 0 6h-4l2-2"/><path class="ic-2" d="m15 20-2-2"/>',
  gear:
    '<path d="M10.33 4.32c.42-1.76 2.92-1.76 3.35 0a1.72 1.72 0 0 0 2.57 1.06c1.54-.94 3.31.83 2.37 2.37a1.72 1.72 0 0 0 1.06 2.57c1.76.43 1.76 2.93 0 3.35a1.72 1.72 0 0 0-1.07 2.58c.94 1.54-.83 3.31-2.37 2.37a1.72 1.72 0 0 0-2.57 1.06c-.43 1.76-2.93 1.76-3.35 0a1.72 1.72 0 0 0-2.58-1.07c-1.54.94-3.31-.83-2.37-2.37a1.72 1.72 0 0 0-1.06-2.57c-1.76-.43-1.76-2.93 0-3.35a1.72 1.72 0 0 0 1.07-2.57c-.94-1.54.83-3.31 2.37-2.37 1 .61 2.3.07 2.57-1.06"/><path class="ic-2" d="M9 12a3 3 0 1 0 6 0 3 3 0 0 0-6 0"/>',
  bookmark: '<path d="M18 7v14l-6-4-6 4V7a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4"/>',
  columns: '<path d="M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/><path class="ic-2" d="M12 4v16"/>',
  schema:
    '<path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5c0 1.1.9 2 2 2h1"/><path class="ic-2" d="M16 21h1a2 2 0 0 0 2-2v-5c0-1.1.9-2 2-2a2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1"/>',
  timeline:
    '<path d="M9 5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1z"/><path class="ic-2" d="M3 13a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1zM15 9a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1z"/>',
  transform: '<path d="M7 10h14l-4-4"/><path class="ic-2" d="M17 14H3l4 4"/>',
  history: '<path d="M3 12a9 9 0 1 0 18 0 9 9 0 0 0-18 0"/><path class="ic-2" d="M12 7v5l3 3"/>',
  star: '<path d="m12 17.75-6.17 3.25 1.18-6.88-5-4.87 6.9-1 3.09-6.25 3.08 6.25 6.9 1-5 4.87 1.18 6.88z"/>',
  pin: '<path d="m15 4.5-4 4-4 1.5-1.5 1.5 7 7 1.5-1.5 1.5-4 4-4M9 15l-4.5 4.5"/><path class="ic-2" d="M14.5 4 20 9.5"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-12"/><path class="ic-2" d="M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3"/>',
  wand: '<path d="M16.87 9.69 20 6.56 17.44 4 4 17.44 6.56 20z"/><path class="ic-2" d="m16.87 9.69-2.56-2.56M6 7v4M4 9h4M15 16v4M13 18h4"/>',
  inspect:
    '<path d="M7 12q5-7 10 0-5 7-10 0z"/><path class="ic-2" d="M12 12h-.01M3 7V5a2 2 0 0 1 2-2h2M3 17v2a2 2 0 0 0 2 2h2M17 3h2a2 2 0 0 1 2 2v2M17 21h2a2 2 0 0 0 2-2v-2"/>',
  pivot: '<path d="M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/><path class="ic-2" d="M4 9h16M9 4v16M13 13h3M13 16.5h1.5"/>',
  shield: '<path d="M11.46 20.85A12 12 0 0 1 3.5 6 12 12 0 0 0 12 3a12 12 0 0 0 8.5 3 12 12 0 0 1-.09 7.06"/><path class="ic-2" d="m15 19 2 2 4-4"/>',
  chat: '<path d="M8 9h8M8 13h6"/><path class="ic-2" d="M18 4a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-5l-5 3v-3H6a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3z"/>',
  waterfall: '<path d="M10 6h8M12 16h6M3 3v16a2 2 0 0 0 2 2h16"/><path class="ic-2" d="M8 11h7"/>',
  'diff-files':
    '<path d="M18 17h-7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4l5 5v7a2 2 0 0 1-2 2"/><path class="ic-2" d="M15 3v4a1 1 0 0 0 1 1h4M16 17v2a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h2"/>',
  charts: '<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path class="ic-2" d="m19 9-5 5-4-4-3 3"/>',
  'check-doc':
    '<path d="M17 21H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7l5 5v11a2 2 0 0 1-2 2"/><path class="ic-2" d="M14 3v4a1 1 0 0 0 1 1h4M9 15l2 2 4-4"/>',
  fields:
    '<path d="M13 5h8M13 9h5M13 15h8M13 19h5M3 5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/><path class="ic-2" d="M3 15a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/>',
  dice: '<path d="M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path class="ic-2" d="M8.5 8.5h.01M12 12h.01M15.5 15.5h.01" stroke-width="2.6"/>',
  'filter-off':
    '<path d="M8 4h12v2.17a2 2 0 0 1-.59 1.42L15.5 11.5M15 15v4l-6 2v-8.5L4.52 7.57A2 2 0 0 1 4 6.23V4"/><path class="ic-2" d="m3 3 18 18"/>',
  path: '<path d="M3 19a2 2 0 1 0 4 0 2 2 0 0 0-4 0M19 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4"/><path class="ic-2" d="M11 19h5.5a3.5 3.5 0 0 0 0-7h-8a3.5 3.5 0 0 1 0-7H13"/>',
  more: '<path d="M5 12h.01M12 12h.01M19 12h.01" stroke-width="3"/>',
  command: '<path d="M7 9a2 2 0 1 1 2-2v10a2 2 0 1 1-2-2h10a2 2 0 1 1-2 2V7a2 2 0 1 1 2 2z"/>',
  check: '<path d="M5 12l5 5L20 7"/>',
  'circle-check': '<path d="M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0"/><path class="ic-2" d="m9 12 2 2 4-4"/>',
};

/** Rendered px for a nominal size. The 24px Ingot grid has 2px of padding, so it is drawn a little larger
 *  than the old 16px glyphs to keep the same optical weight in the toolbar. */
const px = (size: number): number => Math.round((size * 8) / 7);

export function icon(name: string, size = 14): string {
  const s = px(size);
  return `<svg class="ic" width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[name] ?? ''}</svg>`;
}

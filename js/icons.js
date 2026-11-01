/* PDF 阅读器 · SVG 图标库（24 视口、线性、currentColor） */

const PATHS = {
  home: '<path d="M3 11l9-8 9 8"/><path d="M5 9.6V21h4.5v-6h5v6H19V9.6"/>',
  folder:
    '<path d="M3 8a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8z"/>',
  panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9.5 4v16"/>',
  image:
    '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.6"/><path d="M20.5 15.5L15 10 8 17l-2.5-2.5L3.5 16.5"/>',
  list: '<path d="M9 6h12M9 12h12M9 18h12"/><path d="M4 6h.01M4 12h.01M4 18h.01" stroke-width="2.6"/>',
  bookmark: '<path d="M6.5 3.5h11a1 1 0 0 1 1 1v16l-6.5-3.8L5.5 20.5v-16a1 1 0 0 1 1-1z"/>',
  bookmarkOn: '<path d="M6.5 3.5h11a1 1 0 0 1 1 1v16l-6.5-3.8L5.5 20.5v-16a1 1 0 0 1 1-1z" fill="currentColor"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20.5 20.5l-4-4"/>',
  zoomIn: '<circle cx="11" cy="11" r="7"/><path d="M20.5 20.5l-4-4M8.5 11h5M11 8.5v5"/>',
  zoomOut: '<circle cx="11" cy="11" r="7"/><path d="M20.5 20.5l-4-4M8.5 11h5"/>',
  fitWidth:
    '<path d="M3.5 6v12M20.5 6v12"/><path d="M8 12h8"/><path d="M8 9.5L5.5 12l2.5 2.5M16 9.5L18.5 12l-2.5 2.5"/>',
  fitPage:
    '<rect x="3.5" y="3.5" width="17" height="17" rx="2"/><rect x="8.5" y="8.5" width="7" height="7" rx="1"/>',
  cursor: '<path d="M5.5 3.5l13.5 7.5-6 1.6-1.9 6.1L5.5 3.5z"/>',
  pen: '<path d="M17.5 3.2a2.6 2.6 0 0 1 3.7 3.7L8 20.1 3 21.5l1.4-5L17.5 3.2z"/><path d="M15 5.7l3.7 3.7"/>',
  marker:
    '<path d="M14.2 3.3l6.5 6.5-7.6 7.6H5.9l-1.6-1.6v-5.4l9.9-7.1z" stroke-width="2.2"/><path d="M12.6 4.9l6.5 6.5" stroke-width="1.4"/>',
  eraser:
    '<path d="M13.5 20H20"/><path d="M4.6 16.4l7.3-7.3 5.2 5.2-6.4 6.4a1.6 1.6 0 0 1-2.3 0l-3.8-3.8a1.6 1.6 0 0 1 0-2.3z"/><path d="M11.9 9.1l5.2 5.2"/><path d="M16.6 4.4l3.9 3.9"/>',
  mic: '<rect x="9" y="2.5" width="6" height="11.5" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0"/><path d="M12 17.5V21"/>',
  micOff:
    '<path d="M4 4l16 16"/><path d="M9 5.5V5a3 3 0 0 1 6 0v6.5"/><path d="M5.5 11a6.5 6.5 0 0 0 9.6 5.7"/><path d="M12 17.5V21"/>',
  copy: '<rect x="9" y="9" width="11.5" height="11.5" rx="2"/><path d="M5.5 15H4.5a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1H15a1 1 0 0 1 1 1v1"/>',
  check: '<path d="M4.5 12.5l5 5 10-11"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  chevUp: '<path d="M6 14.5l6-6 6 6"/>',
  chevDown: '<path d="M6 9.5l6 6 6-6"/>',
  chevLeft: '<path d="M14.5 6l-6 6 6 6"/>',
  chevRight: '<path d="M9.5 6l6 6-6 6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  rotate: '<path d="M20.5 12a8.5 8.5 0 1 1-2.5-6"/><path d="M20.5 2.5v6h-6"/>',
  moon: '<path d="M20.2 13.4A8.6 8.6 0 0 1 10.6 3.8a8.6 8.6 0 1 0 9.6 9.6z"/>',
  sun: '<circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2.2M12 19.3v2.2M4.8 4.8l1.6 1.6M17.6 17.6l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.8 19.2l1.6-1.6M17.6 6.4l1.6-1.6"/>',
  invert:
    '<circle cx="12" cy="12" r="8.8"/><path d="M12 3.2a8.8 8.8 0 0 1 0 17.6z" fill="currentColor" stroke="none"/>',
  download: '<path d="M12 3.5v11.5"/><path d="M7.5 10.5l4.5 4.5 4.5-4.5"/><path d="M4.5 20h15"/>',
  fileText:
    '<path d="M13.5 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5.5-5z"/><path d="M13.5 3v5H19"/><path d="M9 13.5h6M9 17h6"/>',
  keyboard:
    '<rect x="2.5" y="6" width="19" height="12" rx="2"/><path d="M6.5 10h.01M10.5 10h.01M14.5 10h.01M18 10h.01" stroke-width="2.4"/><path d="M8 14h8"/>',
  trash:
    '<path d="M4.5 6.5h15"/><path d="M9.5 6.5V5a1.5 1.5 0 0 1 1.5-1.5h2A1.5 1.5 0 0 1 14.5 5v1.5"/><path d="M6.5 6.5l1 13a1.5 1.5 0 0 0 1.5 1.4h6a1.5 1.5 0 0 0 1.5-1.4l1-13"/><path d="M10 11v6M14 11v6"/>',
  undo: '<path d="M4 8.5h9.5a5 5 0 0 1 0 10H8.5"/><path d="M7.5 4.5L4 8.5l3.5 4"/>',
  more:
    '<circle cx="12" cy="5" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="19" r="1.5" fill="currentColor" stroke="none"/>',
  play: '<path d="M7.5 4.5v15l12.5-7.5-12.5-7.5z" fill="currentColor" stroke="none"/>',
  stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor" stroke="none"/>',
  note:
    '<path d="M4.5 3.5h15a1 1 0 0 1 1 1v10l-6.5 6H5.5a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1z"/><path d="M14 14h6.5"/>',
  clock: '<circle cx="12" cy="12" r="8.8"/><path d="M12 7v5.2l3.4 2"/>',
  quote:
    '<path d="M9.5 6.5c-2.6 0-4.5 2-4.5 4.6 0 2.4 1.7 4.2 4 4.2.4 0 .8 0 1.1-.1-.4 1.7-1.8 3-3.6 3.4"/><path d="M19 6.5c-2.6 0-4.5 2-4.5 4.6 0 2.4 1.7 4.2 4 4.2.4 0 .8 0 1.1-.1-.4 1.7-1.8 3-3.6 3.4"/>',
  singlePage: '<rect x="5.5" y="3" width="13" height="18" rx="2"/>',
  continuous:
    '<rect x="4" y="3.5" width="16" height="7" rx="1.5"/><rect x="4" y="13.5" width="16" height="7" rx="1.5"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="M4 4l16 16"/><path d="M10 5.9C10.7 5.8 11.3 5.7 12 5.7c6 0 9.5 6.3 9.5 6.3s-1.2 2-3.3 3.9"/><path d="M6.6 7.9C3.9 9.5 2.5 12 2.5 12S6 18.3 12 18.3c1.4 0 2.6-.3 3.7-.8"/><path d="M9.9 10.2a3 3 0 0 0 4.2 4.2"/>',
  arrowUp: '<path d="M12 19V5"/><path d="M6 11l6-6 6 6"/>',
  arrowDown: '<path d="M12 5v14"/><path d="M6 13l6 6 6-6"/>',
  sparkle:
    '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/><path d="M18.5 15.5l.9 2.4 2.4.9-2.4.9-.9 2.4-.9-2.4-2.4-.9 2.4-.9.9-2.4z"/>',
  grip: '<circle cx="9" cy="6" r="1.3" fill="currentColor" stroke="none"/><circle cx="15" cy="6" r="1.3" fill="currentColor" stroke="none"/><circle cx="9" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="9" cy="18" r="1.3" fill="currentColor" stroke="none"/><circle cx="15" cy="18" r="1.3" fill="currentColor" stroke="none"/>',
};

/**
 * 生成图标 SVG 字符串
 * @param {string} name 图标名
 * @param {{size?:number, stroke?:number, cls?:string}} [opt]
 */
export function icon(name, opt = {}) {
  const p = PATHS[name];
  if (!p) return "";
  const size = opt.size ?? 20;
  const sw = opt.stroke ?? 1.75;
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none"
    stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"
    ${opt.cls ? `class="${opt.cls}"` : ""} aria-hidden="true">${p}</svg>`;
}

export const ICON_NAMES = Object.keys(PATHS);

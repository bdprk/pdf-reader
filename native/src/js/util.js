/* PDF 阅读器 · 通用工具 */

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function el(tag, cls, html) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (html != null) n.innerHTML = html;
  return n;
}

export const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

/**
 * 可选时间线打点（诊断用）：外部先设 `window.__vtime = []` 才会记录，平时零开销。
 * 例：控制台里 `__vtime = []`，操作一遍，再 `console.table(__vtime)`。
 */
export function mark(tag) {
  if (window.__vtime) window.__vtime.push([tag, Math.round(performance.now())]);
}

export function debounce(fn, ms = 200) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

export function throttleRAF(fn) {
  let last = 0;
  let raf = 0;
  return (...args) => {
    const now = performance.now();
    if (now - last >= 100 && !raf) {
      last = now;
      raf = requestAnimationFrame(() => {
        raf = 0;
        fn(...args);
      });
    }
  };
}

export function fmtBytes(b) {
  if (b < 1024) return b + " B";
  if (b < 1048576) return (b / 1024).toFixed(0) + " KB";
  return (b / 1048576).toFixed(1) + " MB";
}

export function fmtTime(ts) {
  const d = Date.now() - ts;
  const min = 60000,
    hour = 3600000,
    day = 86400000;
  if (d < min) return "刚刚";
  if (d < hour) return Math.floor(d / min) + " 分钟前";
  if (d < day) return Math.floor(d / hour) + " 小时前";
  if (d < 7 * day) return Math.floor(d / day) + " 天前";
  const dt = new Date(ts);
  return `${dt.getMonth() + 1}月${dt.getDate()}日`;
}

export function fmtDuration(sec) {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/** FNV-1a：文档稳定 ID（同名同尺寸同修改时间 → 同一 ID） */
export function docId(name, size, lastModified) {
  const s = `${name}|${size}|${lastModified}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = (h * 0x01000193) >>> 0;
  }
  return h.toString(36);
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[c]);
}

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

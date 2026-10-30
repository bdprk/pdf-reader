/* PDF 阅读器 · 标签页
   同一窗口内打开多个文档，标签之间直接切换（不再靠多开窗口）。
   只保存「打开过哪些文档 + 各自的阅读位置」，文档字节仍从 IndexedDB 按需读取，
   避免同时把多份 PDF 常驻内存。 */

import { $ } from "./util.js";
import { icon } from "./icons.js";

const LS_KEY = "pdf-reader-tabs";
const MAX_TABS = 15;

function stripExt(name) {
  return String(name || "未命名文档").replace(/\.pdf$/i, "");
}

export const tabs = {
  MAX: MAX_TABS,
  list: [], // [{ id, name, size, lastModified, view }]
  activeId: null,
  onSwitch: null, // (id) => void  用户点击标签 / 快捷键切换
  onNew: null, // () => void    点「+」
  onClose: null, // (id) => void  点 × / 中键

  init(handlers = {}) {
    tabs.onSwitch = handlers.onSwitch || null;
    tabs.onNew = handlers.onNew || null;
    tabs.onClose = handlers.onClose || null;

    const list = $("#tab-list");
    if (!list) return;

    list.addEventListener("click", (e) => {
      const tabEl = e.target.closest(".tab");
      if (!tabEl) return;
      const id = tabEl.dataset.id;
      if (e.target.closest(".tab-close")) {
        e.stopPropagation();
        tabs.onClose?.(id);
        return;
      }
      tabs.onSwitch?.(id);
    });

    // 中键关闭
    list.addEventListener("auxclick", (e) => {
      if (e.button !== 1) return;
      const tabEl = e.target.closest(".tab");
      if (!tabEl) return;
      e.preventDefault();
      tabs.onClose?.(tabEl.dataset.id);
    });

    // 竖向滚轮 → 横向滚动标签栏
    list.addEventListener(
      "wheel",
      (e) => {
        if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
        e.preventDefault();
        list.scrollLeft += e.deltaY;
      },
      { passive: false }
    );

    $("#tab-new")?.addEventListener("click", () => tabs.onNew?.());
    tabs.render();
  },

  /* ---------- 查询 ---------- */

  has(id) {
    return tabs.list.some((t) => t.id === id);
  },

  get(id) {
    return tabs.list.find((t) => t.id === id) || null;
  },

  indexOf(id) {
    return tabs.list.findIndex((t) => t.id === id);
  },

  /* ---------- 变更 ---------- */

  upsert(info) {
    let t = tabs.get(info.id);
    if (t) {
      t.name = info.name;
      t.size = info.size;
      t.lastModified = info.lastModified;
    } else {
      t = {
        id: info.id,
        name: info.name,
        size: info.size,
        lastModified: info.lastModified,
        view: null,
      };
      tabs.list.push(t);
    }
    return t;
  },

  setList(items) {
    tabs.list = items || [];
    tabs.render();
  },

  /** 记住某个文档的阅读状态（页码/缩放/侧栏…），切回来时原样恢复 */
  setView(id, view) {
    const t = tabs.get(id);
    if (t) t.view = view;
  },

  /** 设为当前标签（不触发 onSwitch，仅供打开流程内部使用） */
  activate(id) {
    const changed = tabs.activeId !== id;
    tabs.activeId = id;
    tabs.render();
    if (changed) tabs.persist();
  },

  /** 移除标签，返回它原来的位置；激活态交由调用方处理 */
  remove(id) {
    const i = tabs.indexOf(id);
    if (i < 0) return -1;
    tabs.list.splice(i, 1);
    if (tabs.activeId === id) tabs.activeId = null;
    tabs.render();
    tabs.persist();
    return i;
  },

  /* ---------- 渲染 ---------- */

  render() {
    const list = $("#tab-list");
    const bar = $("#tabbar");
    if (!list || !bar) return;
    bar.hidden = tabs.list.length === 0;

    list.innerHTML = "";
    for (const t of tabs.list) {
      const active = t.id === tabs.activeId;
      const n = document.createElement("div");
      n.className = "tab" + (active ? " active" : "");
      n.dataset.id = t.id;
      n.title = t.name;
      n.setAttribute("role", "tab");
      n.setAttribute("aria-selected", active ? "true" : "false");

      const dot = document.createElement("span");
      dot.className = "tab-dot";
      const name = document.createElement("span");
      name.className = "tab-name";
      name.textContent = stripExt(t.name);
      const close = document.createElement("button");
      close.className = "tab-close";
      close.type = "button";
      close.title = "关闭标签 (Ctrl+W)";
      close.innerHTML = icon("x", { size: 12 });

      n.append(dot, name, close);
      list.appendChild(n);
    }

    // 让激活标签始终可见（只滚动标签栏，不影响页面）
    const act = list.querySelector(".tab.active");
    if (act) {
      const left = act.offsetLeft;
      const right = left + act.offsetWidth;
      if (left < list.scrollLeft) list.scrollLeft = Math.max(0, left - 8);
      else if (right > list.scrollLeft + list.clientWidth)
        list.scrollLeft = right - list.clientWidth + 8;
    }
  },

  /* ---------- 持久化（只存 id 列表，下次启动把标签组原样恢复） ---------- */

  persist() {
    try {
      localStorage.setItem(
        LS_KEY,
        JSON.stringify({ ids: tabs.list.map((t) => t.id), activeId: tabs.activeId })
      );
    } catch {
      /* 隐私模式等场景忽略 */
    }
  },

  restoreSaved() {
    try {
      const s = JSON.parse(localStorage.getItem(LS_KEY) || "null");
      if (s && Array.isArray(s.ids)) {
        return { ids: s.ids.slice(0, MAX_TABS), activeId: s.activeId || null };
      }
    } catch {
      /* 忽略损坏数据 */
    }
    return { ids: [], activeId: null };
  },
};

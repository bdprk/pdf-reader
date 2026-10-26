/* PDF 阅读器 · 侧栏：缩略图 / 大纲目录 / 书签 */

import { $, $$, el, fmtTime } from "./util.js";
import { icon } from "./icons.js";
import { viewer, onViewer } from "./viewer.js";
import * as store from "./store.js";
import { toast, showMenu } from "./ui.js";

export const sidebar = {
  tab: "thumbs",
  open: false,
  _thumbIO: null,

  init() {
    $("#sidebar").addEventListener("pointerdown", (e) => e.stopPropagation());
    $$(".side-tab").forEach((b) => {
      b.addEventListener("click", () => sidebar.switchTab(b.dataset.tab));
    });
    onViewer("pageChange", () => {
      sidebar.highlightCurrent();
      sidebar.syncMarkBtn();
    });
  },

  toggle() {
    sidebar.open ? sidebar.close() : sidebar.show();
  },

  show(tab) {
    if (tab && tab !== sidebar.tab) {
      sidebar.tab = tab;
      $$(".side-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
      $$(".tab-pane").forEach((p) => (p.hidden = p.id !== "tab-" + tab));
    }
    sidebar.open = true;
    $("#sidebar").classList.remove("closed");
    $("#btn-sidebar")?.classList.add("active");
    sidebar.refreshActive();
    sidebar.highlightCurrent();
  },

  close() {
    sidebar.open = false;
    $("#sidebar").classList.add("closed");
    $("#btn-sidebar")?.classList.remove("active");
  },

  switchTab(tab) {
    if (tab === sidebar.tab) {
      if (sidebar.open) sidebar.close();
      else sidebar.show(tab);
      return;
    }
    sidebar.tab = tab;
    $$(".side-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    $$(".tab-pane").forEach((p) => (p.hidden = p.id !== "tab-" + tab));
    sidebar.refreshActive();
  },

  refreshActive() {
    if (sidebar.tab === "thumbs") sidebar.refreshThumbs();
    else if (sidebar.tab === "outline") sidebar.refreshOutline();
    else sidebar.refreshMarks();
  },

  highlightCurrent() {
    if (!sidebar.open) return;
    $$(".thumb-item").forEach((t) => t.classList.toggle("active", +t.dataset.page === viewer.currentPage));
    const active = $("#tab-thumbs .thumb-item.active");
    active?.scrollIntoView({ block: "nearest" });
  },

  /* ---------- 缩略图 ---------- */

  refreshThumbs() {
    const pane = $("#tab-thumbs");
    pane.innerHTML = "";
    if (!viewer.pages.length) {
      pane.appendChild(el("div", "pane-empty", "暂无页面"));
      return;
    }
    if (sidebar._thumbIO) sidebar._thumbIO.disconnect();
    sidebar._thumbIO = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          const item = e.target;
          const canvas = item.querySelector("canvas");
          if (canvas.dataset.done) continue;
          canvas.dataset.done = "1";
          const p = viewer.pages[+item.dataset.page - 1];
          if (p) viewer.renderThumb(p, canvas).catch(() => {});
        }
      },
      { root: pane, rootMargin: "200px" }
    );
    for (const p of viewer.pages) {
      const item = el("button", "thumb-item");
      item.dataset.page = p.index;
      item.innerHTML = `<canvas width="72" height="96"></canvas><span class="t-no"></span>`;
      item.querySelector(".t-no").textContent = p.index;
      item.addEventListener("click", () => viewer.goToPage(p.index));
      pane.appendChild(item);
      sidebar._thumbIO.observe(item);
    }
    sidebar.highlightCurrent();
  },

  /* ---------- 大纲 ---------- */

  async refreshOutline() {
    const pane = $("#tab-outline");
    pane.innerHTML = "";
    const outline = viewer.outline;
    if (!outline || !outline.length) {
      pane.appendChild(el("div", "pane-empty", "此文档没有目录"));
      return;
    }
    const doc = viewer.doc;
    for (const item of outline) {
      await sidebar._renderTocItem(pane, item, doc, 0);
    }
  },

  async _renderTocItem(pane, item, doc, level) {
    const btn = el("button", "toc-item lv" + level);
    const pageNo = await resolveDestPage(doc, item.dest);
    btn.innerHTML = `<span class="t-title"></span><span class="t-page"></span>`;
    btn.querySelector(".t-title").textContent = item.title || "（无标题）";
    btn.querySelector(".t-page").textContent = pageNo ? "P" + pageNo : "";
    if (pageNo) btn.addEventListener("click", () => viewer.goToPage(pageNo));
    else btn.style.opacity = "0.5";
    pane.appendChild(btn);
    if (item.items?.length && level < 2) {
      for (const sub of item.items) {
        await sidebar._renderTocItem(pane, sub, doc, level + 1);
      }
    }
  },

  /* ---------- 书签 ---------- */

  async refreshMarks() {
    const pane = $("#tab-marks");
    pane.innerHTML = "";
    const items = sidebar.marks;
    if (!items.length) {
      pane.appendChild(
        el(
          "div",
          "pane-empty",
          "还没有书签<br>阅读时按 B 即可把当前页加入书签"
        )
      );
      return;
    }
    for (const m of items) {
      const row = el("div", "mark-item");
      row.innerHTML = `${icon("bookmark", { size: 14 })}<span class="m-label"></span><span class="m-page"></span>
        <button class="icon-btn sm m-del" title="删除">${icon("x", { size: 13 })}</button>`;
      row.querySelector(".m-label").textContent = m.label || `第 ${m.page} 页`;
      row.querySelector(".m-page").textContent = "P" + m.page;
      row.addEventListener("click", (e) => {
        if (e.target.closest(".m-del")) return;
        viewer.goToPage(m.page);
      });
      row.querySelector(".m-del").addEventListener("click", (e) => {
        e.stopPropagation();
        sidebar.removeMark(m.page);
      });
      pane.appendChild(row);
    }
  },

  marks: [],

  async loadMarks(docId) {
    sidebar.marks = await store.getBookmarks(docId);
  },

  async toggleMark() {
    const page = viewer.currentPage;
    const i = sidebar.marks.findIndex((m) => m.page === page);
    if (i >= 0) {
      sidebar.marks.splice(i, 1);
      toast("已移除书签");
    } else {
      sidebar.marks.push({ page, label: `第 ${page} 页`, t: Date.now() });
      toast(`已添加书签：第 ${page} 页`, { type: "success" });
    }
    sidebar.marks.sort((a, b) => a.page - b.page);
    await store.saveBookmarks(sidebar.docId, sidebar.marks);
    if (sidebar.open && sidebar.tab === "marks") sidebar.refreshMarks();
    sidebar.syncMarkBtn();
  },

  removeMark(page) {
    sidebar.marks = sidebar.marks.filter((m) => m.page !== page);
    store.saveBookmarks(sidebar.docId, sidebar.marks);
    sidebar.refreshMarks();
    sidebar.syncMarkBtn();
  },

  syncMarkBtn() {
    const btn = $("#btn-bookmark");
    if (!btn) return;
    const on = sidebar.marks.some((m) => m.page === viewer.currentPage);
    btn.innerHTML = icon(on ? "bookmarkOn" : "bookmark");
    btn.classList.toggle("active", on);
  },

  docId: null,
};

async function resolveDestPage(doc, dest) {
  if (!dest) return null;
  try {
    const d = typeof dest === "string" ? await doc.getDestination(dest) : dest;
    if (!d) return null;
    const idx = typeof d[0] === "object" ? await doc.getPageIndex(d[0]) : null;
    return idx == null ? null : idx + 1;
  } catch {
    return null;
  }
}

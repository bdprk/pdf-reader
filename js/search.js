/* PDF 阅读器 · 页内搜索 + 选区工具条 + 高亮弹层 */

import { $, el, clamp, debounce } from "./util.js";
import { icon } from "./icons.js";
import { viewer, layoutTextItems, onViewer } from "./viewer.js";
import { annot } from "./annotate.js";
import * as store from "./store.js";
import { toast } from "./ui.js";

const HL_COLORS = ["#ffe7bf", "#c9e9d6", "#dce7ff", "#f9cfd4"];

export const search = {
  hits: [],
  current: -1,
  query: "",
  _runId: 0, // A11：请求代次，旧查询不得写入结果

  init() {
    /* ---- 面板 ---- */
    const panel = $("#search-panel");
    const input = $("#search-input");

    $("#btn-search").addEventListener("click", () => search.togglePanel());
    $("#search-close").addEventListener("click", () => search.closePanel());
    $("#search-prev").addEventListener("click", () => search.go(-1));
    $("#search-next").addEventListener("click", () => search.go(1));
    $("#search-mic").addEventListener("click", () => search.voiceSearch());

    input.addEventListener("input", debounce(() => search.run(input.value), 300));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        search.go(e.shiftKey ? -1 : 1);
      }
      if (e.key === "Escape") search.closePanel();
    });

    /* ---- 选区工具条 ---- */
    $("#pages").addEventListener("mouseup", (e) => {
      if (e.button !== 0) return;
      setTimeout(() => {
        const sel = getSelection();
        if (!sel || sel.isCollapsed || !sel.rangeCount) {
          search.hideSelToolbar();
          return;
        }
        search.showSelToolbar(sel);
      }, 10);
    });

    /* ---- 点击已有高亮 ---- */
    $("#pages").addEventListener("click", (e) => {
      if (annot.tool !== "select") return;
      const sel = getSelection();
      if (sel && !sel.isCollapsed) return;
      const h = annot.highlightAt(e.clientX, e.clientY);
      if (h) search.openHighlightPop(h, e.clientX, e.clientY);
      else search.closeHighlightPop();
    });

    onViewer("zoomChange", () => search.redrawMarks());
    // 页面文本层重建后重绘命中（首次跳到未渲染页也能显示命中）
    onViewer("annotRedraw", (p) => {
      if (search.hits.length) search.redrawPageMarks(p);
    });
  },

  /** 切换文档/关闭面板时清理全部命中状态 */
  reset() {
    search._runId++;
    search.hits = [];
    search.current = -1;
    search.query = "";
    search.redrawMarks();
  },

  togglePanel() {
    const panel = $("#search-panel");
    if (panel.hidden) {
      panel.hidden = false;
      $("#search-input").focus();
      $("#search-input").select();
    } else {
      search.closePanel();
    }
  },

  closePanel() {
    $("#search-panel").hidden = true;
    search.hits = [];
    search.current = -1;
    search.redrawMarks();
  },

  /**
   * A11：代次保护的全文检索。
   * 把每页的文本项拼成整页规范化文本并保留偏移映射，
   * 跨文本项/跨换行的词组也能命中；命中带 {start,end,item,c} 供绘制。
   */
  async run(query) {
    const myRun = ++search._runId;
    search.query = (query || "").trim();
    search.hits = [];
    search.current = -1;
    search.redrawMarks();
    if (!search.query) {
      search.updateCount();
      return;
    }
    $("#search-count").textContent = "检索中…";
    const needle = search.query.toLowerCase();

    for (const p of viewer.pages) {
      if (myRun !== search._runId) return; // 已有更新的查询接管
      if (!p.textContent) p.textContent = p.page.getTextContent();
      let tc;
      try {
        tc = await p.textContent;
      } catch {
        continue;
      }
      if (myRun !== search._runId) return;

      const items = layoutTextItems(p, tc);
      const starts = [];
      let off = 0;
      for (const it of items) {
        starts.push(off);
        off += it.str.length;
      }
      const hay = items.map((it) => it.str).join("").toLowerCase();
      let idx = hay.indexOf(needle);
      while (idx >= 0 && search.hits.length <= 2000) {
        // 命中覆盖的起始文本项（二分）
        let lo = 0,
          hi = starts.length - 1,
          item = 0;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (starts[mid] <= idx) {
            item = mid;
            lo = mid + 1;
          } else hi = mid - 1;
        }
        search.hits.push({ page: p.index, item, c: idx - starts[item], start: idx, end: idx + needle.length });
        idx = hay.indexOf(needle, idx + needle.length);
      }
      if (search.hits.length > 2000) break; // 防御：超长文档
    }
    if (myRun !== search._runId) return;
    search.updateCount();
    search.redrawMarks();
    if (search.hits.length) search.go(1);
  },

  updateCount() {
    const el$ = $("#search-count");
    if (!search.hits.length) {
      el$.textContent = search.query ? "无结果" : "";
    } else {
      el$.textContent = `${search.current + 1}/${search.hits.length}`;
    }
  },

  go(delta) {
    if (!search.hits.length) return;
    if (delta > 0) search.current = (search.current + 1) % search.hits.length;
    else search.current = (search.current - 1 + search.hits.length) % search.hits.length;
    const hit = search.hits[search.current];
    search.updateCount();
    search.redrawMarks();
    const p = viewer.pages[hit.page - 1];
    if (!p) return;
    const it = p.textItems?.[hit.item];
    if (!it) {
      viewer.goToPage(hit.page);
      return;
    }
    const area = $("#scroll-area");
    const target = p.el.offsetTop + it.y - area.clientHeight * 0.3;
    area.scrollTo({ top: Math.max(0, target), behavior: "smooth" });
  },

  /** 命中矩形：跨文本项的命中按各文本项拆成多段 */
  hitRects(p) {
    const out = [];
    if (!p.textItems || !p.textItems.length) return out;
    const W = p.el.clientWidth;
    const H = p.el.clientHeight;
    if (!W || !H) return out;
    // 当前页的偏移映射（与 run() 相同的规范化方式）
    const starts = [];
    let off = 0;
    for (const it of p.textItems) {
      starts.push(off);
      off += it.str.length;
    }
    const pageLen = off;
    for (const hit of search.hits) {
      if (hit.page !== p.index) continue;
      const isCurrent = search.hits[search.current] === hit;
      // 遍历命中覆盖到的文本项
      for (let i = hit.item; i < p.textItems.length; i++) {
        const s = starts[i];
        const e = i + 1 < starts.length ? starts[i + 1] : pageLen;
        if (s >= hit.end) break;
        if (e <= hit.start) continue;
        const it = p.textItems[i];
        if (!it || !it.str) continue;
        const ls = Math.max(hit.start - s, 0);
        const le = Math.min(hit.end - s, it.str.length);
        if (le <= ls) continue;
        out.push({
          x: (it.x + (it.w * ls) / it.str.length) / W,
          y: it.y / H,
          w: (it.w * (le - ls)) / it.str.length / W,
          h: it.h / H,
          current: isCurrent,
        });
      }
    }
    return out;
  },

  redrawMarks() {
    for (const p of viewer.pages) search.redrawPageMarks(p);
  },

  redrawPageMarks(p) {
    if (!p.searchLayer) {
      p.searchLayer = el("div", "");
      p.searchLayer.style.cssText =
        "position:absolute;inset:0;z-index:5;pointer-events:none;overflow:hidden";
      p.el.appendChild(p.searchLayer);
    }
    const layer = p.searchLayer;
    layer.innerHTML = "";
    for (const r of search.hitRects(p)) {
      const d = el("div", "");
      d.style.cssText = `position:absolute;left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%;
        background:${r.current ? "rgba(240,169,60,0.85)" : "rgba(240,185,92,0.45)"};border-radius:2px`;
      if (r.current) d.style.outline = "1.5px solid rgba(200,130,20,0.9)";
      layer.appendChild(d);
    }
  },

  /* ================= 选区工具条 ================= */

  showSelToolbar(sel) {
    const range = sel.getRangeAt(0);
    let node = range.commonAncestorContainer;
    if (node.nodeType === 3) node = node.parentElement;
    const pageEl = node?.closest?.(".page");
    if (!pageEl) {
      search.hideSelToolbar();
      return;
    }
    // A12：按矩形中点归属页分组——连续视图两页同露、跨页选区不得全算到当前页
    const groups = new Map();
    for (const r of range.getClientRects()) {
      if (r.width <= 1.5 || r.height <= 1.5) continue;
      const owner =
        viewer.pageAtPoint(r.left + r.width / 2, r.top + r.height / 2) ||
        viewer.pages[+pageEl.dataset.page - 1];
      if (!owner) continue;
      const or = owner.el.getBoundingClientRect();
      if (!groups.has(owner.index)) groups.set(owner.index, { owner, rects: [] });
      groups.get(owner.index).rects.push({
        x: (r.left - or.left) / or.width,
        y: (r.top - or.top) / or.height,
        w: r.width / or.width,
        h: r.height / or.height,
      });
    }
    if (!groups.size) {
      search.hideSelToolbar();
      return;
    }
    const mergedGroups = [...groups.values()].map((g) => ({ page: g.owner.index, rects: mergeRects(g.rects) }));
    const text = sel.toString();

    const tb = $("#sel-toolbar");
    tb.innerHTML = "";
    const addBtn = (html, title, onClick) => {
      const b = el("button", "st-btn");
      b.innerHTML = html;
      b.title = title;
      b.addEventListener("pointerdown", (e) => e.preventDefault()); // 保持选区
      b.addEventListener("mousedown", (e) => e.preventDefault());
      b.addEventListener("click", (e) => {
        e.preventDefault();
        onClick();
      });
      tb.appendChild(b);
      return b;
    };
    addBtn(icon("copy", { size: 15 }), "复制", () => {
      navigator.clipboard?.writeText(text).then(
        () => toast("已复制到剪贴板", { type: "success" }),
        () => toast("复制失败", { type: "warn" })
      );
    });
    tb.appendChild(el("span", "st-sep"));
    HL_COLORS.forEach((c, i) => {
      addBtn(`<span class="st-hl" style="background:${c}"></span>`, "高亮", () => {
        search._lastHlColor = i;
        let first = null;
        for (const g of mergedGroups) {
          const hl = annot.addHighlight(g.rects, i, text, g.page);
          if (!first) first = hl;
        }
        search.hideSelToolbar();
        getSelection()?.removeAllRanges();
        if (first) toast("已添加高亮（Ctrl+Z 可撤销）", { type: "success" });
      });
    });
    tb.appendChild(el("span", "st-sep"));
    addBtn(icon("note", { size: 15 }) + "<span>笔记</span>", "在选中处写文字笔记（打字）", () => {
      let first = null;
      for (const g of mergedGroups) {
        const hl = annot.addHighlight(g.rects, search._lastHlColor ?? 0, text, g.page);
        if (!first) first = hl;
      }
      search.hideSelToolbar();
      getSelection()?.removeAllRanges();
      if (first) annot.startTextNote({ highlightId: first.id });
    });
    addBtn(icon("mic", { size: 15 }) + "<span>语音</span>", "语音笔记", async () => {
      let first = null;
      for (const g of mergedGroups) {
        const hl = annot.addHighlight(g.rects, search._lastHlColor ?? 0, text, g.page);
        if (!first) first = hl;
      }
      search.hideSelToolbar();
      getSelection()?.removeAllRanges();
      if (first) annot.startVoiceNote({ highlightId: first.id });
    });

    tb.hidden = false;
    const first = range.getClientRects()[0];
    const w = tb.offsetWidth;
    let x = first.left + first.width / 2 - w / 2;
    x = clamp(x, 8, innerWidth - w - 8);
    let y = first.top - tb.offsetHeight - 8;
    if (y < 8) y = first.bottom + 8;
    tb.style.left = x + "px";
    tb.style.top = y + "px";
    search._selRects = mergedGroups[0]?.rects || [];
  },

  hideSelToolbar() {
    const tb = $("#sel-toolbar");
    if (tb) tb.hidden = true;
  },

  /* ================= 高亮弹层 ================= */

  openHighlightPop(h, cx, cy) {
    search.closeHighlightPop();
    const pop = el("div", "");
    pop.id = "hl-pop";
    pop.innerHTML = `
      <div class="np-head">${icon("sparkle", { size: 14 })}<span class="np-page"></span>
        <button class="icon-btn sm" style="margin-left:auto" data-act="close">${icon("x", { size: 14 })}</button>
      </div>
      <div class="hl-quote"></div>
      <audio class="np-audio" controls preload="none"></audio>
      <textarea class="np-text" placeholder="写下你的想法…"></textarea>
      <div class="hl-colors"></div>
      <div class="np-actions">
        <button class="btn ghost sm" data-act="voice">${icon("mic", { size: 14 })}语音</button>
        <button class="btn ghost sm" data-act="cite">${icon("quote", { size: 14 })}引用</button>
        <button class="btn ghost sm" data-act="delete" style="color:var(--neg-text)">${icon("trash", { size: 14 })}删除</button>
        <button class="btn primary sm" data-act="done">完成</button>
      </div>`;
    pop.querySelector(".np-page").textContent = `第 ${h.page} 页 · 高亮`;
    const quote = pop.querySelector(".hl-quote");
    quote.textContent = h.text ? `"${h.text.slice(0, 90)}${h.text.length > 90 ? "…" : ""}"` : "";
    const ta = pop.querySelector(".np-text");
    ta.value = h.note || "";
    const audio = pop.querySelector(".np-audio");
    if (h.audioId) {
      search.closeHlAudioUrl(); // 复用前清理旧 URL
      store.getAudio(h.audioId).then((a) => {
        if (a) {
          hlPopUrl = URL.createObjectURL(a.blob);
          audio.src = hlPopUrl;
        } else {
          audio.remove();
        }
      });
    } else audio.remove();
    const colors = pop.querySelector(".hl-colors");
    colors.style.cssText = "display:flex;gap:6px;margin-top:8px";
    HL_COLORS.forEach((c, i) => {
      const s = el("button", "swatch" + (h.color === c ? " active" : ""));
      s.style.background = c;
      s.style.width = "22px";
      s.style.height = "22px";
      s.addEventListener("click", () => {
        annot.setHighlightColor(h.id, i);
        colors.querySelectorAll(".swatch").forEach((x) => x.classList.remove("active"));
        s.classList.add("active");
      });
      colors.appendChild(s);
    });
    ta.addEventListener("input", debounce(() => {
      h.note = ta.value;
      annot._persist();
    }, 400));
    pop.addEventListener("pointerdown", (e) => e.stopPropagation());
    pop.querySelector('[data-act="close"]').addEventListener("click", search.closeHighlightPop);
    pop.querySelector('[data-act="done"]').addEventListener("click", search.closeHighlightPop);
    pop.querySelector('[data-act="delete"]').addEventListener("click", () => {
      annot.deleteHighlight(h.id);
      search.closeHighlightPop();
      toast("已删除高亮（Ctrl+Z 可撤销）");
    });
    pop.querySelector('[data-act="voice"]').addEventListener("click", () => {
      search.closeHighlightPop();
      annot.startVoiceNote({ highlightId: h.id });
    });
    pop.querySelector('[data-act="cite"]').addEventListener("click", async () => {
      const num = annot.numberOf("hl", h.id);
      const doc = (annot.docName || "当前文档").replace(/\.pdf$/i, "");
      const parts = [`《${doc}》第 ${h.page} 页${num ? ` [#${num}]` : ""}`];
      if (h.text) parts.push(`原文：「${h.text}」`);
      const note = ta.value.trim();
      if (note) parts.push(`笔记：${note}`);
      try {
        await navigator.clipboard.writeText(parts.join(" "));
        toast("已复制引用（带页码与编号）", { type: "success" });
      } catch {
        toast("复制失败", { type: "warn" });
      }
    });
    document.body.appendChild(pop);
    const w = pop.offsetWidth;
    const hgt = pop.offsetHeight;
    let x = clamp(cx - w / 2, 8, innerWidth - w - 8);
    let y = cy - hgt - 12;
    if (y < 8) y = cy + 16;
    pop.style.left = x + "px";
    pop.style.top = y + "px";
    hlPopEl = pop;
    document.addEventListener("pointerdown", onHlPopOutside, true);
  },

  closeHighlightPop() {
    hlPopEl?.remove();
    hlPopEl = null;
    document.removeEventListener("pointerdown", onHlPopOutside, true);
    search.closeHlAudioUrl();
  },

  /** 释放高亮弹层里录音的 object URL，避免内存泄漏 */
  closeHlAudioUrl() {
    if (hlPopUrl) {
      URL.revokeObjectURL(hlPopUrl);
      hlPopUrl = null;
    }
  },
};

let hlPopEl = null;
let hlPopUrl = null;
function onHlPopOutside(e) {
  if (hlPopEl && !hlPopEl.contains(e.target)) search.closeHighlightPop();
}

/** 合并同一行相邻的选区矩形 */
function mergeRects(rects) {
  const sorted = [...rects].sort((a, b) => a.y - b.y || a.x - b.x);
  const out = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && Math.abs(r.y - last.y) < Math.min(r.h, last.h) * 0.5 && r.x - (last.x + last.w) < 0.06) {
      last.w = Math.max(last.w, r.x + r.w - last.x);
      last.h = Math.max(last.h, r.h);
    } else {
      out.push({ ...r });
    }
  }
  return out;
}

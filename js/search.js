/* PDF 阅读器 · 页内搜索 + 选区工具条 + 高亮弹层 */

import { $, el, clamp, debounce } from "./util.js";
import { icon } from "./icons.js";
import { viewer, layoutTextItems, onViewer } from "./viewer.js";
import { annot } from "./annotate.js";
import { voice } from "./voice.js";
import * as store from "./store.js";
import { toast } from "./ui.js";

const HL_COLORS = ["#ffe7bf", "#c9e9d6", "#dce7ff", "#f9cfd4"];

export const search = {
  hits: [],
  current: -1,
  query: "",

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

  async run(query) {
    search.query = (query || "").trim();
    search.hits = [];
    search.current = -1;
    search.redrawMarks();
    if (!search.query) {
      search.updateCount();
      return;
    }
    $("#search-count").textContent = "检索中…";
    const q = search.query.toLowerCase();

    for (const p of viewer.pages) {
      if (!p.textContent) p.textContent = p.page.getTextContent();
      let tc;
      try {
        tc = await p.textContent;
      } catch {
        continue;
      }
      const items = layoutTextItems(p, tc);
      for (let i = 0; i < items.length; i++) {
        const str = items[i].str.toLowerCase();
        let from = 0;
        let idx;
        while ((idx = str.indexOf(q, from)) >= 0) {
          search.hits.push({ page: p.index, item: i, c: idx });
          from = idx + q.length;
        }
      }
      if (search.hits.length > 2000) break; // 防御：超长文档
    }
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

  hitRects(p) {
    const out = [];
    if (!p.textItems) return out;
    const W = p.el.clientWidth;
    const H = p.el.clientHeight;
    const q = search.query.toLowerCase();
    if (!q) return out;
    for (const hit of search.hits) {
      if (hit.page !== p.index) continue;
      const it = p.textItems[hit.item];
      if (!it || !it.str) continue;
      const ratio = clamp(hit.c / it.str.length, 0, 1);
      const wRatio = clamp(search.query.length / it.str.length, 0.01, 1);
      out.push({
        x: (it.x + it.w * ratio) / W,
        y: it.y / H,
        w: (it.w * wRatio) / W,
        h: it.h / H,
        current: search.hits[search.current] === hit,
      });
    }
    return out;
  },

  redrawMarks() {
    for (const p of viewer.pages) {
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
    }
  },

  voiceSearch() {
    // 正在语音搜索时再次点击 → 停止
    if (search._vs) {
      search._vs.stop();
      search._vs = null;
      $("#search-mic").classList.remove("active");
      return;
    }
    if (!voice.sttSupported) {
      toast("当前浏览器不支持语音输入", { type: "warn" });
      return;
    }
    const btn = $("#search-mic");
    btn.classList.add("active");
    const s = voice.transcribe({
      onInterim: (t) => {
        $("#search-input").value = t;
      },
      onFinal: (t) => {
        $("#search-input").value = t;
        search.run(t);
        search._vs = null;
        btn.classList.remove("active");
      },
      onEnd: () => {
        search._vs = null;
        btn.classList.remove("active");
      },
    });
    if (!s) {
      btn.classList.remove("active");
      toast("语音识别启动失败", { type: "warn" });
      return;
    }
    search._vs = s;
    toast("正在聆听…直接说话即可搜索");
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
    const pr = pageEl.getBoundingClientRect();
    const rects = [...range.getClientRects()]
      .filter((r) => r.width > 1.5 && r.height > 1.5)
      .map((r) => ({
        x: (r.left - pr.left) / pr.width,
        y: (r.top - pr.top) / pr.height,
        w: r.width / pr.width,
        h: r.height / pr.height,
      }));
    if (!rects.length) {
      search.hideSelToolbar();
      return;
    }
    const merged = mergeRects(rects);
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
        const hl = annot.addHighlight(merged, i, text);
        search.hideSelToolbar();
        getSelection()?.removeAllRanges();
        if (hl) toast("已添加高亮（Ctrl+Z 可撤销）", { type: "success" });
      });
    });
    tb.appendChild(el("span", "st-sep"));
    addBtn(icon("mic", { size: 15 }) + "<span>语音</span>", "语音笔记", async () => {
      const hl = annot.addHighlight(merged, search._lastHlColor ?? 0, text);
      search.hideSelToolbar();
      getSelection()?.removeAllRanges();
      if (hl) annot.startVoiceNote({ highlightId: hl.id });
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
    search._selRects = merged;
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
      <textarea class="np-text" placeholder="写下你的想法…（也可用语音）"></textarea>
      <div class="hl-colors"></div>
      <div class="np-actions">
        <button class="btn ghost sm" data-act="voice">${icon("mic", { size: 14 })}语音</button>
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
      store.getAudio(h.audioId).then((a) => {
        if (a) audio.src = URL.createObjectURL(a.blob);
        else audio.remove();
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
  },
};

let hlPopEl = null;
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

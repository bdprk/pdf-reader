/* PDF 阅读器 · 批注系统
   - 右键长按（默认 280ms）即进入画画：充电环反馈，松开成笔
   - 画笔 / 荧光笔 / 橡皮擦，左键拖拽同样可画（工具激活时）
   - 选区四色高亮（由 search.js 调用）、高亮附笔记
   - 语音笔记：pin + 转写文本 + 录音回放
   - 全部批注存本机 IndexedDB；导出副本时才写入新 PDF
*/

import { $, $$, el, clamp, uid, debounce } from "./util.js";
import { icon } from "./icons.js";
import { viewer, onViewer } from "./viewer.js";
import { voice } from "./voice.js";
import * as store from "./store.js";
import { toast, closeMenus, showMenu } from "./ui.js";

const DPR = Math.min(window.devicePixelRatio || 1, 2);
const HOLD_MS = 280;

const INK_COLORS = [
  { name: "红", value: "#d64a5b" },
  { name: "蓝", value: "#2f62e4" },
  { name: "绿", value: "#1a7f52" },
  { name: "琥珀", value: "#b47900" },
  { name: "墨", value: "#171a1f" },
];
const MARKER_COLORS = [
  { name: "黄", value: "#ffe7bf" },
  { name: "绿", value: "#c9e9d6" },
  { name: "蓝", value: "#dce7ff" },
  { name: "粉", value: "#f9cfd4" },
];
const SIZES = {
  pen: [
    { label: "细", w: 2 },
    { label: "中", w: 4 },
    { label: "粗", w: 7.5 },
  ],
  marker: [
    { label: "细", w: 12 },
    { label: "中", w: 20 },
    { label: "粗", w: 30 },
  ],
};
const HL_COLORS = ["#ffe7bf", "#c9e9d6", "#dce7ff", "#f9cfd4"];

export const annot = {
  docId: null,
  data: { strokes: [], highlights: [], notes: [] },
  tool: "select",
  pen: { color: INK_COLORS[0].value, size: 1 },
  marker: { color: MARKER_COLORS[0].value, size: 1 },
  visible: true,
  undoStack: [],
  _holdHintShown: false,
  _lastDrawTool: "pen",
  _live: null,
  _ring: null,
  _holdTimer: null,
  _holdRAF: 0,
  _drawing: false,
  _pendingRight: null,

  /* ================= 数据 ================= */

  async load(docId) {
    annot.docId = docId;
    annot.data = await store.getAnnots(docId);
    annot.undoStack = [];
  },

  reset() {
    annot.data = { strokes: [], highlights: [], notes: [] };
    annot.docId = null;
    annot.undoStack = [];
    annot._live = null;
  },

  _persist: debounce(() => {
    if (annot.docId) store.saveAnnots(annot.docId, annot.data);
  }, 250),

  _pushUndo(entry) {
    annot.undoStack.push(entry);
    if (annot.undoStack.length > 60) annot.undoStack.shift();
  },

  undo() {
    const e = annot.undoStack.pop();
    if (!e) {
      toast("没有可撤销的批注");
      return;
    }
    if (e.kind === "stroke-add") {
      annot.data.strokes = annot.data.strokes.filter((s) => s.id !== e.data.id);
    } else if (e.kind === "stroke-erase") {
      annot.data.strokes.push(e.data);
    } else if (e.kind === "highlight-add") {
      annot.data.highlights = annot.data.highlights.filter((h) => h.id !== e.data.id);
    } else if (e.kind === "highlight-del") {
      annot.data.highlights.push(e.data);
    } else if (e.kind === "note-add") {
      annot.data.notes = annot.data.notes.filter((n) => n.id !== e.data.id);
    } else if (e.kind === "note-del") {
      annot.data.notes.push(e.data);
    }
    annot.redrawAll();
    annot._persist();
  },

  /* ================= 渲染 ================= */

  redrawAll() {
    for (const p of viewer.pages) annot.redrawPage(p);
  },

  redrawPage(p) {
    const canvas = p.annotCanvas;
    const W = p.el.clientWidth;
    const H = p.el.clientHeight;
    if (!W || !H) return;
    if (canvas.width !== Math.round(W * DPR) || canvas.height !== Math.round(H * DPR)) {
      canvas.width = Math.round(W * DPR);
      canvas.height = Math.round(H * DPR);
    }
    canvas.style.width = W + "px";
    canvas.style.height = H + "px";
    const ctx = p.annotCtx;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, W, H);

    for (const s of annot.data.strokes) {
      if (s.page === p.index) annot._drawStroke(ctx, s, W, H);
    }
    for (const h of annot.data.highlights) {
      if (h.page === p.index) annot._drawHighlight(ctx, h, W, H);
    }
    if (annot._live && annot._live.page === p.index) {
      annot._drawStroke(ctx, annot._live, W, H);
    }
    annot._renderPins(p);
  },

  _drawStroke(ctx, s, W, H) {
    const pts = s.points;
    if (!pts || pts.length < 2) {
      if (pts && pts.length === 1) {
        ctx.fillStyle = s.color;
        ctx.globalAlpha = s.tool === "marker" ? 0.72 : 1;
        ctx.beginPath();
        ctx.arc(pts[0][0] * W, pts[0][1] * H, (s.w * W) / 2, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      }
      return;
    }
    ctx.save();
    ctx.strokeStyle = s.color;
    ctx.lineWidth = Math.max(0.8, s.w * W);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.globalAlpha = s.tool === "marker" ? 0.72 : 1;
    ctx.beginPath();
    ctx.moveTo(pts[0][0] * W, pts[0][1] * H);
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = ((pts[i][0] + pts[i + 1][0]) / 2) * W;
      const my = ((pts[i][1] + pts[i + 1][1]) / 2) * H;
      ctx.quadraticCurveTo(pts[i][0] * W, pts[i][1] * H, mx, my);
    }
    const last = pts[pts.length - 1];
    ctx.lineTo(last[0] * W, last[1] * H);
    ctx.stroke();
    ctx.restore();
  },

  _drawHighlight(ctx, h, W, H) {
    ctx.save();
    ctx.fillStyle = h.color;
    ctx.globalAlpha = 0.55;
    for (const r of h.rects) {
      const x = r.x * W;
      const y = r.y * H;
      const w = r.w * W;
      const hh = r.h * H;
      const rad = Math.min(4, hh / 3);
      ctx.beginPath();
      ctx.roundRect(x, y, w, hh, rad);
      ctx.fill();
    }
    ctx.restore();
  },

  _renderPins(p) {
    const box = p.pins;
    box.innerHTML = "";
    if (!annot.visible) return;
    for (const n of annot.data.notes) {
      if (n.page !== p.index) continue;
      const pin = el("button", "note-pin");
      pin.style.left = n.x * 100 + "%";
      pin.style.top = n.y * 100 + "%";
      pin.style.pointerEvents = "auto";
      pin.innerHTML = `${icon("mic", { size: 13 })}<span class="np-text"></span>`;
      pin.querySelector(".np-text").textContent = n.text || "语音笔记";
      pin.addEventListener("click", (e) => {
        e.stopPropagation();
        annot._openNotePop(n, pin);
      });
      box.appendChild(pin);
    }
  },

  /* ================= 画画交互 ================= */

  _holdRingAt(x, y) {
    if (!annot._ring) {
      annot._ring = el("div", "");
      annot._ring.id = "hold-ring";
      document.body.appendChild(annot._ring);
    }
    annot._ring.style.left = x + "px";
    annot._ring.style.top = y + "px";
    annot._ring.style.setProperty("--hold-progress", "0%");
  },

  _removeRing() {
    cancelAnimationFrame(annot._holdRAF);
    annot._ring?.remove();
    annot._ring = null;
  },

  _animateRing(startTs) {
    const step = (ts) => {
      const t = clamp((ts - startTs) / HOLD_MS, 0, 1);
      annot._ring?.style.setProperty("--hold-progress", t * 100 + "%");
      if (t < 1 && annot._ring) annot._holdRAF = requestAnimationFrame(step);
    };
    annot._holdRAF = requestAnimationFrame(step);
  },

  _beginDraw(clientX, clientY, viaRight) {
    const tool = viaRight ? annot._lastDrawTool || "pen" : annot.tool;
    const p = viewer.pageAtPoint(clientX, clientY);
    if (!p) return false;
    const pt = viewer.clientToPage(clientX, clientY, p.index);
    const sizeSet = tool === "marker" ? SIZES.marker : SIZES.pen;
    const sizeIdx = tool === "marker" ? annot.marker.size : annot.pen.size;
    const color = tool === "marker" ? annot.marker.color : annot.pen.color;
    const stroke = {
      id: uid(),
      tool,
      color,
      w: sizeSet[sizeIdx].w / p.baseVp.width,
      page: p.index,
      points: [[pt.x, pt.y]],
    };
    annot._live = stroke;
    annot.redrawPage(p);
    if (!annot._holdHintShown) {
      annot._holdHintShown = true;
      toast("右键长按即可画画，松开右键结束这一笔", { duration: 3200 });
    }
    return true;
  },

  _extendDraw(clientX, clientY) {
    const live = annot._live;
    if (!live) return;
    const p = viewer.pages[live.page - 1];
    const pt = viewer.clientToPage(clientX, clientY, live.page);
    const last = live.points[live.points.length - 1];
    // 去抖：移动过小不记录
    if (Math.abs(pt.x - last[0]) < 0.0015 && Math.abs(pt.y - last[1]) < 0.0015) return;
    live.points.push([pt.x, pt.y]);
    annot.redrawPage(p);
  },

  _finishDraw() {
    const live = annot._live;
    annot._live = null;
    if (!live) return;
    if (live.points.length >= 1) {
      annot.data.strokes.push(live);
      annot._pushUndo({ kind: "stroke-add", data: live });
      annot._persist();
    }
    annot.redrawPage(viewer.pages[live.page - 1]);
  },

  _eraseAt(clientX, clientY) {
    // 命中测试：点到任意笔画折线的距离
    const p = viewer.pageAtPoint(clientX, clientY);
    if (!p) return false;
    const W = p.el.clientWidth;
    const H = p.el.clientHeight;
    const pt = viewer.clientToPage(clientX, clientY, p.index);
    let changed = false;
    for (let i = annot.data.strokes.length - 1; i >= 0; i--) {
      const s = annot.data.strokes[i];
      if (s.page !== p.index) continue;
      const thresh = Math.max(s.w, 8 / W) * 1.6 + 0.004;
      const pts = s.points;
      let hit = false;
      for (let j = 0; j < pts.length - 1 && !hit; j++) {
        if (distSeg(pt, pts[j], pts[j + 1]) < thresh) hit = true;
      }
      if (!hit && pts.length === 1 && Math.hypot(pt.x - pts[0][0], pt.y - pts[0][1]) < thresh) hit = true;
      if (hit) {
        annot.data.strokes.splice(i, 1);
        annot._pushUndo({ kind: "stroke-erase", data: s });
        changed = true;
      }
    }
    if (changed) {
      annot.redrawPage(p);
      annot._persist();
    }
    return changed;
  },

  _bindPointer() {
    const area = $("#pages");

    area.addEventListener("contextmenu", (e) => e.preventDefault());

    area.addEventListener("pointerdown", (e) => {
      if (e.target.closest("input, textarea, button, .note-pin")) return;

      if (e.button === 2) {
        // 右键：长按进入画画；短按弹出菜单
        annot._holdRingAt(e.clientX, e.clientY);
        annot._animateRing(performance.now());
        annot._holdTimer = setTimeout(() => {
          annot._holdTimer = null;
          annot._removeRing();
        if (annot._beginDraw(e.clientX, e.clientY, true)) {
          annot._drawing = true;
          for (const p of viewer.pages) p.annotCanvas.classList.add("drawing");
          try {
            area.setPointerCapture(e.pointerId);
          } catch {
            /* 指针已失效时忽略 */
          }
        }
        }, HOLD_MS);
        annot._pendingRight = { x: e.clientX, y: e.clientY };
      } else if (e.button === 0 && (annot.tool === "pen" || annot.tool === "marker" || annot.tool === "eraser")) {
        if (annot.tool === "eraser") {
          annot._eraseAt(e.clientX, e.clientY);
          annot._drawing = "erase";
        } else {
          if (annot._beginDraw(e.clientX, e.clientY, false)) {
            annot._drawing = true;
            for (const p of viewer.pages) p.annotCanvas.classList.add("drawing");
          }
        }
        try {
          area.setPointerCapture(e.pointerId);
        } catch {
          /* 指针已失效时忽略 */
        }
      }
    });

    const onMove = (e) => {
      if (annot._drawing === true && annot._live) {
        annot._extendDraw(e.clientX, e.clientY);
      } else if (annot._drawing === "erase") {
        annot._eraseAt(e.clientX, e.clientY);
      }
    };

    const onUp = (e) => {
      if (annot._holdTimer) {
        // 短按右键 → 自定义菜单
        clearTimeout(annot._holdTimer);
        annot._holdTimer = null;
        annot._removeRing();
        const { x, y } = annot._pendingRight || { x: e.clientX, y: e.clientY };
        showPageMenu(x, y);
        annot._pendingRight = null;
        return;
      }
      if (annot._drawing === true) {
        annot._drawing = false;
        annot._finishDraw();
        for (const p of viewer.pages) p.annotCanvas.classList.remove("drawing");
      } else if (annot._drawing === "erase") {
        annot._drawing = false;
        annot._persist();
      }
    };

    addEventListener("pointermove", onMove);
    addEventListener("pointerup", onUp);
    addEventListener("pointercancel", () => {
      if (annot._holdTimer) {
        clearTimeout(annot._holdTimer);
        annot._holdTimer = null;
      }
      annot._removeRing();
      if (annot._drawing) {
        annot._drawing = false;
        annot._live = null;
        annot.redrawAll();
        for (const p of viewer.pages) p.annotCanvas.classList.remove("drawing");
      }
    });
  },

  /* ================= 高亮 ================= */

  addHighlight(rects, colorIdx = 0, text = "") {
    const p = viewer.pages[viewer.currentPage - 1];
    if (!p || !rects.length) return null;
    const hl = {
      id: uid(),
      page: p.index,
      color: HL_COLORS[colorIdx] || HL_COLORS[0],
      rects,
      text,
      note: "",
      t: Date.now(),
    };
    annot.data.highlights.push(hl);
    annot._pushUndo({ kind: "highlight-add", data: hl });
    annot.redrawPage(p);
    annot._persist();
    return hl;
  },

  deleteHighlight(id) {
    const i = annot.data.highlights.findIndex((h) => h.id === id);
    if (i < 0) return;
    const [h] = annot.data.highlights.splice(i, 1);
    annot._pushUndo({ kind: "highlight-del", data: h });
    annot.redrawPage(viewer.pages[h.page - 1]);
    annot._persist();
  },

  setHighlightColor(id, colorIdx) {
    const h = annot.data.highlights.find((x) => x.id === id);
    if (!h) return;
    h.color = HL_COLORS[colorIdx];
    annot.redrawPage(viewer.pages[h.page - 1]);
    annot._persist();
  },

  highlightAt(clientX, clientY) {
    for (const p of viewer.pages) {
      const r = p.el.getBoundingClientRect();
      if (clientX < r.left || clientX > r.right || clientY < r.top || clientY > r.bottom) continue;
      const fx = (clientX - r.left) / r.width;
      const fy = (clientY - r.top) / r.height;
      for (const h of annot.data.highlights) {
        if (h.page !== p.index) continue;
        for (const rect of h.rects) {
          if (fx >= rect.x && fx <= rect.x + rect.w && fy >= rect.y && fy <= rect.y + rect.h) return h;
        }
      }
    }
    return null;
  },

  /* ================= 语音笔记 ================= */

  async startVoiceNote(opts = {}) {
    const p = viewer.pages[viewer.currentPage - 1];
    if (!p) return;
    let pos;
    if (opts.x != null) {
      pos = { x: opts.x, y: opts.y };
    } else {
      // 默认落在当前视口中部对应的页内位置（避开浮动工具栏）
      const area = $("#scroll-area");
      const targetY = area.scrollTop + area.clientHeight * 0.45;
      const page = viewer.pages.find((q) => targetY >= q.el.offsetTop && targetY < q.el.offsetTop + q.el.offsetHeight) || p;
      pos = {
        x: 0.5,
        y: clamp((targetY - page.el.offsetTop) / page.el.offsetHeight, 0.06, 0.94),
        pageOverride: page.index,
      };
    }
    await openRecorder({
      page: pos.pageOverride || p.index,
      pos: { x: pos.x, y: pos.y },
      highlightId: opts.highlightId || null,
    });
  },

  async _saveVoiceNote({ page, pos, text, blob, mime, highlightId }) {
    if (highlightId) {
      const h = annot.data.highlights.find((x) => x.id === highlightId);
      if (h) {
        if (blob) {
          const audioId = `${annot.docId}:${h.id}`;
          await store.putAudio(audioId, blob, mime);
          h.audioId = audioId;
        }
        h.note = text;
        h.t = Date.now();
        annot.redrawPage(viewer.pages[h.page - 1]);
        annot._persist();
        return h;
      }
    }
    const id = uid();
    const audioId = blob ? `${annot.docId}:${id}` : null;
    if (blob) await store.putAudio(audioId, blob, mime);
    const note = {
      id,
      page,
      x: pos.x,
      y: pos.y,
      text,
      audioId,
      t: Date.now(),
    };
    annot.data.notes.push(note);
    annot._pushUndo({ kind: "note-add", data: note });
    annot.redrawPage(viewer.pages[page - 1]);
    annot._persist();
    return note;
  },

  deleteNote(id) {
    const i = annot.data.notes.findIndex((n) => n.id === id);
    if (i < 0) return;
    const [n] = annot.data.notes.splice(i, 1);
    annot._pushUndo({ kind: "note-del", data: n });
    annot.redrawPage(viewer.pages[n.page - 1]);
    annot._persist();
  },

  _openNotePop(note, anchorEl) {
    closeMenus();
    closeNotePop();
    const pop = el("div", "");
    pop.id = "note-pop";
    pop.innerHTML = `
      <div class="np-head">${icon("note", { size: 14 })}<span class="np-page"></span>
        <button class="icon-btn sm" style="margin-left:auto" data-act="close">${icon("x", { size: 14 })}</button>
      </div>
      <audio class="np-audio" controls preload="none"></audio>
      <textarea class="np-text" placeholder="笔记内容（可编辑）"></textarea>
      <div class="np-actions">
        <button class="btn ghost sm" data-act="rerecord">${icon("mic", { size: 14 })}重录</button>
        <button class="btn ghost sm" data-act="delete" style="color:var(--neg-text)">${icon("trash", { size: 14 })}删除</button>
        <button class="btn primary sm" data-act="done">完成</button>
      </div>`;
    pop.querySelector(".np-page").textContent = `第 ${note.page} 页 · 语音笔记`;
    const audio = pop.querySelector(".np-audio");
    const ta = pop.querySelector(".np-text");
    ta.value = note.text || "";
    if (note.audioId) {
      store.getAudio(note.audioId).then((a) => {
        if (a) audio.src = URL.createObjectURL(a.blob);
        else audio.remove();
      });
    } else {
      audio.remove();
    }
    ta.addEventListener("input", debounce(() => {
      note.text = ta.value;
      annot._persist();
      annot._renderPins(viewer.pages[note.page - 1]);
    }, 400));
    pop.addEventListener("pointerdown", (e) => e.stopPropagation());
    pop.querySelector('[data-act="close"]').addEventListener("click", closeNotePop);
    pop.querySelector('[data-act="done"]').addEventListener("click", closeNotePop);
    pop.querySelector('[data-act="delete"]').addEventListener("click", () => {
      annot.deleteNote(note.id);
      closeNotePop();
      toast("已删除语音笔记（Ctrl+Z 可撤销）");
    });
    pop.querySelector('[data-act="rerecord"]').addEventListener("click", async () => {
      closeNotePop();
      const r = viewer.pages[note.page - 1].el.getBoundingClientRect();
      await openRecorder({
        page: note.page,
        pos: { x: note.x, y: note.y },
        highlightId: null,
        replaceNoteId: note.id,
        anchorRect: r,
      });
    });
    document.body.appendChild(pop);
    // 定位：pin 旁，视口内翻转
    const ar = anchorEl.getBoundingClientRect();
    const pr = pop.getBoundingClientRect();
    let x = ar.right + 10;
    if (x + pr.width > innerWidth - 8) x = ar.left - pr.width - 10;
    x = Math.max(8, x);
    let y = ar.top - 8;
    if (y + pr.height > innerHeight - 8) y = innerHeight - pr.height - 8;
    y = Math.max(8, y);
    pop.style.left = x + "px";
    pop.style.top = y + "px";
    document.addEventListener("pointerdown", onNotePopOutside, true);
    notePopEl = pop;
  },

  clearPage() {
    const p = viewer.pages[viewer.currentPage - 1];
    if (!p) return;
    const before = {
      strokes: annot.data.strokes.filter((s) => s.page === p.index).length,
      highlights: annot.data.highlights.filter((h) => h.page === p.index).length,
      notes: annot.data.notes.filter((n) => n.page === p.index).length,
    };
    if (!before.strokes && !before.highlights && !before.notes) {
      toast("本页没有批注");
      return;
    }
    annot.data.strokes = annot.data.strokes.filter((s) => s.page !== p.index);
    annot.data.highlights = annot.data.highlights.filter((h) => h.page !== p.index);
    annot.data.notes = annot.data.notes.filter((n) => n.page !== p.index);
    annot.redrawPage(p);
    annot._persist();
    toast(`已清除第 ${p.index} 页批注（Ctrl+Z 可撤销）`);
  },

  setTool(tool) {
    annot.tool = tool;
    if (tool !== "select") annot._lastDrawTool = tool;
    for (const p of viewer.pages) {
      p.annotCanvas.classList.toggle("drawing", tool === "pen" || tool === "marker" || tool === "eraser");
    }
    // 工具盘随工具显隐
    const bar = $("#annot-bar");
    if (bar) bar.hidden = tool === "select";
    $("#btn-annot-toggle")?.classList.toggle("active", tool !== "select");
    annot._syncToolUI();
  },

  setVisible(v) {
    annot.visible = v;
    for (const p of viewer.pages) {
      p.annotCanvas.style.display = v ? "" : "none";
      p.pins.style.display = v ? "" : "none";
    }
  },

  _syncToolUI() {
    $$("#annot-bar [data-tool]").forEach((b) => {
      b.classList.toggle("active", b.dataset.tool === annot.tool);
    });
    const isMarker = annot.tool === "marker";
    $$("#annot-bar .swatch").forEach((s) => {
      const cur = isMarker ? annot.marker.color : annot.pen.color;
      s.classList.toggle("active", s.dataset.color === cur);
    });
    $$("#annot-bar .size-btn").forEach((b) => {
      const cur = isMarker ? annot.marker.size : annot.pen.size;
      b.classList.toggle("active", +b.dataset.size === cur);
    });
  },

  init() {
    annot._bindPointer();
    annot._bindBar();
    onViewer("annotRedraw", (p) => annot.redrawPage(p));
  },

  _bindBar() {
    const bar = $("#annot-bar");
    if (!bar) return;

    bar.querySelectorAll("[data-tool]").forEach((b) => {
      b.addEventListener("click", () => annot.setTool(b.dataset.tool));
    });

    // 颜色组
    const colorRow = bar.querySelector("[data-row='colors']");
    const paintColors = () => {
      const isMarker = annot.tool === "marker";
      const list = isMarker ? MARKER_COLORS : INK_COLORS;
      const cur = isMarker ? annot.marker.color : annot.pen.color;
      colorRow.innerHTML = "";
      for (const c of list) {
        const s = el("button", "swatch" + (c.value === cur ? " active" : ""));
        s.style.background = c.value;
        s.title = c.name;
        s.dataset.color = c.value;
        s.addEventListener("click", () => {
          if (isMarker) annot.marker.color = c.value;
          else annot.pen.color = c.value;
          annot._syncToolUI();
        });
        colorRow.appendChild(s);
      }
    };
    paintColors();
    bar.querySelectorAll("[data-tool]").forEach((b) =>
      b.addEventListener("click", () => setTimeout(paintColors, 0))
    );

    // 粗细组
    const sizeRow = bar.querySelector("[data-row='sizes']");
    const paintSizes = () => {
      const isMarker = annot.tool === "marker";
      const list = isMarker ? SIZES.marker : SIZES.pen;
      const cur = isMarker ? annot.marker.size : annot.pen.size;
      sizeRow.innerHTML = "";
      list.forEach((s, i) => {
        const b = el("button", "size-btn" + (i === cur ? " active" : ""));
        const dot = Math.max(3, s.w / 3.2);
        b.innerHTML = `<i style="width:${dot}px;height:${dot}px"></i><span></span>`;
        b.querySelector("span").textContent = s.label;
        b.dataset.size = i;
        b.addEventListener("click", () => {
          if (isMarker) annot.marker.size = i;
          else annot.pen.size = i;
          annot._syncToolUI();
        });
        sizeRow.appendChild(b);
      });
    };
    paintSizes();
    bar.querySelectorAll("[data-tool]").forEach((b) =>
      b.addEventListener("click", () => setTimeout(paintSizes, 0))
    );

    bar.querySelector("[data-act='undo']")?.addEventListener("click", () => annot.undo());
    bar.querySelector("[data-act='clear']")?.addEventListener("click", () => annot.clearPage());
    bar.querySelector("[data-act='hide']")?.addEventListener("click", (e) => {
      annot.setVisible(!annot.visible);
      e.currentTarget.innerHTML = icon(annot.visible ? "eye" : "eyeOff");
      e.currentTarget.title = annot.visible ? "隐藏全部批注" : "显示全部批注";
    });
    bar.querySelector("[data-act='close']")?.addEventListener("click", () => annot.setTool("select"));
  },
};

/* ---------- 页面右键菜单 ---------- */

function showPageMenu(x, y) {
  const sel = String(getSelection());
  const items = [];
  if (sel) {
    items.push({
      icon: "copy",
      label: "复制",
      onClick: () => {
        navigator.clipboard?.writeText(sel);
        toast("已复制");
      },
    });
    items.push({ sep: true });
  }
  items.push(
    { icon: "fitWidth", label: "适应宽度", key: "1", onClick: () => viewer.setZoom("width") },
    { icon: "fitPage", label: "适应页面", key: "2", onClick: () => viewer.setZoom("page") },
    { icon: "zoomIn", label: "放大", key: "+", onClick: () => viewer.zoomIn() },
    { icon: "zoomOut", label: "缩小", key: "-", onClick: () => viewer.zoomOut() },
    { sep: true },
    { icon: "mic", label: "在此加语音笔记", onClick: () => annot.startVoiceNote() },
    { icon: "pen", label: "画画工具", onClick: () => $("#btn-annot-toggle")?.click() }
  );
  showMenu(items, x, y);
}

/* ---------- 录音浮层 ---------- */

let recSession = null;
let recRAF = 0;
let recSeconds = 0;
let recTimer = null;

  async function openRecorder({ page, pos, highlightId, replaceNoteId }) {
    closeNotePop();
    const old = $("#recorder");
    if (old) old.remove();

    if (!voice.sttSupported) {
      toast("当前浏览器不支持语音转文字，将只保存录音", { type: "warn", duration: 4000 });
    }

    let sttWarn = false;
    let session;
    try {
      session = await voice.start({
        lang: "zh-CN",
        onInterim: (fin, it) => setTranscript(fin, it),
        onError: (err) => {
          if (err.code === "stt-unavailable") sttWarn = true;
        },
      });
    } catch (e) {
      if (e.code === "not-allowed") {
        toast("麦克风权限被拒绝：请在地址栏左侧允许麦克风后重试", { type: "warn", duration: 5000 });
      } else if (e.code === "no-mic") {
        toast("未检测到麦克风设备", { type: "warn" });
      } else {
        toast("无法启动录音：" + (e.message || e.code), { type: "warn" });
      }
      return;
    }
    recSession = session;

  const rec = el("div", "");
  rec.id = "recorder";
  rec.innerHTML = `
    <div class="rec-head">
      <span class="rec-dot"></span>
      <span class="rec-title">语音笔记</span>
      <div class="rec-lang">
        <button data-lang="zh-CN" class="active">中文</button>
        <button data-lang="en-US">EN</button>
      </div>
      <span class="rec-time">00:00</span>
    </div>
    <div class="rec-wave idle">${Array.from({ length: 30 }, () => "<i></i>").join("")}</div>
    <div class="rec-transcript"></div>
    <div class="rec-actions">
      <button class="btn ghost sm" data-act="cancel">取消</button>
      <button class="btn primary sm" data-act="done">${icon("check", { size: 14 })}完成笔记</button>
    </div>`;
  document.body.appendChild(rec);
  rec.addEventListener("pointerdown", (e) => e.stopPropagation());

  const wave = rec.querySelector(".rec-wave");
  const bars = [...rec.querySelectorAll(".rec-wave i")];
  const timeEl = rec.querySelector(".rec-time");
  const transcriptEl = rec.querySelector(".rec-transcript");

  // 转写不可用提示（桌面版等环境）
  if (sttWarn || !session.supported) {
    const warn = el("div", "rec-warn");
    warn.textContent = "当前环境不支持语音转写，将只保存录音（仍可回放）。";
    transcriptEl.parentNode.insertBefore(warn, transcriptEl);
  }

  recSeconds = 0;
  recTimer = setInterval(() => {
    recSeconds++;
    timeEl.textContent = fmt(recSeconds);
  }, 1000);

  const tick = () => {
    const levels = session.getLevels(bars.length);
    bars.forEach((b, i) => {
      b.style.height = Math.max(3, levels[i] * 40) + "px";
    });
    const avg = levels.reduce((a, b) => a + b, 0) / levels.length;
    wave.classList.toggle("idle", avg < 0.08);
    recRAF = requestAnimationFrame(tick);
  };
  tick();

  function setTranscript(finalText, interimText) {
    transcriptEl.innerHTML = "";
    if (finalText) transcriptEl.append(document.createTextNode(finalText));
    if (interimText) {
      const s = el("span", "interim");
      s.textContent = interimText;
      transcriptEl.append(s);
    }
    transcriptEl.scrollTop = transcriptEl.scrollHeight;
  }

  rec.querySelectorAll(".rec-lang button").forEach((b) => {
    b.addEventListener("click", () => {
      rec.querySelectorAll(".rec-lang button").forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
      session.setLang(b.dataset.lang);
    });
  });

  rec.querySelector('[data-act="cancel"]').addEventListener("click", async () => {
    session.cancel();
    cleanup();
    toast("已取消录音");
  });

  rec.querySelector('[data-act="done"]').addEventListener("click", async () => {
    const doneBtn = rec.querySelector('[data-act="done"]');
    doneBtn.disabled = true;
    doneBtn.textContent = "保存中…";
    const { blob, mime, transcript } = await session.stop();
    const text = transcript || transcriptEl.textContent || "";
    if (replaceNoteId) {
      const note = annot.data.notes.find((n) => n.id === replaceNoteId);
      if (note) {
        if (blob) {
          const audioId = `${annot.docId}:${note.id}`;
          await store.putAudio(audioId, blob, mime);
          note.audioId = audioId;
        }
        note.text = text;
        annot.redrawPage(viewer.pages[note.page - 1]);
        annot._persist();
        toast("语音笔记已更新", { type: "success" });
      }
    } else {
      await annot._saveVoiceNote({ page, pos, text, blob, mime, highlightId });
      toast("语音笔记已保存（Ctrl+Z 可撤销）", { type: "success" });
    }
    cleanup();
  });

  function cleanup() {
    cancelAnimationFrame(recRAF);
    clearInterval(recTimer);
    rec.remove();
    recSession = null;
  }
}

function closeNotePop() {
  notePopEl?.remove();
  notePopEl = null;
  document.removeEventListener("pointerdown", onNotePopOutside, true);
}

let notePopEl = null;
function onNotePopOutside(e) {
  if (notePopEl && !notePopEl.contains(e.target)) closeNotePop();
}

function distSeg(p, a, b) {
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const wx = p[0] - a[0];
  const wy = p[1] - a[1];
  const c1 = vx * wx + vy * wy;
  if (c1 <= 0) return Math.hypot(wx, wy);
  const c2 = vx * vx + vy * vy;
  if (c2 <= c1) return Math.hypot(p[0] - b[0], p[1] - b[1]);
  const t = c1 / c2;
  return Math.hypot(p[0] - (a[0] + t * vx), p[1] - (a[1] + t * vy));
}

function fmt(s) {
  return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");
}

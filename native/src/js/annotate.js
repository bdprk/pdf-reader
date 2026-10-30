/* PDF 阅读器 · 批注系统
   - 右键长按（默认 280ms）即进入画画：充电环反馈，松开成笔
   - 画笔 / 荧光笔 / 橡皮擦，左键拖拽同样可画（工具激活时）
   - 选区四色高亮（由 search.js 调用）、高亮附笔记
   - 语音笔记：pin + 转写文本 + 录音回放
   - 全部批注存本机 IndexedDB；导出副本时才写入新 PDF
*/

import { $, $$, el, clamp, uid } from "./util.js";
import { icon } from "./icons.js";
import { viewer, onViewer } from "./viewer.js";
import { voice } from "./voice.js";
import * as store from "./store.js";
import { toast, showMenu } from "./ui.js";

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
  _persistTimer: 0,
  /* 由 notes.js 注入的旁注栏钩子：锚点点击 → 打开并定位对应卡片 */
  onPinActivated: null,
  onNotesChanged: null,
  openNotesPanel: null,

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

  /* A03：调度时固定 docId/数据引用，切换文档后旧保存不会写到新文档 */
  _persist() {
    const docId = annot.docId;
    const data = annot.data;
    if (!docId) return;
    clearTimeout(annot._persistTimer);
    annot._persistTimer = setTimeout(() => {
      store.saveAnnots(docId, data).catch((e) => console.warn("save annots failed", e));
    }, 250);
  },

  /** 立即落盘待保存的批注（切文档/退出前调用） */
  flushSave() {
    clearTimeout(annot._persistTimer);
    if (annot.docId) {
      return store.saveAnnots(annot.docId, annot.data).catch((e) => {
        console.warn("flush annots failed", e);
        toast("批注保存失败，请重试", { type: "warn" });
      });
    }
    return Promise.resolve();
  },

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
    // 离屏且没有页面位图时不保留整页批注画布；页面重画后会重新绘制。
    if (!p.renderedKey && !p.renderTask && annot._live?.page !== p.index) {
      canvas.width = 0;
      canvas.height = 0;
      return;
    }
    // A06：本页没有任何批注（也无进行中的笔画）时不分配整页位图
    const hasContent =
      annot.visible &&
      (annot._live?.page === p.index ||
        annot.data.strokes.some((s) => s.page === p.index) ||
        annot.data.highlights.some((h) => h.page === p.index));
    if (!hasContent) {
      if (canvas.width || canvas.height) {
        canvas.width = 0;
        canvas.height = 0;
      }
      canvas.style.width = W + "px";
      canvas.style.height = H + "px";
      annot._renderPins(p);
      return;
    }
    const pixelScale = Math.min(DPR, Math.sqrt(16_000_000 / (W * H)));
    if (canvas.width !== Math.round(W * pixelScale) || canvas.height !== Math.round(H * pixelScale)) {
      canvas.width = Math.round(W * pixelScale);
      canvas.height = Math.round(H * pixelScale);
    }
    canvas.style.width = W + "px";
    canvas.style.height = H + "px";
    const ctx = p.annotCtx;
    ctx.setTransform(pixelScale, 0, 0, pixelScale, 0, 0);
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

  /* A10：页面内只保留小锚点，文字统一放右侧旁注栏（notes.js） */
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
      pin.title = n.text ? n.text.slice(0, 60) : "语音笔记";
      pin.setAttribute("aria-label", `第 ${n.page} 页笔记锚点`);
      pin.innerHTML = n.text ? icon("note", { size: 12 }) : icon("mic", { size: 12 });
      pin.addEventListener("click", (e) => {
        e.stopPropagation();
        annot.onPinActivated?.(n.id);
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
    // 橡皮绝不创建带颜色的笔画，包括右键快捷绘画入口。
    if (annot.tool === "eraser") return false;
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
        if (distSeg([pt.x, pt.y], pts[j], pts[j + 1]) < thresh) hit = true;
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

      if (annot.tool === "eraser" && (e.button === 0 || e.button === 2)) {
        e.preventDefault();
        annot._eraseAt(e.clientX, e.clientY);
        annot._drawing = "erase";
        try { area.setPointerCapture(e.pointerId); } catch { /* 指针已结束 */ }
        return;
      }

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
      } else if (e.button === 0) {
        if (annot.tool === "pen" || annot.tool === "marker" || annot.tool === "eraser") {
          // 已选中画笔 / 荧光笔 / 橡皮擦：左键拖拽即时画 / 擦（保持原行为）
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

  /** A12：高亮必须附到选区所在的页（由调用方显式传入），连续视图多页同露时不得用当前页启发式 */
  addHighlight(rects, colorIdx = 0, text = "", pageIndex = null) {
    const p = viewer.pages[(pageIndex ?? viewer.currentPage) - 1];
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
    annot.onNotesChanged?.();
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

  async _saveVoiceNote({ page, pos, text, blob, mime, highlightId, docId }) {
    const saveId = docId || annot.docId;
    if (highlightId) {
      const h = annot.data.highlights.find((x) => x.id === highlightId);
      if (h) {
        if (blob) {
          const audioId = `${saveId}:${h.id}`;
          await store.putAudio(audioId, blob, mime);
          h.audioId = audioId;
        }
        h.note = text;
        h.t = Date.now();
        annot.redrawPage(viewer.pages[h.page - 1]);
        annot._persist();
        annot.onNotesChanged?.();
        return h;
      }
    }
    const id = uid();
    const audioId = blob ? `${saveId}:${id}` : null;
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
    annot.onNotesChanged?.();
    return note;
  },

  deleteNote(id) {
    const i = annot.data.notes.findIndex((n) => n.id === id);
    if (i < 0) return;
    const [n] = annot.data.notes.splice(i, 1);
    annot._pushUndo({ kind: "note-del", data: n });
    annot.redrawPage(viewer.pages[n.page - 1]);
    annot._persist();
    annot.onNotesChanged?.();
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
    if (tool === "pen" || tool === "marker") annot._lastDrawTool = tool;
    for (const p of viewer.pages) {
      p.annotCanvas.classList.toggle("drawing", tool === "pen" || tool === "marker" || tool === "eraser");
    }
    // 工具盘随工具显隐
    const bar = $("#annot-bar");
    if (bar) bar.hidden = tool === "select" || tool === "eraser";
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
    const eraser = $("#status-eraser");
    if (eraser) {
      const active = annot.tool === "eraser";
      eraser.classList.toggle("active", active);
      eraser.setAttribute("aria-pressed", String(active));
      eraser.title = active ? "橡皮擦已开启，点击恢复选字" : "橡皮擦：擦除手绘批注";
    }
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
    $("#status-eraser")?.addEventListener("click", () => {
      annot.setTool(annot.tool === "eraser" ? "select" : "eraser");
    });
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

/* 录音状态机入口（模块级单例，见文件底部） */
annot.cancelRecording = cancelRecording;
annot.isRecording = isRecording;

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

/* ---------- 录音浮层（A01/A02/A03/A13：单一录音状态机） ---------- */

let recSession = null; // { session, docId, page, pos, highlightId, replaceNoteId, draft }
let recRAF = 0;
let recSeconds = 0;
let recTimer = null;

/** 正在录音/等待保存时为真（供自动隐藏、切文档等逻辑判断） */
function isRecording() {
  return !!recSession;
}

/** 完全清理当前录音会话（不保存）。返回是否清理了会话。 */
function cancelRecording() {
  if (!recSession) return false;
  const { session } = recSession;
  recSession = null;
  cancelAnimationFrame(recRAF);
  clearInterval(recTimer);
  session?.cancel?.();
  $("#recorder")?.remove();
  return true;
}

async function openRecorder({ page, pos, highlightId, replaceNoteId, draft = "" }) {
  // A13：重复启动 → 先完整释放上一会话（麦克风/识别器/RAF/计时器/DOM）
  cancelRecording();
  closeHighlightPopLite();

  const docIdAtStart = annot.docId; // A03：录音期间固定文档

  let session;
  try {
    session = await voice.start({
      lang: "zh-CN",
      onInterim: (fin, it) => setTranscript(fin, it),
      onError: (err) => setRecStatus(err.code === "stt-not-allowed" ? "语音识别权限被拒绝，可停止后手动输入文字" : "语音转写不可用：停止后可手动输入或重试", true),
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
  recSession = { session, docId: docIdAtStart, page, pos, highlightId, replaceNoteId, draft };

  const rec = el("div", "");
  rec.id = "recorder";
  rec.innerHTML = `
    <div class="rec-head">
      <span class="rec-dot"></span>
      <span class="rec-title">语音笔记 · 第 ${page} 页</span>
      <span class="rec-time">00:00</span>
    </div>
    <div class="rec-wave idle">${Array.from({ length: 30 }, () => "<i></i>").join("")}</div>
    <div class="rec-transcript"></div>
    <div class="rec-status"></div>
    <div class="rec-actions">
      <button class="btn ghost sm" data-act="cancel">取消</button>
      <button class="btn primary sm" data-act="done">${icon("check", { size: 14 })}完成笔记</button>
    </div>`;
  if (draft) {
    const d = el("div", "rec-warn");
    d.textContent = `已保留上次的草稿，停止后将自动带入：${draft.slice(0, 80)}${draft.length > 80 ? "…" : ""}`;
    rec.querySelector(".rec-transcript").parentNode.insertBefore(d, rec.querySelector(".rec-transcript"));
  }
  document.body.appendChild(rec);
  rec.addEventListener("pointerdown", (e) => e.stopPropagation());

  const wave = rec.querySelector(".rec-wave");
  const bars = [...rec.querySelectorAll(".rec-wave i")];
  const timeEl = rec.querySelector(".rec-time");
  const transcriptEl = rec.querySelector(".rec-transcript");
  const statusEl = rec.querySelector(".rec-status");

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

  function setRecStatus(msg, warn = false) {
    statusEl.textContent = msg || "";
    statusEl.classList.toggle("warn", warn);
  }

  recSeconds = 0;
  recTimer = setInterval(() => {
    recSeconds++;
    timeEl.textContent = fmt(recSeconds);
  }, 1000);

  const tick = () => {
    if (!recSession || recSession.session !== session) return;
    const levels = session.getLevels(bars.length);
    bars.forEach((b, i) => {
      b.style.height = Math.max(3, levels[i] * 40) + "px";
    });
    const avg = levels.reduce((a, b) => a + b, 0) / levels.length;
    wave.classList.toggle("idle", avg < 0.08);
    recRAF = requestAnimationFrame(tick);
  };
  tick();

  rec.querySelector('[data-act="cancel"]').addEventListener("click", () => {
    session.cancel();
    cancelRecording();
    toast("已取消录音");
  });

  // A02：停止时等待识别终态，再进入确认/编辑步骤（文字是主要成果）
  rec.querySelector('[data-act="done"]').addEventListener("click", async () => {
    const doneBtn = rec.querySelector('[data-act="done"]');
    const cancelBtn = rec.querySelector('[data-act="cancel"]');
    doneBtn.disabled = true;
    cancelBtn.disabled = true;
    setRecStatus("已停止聆听，等待最终识别结果…");
    const { blob, mime, transcript, sttStatus } = await session.stop();
    cancelAnimationFrame(recRAF);
    if (!recSession || recSession.session !== session) return; // 期间被取消/切文档

    // A01：文字是主要成果；未识别出文字绝不提示“完成”
    const headText =
      sttStatus === "ok"
        ? "转写完成，请确认或编辑文字"
        : sttStatus === "no-speech"
        ? "未识别到文字：可手动输入，重试，或仅保存录音"
        : sttStatus === "denied"
        ? "语音识别权限被拒绝：可手动输入文字，或仅保存录音"
        : "语音转写不可用：可手动输入文字、重试，或仅保存录音";
    showConfirmStep({ blob, mime, transcript, sttStatus, headText });
  });

  function showConfirmStep({ blob, mime, transcript, sttStatus, headText }) {
    wave.remove();
    transcriptEl.remove();
    rec.querySelector(".rec-actions").remove();
    setRecStatus(headText, sttStatus !== "ok");

    const ta = el("textarea", "rec-edit");
    ta.value = ((recSession.draft ? recSession.draft + " " : "") + (transcript || "")).trim();
    ta.placeholder = "在此输入或编辑笔记文字…";
    ta.rows = 4;
    statusEl.parentNode.insertBefore(ta, statusEl);

    const actions = el("div", "rec-actions");
    actions.innerHTML = `
      ${blob ? '<button class="btn ghost sm" data-act="audioonly">仅存录音</button>' : ""}
      ${sttStatus !== "ok" ? '<button class="btn ghost sm" data-act="retry">重试识别</button>' : ""}
      <button class="btn ghost sm" data-act="discard">取消</button>
      <button class="btn primary sm" data-act="save">${icon("check", { size: 14 })}保存文字笔记</button>`;
    rec.appendChild(actions);

    actions.querySelector('[data-act="discard"]').addEventListener("click", () => {
      session.cancel();
      cancelRecording();
      toast("已取消，本次内容未保存");
    });
    actions.querySelector('[data-act="audioonly"]')?.addEventListener("click", async () => {
      actions.querySelectorAll("button").forEach((b) => (b.disabled = true));
      await saveNote({ blob, mime, text: "", fromRecording: true });
    });
    actions.querySelector('[data-act="retry"]')?.addEventListener("click", () => {
      const kept = ta.value.trim();
      session.cancel();
      cancelRecording();
      openRecorder({ page, pos, highlightId, replaceNoteId, draft: kept }).then(() =>
        toast("已重新开始识别，原草稿已保留")
      );
    });
    actions.querySelector('[data-act="save"]').addEventListener("click", async () => {
      actions.querySelectorAll("button").forEach((b) => (b.disabled = true));
      const text = ta.value.trim();
      if (!text && !blob) {
        toast("没有可保存的内容：请输入文字", { type: "warn" });
        actions.querySelectorAll("button").forEach((b) => (b.disabled = false));
        return;
      }
      await saveNote({ blob, mime, text });
    });
  }

  async function saveNote({ blob, mime, text, fromRecording = false }) {
    if (annot.docId !== docIdAtStart) {
      // A03：录音期间文档被切换 → 结果不得写入新文档
      session.cancel();
      cancelRecording();
      toast("文档已切换，该笔记未保存", { type: "warn" });
      return;
    }
    try {
      if (replaceNoteId) {
        const note = annot.data.notes.find((n) => n.id === replaceNoteId);
        if (note) {
          if (blob) {
            const audioId = `${docIdAtStart}:${note.id}`;
            await store.putAudio(audioId, blob, mime);
            note.audioId = audioId;
          }
          note.text = text;
          annot.redrawPage(viewer.pages[note.page - 1]);
          annot._persist();
          annot.onNotesChanged?.();
          toast(fromRecording ? "已更新录音（未转写文字）" : "语音笔记已更新", { type: "success" });
        }
      } else {
        await annot._saveVoiceNote({ page, pos, text, blob, mime, highlightId, docId: docIdAtStart });
        toast(
          fromRecording
            ? "已保存录音笔记（未转写文字，可在旁注栏补充）"
            : "文字笔记已保存（Ctrl+Z 可撤销）",
          { type: "success" }
        );
      }
      annot.openNotesPanel?.();
      session.cancel();
      cancelRecording();
    } catch (e) {
      console.error(e);
      toast("保存失败：" + (e.message || "存储不可用"), { type: "warn" });
      rec.querySelector(".rec-actions")?.querySelectorAll("button").forEach((b) => (b.disabled = false));
    }
  }
}

/** 录音卡打开时顺带关闭高亮弹层（元素移除后其外部点击监听自愈） */
function closeHighlightPopLite() {
  $("#hl-pop")?.remove();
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

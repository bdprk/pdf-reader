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
  docName: "",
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
  _indexCache: null,
  /* 由 notes.js 注入的旁注栏钩子：锚点点击 → 打开并定位对应卡片 */
  onPinActivated: null,
  onNotesChanged: null,
  onNoteSaved: null,
  openNotesPanel: null,

  /* ================= 数据 ================= */

  async load(docId) {
    annot.docId = docId;
    annot.data = await store.getAnnots(docId);
    annot.undoStack = [];
    annot._indexCache = null;
  },

  reset() {
    annot.data = { strokes: [], highlights: [], notes: [] };
    annot.docId = null;
    annot.undoStack = [];
    annot._live = null;
    annot._indexCache = null;
  },

  /* A03：调度时固定 docId/数据引用，切换文档后旧保存不会写到新文档 */
  _persist() {
    const docId = annot.docId;
    const data = annot.data;
    if (!docId) return;
    annot._indexCache = null;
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
    annot._persist();
    annot.redrawAll();
  },

  /* ================= 编号（旁注栏 / 锚点 / 导出共用一套） ================= */

  /**
   * 全部“可引用”的批注条目，按阅读顺序编号：先页码，再页内纵向位置。
   * 文字笔记、语音笔记、以及写了笔记/录了音的高亮都参与编号，
   * 这样旁注栏卡片上的 #3 和页面锚点上的 3 是同一个东西，导出时也是同一个编号。
   */
  indexEntries() {
    if (annot._indexCache) return annot._indexCache;
    const rows = [];
    for (const n of annot.data.notes) {
      rows.push({
        kind: "note",
        id: n.id,
        page: n.page,
        x: n.x ?? 0.5,
        y: n.y ?? 0.5,
        t: n.t || 0,
        text: n.text || "",
        quote: "",
        audioId: n.audioId || null,
        ref: n,
      });
    }
    for (const h of annot.data.highlights) {
      // 纯高亮也占编号（它本身就是一条“我划过这里”的记录），但页面上不额外挂锚点
      const r = h.rects?.[0] || { x: 0.5, y: 0.5, w: 0, h: 0 };
      rows.push({
        kind: "hl",
        id: h.id,
        page: h.page,
        x: r.x + r.w,
        y: r.y + r.h / 2,
        t: h.t || 0,
        text: h.note || "",
        quote: h.text || "",
        audioId: h.audioId || null,
        ref: h,
      });
    }
    rows.sort((a, b) => a.page - b.page || a.y - b.y || a.x - b.x || a.t - b.t);
    rows.forEach((r, i) => (r.num = i + 1));
    annot._indexCache = rows;
    return rows;
  },

  numberOf(kind, id) {
    const hit = annot.indexEntries().find((e) => e.kind === kind && e.id === id);
    return hit ? hit.num : 0;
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
    const ctx = p.annotCtx || (p.annotCtx = p.annotCanvas.getContext("2d"));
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

  /* A10：页面内只保留小锚点，文字统一放右侧旁注栏（notes.js）
     锚点上带编号，和旁注栏卡片、导出文件里的编号一致，方便正文里“见 #3”这样引用。 */
  _renderPins(p) {
    const box = p.pins;
    box.innerHTML = "";
    if (!annot.visible) return;
    for (const e of annot.indexEntries()) {
      if (e.page !== p.index) continue;
      // 纯高亮不挂锚点：色块本身已经标出位置，再叠个圆点只会挡住字
      if (!e.text && !e.audioId) continue;
      const pin = el("button", "note-pin" + (e.kind === "hl" ? " hl-pin" : ""));
      pin.style.left = clamp(e.ref.pinX ?? e.x, 0, 1) * 100 + "%";
      pin.style.top = clamp(e.ref.pinY ?? e.y, 0, 1) * 100 + "%";
      pin.style.pointerEvents = "auto";
      pin.dataset.num = e.num;
      const label = e.kind === "hl" ? "高亮笔记" : e.audioId && !e.text ? "语音笔记" : "笔记";
      pin.title = `#${e.num} · 第 ${e.page} 页${label}${e.text ? "：" + e.text.slice(0, 40) : ""}`;
      pin.setAttribute("aria-label", `第 ${e.page} 页 ${label} #${e.num}`);
      pin.innerHTML = `<span class="pin-num">${e.num}</span>`;
      let drag = null, suppressClick = false;
      pin.style.touchAction = "none";
      pin.style.cursor = "grab";
      pin.title += " · 拖动可移动编号，方向键可微调";
      const movePin = (x, y) => {
        e.ref.pinX = clamp(x, 0, 1); e.ref.pinY = clamp(y, 0, 1);
        pin.style.left = e.ref.pinX * 100 + "%"; pin.style.top = e.ref.pinY * 100 + "%";
      };
      pin.addEventListener("pointerdown", ev => {
        if (ev.button !== 0) return;
        ev.stopPropagation();
        drag = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, startX: e.ref.pinX ?? e.x, startY: e.ref.pinY ?? e.y, moved: false };
        pin.setPointerCapture(ev.pointerId);
      });
      pin.addEventListener("pointermove", ev => {
        if (!drag || ev.pointerId !== drag.id) return;
        const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
        if (Math.hypot(dx, dy) < 4 && !drag.moved) return;
        drag.moved = true; const rect = box.getBoundingClientRect();
        movePin(drag.startX + dx / rect.width, drag.startY + dy / rect.height);
      });
      pin.addEventListener("pointerup", ev => {
        if (!drag || ev.pointerId !== drag.id) return;
        if (drag.moved) { suppressClick = true; annot._persist(); }
        drag = null;
      });
      pin.addEventListener("pointercancel", () => { if (drag?.moved) { movePin(drag.startX, drag.startY); } drag = null; });
      pin.addEventListener("keydown", ev => {
        const delta = {ArrowLeft: [-1,0], ArrowRight: [1,0], ArrowUp: [0,-1], ArrowDown: [0,1]}[ev.key];
        if (!delta) return;
        ev.preventDefault(); ev.stopPropagation();
        const step = ev.shiftKey ? 0.05 : 0.01;
        movePin((e.ref.pinX ?? e.x) + delta[0] * step, (e.ref.pinY ?? e.y) + delta[1] * step);
        annot._persist();
      });
      pin.addEventListener("click", (ev) => {
        if (suppressClick) { suppressClick = false; ev.stopPropagation(); return; }
        ev.stopPropagation();
        annot.onPinActivated?.(e.kind, e.id);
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
    for (let i = annot.data.highlights.length - 1; i >= 0; i--) {
      const h = annot.data.highlights[i];
      if (h.page !== p.index) continue;
      const hit = h.rects.some(r => pt.x >= r.x - 5 / W && pt.x <= r.x + r.w + 5 / W && pt.y >= r.y - 5 / H && pt.y <= r.y + r.h + 5 / H);
      if (!hit) continue;
      if (h.note || h.audioId) {
        toast("该高亮有笔记，请点击高亮后选择删除", { type: "warn" });
        continue;
      }
      annot.data.highlights.splice(i, 1);
      annot._pushUndo({ kind: "highlight-del", data: h });
      changed = true;
    }
    if (changed) {
      annot.onNotesChanged?.();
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
    annot._persist();
    annot.redrawPage(p);
    return hl;
  },

  deleteHighlight(id) {
    const i = annot.data.highlights.findIndex((h) => h.id === id);
    if (i < 0) return;
    const [h] = annot.data.highlights.splice(i, 1);
    annot._pushUndo({ kind: "highlight-del", data: h });
    annot._persist();
    annot.redrawPage(viewer.pages[h.page - 1]);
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

  /* ================= 语音 / 文字笔记 ================= */

  /** 计算新笔记的落点：右键位置 > 显式坐标 > 当前视口中部 */
  _noteAnchor(opts = {}) {
    const p = viewer.pages[viewer.currentPage - 1];
    if (!p) return null;
    if (opts.clientX != null) {
      const hit = viewer.pageAtPoint(opts.clientX, opts.clientY) || p;
      const pt = viewer.clientToPage(opts.clientX, opts.clientY, hit.index);
      return { page: hit.index, pos: { x: clamp(pt.x, 0.02, 0.98), y: clamp(pt.y, 0.02, 0.98) } };
    }
    if (opts.x != null) {
      return { page: opts.page || p.index, pos: { x: opts.x, y: opts.y } };
    }
    // 默认落在当前视口中部对应的页内位置（避开浮动工具栏）
    const area = $("#scroll-area");
    const targetY = area.scrollTop + area.clientHeight * 0.45;
    const page = viewer.pages.find((q) => targetY >= q.el.offsetTop && targetY < q.el.offsetTop + q.el.offsetHeight) || p;
    return {
      page: page.index,
      pos: { x: 0.5, y: clamp((targetY - page.el.offsetTop) / page.el.offsetHeight, 0.06, 0.94) },
    };
  },

  /** 文字笔记：完全不碰麦克风，点开就能打字 */
  startTextNote(opts = {}) {
    const anchor = annot._noteAnchor(opts);
    if (!anchor) return;
    openTextNoteEditor({
      page: anchor.page,
      pos: anchor.pos,
      highlightId: opts.highlightId || null,
      notice: opts.notice || "",
    });
  },

  async _saveTextNote({ page, pos, text, highlightId, docId }) {
    const saveId = docId || annot.docId;
    if (highlightId) {
      const h = annot.data.highlights.find((x) => x.id === highlightId);
      if (h) {
        h.note = text;
        h.t = Date.now();
        // 先作废编号缓存再重绘，否则锚点还按旧编号/旧数量画
        annot._persist();
        annot.redrawPage(viewer.pages[h.page - 1]);
        annot.onNotesChanged?.();
        return h;
      }
    }
    const id = uid();
    const note = {
      id,
      page,
      x: pos.x,
      y: pos.y,
      text,
      t: Date.now(),
    };
    annot.data.notes.push(note);
    annot._pushUndo({ kind: "note-add", data: note });
    annot._persist();
    annot.redrawPage(viewer.pages[page - 1]);
    annot.onNotesChanged?.();
    return note;
  },

  deleteNote(id) {
    const i = annot.data.notes.findIndex((n) => n.id === id);
    if (i < 0) return;
    const [n] = annot.data.notes.splice(i, 1);
    annot._pushUndo({ kind: "note-del", data: n });
    annot._persist();
    annot.redrawPage(viewer.pages[n.page - 1]);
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
    annot._persist();
    annot.redrawPage(p);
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
      eraser.title = active ? "橡皮擦已开启，点击恢复选字" : "橡皮擦：擦除画笔和文字高亮";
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
    { icon: "note", label: "在此写文字笔记", key: "M", onClick: () => annot.startTextNote({ clientX: x, clientY: y }) },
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

let noteEditorEl = null;
export function closeTextNoteEditor() {
  if (!noteEditorEl) return;
  document.removeEventListener("pointerdown", noteEditorEl._onOutside, true);
  noteEditorEl.remove();
  noteEditorEl = null;
}
function closeHighlightPopLite() { document.querySelector("#hl-pop")?.remove(); }
function openTextNoteEditor({ page, pos, highlightId = null, notice = "" }) {
  closeTextNoteEditor();
  closeHighlightPopLite();

  const hl = highlightId ? annot.data.highlights.find((h) => h.id === highlightId) : null;
  const card = el("div", "");
  card.id = "note-editor";
  card.innerHTML = `
    <div class="ne-head">
      <span class="ne-badge">${icon("note", { size: 13 })}</span>
      <span class="ne-title"></span>
      <button class="icon-btn sm" data-act="close" title="关闭 (Esc)">${icon("x", { size: 13 })}</button>
    </div>
    ${hl ? '<div class="ne-quote"></div>' : ""}
    ${notice ? '<div class="ne-notice"></div>' : ""}
    <textarea class="ne-text" rows="5" placeholder="直接打字写下你的想法…（Ctrl+Enter 保存，Esc 取消）"></textarea>
    <div class="ne-foot">
      <span class="ne-hint">Ctrl+Enter 保存 · Esc 取消</span>
      <button class="btn ghost sm" data-act="cancel">取消</button>
      <button class="btn primary sm" data-act="save">保存笔记</button>
    </div>`;

  card.querySelector(".ne-title").textContent = `文字笔记 · 第 ${page} 页${hl ? "（附在高亮上）" : ""}`;
  if (hl) {
    const q = card.querySelector(".ne-quote");
    q.textContent = hl.text ? `「${hl.text.slice(0, 100)}${hl.text.length > 100 ? "…" : ""}」` : "（区域高亮）";
  }
  if (notice) card.querySelector(".ne-notice").textContent = notice;

  const ta = card.querySelector(".ne-text");
  ta.value = (hl?.note || "").trim();
  document.body.appendChild(card);

  // 贴到锚点旁边；右边放不下就翻到左侧，再整体夹回视口
  const pg = viewer.pages[page - 1];
  const rect = pg?.el.getBoundingClientRect();
  const w = card.offsetWidth;
  const h = card.offsetHeight;
  const ax = rect ? rect.left + pos.x * rect.width : innerWidth / 2;
  const ay = rect ? rect.top + pos.y * rect.height : innerHeight / 2;
  let x = ax + 18;
  if (x + w > innerWidth - 12) x = ax - w - 18;
  let y = ay - 28;
  x = clamp(x, 12, Math.max(12, innerWidth - w - 12));
  y = clamp(y, 12, Math.max(12, innerHeight - h - 12));
  card.style.left = x + "px";
  card.style.top = y + "px";

  card.addEventListener("pointerdown", (e) => e.stopPropagation());
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);

  const save = async () => {
    const text = ta.value.trim();
    if (!text) {
      toast("写点内容再保存", { type: "warn" });
      ta.focus();
      return;
    }
    card.querySelectorAll("button").forEach((b) => (b.disabled = true));
    try {
      let kind = "note";
      let id = null;
      if (hl) {
        hl.note = text;
        hl.t = Date.now();
        annot.redrawPage(viewer.pages[hl.page - 1]);
        annot._persist();
        annot.onNotesChanged?.();
        kind = "hl";
        id = hl.id;
      } else {
        const note = await annot._saveTextNote({
          page,
          pos,
          text,
          highlightId: null,
          docId: annot.docId,
        });
        id = note?.id || null;
      }
      closeTextNoteEditor();
      annot.openNotesPanel?.();
      annot.onNoteSaved?.(kind, id);
      toast("文字笔记已保存（Ctrl+Z 可撤销）", { type: "success" });
    } catch (e) {
      console.error(e);
      toast("保存失败：" + (e?.message || "存储不可用"), { type: "warn" });
      card.querySelectorAll("button").forEach((b) => (b.disabled = false));
    }
  };

  card.querySelector('[data-act="save"]').addEventListener("click", save);
  card.querySelector('[data-act="cancel"]').addEventListener("click", closeTextNoteEditor);
  card.querySelector('[data-act="close"]').addEventListener("click", closeTextNoteEditor);

  ta.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeTextNoteEditor();
    } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      save();
    }
  });

  // 点到卡片外面就收起（延迟注册，避免被打开它的那一次 pointerdown 立刻关掉）
  const onOutside = (e) => {
    if (noteEditorEl === card && !card.contains(e.target)) closeTextNoteEditor();
  };
  card._onOutside = onOutside;
  setTimeout(() => {
    if (noteEditorEl === card) document.addEventListener("pointerdown", onOutside, true);
  }, 0);

  noteEditorEl = card;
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

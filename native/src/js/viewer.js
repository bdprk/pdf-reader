/* PDF 阅读器 · PDF 渲染引擎
   连续滚动 + 按需渲染 + 文本层（选择/搜索）+ 缩放锚定 + 单页模式
*/

import * as pdfjsLib from "../vendor/pdfjs/pdf.mjs";
import { $, clamp, throttleRAF } from "./util.js";

pdfjsLib.GlobalWorkerOptions.workerSrc = "vendor/pdfjs/pdf.worker.mjs";

const DPR = Math.min(window.devicePixelRatio || 1, 2);
const ZOOM_MIN = 0.2;
const ZOOM_MAX = 4;
const PAGE_GAP = 20;
const PAD_TOP = 24; // 顶栏已停靠为布局行，滚动区不含工具栏高度
const PAD_BOTTOM = 96;
const PAD_X = 28;
const RENDER_BUDGET_BYTES = 96 * 1024 * 1024; // A06：PDF 画布像素总预算（bytes = w*h*4）
const MAX_PAGE_PIXELS = 16_000_000; // A06：单页画布像素上限（超大缩放下降低内部分辨率）

/* ---- 缩略图渲染的有界并发队列（默认 2 路，避免大文档一次性并发渲染过多 → 内存尖峰/卡顿） ---- */
function makeThumbQueue(concurrency = 2) {
  let running = 0;
  const queue = [];
  const pump = () => {
    while (running < concurrency && queue.length) {
      const job = queue.shift();
      running++;
      Promise.resolve()
        .then(job)
        .catch(() => {})
        .finally(() => {
          running--;
          pump();
        });
    }
  };
  return {
    enqueue(job) {
      return new Promise((resolve) => {
        queue.push(() => job().then(resolve, resolve));
        pump();
      });
    },
  };
}
const thumbQueue = makeThumbQueue(2);

/* ---- 事件发射器（模块间解耦） ---- */
const _listeners = { pageChange: [], zoomChange: [], ready: [], annotRedraw: [] };
export function onViewer(name, fn) {
  if (_listeners[name]) _listeners[name].push(fn);
}
function emit(name, ...args) {
  (_listeners[name] || []).forEach((f) => f(...args));
}

function matMul(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

/** 按当前缩放/旋转计算文本项几何（CSS px，相对页面左上角） */
export function layoutTextItems(p, tc) {
  const vp = p.page.getViewport({ scale: viewer.scale, rotation: viewer.rotation });
  const items = [];
  for (const item of tc.items) {
    if (!item.str || !item.str.trim()) continue;
    const tx = matMul(vp.transform, item.transform);
    const fontHeight = Math.hypot(tx[2], tx[3]) || Math.hypot(tx[0], tx[1]) || 10;
    const angle = Math.atan2(tx[1], tx[0]);
    const style = tc.styles[item.fontName] || {};
    items.push({
      str: item.str,
      fontFamily: style.fontFamily || "sans-serif",
      ascent: style.ascent ?? 0.82,
      x: tx[4],
      y: tx[5] - fontHeight * (style.ascent ?? 0.82),
      fontSize: fontHeight,
      w: Math.abs(item.width * viewer.scale),
      h: fontHeight * 1.12,
      angle,
    });
  }
  return items;
}

export const viewer = {
  /* ---- 状态 ---- */
  doc: null,
  pages: [],
  scale: 1,
  zoomMode: "width", // width | page | custom
  zoomValue: 1,
  rotation: 0,
  viewMode: "continuous", // continuous | single
  currentPage: 1,
  totalPages: 0,
  title: "",
  meta: null,
  outline: null,

  _container: null,
  _pagesEl: null,
  _io: null,
  _renderSeq: 0,
  _openGen: 0, // 文档代次：旧文档的异步任务不得影响新文档
  _loadingTask: null,
  _memBytes: 0,
  _renderQueue: new Map(),
  _renderRunning: 0,
  _activePages: new Set(),

  /* ================= 生命周期 ================= */

  async open(bytes) {
    const openGen = ++viewer._openGen;
    // A08：打开新文档前完整结束旧文档生命周期（取消渲染 → 销毁加载任务）
    await viewer.close(false);
    if (openGen !== viewer._openGen) return;

    const loadingTask = pdfjsLib.getDocument({
      data: bytes,
      cMapUrl: "vendor/pdfjs/cmaps/",
      standardFontDataUrl: "vendor/pdfjs/standard_fonts/",
      iccUrl: "vendor/pdfjs/iccs/",
    });
    viewer._loadingTask = loadingTask;
    let doc;
    try {
      doc = await loadingTask.promise;
    } catch (e) {
      if (openGen !== viewer._openGen) return; // 被更新的一次 open 取代：静默退出
      throw e;
    }
    if (openGen !== viewer._openGen) {
      // 期间又有一次 open：放弃本次结果（close 已清理）
      return;
    }
    viewer.doc = doc;
    viewer.totalPages = doc.numPages;

    // 元数据、大纲与页面代理独立获取，避免串行延长打开时间。
    const metadataPromise = doc.getMetadata().catch(() => null);
    const outlinePromise = doc.getOutline().catch(() => null);

    viewer._pagesEl = $("#pages");
    viewer._pagesEl.innerHTML = "";
    viewer.pages = [];

    // 并行取得所有页代理（解析不渲染），缩短首屏可布局时间
    const proxies = await Promise.all(
      Array.from({ length: doc.numPages }, (_, k) => doc.getPage(k + 1).catch(() => null))
    );
    if (openGen !== viewer._openGen) return;
    const [md, outline] = await Promise.all([metadataPromise, outlinePromise]);
    if (openGen !== viewer._openGen) return;
    viewer.meta = md?.info || {};
    viewer.title = md?.info?.Title || "";
    viewer.outline = outline;
    const pageFragment = document.createDocumentFragment();

    for (let i = 1; i <= doc.numPages; i++) {
      const page = proxies[i - 1];
      if (!page) continue;
      const baseVp = page.getViewport({ scale: 1, rotation: viewer.rotation });

      const wrap = document.createElement("div");
      wrap.className = "page";
      wrap.dataset.page = i;
      wrap.style.width = baseVp.width + "px";
      wrap.style.height = baseVp.height + "px";

      const canvas = document.createElement("canvas");
      canvas.className = "page-canvas";
      canvas.width = 0;
      canvas.height = 0;
      const textLayer = document.createElement("div");
      textLayer.className = "text-layer";
      const annotCanvas = document.createElement("canvas");
      annotCanvas.className = "annot-layer";
      annotCanvas.width = 0;
      annotCanvas.height = 0;
      const pins = document.createElement("div");
      pins.className = "note-pins";
      pins.style.cssText = "position:absolute;inset:0;z-index:4;pointer-events:none";

      wrap.append(canvas, textLayer, annotCanvas, pins);
      pageFragment.appendChild(wrap);

      viewer.pages.push({
        index: i,
        page,
        baseVp,
        el: wrap,
        canvas,
        ctx: canvas.getContext("2d", { alpha: false }),
        textLayer,
        annotCanvas,
        annotCtx: annotCanvas.getContext("2d"),
        pins,
        renderedKey: "",
        textContent: null,
        textItems: [],
        renderTask: null,
        renderToken: 0,
        _canvasBytes: 0,
      });
    }

    viewer._pagesEl.appendChild(pageFragment);
    viewer._setupObserver();
    viewer.applyLayout(); // 阅读区可见且有尺寸时才会真正调度渲染（A05）
    emit("ready");
  },

  /** 将已打开的文档和最近页面保留在内存，供切回标签时复用。 */
  async suspend() {
    if (!viewer.doc || !viewer._loadingTask) return null;
    ++viewer._openGen;
    viewer._renderQueue.clear();
    viewer._io?.disconnect();
    viewer._io = null;
    const tasks = viewer.pages.map(p => p.renderTask).filter(Boolean);
    for (const task of tasks) { try { task.cancel(); } catch {} }
    await Promise.allSettled(tasks.map(t => t.promise));
    const area = $("#scroll-area");
    const center = area.scrollTop + area.clientHeight / 2;
    const keep = [...viewer.pages].filter(p => p._canvasBytes).sort((a, b) =>
      Math.abs(a.el.offsetTop + a.el.offsetHeight / 2 - center) -
      Math.abs(b.el.offsetTop + b.el.offsetHeight / 2 - center));
    let retained = 0;
    for (const p of keep) {
      retained += p._canvasBytes;
      if (retained > 48 * 1024 * 1024) viewer._releaseCanvas(p);
    }
    const snapshot = {
      doc: viewer.doc, loadingTask: viewer._loadingTask, pages: viewer.pages,
      totalPages: viewer.totalPages, title: viewer.title, meta: viewer.meta, outline: viewer.outline,
      scale: viewer.scale, zoomMode: viewer.zoomMode, zoomValue: viewer.zoomValue,
      rotation: viewer.rotation, viewMode: viewer.viewMode, currentPage: viewer.currentPage,
      memBytes: viewer._memBytes, scrollTop: area.scrollTop, scrollLeft: area.scrollLeft,
      fragment: document.createDocumentFragment(),
    };
    while (viewer._pagesEl.firstChild) snapshot.fragment.appendChild(viewer._pagesEl.firstChild);
    viewer.doc = null; viewer._loadingTask = null; viewer.pages = [];
    viewer.totalPages = 0; viewer._memBytes = 0;
    return snapshot;
  },

  resume(snapshot) {
    ++viewer._openGen;
    Object.assign(viewer, {
      doc: snapshot.doc, _loadingTask: snapshot.loadingTask, pages: snapshot.pages,
      totalPages: snapshot.totalPages, title: snapshot.title, meta: snapshot.meta, outline: snapshot.outline,
      scale: snapshot.scale, zoomMode: snapshot.zoomMode, zoomValue: snapshot.zoomValue,
      rotation: snapshot.rotation, viewMode: snapshot.viewMode, currentPage: snapshot.currentPage,
      _memBytes: snapshot.memBytes,
    });
    viewer._pagesEl = $("#pages");
    viewer._pagesEl.replaceChildren(snapshot.fragment);
    viewer._setupObserver();
    const area = $("#scroll-area");
    area.scrollTop = snapshot.scrollTop;
    area.scrollLeft = snapshot.scrollLeft;
    viewer._renderVisible();
    emit("ready");
  },

  async disposeSnapshot(snapshot) {
    if (!snapshot) return;
    for (const p of snapshot.pages) {
      p.canvas.width = p.canvas.height = 0;
      p.annotCanvas.width = p.annotCanvas.height = 0;
    }
    snapshot.fragment.replaceChildren();
    try { await snapshot.loadingTask.destroy(); } catch {}
  },

  /** 关闭当前文档：取消渲染任务并销毁 PDF 加载任务（A08） */
  async close(invalidate = true) {
    if (invalidate) ++viewer._openGen;
    viewer._renderQueue.clear();
    const io = viewer._io;
    if (io) {
      io.disconnect();
      viewer._io = null;
    }
    // 等待进行中的渲染退出，避免销毁 worker 时任务悬挂
    const tasks = viewer.pages.map((p) => p.renderTask).filter(Boolean);
    for (const t of tasks) {
      try {
        t.cancel();
      } catch {
        /* 已完成 */
      }
    }
    // 同步摘除旧文档状态，避免等待取消期间覆盖后来打开的新文档。
    const lt = viewer._loadingTask;
    viewer._loadingTask = null;
    viewer.doc = null;
    viewer.pages = [];
    viewer.totalPages = 0;
    viewer.outline = null;
    viewer.meta = null;
    viewer.title = "";
    viewer._memBytes = 0;
    if (viewer._pagesEl) viewer._pagesEl.innerHTML = "";
    await Promise.allSettled(tasks.map((t) => t.promise.catch(() => {})));
    // 本项目 PDF.js 6.4.299：公共销毁入口是 loadingTask.destroy()
    if (lt) {
      try {
        await lt.destroy();
      } catch {
        /* 重复销毁或已销毁 */
      }
    }
  },

  _setupObserver() {
    if (viewer._io) viewer._io.disconnect();
    viewer._io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            const p = viewer.pages[+e.target.dataset.page - 1];
            if (p) viewer._queuePage(p);
          }
        }
      },
      { root: $("#scroll-area"), rootMargin: "600px 0px" }
    );
    viewer.pages.forEach((p) => viewer._io.observe(p.el));
  },

  /* ================= 布局与缩放 ================= */

  get containerWidth() {
    return $("#scroll-area").clientWidth;
  },

  applyLayout() {
    const pad = viewer.viewMode === "continuous" ? PAGE_GAP : 24;
    for (const p of viewer.pages) {
      const w = p.baseVp.width * viewer.scale;
      const h = p.baseVp.height * viewer.scale;
      p.el.style.width = w + "px";
      p.el.style.height = h + "px";
      p.el.style.marginBottom = pad + "px";
      if (viewer.viewMode === "single") {
        p.el.style.display = p.index === viewer.currentPage ? "" : "none";
      } else {
        p.el.style.display = "";
      }
    }
    viewer._renderVisible(true);
  },

  _fitScale(mode) {
    if (!viewer.pages.length) return 1;
    const p = viewer.pages[0];
    const availW = viewer.containerWidth - PAD_X * 2;
    const availH = $("#scroll-area").clientHeight - PAD_TOP - PAD_BOTTOM;
    const pw = p.baseVp.width;
    const ph = p.baseVp.height;
    if (mode === "width") return clamp((availW * 0.82) / pw, ZOOM_MIN, ZOOM_MAX);
    return clamp(Math.min(availW / pw, availH / ph), ZOOM_MIN, ZOOM_MAX);
  },

  /** 设置缩放；anchor = {page, ratio} 保持视口中心所在的页内相对位置 */
  setZoom(mode, value, anchor) {
    let newScale;
    if (mode === "custom") newScale = clamp(value, ZOOM_MIN, ZOOM_MAX);
    else newScale = viewer._fitScale(mode);
    const oldScale = viewer.scale;
    viewer.zoomMode = mode;
    viewer.zoomValue = mode === "custom" ? newScale : viewer._fitScale(mode);
    viewer.scale = newScale;

    if (!anchor && oldScale > 0) {
      const area = $("#scroll-area");
      const center = area.scrollTop + area.clientHeight / 2;
      anchor = viewer._anchorAt(center);
    }
    viewer.applyLayout();
    if (anchor) viewer._scrollToAnchor(anchor);
    emit("zoomChange");
  },

  zoomIn() {
    const v = viewer.zoomMode === "custom" ? viewer.zoomValue : viewer.scale;
    viewer.setZoom("custom", Math.min(ZOOM_MAX, v * 1.25));
  },
  zoomOut() {
    const v = viewer.zoomMode === "custom" ? viewer.zoomValue : viewer.scale;
    viewer.setZoom("custom", Math.max(ZOOM_MIN, v / 1.25));
  },

  _anchorAt(scrollY) {
    for (const p of viewer.pages) {
      const top = p.el.offsetTop;
      const h = p.el.offsetHeight;
      if (scrollY < top + h) {
        return { page: p.index, ratio: clamp((scrollY - top) / h, 0, 1) };
      }
    }
    return { page: 1, ratio: 0 };
  },

  _scrollToAnchor(anchor) {
    const p = viewer.pages[anchor.page - 1];
    if (!p) return;
    const area = $("#scroll-area");
    const y = p.el.offsetTop + p.el.offsetHeight * anchor.ratio - area.clientHeight / 2;
    area.scrollTop = clamp(y, 0, area.scrollHeight);
  },

  zoomLabel() {
    return Math.round(viewer.scale * 100) + "%";
  },

  /* ================= 渲染 ================= */

  _renderVisible(force = false) {
    const area = $("#scroll-area");
    // A05：容器不可测量（隐藏/未布局）时禁止调度渲染
    if (!area || !area.clientWidth || !area.clientHeight) return;
    const top = area.scrollTop - 800;
    const bottom = area.scrollTop + area.clientHeight + 800;
    // 大幅跳转后，尽快释放远离视口的任务，让新位置先渲染。
    for (const p of viewer._activePages) {
      if (p.renderTask && !p._cancelRequested &&
          (p.el.offsetTop + p.el.offsetHeight < top - 800 || p.el.offsetTop > bottom + 800)) {
        p._cancelRequested = true;
        p.renderTask.cancel();
      }
    }
    if (viewer.viewMode === "single") {
      const p = viewer.pages[viewer.currentPage - 1];
      if (p) viewer._queuePage(p);
      return;
    }
    // 连续模式中页面按位置排序，长文档只读取附近页面的布局。
    let lo = 0, hi = viewer.pages.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const el = viewer.pages[mid].el;
      if (el.offsetTop + el.offsetHeight < top) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < viewer.pages.length; i++) {
      const p = viewer.pages[i];
      if (p.el.offsetTop > bottom) break;
      viewer._queuePage(p);
    }
  },

  // Keep visible pages ahead of prefetch work and bound concurrent canvas allocation.
  _queuePage(p) {
    if (!viewer.pages.includes(p)) return;
    const key = `${viewer.scale.toFixed(4)}|${viewer.rotation}`;
    if (p.renderedKey === key && p.canvas.width && p.canvas.height) return;
    if (p.renderTask && p._renderingKey === key && !p._cancelRequested) return;
    viewer._renderQueue.set(p, key);
    viewer._pumpRenderQueue();
  },

  _pumpRenderQueue() {
    const area = $("#scroll-area");
    while (viewer._renderRunning < 2 && viewer._renderQueue.size) {
      const center = area.scrollTop + area.clientHeight / 2;
      for (const p of viewer._renderQueue.keys()) {
        if (!viewer.pages.includes(p)) viewer._renderQueue.delete(p);
      }
      const candidates = [...viewer._renderQueue.keys()].filter(p => !viewer._activePages.has(p));
      if (!candidates.length) return;
      candidates.sort((a, b) => Math.abs(a.el.offsetTop + a.el.offsetHeight / 2 - center) - Math.abs(b.el.offsetTop + b.el.offsetHeight / 2 - center));
      const p = candidates[0];
      viewer._renderQueue.delete(p);
      // Discard stale prefetch work after a large jump.
      if (p.el.offsetTop + p.el.offsetHeight < area.scrollTop - 1000 || p.el.offsetTop > area.scrollTop + area.clientHeight + 1000) continue;
      viewer._renderRunning++;
      viewer._activePages.add(p);
      viewer.renderPage(p).catch(e => console.warn("render queue", e)).finally(() => {
        viewer._activePages.delete(p);
        viewer._renderRunning--;
        viewer._pumpRenderQueue();
      });
    }
  },

  async renderPage(p, force = false) {
    const key = `${viewer.scale.toFixed(4)}|${viewer.rotation}`;
    // A05：页面不可测量（如隐藏容器内、单页模式下 display:none）时不调度
    if (!p.el.offsetWidth || !p.el.offsetHeight) return;

    // A06：超大缩放下限制单页画布像素（CSS 尺寸不变，内部分辨率封顶）
    let renderScale = viewer.scale * DPR;
    const baseArea = p.baseVp.width * p.baseVp.height;
    if (baseArea * renderScale * renderScale > MAX_PAGE_PIXELS) {
      renderScale = Math.sqrt(MAX_PAGE_PIXELS / baseArea);
    }
    const vp = p.page.getViewport({ scale: renderScale, rotation: viewer.rotation });
    // 仅当“记录的 key 一致”且“画布确实已按当前 vp 分辨率画过”才跳过。
    // 否则（如竞态导致 renderedKey 已置位但 canvas 仍是默认 300x150 / 被回收成 0）必须重画，
    // 否则该页会永久显示空白/拉伸的小图。
    if (
      !force &&
      p.renderedKey === key &&
      Math.abs(p.canvas.width - Math.round(vp.width)) <= 1 &&
      Math.abs(p.canvas.height - Math.round(vp.height)) <= 1
    ) {
      return;
    }

    if (p.renderTask && p._renderingKey === key) return;

    // A07：每页任务令牌——旧任务的收尾不得影响新任务状态
    const myToken = ++p.renderToken;

    // A07：取消旧任务并等它真正退出，再复用画布
    if (p.renderTask) {
      const old = p.renderTask;
      try {
        old.cancel();
      } catch {
        /* 已完成 */
      }
      try {
        await old.promise;
      } catch {
        /* RenderingCancelledException */
      }
      if (p.renderToken !== myToken) return; // 期间又有新任务接管
      p.renderTask = null;
    }

    // 必须先按视口尺寸设置画布，再渲染（vp 已在函数开头算好）
    // 调整画布尺寸会清空像素；立即铺白，避免不透明画布显示黑底。
    viewer._memBytes -= p._canvasBytes || 0;
    p._canvasBytes = 0;
    p.renderedKey = "";
    p.canvas.width = vp.width;
    p.canvas.height = vp.height;
    p.ctx.fillStyle = "#fff";
    p.ctx.fillRect(0, 0, p.canvas.width, p.canvas.height);
    p.canvas.style.width = p.baseVp.width * viewer.scale + "px";
    p.canvas.style.height = p.baseVp.height * viewer.scale + "px";
    p.el.classList.add("rendering");
    try {
      const task = p.page.render({
        canvasContext: p.ctx,
        viewport: vp,
        intent: "display",
      });
      p.renderTask = task;
      p._cancelRequested = false;
      p._renderingKey = key;
      await task.promise;
      if (p.renderToken !== myToken) return; // 已被更新的任务取代
      p.renderedKey = key; // A07：只有成功才记为已渲染
      viewer._registerMem(p, vp);
      viewer._evictFar();
    } catch (e) {
      if (e && e.name !== "RenderingCancelledException") {
        console.warn("render page", p.index, e);
      }
      if (p.renderToken !== myToken) return;
    } finally {
      if (p.renderToken === myToken) {
        p.el.classList.remove("rendering");
        p.renderTask = null;
        p._renderingKey = null;
        p._cancelRequested = false;
      }
    }

    viewer._buildTextLayer(p);
    emit("annotRedraw", p);
  },

  /* ================= 内存预算（A06） ================= */

  _registerMem(p, vp) {
    viewer._memBytes -= p._canvasBytes || 0;
    p._canvasBytes = vp.width * vp.height * 4;
    viewer._memBytes += p._canvasBytes;
  },

  _releaseCanvas(p) {
    if (p.renderTask) return; // 渲染中的页不回收
    if (!p._canvasBytes) return;
    p.canvas.width = 0;
    p.canvas.height = 0;
    p.annotCanvas.width = 0;
    p.annotCanvas.height = 0;
    viewer._memBytes -= p._canvasBytes;
    p._canvasBytes = 0;
    p.renderedKey = "";
    p.textLayer.innerHTML = ""; // 离屏页释放文本层 DOM（重渲染时重建）
    // 释放文本内容引用，降低离屏页的常驻内存（重渲染时会按需重建）
    p.textContent = null;
    p.textItems = [];
    if (p.searchLayer) {
      p.searchLayer.innerHTML = "";
      p.searchLayer.remove();
      p.searchLayer = null;
    }
  },

  /** 超预算时从离屏最远的页开始回收位图（可见窗口±一屏内不回收） */
  _evictFar() {
    if (viewer._memBytes <= RENDER_BUDGET_BYTES) return;
    const area = $("#scroll-area");
    if (!area) return;
    const visTop = area.scrollTop - area.clientHeight;
    const visBottom = area.scrollTop + area.clientHeight * 2;
    const cands = viewer.pages
      .filter((p) => p._canvasBytes > 0)
      .map((p) => {
        const t = p.el.offsetTop;
        const b = t + p.el.offsetHeight;
        const d = b < visTop ? visTop - b : t > visBottom ? t - visBottom : 0;
        return { p, d };
      })
      .filter((x) => x.d > 0)
      .sort((a, b) => b.d - a.d);
    for (const { p } of cands) {
      if (viewer._memBytes <= RENDER_BUDGET_BYTES) break;
      viewer._releaseCanvas(p);
    }
  },

  _buildTextLayer(p) {
    // 文本内容缓存（跨缩放复用 promise）
    if (!p.textContent) {
      p.textContent = p.page.getTextContent();
    }
    const token = p.renderToken;
    Promise.resolve(p.textContent).then((tc) => {
      if (!tc || p.renderToken !== token || !viewer.pages.includes(p)) return;
      const layer = p.textLayer;
      layer.innerHTML = "";
      const items = layoutTextItems(p, tc);
      const frag = document.createDocumentFragment();
      for (const it of items) {
        const span = document.createElement("span");
        span.textContent = it.str;
        span.style.left = it.x + "px";
        span.style.top = it.y + "px";
        span.style.fontSize = it.fontSize + "px";
        span.style.fontFamily = it.fontFamily;
        if (Math.abs(it.angle) > 0.01) span.style.transform = `rotate(${it.angle}rad)`;
        frag.appendChild(span);
      }
      layer.appendChild(frag);
      p.textItems = items;
      emit("annotRedraw", p);
    });
  },

  /* ================= 导航 ================= */

  goToPage(n, smooth = true) {
    const idx = clamp(Math.round(n), 1, viewer.totalPages);
    const p = viewer.pages[idx - 1];
    if (!p) return;
    if (viewer.viewMode === "single" && idx !== viewer.currentPage) {
      viewer.currentPage = idx;
      viewer.applyLayout();
    }
    const area = $("#scroll-area");
    const target = p.el.offsetTop;
    if (smooth && "scrollBehavior" in document.documentElement.style) {
      area.scrollTo({ top: target, behavior: "smooth" });
    } else {
      area.scrollTop = target;
      // 瞬时跳转同样兜底调度一次，避免目标页漏画
      viewer._renderVisible(true);
      requestAnimationFrame(() => viewer._renderVisible(true));
    }
    viewer._updateCurrentPage();
  },

  nextPage() {
    viewer.goToPage(viewer.currentPage + 1);
  },
  prevPage() {
    viewer.goToPage(viewer.currentPage - 1);
  },

  _updateCurrentPage() {
    const area = $("#scroll-area");
    if (!viewer.pages.length) return;
    const mid = area.scrollTop + area.clientHeight * 0.32;
    let cur = viewer.currentPage;
    if (viewer.viewMode !== "single") {
      let lo = 0, hi = viewer.pages.length;
      while (lo < hi) {
        const i = (lo + hi) >>> 1;
        if (viewer.pages[i].el.offsetTop <= mid) lo = i + 1;
        else hi = i;
      }
      cur = viewer.pages[Math.max(0, lo - 1)].index;
    }
    if (cur !== viewer.currentPage) {
      viewer.currentPage = cur;
      emit("pageChange", cur); // A15：同页不再重复发射
    }
  },

  /** 当前页内阅读比例（0..1），用于会话保存 */
  currentRatio() {
    const p = viewer.pages[viewer.currentPage - 1];
    const area = $("#scroll-area");
    if (!p || p.el.offsetHeight === 0) return 0;
    return clamp((area.scrollTop - p.el.offsetTop) / p.el.offsetHeight, 0, 1);
  },

  /** 恢复到指定页与页内比例 */
  restorePosition(page, ratio = 0) {
    const p = viewer.pages[page - 1];
    if (!p) return;
    requestAnimationFrame(() => {
      const area = $("#scroll-area");
      area.scrollTop = p.el.offsetTop + p.el.offsetHeight * ratio;
      viewer._updateCurrentPage();
      // 直接赋值 scrollTop 只触发一次滚动事件，且可能被 throttleRAF 合并吞掉；
      // 这里兜底主动按新位置调度一次渲染，确保目标带内的页不会漏画。
      viewer._renderVisible(true);
      requestAnimationFrame(() => viewer._renderVisible(true));
    });
  },

  /* ================= 工具 ================= */

  getPageEl(i) {
    return viewer.pages[i - 1]?.el;
  },

  /** 页面内坐标 → 页面比例坐标（0..1 可越界） */
  clientToPage(clientX, clientY, pageIndex) {
    const p = viewer.pages[pageIndex - 1];
    const r = p.el.getBoundingClientRect();
    return {
      x: (clientX - r.left) / r.width,
      y: (clientY - r.top) / r.height,
      pageIndex,
    };
  },

  pageAtPoint(clientX, clientY) {
    for (const p of viewer.pages) {
      const r = p.el.getBoundingClientRect();
      if (clientY >= r.top && clientY <= r.bottom && clientX >= r.left && clientX <= r.right) {
        return p;
      }
    }
    return null;
  },

  rotate(step = 90) {
    viewer.rotation = (viewer.rotation + step) % 360;
    // 重建基础视口（90/270 时宽高互换）
    for (const p of viewer.pages) {
      p.baseVp = p.page.getViewport({ scale: 1, rotation: viewer.rotation });
      p.renderedKey = "";
      p.textContent = null;
    }
    viewer.applyLayout();
    viewer._renderVisible(true);
  },

  setViewMode(mode) {
    viewer.viewMode = mode;
    viewer.applyLayout();
  },

  setInvert(on) {
    for (const p of viewer.pages) {
      p.canvas.classList.toggle("inverted", on);
    }
  },

  /** 缩略图渲染（小 canvas），经有界并发队列避免大文档一次性并发渲染过多 */
  async renderThumb(p, targetCanvas, width = 72) {
    await thumbQueue.enqueue(async () => {
      // 入队后可能已切文档/页面被回收，安全退出
      if (!viewer.pages.includes(p)) return;
      const vp = p.page.getViewport({ scale: width / p.baseVp.width, rotation: viewer.rotation });
      targetCanvas.width = vp.width;
      targetCanvas.height = vp.height;
      try {
        await p.page.render({
          canvasContext: targetCanvas.getContext("2d"),
          viewport: vp,
          intent: "thumbnail",
        }).promise;
      } catch {
        /* 已取消或渲染失败：忽略 */
      }
    });
  },

  init() {
    viewer._container = $("#scroll-area");
    const onScroll = throttleRAF(() => {
      viewer._renderVisible();
      viewer._updateCurrentPage();
    });
    $("#scroll-area").addEventListener("scroll", onScroll, { passive: true });
    let rsz;
    addEventListener("resize", () => {
      clearTimeout(rsz);
      rsz = setTimeout(() => {
        if (viewer.zoomMode !== "custom") viewer.setZoom(viewer.zoomMode);
      }, 180);
    });
  },
};

/* PDF 阅读器 · PDF 渲染引擎
   连续滚动 + 分层渲染（滚动中低清预览 / 停下补高清）+ 文本层（选择/搜索）
   + 缩放锚定 + 单页模式
*/

import * as pdfjsLib from "../vendor/pdfjs/pdf.mjs";
import { $, clamp, throttleRAF, mark } from "./util.js";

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

/* A16：分层渲染 —— 滚动中只画低清预览，停手后再补高清，杜绝“滑快了黑屏/掉帧” */
const PREVIEW_K = 0.36; // 预览图分辨率相对高清图的比例（0.36² ≈ 13% 像素）
const PREVIEW_MAX_PIXELS = 2_400_000; // 预览图单页像素上限
const IDLE_MS = 140; // 停手多久后开始补高清
const MAX_CONCURRENT = 3; // 并发渲染页数
const BAND_SCREENS = 1.6; // 预取带：视口上下各 1.6 屏
const OPEN_BATCH = 48; // 打开文档时每批建立的页面代理数（首批更快可见）
const TEXT_CHUNK = 160; // 文本层每片 span 数
// Ctrl+滚轮 缩放灵敏度：WebView2/Chrome 一格滚轮 deltaY≈100，
// exp(100*0.0011) ≈ 1.116，即一格约 12%（与浏览器/SumatraPDF 的手感接近）
const WHEEL_ZOOM_K = 0.0011;
const STALE_OK = [0.55, 1.7]; // 旧比例位图可直接当预览用的倍率区间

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

/* ---- 离屏画布池：复用 canvas 元素，像素在归还时释放 ---- */
const SCRATCH_MAX = 4; // 与 MAX_CONCURRENT 同量级，滚动时够用又不会常驻太多位图
const _scratchPool = [];
function acquireScratch(w, h) {
  const c = _scratchPool.pop() || document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}
function releaseScratch(c) {
  // 置 0 释放像素（Chromium 会回收 backing store），元素本身留着复用
  c.width = 0;
  c.height = 0;
  if (_scratchPool.length < SCRATCH_MAX) _scratchPool.push(c);
}

/* ---- 让出主线程（宏任务，浏览器有机会绘制一帧） ---- */
const _yieldChannel = typeof MessageChannel === "function" ? new MessageChannel() : null;
const _yieldWaiters = [];
if (_yieldChannel) {
  _yieldChannel.port1.onmessage = () => {
    const r = _yieldWaiters.shift();
    if (r) r();
  };
}
function yieldTask() {
  if (!_yieldChannel) return new Promise((r) => setTimeout(r, 0));
  return new Promise((r) => {
    _yieldWaiters.push(r);
    _yieldChannel.port2.postMessage(0);
  });
}

/* ---- 空闲回调（文本层分片构建用） ---- */
function onIdle(fn) {
  if (typeof requestIdleCallback === "function") return requestIdleCallback(fn, { timeout: 500 });
  return setTimeout(() => fn({ timeRemaining: () => 8 }), 24);
}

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

  /* A16：几何缓存与调度状态 */
  _geom: null, // { tops, hs, padTop, total }
  _lastScrollAt: 0,
  _idleTimer: 0,
  _zoomRaf: 0,
  _zoomTarget: null,
  _zoomAnchorY: null,
  _opened: false, // 文档是否已完整建立所有页面（分批建页期间为 false）
  _eagerPreview: false, // 首屏/停手前的“先低清后高清”阶段
  _scrollDir: 0, // 最近一次滚动的方向（+1 向下 / -1 向上），用于把预取让给“前面”的页
  _lastTop: 0,
  _hold: null, // 切换文档时保留旧页的浮层（消除白屏）
  _holdTimer: 0,

  /* ================= 生命周期 ================= */

  async open(bytes) {
    const openGen = ++viewer._openGen;
    // A08：打开新文档前完整结束旧文档生命周期（取消渲染 → 后台销毁旧 worker）
    mark("open:start");
    viewer._holdFrame(); // 旧页先留在屏幕上，新文档首帧出来再撤（消除切换白屏）
    await viewer.close(false);
    if (openGen !== viewer._openGen) return;
    mark("open:closed");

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
    mark("open:parsed");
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
    viewer._geom = null;
    viewer.currentPage = 1;
    viewer._opened = false;
    /* A16：打开阶段先出低清（约 1/3 的时间），全文档建好后停手再补高清 */
    viewer._eagerPreview = true;

    /* A16：分块建立页面（首批先可见可读），而不是一次性等 797 个代理
       → 首屏出图更早，剩下的页面在后台批次里补齐，进度条也不卡。 */
    for (let base = 1; base <= doc.numPages; base += OPEN_BATCH) {
      const end = Math.min(doc.numPages, base + OPEN_BATCH - 1);
      const proxies = await Promise.all(
        Array.from({ length: end - base + 1 }, (_, k) => doc.getPage(base + k).catch(() => null))
      );
      if (openGen !== viewer._openGen) return;
      if (base === 1) mark("open:batch1:getPage");

      const frag = document.createDocumentFragment();
      for (let i = 0; i < proxies.length; i++) {
        const page = proxies[i];
        if (!page) continue;
        const index = base + i;
        const baseVp = page.getViewport({ scale: 1, rotation: viewer.rotation });

        const wrap = document.createElement("div");
        wrap.className = "page";
        wrap.dataset.page = index;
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
        frag.appendChild(wrap);

        viewer.pages.push({
          index,
          page,
          baseVp,
          el: wrap,
          canvas,
          // 2D 上下文按需创建：800 页的文档一次性建 1600 个上下文（页 + 批注层）
          // 既慢又占内存，而绝大多数页在本次会话里根本不会被画到。
          // alpha:true → 画布被 resize/清空时露出的是白色页底，而不是黑底
          ctx: null,
          textLayer,
          annotCanvas,
          annotCtx: null,
          pins,
          renderedKey: "",
          _bmpScale: 0, // 当前位图对应的 viewer.scale（用于判断能否当预览用）
          _failKey: "",
          textContent: null,
          textItems: [],
          renderTask: null,
          renderToken: 0,
          _canvasBytes: 0,
        });
      }

      viewer._pagesEl.appendChild(frag);
      // 新页先按当前缩放摆好位置，再刷新几何缓存
      for (let i = viewer.pages.length - proxies.filter(Boolean).length; i < viewer.pages.length; i++) {
        if (viewer.pages[i]) viewer._sizes(viewer.pages[i]);
      }
      viewer._rebuildGeometry();

      if (base === 1) {
        // 首批就绪即对外宣告，让首屏尽快可用；余下页面紧接着分批补齐
        mark("open:batch1:dom");
        viewer._schedule(true);
        emit("ready");
      } else {
        viewer._schedule();
      }
      if (end >= doc.numPages) break;
      await yieldTask(); // 让浏览器有机会绘制，首批位图能先显示出来
      if (openGen !== viewer._openGen) return;
    }

    mark("open:batches:done");
    const [md, outline] = await Promise.all([metadataPromise, outlinePromise]);
    if (openGen !== viewer._openGen) return;
    mark("open:meta+outline");
    viewer.meta = md?.info || {};
    viewer.title = md?.info?.Title || "";
    viewer.outline = outline;

    viewer.applyLayout(); // 阅读区可见且有尺寸时才会真正调度渲染（A05）
    viewer._opened = true;
    mark("open:layout");
    emit("ready");
  },

  /** 将已打开的文档和最近页面保留在内存，供切回标签时复用。 */
  async suspend() {
    if (!viewer.doc || !viewer._loadingTask) return null;
    viewer._holdFrame(); // 页面 DOM 还没摘走：先给最后一眼留个影（切文档/切标签都不白屏）
    ++viewer._openGen;
    viewer._renderQueue.clear();
    viewer._io?.disconnect();
    viewer._io = null;
    clearTimeout(viewer._idleTimer);
    viewer._idleTimer = 0;
    const tasks = viewer.pages.map((p) => p.renderTask).filter(Boolean);
    for (const task of tasks) {
      try {
        task.cancel();
      } catch {}
    }
    /* A16：不再等待取消落地 —— 先把所有页的渲染令牌作废（在途任务恢复后立即作废返回，
       不会写回已移出文档的画布），切换文档的等待时间从上百毫秒降到 0。 */
    for (const p of viewer.pages) p.renderToken++;
    viewer._renderRunning = 0;
    viewer._activePages.clear();
    const area = $("#scroll-area");
    const center = area.scrollTop + area.clientHeight / 2;
    const keep = [...viewer.pages]
      .filter((p) => p._canvasBytes)
      .sort((a, b) => {
        const da = Math.abs(viewer._top(a.index - 1) + viewer._h(a.index - 1) / 2 - center);
        const db = Math.abs(viewer._top(b.index - 1) + viewer._h(b.index - 1) / 2 - center);
        return da - db;
      });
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
    viewer.totalPages = 0; viewer._memBytes = 0; viewer._geom = null;
    viewer._opened = false;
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
    viewer._renderRunning = 0;
    viewer._activePages.clear();
    viewer._opened = true;
    const area = $("#scroll-area");
    area.scrollTop = snapshot.scrollTop;
    area.scrollLeft = snapshot.scrollLeft;
    viewer._rebuildGeometry();
    viewer._schedule(true);
    viewer._releaseHold(); // 快照页面已经回到 DOM 上（同帧可见），撤掉浮层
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

  /** 关闭当前文档：取消渲染任务并在后台销毁 PDF 加载任务（A08/A16） */
  async close(invalidate = true) {
    if (invalidate) {
      ++viewer._openGen;
      viewer._releaseHold(); // 主动关文档（回首页）时不该留着旧页浮层
    }
    viewer._renderQueue.clear();
    clearTimeout(viewer._idleTimer);
    viewer._idleTimer = 0;
    if (viewer._zoomRaf) {
      cancelAnimationFrame(viewer._zoomRaf);
      viewer._zoomRaf = 0;
      viewer._zoomTarget = null;
      viewer._zoomAnchorY = null;
    }
    const io = viewer._io;
    if (io) {
      io.disconnect();
      viewer._io = null;
    }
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
    viewer.currentPage = 1;
    viewer._memBytes = 0;
    viewer._geom = null;
    viewer._opened = false;
    viewer._eagerPreview = false;
    viewer._renderRunning = 0;
    viewer._activePages.clear();
    if (viewer._pagesEl) viewer._pagesEl.innerHTML = "";
    /* A16：销毁旧加载任务（连带 worker）放到后台，不再阻塞下一份文档打开。
       在途渲染任务会以 RenderingCancelledException / 销毁错误结束，已被逐页捕获。 */
    if (lt) Promise.resolve().then(() => lt.destroy()).catch(() => {});
  },

  _setupObserver() {
    /* A16：渲染调度改为「几何缓存 + 滚动事件」驱动，不再依赖 IntersectionObserver。
       保留空实现，避免外部调用点报错。 */
  },

  /**
   * 切换文档时把「当前可见页」拍成一张浮层，压在新文档上面，
   * 直到新文档首帧画出再撤掉 —— 切换过程不再露出一片空白。
   * 借鉴 SumatraPDF：宁可显示上一张图，也不要白屏/黑屏。
   */
  _holdFrame() {
    const area = $("#scroll-area");
    const reader = $("#reader");
    if (!area || !reader || !viewer.pages.length) return;
    const vh = area.clientHeight;
    if (!vh) return;
    const st = area.scrollTop;
    let src = null;
    for (const p of viewer.pages) {
      if (!p.canvas?.width || !p.el.isConnected) continue;
      const top = p.el.offsetTop - st;
      if (top + p.el.offsetHeight <= 4 || top >= vh - 4) continue;
      src = p; // 视口里第一张有内容的页
      break;
    }
    if (!src) return;
    const c = document.createElement("canvas");
    c.width = src.canvas.width;
    c.height = src.canvas.height;
    try {
      c.getContext("2d").drawImage(src.canvas, 0, 0);
    } catch {
      return; // 画布被污染/已回收：算了，不冒这个险
    }
    // 用屏幕坐标算位置：只看这一帧里"那页当时在哪儿"，
    // 不受 offsetParent / 顶栏 / 内边距的影响
    const pr = src.el.getBoundingClientRect();
    const ar = area.getBoundingClientRect();
    const rr = reader.getBoundingClientRect();
    c.style.cssText =
      `position:absolute;left:${Math.round(pr.left - ar.left)}px;top:${Math.round(pr.top - ar.top)}px;` +
      `width:${Math.round(pr.width)}px;height:${Math.round(pr.height)}px;border-radius:3px;` +
      "box-shadow:var(--page-shadow)";
    // 反色/夜间模式下可见画布是 CSS filter 出来的，拷贝出来的这张要跟着加
    if (src.canvas.classList.contains("inverted")) c.style.filter = "invert(1) hue-rotate(180deg)";
    const holder = document.createElement("div");
    holder.className = "hold-frame";
    holder.style.cssText =
      `position:absolute;left:${Math.round(ar.left - rr.left)}px;top:${Math.round(ar.top - rr.top)}px;` +
      `width:${Math.round(ar.width)}px;height:${Math.round(ar.height)}px;` +
      "overflow:hidden;pointer-events:none;z-index:3";
    holder.appendChild(c);
    viewer._releaseHold(); // 新的一张拍好了，才替换旧的（拍不到就保持不动，别把原来的撤了）
    reader.appendChild(holder);
    viewer._hold = holder;
    viewer._holdTimer = setTimeout(viewer._releaseHold, 2500); // 保险：无论如何 2.5s 后必撤
  },

  _releaseHold() {
    clearTimeout(viewer._holdTimer);
    viewer._holdTimer = 0;
    if (!viewer._hold) return;
    viewer._hold.remove();
    viewer._hold = null;
  },

  /* ================= 布局与缩放 ================= */

  get containerWidth() {
    return $("#scroll-area").clientWidth;
  },

  /** 当前缩放/旋转下的页内尺寸（CSS px） */
  _hw(p) {
    return { w: p.baseVp.width * viewer.scale, h: p.baseVp.height * viewer.scale };
  },

  _sizes(p) {
    const { w, h } = viewer._hw(p);
    const pad = viewer.viewMode === "continuous" ? PAGE_GAP : 24;
    p.el.style.width = w + "px";
    p.el.style.height = h + "px";
    p.el.style.marginBottom = pad + "px";
    p.el.style.display = viewer.viewMode === "single" && p.index !== viewer.currentPage ? "none" : "";
    // 已有位图时同步拉伸到新的页面尺寸：缩放瞬间它就是“低清预览”，不会留白
    if (p.canvas.width && p.canvas.height) {
      p.canvas.style.width = w + "px";
      p.canvas.style.height = h + "px";
    }
  },

  /**
   * A16：一次性测量 + 算术推算页面几何。
   * 之后滚动热路径（调度、页码、锚点、回收）全部走数组，不再反复读 offsetTop 触发强制布局。
   */
  _rebuildGeometry() {
    const n = viewer.pages.length;
    const tops = new Float64Array(n);
    const hs = new Float64Array(n);
    const pad = viewer.viewMode === "continuous" ? PAGE_GAP : 24;
    // 单页模式下未被显示的页 offsetHeight 为 0，因此取第一个“有尺寸”的页作基准
    let padTop = 0;
    for (const p of viewer.pages) {
      if (p.el.offsetHeight) {
        padTop = p.el.offsetTop;
        break;
      }
    }
    let y = padTop;
    for (let i = 0; i < n; i++) {
      const h = viewer.pages[i].baseVp.height * viewer.scale;
      tops[i] = y;
      hs[i] = h;
      y += h + pad;
    }
    viewer._geom = { tops, hs, padTop, total: y, n };
  },

  /** 第 i 页（0 基）在滚动内容中的顶边 */
  _top(i) {
    const g = viewer._geom;
    if (!g || i < 0 || i >= g.n) return 0;
    if (viewer.viewMode === "single") return g.padTop;
    return g.tops[i];
  },

  /** 第 i 页（0 基）的高度 */
  _h(i) {
    const p = viewer.pages[i];
    if (!p) return 0;
    return p.baseVp.height * viewer.scale;
  },

  /** 与 [top,bot] 相交的页索引区间（0 基，闭区间） */
  _rangeIn(top, bot) {
    const g = viewer._geom;
    const n = viewer.pages.length;
    if (!g || !n || !g.n) return [0, -1];
    if (viewer.viewMode === "single") {
      const i = clamp(viewer.currentPage - 1, 0, n - 1);
      return [i, i];
    }
    let lo = 0, hi = g.n - 1, first = g.n;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (g.tops[mid] + g.hs[mid] > top) {
        first = mid;
        hi = mid - 1;
      } else lo = mid + 1;
    }
    let last = first - 1;
    lo = first;
    hi = g.n - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (g.tops[mid] < bot) {
        last = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return [first, Math.max(first - 1, last)];
  },

  /** 内容坐标 y 落在第几页（0 基） */
  _indexAt(y) {
    const g = viewer._geom;
    if (!g || !g.n) return 0;
    let lo = 0, hi = g.n - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (g.tops[mid] <= y) {
        ans = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return ans;
  },

  applyLayout(schedule = true) {
    for (const p of viewer.pages) {
      viewer._sizes(p);
      p._failKey = ""; // 布局变化后允许重试（例如从隐藏容器里出来）
    }
    viewer._rebuildGeometry();
    if (schedule) viewer._schedule(true);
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

  /** 设置缩放；anchor = {page, ratio, offsetY?} 保持锚点所在内容不跑掉 */
  setZoom(mode, value, anchor) {
    const oldScale = viewer.scale;
    let newScale;
    if (mode === "custom") newScale = clamp(value, ZOOM_MIN, ZOOM_MAX);
    else newScale = viewer._fitScale(mode);
    if (!(newScale > 0)) return;

    if (!anchor && oldScale > 0 && viewer.pages.length) {
      const area = $("#scroll-area");
      anchor = viewer._anchorAt(area.scrollTop + area.clientHeight / 2);
    }
    viewer.zoomMode = mode;
    viewer.zoomValue = newScale;
    viewer.scale = newScale;
    if (anchor && !anchor.offsetY) anchor.offsetY = $("#scroll-area").clientHeight / 2;
    viewer.applyLayout(false);
    if (anchor) viewer._scrollToAnchor(anchor);
    viewer._schedule(true);
    emit("zoomChange");
  },

  /**
   * A16：Ctrl+滚轮 —— 以光标位置为锚点缩放（光标下的内容在缩放前后保持不动）。
   * 连续滚轮的多个事件合并到同一帧处理，避免每来一个事件就全量重排一次。
   */
  zoomAt(factor, clientY) {
    if (!viewer.pages.length) return;
    if (!(factor > 0) || factor === 1) return;
    const area = $("#scroll-area");
    const base = viewer._zoomTarget == null ? viewer.scale : viewer._zoomTarget;
    const next = clamp(base * factor, ZOOM_MIN, ZOOM_MAX);
    if (next === base) return; // 已到边界
    viewer._zoomTarget = next;
    if (clientY != null) viewer._zoomAnchorY = clientY;
    if (viewer._zoomRaf) return;
    viewer._zoomRaf = requestAnimationFrame(() => {
      viewer._zoomRaf = 0;
      const target = viewer._zoomTarget;
      const anchorY = viewer._zoomAnchorY;
      viewer._zoomTarget = null;
      viewer._zoomAnchorY = null;
      if (target == null || Math.abs(target - viewer.scale) < 0.0005) return;
      const yInArea = clamp((anchorY ?? area.getBoundingClientRect().top + area.clientHeight / 2) - area.getBoundingClientRect().top, 0, area.clientHeight);
      const anchor = viewer._anchorAt(area.scrollTop + yInArea);
      anchor.offsetY = yInArea;
      viewer.zoomMode = "custom";
      viewer.zoomValue = target;
      viewer.scale = target;
      viewer.applyLayout(false);
      viewer._scrollToAnchor(anchor);
      viewer._schedule(true);
      emit("zoomChange");
    });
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
    const i = viewer._indexAt(scrollY);
    const p = viewer.pages[i];
    if (!p) return { page: 1, ratio: 0 };
    const top = viewer._top(i);
    const h = viewer._h(i) || 1;
    return { page: p.index, ratio: clamp((scrollY - top) / h, 0, 1) };
  },

  _scrollToAnchor(anchor) {
    const i = anchor.page - 1;
    if (!viewer.pages[i]) return;
    const area = $("#scroll-area");
    const h = viewer._h(i) || 0;
    const off = anchor.offsetY != null ? anchor.offsetY : area.clientHeight / 2;
    const y = viewer._top(i) + h * anchor.ratio - off;
    area.scrollTop = clamp(y, 0, area.scrollHeight);
  },

  zoomLabel() {
    return Math.round(viewer.scale * 100) + "%";
  },

  /* ================= 渲染调度（A16） ================= */

  _key() {
    return `${viewer.scale.toFixed(4)}|${viewer.rotation}`;
  },

  _scrolling() {
    return performance.now() - (viewer._lastScrollAt || 0) < IDLE_MS;
  },

  /**
   * 停手计时器：到点即视为“用户已经停下”，把低清阶段让位给高清补画。
   * 同一时刻只允许存在一个，避免滚动时反复重置导致高清永远不来。
   */
  _armIdle(delay = IDLE_MS) {
    if (viewer._idleTimer) return;
    viewer._idleTimer = setTimeout(() => {
      viewer._idleTimer = 0;
      viewer._eagerPreview = false; // 低清阶段结束：之后直接出高清
      viewer._schedule();
    }, delay);
  },

  /** 兼容旧调用点：等价于“重新评估需要渲染哪些页” */
  _renderVisible() {
    viewer._schedule();
  },

  _schedule() {
    viewer._pump();
  },

  /** 旧接口：把某页排进队列（保留给外部调用），实际直接交给调度器 */
  _queuePage(p) {
    if (viewer.pages.includes(p)) viewer._pump();
  },

  _pumpRenderQueue() {
    viewer._pump();
  },

  /**
   * 调度器：按“离视口中心远近”挑下一页。
   * 滚动中只做低清预览；停手 IDLE_MS 之后才补高清。
   */
  _nextJob() {
    const area = $("#scroll-area");
    const g = viewer._geom;
    if (!area || !g || !g.n) return null;
    if (!area.clientWidth || !area.clientHeight) return null;
    const st = area.scrollTop;
    const vh = area.clientHeight;
    const key = viewer._key();
    const scrolling = viewer._scrolling();
    const mode = scrolling || viewer._eagerPreview ? "preview" : "full";
    const center = st + vh / 2;

    const [i0, i1] = viewer._rangeIn(st - vh * BAND_SCREENS, st + vh * (1 + BAND_SCREENS));
    let best = null;
    for (let i = i0; i <= i1; i++) {
      const p = viewer.pages[i];
      if (!p || viewer._activePages.has(p)) continue;
      if (p._failKey === key) continue;
      if (p.renderedKey === key && p.canvas.width) continue; // 已是当前比例的高清图
      if (mode === "preview" && !viewer._needsPreview(p)) continue; // 已有可用的低清/旧比例图
      const top = viewer._top(i);
      const h = viewer._h(i);
      const inView = top + h > st && top < st + vh;
      // 顺着滚动方向的那一侧优先：快速下滑时“下面那屏”比“上面那屏”更值得先画
      const dir = viewer._scrollDir;
      const ahead = dir > 0 ? top - st : dir < 0 ? st - (top + h) : -1;
      const pri =
        (inView ? 0 : 1e10) + Math.abs(top + h / 2 - center) - (ahead > 0 ? vh * 0.5 : 0);
      if (!best || pri < best.pri) best = { p, mode, pri };
    }
    return best;
  },

  /** 页面上现有的位图能否直接当预览用（旧比例的位图在缩放后也算预览） */
  _needsPreview(p) {
    if (!p.canvas.width || !p._bmpScale) return true;
    const r = viewer.scale / p._bmpScale;
    return !(r > STALE_OK[0] && r < STALE_OK[1]);
  },

  _pump() {
    if (viewer._renderRunning >= MAX_CONCURRENT) return;
    while (viewer._renderRunning < MAX_CONCURRENT) {
      const job = viewer._nextJob();
      if (!job) return;
      viewer._renderRunning++;
      viewer._activePages.add(job.p);
      viewer
        ._render(job.p, job.mode)
        .catch((e) => console.warn("render queue", e))
        .finally(() => {
          viewer._activePages.delete(job.p);
          viewer._renderRunning = Math.max(0, viewer._renderRunning - 1);
          viewer._pump();
        });
    }
  },

  /**
   * 渲染单页。full = 高清（当前缩放 × DPR），preview = 低清预览。
   * 一律先画到离屏画布，成功后一次性 blit 回可见画布：
   * 可见画布只在同一帧内被清空+drawImage，不会露出黑底。
   */
  async _render(p, mode) {
    const key = viewer._key();
    const full = mode === "full";
    if (!viewer.pages.includes(p)) return;
    // A05：页面不可测量（隐藏容器内、单页模式下 display:none）时不调度
    if (!p.el.offsetWidth || !p.el.offsetHeight) {
      p._failKey = key;
      return;
    }
    if (full && p.renderedKey === key && p.canvas.width) return;
    if (!full && !viewer._needsPreview(p) && p.canvas.width) return;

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
      if (!viewer.pages.includes(p)) return;
      p.renderTask = null;
    }

    const myToken = ++p.renderToken;

    // A06：超大缩放下限制单页画布像素（CSS 尺寸不变，内部分辨率封顶）
    let renderScale = viewer.scale * DPR;
    const baseArea = p.baseVp.width * p.baseVp.height;
    if (full) {
      if (baseArea * renderScale * renderScale > MAX_PAGE_PIXELS) {
        renderScale = Math.sqrt(MAX_PAGE_PIXELS / baseArea);
      }
    } else {
      renderScale = Math.min(renderScale * PREVIEW_K, Math.sqrt(PREVIEW_MAX_PIXELS / baseArea));
    }
    if (!(renderScale > 0)) return;

    const vp = p.page.getViewport({ scale: renderScale, rotation: viewer.rotation });
    const w = Math.max(1, Math.round(vp.width));
    const h = Math.max(1, Math.round(vp.height));

    // 离屏画布：白底不透明，画完再整体搬回可见画布。
    // 从池里取而不是每次 new：快速滚动时一秒能触发十几次渲染，
    // 反复创建/销毁 canvas 元素的代价（GPU 表面分配 + GC）比渲染本身还高。
    const off = acquireScratch(w, h);
    const octx = off.getContext("2d", { alpha: false });
    if (octx) {
      octx.fillStyle = "#ffffff";
      octx.fillRect(0, 0, w, h);
    }

    if (!p.canvas.width) p.el.classList.add("rendering"); // 空白页才显示加载微光
    let task;
    try {
      mark(`render:start:${p.index}:${mode}`);
      task = p.page.render({ canvasContext: octx, viewport: vp, intent: "display" });
      p.renderTask = task;
      await task.promise;
      mark(`render:done:${p.index}:${mode}`);
    } catch (e) {
      if (e && e.name !== "RenderingCancelledException") console.warn("render page", p.index, e);
      if (p.renderToken === myToken) {
        p.renderTask = null;
        if (!p.canvas.width) p._failKey = key;
      }
      return;
    }
    if (p.renderToken !== myToken) return;
    p.renderTask = null;

    // 一次性替换可见位图（同一任务内完成，不会闪白/闪黑）
    const cssW = p.baseVp.width * viewer.scale;
    const cssH = p.baseVp.height * viewer.scale;
    p.canvas.width = w;
    p.canvas.height = h;
    p.canvas.style.width = cssW + "px";
    p.canvas.style.height = cssH + "px";
    if (!p.ctx) p.ctx = p.canvas.getContext("2d", { alpha: true });
    p.ctx.drawImage(off, 0, 0);
    releaseScratch(off);

    p._bmpScale = viewer.scale;
    p.el.classList.remove("rendering");
    viewer._registerMem(p, w, h);
    viewer._evictFar();
    if (viewer._hold && viewer.pages.includes(p)) {
      viewer._releaseHold(); // 新文档首帧已画出：撤掉切换时的“旧页浮层”
    }

    if (full) {
      p.renderedKey = key; // A07：只有成功才记为已按当前比例渲染
      p._failKey = "";
      viewer._buildTextLayer(p);
    } else {
      viewer._armIdle(viewer._eagerPreview ? 60 : IDLE_MS); // 低清已出，停手后补高清
    }
    emit("annotRedraw", p);
  },

  /* ================= 内存预算（A06） ================= */

  _registerMem(p, w, h) {
    viewer._memBytes -= p._canvasBytes || 0;
    p._canvasBytes = w * h * 4;
    viewer._memBytes += p._canvasBytes;
  },

  _releaseCanvas(p) {
    if (p.renderTask) return; // 渲染中的页不回收
    if (!p._canvasBytes && !p.canvas.width) return;
    p.canvas.width = 0;
    p.canvas.height = 0;
    p.annotCanvas.width = 0;
    p.annotCanvas.height = 0;
    viewer._memBytes -= p._canvasBytes || 0;
    p._canvasBytes = 0;
    p._bmpScale = 0;
    p.renderedKey = "";
    p.textLayer.innerHTML = ""; // 离屏页释放文本层 DOM（重渲染时重建）
    // 保留 textContent / textItems：搜索结果与高亮定位依赖它们，回收位图不该丢
    if (p.searchLayer) {
      p.searchLayer.innerHTML = "";
      p.searchLayer.remove();
      p.searchLayer = null;
    }
  },

  /**
   * 深度释放：位图 + 文本内容 + pdf.js 页面资源。
   *
   * `_releaseCanvas` 只放位图，textContent / textItems 故意留着给搜索和
   * 高亮用；但离屏三屏以外的页留着它们只是常驻内存——一份 300 页的论文，
   * 全部文本内容加起来能有十几 MB，pdf.js 侧还压着 operator list 和字体。
   * 这里在页面确实很远时一起放掉，重新进入视野时按需重建。
   */
  _deepRelease(p) {
    if (p.renderTask || viewer._activePages.has(p)) return;
    const hadText = !!p.textContent || (p.textItems && p.textItems.length > 0);
    const hadCanvas = !!p._canvasBytes || p.canvas.width > 0;
    if (!hadText && !hadCanvas) return;
    viewer._releaseCanvas(p);
    p.textContent = null;
    p.textItems = [];
    p.renderToken++; // 作废在途的文本层构建，避免它把已释放的页重新填满
    try {
      // 释放 operator list / 字体等 pdf.js 侧资源；再次渲染时它自己会重建。
      p.page.cleanup?.();
    } catch {
      /* 已清理或正在使用：忽略 */
    }
  },

  /** 超预算时从离屏最远的页开始回收；三屏以外连文本与页面资源一起释放 */
  _evictFar() {
    const area = $("#scroll-area");
    const g = viewer._geom;
    if (!area || !g) return;
    const lo = area.scrollTop - area.clientHeight;
    const hi = area.scrollTop + area.clientHeight * 2;
    const far = area.clientHeight * 3;
    const cands = [];
    for (let i = 0; i < viewer.pages.length; i++) {
      const p = viewer.pages[i];
      if (viewer._activePages.has(p)) continue;
      const t = g.tops[i];
      const b = t + g.hs[i];
      const d = b < lo ? lo - b : t > hi ? t - hi : 0;
      if (d <= 0) continue;
      if (d > far) {
        viewer._deepRelease(p);
        continue;
      }
      if (p._canvasBytes) cands.push({ p, d });
    }
    if (viewer._memBytes <= RENDER_BUDGET_BYTES) return;
    cands.sort((a, b) => b.d - a.d);
    for (const { p } of cands) {
      if (viewer._memBytes <= RENDER_BUDGET_BYTES) break;
      viewer._releaseCanvas(p);
    }
  },

  /** 文本层：空闲时分片建 span，避免一次性几百个节点造成长任务 */
  _buildTextLayer(p) {
    if (!p.textContent) {
      p.textContent = p.page.getTextContent().catch(() => null);
    }
    const token = p.renderToken;
    const key = viewer._key();
    Promise.resolve(p.textContent).then((tc) => {
      if (!tc || p.renderToken !== token || !viewer.pages.includes(p)) return;
      if (p.renderedKey !== key) return; // 比例已变，等下一次渲染重建
      const items = layoutTextItems(p, tc);
      p.textItems = items;
      const layer = p.textLayer;
      layer.innerHTML = "";
      let i = 0;
      const step = (deadline) => {
        if (p.renderToken !== token || p.textLayer !== layer) return;
        const frag = document.createDocumentFragment();
        let n = 0;
        const budgetEnd = performance.now() + 6;
        while (i < items.length && n < TEXT_CHUNK) {
          const it = items[i++];
          const span = document.createElement("span");
          span.textContent = it.str;
          span.style.left = it.x + "px";
          span.style.top = it.y + "px";
          span.style.fontSize = it.fontSize + "px";
          span.style.fontFamily = it.fontFamily;
          if (Math.abs(it.angle) > 0.01) span.style.transform = `rotate(${it.angle}rad)`;
          frag.appendChild(span);
          n++;
          if (n >= 48 && performance.now() > budgetEnd) break;
        }
        layer.appendChild(frag);
        if (i < items.length) onIdle(step);
        else emit("annotRedraw", p);
      };
      onIdle(step);
    });
  },

  /* ================= 导航 ================= */

  goToPage(n, smooth = true) {
    const idx = clamp(Math.round(n), 1, Math.max(1, viewer.totalPages));
    const p = viewer.pages[idx - 1];
    if (!p) return;
    const area = $("#scroll-area");
    if (viewer.viewMode === "single") {
      if (idx !== viewer.currentPage) {
        viewer.currentPage = idx;
        viewer.applyLayout(false);
      }
      area.scrollTop = 0;
    } else {
      const target = viewer._top(idx - 1);
      if (smooth && "scrollBehavior" in document.documentElement.style) {
        area.scrollTo({ top: target, behavior: "smooth" });
      } else {
        area.scrollTop = target;
      }
    }
    viewer._schedule(true);
    requestAnimationFrame(() => viewer._schedule(true));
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
    if (viewer.viewMode === "single") return; // 单页模式由 goToPage 决定页码
    const mid = area.scrollTop + area.clientHeight * 0.32;
    const i = viewer._indexAt(mid);
    const cur = viewer.pages[i]?.index || 1;
    if (cur !== viewer.currentPage) {
      viewer.currentPage = cur;
      emit("pageChange", cur); // A15：同页不再重复发射
    }
  },

  /** 当前页内阅读比例（0..1），用于会话保存 */
  currentRatio() {
    const i = viewer.currentPage - 1;
    if (!viewer.pages[i]) return 0;
    const h = viewer._h(i);
    if (!h) return 0;
    return clamp(($("#scroll-area").scrollTop - viewer._top(i)) / h, 0, 1);
  },

  /** 恢复到指定页与页内比例 */
  restorePosition(page, ratio = 0) {
    const idx = clamp(Math.round(page), 1, Math.max(1, viewer.pages.length));
    requestAnimationFrame(() => {
      const area = $("#scroll-area");
      if (!viewer.pages[idx - 1]) return;
      area.scrollTop = viewer._top(idx - 1) + viewer._h(idx - 1) * ratio;
      viewer._updateCurrentPage();
      // 直接赋值 scrollTop 只触发一次滚动事件，且可能被 throttleRAF 合并吞掉；
      // 这里兜底主动按新位置调度一次渲染，确保目标带内的页不会漏画。
      viewer._schedule(true);
      requestAnimationFrame(() => viewer._schedule(true));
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
    const area = $("#scroll-area");
    const g = viewer._geom;
    if (!g || !g.n) return null;
    const ar = area.getBoundingClientRect();
    const y = area.scrollTop + (clientY - ar.top);
    const i = viewer._indexAt(y);
    const p = viewer.pages[i];
    if (!p) return null;
    if (y < g.tops[i] || y > g.tops[i] + g.hs[i]) return null;
    const r = p.el.getBoundingClientRect(); // 只测一页，避免遍历全部页强制布局
    if (clientX < r.left || clientX > r.right) return null;
    return p;
  },

  rotate(step = 90) {
    viewer.rotation = (viewer.rotation + step) % 360;
    // 重建基础视口（90/270 时宽高互换）
    for (const p of viewer.pages) {
      p.baseVp = p.page.getViewport({ scale: 1, rotation: viewer.rotation });
      p.renderedKey = "";
      p._bmpScale = 0;
      p.canvas.width = 0;
      p.canvas.height = 0;
      p.textContent = null;
      p.textItems = [];
      p.textLayer.innerHTML = "";
    }
    viewer._memBytes = 0;
    viewer.applyLayout();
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
    const area = viewer._container;

    const onScroll = throttleRAF(() => {
      const st = area.scrollTop;
      if (st !== viewer._lastTop) {
        viewer._scrollDir = st > viewer._lastTop ? 1 : -1;
        viewer._lastTop = st;
      }
      viewer._lastScrollAt = performance.now();
      viewer._updateCurrentPage();
      viewer._schedule(); // 滚动中：只排低清预览
      // 停手后补高清
      clearTimeout(viewer._idleTimer);
      viewer._idleTimer = 0;
      viewer._armIdle(IDLE_MS + 20);
    });
    area.addEventListener("scroll", onScroll, { passive: true });

    /* A16：Ctrl + 滚轮（含触控板双指捏合）按光标位置缩放 */
    area.addEventListener(
      "wheel",
      (e) => {
        if (!(e.ctrlKey || e.metaKey)) return;
        if (!viewer.pages.length) return;
        e.preventDefault();
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? area.clientHeight : 1;
        const dy = e.deltaY * unit;
        if (!dy) return;
        viewer.zoomAt(Math.exp(-dy * WHEEL_ZOOM_K), e.clientY);
      },
      { passive: false }
    );

    let rsz;
    addEventListener("resize", () => {
      clearTimeout(rsz);
      rsz = setTimeout(() => {
        // 文档还在分批建立页面时不要重设缩放（否则会打乱打开流程的布局/比例）
        if (!viewer._opened || !viewer.pages.length) return;
        if (viewer.zoomMode !== "custom") viewer.setZoom(viewer.zoomMode);
        else viewer.applyLayout();
      }, 180);
    });
  },
};
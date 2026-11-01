/* PDF 阅读器 · 主编排：打开流程 / 会话恢复 / 快捷键 / 工具栏 */

import { $, $$, el, docId, debounce, download, fmtBytes, mark } from "./util.js";
import { icon } from "./icons.js";
import { viewer, onViewer } from "./viewer.js";
import { annot, closeTextNoteEditor } from "./annotate.js";
import { sidebar } from "./sidebar.js";
import { search } from "./search.js";
import { home } from "./home.js";
import { notes } from "./notes.js";
import { tabs } from "./tabs.js";
import * as store from "./store.js";
import { initTheme, toggleTheme, getTheme, toast, showMenu, showShortcuts, loadBar, closeMenus } from "./ui.js";
import { saveAnnotatedCopy, exportNotesMarkdown } from "./export.js";

const app = {
  id: null,
  name: "",
  bytes: null,
  rec: null,
  invert: false,
  restored: false,
};

// 最近两个非活动文档保留解析结果，较旧标签仍可从本地库重新打开。
const documentCache = new Map();
async function rememberCurrentDocument() {
  if (!app.id || !viewer.doc || !tabs.has(app.id)) return;
  const snapshot = await viewer.suspend();
  if (!snapshot) return;
  const old = documentCache.get(app.id);
  if (old) await viewer.disposeSnapshot(old.snapshot);
  documentCache.delete(app.id);
  documentCache.set(app.id, {
    snapshot, bytes: app.bytes, rec: app.rec,
    annotation: { data: annot.data, undoStack: annot.undoStack },
    marks: sidebar.marks,
  });
  while (documentCache.size > 2 || [...documentCache.values()].reduce(
    (total, entry) => total + (entry.bytes?.byteLength || 0) + entry.snapshot.memBytes, 0
  ) > 192 * 1024 * 1024) {
    const [id, entry] = documentCache.entries().next().value;
    documentCache.delete(id);
    await viewer.disposeSnapshot(entry.snapshot);
  }
}

const saveSessionDebounced = debounce(saveSession, 600);

/**
 * 导出用的原始字节。优先用内存里的（旧路径/小文件），否则从本地库按需读一次。
 * 这条路径的存在让「打开多个标签」不再等于「内存里堆多份 PDF」。
 */
async function sourceBytes() {
  if (app.bytes) return app.bytes;
  const rec = app.rec || (app.id ? await store.getDoc(app.id) : null);
  if (!rec?.bytes) return null;
  return new Uint8Array(await rec.bytes.arrayBuffer());
}
const saveRecDebounced = debounce(saveRec, 800);

/* ================= 打开文档 ================= */

async function openDocument(bytes, name, size, lastModified, opts = {}) {
  const id = docId(name, size, lastModified);

  // 同一个文档已经在标签里：直接切过去，不重复解析（切标签时由 fromTab 跳过）
  if (!opts.fromTab) {
    if (app.id === id) {
      tabs.activate(id);
      home.hide();
      viewer.applyLayout();
      return;
    }
    if (tabs.has(id)) {
      await switchTo(id);
      return;
    }
    if (tabs.list.length >= tabs.MAX) {
      toast(`最多同时打开 ${tabs.MAX} 个标签页，请先关掉几个`, { type: "warn" });
      return;
    }
  }

  loadBar(true);
  mark("doc:begin");
  try {
    // A13：录音中切文档 → 先取消录音（结果不写入新文档）
    if (annot.isRecording()) {
      annot.cancelRecording();
      toast("已取消录音", { type: "info" });
    }
    // A03：切换前把待保存的批注立即落盘
    // 切换前记住当前文档的阅读位置，切回来时原样恢复
    captureView();
    await Promise.all([annot.flushSave(), rememberCurrentDocument()]);

    let rec = opts.cached?.rec || await store.getDoc(id);
    const now = Date.now();
    if (!rec) {
      rec = {
        id,
        name,
        size,
        lastModified,
        addedAt: now,
        lastOpenedAt: now,
        lastPage: 1,
        lastRatio: 0,
        totalPages: 0,
        bytes: new Blob([bytes], { type: "application/pdf" }),
      };
    } else {
      rec.lastOpenedAt = now;
      // 标签之间来回切换时字节已经在库里，避免每次都重写整份 PDF
      if (!rec.bytes) rec.bytes = new Blob([bytes], { type: "application/pdf" });
    }
    // 落库只写一次：这条记录里带着整份 PDF 的 Blob，先写一遍再补 totalPages 等于
    // 每次打开都把 30MB 的字节重写两遍。解析完拿到 totalPages 后在下面统一写。

    search.reset(); // A11：清掉上一文档的搜索状态
    annot.reset();
    sidebar.docId = id;
    if (opts.cached) {
      annot.docId = id;
      annot.data = opts.cached.annotation.data;
      annot.undoStack = opts.cached.annotation.undoStack;
      sidebar.marks = opts.cached.marks;
    } else {
      await Promise.all([annot.load(id), sidebar.loadMarks(id)]);
    }
    notes.reset();

    app.id = id;
    app.name = name;
    annot.docName = name;
    // pdf.js 会把 ArrayBuffer 转移给 worker 导致其失效。以前这里再存一份完整副本
    // 供导出使用，等于每个打开的标签常驻一整份 PDF（30MB 的论文 × 多个标签）。
    // 现在改为导出时按需从本地库（IndexedDB 里的 Blob）取，标签只保留解析结果。
    app.bytes = opts.cached?.bytes || null;
    app.rec = rec;
    app.restored = false;

    // 标签栏登记：新文档追加，已存在的更新
    tabs.upsert({ id, name, size, lastModified });
    tabs.activate(id);

    // A05：先让阅读区进入可见布局，再解析+布局+渲染；
    // 隐藏容器内页面高度为 0，会导致全部页面被判为可见而全量渲染
    home.hide();
    // 标题立刻换成新文档：用户先看到"已经切过去了"，位图随后补上
    $("#doc-title").textContent = name;
    $("#doc-title").title = name;
    if (opts.cached) viewer.resume(opts.cached.snapshot);
    else {
      mark("doc:ready-to-open");
      await viewer.open(bytes);
    }
    if (rec.totalPages !== viewer.totalPages) {
      rec.totalPages = viewer.totalPages;
      store.putDoc(rec).catch(() => {});
    }

    mark("doc:title");
    $("#page-total").textContent = viewer.totalPages;
    updateStatus();

    await restoreSession(opts.resume || null, opts.view || null);
    loadBar(false);
    mark("doc:restored");

    if (
      !opts.fromTab &&
      !annot.data.strokes.length &&
      !annot.data.highlights.length &&
      !annot.data.notes.length
    ) {
      setTimeout(
        () =>
          toast("小提示：按 M 直接打字写笔记；选中文字可高亮或加笔记", {
            duration: 5200,
          }),
        900
      );
    }
  } catch (e) {
    loadBar(false);
    console.error(e);
    toast("无法打开此 PDF：" + (e.message || "文件可能已损坏或已加密"), { type: "warn", duration: 4000 });
  }
}

/* ================= 标签页 ================= */

/** 把当前文档的阅读状态记到它的标签上（切走 / 关闭前调用） */
function captureView() {
  if (!app.id) return;
  tabs.setView(app.id, {
    docId: app.id,
    page: viewer.currentPage,
    ratio: viewer.currentRatio(),
    zoomMode: viewer.zoomMode,
    zoomValue: viewer.zoomValue,
    rotation: viewer.rotation,
    invert: app.invert,
    viewMode: viewer.viewMode,
    tool: annot.tool,
    sidebarTab: sidebar.tab,
    sidebarOpen: sidebar.open,
    pen: annot.pen,
    marker: annot.marker,
  });
}

let switching = false;
let pendingSwitch = null;

/** 快速连续点击时保留最后一次选择，避免并发打开或丢失切换。 */
async function switchTo(id) {
  if (!tabs.has(id)) return;
  if (switching) {
    pendingSwitch = id;
    return;
  }
  if (app.id === id) {
    tabs.activate(id);
    home.hide();
    viewer.applyLayout();
    return;
  }

  switching = true;
  loadBar(true);
  try {
    const tab = tabs.get(id);
    const cached = documentCache.get(id);
    const rec = cached?.rec || await store.getDoc(id);
    if (!rec?.bytes) {
      toast("这个文档的本地副本已丢失，请重新打开文件", { type: "warn" });
      tabs.remove(id);
      pendingSwitch = tabs.list[0]?.id || null;
      if (!pendingSwitch) await leaveReader();
      return;
    }
    const buf = cached ? null : await rec.bytes.arrayBuffer();
    if (cached) documentCache.delete(id);
    await openDocument(buf, rec.name, rec.size, rec.lastModified, {
      cached,
      resume: rec,
      view: tab.view || null,
      fromTab: true,
    });
  } catch (e) {
    console.error(e);
    toast("切换文档失败：" + (e.message || "未知错误"), { type: "warn" });
  } finally {
    switching = false;
    loadBar(false);
    const next = pendingSwitch;
    pendingSwitch = null;
    if (next && tabs.has(next)) await switchTo(next);
  }
}

/** 关闭标签：关的是当前文档就自动切到相邻的一个，全关完回首页 */
async function closeTab(id) {
  if (!tabs.has(id)) return;
  const cached = documentCache.get(id);
  if (cached) {
    documentCache.delete(id);
    await viewer.disposeSnapshot(cached.snapshot);
  }
  const idx = tabs.indexOf(id);
  const wasActive = app.id === id;
  tabs.remove(id);

  if (!wasActive) {
    if (!tabs.list.length) await leaveReader();
    return;
  }
  const next = tabs.list[Math.min(idx, tabs.list.length - 1)] || null;
  if (next) await switchTo(next.id);
  else await leaveReader();
}

function cycleTab(dir) {
  const n = tabs.list.length;
  if (!n) return;
  const i = tabs.indexOf(tabs.activeId);
  const next = tabs.list[(((i < 0 ? 0 : i) + dir + n) % n)];
  if (next) switchTo(next.id);
}

/** 没有打开任何文档时收尾：释放渲染资源，回首页 */
async function leaveReader() {
  try {
    if (annot.isRecording()) annot.cancelRecording();
    await annot.flushSave();
    saveSession();
    saveRec();
  } catch (e) {
    console.warn("leave reader failed", e);
  }
  search.reset();
  annot.reset();
  notes.reset();
  sidebar.docId = null;
  app.id = null;
  app.name = "";
  app.bytes = null;
  app.rec = null;
  app.invert = false;
  $("#doc-title").textContent = "";
  $("#doc-title").title = "";
  $("#page-total").textContent = "0";
  $("#page-input").value = 1;
  $("#progress-fill").style.width = "0%";
  await viewer.close();
  home.show();
}


/* ================= 会话 ================= */

async function restoreSession(resumeRec, viewSnap) {
  // 切标签时优先用该标签自己记下的阅读状态；否则退回全局会话 / 文档记录
  const fromTab = !!(viewSnap && viewSnap.docId === app.id);
  let s = fromTab ? viewSnap : await store.getSession();
  let useRec = resumeRec;
  if (s && s.docId !== app.id) s = null;
  if (!s && useRec) {
    s = {
      page: useRec.lastPage || 1,
      ratio: useRec.lastRatio || 0,
    };
  }
  if (!s) s = {};

  // 主题是全局偏好，不随标签切换
  if (!fromTab && s.theme) getTheme() !== s.theme && applyThemeSafe(s.theme);
  if (s.zoomMode) {
    viewer.setZoom(s.zoomMode === "custom" ? "custom" : s.zoomMode, s.zoomValue || 1);
  }
  if (s.rotation) {
    const step = ((s.rotation - viewer.rotation) % 360 + 360) % 360;
    if (step) viewer.rotate(step);
  }
  app.invert = !!s.invert;
  viewer.setInvert(app.invert);
  if (s.viewMode) viewer.setViewMode(s.viewMode);
  if (s.pen) Object.assign(annot.pen, s.pen);
  if (s.marker) Object.assign(annot.marker, s.marker);
  annot.setTool(s.tool || "select");

  if (s.sidebarOpen) sidebar.show(s.sidebarTab || "thumbs");
  else sidebar.close();

  viewer.restorePosition(s.page || 1, s.ratio || 0);
  app.restored = true;
  sidebar.syncMarkBtn();
  saveSession();
}

function applyThemeSafe(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem("pdf-reader-theme", t);
  import("./ui.js").then(({ applyTheme }) => applyTheme(t));
}

function saveSession() {
  if (!app.id) return;
  store.saveSession({
    docId: app.id,
    page: viewer.currentPage,
    ratio: viewer.currentRatio(),
    zoomMode: viewer.zoomMode,
    zoomValue: viewer.zoomValue,
    rotation: viewer.rotation,
    invert: app.invert,
    viewMode: viewer.viewMode,
    theme: getTheme(),
    tool: annot.tool,
    sidebarTab: sidebar.tab,
    sidebarOpen: sidebar.open,
    pen: annot.pen,
    marker: annot.marker,
  });
}

function saveRec() {
  if (!app.rec) return;
  app.rec.lastPage = viewer.currentPage;
  app.rec.lastRatio = viewer.currentRatio();
  store.putDoc(app.rec).catch((e) => console.warn("save rec failed", e));
}

/* ================= 顶栏模式（A09：停靠 / 自动隐藏 / 专注阅读） ================= */

const TOPBAR_KEY = "pdf-reader-topbar";

function topbarMode() {
  return document.getElementById("reader").dataset.topbar || "docked";
}

function applyTopbarMode(mode) {
  const reader = document.getElementById("reader");
  reader.dataset.topbar = mode;
  localStorage.setItem(TOPBAR_KEY, mode);
  clearTimeout(topbarHideTimer);
  if (mode === "docked") {
    reader.classList.remove("topbar-hidden");
    $("#topbar-recall").hidden = true;
  } else {
    // 自动隐藏/专注：默认先隐藏；自动隐藏在鼠标进入顶部热区时临时显示
    reader.classList.add("topbar-hidden");
    $("#topbar-recall").hidden = false;
  }
  saveSession();
}

function topbarPeek(show) {
  const reader = document.getElementById("reader");
  if (topbarMode() !== "autohide") return;
  reader.classList.toggle("topbar-hidden", !show);
  $("#topbar-recall").hidden = show;
}

function topbarBusy() {
  // 录音、编辑、菜单打开或焦点在栏内时不自动隐藏
  return (
    annot.isRecording() ||
    !!document.querySelector(".menu, #note-pop, #hl-pop, #shortcuts-overlay, #recorder") ||
    $("#topbar").contains(document.activeElement) ||
    $("#search-panel")?.contains(document.activeElement)
  );
}

let topbarHideTimer = 0;
function bindTopbarAutohide() {
  const hot = $("#topbar-hotzone");
  const show = () => {
    clearTimeout(topbarHideTimer);
    topbarPeek(true);
  };
  hot.addEventListener("mouseenter", show);
  $("#topbar").addEventListener("mouseenter", show);
  $("#topbar").addEventListener("mouseleave", () => {
    clearTimeout(topbarHideTimer);
    topbarHideTimer = setTimeout(() => {
      if (!topbarBusy()) topbarPeek(false);
    }, 600);
  });
  // 滚动/点击他处时若在自动隐藏模式则收起
  $("#scroll-area").addEventListener(
    "pointerdown",
    () => {
      clearTimeout(topbarHideTimer);
      topbarHideTimer = setTimeout(() => {
        if (!topbarBusy()) topbarPeek(false);
      }, 600);
    },
    true
  );
}

/* ================= 状态栏 ================= */

function updateStatus() {
  const total = viewer.totalPages || 1;
  const pct = ((viewer.currentPage - 1 + viewer.currentRatio()) / total) * 100;
  $("#progress-fill").style.width = clampPct(pct) + "%";
  const inp = $("#page-input");
  if (document.activeElement !== inp) inp.value = viewer.currentPage;
  $("#page-total").textContent = viewer.totalPages;
  $("#zoom-label").textContent = viewer.zoomLabel();
}

function clampPct(v) {
  return Math.max(0, Math.min(100, v));
}

/* ================= 工具栏 ================= */

function bindToolbar() {
  $("#btn-home").addEventListener("click", () => {
    captureView();
    saveSession();
    saveRec();
    annot.cancelRecording(); // A13：回首页前释放麦克风与录音会话
    annot.flushSave();
    home.show();
  });
  $("#btn-open").addEventListener("click", () => $("#file-input").click());
  $("#file-input").addEventListener("change", (e) => {
    const f = e.target.files[0];
    if (f) home.openFile(f);
    e.target.value = "";
  });

  $("#btn-zoom-in").addEventListener("click", () => viewer.zoomIn());
  $("#btn-zoom-out").addEventListener("click", () => viewer.zoomOut());
  $("#zoom-label").addEventListener("click", () => viewer.setZoom("custom", 1));
  $("#btn-fit-width").addEventListener("click", () => viewer.setZoom("width"));
  $("#btn-fit-page").addEventListener("click", () => viewer.setZoom("page"));

  $("#btn-note-text").addEventListener("click", () => annot.startTextNote());
  $("#btn-bookmark").addEventListener("click", () => sidebar.toggleMark());
  $("#btn-sidebar").addEventListener("click", () => sidebar.toggle());
  $("#btn-notes").addEventListener("click", () => notes.toggle());
  $("#btn-topbar-collapse").addEventListener("click", () => applyTopbarMode("focus"));
  $("#topbar-recall").addEventListener("click", () => {
    // 专注模式：召回即恢复停靠；自动隐藏模式：临时显示
    if (topbarMode() === "focus") applyTopbarMode("docked");
    else topbarPeek(true);
  });

  $("#btn-save-copy").addEventListener("click", async () => {
    const bytes = await sourceBytes();
    if (!bytes) {
      toast("找不到原始文件，请重新打开后再试", { type: "warn" });
      return;
    }
    toast("正在生成批注副本…", { duration: 1200 });
    await saveAnnotatedCopy(bytes, app.name);
  });

  $("#btn-annot-toggle").addEventListener("click", () => {
    const bar = $("#annot-bar");
    const opening = bar.hidden;
    if (opening) annot.setTool(annot._lastDrawTool || "pen");
    else annot.setTool("select");
  });

  $("#btn-more").addEventListener("click", (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    showMenu(
      [
        {
          icon: "rotate",
          label: "旋转页面",
          key: "R",
          onClick: () => viewer.rotate(90),
        },
        {
          icon: "invert",
          label: app.invert ? "关闭反色" : "反色显示",
          key: "I",
          onClick: () => {
            app.invert = !app.invert;
            viewer.setInvert(app.invert);
            saveSession();
          },
        },
        {
          icon: viewer.viewMode === "single" ? "continuous" : "singlePage",
          label: viewer.viewMode === "single" ? "连续滚动" : "单页模式",
          onClick: () => viewer.setViewMode(viewer.viewMode === "single" ? "continuous" : "single"),
        },
        { sep: true },
        {
          icon: "panel",
          label: "顶栏：顶部停靠",
          onClick: () => applyTopbarMode("docked"),
        },
        {
          icon: "panel",
          label: "顶栏：自动隐藏",
          onClick: () => applyTopbarMode("autohide"),
        },
        {
          icon: "panel",
          label: "专注阅读（隐藏顶栏）",
          key: "T",
          onClick: () => applyTopbarMode("focus"),
        },
        { sep: true },
        {
          icon: "eye",
          label: annot.visible ? "隐藏批注" : "显示批注",
          onClick: () => annot.setVisible(!annot.visible),
        },
        {
          icon: "note",
          label: "写文字笔记（打字）",
          key: "M",
          onClick: () => annot.startTextNote(),
        },
        {
          icon: "note",
          label: "笔记旁注栏",
          key: "N",
          onClick: () => notes.toggle(),
        },
        {
          icon: "fileText",
          label: "导出笔记 (Markdown)",
          onClick: () => exportNotesMarkdown(app.name),
        },
        { sep: true },
        {
          icon: "x",
          label: "关闭当前标签",
          key: "Ctrl+W",
          onClick: () => app.id && closeTab(app.id),
        },
        { icon: "keyboard", label: "快捷键与说明", key: "?", onClick: showShortcuts },
        {
          icon: "trash",
          label: "清空本页批注",
          danger: true,
          onClick: () => annot.clearPage(),
        },
      ],
      r.left - 150,
      r.bottom + 6
    );
  });

  $("#page-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      viewer.goToPage(+e.target.value || 1);
      e.target.blur();
    }
    e.stopPropagation();
  });

  // 状态栏按钮激活态
  onViewer("zoomChange", () => {
    $("#zoom-label").textContent = viewer.zoomLabel();
    $$("#topbar [data-zoom]").forEach((b) => {
      b.classList.toggle("active", b.dataset.zoom === viewer.zoomMode);
    });
  });
}

/* ================= 快捷键 ================= */

function bindKeys() {
  addEventListener("keydown", (e) => {
    const inField = /INPUT|TEXTAREA/.test(document.activeElement?.tagName || "");
    const mod = e.ctrlKey || e.metaKey;

    // 标签页快捷键（输入框内也照常生效）
    if (mod && e.key === "Tab") {
      e.preventDefault();
      cycleTab(e.shiftKey ? -1 : 1);
      return;
    }
    if (mod && (e.key === "w" || e.key === "W")) {
      e.preventDefault();
      if (tabs.activeId) closeTab(tabs.activeId);
      return;
    }

    // A14：输入框/文本域内保持原生编辑行为——Ctrl+Z 撤销文字，不触发批注撤销
    if (inField) {
      if (mod && e.key.toLowerCase() === "o") {
        e.preventDefault();
        $("#file-input").click();
        return;
      }
      if (e.key === "Escape") {
        search.closePanel();
        closeMenus();
      }
      return; // 其余按键（含 Ctrl+Z / Ctrl+F / 单键快捷键）交给输入框原生处理
    }
    // 输入法合成期间不触发任何单键快捷键
    if (e.isComposing) return;

    if (mod && e.key.toLowerCase() === "o") {
      e.preventDefault();
      $("#file-input").click();
      return;
    }
    if (mod && e.key.toLowerCase() === "f") {
      e.preventDefault();
      if (!$("#reader").hidden) search.togglePanel();
      return;
    }
    if (mod && e.key.toLowerCase() === "s") {
      e.preventDefault();
      sourceBytes().then((bytes) => {
        if (bytes) saveAnnotatedCopy(bytes, app.name);
      });
      return;
    }
    if (mod && e.key.toLowerCase() === "z") {
      e.preventDefault();
      annot.undo(); // 仅在非输入焦点时作为批注撤销
      return;
    }
    if (mod && e.key.toLowerCase() === "t") {
      e.preventDefault();
      $("#file-input").click();
      return;
    }
    if (mod && /^[1-9]$/.test(e.key)) {
      const t = tabs.list[+e.key - 1];
      if (t) {
        e.preventDefault();
        switchTo(t.id);
      }
      return;
    }
    if (e.key === "Escape") {
      search.closePanel();
      search.hideSelToolbar();
      search.closeHighlightPop();
      closeTextNoteEditor();
      closeMenus();
      if ($("#shortcuts-overlay")) $("#shortcuts-overlay").remove();
      if (annot.tool !== "select") annot.setTool("select");
      return;
    }
    if ($("#reader").hidden) return;

    switch (e.key) {
      case "?":
        showShortcuts();
        break;
      case "m":
      case "M":
        annot.startTextNote();
        break;
      case "b":
      case "B":
        sidebar.toggleMark();
        break;
      case "d":
      case "D":
        toggleTheme();
        saveSession();
        break;
      case "i":
      case "I":
        app.invert = !app.invert;
        viewer.setInvert(app.invert);
        saveSession();
        break;
      case "r":
      case "R":
        viewer.rotate(90);
        saveSession();
        break;
      case "s":
      case "S":
        sidebar.toggle();
        break;
      case "h":
      case "H":
        home.show();
        saveSession();
        break;
      case "t":
      case "T":
        // A09：专注阅读 ↔ 顶部停靠
        applyTopbarMode(topbarMode() === "docked" ? "focus" : "docked");
        break;
      case "n":
      case "N":
        notes.toggle();
        break;
      case "1":
        viewer.setZoom("width");
        break;
      case "2":
        viewer.setZoom("page");
        break;
      case "0":
        viewer.setZoom("custom", 1);
        break;
      case "+":
      case "=":
        viewer.zoomIn();
        break;
      case "-":
        viewer.zoomOut();
        break;
      case "ArrowLeft":
        viewer.prevPage();
        break;
      case "ArrowRight":
        viewer.nextPage();
        break;
      case "PageUp":
        e.preventDefault();
        $("#scroll-area").scrollBy({ top: -innerHeight * 0.85, behavior: "smooth" });
        break;
      case "PageDown":
        e.preventDefault();
        $("#scroll-area").scrollBy({ top: innerHeight * 0.85, behavior: "smooth" });
        break;
      case "Home":
        viewer.goToPage(1);
        break;
      case "End":
        viewer.goToPage(viewer.totalPages);
        break;
    }
  });
}

/* ================= 启动 ================= */

async function boot() {
  initTheme();
  // 静态图标填充
  $$("[data-icon]").forEach((n) => {
    n.innerHTML = icon(n.dataset.icon, { size: +(n.dataset.size || 0) || undefined });
  });
  $$(".js-theme-btn").forEach((b) => b.addEventListener("click", toggleTheme));

  viewer.init();
  annot.init();
  sidebar.init();
  search.init();
  home.init();
  notes.init();
  bindToolbar();
  bindKeys();
  bindTopbarAutohide();
  applyTopbarMode(localStorage.getItem(TOPBAR_KEY) || "docked");

  tabs.init({
    onSwitch: (id) => switchTo(id),
    onNew: () => $("#file-input").click(),
    onClose: (id) => closeTab(id),
  });

  onViewer("pageChange", () => {
    updateStatus();
    saveSessionDebounced();
    saveRecDebounced();
  });
  onViewer("zoomChange", updateStatus);
  $("#scroll-area").addEventListener(
    "scroll",
    debounce(() => {
      updateStatus();
      saveSessionDebounced();
      saveRecDebounced();
    }, 700),
    { passive: true }
  );
  onViewer("ready", updateStatus);

  addEventListener("beforeunload", () => {
    saveSession();
    saveRec();
    annot.flushSave(); // A03：尽力同步落盘待保存批注
  });

  // Service Worker（PWA 离线；localhost 可用；桌面版由内置服务器供文件，无需 SW）
  if ("serviceWorker" in navigator && location.protocol.startsWith("http") && !window.desktop?.isDesktop) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }

  // 桌面版：文件关联 / 第二实例传来的 PDF
  if (window.desktop?.isDesktop) {
    window.desktop.onOpenFile(async (filePath) => {
      try {
        const f = await window.desktop.readPdf(filePath);
        if (f?.data) await openDocument(f.data, f.name, f.size, f.lastModified);
      } catch (e) {
        toast("无法打开文件：" + (e.message || filePath), { type: "warn" });
      }
    });
  }

  // 侧栏开合 → 顶栏/工具盘避让
  const sbObs = new MutationObserver(() => {
    $("#reader").classList.toggle("side-open", sidebar.open);
  });
  sbObs.observe($("#sidebar"), { attributes: true, attributeFilter: ["class"] });

  home.onOpen = (bytes, name, size, lastModified, opts) =>
    openDocument(bytes, name, size, lastModified, opts);

  // 标签组恢复：上次开着的标签原样回来（只存 id，字节按需从本地库读）
  try {
    const saved = tabs.restoreSaved();
    if (saved.ids.length) {
      const items = [];
      for (const id of saved.ids) {
        const rec = await store.getDoc(id);
        if (rec?.bytes)
          items.push({
            id,
            name: rec.name,
            size: rec.size,
            lastModified: rec.lastModified,
            view: null,
          });
      }
      tabs.setList(items);
      const target = items.find((t) => t.id === saved.activeId) || items[0];
      if (target) {
        const rec = await store.getDoc(target.id);
        const buf = await rec.bytes.arrayBuffer();
        await openDocument(buf, rec.name, rec.size, rec.lastModified, {
          resume: rec,
          fromTab: true,
        });
        return;
      }
    }
  } catch (e) {
    console.warn("tab restore failed", e);
  }

  // 会话恢复（没有标签记录时）：自动打开上次文档
  try {
    const s = await store.getSession();
    if (s?.docId) {
      const rec = await store.getDoc(s.docId);
      if (rec?.bytes) {
        const buf = await rec.bytes.arrayBuffer();
        await openDocument(buf, rec.name, rec.size, rec.lastModified, { resume: rec });
        toast(`已恢复上次阅读：第 ${viewer.currentPage} 页`, { type: "success" });
        return;
      }
    }
  } catch (e) {
    console.warn("session restore failed", e);
  }
  home.show();
}

boot();

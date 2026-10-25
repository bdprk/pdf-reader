/* PDF 阅读器 · 主编排：打开流程 / 会话恢复 / 快捷键 / 工具栏 */

import { $, $$, el, docId, debounce, download, fmtBytes } from "./util.js";
import { icon } from "./icons.js";
import { viewer, onViewer } from "./viewer.js";
import { annot } from "./annotate.js";
import { sidebar } from "./sidebar.js";
import { search } from "./search.js";
import { home } from "./home.js";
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

const saveSessionDebounced = debounce(saveSession, 600);
const saveRecDebounced = debounce(saveRec, 800);

/* ================= 打开文档 ================= */

async function openDocument(bytes, name, size, lastModified, opts = {}) {
  loadBar(true);
  try {
    const id = docId(name, size, lastModified);
    let rec = await store.getDoc(id);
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
      rec.bytes = new Blob([bytes], { type: "application/pdf" });
    }
    await store.putDoc(rec);

    annot.reset();
    await annot.load(id);
    sidebar.docId = id;
    await sidebar.loadMarks(id);

    app.id = id;
    app.name = name;
    // pdf.js 会把 ArrayBuffer 转移给 worker 导致其失效，这里保存副本供导出使用
    app.bytes = bytes.slice(0);
    app.rec = rec;
    app.restored = false;

    await viewer.open(bytes);
    rec.totalPages = viewer.totalPages;
    await store.putDoc(rec);

    home.hide();
    $("#doc-title").textContent = name;
    $("#doc-title").title = name;
    $("#page-total").textContent = viewer.totalPages;
    updateStatus();

    await restoreSession(opts.resume || null);
    loadBar(false);

    if (!annot.data.strokes.length && !annot.data.highlights.length && !annot.data.notes.length) {
      setTimeout(
        () =>
          toast("小提示：在页面上按住右键约半秒即可直接画画；按 ? 查看全部快捷键", {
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

/* ================= 会话 ================= */

async function restoreSession(resumeRec) {
  let s = await store.getSession();
  let useRec = resumeRec;
  if (s && s.docId !== app.id) s = null;
  if (!s && useRec) {
    s = {
      page: useRec.lastPage || 1,
      ratio: useRec.lastRatio || 0,
    };
  }
  if (!s) s = {};

  if (s.theme) getTheme() !== s.theme && applyThemeSafe(s.theme);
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
  store.putDoc(app.rec);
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
    saveSession();
    saveRec();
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

  $("#btn-voice").addEventListener("click", () => annot.startVoiceNote());
  $("#btn-bookmark").addEventListener("click", () => sidebar.toggleMark());
  $("#btn-sidebar").addEventListener("click", () => sidebar.toggle());

  $("#btn-save-copy").addEventListener("click", async () => {
    if (!app.bytes) return;
    toast("正在生成批注副本…", { duration: 1200 });
    await saveAnnotatedCopy(app.bytes, app.name);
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
          icon: "eye",
          label: annot.visible ? "隐藏批注" : "显示批注",
          onClick: () => annot.setVisible(!annot.visible),
        },
        {
          icon: "fileText",
          label: "导出笔记 (Markdown)",
          onClick: () => exportNotesMarkdown(app.name),
        },
        { sep: true },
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
      if (app.bytes) saveAnnotatedCopy(app.bytes, app.name);
      return;
    }
    if (mod && e.key.toLowerCase() === "z") {
      e.preventDefault();
      annot.undo();
      return;
    }
    if (e.key === "Escape") {
      search.closePanel();
      search.hideSelToolbar();
      search.closeHighlightPop();
      closeMenus();
      if ($("#shortcuts-overlay")) $("#shortcuts-overlay").remove();
      if (annot.tool !== "select") annot.setTool("select");
      return;
    }
    if (inField || $("#reader").hidden) return;

    switch (e.key) {
      case "?":
        showShortcuts();
        break;
      case "v":
      case "V":
        annot.startVoiceNote();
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
  bindToolbar();
  bindKeys();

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

  // 会话恢复：自动打开上次文档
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

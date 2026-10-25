/* PDF 阅读器 · Electron 主进程
   - 单实例；内嵌静态服务器（固定 8787，与网页版同源，数据互通）
   - 端口被占用时直接复用已在运行的服务
   - 支持 PDF 文件关联（双击 .pdf 用本应用打开）
*/

const { app, BrowserWindow, session, ipcMain, dialog } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const http = require("node:http");

const PORT = 8787;
const ROOT = path.join(__dirname, "..");
const TRUSTED_ORIGIN = `http://127.0.0.1:${PORT}`;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".bcmap": "application/octet-stream",
  ".pfb": "application/octet-stream",
  ".icc": "application/octet-stream",
  ".pdf": "application/pdf",
};

let mainWindow = null;
let httpServer = null;

/* ---------- 内嵌静态服务器 ---------- */
function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let pathname;
      try {
        pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
      } catch {
        res.writeHead(400);
        return res.end();
      }
      if (pathname === "/" || pathname.endsWith("/")) pathname += "index.html";
      const fp = path.join(ROOT, path.normalize(pathname).replace(/^(\.\.[/\\])+/, ""));
      if (!fp.startsWith(ROOT)) {
        res.writeHead(403);
        return res.end();
      }
      fs.readFile(fp, (err, data) => {
        if (err) {
          res.writeHead(404);
          return res.end("Not Found");
        }
        res.writeHead(200, {
          "Content-Type": MIME[path.extname(fp).toLowerCase()] || "application/octet-stream",
          "Cache-Control": "no-cache",
        });
        res.end(data);
      });
    });
    server.on("error", (err) => {
      if (err.code === "EADDRINUSE") {
        // A18：端口被占用时必须识别现有服务确为本应用（同源前端），否则视为不可用
        verifyExistingService().then((ok) => resolve(ok));
      } else {
        console.error("server error:", err);
        resolve(false);
      }
    });
    server.listen(PORT, "127.0.0.1", () => resolve(true));
  });
}

/* 探测 127.0.0.1:PORT 是否在服务本应用前端（首页 HTML 含应用标识） */
function verifyExistingService() {
  return new Promise((resolve) => {
    const req = http.get(`${TRUSTED_ORIGIN}/`, { timeout: 3000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c.length < 65536 ? c : ""));
      res.on("end", () => resolve(res.statusCode === 200 && body.includes("PDF 阅读器")));
    });
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
  });
}

/* ---------- 窗口 ---------- */
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 940,
    minHeight: 620,
    title: "PDF 阅读器",
    icon: path.join(ROOT, "icons", "icon.ico"),
    autoHideMenuBar: true,
    backgroundColor: "#f4f6f8",
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });

  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.loadURL(`${TRUSTED_ORIGIN}/`);

  // A18：只允许加载本应用前端；禁止 window.open 与任意导航
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (e, url) => {
    if (!url.startsWith(TRUSTED_ORIGIN)) e.preventDefault();
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

/* ---------- PDF 文件读取（渲染器通过 IPC 调用） ---------- */
ipcMain.handle("read-pdf", async (e, filePath) => {
  // A18：校验调用来源与参数范围——只接受本应用前端对用户选择的 .pdf 的读取
  const senderUrl = (() => {
    try {
      return e.senderFrame?.url || "";
    } catch {
      return "";
    }
  })();
  if (!senderUrl.startsWith(TRUSTED_ORIGIN)) throw new Error("untrusted sender");
  if (typeof filePath !== "string" || !path.isAbsolute(filePath) || !/\.pdf$/i.test(filePath)) {
    throw new Error("invalid path");
  }
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    throw new Error("file not readable");
  }
  if (!stat.isFile()) throw new Error("not a file");
  const data = fs.readFileSync(filePath);
  return {
    name: path.basename(filePath),
    size: stat.size,
    lastModified: stat.mtimeMs,
    data: new Uint8Array(data),
  };
});

function openPdfFile(filePath) {
  if (!filePath || !/\.pdf$/i.test(filePath) || !fs.existsSync(filePath)) return;
  if (mainWindow) {
    mainWindow.show();
    mainWindow.focus();
    mainWindow.webContents.send("open-file", filePath);
  }
}

/* ---------- 生命周期 ---------- */
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (_e, argv) => {
    const file = argv.slice(1).find((a) => /\.pdf$/i.test(a));
    if (file) openPdfFile(file);
    else if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    // 麦克风（语音笔记）等权限
    session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
      const allow = ["media", "clipboard-sanitized-write", "fullscreen", "pointerLock", "notifications"].includes(
        permission
      );
      cb(allow);
    });

    const serverReady = await startServer();
    if (!serverReady) {
      // A18：端口被陌生服务占用——不得把用户数据暴露给不可信页面，明确失败退出
      dialog.showErrorBox(
        "PDF 阅读器",
        `本地服务端口 ${PORT} 已被其他程序占用，且无法确认它是本应用的服务。\n为保护本机数据，应用将退出。请关闭占用 ${PORT} 端口的程序后重试。`
      );
      app.quit();
      return;
    }
    createWindow();

    // 启动时携带的 PDF 参数（文件关联 / 双击打开）
    const launchFile = process.argv.slice(1).find((a) => /\.pdf$/i.test(a));
    if (launchFile) {
      mainWindow.webContents.once("did-finish-load", () => openPdfFile(launchFile));
    }

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("window-all-closed", () => {
    app.quit();
  });
}

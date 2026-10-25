/* PDF 阅读器 · 零依赖静态服务器（Node 18+）
   用法：node server.mjs  （端口可用 PORT 环境变量覆盖，默认 8787）
*/

import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { exec } from "node:child_process";

const root = fileURLToPath(new URL(".", import.meta.url));
const port = Number(process.env.PORT || 8787);
const autoOpen = process.platform === "win32" && !process.env.PDF_READER_NO_AUTO_OPEN;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".map": "application/json; charset=utf-8",
  ".bcmap": "application/octet-stream",
  ".pfb": "application/octet-stream",
  ".icc": "application/octet-stream",
  ".pdf": "application/pdf",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

const server = createServer(async (req, res) => {
  try {
    let pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    if (pathname === "/" || pathname.endsWith("/")) pathname += "index.html";
    const fp = join(root, normalize(pathname).replace(/^(\.\.([/\\]|$))+/, ""));
    if (!fp.startsWith(root)) {
      res.writeHead(403);
      return res.end("Forbidden");
    }
    const s = await stat(fp);
    if (s.isDirectory()) {
      res.writeHead(404);
      return res.end("Not Found");
    }
    const data = await readFile(fp);
    res.writeHead(200, {
      "Content-Type": MIME[extname(fp).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(data);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("404 Not Found");
  }
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.log("");
    console.log("  PDF 阅读器已在运行，直接打开浏览器…");
    console.log("");
    openBrowser();
    setTimeout(() => process.exit(0), 800);
  } else {
    console.error("服务器启动失败:", err.message);
    process.exit(1);
  }
});

function openBrowser() {
  if (!autoOpen) return;
  exec(`start "" http://127.0.0.1:${port}/`);
}

server.listen(port, "127.0.0.1", () => {
  console.log("");
  console.log("  PDF 阅读器 已启动");
  console.log("  在浏览器中打开: http://127.0.0.1:" + port);
  console.log("  按 Ctrl+C 停止（关闭此窗口即退出）");
  console.log("");
  openBrowser();
});

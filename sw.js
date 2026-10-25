/* PDF 阅读器 · Service Worker：离线可用（应用外壳 + vendor 预缓存，字体/CMap 运行时缓存） */

const VERSION = "pdf-reader-v2";
const SHELL = [
  "./",
  "index.html",
  "manifest.webmanifest",
  "favicon.svg",
  "css/tokens.css",
  "css/app.css",
  "js/main.js",
  "js/util.js",
  "js/icons.js",
  "js/ui.js",
  "js/store.js",
  "js/viewer.js",
  "js/annotate.js",
  "js/sidebar.js",
  "js/search.js",
  "js/voice.js",
  "js/export.js",
  "js/home.js",
  "js/notes.js",
  "vendor/pdfjs/pdf.mjs",
  "vendor/pdfjs/pdf.worker.mjs",
  "vendor/pdf-lib/pdf-lib.min.js",
  "icons/icon.svg",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/icon-maskable-512.png",
  "icons/apple-touch-icon.png",
  "icons/favicon-32.png",
  "samples/示例论文-自监督文档理解.pdf",
];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches
      .open(VERSION)
      .then((c) => c.addAll(SHELL))
      .then(() => self.skipWaiting())
      .catch(() => {})
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;

  // 导航与应用外壳（html/js/css）：网络优先，失败回退缓存（保证更新即时可见 + 离线可用）
  const isShell =
    req.mode === "navigate" ||
    /\.(?:html|js|mjs|css|webmanifest)(?:\?|$)/.test(url.pathname);

  if (isShell) {
    e.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(VERSION).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req).then((hit) => hit || caches.match("./index.html")))
    );
    return;
  }

  // 其余（vendor / CMaps / 标准字体 / 图标 / 示例）：缓存优先，后台更新
  e.respondWith(
    caches.match(req).then((hit) => {
      const network = fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(VERSION).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => hit);
      return hit || network;
    })
  );
});

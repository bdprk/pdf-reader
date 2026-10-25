#!/bin/bash
# PDF 阅读器 · macOS / Linux 启动脚本
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "[PDF 阅读器] 未检测到 Node.js，请先安装：https://nodejs.org"
  exit 1
fi
( sleep 1; (open "http://127.0.0.1:8787/" 2>/dev/null || xdg-open "http://127.0.0.1:8787/" 2>/dev/null) ) &
node server.mjs

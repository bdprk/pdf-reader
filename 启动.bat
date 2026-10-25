@echo off
chcp 65001 >nul
cd /d %~dp0
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   [PDF 阅读器] 未检测到 Node.js
  echo   请先安装 Node.js：https://nodejs.org （安装后重启本窗口）
  echo.
  pause
  exit /b 1
)
echo.
echo   [PDF 阅读器] 正在启动，浏览器将自动打开…
echo.
node server.mjs
echo.
echo   [PDF 阅读器] 服务已停止。按任意键关闭窗口。
pause >nul

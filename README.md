# PDF 阅读器 · 论文阅读与批注

一个专注「读论文」的 PDF 阅读器：界面按 Axis 设计系统规范实现（语义色板、8/12px 圆角、80–320ms 动效曲线），
所有文件与批注**只保存在本机浏览器存储**中，不上传、不修改原始 PDF。

## 启动

### 桌面独立软件（推荐，Windows）

桌面上已有 **`PDF 阅读器.exe`**（约 107 MB，单文件便携版），**双击即用**，无需安装、无需联网、不依赖浏览器。

- 完整独立窗口、任务栏与窗口图标均为应用图标
- 内部自带静态服务器与 PDF 渲染引擎，断网可用
- 数据存于 `%APPDATA%\PDF 阅读器`，重装系统前可备份该目录

需要**双击 PDF 直接用本应用打开**（文件关联）时，运行 `dist\PDF阅读器-1.0.0.exe` 安装版，安装后在 PDF 文件上右键 → 打开方式 → 选择「PDF 阅读器」。

> 首次运行若出现 Windows SmartScreen 提示，选「更多信息 → 仍要运行」（个人签名应用未购买代码签名证书，属正常现象）。

### 网页版（跨平台 / 开发用）

- **Windows**：双击 `启动.bat`
- **macOS / Linux**：`./启动.command` 或 `node server.mjs`
- 然后浏览器打开 <http://127.0.0.1:8787>

> 网页版数据存在浏览器存储里，与桌面版相互独立。

## 核心功能

| 功能 | 操作 |
| --- | --- |
| 打开 PDF | 拖入窗口 / 选择文件 / 首页最近列表 |
| 阅读位置记忆 | 自动恢复上次的文档、页码、页内位置、缩放与工具状态 |
| 缩放 | 适应宽度 `1` / 适应页面 `2` / 实际大小 `0` / `+ -` / `Ctrl+滚轮` |
| 翻页 | `← →` / `PgUp PgDn` / `Home End` / 状态栏输入页码 |
| 目录 / 缩略图 / 书签 | 左侧边栏（`S` 开关）；`B` 添加书签 |
| 查找 | `Ctrl+F`，支持语音输入搜索词 |
| 文本 | 选中即复制；四色高亮；高亮可附文字/语音笔记 |
| **画画批注** | **在页面上按住右键约 0.3 秒即开始画，松开成笔**；也可在工具盘选画笔/荧光笔/橡皮擦后用左键画 |
| **语音笔记** | 工具栏麦克风或 `V`：边说边转文字 + 同步录音，笔记以 pin 形式落在页面上，可回放、可改文字 |
| 保存副本 | `Ctrl+S`：生成「原名_批注副本.pdf」（笔画/高亮/pin 绘入新文件），**原文件零改动** |
| 导出笔记 | 更多菜单 → Markdown（按页汇总高亮、语音转写、涂画统计） |
| 主题 / 反色 / 旋转 | `D` / `I` / `R` |

## 数据与隐私

- 文档字节、批注、语音录音、书签、会话均存于浏览器 IndexedDB（本机）。
- 「保存副本」才会写出新 PDF；任何时候都不会写回原文件。
- 清空某文档数据：首页最近列表卡片上的删除按钮。

## 目录结构

```
pdf-reader/
├── desktop/    main.js（Electron 主进程） preload.js   build.cjs（打包）
├── dist/       PDF阅读器-portable-1.0.0.exe（便携） PDF阅读器-1.0.0.exe（安装版）
├── 启动.bat / 启动.command / server.mjs   # 网页版启动与本地服务器（零依赖）
├── index.html / manifest.webmanifest / sw.js
├── css/  tokens.css（Axis 设计令牌） app.css
├── js/   main viewer annotate voice sidebar search export home store ui util icons
├── vendor/  pdf.js 6.4 + pdf-lib 1.17（含 CMaps/标准字体，中文 PDF 兼容）
├── icons/ 应用图标母版与各尺寸 PNG
└── samples/ 示例论文（可直接打开体验）
```

## 开发说明

- 前端为 ES Modules，需通过本地服务器访问（`file://` 不可用）；桌面版由 `desktop/main.js` 内置服务器承载。
- 重新打包：`node desktop/build.cjs all`（产物在 `dist/`）。
  - 打包依赖（Electron 与各构建工具）已本地化：Electron 用 `node_modules/electron/dist`，
    7zip / NSIS / winCodeSign 由 `desktop/bin-server.cjs` 从 `.builder-bin/` 提供，不依赖外网。
- 语音转写使用浏览器 Web Speech API（Chrome/Edge 最佳）；Electron 内若不可用则只保存录音并可回放。
- 麦克风需要 localhost 或 HTTPS 环境（桌面版内置服务器满足）。

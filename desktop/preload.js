/* PDF 阅读器 · 预加载脚本：向渲染器暴露最小化的桌面能力 */
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("desktop", {
  isDesktop: true,
  /** 订阅「用本应用打开 PDF」事件（文件关联/第二实例） */
  onOpenFile(cb) {
    ipcRenderer.on("open-file", (_e, filePath) => cb(filePath));
  },
  /** 读取本地 PDF 文件（主进程读取，绕过浏览器文件限制） */
  readPdf(filePath) {
    return ipcRenderer.invoke("read-pdf", filePath);
  },
});

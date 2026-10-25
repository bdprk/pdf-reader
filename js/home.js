/* PDF 阅读器 · 首页：最近文件 / 拖放打开 / 示例文档 */

import { $, el, fmtBytes, fmtTime } from "./util.js";
import { icon } from "./icons.js";
import * as store from "./store.js";
import { toast, showMenu } from "./ui.js";

export const home = {
  onOpen: null, // (bytes:ArrayBuffer, name:string) => void

  init() {
    $("#open-btn-home").addEventListener("click", () => $("#file-input").click());
    $("#sample-btn").addEventListener("click", () => home.openSample());
    home.renderRecent();

    /* 全局拖放 */
    let depth = 0;
    addEventListener("dragenter", (e) => {
      if (![...e.dataTransfer.types].includes("Files")) return;
      depth++;
      $("#drop-veil").hidden = false;
    });
    addEventListener("dragleave", () => {
      if (--depth <= 0) {
        depth = 0;
        $("#drop-veil").hidden = true;
      }
    });
    addEventListener("dragover", (e) => e.preventDefault());
    addEventListener("drop", (e) => {
      e.preventDefault();
      depth = 0;
      $("#drop-veil").hidden = true;
      const f = [...(e.dataTransfer.files || [])].find((x) => /\.pdf$/i.test(x.name));
      if (f) home.openFile(f);
      else toast("请拖入 PDF 文件", { type: "warn" });
    });
  },

  async renderRecent() {
    const list = $("#recent-list");
    const empty = $("#home-empty");
    list.innerHTML = "";
    const docs = await store.allDocs();
    const title = $("#home-title-text");
    const sub = $("#home-title-sub");
    if (!docs.length) {
      title.textContent = "开始阅读";
      sub.textContent = "打开一篇论文，剩下的交给PDF 阅读器";
      empty.hidden = false;
      return;
    }
    title.textContent = "继续阅读";
    const last = docs[0];
    sub.textContent = `上次读到《${(last.name || "").replace(/\.pdf$/i, "")}》第 ${last.lastPage || 1} 页 · ${fmtTime(last.lastOpenedAt)}`;
    empty.hidden = true;
    for (const d of docs) {
      const card = el("button", "recent-card");
      const pct = d.totalPages ? Math.round(((d.lastPage || 1) / d.totalPages) * 100) : 0;
      card.innerHTML = `
        <div class="rc-name"></div>
        <div class="rc-meta"><span class="rc-size"></span><span class="rc-time"></span></div>
        <div class="rc-progress"><i style="width:${pct}%"></i></div>
        <button class="icon-btn sm rc-del" title="移除">${icon("trash", { size: 14 })}</button>`;
      card.querySelector(".rc-name").textContent = d.name || "未命名文档";
      card.querySelector(".rc-size").textContent = `${fmtBytes(d.size || 0)} · ${d.totalPages || "?"} 页`;
      card.querySelector(".rc-time").textContent = `${fmtTime(d.lastOpenedAt)} · 第 ${d.lastPage || 1} 页`;
      card.addEventListener("click", (e) => {
        if (e.target.closest(".rc-del")) return;
        home.openDoc(d);
      });
      card.querySelector(".rc-del").addEventListener("click", async (e) => {
        e.stopPropagation();
        await store.delDoc(d.id);
        toast("已从列表移除");
        home.renderRecent();
      });
      list.appendChild(card);
    }
  },

  async openFile(file) {
    const buf = await file.arrayBuffer();
    home.onOpen?.(buf, file.name, file.size, file.lastModified);
  },

  async openDoc(rec) {
    if (!rec.bytes) {
      toast("文档数据已丢失，请重新打开文件", { type: "warn" });
      return;
    }
    const buf = await rec.bytes.arrayBuffer();
    home.onOpen?.(buf, rec.name, rec.size, rec.lastModified, { resume: rec });
  },

  async openSample() {
    try {
      const res = await fetch("samples/示例论文-自监督文档理解.pdf");
      if (!res.ok) throw new Error(res.status);
      const buf = await res.arrayBuffer();
      home.onOpen?.(buf, "示例论文-自监督文档理解.pdf", buf.byteLength, Date.now(), { sample: true });
    } catch {
      toast("示例文档加载失败", { type: "warn" });
    }
  },

  show() {
    $("#home").hidden = false;
    $("#reader").hidden = true;
    home.renderRecent();
  },

  hide() {
    $("#home").hidden = true;
    $("#reader").hidden = false;
  },
};

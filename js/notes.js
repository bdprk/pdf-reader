/* PDF 阅读器 · 右侧文字旁注栏（A10）
   - 笔记以文字卡片呈现，正文页面只保留小锚点（annotate.js 的 pin）
   - 支持定位原文、编辑、复制、筛选、删除、录音回放
   - 语音笔记与高亮笔记统一列出；切换文档后随 annot 数据刷新
*/

import { $, el, debounce } from "./util.js";
import { icon } from "./icons.js";
import { viewer } from "./viewer.js";
import { annot } from "./annotate.js";
import * as store from "./store.js";
import { toast } from "./ui.js";

export const notes = {
  open: false,
  _audio: null,
  _audioKey: null,

  init() {
    $("#notes-close").addEventListener("click", () => notes.close());
    $("#notes-filter").addEventListener("input", debounce(() => notes.render(), 200));
    $("#notes-panel").addEventListener("pointerdown", (e) => e.stopPropagation());
    // 旁注栏顶部「写笔记」：不经过麦克风，直接打字
    $("#notes-new")?.addEventListener("click", () => annot.startTextNote());

    annot.onPinActivated = (kind, id) => notes.revealNote(kind, id);
    annot.onNoteSaved = (kind, id) => notes.revealNote(kind, id);
    annot.onNotesChanged = () => notes.render();
    annot.openNotesPanel = () => notes.show();
  },

  reset() {
    notes.render();
  },

  toggle() {
    notes.open ? notes.close() : notes.show();
  },

  show() {
    notes.open = true;
    $("#notes-panel").classList.remove("closed");
    $("#btn-notes")?.classList.add("active");
    notes.render();
  },

  close() {
    notes.open = false;
    $("#notes-panel").classList.add("closed");
    $("#btn-notes")?.classList.remove("active");
  },

  /** 条目顺序与编号由 annot.indexEntries() 统一给出（页面锚点、导出用的是同一套） */
  entries() {
    return annot.indexEntries();
  },

  render() {
    const list = $("#notes-list");
    if (!list) return;
    list.innerHTML = "";
    const q = ($("#notes-filter").value || "").trim().toLowerCase();
    const all = notes.entries();
    const items = q
      ? all.filter(
          (e) =>
            e.text.toLowerCase().includes(q) ||
            e.quote.toLowerCase().includes(q) ||
            String(e.page) === q ||
            `#${e.num}` === q
        )
      : all;
    $("#notes-count").textContent = `${items.length}${q ? "/" + all.length : ""} 条`;
    if (!items.length) {
      list.appendChild(
        el(
          "div",
          "pane-empty",
          all.length
            ? "没有匹配的笔记"
            : "还没有笔记<br>按 <b>M</b> 或点上方「写笔记」直接打字；<br>选中正文后可以点「笔记」"
        )
      );
      return;
    }
    for (const e of items) list.appendChild(notes._card(e));
  },

  _card(e) {
    const card = el("div", "note-card");
    card.dataset.kind = e.kind;
    card.dataset.id = e.id;
    card.dataset.page = e.page;

    const head = el("div", "nc-head");
    const kindLabel = e.kind === "hl" ? "高亮笔记" : e.audioId ? "语音笔记" : "文字笔记";
    head.innerHTML = `
      <span class="nc-num">#${e.num}</span>
      <span class="nc-page"></span>
      <span class="nc-kind">${kindLabel}</span>
      <span class="nc-tools">
        <button class="icon-btn sm" data-act="locate" title="定位到原文">${icon("search", { size: 13 })}</button>
        <button class="icon-btn sm" data-act="cite" title="复制引用（带页码与编号）">${icon("quote", { size: 13 })}</button>
        <button class="icon-btn sm" data-act="copy" title="复制文字">${icon("copy", { size: 13 })}</button>
        <button class="icon-btn sm" data-act="delete" title="删除（Ctrl+Z 可撤销）">${icon("trash", { size: 13 })}</button>
      </span>`;
    head.querySelector(".nc-page").textContent = `第 ${e.page} 页`;
    if (e.t) card.title = `创建于 ${new Date(e.t).toLocaleString("zh-CN")}`;
    card.appendChild(head);

    if (e.quote) {
      const quote = el("div", "nc-quote");
      quote.textContent = e.quote.length > 120 ? e.quote.slice(0, 120) + "…" : e.quote;
      card.appendChild(quote);
    }

    const ta = el("textarea", "nc-text");
    ta.placeholder = e.kind === "hl" || !e.audioId ? "写下你的想法…" : "（无转写文字，可手动补充）";
    ta.rows = e.kind === "hl" ? 2 : 4;
    ta.value = e.text;
    ta.addEventListener("input", debounce(() => {
      const v = ta.value;
      if (e.kind === "note") {
        const n = annot.data.notes.find((x) => x.id === e.id);
        if (n) n.text = v;
      } else {
        const h = annot.data.highlights.find((x) => x.id === e.id);
        if (h) h.note = v;
      }
      annot._persist();
      // 同步页面锚点提示
      const pg = viewer.pages[e.page - 1];
      if (pg) annot._renderPins(pg);
    }, 400));
    ta.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    card.appendChild(ta);

    if (e.audioId) {
      const row = el("div", "nc-audio");
      row.innerHTML = `<button class="btn ghost sm" data-act="play">${icon("play", { size: 13 })}播放录音</button>`;
      row.querySelector('[data-act="play"]').addEventListener("click", () => notes._play(e.id, e.audioId, row));
      card.appendChild(row);
    }

    head.querySelector('[data-act="locate"]').addEventListener("click", () => notes.locate(e));
    head.querySelector('[data-act="cite"]').addEventListener("click", async () => {
      const doc = (annot.docName || "当前文档").replace(/\.pdf$/i, "");
      const parts = [`《${doc}》第 ${e.page} 页 [#${e.num}]`];
      if (e.quote) parts.push(`原文：「${e.quote}」`);
      if (e.text) parts.push(`笔记：${e.text}`);
      try {
        await navigator.clipboard.writeText(parts.join(" "));
        toast(`已复制引用 #${e.num}`, { type: "success" });
      } catch {
        toast("复制失败", { type: "warn" });
      }
    });
    head.querySelector('[data-act="copy"]').addEventListener("click", async () => {
      const text = [e.quote, e.text].filter(Boolean).join("\n");
      if (!text) return toast("没有可复制的文字", { type: "warn" });
      try {
        await navigator.clipboard.writeText(text);
        toast("已复制到剪贴板", { type: "success" });
      } catch {
        toast("复制失败", { type: "warn" });
      }
    });
    head.querySelector('[data-act="delete"]').addEventListener("click", () => {
      if (e.kind === "note") {
        annot.deleteNote(e.id);
        toast("已删除笔记（Ctrl+Z 可撤销）");
      } else {
        annot.deleteHighlight(e.id);
        toast("已删除高亮（Ctrl+Z 可撤销）");
      }
    });

    return card;
  },

  _play(key, audioId, row) {
    if (notes._audio && notes._audioKey === key) {
      notes._audio.pause();
      const oldUrl = notes._audio._url;
      notes._audio = null;
      notes._audioKey = null;
      if (oldUrl) URL.revokeObjectURL(oldUrl);
      row.querySelector("button").innerHTML = `${icon("play", { size: 13 })}播放录音`;
      return;
    }
    if (notes._audio) {
      const oldUrl = notes._audio._url;
      notes._audio.pause();
      notes._audio = null;
      notes._audioKey = null;
      if (oldUrl) URL.revokeObjectURL(oldUrl);
    }
    store.getAudio(audioId).then((a) => {
      if (!a) return toast("录音数据不存在", { type: "warn" });
      const url = URL.createObjectURL(a.blob);
      const audio = new Audio(url);
      audio._url = url;
      notes._audio = audio;
      notes._audioKey = key;
      audio.onended = () => {
        notes._audio = null;
        notes._audioKey = null;
        URL.revokeObjectURL(url);
        const btn = row.querySelector("button");
        if (btn) btn.innerHTML = `${icon("play", { size: 13 })}播放录音`;
      };
      row.querySelector("button").innerHTML = `${icon("stop", { size: 13 })}停止播放`;
      audio.play().catch(() => toast("播放失败", { type: "warn" }));
    });
  },

  /** 定位：跳页并把锚点/高亮滚到视口中部 */
  locate(e) {
    const p = viewer.pages[e.page - 1];
    if (!p) return;
    const area = $("#scroll-area");
    let target = p.el.offsetTop;
    if (e.kind === "note") {
      const n = annot.data.notes.find((x) => x.id === e.id);
      if (n && p.el.offsetHeight) target += n.y * p.el.offsetHeight - area.clientHeight / 2;
    } else {
      const h = annot.data.highlights.find((x) => x.id === e.id);
      if (h?.rects[0] && p.el.offsetHeight) target += h.rects[0].y * p.el.offsetHeight - area.clientHeight / 2;
    }
    area.scrollTo({ top: Math.max(0, target), behavior: "smooth" });
  },

  /** 页面锚点点击 → 打开旁注栏并闪烁对应卡片 */
  revealNote(kind, id) {
    notes.show();
    requestAnimationFrame(() => {
      const card = $(`#notes-list .note-card[data-kind="${kind}"][data-id="${id}"]`);
      if (!card) return;
      card.scrollIntoView({ block: "center", behavior: "smooth" });
      card.classList.add("flash");
      setTimeout(() => card.classList.remove("flash"), 1600);
    });
  },
};

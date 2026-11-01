/* PDF 阅读器 · 导出
   1) saveAnnotatedCopy：原始 PDF 拷入新文件并绘制批注（原文件零改动）。
      A04 交付契约：
        - 每条带文字的笔记/高亮 → 写入标准 PDF「文字批注」（Subtype: Text），
          中文以 UTF-16 存储，其他阅读器（Acrobat/Foxit/Edge 等）可直接查看；
        - 全部笔记另生成「笔记附页」（系统字体渲染位图，任何阅读器可见）；
        - 录音不写入 PDF（PDF 无法可靠内嵌可播放音频），保留在应用内，Markdown 导出可索引。
        - 页面锚点仍画小圆点；圆点不再是“笔记已导出”的唯一凭证。
   2) exportNotesMarkdown：把高亮/语音笔记/涂画汇总为 Markdown
*/

import { download } from "./util.js";
import { annot } from "./annotate.js";
import { toast } from "./ui.js";

const MARKER_ALPHA = 0.72;
const HL_ALPHA = 0.55;

/** 把翻译器成品 / babeldoc 中间产物名收敛回「原始文档」基名。
 *  翻译器成品为 <原名>_中文.pdf（见 PDF翻译 pdf_queue.pyw 的 OUTPUT_SUFFIX），
 *  babeldoc 中间产物为 .zh.mono/.dual/.glossary/.log、.decompressed、.no_watermark 等。
 *  无论打开的是原文 / <原名>_中文.pdf（中文版）/ 残留的 .zh.mono 中间稿，
 *  导出的批注 / 笔记都落到同一份干净的 <原名>_批注.pdf / <原名>_笔记.md。
 *  这样阅读器与翻译器才真正 combo：翻译器重翻只覆盖 <原名>_中文.pdf，
 *  阅读器导出的批注文件不会再被当成新原文二次翻译。 */
function sourceStem(name) {
  let base = String(name || annot.docName || "").replace(/\.pdf$/i, "");
  base = base
    .replace(/\.decompressed$/i, "")
    .replace(/\.no_watermark(\.[a-z]{2})?$/i, "")
    .replace(/\.zh\.(mono|dual|glossary|log)(\.[a-z]{2})?$/i, "")
    // 翻译器成品：<原名>_中文.pdf / <原名>_中文版.pdf → 收敛回 <原名>
    .replace(/_中文版?$/i, "");
  return base;
}

function hexToRgb(hex) {
  const m = hex.replace("#", "");
  const n = parseInt(m.length === 3 ? m.split("").map((c) => c + c).join("") : m, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** 在页面写入标准 Text 注释（弹层文字，Unicode） */
function addStickyNote(pdfDoc, page, { rect, title, contents, color }) {
  const { PDFName, PDFArray } = PDFLib;
  const [r, g, b] = color || [0.93, 0.4, 0.3];
  const annot = pdfDoc.context.obj({
    Type: "Annot",
    Subtype: "Text",
    Rect: rect,
    Contents: PDFLib.PDFHexString.fromText(contents || ""),
    T: PDFLib.PDFHexString.fromText(title || "笔记"),
    M: PDFLib.PDFString.of(new Date().toISOString()),
    F: 4, // Print
    C: [r, g, b],
    Name: "Comment",
    Open: false,
  });
  const ref = pdfDoc.context.register(annot);
  const annotsKey = PDFName.of("Annots");
  const existing = page.node.get(annotsKey);
  if (existing) {
    const arr = pdfDoc.context.lookup(existing);
    if (arr instanceof PDFArray) {
      arr.push(ref);
      return;
    }
  }
  const arr = pdfDoc.context.obj([ref]);
  page.node.set(annotsKey, pdfDoc.context.register(arr));
}

/** 把一张批注笔记列表渲染成附页 PNG（系统字体保证中文可见） */
function renderAppendixCanvas(entries, pageIndex, pageTotal, meta) {
  const W = 1190;
  const H = 1684; // A4 @144dpi
  const M = 96;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = "#171a1f";
  let y = M;

  const wrapText = (text, font, maxWidth) => {
    ctx.font = font;
    const lines = [];
    for (const raw of String(text).split("\n")) {
      let line = "";
      for (const ch of raw) {
        if (ctx.measureText(line + ch).width > maxWidth) {
          lines.push(line);
          line = ch;
        } else line += ch;
      }
      lines.push(line);
    }
    return lines;
  };
  const draw = (text, font, color = "#171a1f", indent = 0, lh) => {
    ctx.font = font;
    ctx.fillStyle = color;
    for (const ln of wrapText(text, font, W - M * 2 - indent)) {
      ctx.fillText(ln, M + indent, y);
      y += lh || 44;
    }
  };

  if (pageIndex === 0) {
    draw("阅读笔记附页", "600 46px system-ui, 'Microsoft YaHei', sans-serif", "#171a1f", 0, 60);
    draw(`导出自 PDF 阅读器 · ${meta.docName}`, "26px system-ui, 'Microsoft YaHei', sans-serif", "#5a6072", 0, 40);
    draw(`导出时间：${new Date().toLocaleString("zh-CN")}`, "26px system-ui, sans-serif", "#5a6072", 0, 40);
    draw(
      "说明：正文中的笔记位置有小圆点标记，并带标准文字批注（在支持批注的阅读器中点击即可查看全文）；本附页为全部笔记的完整文本。",
      "24px system-ui, sans-serif",
      "#8a90a0",
      0,
      38
    );
    y += 16;
    ctx.strokeStyle = "#e3e6ec";
    ctx.beginPath();
    ctx.moveTo(M, y);
    ctx.lineTo(W - M, y);
    ctx.stroke();
    y += 28;
  }

  for (const entry of entries) {
    if (y > H - M - 120) break; // 溢出由分页逻辑处理
    draw(`原文第 ${entry.pageNo} 页`, "600 30px system-ui, sans-serif", "#2f62e4", 0, 44);
    for (const item of entry.items) {
      const tag =
        item.kind === "highlight" ? (item.text ? "高亮笔记" : "高亮") : item.hasAudio ? "语音笔记" : "文字笔记";
      const head = `[#${item.num}] [${tag}]`;
      const quote = item.kind === "highlight" && item.quote ? `“${item.quote}”` : "";
      draw(`${head} ${quote}`.trim(), "600 26px system-ui, 'Microsoft YaHei', sans-serif", "#3b4152", 20, 38);
      if (item.kind !== "highlight" || item.text) {
        draw(item.text || "（仅录音，无转写文字）", "26px system-ui, 'Microsoft YaHei', sans-serif", "#171a1f", 40, 40);
      }
      if (item.hasAudio) draw("· 含语音录音（保留在应用内）", "22px system-ui, sans-serif", "#8a90a0", 40, 32);
    }
    y += 14;
  }
  draw(`— 第 ${pageIndex + 1} / ${pageTotal} 页 —`, "22px system-ui, sans-serif", "#aab0bd", 0, 30);
  return canvas;
}

/** 简单分页：估算每页可容纳的条目（按字符数），溢出续页 */
function paginate(entries, perPageBudget = 2600) {
  const pages = [];
  let cur = [];
  let used = 0;
  for (const e of entries) {
    const cost =
      60 + e.items.reduce((s, it) => s + 90 + Math.ceil(((it.quote ? it.quote.length : 0) + (it.text || "").length) / 40) * 40, 0);
    if (used + cost > perPageBudget && cur.length) {
      pages.push(cur);
      cur = [];
      used = 0;
    }
    cur.push(e);
    used += cost;
  }
  if (cur.length) pages.push(cur);
  return pages;
}

/** 收集全部有文字/录音的笔记条目（按页排序，带统一编号） */
function collectNoteEntries() {
  const map = new Map();
  const push = (pageNo, item) => {
    if (!map.has(pageNo)) map.set(pageNo, []);
    map.get(pageNo).push(item);
  };
  for (const n of annot.data.notes) {
    if (!n.text && !n.audioId) continue;
    push(n.page, {
      kind: "note",
      num: annot.numberOf("note", n.id),
      text: n.text || "",
      hasAudio: !!n.audioId,
      note: n,
    });
  }
  for (const h of annot.data.highlights) {
    if (!h.text && !h.note && !h.audioId) continue;
    push(h.page, {
      kind: "highlight",
      num: annot.numberOf("hl", h.id),
      quote: h.text || "",
      text: h.note || "",
      hasAudio: !!h.audioId,
      note: h,
    });
  }
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([pageNo, items]) => ({ pageNo, items }));
}

/** 保存带批注的副本 */
export async function saveAnnotatedCopy(bytes, baseName) {
  if (!window.PDFLib) {
    toast("导出组件未加载", { type: "warn" });
    return;
  }
  const { PDFDocument, rgb } = PDFLib;
  let src;
  try {
    src = await PDFDocument.load(bytes);
  } catch (e) {
    toast("无法解析原文件（可能已加密）", { type: "warn" });
    return;
  }
  const out = await PDFDocument.create();
  const copied = await out.copyPages(src, src.getPageIndices());
  for (const p of copied) out.addPage(p);
  const pages = out.getPages();

  const counts = { strokes: 0, highlights: 0, notes: 0, textNotes: 0 };
  for (const p of copied) {
    const idx = pages.indexOf(p);
    const pageNo = idx + 1;
    const { width: pw, height: ph } = p.getSize();
    const rot = p.getRotation().angle;
    const toPt = (fx, fy) => {
      // 页面比例坐标 → PDF 点坐标（考虑旋转）
      let x = fx * pw;
      let y = ph - fy * ph;
      if (rot === 90) return { x: y, y: ph - x };
      if (rot === 180) return { x: pw - x, y: y };
      if (rot === 270) return { x: y, y: x };
      return { x, y };
    };

    /* 涂画笔画 */
    for (const s of annot.data.strokes) {
      if (s.page !== pageNo || s.points.length < 1) continue;
      const [r, g, b] = hexToRgb(s.color);
      const thickness = Math.max(0.6, s.w * pw);
      const opacity = s.tool === "marker" ? MARKER_ALPHA : 1;
      for (let i = 0; i < s.points.length - 1; i++) {
        const a = toPt(s.points[i][0], s.points[i][1]);
        const b2 = toPt(s.points[i + 1][0], s.points[i + 1][1]);
        p.drawLine({
          start: a,
          end: b2,
          thickness,
          color: rgb(r / 255, g / 255, b / 255),
          opacity,
        });
      }
      if (s.points.length === 1) {
        const a = toPt(s.points[0][0], s.points[0][1]);
        p.drawCircle({
          x: a.x,
          y: a.y,
          size: thickness / 2,
          color: rgb(r / 255, g / 255, b / 255),
          opacity,
        });
      }
      counts.strokes++;
    }

    /* 高亮矩形 + 文字批注 */
    for (const h of annot.data.highlights) {
      if (h.page !== pageNo) continue;
      const [r, g, b] = hexToRgb(h.color);
      for (const rect of h.rects) {
        const a = toPt(rect.x, rect.y + rect.h);
        const w = rect.w * pw;
        const hh = rect.h * ph;
        p.drawRectangle({
          x: a.x,
          y: a.y,
          width: w,
          height: hh,
          color: rgb(r / 255, g / 255, b / 255),
          opacity: HL_ALPHA,
        });
      }
      if (h.note || h.text) {
        const first = h.rects[0];
        if (first) {
          const c = toPt(first.x + first.w / 2, first.y);
          addStickyNote(out, p, {
            rect: [c.x - 6, c.y - 6, c.x + 6, c.y + 6],
            title: `笔记 [#${annot.numberOf("hl", h.id)}] · 高亮 · 原文第 ${pageNo} 页`,
            contents: (h.text ? `“${h.text}”\n` : "") + (h.note || ""),
            color: hexToRgb(h.color).map((v) => v / 255),
          });
          counts.textNotes++;
        }
      }
      counts.highlights++;
    }

    /* 语音笔记：锚点圆点 + 文字批注 */
    for (const n of annot.data.notes) {
      if (n.page !== pageNo) continue;
      const a = toPt(n.x, n.y);
      p.drawCircle({
        x: a.x,
        y: a.y,
        size: 5,
        color: rgb(47 / 255, 98 / 255, 228 / 255),
        opacity: 0.95,
      });
      p.drawCircle({
        x: a.x,
        y: a.y,
        size: 2.2,
        color: rgb(1, 1, 1),
        opacity: 1,
      });
      if (n.text) {
        addStickyNote(out, p, {
          rect: [a.x - 7, a.y - 7, a.x + 7, a.y + 7],
          title: `笔记 [#${annot.numberOf("note", n.id)}] · 原文第 ${pageNo} 页`,
          contents: n.text,
          color: [47 / 255, 98 / 255, 228 / 255],
        });
        counts.textNotes++;
      }
      counts.notes++;
    }
  }

  /* 笔记附页（A04：中文文字在任何阅读器可见） */
  let appendixPages = 0;
  const entries = collectNoteEntries();
  if (entries.length) {
    try {
      const groups = paginate(entries);
      for (let i = 0; i < groups.length; i++) {
        const png = await out.embedPng(renderAppendixCanvas(groups[i], i, groups.length, { docName: baseName }).toDataURL("image/png"));
        const page = out.addPage([595.28, 841.89]);
        page.drawImage(png, { x: 0, y: 0, width: 595.28, height: 841.89 });
        appendixPages++;
      }
    } catch (e) {
      console.warn("appendix export failed", e);
    }
  }

  const bytes2 = await out.save();
  const name = `${sourceStem(baseName)}_批注.pdf`;
  download(new Blob([bytes2], { type: "application/pdf" }), name);
  const parts = ["原文件未改动"];
  if (counts.textNotes) parts.push(`${counts.textNotes} 条文字批注`);
  if (appendixPages) parts.push(`${appendixPages} 页笔记附页`);
  if (counts.notes || annot.data.highlights.some((h) => h.audioId)) parts.push("录音保留在应用内");
  toast(`副本已保存：${name}（${parts.join("，")}）`, { type: "success", duration: 4200 });
  return { ...counts, appendixPages, bytes: bytes2, name };
}

/** 导出 Markdown 笔记（编号与阅读器内锚点、旁注栏一致，可直接引用） */
export function exportNotesMarkdown(baseName) {
  const { strokes, highlights, notes } = annot.data;
  const docName = (baseName || annot.docName || "文档").replace(/\.pdf$/i, "");
  const lines = [];
  lines.push(`# 《${docName}》阅读笔记`);
  lines.push("");
  lines.push(
    `> 导出于 ${new Date().toLocaleString("zh-CN")} · 共 ${highlights.length} 条高亮、${notes.length} 条笔记、${strokes.length} 笔涂画`
  );
  lines.push("> 编号 #1、#2… 与阅读器里的页面锚点、右侧旁注栏一一对应，可直接用来标注引用。");
  lines.push("> 「保存副本」会把笔记文字写入 PDF 标准批注与笔记附页；录音不写入 PDF，保留在应用内可回放。");
  lines.push("");

  const pages = [...new Set([...highlights.map((h) => h.page), ...notes.map((n) => n.page)])].sort(
    (a, b) => a - b
  );
  for (const pg of pages) {
    lines.push(`## 第 ${pg} 页`);
    lines.push("");
    for (const h of highlights.filter((x) => x.page === pg)) {
      const num = annot.numberOf("hl", h.id);
      lines.push(`- **[#${num}] 高亮** ${h.text ? `"${h.text}"` : "（区域高亮）"}`);
      if (h.note) lines.push(`  - 笔记：${h.note}`);
      if (h.audioId) lines.push(`  - 🎙 含语音录音`);
    }
    for (const n of notes.filter((x) => x.page === pg)) {
      const num = annot.numberOf("note", n.id);
      const tag = n.audioId ? "语音笔记" : "文字笔记";
      lines.push(`- **[#${num}] ${tag}** ${n.text || "（仅录音，无转写文字）"}`);
    }
    const pageStrokes = strokes.filter((s) => s.page === pg);
    if (pageStrokes.length) {
      lines.push(
        `- *[涂画]* ${pageStrokes.length} 笔（${pageStrokes.filter((s) => s.tool === "marker").length} 荧光 / ${pageStrokes.filter((s) => s.tool === "pen").length} 画笔）`
      );
    }
    lines.push("");
  }
  if (!pages.length) lines.push("（还没有任何批注）", "");

  /* 引用清单：写论文时可以直接把这一节贴到参考文献/脚注里 */
  const idx = annot.indexEntries();
  if (idx.length) {
    lines.push("---", "", "## 引用清单", "");
    for (const e of idx) {
      const src = e.quote ? `原文「${e.quote}」` : "（页内位置见阅读器锚点）";
      const note = e.text ? `　笔记：${e.text}` : "";
      lines.push(`- [#${e.num}] 《${docName}》第 ${e.page} 页，${src}${note}`);
    }
    lines.push("");
  }

  const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
  download(blob, `${sourceStem(baseName)}_笔记.md`);
  toast("笔记已导出为 Markdown（含引用清单）", { type: "success" });
}

/* PDF 阅读器 · 导出
   1) saveAnnotatedCopy：把原始 PDF 拷入新文件并绘制批注 → 下载副本（原文件零改动）
   2) exportNotesMarkdown：把高亮/语音笔记/涂画汇总为 Markdown
*/

import { download, uid } from "./util.js";
import { viewer } from "./viewer.js";
import { annot } from "./annotate.js";
import { toast } from "./ui.js";

const MARKER_ALPHA = 0.72;
const HL_ALPHA = 0.55;

function hexToRgb(hex) {
  const m = hex.replace("#", "");
  const n = parseInt(m.length === 3 ? m.split("").map((c) => c + c).join("") : m, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** 保存带批注的副本 */
export async function saveAnnotatedCopy(bytes, baseName) {
  if (!window.PDFLib) {
    toast("导出组件未加载", { type: "warn" });
    return;
  }
  const { PDFDocument, rgb, degrees } = PDFLib;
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

  const counts = { strokes: 0, highlights: 0, notes: 0 };
  for (const p of copied) {
    const idx = out.getPages().indexOf(p);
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

    /* 高亮矩形 */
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
      counts.highlights++;
    }

    /* 语音笔记 pin：小圆点标记 */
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
      counts.notes++;
    }
  }

  const bytes2 = await out.save();
  const name = `${baseName.replace(/\.pdf$/i, "")}_批注副本.pdf`;
  download(new Blob([bytes2], { type: "application/pdf" }), name);
  toast(`副本已保存：${name}（原文件未改动）`, { type: "success", duration: 3600 });
  return counts;
}

/** 导出 Markdown 笔记 */
export function exportNotesMarkdown(baseName) {
  const { strokes, highlights, notes } = annot.data;
  const lines = [];
  lines.push(`# 《${baseName}》阅读笔记`);
  lines.push("");
  lines.push(`> 导出于 ${new Date().toLocaleString("zh-CN")} · 共 ${highlights.length} 条高亮、${notes.length} 条语音笔记、${strokes.length} 笔涂画`);
  lines.push("> 语音笔记的录音保存在应用内；PDF 副本中对应位置有蓝色圆点标记。");
  lines.push("");

  const pages = [...new Set([...highlights.map((h) => h.page), ...notes.map((n) => n.page)])].sort(
    (a, b) => a - b
  );
  for (const pg of pages) {
    lines.push(`## 第 ${pg} 页`);
    lines.push("");
    for (const h of highlights.filter((x) => x.page === pg)) {
      lines.push(`- **[高亮]** ${h.text ? `"${h.text}"` : "（区域高亮）"}`);
      if (h.note) lines.push(`  - 笔记：${h.note}`);
      if (h.audioId) lines.push(`  - 🎙 含语音录音`);
    }
    for (const n of notes.filter((x) => x.page === pg)) {
      lines.push(`- **[语音笔记]** ${n.text || "（无转写文本，含录音）"}`);
    }
    const pageStrokes = strokes.filter((s) => s.page === pg);
    if (pageStrokes.length) {
      lines.push(`- *[涂画]* ${pageStrokes.length} 笔（${pageStrokes.filter((s) => s.tool === "marker").length} 荧光 / ${pageStrokes.filter((s) => s.tool === "pen").length} 画笔）`);
    }
    lines.push("");
  }
  if (!pages.length) lines.push("（还没有任何批注）", "");
  const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
  download(blob, `${baseName.replace(/\.pdf$/i, "")}_笔记.md`);
  toast("笔记已导出为 Markdown", { type: "success" });
}

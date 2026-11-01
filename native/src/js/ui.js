/* PDF 阅读器 · UI 基础：主题、Toast、菜单、帮助浮层、加载条 */

import { $, $$, el } from "./util.js";
import { icon } from "./icons.js";

/* ---------- 主题 ---------- */

const THEME_KEY = "pdf-reader-theme";

export function getTheme() {
  return localStorage.getItem(THEME_KEY) || "light";
}

export function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem(THEME_KEY, t);
  $$(".js-theme-btn").forEach((btn) => {
    btn.innerHTML = icon(t === "dark" ? "sun" : "moon");
    btn.title = t === "dark" ? "切换到浅色 (D)" : "切换到深色 (D)";
  });
}

export function toggleTheme() {
  const next = getTheme() === "dark" ? "light" : "dark";
  applyTheme(next);
  return next;
}

export function initTheme() {
  const saved = localStorage.getItem(THEME_KEY);
  if (!saved) {
    const sys = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    applyTheme(sys);
  } else {
    applyTheme(saved);
  }
}

/* ---------- Toast ---------- */

export function toast(msg, { type = "info", duration = 2600 } = {}) {
  const root = $("#toast-root");
  if (!root) return;
  const t = el("div", `toast ${type}`);
  const iconName = type === "success" ? "check" : type === "warn" ? "sparkle" : "sparkle";
  t.innerHTML = `${icon(iconName, { size: 14 })}<span></span>`;
  t.querySelector("span").textContent = msg;
  root.appendChild(t);
  setTimeout(() => {
    t.classList.add("out");
    t.addEventListener("animationend", () => t.remove(), { once: true });
  }, duration);
}

/* ---------- 通用浮动菜单 ---------- */

let openMenuEl = null;

export function closeMenus() {
  if (openMenuEl) {
    openMenuEl.remove();
    openMenuEl = null;
    document.removeEventListener("pointerdown", onMenuOutside, true);
  }
}

function onMenuOutside(e) {
  if (openMenuEl && !openMenuEl.contains(e.target)) closeMenus();
}

/**
 * 在 (x, y) 处弹出菜单
 * @param {Array<{icon?:string,label:string,key?:string,danger?:boolean,sep?:boolean,onClick?:Function}>} items
 */
export function showMenu(items, x, y) {
  closeMenus();
  const m = el("div", "menu");
  for (const it of items) {
    if (it.sep) {
      m.appendChild(el("div", "menu-sep"));
      continue;
    }
    const b = el("button", "menu-item" + (it.danger ? " danger" : ""));
    b.innerHTML = `${it.icon ? icon(it.icon, { size: 15 }) : '<span style="width:15px"></span>'}<span></span>${
      it.key ? `<span class="mi-key">${it.key}</span>` : ""
    }`;
    b.querySelector("span:nth-of-type(1)").textContent = it.label;
    b.addEventListener("click", () => {
      closeMenus();
      it.onClick?.();
    });
    m.appendChild(b);
  }
  document.body.appendChild(m);
  // 视口内翻转
  const r = m.getBoundingClientRect();
  const px = Math.min(x, innerWidth - r.width - 8);
  const py = Math.min(y, innerHeight - r.height - 8);
  m.style.left = Math.max(8, px) + "px";
  m.style.top = Math.max(8, py) + "px";
  openMenuEl = m;
  document.addEventListener("pointerdown", onMenuOutside, true);
  return m;
}

/* ---------- 加载进度条 ---------- */

let loadTimer = null;
export function loadBar(active) {
  const bar = $("#load-bar");
  if (!bar) return;
  clearInterval(loadTimer);
  if (active) {
    bar.style.opacity = "1";
    bar.style.width = "6%";
    loadTimer = setInterval(() => {
      const cur = parseFloat(bar.style.width) || 0;
      if (cur < 82) bar.style.width = cur + Math.random() * 9 + "%";
    }, 220);
  } else {
    bar.style.width = "100%";
    setTimeout(() => {
      bar.style.opacity = "0";
      setTimeout(() => (bar.style.width = "0"), 320);
    }, 160);
  }
}

/* ---------- 快捷键帮助 ---------- */

const SHORTCUTS = [
  ["打开文件", "Ctrl + O"],
  ["切换标签页", "Ctrl + Tab"],
  ["打开新标签", "Ctrl + T"],
  ["关闭当前标签", "Ctrl + W"],
  ["跳到第 N 个标签", "Ctrl + 1…9"],
  ["查找", "Ctrl + F"],
  ["保存批注副本", "Ctrl + S"],
  ["撤销批注", "Ctrl + Z"],
  ["文字笔记（打字）", "M"],
  ["添加书签", "B"],
  ["笔记旁注栏", "N"],
  ["专注阅读（隐藏顶栏）", "T"],
  ["切换主题", "D"],
  ["反色显示", "I"],
  ["旋转页面", "R"],
  ["适应宽度 / 页面", "1 / 2"],
  ["放大 / 缩小", "+ / -"],
  ["实际大小", "0"],
  ["上/下 一页", "← / →"],
  ["翻页", "PgUp / PgDn"],
  ["文首 / 文末", "Home / End"],
  ["侧栏", "S"],
  ["右键长按画画", "按住右键"],
  ["退出工具/面板", "Esc"],
  ["本帮助", "?"],
];

export function showShortcuts() {
  const old = $("#shortcuts-overlay");
  if (old) {
    old.remove();
    return;
  }
  const ov = el("div", "");
  ov.id = "shortcuts-overlay";
  const card = el("div", "sc-card");
  card.innerHTML = `<h2>快捷键</h2>
    <p class="sc-sub">PDF 阅读器面向论文阅读：所有批注与阅读位置只保存在本机浏览器存储中，原始 PDF 文件不会被修改；
    「保存副本」会另存为一个带批注的新文件。</p>
    <p class="sc-sub">批注怎么显示：正文里的彩色块是<strong>高亮</strong>；带数字的小圆点是<strong>笔记锚点</strong>，
    点它右侧旁注栏会跳到对应卡片。每条批注都有编号（#1、#2…），页面锚点、旁注栏、导出文件用的是同一套编号。</p>
    <p class="sc-sub">怎么引用：旁注栏卡片右上角的「引用」会复制
    <code>《文档名》第 3 页 [#2] 原文「…」笔记：…</code> 这样一行文字，可直接粘进论文或笔记；
    「保存副本」写入 PDF 标准批注 + 笔记附页，导出 Markdown 末尾还会附一份<strong>引用清单</strong>。</p>`;
  const grid = el("div", "sc-grid");
  for (const [label, key] of SHORTCUTS) {
    const row = el("div", "sc-row");
    row.innerHTML = `<span></span><kbd></kbd>`;
    row.querySelector("span").textContent = label;
    row.querySelector("kbd").textContent = key;
    grid.appendChild(row);
  }
  card.appendChild(grid);
  const foot = el("div", "sc-close");
  foot.innerHTML = `<button class="btn primary sm">知道了</button>`;
  foot.querySelector("button").addEventListener("click", () => ov.remove());
  card.appendChild(foot);
  ov.appendChild(card);
  ov.addEventListener("pointerdown", (e) => {
    if (e.target === ov) ov.remove();
  });
  document.body.appendChild(ov);
}

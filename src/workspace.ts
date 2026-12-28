/**
 * 画布侧栏「工作区」面板
 *
 * 点侧栏「工作区」按钮 → 侧栏撑到窗口约 15%（1.5/8.5），显示文件浏览：
 * 「选择…」选目录后**递归列出该目录下的所有文件**（图片/视频显示缩略图），
 * Alt+滚轮缩放缩略图，点击文件可放大预览。
 * 选择会写入项目的 workspace-store（agent 用同一个 current 作为 cwd）。
 */

import { invoke } from "@tauri-apps/api/core";
import { loadWorkspace, setWorkspace } from "./workspace-store";
import { forceOpenSidebar, restoreSidebar } from "./shell";
import "./workspace.css";

const IMG_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i;
const VID_RE = /\.(mp4|webm|mov|m4v|avi|mkv)$/i;
let thumb = 84;

/* ---- 自动刷新：检测目录内容变化，有新文件就自动拉取 ---- */

/** 当前所在目录 */
let currentDir = "";
/** 当前目录的指纹（内容没变就不重绘） */
let currentFp = "";
/** 轮询间隔（毫秒） */
const REFRESH_MS = 4000;
/** 轮询定时器 */
let refreshTimer: number | null = null;
/** 正在刷新中，避免叠加 */
let refreshing = false;
/**
 * 已生成的缩略图 dataURL 缓存：路径 → dataURL。
 * 自动刷新会重建列表，复用缓存能避免重新调 python 生成缩略图、也不会闪。
 */
const thumbCache = new Map<string, string>();

/**
 * 检查当前目录有没有变化，变了就静默重载。
 * 用「指纹」判断（Rust 侧只 stat、不读内容，很快）。
 */
async function checkAndRefresh(): Promise<void> {
  if (!currentDir || refreshing) return;
  refreshing = true;
  try {
    const fp = await invoke<string>("fs_dir_fingerprint", { path: currentDir });
    if (fp && fp !== currentFp) {
      // 内容变了：静默重载当前目录
      const filesEl = document.getElementById("mori-ws-files");
      if (filesEl) await loadDir(currentDir, filesEl, true);
    }
  } catch {
    /* 目录可能已被删除，忽略 */
  } finally {
    refreshing = false;
  }
}

function startRefresh(): void {
  if (refreshTimer !== null) return;
  refreshTimer = window.setInterval(() => void checkAndRefresh(), REFRESH_MS);
}

function stopRefresh(): void {
  if (refreshTimer === null) return;
  window.clearInterval(refreshTimer);
  refreshTimer = null;
}

/** 文件夹图标 */
const ICON_FOLDER = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`;

interface DirEntry {
  name: string;
  path: string;
  isDir: boolean;
  relPath?: string;
  depth?: number;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    (({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }) as Record<string, string>)[c] ?? c,
  );
}
function escapeAttr(s: string): string {
  return s.replace(/"/g, "&quot;");
}

function getCurrentWorkspace(): string {
  try {
    return loadWorkspace().current;
  } catch {
    return "";
  }
}

/** 按扩展名给一个图标（不同类型不同图形/颜色） */
function iconFor(name: string): string {
  const lower = name.toLowerCase();
  if (IMG_RE.test(lower)) {
    return `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="M4 18l5-5 4 4 3-3 4 4"/></svg>`;
  }
  if (VID_RE.test(lower)) {
    return `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="12" height="12" rx="2.5"/><path d="M15 11l6-3v8l-6-3z"/></svg>`;
  }
  if (/\.(mp3|wav|m4a|aac|flac|ogg|opus)$/i.test(lower)) {
    return `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V6l10-2v12"/><circle cx="6" cy="18" r="3"/><circle cx="16" cy="16" r="3"/></svg>`;
  }
  if (/\.(pdf)$/i.test(lower)) {
    return `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>`;
  }
  if (/\.(zip|rar|7z|tar|gz)$/i.test(lower)) {
    return `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8"/><rect x="2" y="4" width="20" height="4" rx="1"/><path d="M10 12h4"/></svg>`;
  }
  if (/\.(doc|docx|txt|md|rtf)$/i.test(lower)) {
    return `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M8 13h8M8 17h5"/></svg>`;
  }
  if (/\.(py|js|ts|json|html|css|sh|bat|ps1)$/i.test(lower)) {
    return `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l-5-6 5-6M15 6l5 6-5 6"/></svg>`;
  }
  return `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>`;
}

/**
 * 读取媒体为 dataURL（asset 协议没启用，只能走 IPC 读）。
 * 图片 → <img>；视频 → <video preload="metadata">（浏览器会显示第一帧当缩略图）。
 *
 * 图片走 fs_make_thumbnail（先缩到 160px 再编码），不读原图 ——
 * 读原图的话一张 5MB 图就是 6.7MB base64，几百个文件直接把界面卡死。
 */
async function loadThumb(path: string, holder: HTMLElement, isVideo: boolean): Promise<void> {
  try {
    // 命中缓存直接用（自动刷新重渲染时不重复生成、不闪烁）
    const cached = thumbCache.get(path);
    if (cached) {
      if (isVideo) {
        const v = document.createElement("video");
        v.className = "mori-ws-thumb-video";
        v.src = cached;
        v.muted = true;
        v.playsInline = true;
        v.preload = "metadata";
        holder.innerHTML = "";
        holder.appendChild(v);
      } else {
        holder.innerHTML = `<img src="${cached}" alt="" />`;
      }
      return;
    }
    if (isVideo) {
      // 视频读原文件（浏览器自己解第一帧），但只读一次
      const url = await invoke<string>("fs_read_media_data_url", { path });
      if (!url) return;
      thumbCache.set(path, url);
      const v = document.createElement("video");
      v.className = "mori-ws-thumb-video";
      v.src = url;
      v.muted = true;
      v.playsInline = true;
      v.preload = "metadata";
      v.addEventListener("loadeddata", () => {
        try {
          v.currentTime = Math.min(0.5, (v.duration || 1) / 4);
        } catch {
          /* 某些格式不支持 seek，忽略 */
        }
      });
      holder.innerHTML = "";
      holder.appendChild(v);
      return;
    }
    const url = await invoke<string>("fs_make_thumbnail", { path, maxEdge: 160 });
    if (!url) return;
    thumbCache.set(path, url);
    holder.innerHTML = `<img src="${url}" alt="" />`;
  } catch {
    /* 读不出就留图标 */
  }
}

/** 打开大图预览 */
function openPreview(path: string, name: string, url: string): void {
  document.getElementById("mori-ws-preview")?.remove();
  const box = document.createElement("div");
  box.id = "mori-ws-preview";
  box.className = "mori-ws-preview";
  const isVideo = VID_RE.test(name);
  box.innerHTML = `
    <div class="mori-ws-preview-panel">
      <div class="mori-ws-preview-head">
        <span class="mori-ws-preview-name" title="${escapeAttr(path)}">${escapeHtml(name)}</span>
        <button type="button" class="mori-ws-preview-close" title="关闭">×</button>
      </div>
      <div class="mori-ws-preview-body">
        ${isVideo ? `<video src="${url}" controls playsinline></video>` : `<img src="${url}" alt="" />`}
      </div>
    </div>`;
  document.getElementById("mori-window")?.appendChild(box);
  const close = () => box.remove();
  box.querySelector(".mori-ws-preview-close")?.addEventListener("click", close);
  box.addEventListener("click", (e) => {
    if (e.target === box) close();
  });
}

/**
 * 渲染目录树：像资源管理器那样按层级展示。
 *
 *   · 目录行：可点击折叠/展开（记住展开状态）
 *   · 文件：缩略图卡片（图片/视频有预览图），可点开、可拖进画布
 *
 * Rust 侧已经过滤掉了 word/txt 之类的纯文本文档，只留媒体类文件。
 */
/**
 * 渲染当前目录内容：资源管理器式。
 *
 *   · 目录：双击进入下一层；单击只选中
 *   · 文件：缩略图卡片，双排网格
 *
 * 路径显示在面包屑（pathEl）里，点「‹」回上一层。
 */
function renderFiles(
  entries: DirEntry[],
  filesEl: HTMLElement,
  onEnterDir: (path: string) => void,
): void {
  const dirs = entries.filter((e) => e.isDir);
  const files = entries.filter((e) => !e.isDir);
  if (!dirs.length && !files.length) {
    filesEl.innerHTML = `<div class="mori-ws-empty">此目录没有可显示的文件</div>`;
    return;
  }

  const dirHtml = dirs
    .map((d, i) => {
      const safeName = escapeHtml(d.name);
      const safePath = escapeAttr(d.path);
      return `<div class="mori-ws-dir" title="${safePath}" data-path="${safePath}" style="--i:${i}">
          <span class="mori-ws-dir-icon">${ICON_FOLDER}</span>
          <span class="mori-ws-dir-name">${safeName}</span>
        </div>`;
    })
    .join("");

  const fileHtml = files
    .map((f, i) => {
      const safeName = escapeHtml(f.name);
      const safePath = escapeAttr(f.path);
      const isMedia = IMG_RE.test(f.name) || VID_RE.test(f.name);
      const icon = `<div class="mori-ws-fileicon">${iconFor(f.name)}</div>`;
      // 索引偏移目录数量，让文件夹和文件连成一个连续的逐个弹出序列
      const idx = dirs.length + i;
      if (isMedia) {
        return `<div class="mori-ws-file is-media" title="${safePath}" data-path="${safePath}" data-name="${safePath}" style="--i:${idx}">
            <div class="mori-ws-thumb" data-src="${safePath}" data-name="${safePath}">${icon}</div>
            <div class="mori-ws-filename">${safeName}</div>
          </div>`;
      }
      return `<div class="mori-ws-file" title="${safePath}" data-path="${safePath}" data-name="${safePath}" style="--i:${idx}">
          ${icon}
          <div class="mori-ws-filename">${safeName}</div>
        </div>`;
    })
    .join("");

  filesEl.innerHTML = `${dirHtml ? `<div class="mori-ws-section">${dirHtml}</div>` : ""}
    ${fileHtml ? `<div class="mori-ws-section is-files">${fileHtml}</div>` : ""}`;

  // 目录：双击进入下一层
  filesEl.querySelectorAll<HTMLElement>(".mori-ws-dir").forEach((el) => {
    el.addEventListener("dblclick", () => {
      const p = el.dataset.path;
      if (p) onEnterDir(p);
    });
  });

  // 绑定文件卡片：点击预览 / 拖拽
  filesEl.querySelectorAll<HTMLElement>(".mori-ws-file").forEach((el) => {
    const path = el.dataset.path ?? "";
    const name = el.dataset.name ?? "";
    el.draggable = true;
    el.addEventListener("dragstart", (ev) => {
      ev.dataTransfer?.setData("application/x-mori-file", path);
      ev.dataTransfer?.setData("text/plain", path);
      if (ev.dataTransfer) ev.dataTransfer.effectAllowed = "copy";
      el.classList.add("is-dragging");
    });
    el.addEventListener("dragend", () => el.classList.remove("is-dragging"));

    el.addEventListener("click", async () => {
      if (!path) return;
      if (IMG_RE.test(name) || VID_RE.test(name)) {
        try {
          const url = await invoke<string>("fs_read_media_data_url", { path });
          if (url) openPreview(path, name, url);
        } catch {
          /* 读不出就不预览 */
        }
        return;
      }
      try {
        await invoke("fs_open_with_default", { path });
      } catch {
        /* 没实现就静默 */
      }
    });
  });

  // 分批加载缩略图：每帧最多 8ms，避免一次几百个 IPC 打满主线程
  const thumbEls = Array.from(filesEl.querySelectorAll<HTMLElement>(".mori-ws-thumb"));
  let ti = 0;
  const pump = (): void => {
    const t0 = performance.now();
    while (ti < thumbEls.length && performance.now() - t0 < 8) {
      const el = thumbEls[ti++];
      const p = el.dataset.src;
      const n = el.dataset.name ?? "";
      if (p) void loadThumb(p, el, VID_RE.test(n));
    }
    if (ti < thumbEls.length) requestAnimationFrame(pump);
  };
  requestAnimationFrame(pump);
}

/** 取父目录（跨平台） */
function parentOf(p: string): string {
  const norm = p.replace(/[\\/]+$/, "");
  const idx = Math.max(norm.lastIndexOf("\\"), norm.lastIndexOf("/"));
  if (idx <= 0) return norm.slice(0, 2) || norm; // 盘符根
  return norm.slice(0, idx);
}

/** 路径的最后一段（面包屑末级） */
function lastSegment(p: string): string {
  const norm = p.replace(/[\\/]+$/, "");
  const parts = norm.split(/[\\/]/);
  return parts[parts.length - 1] || norm;
}

/**
 * 加载并渲染某个目录（资源管理器式：只显示当前层）。
 *
 * · 目录双击 → 进入下一层
 * · 面包屑左侧「↑」→ 回上一层
 * · silent = true 时不清空列表（自动刷新用，避免闪烁）
 */
async function loadDir(
  path: string,
  filesEl: HTMLElement,
  silent = false,
  /** 切换方向：1=进入子目录（从右滑入），-1=返回上一层（从左滑入），0=无动画 */
  dir: 1 | -1 | 0 = 0,
): Promise<void> {
  const crumb = document.getElementById("mori-ws-crumb");
  const upBtn = document.getElementById("mori-ws-up") as HTMLButtonElement | null;
  currentDir = path;
  if (crumb) {
    crumb.textContent = path;
    crumb.title = path;
  }
  // 到达根目录（盘符）时禁用「上一级」
  const parent = parentOf(path);
  const atRoot = parent === path || /^[A-Za-z]:$/.test(parent);
  if (upBtn) {
    upBtn.hidden = !path;
    upBtn.disabled = atRoot;
  }
  if (!silent) filesEl.innerHTML = `<div class="mori-ws-empty">加载中…</div>`;
  try {
    // 只读当前这一层（子目录双击才进去），已过滤掉 word/txt 之类
    const entries = await invoke<DirEntry[]>("fs_read_dir", { path });
    renderFiles(entries, filesEl, (next) => void loadDir(next, filesEl, false, 1));
    /*
     * 目录切换的过渡动画：
     *   · 进入子目录：新内容从右侧淡入滑入
     *   · 返回上一层：从左侧淡入滑入
     * 用 Web Animations，不依赖 CSS 类，避免和 renderFiles 重建 innerHTML 冲突。
     */
    if (dir !== 0) {
      const dx = dir === 1 ? 18 : -18;
      filesEl.animate(
        [
          { opacity: 0, transform: `translateX(${dx}px)` },
          { opacity: 1, transform: "translateX(0)" },
        ],
        { duration: 220, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "both" },
      );
    }
    // 记录指纹，供自动刷新比对
    try {
      currentFp = await invoke<string>("fs_dir_fingerprint", { path });
    } catch {
      currentFp = "";
    }
  } catch (err) {
    filesEl.innerHTML = `<div class="mori-ws-empty">读取失败：${escapeHtml(String(err)).slice(0, 80)}</div>`;
  }
}

export function initWorkspace(): void {
  const openBtn = document.getElementById("mori-sidebar-workspace");
  const page = document.getElementById("mori-workspace-page");
  const backBtn = document.getElementById("mori-ws-back");
  const pickBtn = document.getElementById("mori-ws-pick");
  const pathEl = document.getElementById("mori-ws-path");
  const filesEl = document.getElementById("mori-ws-files");
  if (!openBtn || !page || !pathEl || !filesEl) return;
  /*
   * 防重复注册：initHome 可能被调多次（模块加载顺序 / DOMContentLoaded）。
   * 重复绑定 click 会导致「点一下开了、又立刻被第二次 toggle 关掉」。
   */
  if (openBtn.dataset.wsBound === "1") return;
  openBtn.dataset.wsBound = "1";

  const show = () => {
    /*
     * 画布模式下侧栏默认是「收起」的（贴边才滑出，opacity:0/visibility:hidden）。
     * 工作区面板在侧栏内部，收起状态下整个面板不可见、点不到、也拖不动。
     * 所以打开工作区时强制展开侧栏。
     *
     * 用 shell.ts 暴露的 forceOpenSidebar/restoreSidebar 而不是直接改类名 ——
     * 直接改会让 shell.ts 内部的 openState 与实际状态脱节，侧栏之后再也开不了。
     */
    document.body.classList.add("ws-open");
    forceOpenSidebar();
    page.hidden = false;
    /*
     * 恢复浏览位置：优先回到**上次停留的目录**（currentDir），
     * 而不是每次都从工作区根目录重新加载 ——
     * 否则鼠标移开自动隐藏后重新打开，会"退回上一层"，用户找不回刚才看到的位置。
     * 只有从未浏览过（currentDir 为空）时才用工作区根目录。
     */
    const startDir = currentDir || getCurrentWorkspace();
    if (startDir) {
      void loadDir(startDir, filesEl);
      // 打开后自动轮询目录变化，有新文件自动拉取
      startRefresh();
    } else {
      const crumb = document.getElementById("mori-ws-crumb");
      if (crumb) crumb.textContent = "未选择工作区（点右上「选择…」）";
      filesEl.innerHTML = `<div class="mori-ws-empty">选择一个工作区目录后，这里会列出其中的文件</div>`;
    }
  };
  const hide = () => {
    page.hidden = true;
    stopRefresh();
    document.getElementById("mori-ws-preview")?.remove();
    // 清掉「临时滑出」标记
    document.body.classList.remove("ws-peek-hidden");
    // 先摘掉 ws-open，restoreSidebar 才能真正收起侧栏
    document.body.classList.remove("ws-open");
    /*
     * 关闭瞬间加 ws-closing：把「Agent/工作区」默认按钮页一起藏掉，
     * 否则侧栏滑出的 0.52s 动画期间会露出那一页（用户反馈"回到图一"）。
     */
    document.body.classList.add("ws-closing");
    restoreSidebar();
    window.setTimeout(() => document.body.classList.remove("ws-closing"), 600);
  };

  /**
   * 鼠标移开时只做「临时滑出」（peek hide）：
   *   · 加 ws-peek-hidden → CSS 不再强制侧栏可见/加宽，侧栏正常滑出
   *   · **不设置 page.hidden** → 工作区页一直存在
   * 鼠标再移回（或点工作区按钮）时移除这个类，直接回到工作区，不回默认按钮页。
   */
  const peekHide = () => {
    document.body.classList.add("ws-peek-hidden");
    restoreSidebar();
  };
  const unpeek = () => {
    if (!document.body.classList.contains("ws-peek-hidden")) return;
    document.body.classList.remove("ws-peek-hidden");
    if (!page.hidden) forceOpenSidebar();
  };

  openBtn.addEventListener("click", () => (page.hidden ? show() : hide()));
  backBtn?.addEventListener("click", hide);

  /*
   * 鼠标移出侧栏 → 临时滑出（工作区状态保留，再移回还是工作区）。
   * 鼠标移回侧栏范围 → 取消临时滑出、恢复显示。
   */
  let leaveTimer = 0;
  const onGlobalMove = (e: PointerEvent): void => {
    if (page.hidden) return;
    const sb = document.getElementById("mori-sidebar");
    if (!sb) return;
    const r = sb.getBoundingClientRect();
    const inside =
      e.clientX >= r.left &&
      e.clientX <= r.right &&
      e.clientY >= r.top &&
      e.clientY <= r.bottom;
    if (inside) {
      if (leaveTimer) {
        window.clearTimeout(leaveTimer);
        leaveTimer = 0;
      }
      unpeek();
      return;
    }
    // 已经临时滑出：若鼠标又靠近左侧边缘，恢复（不必等 400ms）
    if (
      document.body.classList.contains("ws-peek-hidden") &&
      e.clientX <= 12
    ) {
      unpeek();
      return;
    }
    if (leaveTimer) return;
    leaveTimer = window.setTimeout(() => {
      leaveTimer = 0;
      if (!page.hidden) peekHide();
    }, 400);
  };
  document.addEventListener("pointermove", onGlobalMove, { passive: true });

  // 「↑」回上一层
  document.getElementById("mori-ws-up")?.addEventListener("click", () => {
    const crumb = document.getElementById("mori-ws-crumb");
    const cur = crumb?.textContent?.trim() ?? "";
    if (!cur) return;
    const parent = parentOf(cur);
    if (parent !== cur) void loadDir(parent, filesEl, false, -1);
  });

  pickBtn?.addEventListener("click", async () => {
    try {
      const p = await invoke<string | null>("fs_pick_folder");
      if (!p) return;
      setWorkspace(p);
      void loadDir(p, filesEl);
      startRefresh();
    } catch (err) {
      console.warn("[workspace] 选择目录失败:", err);
    }
  });

  // Alt + 滚轮缩放缩略图
  filesEl.addEventListener(
    "wheel",
    (e) => {
      if (!e.altKey) return;
      e.preventDefault();
      thumb = Math.max(40, Math.min(200, thumb + (e.deltaY < 0 ? 8 : -8)));
      filesEl.style.setProperty("--ws-thumb", `${thumb}px`);
    },
    { passive: false },
  );
}

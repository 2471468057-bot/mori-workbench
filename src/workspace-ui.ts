/**
 * workspace-ui.ts — 工作区选择弹窗（Win11 文件夹选择器风格）
 *
 * 交互：
 *   · 顶部面包屑显示当前路径，可点击任意层级跳转
 *   · 「上一级」按钮回退
 *   · 左侧导航树：常用位置（默认工作区 / 最近使用）
 *   · 右侧列出当前目录下的子文件夹，点击进入
 *   · 底部显示当前选中路径，可「选择此文件夹」
 *
 * 数据来源：Tauri 侧 read_dir 命令（不存在时降级为纯手动路径）。
 */

import {
  loadWorkspace,
  setWorkspace,
  resetWorkspace,
  shortName,
  DEFAULT_WORKSPACE,
  type WorkspaceConfig,
} from "./workspace-store";

/* ==================== 状态 ==================== */

let modal: HTMLElement | null = null;
let crumbsEl: HTMLElement | null = null;
let listEl: HTMLElement | null = null;
let sideEl: HTMLElement | null = null;
let emptyEl: HTMLElement | null = null;
let selectedEl: HTMLElement | null = null;

/** 当前浏览到的目录 */
let cwd = "";
/** 用户最终确认的路径 */
let pendingPath = "";

/* ==================== Tauri 目录读取 ==================== */

interface DirEntry {
  name: string;
  path: string;
  isDir: boolean;
}

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

interface QuickPlace {
  label: string;
  path: string;
  kind: "desktop" | "drive";
}

/** 读取桌面与所有硬盘；不可用时返回空数组 */
async function readQuickPlaces(): Promise<QuickPlace[]> {
  if (!isTauri) return [];
  try {
    const mod = await import("@tauri-apps/api/core");
    const rows = (await mod.invoke("fs_quick_places")) as QuickPlace[];
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

/** 调用 Tauri 的 read_dir；不可用时返回 null 表示降级 */
async function readDir(path: string): Promise<DirEntry[] | null> {
  if (!isTauri) return null;
  try {
    const mod = await import("@tauri-apps/api/core");
    const rows = (await mod.invoke("fs_read_dir", { path })) as DirEntry[];
    return Array.isArray(rows) ? rows : null;
  } catch {
    return null;
  }
}

/* ==================== 路径工具 ==================== */

const norm = (p: string) => p.replace(/[\\/]+$/, "");

/** 拆成面包屑段：G:\a\b -> [G:, a, b] */
function segments(path: string): { label: string; path: string }[] {
  const clean = norm(path);
  const parts = clean.split(/[\\/]/).filter(Boolean);
  const out: { label: string; path: string }[] = [];
  let acc = "";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (i === 0) {
      acc = part.endsWith(":") ? part + "\\" : part;
    } else {
      acc = acc.endsWith("\\") ? acc + part : acc + "\\" + part;
    }
    out.push({ label: part, path: acc });
  }
  return out;
}

/** 上级目录 */
function parentOf(path: string): string {
  const clean = norm(path);
  const idx = Math.max(clean.lastIndexOf("\\"), clean.lastIndexOf("/"));
  if (idx <= 0) return clean;
  const up = clean.slice(0, idx);
  return /^[A-Za-z]:$/.test(up) ? up + "\\" : up;
}

/* ==================== 渲染 ==================== */

const renderCrumbs = () => {
  const box = crumbsEl;
  if (!box) return;
  box.textContent = "";
  const segs = segments(cwd);
  if (!segs.length) {
    const span = document.createElement("span");
    span.className = "mori-fs-crumb is-current";
    span.textContent = cwd || "此电脑";
    box.appendChild(span);
    return;
  }
  segs.forEach((seg, i) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mori-fs-crumb" + (i === segs.length - 1 ? " is-current" : "");
    btn.textContent = seg.label;
    btn.title = seg.path;
    btn.addEventListener("click", () => void navigate(seg.path));
    box.appendChild(btn);
    if (i < segs.length - 1) {
      const sep = document.createElement("span");
      sep.className = "mori-fs-sep";
      sep.textContent = "›";
      box.appendChild(sep);
    }
  });
};

/** 左侧导航：默认工作区 + 最近使用 */
const renderSide = async () => {
  const box = sideEl;
  if (!box) return;
  box.textContent = "";

  const addGroup = (title: string) => {
    const t = document.createElement("div");
    t.className = "mori-fs-side-title";
    t.textContent = title;
    box.appendChild(t);
  };

  const addItem = (label: string, path: string, icon: string) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mori-fs-side-item" + (norm(path) === norm(cwd) ? " is-active" : "");
    btn.title = path;
    btn.innerHTML =
      `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="${icon}"/></svg>` +
      `<span>${label}</span>`;
    btn.addEventListener("click", () => void navigate(path));
    box.appendChild(btn);
  };

  const FOLDER = "M3 7a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z";
  const DESKTOP = "M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zM9 20h6M12 16v4";
  const DRIVE = "M4 6h16v5H4zM4 13h16v5H4zM7 8.5h.01M7 15.5h.01";

  // 桌面 + 所有硬盘
  const quick = await readQuickPlaces();
  if (quick.length) {
    addGroup("快速访问");
    for (const q of quick) {
      addItem(q.label, q.path, q.kind === "desktop" ? DESKTOP : DRIVE);
    }
  }

  // 默认工作区
  const cfg = loadWorkspace();
  addGroup("工作区");
  addItem("默认工作区", DEFAULT_WORKSPACE, FOLDER);

  if (cfg.recent.length) {
    addGroup("最近使用");
    for (const p of cfg.recent) addItem(shortName(p), p, FOLDER);
  }
};

const renderList = async () => {
  const box = listEl;
  const empty = emptyEl;
  if (!box || !empty) return;
  box.textContent = "";
  empty.hidden = true;

  const rows = await readDir(cwd);
  if (rows === null) {
    empty.hidden = false;
    empty.textContent = "无法读取此目录（可返回上级或使用常用位置）";
    return;
  }
  if (!rows.length) {
    empty.hidden = false;
    empty.textContent = "这个文件夹是空的";
    return;
  }

  const FOLDER_ICON =
    "M3 7a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z";
  const FILE_ICON = "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5";

  for (const d of rows) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mori-fs-item" + (d.isDir ? "" : " is-file");
    btn.title = d.path;
    btn.innerHTML =
      `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="${d.isDir ? FOLDER_ICON : FILE_ICON}"/></svg>` +
      `<span>${d.name}</span>`;

    if (d.isDir) {
      // 目录：单击选中、双击进入
      btn.addEventListener("click", () => {
        pendingPath = d.path;
        if (selectedEl) selectedEl.textContent = d.path;
        box.querySelectorAll(".mori-fs-item").forEach((x) => x.classList.remove("is-selected"));
        btn.classList.add("is-selected");
      });
      btn.addEventListener("dblclick", () => void navigate(d.path));
    } else {
      // 文件：只做选中视觉，不可进入、不可作为工作区
      btn.addEventListener("click", () => {
        box.querySelectorAll(".mori-fs-item").forEach((x) => x.classList.remove("is-selected"));
        btn.classList.add("is-selected");
      });
    }
    box.appendChild(btn);
  }
};

const updateSelected = () => {
  if (selectedEl) selectedEl.textContent = pendingPath || cwd;
};

/* ==================== 导航 ==================== */

async function navigate(path: string): Promise<void> {
  cwd = path || cwd;
  pendingPath = cwd;
  renderCrumbs();
  await renderSide();
  updateSelected();
  await renderList();
}

/* ==================== 弹窗 ==================== */

/** 关闭动画时长（与 CSS 的 opacity 过渡对齐，略留余量） */
const CLOSE_ANIM_MS = 210;

let closeTimer = 0;

const openModal = async () => {
  const el = modal;
  if (!el) return;
  if (closeTimer) {
    window.clearTimeout(closeTimer);
    closeTimer = 0;
  }
  const cfg = loadWorkspace();

  // 入场：先挂 is-entering 渲染一帧，下一帧再移除，
  // 这样浏览器才会把“透明+缩小”当作起始态去补间。
  el.classList.remove("is-closing", "is-hidden");
  el.classList.add("is-entering");
  void el.offsetWidth;
  await new Promise<void>((r) => requestAnimationFrame(() => r()));
  await new Promise<void>((r) => requestAnimationFrame(() => r()));
  el.classList.remove("is-entering");

  await navigate(cfg.current || DEFAULT_WORKSPACE);
};

const closeModal = () => {
  const el = modal;
  if (!el) return;
  pendingPath = "";
  if (el.classList.contains("is-hidden")) return;

  // 退场：先播动画，结束后才真正隐藏
  el.classList.add("is-closing");
  if (closeTimer) window.clearTimeout(closeTimer);
  closeTimer = window.setTimeout(() => {
    closeTimer = 0;
    /*
     * 关键：先加 is-hidden，再移除 is-closing。
     * 反过来的话，picker 失去 is-closing 会立即弹回 opacity:1，
     * 而 visibility:hidden 还要再等 200ms 才生效——中间那几帧就是你看到的“闪一下”。
     */
    el.classList.add("is-hidden");
    el.classList.remove("is-closing");
  }, CLOSE_ANIM_MS);
};

const notifyChange = (cfg: WorkspaceConfig) => {
  window.dispatchEvent(
    new CustomEvent("mori:workspace-change", { detail: { cwd: cfg.current } })
  );
};

const save = () => {
  const path = pendingPath || cwd;
  if (!path) return;
  const cfg = setWorkspace(path);
  refreshWorkspaceLabels();
  notifyChange(cfg);
  closeModal();
};

const reset = async () => {
  const cfg = resetWorkspace();
  refreshWorkspaceLabels();
  notifyChange(cfg);
  await navigate(cfg.current);
};

/* ==================== 对外 ==================== */

/** 更新所有按钮上显示的工作区名字 */
export function refreshWorkspaceLabels(): void {
  const cfg = loadWorkspace();
  const name = shortName(cfg.current);
  document.querySelectorAll<HTMLElement>(".mori-workspace-name").forEach((el) => {
    el.textContent = name;
    const btn = el.closest<HTMLElement>("[title]");
    if (btn) btn.title = cfg.current;
  });
}

/** 读取当前工作区路径 */
export function currentWorkspace(): string {
  return loadWorkspace().current;
}

/* ==================== 初始化 ==================== */

export function initWorkspaceUI(): void {
  modal = document.getElementById("mori-workspace-modal");
  crumbsEl = document.getElementById("mori-fs-crumbs");
  listEl = document.getElementById("mori-fs-list");
  sideEl = document.getElementById("mori-fs-side");
  emptyEl = document.getElementById("mori-fs-empty");
  selectedEl = document.getElementById("mori-fs-selected");

  if (!modal) return;

  document.querySelectorAll<HTMLElement>(".mori-workspace-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      void openModal();
    });
  });

  document.getElementById("mori-workspace-close")?.addEventListener("click", closeModal);
  document.getElementById("mori-workspace-cancel")?.addEventListener("click", closeModal);
  document.getElementById("mori-workspace-save")?.addEventListener("click", save);
  document.getElementById("mori-workspace-reset")?.addEventListener("click", () => void reset());

  document.getElementById("mori-fs-up")?.addEventListener("click", () => {
    void navigate(parentOf(cwd));
  });

  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeModal();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !modal?.classList.contains("is-hidden")) closeModal();
  });

  refreshWorkspaceLabels();
}

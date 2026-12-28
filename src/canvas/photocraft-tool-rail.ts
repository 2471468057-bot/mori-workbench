/**
 * photocraft-tool-rail.ts — PhotoCraft 工具竖栏（与 ComfyUI 侧栏完全统一）
 *
 * 完全复用 ComfyUI 侧栏的 DOM 结构与 CSS 类（.mori-comfy-sidebar-mirror /
 * .mori-comfy-mirror-title / -logo / -list / -btn / -home）：
 *   · 顶部 "PhotoCraft" 标题 + PhotoCraft 应用图标
 *   · 单列工具按钮列表（细滚动条）
 *   · 底部固定「回到主页」按钮
 *   · 点击工具 → 调用重编 wasm 的 mori_select_tool 原生接口
 *
 * 不再有独立的双列网格样式；样式统一由 shell.css 提供。
 */

import "./photocraft-tool-rail.css";

const HOST_ID = "mori-photocraft-sidebar-mirror";
const FRAME_ID = "mori-pc-frame";

interface ToolSlot {
  id: string;
  svg: string;
  title: string;
}

const P = (d: string): string =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;

/** 单列工具，顺序与 PhotoCraft DEFAULT_TOOLBAR 一致 */
const TOOLS: ToolSlot[] = [
  { id: "move", title: "移动工具", svg: P('<path d="M12 3v18M3 12h18"/><path d="M12 3l-2.5 2.5M12 3l2.5 2.5M12 21l-2.5-2.5M12 21l2.5-2.5M3 12l2.5-2.5M3 12l2.5 2.5M21 12l-2.5-2.5M21 12l-2.5 2.5"/>') },
  { id: "rectMarquee", title: "矩形选框", svg: P('<rect x="3.5" y="3.5" width="17" height="17" rx="1" stroke-dasharray="3 2.5"/>') },
  { id: "lasso", title: "套索工具", svg: P('<path d="M6 4c5-2 12 1 13 6 1 4-3 9-8 9-4 0-7-3-7-6 0-2 2-4 4-4 2 0 3 2 2 3.5"/><circle cx="9.5" cy="12.5" r="1.2" fill="currentColor" stroke="none"/>') },
  { id: "magicWand", title: "魔棒工具", svg: P('<path d="M5 3l1.5 4.5L11 9l-4.5 1.5L5 15l-1.5-4.5L-1 9l4.5-1.5z" transform="translate(3 2)"/><path d="M15 13l1 3 3 1-3 1-1 3-1-3-3-1 3-1z"/>') },
  { id: "crop", title: "裁剪工具", svg: P('<path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M2 6h14a2 2 0 0 1 2 2v14"/>') },
  { id: "eyedropper", title: "吸管工具", svg: P('<path d="M18.5 3.5a2.12 2.12 0 0 1 3 3L11 17l-4 1 1-4z"/><path d="M15 7l2 2"/>') },
  { id: "spotHealing", title: "修复画笔", svg: P('<path d="M12 3a6 6 0 0 0-6 6c0 4 6 12 6 12s6-8 6-12a6 6 0 0 0-6-6z"/><path d="M9.5 9.5l5 5"/>') },
  { id: "brush", title: "画笔工具", svg: P('<path d="M14 4l6 6-9 9-6 1 1-6z"/><path d="M12 6l6 6"/>') },
  { id: "eraser", title: "橡皮擦工具", svg: P('<path d="M8 20l-4-4 9-9 6 6-7 7z"/><path d="M9 9l6 6"/>') },
  { id: "gradient", title: "渐变工具", svg: P('<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M7 13l5 5 5-5a3 3 0 0 0-4-3l-1 1-1-1a3 3 0 0 0-4 3z"/>') },
  { id: "dodge", title: "减淡工具", svg: P('<circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2"/>') },
  { id: "pen", title: "钢笔工具", svg: P('<path d="M12 2l7 12-7 8-7-8z"/><circle cx="12" cy="14" r="2"/>') },
  { id: "type", title: "文字工具", svg: P('<path d="M5 5h14M12 5v15M9 20h6"/>') },
  { id: "pathSelection", title: "路径选择", svg: P('<path d="M5 3l14 9-6 1.5L10 20z"/>') },
  { id: "rectangle", title: "矩形 / 形状", svg: P('<rect x="3.5" y="3.5" width="17" height="17" rx="2"/><circle cx="12" cy="12" r="3"/>') },
  { id: "hand", title: "抓手工具", svg: P('<path d="M8 12V6a1.5 1.5 0 0 1 3 0v5M11 11V4.5a1.5 1.5 0 0 1 3 0V11M14 11V6a1.5 1.5 0 0 1 3 0v6M17 12v-2a1.5 1.5 0 0 1 3 0v5c0 4-3 7-7 7h-2c-3 0-5-2-6-4l-2-3a1.5 1.5 0 0 1 2.5-1.6L8 14"/>') },
  { id: "zoom", title: "缩放工具", svg: P('<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5L21 21M10.5 7.5v6M7.5 10.5h6"/>') },
];

let el: HTMLElement | null = null;
let activeId = "";
let syncTimer = 0;

function $(id: string): HTMLElement | null {
  return document.getElementById(id);
}

function frameWin(): Window | null {
  const frame = $(FRAME_ID) as HTMLIFrameElement | null;
  try {
    return frame?.contentWindow ?? null;
  } catch {
    return null;
  }
}

/** 调用 iframe 内重编 wasm 暴露的原生接口；就绪前走同源 postMessage 排队 */
function callFrame(api: "select" | "hide", tool?: string): boolean {
  const win = frameWin();
  if (!win) return false;
  try {
    const fn = (win as unknown as Record<string, unknown>)[
      api === "select" ? "__moriSelectTool" : "__moriHideChrome"
    ];
    if (typeof fn !== "function") return false;
    if (api === "hide") (fn as () => void)();
    else (fn as (id: string) => void)(tool ?? "");
    return true;
  } catch {
    return false;
  }
}

function stopSync(): void {
  if (syncTimer) {
    window.clearTimeout(syncTimer);
    syncTimer = 0;
  }
}

function startChromeSync(): void {
  stopSync();
  syncTimer = window.setTimeout(() => {
    syncTimer = 0;
    callFrame("hide");
  }, 1500);
}

function paintActive(): void {
  el?.querySelectorAll<HTMLElement>(".mori-comfy-mirror-btn").forEach((b) => {
    b.classList.toggle("is-active", b.getAttribute("data-tool") === activeId);
  });
}

function ensure(): HTMLElement | null {
  const sidebar = $("mori-sidebar");
  if (!sidebar) return null;
  // PhotoCraft 独立容器（与 ComfyUI 完全隔离，避免两个软件 UI 串台）
  let host = $(HOST_ID);
  if (!host) {
    host = document.createElement("div");
    host.id = HOST_ID;
    host.className = "mori-comfy-sidebar-mirror";
    sidebar.appendChild(host);
  }
  // 彻底清空 ComfyUI 的镜像内容，保证只显示 PhotoCraft 的工具
  el = host;
  host.replaceChildren();

  // 顶部标题（与 ComfyUI 侧栏同款）
  const title = document.createElement("div");
  title.className = "mori-comfy-mirror-title";
  title.textContent = "PhotoCraft";
  host.append(title);

  const list = document.createElement("div");
  list.className = "mori-comfy-mirror-list";

  // 顶部应用 Logo（与 ComfyUI 侧栏同款）
  const logoBtn = document.createElement("button");
  logoBtn.type = "button";
  logoBtn.className = "mori-comfy-mirror-logo";
  logoBtn.title = "PhotoCraft";
  logoBtn.setAttribute("aria-label", "PhotoCraft");
  const logo = document.createElement("img");
  logo.src = "/icons/photocraft-icon.svg";
  logo.alt = "";
  logo.draggable = false;
  logoBtn.appendChild(logo);
  list.appendChild(logoBtn);

  // 单列工具按钮（与 ComfyUI 侧栏按钮同款 40×40）
  TOOLS.forEach((tool) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mori-comfy-mirror-btn";
    btn.title = tool.title;
    btn.setAttribute("aria-label", tool.title);
    btn.setAttribute("data-tool", tool.id);
    btn.innerHTML = tool.svg;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      activeId = tool.id;
      paintActive();
      if (!callFrame("select", tool.id)) {
        frameWin()?.postMessage({ type: "mori-select-tool", tool: tool.id }, window.location.origin);
      }
    });
    list.appendChild(btn);
  });
  host.append(list);

  // 底部固定「回到主页」按钮（与 ComfyUI 侧栏同款）
  const home = document.createElement("button");
  home.type = "button";
  home.className = "mori-comfy-mirror-home";
  home.title = "回到主页";
  home.setAttribute("aria-label", "回到主页");
  home.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 10.5 12 3.8l8.5 6.7"/><path d="M5.8 9.4V20.2h12.4V9.4"/><path d="M9.8 20.2v-5.6h4.4v5.6"/></svg>`;
  home.addEventListener("click", (e) => {
    e.stopPropagation();
    document.getElementById("mori-sidebar-home")?.click();
  });
  host.append(home);
  return host;
}

export function showPhotoCraftToolRail(): void {
  const host = ensure();
  if (!host) return;
  document.body.classList.add("photocraft-tool-rail-open");
  activeId = activeId || "move";
  paintActive();
  callFrame("hide");
  startChromeSync();
}

export function hidePhotoCraftToolRail(): void {
  stopSync();
  document.body.classList.remove("photocraft-tool-rail-open");
}

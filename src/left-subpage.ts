/**
 * left-subpage.ts — 左侧子页面（复用主区唯一的 ComfyUI iframe）
 *
 * 不再新建第二个 ComfyUI iframe —— 那样会重新加载整个前端、出现加载动画，
 * 看起来像「两个 ComfyUI 拼起来」。
 *
 * 做法：直接使用主区已加载的 #mori-cui-frame：
 *   · 点左侧图标 → 给 body 加 left-subpage-open
 *     （左窗扩到 18%，同一个 iframe 覆盖到窗口最左，见 comfy-page.css）
 *   · 在 iframe 内注入样式：只让 .side-bar-panel 固定铺在左 18% 区域，
 *     其余 ComfyUI 工作区（节点图）仍在右边 —— 同一个实例，零加载
 *   · 点面板自带的 ✕ → 面板关闭 → MutationObserver 摘掉类，回到图标列
 */

import "./left-subpage.css";

const FRAME_ID = "mori-cui-frame";
let targetTab = "assets";
let panelObserver: MutationObserver | null = null;
let pollTimer = 0;

function $(id: string): HTMLElement | null {
  return document.getElementById(id);
}

/** 子页面是否打开 */
export function isLeftSubpageOpen(): boolean {
  return document.body.classList.contains("left-subpage-open");
}

/** 清理观察器与轮询 */
function clearWatchers(): void {
  if (pollTimer) {
    window.clearInterval(pollTimer);
    pollTimer = 0;
  }
  panelObserver?.disconnect();
  panelObserver = null;
}

/** 左窗实际宽度（CSS 的 18% 对应到 iframe 内部） */
function leftPaneWidth(): number {
  return Math.round(Math.max(160, document.getElementById("mori-window")?.clientWidth || window.innerWidth) * 0.18);
}

/** 把左窗宽度与缩放写进 iframe 文档根，供面板定位用 */
function syncSubpageVars(frame: HTMLIFrameElement): void {
  try {
    const doc = frame.contentDocument;
    if (!doc?.documentElement) return;
    const root = doc.documentElement;
    root.style.setProperty("--mori-subpage-w", `${leftPaneWidth()}px`);
    root.style.setProperty("--mori-subpage-scale", String(Number(Math.min(1.2, Math.max(0.8, leftPaneWidth() / 330)).toFixed(3))));
  } catch {
    /* 忽略 */
  }
}

/**
 * 在唯一的 ComfyUI iframe 内注入样式：
 * 面板固定铺在左 18% 区域，节点图等其余内容保持原位（在右边继续显示）。
 */
function ensurePanelStyle(doc: Document): void {
  doc.body.classList.add("mori-subpage-only");
  if (doc.head.querySelector("style[data-mori-subpage]")) return;
  const style = doc.createElement("style");
  style.setAttribute("data-mori-subpage", "1");
  style.textContent = `
    /* 面板浮在左窗，盖住画布左侧；其余区域（右窗节点图）原样显示 */
    body.mori-subpage-only .side-bar-panel,
    body.mori-subpage-only #first-side-panel {
      position: fixed !important;
      top: 0 !important; left: 0 !important; bottom: 0 !important;
      width: var(--mori-subpage-w, 18vw) !important;
      height: 100% !important;
      max-width: none !important; min-width: 0 !important;
      margin: 0 !important; padding: 0 !important;
      border: 0 !important; border-radius: 0 !important; box-shadow: none !important;
      z-index: 2147483647 !important;
      zoom: var(--mori-subpage-scale, 1) !important;
      opacity: 0;
      transition: opacity 0.2s ease 0.42s;
    }
    body.mori-subpage-only.is-subpage-ready .side-bar-panel,
    body.mori-subpage-only.is-subpage-ready #first-side-panel {
      opacity: 1 !important;
    }
    /* ComfyUI 顶部菜单/标签栏也从面板右边开始，避免被面板压住 */
    body.mori-subpage-only .comfyui-top-menu-bar,
    body.mori-subpage-only .top-menu-bar {
      margin-left: var(--mori-subpage-w, 18vw) !important;
    }
  `;
  doc.head.appendChild(style);
}

/** 面板是否被关掉了（点面板 X 后 Vue 会移除或隐藏 .side-bar-panel） */
function isPanelVisible(doc: Document): boolean {
  const panel = doc.querySelector<HTMLElement>(".side-bar-panel");
  if (!panel) return false;
  const r = panel.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

/** 打开目标面板并挂关闭监听 */
function activatePanel(frame: HTMLIFrameElement): void {
  clearWatchers();
  let tries = 0;
  pollTimer = window.setInterval(() => {
    tries++;
    try {
      const doc = frame.contentDocument;
      if (!doc?.head || !doc.body || doc.URL === "about:blank") {
        if (tries > 100) clearWatchers();
        return;
      }
      ensurePanelStyle(doc);
      syncSubpageVars(frame);

      if (isPanelVisible(doc)) {
        clearWatchers();
        pollTimer = 0;
        // 等左窗扩展动画基本到位再淡入面板
        window.setTimeout(() => doc.body.classList.add("is-subpage-ready"), 60);
        panelObserver = new MutationObserver(() => {
          if (!isPanelVisible(doc)) closeLeftSubpage();
        });
        panelObserver.observe(doc.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["class", "style", "hidden"],
        });
        return;
      }

      // 点对应 tab 按钮（data-testid = `${id}-tab-button`）
      const btn = doc.querySelector<HTMLElement>(`[data-testid="${targetTab}-tab-button"]`);
      btn?.click();
      if (tries > 60) clearWatchers();
    } catch {
      /* 忽略 */
    }
  }, 200);
}

/** 打开左侧子页面（左窗扩展到 18%，面板显示在左窗） */
export function openLeftSubpage(_title = "", tab = "assets"): void {
  targetTab = tab;
  document.body.classList.add("left-subpage-open");
  const frame = $(FRAME_ID) as HTMLIFrameElement | null;
  if (!frame) return;
  syncSubpageVars(frame);
  activatePanel(frame);
}

/** 关闭左侧子页面，回到图标列 */
export function closeLeftSubpage(): void {
  clearWatchers();
  document.body.classList.remove("left-subpage-open");
  try {
    const doc = ($(FRAME_ID) as HTMLIFrameElement | null)?.contentDocument;
    doc?.body.classList.remove("mori-subpage-only", "is-subpage-ready");
  } catch {
    /* 忽略 */
  }
}

/** 切换 */
export function toggleLeftSubpage(title = "", tab = "assets"): void {
  if (isLeftSubpageOpen()) closeLeftSubpage();
  else openLeftSubpage(title, tab);
}

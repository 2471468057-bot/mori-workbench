/**
 * shell.ts — MORI 工作台外壳逻辑
 *
 * 职责：
 *   1) 窗口控制：最小化 / 关闭 / 设置
 *   2) 左侧边栏触边滑出
 *   3) 侧栏按钮 → 本地设置页 / 首页切换
 * 画布已改为软件内原生视图（canvas/app.ts），本文件不再负责 iframe。
 */
import { isChatOpen, closeChat, refreshHistoryList } from "./chat-page";
import { initWorkspaceUI, refreshWorkspaceLabels } from "./workspace-ui";
import { shouldOpen, closeDelay } from "./sidebar-zones";
import { initSidebarUI } from "./sidebar-ui";
import { initSidebarTooltip } from "./sidebar-tooltip";
import { playSidebarSwap } from "./sidebar-transition";
import { initPhotoCraft } from "./photocraft-mount";
import { initWebBrowser } from "./web-browser";
import { initComfyPage, openComfyPage, closeComfyPage, isComfyPageOpen } from "./comfy-page";
import { getSelectedImagePath, importImageToCanvas } from "./canvas/app";
import { openSettingsPage, isSettingsOpen, closeSettingsPage, initSettingsPage } from "./settings-page";
import { showHomeView } from "./canvas/app";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { startIdleUnloadWatch } from "./idle-unload";
import { initUiScale } from "./ui-scale";
import { hideProjectsPage } from "./infinite-menu";
/** 鼠标进入左侧多少像素内就展开侧栏。
 *  已改为 100px（原 90px），触发区更宽松。 */
const HOT_ZONE = 100; // 兼容旧代码；实际判定走 sidebar-zones.ts

/** 由 bindSidebar 注入：强制展开 / 恢复时同步内部 openState。 */
let forceOpenSidebarFn: (() => void) | null = null;
let restoreSidebarFn: (() => void) | null = null;

/** 环境探测：浏览器预览时没有 Tauri 内部对象。 */
const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

function appWindow() {
  if (!isTauri) {
    return {
      minimize: async () => {},
      close: async () => {},
      isMaximized: async () => false,
    };
  }
  return getCurrentWindow();
}

/* ---------------- 窗口控制 ---------------- */

function bindWindowButtons(): void {
  const wrap = document.getElementById("mori-winbtns");
  if (!wrap) return;
  wrap.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest("[data-mori-win]");
    if (!btn) return;
    const kind = btn.getAttribute("data-mori-win");
    if (kind === "min") {
      void appWindow().minimize();
    } else if (kind === "close") {
      void appWindow().close();
    } else if (kind === "settings") {
      openSettingsPage();
    }
  });
}

/* ---------------- 侧边栏触边滑出 ---------------- */

/**
 * 工作区面板是否正在显示。
 *
 * 用 DOM 状态判断（而不是 body 上的类）——body 的类可能被别处的逻辑摘掉，
 * 导致侧栏跟着收起、工作区里的文件缩略图点不到也拖不动。
 */
function isWorkspaceOpen(): boolean {
  const page = document.getElementById("mori-workspace-page");
  if (!page || page.hidden) return false;
  /*
   * ws-peek-hidden = 鼠标移开后的「临时滑出」状态：
   * 工作区页还在（没关闭），但侧栏应该可以正常收起。
   * 所以这期间对贴边逻辑来说「不算打开」，允许收起/再滑出。
   */
  if (document.body.classList.contains("ws-peek-hidden")) return false;
  return true;
}

function bindSidebar(): void {
  const sidebar = document.getElementById("mori-sidebar");
  if (!sidebar) return;
  const win = document.getElementById("mori-window");

  let openState = false;
  let closeTimer = 0;

  // 暴露给外部：强制展开/恢复时必须走内部 apply 同步 openState。
  // 直接改类名会导致 openState 与实际状态脱节，侧栏再也打不开。
  forceOpenSidebarFn = () => apply(true);
  restoreSidebarFn = () => apply(false);

  /** 三处类名一起切换；仅在状态真正变化时写 DOM，
   *  避免鼠标每次移动都触发样式重算导致卡顿。 */
  const apply = (next: boolean) => {
    // Agent 对话展开时侧栏必须常驻，鼠标移出不收起
    if (!next && document.body.classList.contains("canvas-agent-open")) return;
    /*
     * 侧栏要重新展开时，如果工作区处于「临时滑出」状态（ws-peek-hidden），
     * 先解除这个状态 —— 否则宽度仍按默认算、工作区内容也不会回来。
     * 用户在左边缘把侧栏滑出来，就应该直接回到工作区。
     */
    if (next && document.body.classList.contains("ws-peek-hidden")) {
      const page = document.getElementById("mori-workspace-page");
      if (page && !page.hidden) document.body.classList.remove("ws-peek-hidden");
    }
    // 工作区面板展开时侧栏必须常驻：否则侧栏一收起，里面的文件列表就点不到、也拖不动。
    // 这里不只是 return，还要把类名补回去 —— 可能已经被上一帧的收起流程摘掉了。
    if (!next && isWorkspaceOpen()) {
      sidebar.classList.add("is-open");
      document.body.classList.add("mori-sidebar-open");
      win?.classList.add("sidebar-open");
      openState = true;
      return;
    }
    if (next === openState) return;
    openState = next;
    sidebar.classList.toggle("is-open", next);
    document.body.classList.toggle("mori-sidebar-open", next);
    win?.classList.toggle("sidebar-open", next);
    // 每次展开都刷新对话记录：历史是 localStorage，可能在别处（对话页）被更新过
    if (next) refreshHistoryList();
  };

  const openNow = () => {
    if (closeTimer) {
      window.clearTimeout(closeTimer);
      closeTimer = 0;
    }
    apply(true);
  };

  /** 收起延迟 150ms：贴着边界轻微抖动时不会反复开合。 */
  const closeSoon = () => {
    if (closeTimer) return;
    closeTimer = window.setTimeout(() => {
      closeTimer = 0;
      apply(false);
    }, closeDelay(document.body.dataset.surface));
  };
  /**
   * 开合判定全部交给 sidebar-zones.ts：
   * 不同界面的尺寸在那份配置表里统一维护，
   * 这里只调用，不再硬编码任何阈值。
   */
  const evaluate = (x: number) => {
    // 只有设置页侧栏常驻展开（分类按钮在里面，不能收起）。
    // 画布页走正常触边逻辑：进入时默认展开一次，鼠标移开后可以收起。
    const surfaceNow = document.body.dataset.surface;
    /*
     * ComfyUI 子页面：左侧栏必须常驻展开（这是它的工具栏 + 扩展出来的
     * 子页面区域），鼠标移出也不能收起，否则图标点不到。
     */
    if (document.body.classList.contains("is-comfy-open")) {
      openNow();
      return;
    }
    // PhotoCraft 打开时左窗显示原生工具竖栏，侧栏必须常驻展开
    if (document.body.classList.contains("photocraft-tool-rail-open")) {
      openNow();
      return;
    }
    if (surfaceNow === "settings") {
      openNow();
      return;
    }
    // 工作区面板展开时侧栏必须常驻：否则一移动鼠标侧栏就收起，
    // 里面的文件缩略图点不到、也拖不动（表现为"卡死"）。
    if (isWorkspaceOpen()) {
      openNow();
      // 双重保险：直接补上 is-open（openState 可能已和实际状态脱节）
      sidebar.classList.add("is-open");
      document.body.classList.add("mori-sidebar-open");
      win?.classList.add("sidebar-open");
      return;
    }
    const surface = document.body.dataset.surface;
    if (shouldOpen(x, openState, sidebar, surface)) openNow();
    else closeSoon();
  };

  window.addEventListener("mousemove", (event) => evaluate(event.clientX), { passive: true });

  /*
   * iframe（ComfyUI / 图像编辑器）内的鼠标事件不会冒泡到父窗口，
   * 所以侧栏触边开合在这两个页面里失效。
   * iframe-mouse-bridge 会把 iframe 内的 clientX 换算后调用这里，
   * 交给同一个 evaluate 判定 —— 与父窗口的鼠标走完全相同的逻辑。
   */
  (window as unknown as { __moriIframeMouse?: (x: number) => void }).__moriIframeMouse = (x: number) => {
    evaluate(x);
  };

  // 失焦时只做最小处理：清计时器 + 收起侧栏。
  // 设置页侧栏常驻；画布页进入时展开但可收起，失焦时都不强制改变。
  window.addEventListener("blur", () => {
    if (closeTimer) {
      window.clearTimeout(closeTimer);
      closeTimer = 0;
    }
    const surfaceNow = document.body.dataset.surface;
    if (surfaceNow === "settings" || surfaceNow === "canvas") return;
    apply(false);
  });
}
/* ---------------- 侧栏按钮 ---------------- */

function bindSidebarActions(): void {
  /*
   * 侧栏现在是「对话记录 + 回退 + 主页」。
   *
   * 旧的 data-nav 按钮已全部移除，所以这里只处理两个固定操作：
   *   - 回退：关闭对话页回到首页（若对话页未开，则回到项目列表）
   *   - 主页：任何时候都回到首页
   */
  const back = document.getElementById("mori-sidebar-back");
  if (back) {
    back.addEventListener("click", () => openSettingsPage());
  }

  const home = document.getElementById("mori-sidebar-home");
  if (home) {
    home.addEventListener("click", () => {
      // 硬复位所有全屏软件状态：避免动画过渡中残留 body 类把侧栏/主区全藏掉
      document.body.classList.remove("is-comfy-open", "photocraft-tool-rail-open", "left-subpage-open", "is-web-browser-open");
      window.dispatchEvent(new Event("mori:close-web-browser"));      window.dispatchEvent(new Event("mori:close-photocraft"));
      if (isComfyPageOpen()) closeComfyPage();
      if (isSettingsOpen()) closeSettingsPage();
      if (isChatOpen()) closeChat();
      hideProjectsPage();
      showHomeView();
      playSidebarSwap("out");
    });
  }

  /*
   * 返回上一层（常驻）：按当前界面回退到上一层。
   *   设置页 / 对话页 / 画布 → 回首页
   *   已在本轮最上层（首页）→ 无操作
   * 优先级：设置 > 对话 > 画布。
   */
  const up = document.getElementById("mori-sidebar-up");
  if (up) {
    up.addEventListener("click", () => {
      // API 配置子页：返回上一层 = 回到设置分类（不回主页）
      if (document.body.classList.contains("mori-api-nav-mode")) {
        window.dispatchEvent(new CustomEvent("mori:settings-api-back"));
        return;
      }
      if (isComfyPageOpen()) {
        closeComfyPage();
        playSidebarSwap("out");
        return;
      }
      if (isSettingsOpen()) {
        closeSettingsPage();
        showHomeView();
        playSidebarSwap("out");
        return;
      }
      if (isChatOpen()) {
        closeChat();
        showHomeView();
        playSidebarSwap("out");
        return;
      }
      // 画布 → 首页（首页时 showHomeView 内部会因 currentView 相同而直接返回）
      showHomeView();
      playSidebarSwap("out");
    });
  }
}

/* ---------------- 侧栏强制展开/收起 ---------------- */

/**
 * 对话页打开时让侧栏常驻展开，不再靠鼠标贴边触发。
 *
 * 实现方式：直接给三个类名写入展开态，并且不反向触发收起。
 * 这里不复用 bindSidebar 内部的 apply，因为它受 openState 关闭。
 */
export function setSidebarOpen(open: boolean): void {
  const sidebar = document.getElementById("mori-sidebar");
  const win = document.getElementById("mori-window");
  sidebar?.classList.toggle("is-open", open);
  document.body.classList.toggle("mori-sidebar-open", open);
  win?.classList.toggle("sidebar-open", open);
}

/**
 * 强制展开 / 收起侧栏（走内部 apply，同步 openState）。
 *
 * 供「工作区」面板使用：工作区在侧栏内部，画布模式下侧栏默认收起，
 * 必须展开才能看到 / 点选 / 拖拽里面的文件。
 * 直接改类名会让 openState 脱节，之后侧栏再也开不了 —— 所以必须走这里。
 */
export function forceOpenSidebar(): void {
  if (forceOpenSidebarFn) forceOpenSidebarFn();
  else setSidebarOpen(true);
}

export function restoreSidebar(): void {
  if (restoreSidebarFn) restoreSidebarFn();
  else setSidebarOpen(false);
}

/* ---------------- 启动 ---------------- */

/** 新会话：关闭对话页回首页，清空输入框 */
function handleNewSession(): void {
  closeChat();
  const input = document.getElementById("mori-prompt") as HTMLTextAreaElement | null;
  if (input) {
    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

async function boot(): Promise<void> {
  bindWindowButtons();
  bindSidebar();
  bindSidebarActions();
  refreshHistoryList();
  /*
   * 画布 Agent 和主页 Agent 共用同一份对话存储（mori:chats:v1）。
   * 画布那边新建/删除会话后会广播事件，这里收到就重绘列表，
   * 否则侧栏一直显示旧内容，用户在主页看不到画布聊过的记录。
   */
  window.addEventListener("mori:chats-changed", () => refreshHistoryList());
  initWorkspaceUI();
  initSidebarUI();
  // 侧栏图标 hover 文字提示（7% 窄栏只有图标，靠它辨认）
  initSidebarTooltip();
  /*
   * 内置 PhotoCraft 编辑器：在启动时就创建，挂到 #mori-main。
   * 不能放在 CanvasEngine 里 —— 引擎是懒加载的，首页时还不存在，
   * 会导致「在主页点图标没反应」。
   */
  initWebBrowser();
  initPhotoCraft({
    getSelectedImagePath,
    importImageToCanvas,
  });
  /*
   * 内置 ComfyUI：点侧栏图标直接在软件内打开 ComfyUI 界面，
   * 不用再自动弹浏览器。
   */
  initComfyPage();
  // 工作流产出的图可直接回填画布（与 PhotoCraft 同一条路径）

  const comfyBtn = document.getElementById("mori-sidebar-comfyui");
  if (comfyBtn) {
    comfyBtn.addEventListener("click", () => {
      if (isComfyPageOpen()) closeComfyPage();
      else void openComfyPage();
    });
  }  initSettingsPage();
  // 设置页 / 画布页打开时强制侧栏常驻展开，走内部 apply 同步 openState
  window.addEventListener("mori:force-sidebar-open", () => {
    if (forceOpenSidebarFn) forceOpenSidebarFn();
    else setSidebarOpen(true);
  });
  // 返回首页时恢复默认的触边滑出行为。
  // 必须走 bindSidebar 内部的 apply(false) 同步 openState，
  // 否则内部状态仍为“展开”，鼠标再贴边时 apply(true) 会被 if(next===openState) 拦截，
  // 导致侧栏再也打不开。
  window.addEventListener("mori:restore-sidebar", () => {
    if (restoreSidebarFn) restoreSidebarFn();
    else setSidebarOpen(false);
  });
  window.addEventListener("mori:new-session", handleNewSession);

  // 画布已改为软件内原生视图（canvas/app.ts），不再挂载 iframe、不依赖 1421。
}

/*
 * 界面缩放：按窗口宽度设置 --mori-ui-scale（输入面板、首页输入框、卡片都用它）。
 * 放这里是为了让首页 / 对话页也生效 —— 画布页会再注册一个回调缩放已有卡片。
 */
initUiScale();

/*
 * 启动 LLM 空闲自动卸载监控。
 * LLM 只在用 Agent / 优化提示词时才需要，但启动后会一直占 8GB 显存；
 * 按 /配置 里的「空闲卸载」设定，到点自动 llama_stop 释放显存。
 */
startIdleUnloadWatch();

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => {
    void boot();
  });
} else {
  void boot();
}

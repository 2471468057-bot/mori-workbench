/**
 * settings-page.ts — 设置页（右侧主区切换）
 *
 * 点击侧栏「设置」按钮 → 隐藏首页/对话页 → 显示设置页；
 * 关闭按钮或侧栏「主页」按钮 → 回到首页。
 */

import { initApiSettings, setApiNavMode } from "./api-settings";
import { initBuiltinComponents } from "./builtin-components";
import { initVersionsPanel } from "./versions-panel";
import {
  pushAside,
  pushInFromRight,
  pushOutToRight,
  slideBackIn,
} from "./page-transition";
import { playSidebarSwap } from "./sidebar-transition";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;


/** 打开设置页：右侧主区切换到设置 */
export function openSettingsPage(): void {
  const page = $("mori-settings-page");
  if (!page) return;
  /*
   * 推屏式切换：当前界面整体左移淡出，设置页从右侧整屏推入，
   * 让切换看起来像整个窗口在横向移动。
   */
  const home = document.getElementById("mori-home");
  const chat = document.getElementById("mori-chat");
  if (home && !home.classList.contains("is-hidden")) pushAside(home);
  if (chat && !chat.classList.contains("is-hidden")) pushAside(chat);
  // 画布挂载点不在 #mori-home 内，必须单独隐藏，否则会叠在设置页下面
  const canvasMount = document.getElementById("mori-canvas-mount");
  if (canvasMount) canvasMount.style.display = "none";
  // 设置模式：侧栏收窄到 1/9，分类按钮显示在侧栏里
  document.body.dataset.surface = "settings";
  window.dispatchEvent(new CustomEvent("mori:force-sidebar-open"));
  pushInFromRight(page);
  playSidebarSwap("in");

  // 同步工作区名称
  syncWorkspaceName();
}

/** 关闭设置页，回首页 */
export function closeSettingsPage(): void {
  const page = $("mori-settings-page");
  if (!page) return;
  /*
   * 关掉设置页时必须复位 API 导航模式：
   * 否则在「配置」子页点主页返回时，底部那个「返回上一页」按钮
   * （#mori-api-back）会一直留在侧栏上——它只在 API 子页该显示。
   */
  setApiNavMode(false);
  /*
   * 反向推屏：设置页整体向右推出，首页从左侧回位淡入。
   * 首页必须先在动画开始前变可见，才能在设置页滑走的过程中被看到。
   */
  const home = document.getElementById("mori-home");
  /*
   * 无条件回位：slideBackIn 内部会先 cancel 上一次推屏的残留动画，
   * 所以即使是在动画中途关闭，首页也能干净地回到原位淡入。
   */
  if (home) slideBackIn(home);
  pushOutToRight(page);
  delete document.body.dataset.surface;
  playSidebarSwap("out");
}

/** 设置页是否打开 */
export function isSettingsOpen(): boolean {
  const page = $("mori-settings-page");
  return !!page && !page.classList.contains("is-hidden");
}

/** 同步设置页里显示的工作区名 */
function syncWorkspaceName(): void {
  const el = document.querySelector<HTMLElement>("#mori-settings-page .mori-workspace-name");
  if (!el) return;
  const homeBtn = document.querySelector<HTMLElement>("#mori-home-workspace .mori-workspace-name");
  if (homeBtn) el.textContent = homeBtn.textContent ?? "默认工作区";
}

/** 分类切换 */
function switchPane(key: string): void {
  document.querySelectorAll<HTMLElement>(".mori-set-page-nav-item").forEach((b) => {
    b.classList.toggle("is-active", b.dataset.setpage === key);
  });
  document.querySelectorAll<HTMLElement>(".mori-set-page-pane").forEach((p) => {
    p.hidden = p.dataset.setpane !== key;
  });
  /*
   * 进入 API 设置时，左侧那个导航窗口整体换成厂商列表；
   * 切回别的分类要恢复成普通导航，否则用户没法离开这一页。
   */
  setApiNavMode(key === "api");
  if (key === "api") initApiSettings();

  /*
   * 整个右侧窗口切换动画：移除 class → 强制回流 → 加回，
   * 保证每次切分类都重新触发淡入，不再生硬闪现。
   */
  const content = document.querySelector<HTMLElement>(".mori-set-page-content");
  if (content) {
    content.classList.remove("is-switching");
    void content.offsetWidth;
    content.classList.add("is-switching");
  }
}

export function initSettingsPage(): void {
  // 关闭按钮
  $("mori-set-page-close")?.addEventListener("click", closeSettingsPage);

  // 分类切换
  document.querySelectorAll<HTMLElement>(".mori-set-page-nav-item").forEach((b) => {
    b.addEventListener("click", () => {
      const key = b.dataset.setpage;
      if (key) switchPane(key);
    });
  });

  /*
   * 侧栏「API 配置」按钮：点击后左右两个窗口一起进入子页面。
   * 左窗口 = 厂商列表（setApiNavMode(true) 切换），右窗口 = 模型配置面板。
   * 设置页若未打开先从首页推进来，再切到 api 子页。
   */
  $("mori-sidebar-api")?.addEventListener("click", () => {
    if (!isSettingsOpen()) openSettingsPage();
    switchPane("api");
  });

  /*
   * 设置页内的跳转入口（左侧分类导航已隐藏，改用内容区按钮）。
   * 通用页的「API 配置」行 → api 面板；API 面板的「‹ 返回」→ general。
   */
  document.querySelectorAll<HTMLElement>("[data-set-jump]").forEach((b) => {
    b.addEventListener("click", () => {
      const key = b.dataset.setJump;
      if (key) switchPane(key);
    });
  });

  // 设置页里的工作区按钮 -> 复用已有的工作区弹窗
  $("mori-set-workspace-btn")?.addEventListener("click", () => $("mori-home-workspace")?.click());


  // 工作区改变后，若设置页开着就同步显示
  window.addEventListener("mori:workspace-change", () => {
    if (isSettingsOpen()) syncWorkspaceName();
  });

  // API 子页的「返回上一页」：切回普通设置导航（通用）
  window.addEventListener("mori:settings-api-back", () => {
    if (isSettingsOpen()) switchPane("general");
  });
}

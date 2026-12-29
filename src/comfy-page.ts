/**
 * comfy-page.ts — 内置 ComfyUI（直接使用它的前端代码）
 *
 * ComfyUI 的前端产物已经复制进项目：`public/comfyui/`
 * （来源：ComfyUI 安装目录的 comfyui_frontend_package/static）。
 *
 * Vite 里 `/comfyui` 前缀同时承载两块：
 *   · public/comfyui 里存在的文件 → 本地静态（页面、assets、user.css…）
 *   · 其余（api / view / upload / ws…）→ 转发 8188 后端
 * 所以 iframe 加载 `/comfyui/` 时是**完全同源**的：
 * 页面与其后端接口同一个 origin，跨源子框架不渲染的问题随之消失。
 *
 * iframe 是普通 HTML 元素 → 圆角、裁切、自适应全部交给 CSS，
 * 与内置 PhotoCraft 编辑器同一套。
 */

import "./comfy-page.css";
import { bridgeIframeMouse } from "./iframe-mouse-bridge";
import { clearComfySidebarMirror, resetComfySidebarMirror } from "./comfy-sidebar-mirror";
import { closeLeftSubpage } from "./left-subpage";

/**
 * 同源入口：前端代码在项目里（public/comfyui），接口由 Vite 反代到 8188。
 *
 * 必须写成 `/comfyui/index.html` 而不是 `/comfyui/`：
 * 目录形式的请求会被 Vite 的 SPA fallback 抓走，返回项目自己的 index.html
 * （之前就是这个原因导致 iframe 里看到的是空壳页面）。
 */
const COMFY_URL = "/comfyui/index.html";

/**
 * 推屏动画参数：进入 = 从右侧整屏推入 + 模糊到清晰；离开 = 反向推出。
 *
 * 曲线用 `ease-out`：起步快、结尾平顺停住，全程不超过终点 ——
 * 原来那条 cubic-bezier(0.22, 1, 0.36, 1) 收尾偏"弹"，按要求去掉回弹感。
 */
const PANEL_BLUR = "18px";
const SLIDE_MS = 420;
const SLIDE_EASE = "ease-out";

let openToken = 0;

function $(id: string): HTMLElement | null {
  return document.getElementById(id);
}

/** ComfyUI 页面是否打开 */
export function isComfyPageOpen(): boolean {
  const page = $("mori-comfy-page");
  return Boolean(page && !page.hidden);
}

function frameEl(): HTMLIFrameElement | null {
  return $("mori-cui-frame") as HTMLIFrameElement | null;
}

/**
 * 让 iframe 指向 ComfyUI。
 * 用「实际 src」判断，避免模块状态与 DOM 不一致导致空白页。
 */
function loadFrame(force = false): void {
  const frame = frameEl();
  if (!frame) return;
  const want = force ? `${COMFY_URL}?t=${Date.now()}` : COMFY_URL;
  const current = frame.getAttribute("src") ?? "";
  if (force || !current.startsWith(COMFY_URL)) {
    frame.src = want;
  }
  // 转发 iframe 内的鼠标位置给父窗口，恢复侧栏触边开合
  bridgeIframeMouse(frame);
}

/**
 * 打开 ComfyUI 页面。
 * @param force true = 重新加载（相当于刷新）
 */
export async function openComfyPage(force = false): Promise<void> {
  const page = $("mori-comfy-page");
  if (!page) return;

  ++openToken;
  // 与 PhotoCraft 严格互斥：进入 ComfyUI 前彻底关闭图像编辑器及其侧栏
  window.dispatchEvent(new Event("mori:close-photocraft"));
  window.dispatchEvent(new Event("mori:close-web-browser"));
  document.body.classList.remove("photocraft-tool-rail-open");
  // 清掉上次退出动画的 fill 残留，否则会从半透明位置起播
  page.getAnimations().forEach((a) => a.cancel());
  // 清掉上次残留的子页面态（否则镜像图标会被 opacity:0 藏住）
  closeLeftSubpage();
  page.hidden = false;
  document.body.classList.add("is-comfy-open");

  /*
   * 进入动画：整屏从右侧推入（进入子页面 = 向左移）。
   * 方向、时长、曲线与图像编辑器 / 设置页完全一致。
   */
  void page.offsetWidth;
  page.animate(
    [
      { transform: "translateX(100%)", filter: `blur(${PANEL_BLUR})` },
      { transform: "translateX(0)", filter: "blur(0px)" },
    ],
    { duration: SLIDE_MS, easing: SLIDE_EASE },
  );

  // 直接加载；ComfyUI 若没启动，页面里会显示它自己的连接失败提示
  loadFrame(force);
  // 二次进入时强制重建图标（iframe 已加载但需要恢复镜像）
  resetComfySidebarMirror();
}

/** 关掉页面（iframe 保留，下次打开秒开） */
export function closeComfyPage(): void {
  const page = $("mori-comfy-page");
  if (!page) return;
  document.body.classList.remove("is-comfy-open");
  // 先收掉左侧子页面态，避免 left-subpage-open 残留影响下次进入
  closeLeftSubpage();
  // 移除镜像到 MORI 侧栏的 ComfyUI 按钮
  clearComfySidebarMirror();
  /*
   * 退出动画：整屏向右推出（返回 = 向右移）。
   * 动画播完再 hidden，否则会瞬间消失。
   */
  const anim = page.animate(
    [
      { transform: "translateX(0)", filter: "blur(0px)" },
      { transform: "translateX(100%)", filter: `blur(${PANEL_BLUR})` },
    ],
    { duration: SLIDE_MS, easing: SLIDE_EASE, fill: "both" },
  );
  const done = (): void => {
    page.hidden = true;
    anim.cancel();
  };
  anim.finished.then(done).catch(done);
}

/** 初始化：只处理「怎么离开这一页」 */
export function initComfyPage(): void {
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && isComfyPageOpen()) closeComfyPage();
  });

  // 点侧栏其它导航按钮时关掉本页
  document.addEventListener(
    "click",
    (e) => {
      if (!isComfyPageOpen()) return;
      const t = e.target as HTMLElement | null;
      const navBtn = t?.closest("#mori-sidebar .mori-nav-btn");
      if (!navBtn) return;
      if ((navBtn as HTMLElement).id === "mori-sidebar-comfyui") return;
      closeComfyPage();
    },
    true,
  );
}

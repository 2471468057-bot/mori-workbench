/**
 * photocraft-mount.ts — 内置 PhotoCraft 编辑器的**独立挂载**
 *
 * 为什么独立成模块（而不是放在 CanvasEngine 里）：
 *   CanvasEngine 是懒加载的（首次进画布才创建），首页还没有引擎实例。
 *   面板原来建在引擎里，导致「在主页点图标完全没反应」。
 *   这里在应用启动时就创建面板、挂到 #mori-main 上，任何界面都能打开。
 *
 * 与画布互通：
 *   · 导入：调用 app.ts 暴露的 getSelectedImagePath()，没有就跳过；
 *   · 回填：调 importImageToCanvas()（它内部会确保画布已创建）。
 */

import { PhotoCraftPanel } from "./canvas/photocraft-panel";
import { closeComfyPage, isComfyPageOpen } from "./comfy-page";

interface CanvasBridge {
  getSelectedImagePath: () => string | null;
  importImageToCanvas: (dataUrl: string) => Promise<void>;
}

let panel: PhotoCraftPanel | null = null;

/**
 * 启动内置编辑器：创建面板 + 绑侧栏图标事件。
 *
 * @param bridge 画布桥接（导入取图 / 回填建卡）
 */
export function initPhotoCraft(bridge: CanvasBridge): void {
  const host = document.getElementById("mori-main");
  if (!host) return;
  if (panel) return;

  panel = new PhotoCraftPanel(host as HTMLElement, {
    getSourcePath: () => {
      try {
        return bridge.getSelectedImagePath();
      } catch {
        return null;
      }
    },
    onImportBack: (dataUrl) => {
      void bridge.importImageToCanvas(dataUrl);
    },
  });

  // 侧栏图标 → 打开/关闭编辑器
  window.addEventListener("mori:close-photocraft", () => {
    document.body.classList.remove("photocraft-tool-rail-open");
    if (panel?.isVisible) panel.hide();
  });
  window.addEventListener("mori:open-photocraft", () => {
    if (!panel) return;
    // 与 ComfyUI 严格互斥：打开 PhotoCraft 前彻底关闭 ComfyUI 及其侧栏
    if (isComfyPageOpen()) closeComfyPage();
    window.dispatchEvent(new Event("mori:close-web-browser"));
    document.body.classList.remove("is-comfy-open", "left-subpage-open");
    panel.toggle();
  });

  /*
   * 卡片右键「用图片编辑器打开」→ 带上这张图的路径直接打开编辑器。
   * 由 CanvasEngine 派发，避免两个模块互相 import。
   */
  window.addEventListener("mori:edit-image", (e) => {
    const src = (e as CustomEvent<{ srcPath?: string }>).detail?.srcPath;
    if (!src || !panel) return;
    if (panel.isVisible) panel.hide();
    // 等退场动画走完再进，避免两套动画叠在一起
    window.setTimeout(() => panel?.show(src), 260);
  });

  /*
   * 点侧栏的导航按钮（主页 / 返回上一层 / 项目库 / 画布空间 / 设置）时，
   * 先把编辑器关掉。
   *
   * 编辑器面板 z-index 500 铺满整个主区，不关的话界面确实在下面切换了，
   * 但被面板盖住看不见 —— 用户就会觉得「点按钮右边没变化」。
   */
  document.addEventListener(
    "click",
    (e) => {
      if (!panel?.isVisible) return;
      const t = e.target as HTMLElement | null;
      const navBtn = t?.closest(
        "#mori-sidebar [data-home-nav], #mori-sidebar .mori-nav-btn",
      );
      if (!navBtn) return;
      // 点的是编辑器图标本身 → 交给上面的 toggle 处理
      if ((navBtn as HTMLElement).id === "mori-sidebar-photocraft") return;
      panel.hide();
    },
    true,
  );
}

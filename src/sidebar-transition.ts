/**
 * sidebar-transition.ts — 切换界面时左侧栏的切换动画
 *
 * 不同界面的侧栏内容不一样（首页 6 个键、画布页 2 个、设置页 3 个），
 * 靠 display:none 瞬间换掉，切换时「啪」一下完全没有过渡感。
 *
 * 做法：切换时让侧栏内容区做一次「缩放 + 淡入」。
 *
 * 为什么不用位移：
 *   #mori-sidebar 是 overflow:hidden 的圆角面板，内容做 translate 会被
 *   直接裁掉，肉眼看不出在动。scale + opacity 不受裁剪影响，最明显。
 *
 * 用 el.animate() 而不是 CSS animation：命令式，元素可见就一定会播。
 */

const DURATION = 380;
const EASE = "cubic-bezier(0.22, 1, 0.36, 1)";

let currentAnim: Animation | null = null;

/**
 * 播放侧栏内容切换动画。
 *
 * @param direction "in"  进入更深界面（略微放大落位）
 *                  "out" 返回较浅界面（略微缩小落位）
 */
export function playSidebarSwap(direction: "in" | "out" = "in"): void {
  const foot = document.querySelector<HTMLElement>("#mori-sidebar .mori-sidebar-foot");
  if (!foot) return;

  currentAnim?.cancel();
  const fromScale = direction === "in" ? 0.9 : 0.94;

  currentAnim = foot.animate(
    [
      { opacity: 0, scale: fromScale },
      { opacity: 1, scale: 1 },
    ],
    { duration: DURATION, easing: EASE },
  );
}

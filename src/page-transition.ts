/**
 * page-transition.ts — 整页切换的「推屏」动画
 *
 * 用户要求：切换页面要有「整个窗口在移动」的感觉，
 * 而不是原地淡入淡出。所以做成推屏式：
 *
 *   进入设置页  首页整体左移并淡出 ← 设置页从右侧整屏推入
 *   退出设置页  设置页整体向右推出  → 首页从左侧回位并淡入
 *
 * 为什么用 Web Animations API：
 *   这些页面靠 display:none 切换，CSS animation 是否重播取决于样式重算
 *   时机，在 WebView2 里不稳定。el.animate() 是命令式的，一定会播。
 *   和对话页（chat-page.ts 的 animateIn/animateOut）同一套机制。
 */

/** 所有页面切换（首页↔画布↔设置↔对话）统一用这个时长和缓动 */
const IN_MS = 420;
const OUT_MS = 420;
const EASE = "cubic-bezier(0.22, 1, 0.36, 1)";

/** 页面互推时，旧页面往旁边让开的幅度 */
const PUSH_ASIDE = "34%";

/**
 * 运动模糊强度。
 * 推屏时页面高速横移，叠加一层 filter:blur() 模拟相机拖影，
 * 到位的瞬间归零 —— 这是让「整屏推屏」看起来有速度感的关键。
 */
const MOTION_BLUR = "18px";

let activeAnims: Animation[] = [];

function cancelActive(): void {
  activeAnims.forEach((a) => {
    try {
      a.cancel();
    } catch {
      /* 忽略 */
    }
  });
  activeAnims = [];
}

/**
 * 新页面从右侧整屏推入（同时清掉残留的 is-hidden）。
 */
export function pushInFromRight(el: HTMLElement | null): void {
  if (!el) return;
  el.classList.remove("is-leaving");
  el.classList.remove("is-hidden");
  // display:none → flex 后强制一次布局，避免紧接 animate 丢起始帧
  void el.offsetWidth;

  const anim = el.animate(
    [
      { transform: "translateX(100%)", filter: `blur(${MOTION_BLUR})` },
      { transform: "translateX(0)", filter: "blur(0px)" },
    ],
    { duration: IN_MS, easing: EASE },
  );
  activeAnims.push(anim);
}

/**
 * 旧页面往左让开并淡出，播完后 display:none（并清掉动画的 fill 残留）。
 */
export function pushAside(el: HTMLElement | null, onDone?: () => void): void {
  if (!el) return;
  el.classList.remove("is-hidden");
  void el.offsetWidth;
  const anim = el.animate(
    [
      { transform: "translateX(0)", opacity: 1, filter: "blur(0px)" },
      {
        transform: `translateX(-${PUSH_ASIDE})`,
        opacity: 0,
        filter: `blur(${MOTION_BLUR})`,
      },
    ],
    { duration: IN_MS, easing: EASE, fill: "both" },
  );
  activeAnims.push(anim);

  const finish = () => {
    /*
     * 顺序：先 display:none，再 cancel 动画。
     * 反过来 cancel 会立刻撤掉 fill 效果，元素闪回原位再消失。
     */
    el.classList.add("is-hidden");
    anim.cancel();
    onDone?.();
  };
  anim.finished.then(finish).catch(finish);
}

/**
 * 当前页面整屏向右推出，播完后再 display:none。
 */
export function pushOutToRight(el: HTMLElement | null, onDone?: () => void): void {
  if (!el) return;
  if (el.classList.contains("is-hidden")) {
    onDone?.();
    return;
  }
  const anim = el.animate(
    [
      { transform: "translateX(0)", filter: "blur(0px)" },
      { transform: "translateX(100%)", filter: `blur(${MOTION_BLUR})` },
    ],
    { duration: OUT_MS, easing: EASE, fill: "both" },
  );
  activeAnims.push(anim);

  const finish = () => {
    el.classList.add("is-hidden");
    anim.cancel();
    onDone?.();
  };
  anim.finished.then(finish).catch(finish);
}

/**
 * 让之前被推开的页面回位并淡入（从左侧回来）。
 * 调用前需要先把 is-hidden 摘掉。
 */
export function slideBackIn(el: HTMLElement | null): void {
  if (!el) return;
  // 清掉上一次推屏留下的 fill 残留，否则会从半透明位置起播
  activeAnims.forEach((a) => {
    try {
      a.cancel();
    } catch {
      /* 忽略 */
    }
  });
  activeAnims = [];
  el.classList.remove("is-hidden");
  void el.offsetWidth;
  const anim = el.animate(
    [
      {
        transform: `translateX(-${PUSH_ASIDE})`,
        opacity: 0,
        filter: `blur(${MOTION_BLUR})`,
      },
      { transform: "translateX(0)", opacity: 1, filter: "blur(0px)" },
    ],
    { duration: IN_MS, easing: EASE },
  );
  activeAnims.push(anim);
}

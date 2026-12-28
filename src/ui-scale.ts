/**
 * ui-scale.ts — 按窗口尺寸缩放界面（输入面板、卡片默认大小）
 *
 * 为什么需要：
 *   tauri.conf.json 里窗口默认 1729 宽，之前所有尺寸都按这个基准写死。
 *   用户把窗口拉大到 2000+ 之后，720px 的输入框和 300px 的卡片在屏幕上
 *   就显得很小（占屏比例变小），观感很别扭。
 *
 * 做法：
 *   基准宽 BASE_W = 1729，scale = clamp(innerWidth / BASE_W, 1, 1.55)。
 *   · CSS 侧读 --mori-ui-scale，用 calc(基准值 * var(--mori-ui-scale)) 缩放
 *   · TS 侧（卡片尺寸）直接调 uiScale()
 *
 * 只放大不缩小（下限 1）：窗口变小时保持原尺寸，避免字太小看不清。
 */

/**
 * 设计基准宽度。
 *
 * 1729 是 tauri.conf.json 的默认窗口宽，但按它做基准的话，
 * 1807 宽的窗口只放大 4.5%，几乎看不出变化（用户反馈"还是太小"）。
 * 取 1500：常见笔记本 / 半屏窗口的宽度，在这个基础上放大窗口才有明显效果。
 * 想整体再大一档就调小这个值，想保守就调大到 1729。
 */
  const BASE_W = 1500;
  /** 设计基准高度（与 tauri.conf.json 默认窗口高一致） */
  const BASE_H = 894;
  /**
   * 缩放上下限。
   * 完整等比缩放：窗口变小也跟着缩，所以下限放到 0.72；
   * 上限保留 1.55，避免超大屏上 UI 过大。
   */
  const MIN_SCALE = 0.72;
  const MAX_SCALE = 1.55;

let current = 1;
/** 已启动标记：多处调用只生效一次，回调按注册顺序追加 */
let started = false;
const callbacks: Array<(scale: number, prev: number) => void> = [];

/** 当前缩放系数 */
export function uiScale(): number {
  return current;
}

  function compute(): number {
    const w = window.innerWidth || BASE_W;
    const h = window.innerHeight || BASE_H;
    /*
     * 宽高都参与：取两者的较小值（木桶效应），
     * 这样窗口变矮时 UI 也会跟着缩，不会溢出。
     */
    const raw = Math.min(w / BASE_W, h / BASE_H);
    return Math.min(MAX_SCALE, Math.max(MIN_SCALE, raw));
  }

/**
 * 启动缩放（可多处调用，只初始化一次；回调会全部收到通知）。
 * @param onScale 系数变化时回调（画布用它同步缩放已有卡片）
 */
export function initUiScale(onScale?: (scale: number, prev: number) => void): void {
  if (onScale) callbacks.push(onScale);
  if (started) return;
  started = true;

  const apply = (): void => {
    const next = compute();
    // 变化小于 2% 就忽略，避免窗口拖拽过程中疯狂重排
    if (Math.abs(next - current) < 0.02) return;
    const prev = current;
    current = next;
    document.documentElement.style.setProperty("--mori-ui-scale", String(next));
    for (const cb of callbacks) cb(next, prev);
  };
  current = compute();
  document.documentElement.style.setProperty("--mori-ui-scale", String(current));
  window.addEventListener("resize", apply, { passive: true });
}

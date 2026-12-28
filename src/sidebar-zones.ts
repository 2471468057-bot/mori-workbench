/**
 * sidebar-zones.ts — 侧栏触边开合判定（独立配置）
 *
 * 为什么独立成模块：
 *   后续会有多个界面（首页 / 对话页 / 无限画布…），侧栏尺寸各不相同。
 *   把「鼠标在哪展开、在哪收起」的阈值集中到这张配置表里，
 *   新增界面只加一条配置，不用去 shell.ts 里翻逻辑。
 *
 * 判定规则：
 *   · 收起态：鼠标进入左边缘 trigger 范围内 → 展开
 *   · 展开态：鼠标在 keep 范围内 → 保持；移出 → 延迟收起
 *
 * keep 优先取 CSS 变量 --mori-sidebar-w 的实时值（响应式，随窗口缩放），
 * 保证「窗口移进去多少就不会消失」与实际渲染宽度一致。
 */

/* ==================== 界面配置 ==================== */

export interface SurfaceZone {
  /** 收起态：鼠标进入左边缘多少 px 触发展开 */
  trigger: number;
  /** 展开态保持范围的最小 px（CSS 变量值更大时以 CSS 为准） */
  keepMin: number;
  /** 收起延迟（毫秒） */
  closeDelay: number;
}

/**
 * 按 data-surface 配置的开合区域。
 * 新增界面时在这里加一条即可。
 */
const ZONES: Record<string, SurfaceZone> = {
  /** 首页 / 默认 */
  default: { trigger: 100, keepMin: 220, closeDelay: 150 },
  /** 对话页（侧栏 20%） */
  chat: { trigger: 100, keepMin: 220, closeDelay: 220 },
  /** 无限画布（预留，侧栏较窄） */
  canvas: { trigger: 100, keepMin: 160, closeDelay: 150 },
};

/** 取当前界面的配置 */
function currentZone(surface: string | undefined): SurfaceZone {
  return (surface && ZONES[surface]) || ZONES.default;
}

/* ==================== 核心判定 ==================== */

/**
 * 计算当前展开态下应保持侧栏打开的区域宽度。
 * 优先读 CSS 变量 --mori-sidebar-w 的实时像素值。
 */
export function keepWidth(sidebar: HTMLElement | null, surface?: string): number {
  const cfg = currentZone(surface);
  if (!sidebar) return cfg.keepMin;

  let cssWidth = 0;
  try {
    const raw = getComputedStyle(sidebar).getPropertyValue("--mori-sidebar-w").trim();
    if (raw.endsWith("%")) {
      // 百分比：相对 #mori-window 的实际宽度
      const host = document.getElementById("mori-window");
      const base = host ? host.getBoundingClientRect().width : window.innerWidth;
      cssWidth = (parseFloat(raw) / 100) * base;
    } else if (raw.endsWith("px")) {
      cssWidth = parseFloat(raw);
    }
    if (!cssWidth || Number.isNaN(cssWidth)) {
      cssWidth = sidebar.getBoundingClientRect().width;
    }
  } catch {
    cssWidth = sidebar.getBoundingClientRect().width;
  }

  // 留一点缓冲：鼠标在侧栏边缘外一点点也不收起
  return Math.max(cfg.keepMin, Math.round(cssWidth) + 12);
}

/** 收起态的触发宽度 */
export function triggerWidth(surface?: string): number {
  return currentZone(surface).trigger;
}

/** 收起延迟 */
export function closeDelay(surface?: string): number {
  return currentZone(surface).closeDelay;
}

/**
 * 判定鼠标位置 x 是否应让侧栏保持/变为展开。
 * @param x        鼠标相对窗口左边缘的横坐标
 * @param isOpen   当前是否展开
 * @param sidebar  侧栏元素
 * @param surface  当前界面标识（body.dataset.surface）
 */
export function shouldOpen(
  x: number,
  isOpen: boolean,
  sidebar: HTMLElement | null,
  surface?: string
): boolean {
  const zone = isOpen ? keepWidth(sidebar, surface) : triggerWidth(surface);
  return x <= zone;
}

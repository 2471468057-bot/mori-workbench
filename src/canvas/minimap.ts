/**
 * 画布小地图（右下角悬浮缩略窗）
 *
 * 显示整张画布的缩略图：所有卡片按位置缩放画成小方块，
 * 再用一个亮框标出当前视口范围。
 *
 * 交互：
 *   · 点击小地图任意位置 → 相机立刻移到那里（该点居中）
 *   · 按住拖动 → 连续平移
 *
 * 只读渲染，不改任何节点数据。
 */

import type { Camera, CanvasNode } from "./types";

interface MinimapOptions {
  /** 点击/拖动小地图时回调：把相机对准这个世界坐标 */
  onNavigate: (worldX: number, worldY: number) => void;
  /** 点「复位」按钮：相机回到默认视图 */
  onReset?: () => void;
}

/** 不同节点类型在小地图里的配色 */
const KIND_COLOR: Record<string, string> = {
  image: "#8fb4ff",
  draw: "#7aa2ff",
  area: "#5fd3c0",
  pano: "#63d6ff",
  video: "#b28dff",
  model3d: "#ffb86b",
  hd: "#9fd39f",
  lora: "#8d93a8",
  text: "#c8d2e0",
};

const PAD = 8; // 小地图内边距（CSS px）
/*
 * 缩略图基准尺寸。
 *
 * 之前宽、高各自用「视口宽 × 0.12」「视口高 × 0.12」独立算，
 * 再由各自的 min/max 夹取 —— 结果比例完全取决于窗口形状：
 * 宽屏（1729×894）本该是 207×107，但高被下限 72 抬起来、
 * 宽被上限 320 卡住，宽高比就漂到 2.9:1 这种很扁的形状，
 * 看起来「跟窗口对不上」（用户反馈）。
 *
 * 现在改成：**只按一个边长决定大小，固定 16:10 比例**，
 * 小地图形状稳定，不随窗口长短边跳变。
 */
const MIN_W = 160;
const MAX_W = 320;
const MINIMAP_W_RATIO = 0.13;
/** 宽高比：16:10 */
const ASPECT = 10 / 16;

export class Minimap {
  private root: HTMLDivElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  /** 右下角的放大倍率标签（如 68%） */
  private zoomEl: HTMLDivElement;
  private opts: MinimapOptions;

  /** 世界坐标 → 小地图坐标的变换参数 */
  private scale = 1;
  private offsetX = 0;
  private offsetY = 0;
  /** 世界包围盒原点（用于坐标换算） */
  private worldLeft = 0;
  private worldTop = 0;

  private dragging = false;
  /** 当前视口框在 canvas 上的矩形（CSS 像素），供拖拽命中判断 */
  private frameRect = { x: 0, y: 0, w: 0, h: 0 };
  /** 拖动框时：视口中心相对鼠标世界点的偏移（保持按下时的相对位置，框才跟手） */
  private grabOffset: { x: number; y: number } | null = null;
  /**
   * 拖动框期间**冻结的包围盒**。
   *
   * 必须冻结：包围盒包含视口，若不冻结，拖框 → 视口动 → 包围盒变 →
   * 坐标系每帧都在变 → 框"追不上手"（用户反馈的拖不动/乱跳）。
   * 冻结后坐标系固定，框才能 1:1 跟手。
   */
  private frozenBox: { left: number; top: number; right: number; bottom: number } | null = null;
  /** 上一帧算出的最终包围盒（供拖动开始时冻结用） */
  private lastBox: { left: number; top: number; right: number; bottom: number } | null = null;

  constructor(host: HTMLElement, opts: MinimapOptions) {
    this.opts = opts;
    this.root = document.createElement("div");
    this.root.className = "minimap";
    this.canvas = document.createElement("canvas");
    this.canvas.className = "minimap-canvas";
    this.root.appendChild(this.canvas);
    /*
     * 底部一行：只放倍率文字（居中）。
     * 不再放「复位」小按钮 —— 用户反馈按钮太小难点，
     * 改成「点缩略图中心 = 回中、点四周 = 移动视口」的整块交互。
     */
    const bottom = document.createElement("div");
    bottom.className = "minimap-bottom";
    // 放大倍率标签：显示当前画布缩放（如 68%），让用户知道自己在什么比例看
    this.zoomEl = document.createElement("div");
    this.zoomEl.className = "minimap-zoom";
    this.zoomEl.textContent = "100%";
    bottom.appendChild(this.zoomEl);
    this.root.appendChild(bottom);
    this.ctx = this.canvas.getContext("2d");

    /*
     * 小地图坐标 → 世界坐标。
     *
     * render 里：toX(x) = x*fit + offsetX，且 offsetX 已经包含了 -left*fit。
     * 所以反解就是 (mx - offsetX) / fit —— **不能再加 worldLeft**。
     */
    const toWorld = (clientX: number, clientY: number) => {
      const rect = this.canvas.getBoundingClientRect();
      const mx = clientX - rect.left;
      const my = clientY - rect.top;
      return {
        x: this.scale ? (mx - this.offsetX) / this.scale : 0,
        y: this.scale ? (my - this.offsetY) / this.scale : 0,
      };
    };

    /** 判断是否点在视口框内（容差 6px，方便抓取） */
    const hitFrame = (clientX: number, clientY: number): boolean => {
      const rect = this.canvas.getBoundingClientRect();
      const mx = clientX - rect.left;
      const my = clientY - rect.top;
      const f = this.frameRect;
      const TOL = 6;
      return (
        mx >= f.x - TOL &&
        mx <= f.x + f.w + TOL &&
        my >= f.y - TOL &&
        my <= f.y + f.h + TOL
      );
    };

    /*
     * 交互（三种）：
     *   · 在视口框内按下 → **抓取拖动框**：记住鼠标世界点与视口中心的偏移，
     *     拖动时保持这个偏移，框跟着鼠标走（不会"跳到鼠标中心"）。
     *   · 在框外按下 → 直接把该点移到视口中心（快速跳转）。
     *   · **双击** → 回到默认视图（不管点在哪）。
     *
     * 双击自己判定：pointerdown 里已经 preventDefault，原生 dblclick 不可靠。
     */
    let lastTapAt = 0;
    let lastTapX = 0;
    let lastTapY = 0;
    const DOUBLE_MS = 320;
    const DOUBLE_DIST = 14;

    this.root.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const t = e.target as HTMLElement | null;
      if (t && t.closest(".minimap-bottom")) return;
      e.preventDefault();
      e.stopPropagation();

      // —— 双击检测（先于拖动/跳转，双击不触发单次行为）——
      const now = performance.now();
      const isDouble =
        now - lastTapAt < DOUBLE_MS &&
        Math.hypot(e.clientX - lastTapX, e.clientY - lastTapY) < DOUBLE_DIST;
      lastTapAt = now;
      lastTapX = e.clientX;
      lastTapY = e.clientY;
      if (isDouble) {
        lastTapAt = 0; // 复位，避免三击又触发
        this.dragging = false;
        this.grabOffset = null;
        this.frozenBox = null;
        this.root.classList.remove("is-dragging");
        this.opts.onReset?.();
        return;
      }

      // 当前视口中心（世界坐标）
      const world = toWorld(e.clientX, e.clientY);
      const viewCenterX = (this.frameRect.x + this.frameRect.w / 2 - this.offsetX) / this.scale;
      const viewCenterY = (this.frameRect.y + this.frameRect.h / 2 - this.offsetY) / this.scale;

      if (hitFrame(e.clientX, e.clientY)) {
        // 抓取模式：记住「视口中心 - 鼠标点」的世界偏移
        this.grabOffset = { x: viewCenterX - world.x, y: viewCenterY - world.y };
        /*
         * 冻结当前包围盒：拖框时视口在动，若不冻结包围盒会跟着变、
         * 坐标系每帧重算 → 框追不上手（表现为拖不动/乱跳）。
         */
        this.frozenBox = this.lastBox ? { ...this.lastBox } : null;
      } else {
        // 框外点击：直接跳转（把该点放到视口中心）
        this.grabOffset = { x: 0, y: 0 };
        this.opts.onNavigate(world.x, world.y);
      }
      this.dragging = true;
      this.root.setPointerCapture(e.pointerId);
      this.root.classList.add("is-dragging");
    });
    this.root.addEventListener("pointermove", (e) => {
      if (!this.dragging) return;
      e.preventDefault();
      e.stopPropagation();
      const world = toWorld(e.clientX, e.clientY);
      const off = this.grabOffset ?? { x: 0, y: 0 };
      // 新的视口中心 = 鼠标世界点 + 按下时的偏移
      this.opts.onNavigate(world.x + off.x, world.y + off.y);
    });
    const end = (e: PointerEvent) => {
      if (!this.dragging) return;
      this.dragging = false;
      this.grabOffset = null;
      this.frozenBox = null; // 松开后解冻，恢复自适应包围盒
      this.root.classList.remove("is-dragging");
      try {
        this.root.releasePointerCapture(e.pointerId);
      } catch {
        /* 忽略 */
      }
    };
    this.root.addEventListener("pointerup", end);
    this.root.addEventListener("pointercancel", end);
    // 阻止滚轮穿透到画布
    this.root.addEventListener(
      "wheel",
      (e) => {
        e.stopPropagation();
      },
      { passive: true },
    );

    host.appendChild(this.root);
  }

  /** 重新绘制（节点或相机变化时调用） */
  render(
    nodes: CanvasNode[],
    camera: Camera,
    viewportW: number,
    viewportH: number,
  ): void {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    /*
     * 尺寸：只按视口宽度算，固定 16:10。
     * 不再让高度独立依赖视口高度 —— 那会让小地图形状随窗口长短边乱变，
     * 短窗口时高被下限顶住、宽被上限压住，比例就漂了（用户反馈的「不对」）。
     */
    const cssW = Math.round(
      Math.max(MIN_W, Math.min(MAX_W, viewportW * MINIMAP_W_RATIO)),
    );
    const cssH = Math.round(cssW * ASPECT);
    // 更新放大倍率标签
    this.zoomEl.textContent = `${Math.round(camera.scale * 100)}%`;
    if (this.canvas.width !== Math.round(cssW * dpr) || this.canvas.height !== Math.round(cssH * dpr)) {
      this.canvas.width = Math.round(cssW * dpr);
      this.canvas.height = Math.round(cssH * dpr);
      this.canvas.style.width = `${cssW}px`;
      this.canvas.style.height = `${cssH}px`;
    }
    const ctx = this.ctx;
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    // 世界包围盒：所有节点 + 当前视口，保证视口框永远可见
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    const expand = (x: number, y: number, w: number, h: number) => {
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x + w);
      bottom = Math.max(bottom, y + h);
    };
    /*
     * 包围盒 = 卡片范围 ∪ **当前视口范围**（再外扩一圈留白）。
     *
     * 为什么必须把视口算进来：只按卡片算的话，一旦把画布拖到卡片范围外，
     * 视口框就跑到缩略图外面「消失」了（用户反馈）。
     * 并进视口后，视口框永远在缩略图内可见、可以抓起来拖。
     *
     * 拖动稳定性靠「抓取模式」（见 pointerdown/move）：
     * 按下时记住鼠标相对视口中心的偏移，拖动时按偏移换算，
     * 包围盒随视口扩展也不影响手感 —— 不会「追不上手」。
     */
    const LIM = 1_000_000;
    const okNode = (n: CanvasNode) =>
      Number.isFinite(n.x) && Number.isFinite(n.y) &&
      Number.isFinite(n.width) && Number.isFinite(n.height) &&
      Math.abs(n.x) <= LIM && Math.abs(n.y) <= LIM;
    const validNodes = nodes.filter(okNode);
    for (const n of validNodes) expand(n.x, n.y, n.width, n.height);

    // 当前视口矩形
    const cs = Number.isFinite(camera.scale) && camera.scale > 0 ? camera.scale : 1;
    const cx = Number.isFinite(camera.x) ? camera.x : 0;
    const cy = Number.isFinite(camera.y) ? camera.y : 0;
    const viewX = -cx / cs;
    const viewY = -cy / cs;
    const viewW = viewportW / cs;
    const viewH = viewportH / cs;

    if (!Number.isFinite(left)) {
      // 空画布：只按视口定包围盒（下面统一外扩留白）
      left = viewX;
      top = viewY;
      right = viewX + viewW;
      bottom = viewY + viewH;
    } else {
      // 有卡片：把卡片范围和视口范围并起来，框就不会跑出缩略图
      left = Math.min(left, viewX);
      top = Math.min(top, viewY);
      right = Math.max(right, viewX + viewW);
      bottom = Math.max(bottom, viewY + viewH);
    }
    {
      /*
       * 统一外扩留白：至少留出 1/4 个视口，让视口框四周有活动空间、
       * 不会贴着缩略图边缘（贴边时框看起来像「消失」）。
       */
      const padX = Math.max(60, viewW * 0.25, (right - left) * 0.06);
      const padY = Math.max(50, viewH * 0.25, (bottom - top) * 0.06);
      left -= padX;
      right += padX;
      top -= padY;
      bottom += padY;
    }

    if (!Number.isFinite(left)) {
      left = 0;
      top = 0;
      right = 1000;
      bottom = 1000;
    }
    /*
     * 拖动视口框期间用**冻结的包围盒**，保证坐标系不变、框 1:1 跟手。
     * （不冻结的话包围盒随视口每帧变化，框会"追不上手"。）
     */
    const fb = this.frozenBox;
    const useLeft = fb ? fb.left : left;
    const useTop = fb ? fb.top : top;
    const useRight = fb ? fb.right : right;
    const useBottom = fb ? fb.bottom : bottom;
    // 记下本帧包围盒，拖动开始时用它冻结
    this.lastBox = { left: useLeft, top: useTop, right: useRight, bottom: useBottom };
    const useWorldW = Math.max(1, useRight - useLeft);
    const useWorldH = Math.max(1, useBottom - useTop);
    const fit = Math.min((cssW - PAD * 2) / useWorldW, (cssH - PAD * 2) / useWorldH);

    this.scale = fit;
    this.worldLeft = useLeft;
    this.worldTop = useTop;
    this.offsetX = (cssW - useWorldW * fit) / 2 - useLeft * fit;
    this.offsetY = (cssH - useWorldH * fit) / 2 - useTop * fit;

    const toX = (x: number) => x * fit + this.offsetX;
    const toY = (y: number) => y * fit + this.offsetY;

    // 节点（只画坐标合法的）
    for (const n of validNodes) {
      const w = Math.max(2, n.width * fit);
      const h = Math.max(2, n.height * fit);
      ctx.fillStyle = KIND_COLOR[n.kind] ?? "#9aa4b8";
      ctx.globalAlpha = 0.75;
      // 圆角矩形
      const r = Math.min(3, w / 2, h / 2);
      const x = toX(n.x);
      const y = toY(n.y);
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.arcTo(x + w, y, x + w, y + h, r);
      ctx.arcTo(x + w, y + h, x, y + h, r);
      ctx.arcTo(x, y + h, x, y, r);
      ctx.arcTo(x, y, x + w, y, r);
      ctx.closePath();
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    /*
     * 视口框：先给视口外蒙一层暗罩，让「当前看的是哪一块」一眼可辨；
     * 再画高亮边框。
     *
     * 包围盒已经包含视口并留了 1/4 视口的空白，所以这里的框一定在
     * canvas 内，不需要再裁剪（但仍做一次兜底夹取，防止极端值）。
     */
    const vxRaw = toX(viewX);
    const vyRaw = toY(viewY);
    const vwRaw = Math.max(6, viewW * fit);
    const vhRaw = Math.max(6, viewH * fit);

    // 记录框矩形（供拖动命中判断；用未裁剪的值，便于抓取）
    this.frameRect = { x: vxRaw, y: vyRaw, w: vwRaw, h: vhRaw };

    // 兜底夹取到 canvas 内，防止极端缩放时画到外面
    const vx = Math.max(0, Math.min(cssW, vxRaw));
    const vy = Math.max(0, Math.min(cssH, vyRaw));
    const vRight = Math.max(0, Math.min(cssW, vxRaw + vwRaw));
    const vBottom = Math.max(0, Math.min(cssH, vyRaw + vhRaw));
    const vw = Math.max(0, vRight - vx);
    const vh = Math.max(0, vBottom - vy);

    // 视口外暗罩（用夹取后的矩形算四块，保证不会画到画布外）
    ctx.fillStyle = "rgba(4, 6, 10, 0.5)";
    ctx.fillRect(0, 0, cssW, vy); // 上
    ctx.fillRect(0, vy + vh, cssW, Math.max(0, cssH - (vy + vh))); // 下
    ctx.fillRect(0, vy, vx, vh); // 左
    ctx.fillRect(vx + vw, vy, Math.max(0, cssW - (vx + vw)), vh); // 右

    // 视口内填充 + 亮边框
    if (vw > 0.5 && vh > 0.5) {
      ctx.fillStyle = "rgba(150, 185, 255, 0.14)";
      ctx.fillRect(vx, vy, vw, vh);
      ctx.strokeStyle = "#cfe0ff";
      ctx.lineWidth = 2;
      ctx.strokeRect(vx + 1, vy + 1, Math.max(0, vw - 2), Math.max(0, vh - 2));
    }
  }

  destroy(): void {
    this.root.remove();
  }
}

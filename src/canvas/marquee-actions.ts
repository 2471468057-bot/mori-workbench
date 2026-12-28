/**
 * 框选浮动操作条（Marquee Action Bar）
 *
 * 在画布空白处拖出框、命中卡片后，在框上方浮出操作条：
 *   · N 张    —— 框内数量提示
 *   · X轴对齐 —— 把框内卡片横向排成一行（统一 y）
 *   · Y轴对齐 —— 把框内卡片纵向排成一列（统一 x）
 *   · 堆叠    —— 把框内卡片叠成一叠
 *   · 编组    —— 把框内卡片设为一个整体（同组一起拖动）
 *
 * 挂 host 层（屏幕坐标），不随相机 transform。
 * 支持 follow()：拖多选卡片时按位移跟随，不累积误差。
 */

export interface MarqueeActionBarOptions {
  /** 编组回调 */
  onGroup: () => void;
  /** 堆叠回调 */
  onStack?: () => void;
  /** 框内卡片数量（<1 不显示） */
  cardCount: number;
}

export class MarqueeActionBar {
  private el: HTMLElement;
  private host: HTMLElement;
  private visible = false;
  /** 显示时的框坐标（host 相对）。follow() 按位移重定位，不累积误差。 */
  private rect: { x: number; y: number; width: number; height: number } | null = null;
  /** 框顶放不下、翻到框下方时保持同一侧。 */
  private flipped = false;

  constructor(host: HTMLElement) {
    this.host = host;
    this.el = document.createElement("div");
    this.el.className = "marquee-actions";
    this.el.hidden = true;
    this.el.innerHTML = `
      <div class="ma-group" hidden>
        <span class="ma-count"></span>
        <button type="button" class="ma-btn ma-btn-primary" data-ma="stack">堆叠</button>
        <button type="button" class="ma-btn" data-ma="group">编组</button>
      </div>
    `;
    this.host.appendChild(this.el);
    this.bind();
  }

  /** 给某个按钮绑定「按下不冒泡 + 点击触发回调并收起」 */
  private bindButton(key: string, action: (() => void) | undefined): void {
    const btn = this.el.querySelector<HTMLElement>(`[data-ma="${key}"]`);
    if (!btn) return;
    btn.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      e.preventDefault();
    });
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      action?.();
      this.hide();
    });
  }

  private bind(): void {
    this.bindButton("group", () => this.opts?.onGroup());
    this.bindButton("stack", () => this.opts?.onStack?.());
    // 整条不参与画布拖拽（pointerdown/up/move 不冒泡到画布）
    this.el.addEventListener("pointerdown", (e) => e.stopPropagation());
    this.el.addEventListener("pointerup", (e) => e.stopPropagation());
    this.el.addEventListener("pointermove", (e) => e.stopPropagation());
  }

  private opts: MarqueeActionBarOptions | null = null;

  /** 显示操作条。rect 为框坐标（相对 host 的屏幕坐标）。 */
  show(
    rect: { x: number; y: number; width: number; height: number },
    opts: MarqueeActionBarOptions,
  ): void {
    if (opts.cardCount < 1) {
      this.hide();
      return;
    }
    this.opts = opts;
    this.rect = { ...rect };
    const group = this.el.querySelector<HTMLElement>(".ma-group");
    if (group) group.hidden = false;
    const count = this.el.querySelector<HTMLElement>(".ma-count");
    if (count) count.textContent = `${opts.cardCount} 张`;
    this.el.hidden = false;
    this.visible = true;
    this.reposition();
  }

  /** 按当前 rect 重新定位（显示 / 跟随时都走这里） */
  private reposition(): void {
    const rect = this.rect;
    if (!rect) return;
    const mw = this.el.offsetWidth || 140;
    const mh = this.el.offsetHeight || 34;
    let left = rect.x + rect.width / 2 - mw / 2;
    let top = this.flipped ? rect.y + rect.height + 8 : rect.y - mh - 8;
    if (!this.flipped && top < 4) {
      this.flipped = true;
      top = rect.y + rect.height + 8;
    }
    const hostRect = this.host.getBoundingClientRect();
    left = Math.max(4, Math.min(left, hostRect.width - mw - 4));
    this.el.style.left = `${left}px`;
    this.el.style.top = `${top}px`;
  }

  /**
   * 跟随卡片移动：从「显示时的原始 rect + 本次位移」算绝对位置，不累积。
   */
  follow(
    origin: { x: number; y: number; width: number; height: number },
    dx: number,
    dy: number,
  ): void {
    if (!this.visible) return;
    this.rect = {
      x: origin.x + dx,
      y: origin.y + dy,
      width: origin.width,
      height: origin.height,
    };
    this.reposition();
  }

  hide(): void {
    if (!this.visible) return;
    this.visible = false;
    this.el.hidden = true;
    this.opts = null;
    this.rect = null;
    this.flipped = false;
  }

  get isVisible(): boolean {
    return this.visible;
  }

  destroy(): void {
    this.el.remove();
  }
}

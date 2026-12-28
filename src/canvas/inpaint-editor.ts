/**
 * inpaint-editor.ts — 精准修改（局部重绘）编辑器
 *
 * 交互流程（用户要求）：
 *   1. 点卡片工具栏「精准修改」→ 卡片放大居中，图片上覆盖一层选区层
 *   2. 在图上**连续拖拽框选多个区域**（每次框选新增一个框，可叠加）
 *   3. 点下方的原版输入框 → 进入专注模式：主窗口缩小、输入框放大，输入提示词
 *   4. 点发送 → 引擎取「全部选区 + 面板提示词」走 inpaint 重绘（多区域合成一张蒙版）
 *
 * 只负责「画框 + 维护选区」，不涉及生成逻辑与输入框（由 CanvasEngine 编排）。
 * 挂 host 层（屏幕坐标），由引擎在卡片移动/缩放时 reposition()。
 */

import "./inpaint-editor.css";

/** 选区：相对图片的归一化坐标（0~1），便于换算到原图像素 */
export interface InpaintRegion {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface InpaintEditorOptions {
  /** 选区列表变化。引擎据此决定原版输入框的发送行为 */
  onRegionsChange: (regions: InpaintRegion[]) => void;
  /** 用户点了「取消」 */
  onCancel: () => void;
  /** 用户点输入框 → 进入专注模式（引擎负责缩小主窗口、放大输入框） */
  onFocusInput: () => void;
}

export class InpaintEditor {
  private host: HTMLElement;
  private el: HTMLElement;
  private imgEl: HTMLImageElement;
  /** 选区层容器（容纳多个 .ie-sel） */
  private selsEl: HTMLElement;
  private hintEl: HTMLElement;
  private barEl: HTMLElement;
  private countTip: HTMLElement;
  private opts: InpaintEditorOptions;
  private visible = false;
  private anchorCard: HTMLElement | null = null;
  /** 当前选区列表（归一化） */
  private regions: InpaintRegion[] = [];
  /** 正在拖拽的选区（还没落定） */
  private draft: InpaintRegion | null = null;
  private dragStart: { x: number; y: number } | null = null;
  private srcUrl = "";
  private natW = 0;
  private natH = 0;

  constructor(host: HTMLElement, opts: InpaintEditorOptions) {
    this.host = host;
    this.opts = opts;

    this.el = document.createElement("div");
    this.el.className = "inpaint-editor";
    this.el.hidden = true;
    this.el.innerHTML = `
      <div class="ie-stage">
        <img class="ie-img" alt="" draggable="false" />
        <div class="ie-mask"></div>
        <div class="ie-sels"></div>
        <div class="ie-hint">拖拽框选要修改的区域（可连续框多个）</div>
      </div>
      <div class="ie-bar">
        <span class="ie-count-tip"></span>
        <button type="button" class="ie-btn ie-btn-ghost" data-ie="clear">清除全部</button>
        <button type="button" class="ie-btn ie-btn-ghost" data-ie="undo">撤销一个</button>
        <button type="button" class="ie-btn ie-btn-ghost" data-ie="cancel">取消</button>
      </div>
    `;
    this.host.appendChild(this.el);

    this.imgEl = this.el.querySelector<HTMLImageElement>(".ie-img")!;
    this.selsEl = this.el.querySelector<HTMLElement>(".ie-sels")!;
    this.hintEl = this.el.querySelector<HTMLElement>(".ie-hint")!;
    this.barEl = this.el.querySelector<HTMLElement>(".ie-bar")!;
    this.countTip = this.el.querySelector<HTMLElement>(".ie-count-tip")!;
    this.bind();
  }

  private bind(): void {
    const stage = this.el.querySelector<HTMLElement>(".ie-stage")!;
    for (const t of ["pointerdown", "pointerup", "pointermove", "wheel"]) {
      stage.addEventListener(t, (e) => e.stopPropagation());
    }
    this.el.addEventListener("pointerdown", (e) => e.stopPropagation());

    /* ---------- 连续框选 ---------- */
    stage.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const r = this.imgRect();
      if (!r) return;
      const p = this.toNorm(e.clientX, e.clientY, r);
      if (!p) return;
      e.preventDefault();
      this.dragStart = p;
      this.draft = null;
      this.paintSels();
      stage.setPointerCapture(e.pointerId);
    });

    stage.addEventListener("pointermove", (e) => {
      if (!this.dragStart) return;
      const r = this.imgRect();
      if (!r) return;
      const p = this.toNorm(e.clientX, e.clientY, r);
      if (!p) return;
      this.draft = this.normalizeRegion(this.dragStart, p);
      this.paintSels();
    });

    const endDrag = (e: PointerEvent): void => {
      if (!this.dragStart) return;
      this.dragStart = null;
      try {
        stage.releasePointerCapture(e.pointerId);
      } catch {
        /* 忽略 */
      }
      // 落定：太小的丢弃；否则加入选区列表
      if (this.draft && this.draft.w >= 0.02 && this.draft.h >= 0.02) {
        this.regions.push(this.draft);
      }
      this.draft = null;
      this.paintSels();
      this.sync();
      this.opts.onRegionsChange([...this.regions]);
    };
    stage.addEventListener("pointerup", endDrag);
    stage.addEventListener("pointercancel", endDrag);

    /* ---------- 按钮 ---------- */
    this.el.querySelector('[data-ie="clear"]')?.addEventListener("click", () => {
      this.regions = [];
      this.paintSels();
      this.sync();
      this.opts.onRegionsChange([]);
    });
    this.el.querySelector('[data-ie="undo"]')?.addEventListener("click", () => {
      this.regions.pop();
      this.paintSels();
      this.sync();
      this.opts.onRegionsChange([...this.regions]);
    });
    this.el.querySelector('[data-ie="cancel"]')?.addEventListener("click", () => {
      this.hide();
      this.opts.onCancel();
    });
  }

  /** 通知引擎：用户想点输入框了（进入专注模式） */
  requestFocus(): void {
    if (this.visible) this.opts.onFocusInput();
  }

  private imgRect(): DOMRect | null {
    const r = this.imgEl.getBoundingClientRect();
    return r.width > 1 && r.height > 1 ? r : null;
  }

  private toNorm(cx: number, cy: number, r: DOMRect): { x: number; y: number } | null {
    const x = (cx - r.left) / r.width;
    const y = (cy - r.top) / r.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    return { x, y };
  }

  private normalizeRegion(
    a: { x: number; y: number },
    b: { x: number; y: number },
  ): InpaintRegion {
    return {
      x: Math.min(a.x, b.x),
      y: Math.min(a.y, b.y),
      w: Math.abs(b.x - a.x),
      h: Math.abs(b.y - a.y),
    };
  }

  /** 重绘所有选区（含正在拖拽的草稿框） */
  private paintSels(): void {
    this.selsEl.replaceChildren();
    const all = this.draft ? [...this.regions, this.draft] : this.regions;
    all.forEach((r, i) => {
      const box = document.createElement("div");
      box.className = "ie-sel" + (r === this.draft ? " is-draft" : "");
      box.style.left = `${r.x * 100}%`;
      box.style.top = `${r.y * 100}%`;
      box.style.width = `${r.w * 100}%`;
      box.style.height = `${r.h * 100}%`;
      const tag = document.createElement("span");
      tag.className = "ie-sel-idx";
      tag.textContent = String(i + 1);
      box.appendChild(tag);
      this.selsEl.appendChild(box);
    });
  }

  private sync(): void {
    const n = this.regions.length;
    this.hintEl.hidden = n > 0;
    this.countTip.textContent = n ? `已框 ${n} 个区域` : "";
    this.barEl.hidden = n === 0;
  }

  /**
   * 打开编辑器。
   *
   * @param anchor 锚点元素 —— 必须是**图片本身**（.pcard-media-holder），
   *   不能用整张卡：卡片的图片区不占满整卡（标题栏等内边距），
   *   用卡片当锚点会让选区层的图片和卡片里的图错位 → 显示成"重影"（用户反馈的 bug）。
   * @param srcUrl 图片 data URL
   * @param nat    原图像素尺寸
   */
  show(anchor: HTMLElement, srcUrl: string, nat?: { w: number; h: number }): void {
    this.anchorCard = anchor;
    this.srcUrl = srcUrl;
    this.natW = nat?.w ?? 0;
    this.natH = nat?.h ?? 0;
    this.imgEl.src = srcUrl;
    this.regions = [];
    this.draft = null;
    this.dragStart = null;
    this.el.hidden = false;
    this.visible = true;
    this.paintSels();
    this.sync();
    this.opts.onRegionsChange([]);
    this.reposition();
  }

  hide(): void {
    if (!this.visible) return;
    this.visible = false;
    this.el.hidden = true;
    this.anchorCard = null;
    this.dragStart = null;
  }

  get isVisible(): boolean {
    return this.visible;
  }

  get regions_(): InpaintRegion[] {
    return [...this.regions];
  }

  get sourceUrl(): string {
    return this.srcUrl;
  }

  get naturalSize(): { w: number; h: number } {
    return { w: this.natW, h: this.natH };
  }

  /** 退出专注模式时恢复（由引擎调） */
  restoreAfterFocus(): void {
    this.sync();
    this.paintSels();
  }

  reposition(): void {
    if (!this.visible) return;
    const card = this.anchorCard;
    if (!card?.isConnected) return;
    const hostRect = this.host.getBoundingClientRect();
    const r = card.getBoundingClientRect();
    this.el.style.left = `${r.left - hostRect.left}px`;
    this.el.style.top = `${r.top - hostRect.top}px`;
    this.el.style.width = `${r.width}px`;
    this.el.style.height = `${r.height}px`;
  }

  destroy(): void {
    this.el.remove();
  }
}

/**
 * 生成 inpaint 蒙版 PNG：白=要修改的所有区域，黑=保留。
 * 多个选区全部涂白（合并到一张蒙版）。
 */
export async function makeMaskBlob(
  regions: InpaintRegion[],
  natW: number,
  natH: number,
): Promise<Blob> {
  const w = Math.max(8, Math.round(natW));
  const h = Math.max(8, Math.round(natH));
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d");
  if (!ctx) throw new Error("无法创建蒙版画布");
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "#fff";
  for (const r of regions) {
    ctx.fillRect(
      Math.round(r.x * w),
      Math.round(r.y * h),
      Math.max(1, Math.round(r.w * w)),
      Math.max(1, Math.round(r.h * h)),
    );
  }
  const blob = await new Promise<Blob | null>((resolve) =>
    c.toBlob((b) => resolve(b), "image/png"),
  );
  if (!blob) throw new Error("蒙版编码失败");
  return blob;
}

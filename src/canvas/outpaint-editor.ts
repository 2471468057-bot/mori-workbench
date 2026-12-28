/**
 * 扩图面板（Outpaint）
 *
 * 参考交互：
 *   · 原图缩小显示，外面出现一个可拖拽的边框（4 边 + 4 角）
 *   · 拖动边框即可自定义扩图范围
 *   · 控制条 + 小提示词框放在卡片下方，宽度自适应内容（液态玻璃质感）
 */

import "./outpaint-editor.css";

export interface OutpaintResult {
  prompt: string;
  /** 目标宽高比（由拖拽出的框算出） */
  ratio: string;
  resolution: string;
}

const RATIOS: { key: string; label: string }[] = [
  { key: "orig", label: "原比例" },
  { key: "21:9", label: "21:9" },
  { key: "16:9", label: "16:9" },
  { key: "4:3", label: "4:3" },
  { key: "3:4", label: "3:4" },
  { key: "9:16", label: "9:16" },
];

/** 拖拽手柄：只保留上/左/右与上方两角 —— 底边固定，不能向下扩 */
const HANDLES = ["n", "w", "e", "nw", "ne"] as const;

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export class OutpaintEditor {
  private overlay: HTMLElement;
  private controls: HTMLElement;
  private host: HTMLElement;
  private stage: HTMLElement | null = null;
  private frame: HTMLElement | null = null;
  private anchorCard: HTMLElement | null = null;
  private rect: Rect = { x: 0, y: 0, w: 200, h: 200 };
  private ratio = "orig";
  private resolution = "1K";
  private aspect = 1;
  /** 中心图片的缩放（只改大小，不随边框变形） */
  private zoom = 1;
  /** 中心图片在框内的基准像素尺寸（按原图比例） */
  private baseW = 0;
  private baseH = 0;
  /** 图片左上角在 stage 坐标系里的位置（推箱子逻辑：被框推着走） */
  private imgX = 0;
  private imgY = 0;
  /** 是否已完成首次按比例排版（用于确定底边锚点） */
  private inited = false;
  /** 视图适配（缩放+平移）的当前参数，用于让控制条与缩放后的框对齐 */
  private fit = { k: 1, dx: 0, dy: 0 };
  private onClose: (() => void) | null = null;
  private onGenerate: ((r: OutpaintResult) => void) | null = null;
  private outside: ((e: PointerEvent) => void) | null = null;
  private drag: { edge: string; sx: number; sy: number; base: Rect } | null = null;
  private dragMove: ((e: PointerEvent) => void) | null = null;
  private dragUp: (() => void) | null = null;

  constructor(host: HTMLElement) {
    this.host = host;

    // ---- 图片上的扩图框 ----
    this.overlay = document.createElement("div");
    this.overlay.className = "op-overlay";
    this.overlay.hidden = true;
    this.overlay.innerHTML = `
      <div class="op-stage">
        <div class="op-frame">
          <div class="op-canvas"><img class="op-img" alt="" /></div>
          <span class="op-size"></span>
          ${HANDLES.map((h) => `<span class="op-h op-${h}" data-h="${h}"></span>`).join("")}
        </div>
      </div>
    `;
    this.host.appendChild(this.overlay);
    this.stage = this.overlay.querySelector<HTMLElement>(".op-stage");
    this.frame = this.overlay.querySelector<HTMLElement>(".op-frame");

    // ---- 卡片下方：控制条 + 提示词 ----
    this.controls = document.createElement("div");
    this.controls.className = "op-controls";
    this.controls.hidden = true;
    this.controls.innerHTML = `
      <div class="op-bar">
        <button type="button" class="op-close" title="关闭">×</button>
        <span class="op-sep"></span>
        <div class="op-presets">
          ${RATIOS.map(
            (r) =>
              `<button type="button" class="op-ratio${r.key === "orig" ? " is-active" : ""}" data-r="${r.key}">${r.label}</button>`,
          ).join("")}
        </div>
        <span class="op-sep"></span>
        <span class="op-model" title="模型">Krea2</span>
        <span class="op-sep"></span>
        <label class="op-res-wrap" title="分辨率">
          <select class="op-res">
            <option value="1K" selected>1K</option>
            <option value="2K">2K</option>
            <option value="4K">4K</option>
          </select>
        </label>
      </div>

      <div class="op-prompt">
        <textarea class="op-input" placeholder="描述你想如何扩展画面…" spellcheck="false"></textarea>
        <button type="button" class="op-send" title="扩图">↑</button>
      </div>
    `;
    this.host.appendChild(this.controls);
    this.bind();
  }

  private bind(): void {
    this.controls.querySelector<HTMLElement>(".op-close")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this.hide();
      this.onClose?.();
    });

    // 比例预设：按比例重排拖拽框
    this.controls.querySelectorAll<HTMLElement>(".op-ratio").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.ratio = btn.dataset.r ?? "orig";
        this.controls.querySelectorAll<HTMLElement>(".op-ratio").forEach((b) => {
          b.classList.toggle("is-active", b === btn);
        });
        this.applyPreset();
      });
    });

    this.controls
      .querySelector<HTMLSelectElement>(".op-res")
      ?.addEventListener("change", (e) => {
        e.stopPropagation();
        this.resolution = (e.target as HTMLSelectElement).value;
      });

    const input = this.controls.querySelector<HTMLTextAreaElement>(".op-input");
    input?.addEventListener("pointerdown", (e) => e.stopPropagation());
    input?.addEventListener("keydown", (e) => e.stopPropagation());

    this.controls.querySelector<HTMLElement>(".op-send")?.addEventListener("click", (e) => {
      e.stopPropagation();
      const prompt = input?.value.trim() ?? "";
      if (!prompt) {
        input?.focus();
        return;
      }
      this.onGenerate?.({
        prompt,
        ratio: this.ratio === "orig" ? this.currentRatioLabel() : this.ratio,
        resolution: this.resolution,
      });
    });

    // ---- 拖动框体：可左右上下平移；图片原地不动，框碰到才推着走 ----
    this.frame?.addEventListener("pointerdown", (ev) => {
      // 手柄有自己的拖拽逻辑，这里只处理框体
      if ((ev.target as HTMLElement).closest(".op-h")) return;
      ev.stopPropagation();
      ev.preventDefault();
      // 拖动前恢复 1:1，保证屏幕位移与框坐标一致
      this.resetViewScale();
      this.frame?.classList.add("is-dragging");
      this.controls.classList.add("is-dragging");
      const sx = ev.clientX;
      const sy = ev.clientY;
      const base = { ...this.rect };
      const move = (me: PointerEvent) => {
        const dx = me.clientX - sx;
        const dy = me.clientY - sy;
        this.rect = { ...base, x: base.x + dx, y: base.y + dy };
        this.clampImg();
        this.paintFrame();
        this.paintImg();
      };
      const up = () => {
        this.frame?.classList.remove("is-dragging");
        this.controls.classList.remove("is-dragging");
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
    });

    // ---- 8 个手柄拖拽（改变外部画幅） ----
    this.overlay.querySelectorAll<HTMLElement>(".op-h").forEach((h) => {
      h.addEventListener("pointerdown", (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
        this.resetViewScale();
        this.drag = {
          edge: h.dataset.h ?? "n",
          sx: ev.clientX,
          sy: ev.clientY,
          base: { ...this.rect },
        };
        const move = (me: PointerEvent) => this.onDrag(me);
        const up = () => {
          this.drag = null;
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", up);
          this.dragMove = null;
          this.dragUp = null;
        };
        this.dragMove = move;
        this.dragUp = up;
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
      });
    });

    // ---- 滚轮：只缩放中心图片（以图片中心为锚，之后重新推箱夹紧） ----
    this.frame?.addEventListener(
      "wheel",
      (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const iw0 = this.baseW * this.zoom;
        const ih0 = this.baseH * this.zoom;
        const cx = this.imgX + iw0 / 2;
        const cy = this.imgY + ih0 / 2;

        const step = ev.deltaY > 0 ? -0.08 : 0.08;
        this.zoom = Math.max(0.3, Math.min(2.5, this.zoom + step));

        const iw = this.baseW * this.zoom;
        const ih = this.baseH * this.zoom;
        this.imgX = cx - iw / 2;
        this.imgY = cy - ih / 2;
        this.clampImg();
        this.paintImg();
        this.paintFrame();
      },
      { passive: false },
    );
  }

  /** 拖拽计算：按手柄方向调整矩形（不设上限，可无限外扩） */
  private onDrag(ev: PointerEvent): void {
    if (!this.drag) return;
    const d = this.drag;
    const dx = ev.clientX - d.sx;
    const dy = ev.clientY - d.sy;
    const b = d.base;
    // 框不能小于图片本身 —— 因此无法把卡片/图片「挤压」变小
    const iw = this.baseW * this.zoom || 48;
    const ih = this.baseH * this.zoom || 48;
    const MINW = Math.max(48, iw);
    const MINH = Math.max(48, ih);
    // 底边锁定：任何操作都不改变 bottom
    const bottom = b.y + b.h;
    let { x, y, w, h } = b;

    if (d.edge.includes("w")) {
      x = Math.min(b.x + dx, b.x + b.w - MINW);
      w = b.w - (x - b.x);
    }
    if (d.edge.includes("e")) {
      w = Math.max(MINW, b.w + dx);
    }
    if (d.edge.includes("n")) {
      // 只允许向上（y 变小、高度增加）；底边不动
      y = Math.min(b.y + dy, bottom - MINH);
      h = bottom - y;
    }

    this.rect = { x, y, w, h };
    // 框变化后：只有被压到才推图片（不做尺寸压缩，保留扩展量）
    this.clampImg();
    this.paintFrame();
    this.paintImg();
  }

  /**
   * 适配窗口：**不改变框的真实大小**（保留你扩出来的量），
   * 而是把整个编辑视图等比缩小 + 平移，让框完整落在窗口里。
   */
  private fitViewToFrame(): void {
    const hostRect = this.host.getBoundingClientRect();
    const L = parseFloat(this.overlay.style.left) || 0;
    const T = parseFloat(this.overlay.style.top) || 0;
    const PAD = 12;
    const availW = hostRect.width - PAD * 2;
    // 下方要留出控制条的高度
    const ctrlH = this.controls.offsetHeight || 84;
    const availH = hostRect.height - PAD * 2 - ctrlH - 24;

    const fw = Math.max(1, this.rect.w);
    const fh = Math.max(1, this.rect.h);
    // 框比可用区域大 → 视图等比缩小；否则 1:1
    const k = Math.min(1, availW / fw, availH / fh);

    // 无论是否缩放，都把框摆到可用区域的中心（这样越界也会被拉回来）
    const cx = this.rect.x + fw / 2;
    const cy = this.rect.y + fh / 2;
    const targetX = PAD + availW / 2;
    const targetY = PAD + availH / 2;
    const dx = targetX - (L + cx * k);
    const dy = targetY - (T + cy * k);

    this.overlay.style.transformOrigin = "0 0";
    this.overlay.style.transform = `translate(${dx}px, ${dy}px) scale(${k})`;
    this.fit = { k, dx, dy };
    // 视图变了 → 控制条也要跟着对齐（可能缩放过）
    this.placeControls();
  }

  /** 清除视图缩放（拖拽开始时恢复 1:1，保证拖动手感与坐标一致） */
  private resetViewScale(): void {
    this.overlay.style.transform = "";
    this.overlay.style.transformOrigin = "";
  }

  /**
   * 旧版按尺寸压框的逻辑已废弃：压缩框会把「扩多少」弄丢。
   * 这里保留一个空实现，避免其它调用点报错。
   */
  private clampToViewport(): void {
    // 尺寸与位置都不再强制压缩，交给 fitViewToFrame() 缩放视图
  }

  /** 把 rect 写到 DOM 上，并更新尺寸标签 */
  private paintFrame(): void {
    if (!this.frame) return;
    const { x, y, w, h } = this.rect;
    Object.assign(this.frame.style, {
      left: `${x}px`,
      top: `${y}px`,
      width: `${w}px`,
      height: `${h}px`,
    });
    const label = this.frame.querySelector<HTMLElement>(".op-size");
    if (label) {
      label.textContent = `${Math.round(w)}×${Math.round(h)} · ${Math.round(this.zoom * 100)}%`;
    }
    // 框位置/大小变了 → 下方控制条跟着重新居中
    this.placeControls();
  }

  /**
   * 中心图片：固定像素尺寸（stage 坐标定位）+ 独立缩放。
   * 拖动边框不改变它；只有当边框收缩/移动到压到它时，
   * clampImg() 会把它「推」着走 —— 像推箱子。
   */
  private paintImg(): void {
    const img = this.frame?.querySelector<HTMLImageElement>(".op-img");
    if (!img || !this.baseW) return;
    const { w, h } = this.rect;
    const iw = this.baseW * this.zoom;
    const ih = this.baseH * this.zoom;
    // 相对 frame 的坐标 = stage 坐标 - frame 左上角
    Object.assign(img.style, {
      width: `${iw}px`,
      height: `${ih}px`,
      left: `${this.imgX - this.rect.x}px`,
      top: `${this.imgY - this.rect.y}px`,
      transform: "none",
    });
    void w;
    void h;
  }

  /**
   * 推箱子：图片必须完全待在框内。
   * 框扩大 → 图片不动；框缩小压到图片 → 图片被推走。
   */
  private clampImg(): void {
    const iw = this.baseW * this.zoom;
    const ih = this.baseH * this.zoom;
    const left = this.rect.x;
    const top = this.rect.y;
    const right = this.rect.x + this.rect.w;
    const bottom = this.rect.y + this.rect.h;

    if (this.imgX < left) this.imgX = left;
    if (this.imgX + iw > right) this.imgX = right - iw;
    if (this.imgY < top) this.imgY = top;
    if (this.imgY + ih > bottom) this.imgY = bottom - ih;
  }

  /** 首次按框算出图片基准尺寸（只在打开时调用一次，之后不再放大） */
  private setImgBase(): void {
    const { w, h } = this.rect;
    let bw = w;
    let bh = w / this.aspect;
    if (bh > h) {
      bh = h;
      bw = h * this.aspect;
    }
    // 基准大小按「初始框」算一次，之后切比例只居中、不重算
    this.baseW = Math.round(bw * 0.72);
    this.baseH = Math.round(bh * 0.72);
    this.centerImg();
  }

  /**
   * 图片放不下当前框时等比缩小；**不重新居中**，保持它原本的位置。
   * （位置只在打开扩图时由 setImgBase→centerImg 定一次）
   */
  private fitImgToFrame(): void {
    if (!this.baseW) {
      this.setImgBase();
      return;
    }
    const iw = this.baseW * this.zoom;
    const ih = this.baseH * this.zoom;
    if (iw > this.rect.w || ih > this.rect.h) {
      const k = Math.min(this.rect.w / iw, this.rect.h / ih);
      this.baseW *= k;
      this.baseH *= k;
    }
    // 不调用 centerImg()：图片坐标保持不动
    this.clampImg();
    this.paintImg();
  }

  /** 把图片摆到框的正中心 */
  private centerImg(): void {
    const iw = this.baseW * this.zoom;
    const ih = this.baseH * this.zoom;
    this.imgX = this.rect.x + (this.rect.w - iw) / 2;
    this.imgY = this.rect.y + (this.rect.h - ih) / 2;
    this.paintImg();
  }

  /**
   * 快捷比例：以「你当前手动拖好的框大小」为基准。
   * 保持面积不变，只把宽高换成目标比例；底边固定、水平中心不跳。
   */
  private applyPreset(): void {
    if (!this.stage) return;
    const st = { w: this.stage.clientWidth, h: this.stage.clientHeight };
    const aspect =
      this.ratio === "orig"
        ? this.aspect
        : (() => {
            const [rw, rh] = this.ratio.split(":").map(Number);
            return rw && rh ? rw / rh : this.aspect;
          })();

    if (!this.inited) {
      // 首次打开：给一个按原图比例的初始框（占舞台 82%），作为后续的基准大小
      let w = st.w * 0.82;
      let h = w / this.aspect;
      if (h > st.h * 0.82) {
        h = st.h * 0.82;
        w = h * this.aspect;
      }
      const bottom0 = st.h - Math.round(st.h * 0.06);
      this.rect = { x: (st.w - w) / 2, y: bottom0 - h, w, h };
      this.inited = true;
      this.paintFrame();
      this.setImgBase();
      this.fitViewToFrame();
      return;
    }

    // 以当前框的面积为准，换算成目标比例的形状
    const area = Math.max(1, this.rect.w * this.rect.h);
    const w = Math.sqrt(area * aspect);
    const h = w / aspect;
    const cx = this.rect.x + this.rect.w / 2;
    const bottom = this.rect.y + this.rect.h;

    this.rect = {
      x: cx - w / 2,
      y: bottom - h,
      w,
      h,
    };
    // 快捷比例算出来可能超出窗口 → 缩放/平移整个视图（框与图片大小都不变）
    this.fitImgToFrame();
    this.paintFrame();
    this.fitViewToFrame();
  }

  /** 当前框的宽高比文案 */
  private currentRatioLabel(): string {
    const { w, h } = this.rect;
    if (!h) return "1:1";
    const r = w / h;
    const known = [
      { v: 21 / 9, s: "21:9" },
      { v: 16 / 9, s: "16:9" },
      { v: 4 / 3, s: "4:3" },
      { v: 3 / 4, s: "3:4" },
      { v: 9 / 16, s: "9:16" },
      { v: 1, s: "1:1" },
    ];
    let best = known[0];
    for (const k of known) {
      if (Math.abs(k.v - r) < Math.abs(best.v - r)) best = k;
    }
    return best.s;
  }

  setGenerateHandler(fn: (r: OutpaintResult) => void): void {
    this.onGenerate = fn;
  }

  setModel(label: string): void {
    const el = this.controls.querySelector<HTMLElement>(".op-model");
    if (el) el.textContent = label;
  }

  /** 打开：覆盖到卡片上，原图缩小显示在可拖拽框内 */
  show(
    cardEl: HTMLElement,
    url: string,
    natural: { w: number; h: number } | undefined,
    onClose?: () => void,
  ): void {
    this.onClose = onClose ?? null;
    this.anchorCard = cardEl;
    this.ratio = "orig";
    this.resolution = "1K";
    if (natural && natural.w && natural.h) this.aspect = natural.w / natural.h;

    const img = this.overlay.querySelector<HTMLImageElement>(".op-img");
    if (img) img.src = url;

    this.controls.querySelectorAll<HTMLElement>(".op-ratio").forEach((b) => {
      b.classList.toggle("is-active", b.dataset.r === "orig");
    });
    const res = this.controls.querySelector<HTMLSelectElement>(".op-res");
    if (res) res.value = "1K";
    const input = this.controls.querySelector<HTMLTextAreaElement>(".op-input");
    if (input) input.value = "";

    this.overlay.hidden = false;
    this.controls.hidden = false;
    this.zoom = 1;
    this.inited = false;
    // 让卡片原本那张图隐藏，视觉上「原图直接变成扩图态」，而不是叠了第二张
    this.anchorCard?.classList.add("is-outpainting");
    // 该模式下隐藏所有连线与加号
    this.host.classList.add("outpaint-mode");
    this.reposition();
    // 初始框 = 原图比例，占舞台 80%
    this.applyPreset();
    this.bindOutside();
  }

  /** 跟随卡片：覆盖层贴合卡片；控制条按「扩图框中心」水平对齐 */
  reposition(): void {
    if (!this.anchorCard || this.overlay.hidden) return;
    const hostRect = this.host.getBoundingClientRect();
    const r = this.anchorCard.getBoundingClientRect();

    const L = r.left - hostRect.left;
    const T = r.top - hostRect.top;
    Object.assign(this.overlay.style, {
      left: `${L}px`,
      top: `${T}px`,
      width: `${r.width}px`,
      height: `${r.height}px`,
    });

    this.placeControls();
  }

  /**
   * 控制条定位：水平跟随「扩图框中心」（而不是卡片中心），
   * 这样切换比例把框挪到别处时，下方导航条依然和框对齐。
   */
  private placeControls(): void {
    if (this.controls.hidden) return;
    const hostRect = this.host.getBoundingClientRect();
    const L = parseFloat(this.overlay.style.left) || 0;
    const T = parseFloat(this.overlay.style.top) || 0;
    const cardH = this.overlay.offsetHeight || 0;

    const cw = this.controls.offsetWidth || 420;
    const ch = this.controls.offsetHeight || 84;

    // 框中心（stage 坐标）→ 先应用视图缩放/平移，再换算成 host 坐标
    const { k, dx, dy } = this.fit;
    const centerX = L + dx + (this.rect.x + this.rect.w / 2) * k;
    let left = centerX - cw / 2;
    if (left < 6) left = 6;
    if (left + cw > hostRect.width - 6) left = Math.max(6, hostRect.width - cw - 6);

    const frameBottom = T + dy + (this.rect.y + this.rect.h) * k;
    const top = Math.max(T + cardH + 20, frameBottom + 18);
    const avail = hostRect.height - top - 6;
    const scale = ch > avail && avail > 0 ? Math.max(0.6, avail / ch) : 1;
    Object.assign(this.controls.style, {
      left: `${left}px`,
      top: `${top}px`,
      transform: scale < 1 ? `scale(${scale})` : "",
    });
  }

  private bindOutside(): void {
    this.outside = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (this.controls.contains(t) || this.overlay.contains(t)) return;
      this.hide();
      this.onClose?.();
    };
    window.setTimeout(() => {
      if (this.outside) document.addEventListener("pointerdown", this.outside, true);
    }, 0);
  }

  hide(): void {
    this.overlay.hidden = true;
    this.controls.hidden = true;
    this.resetViewScale();
    this.anchorCard?.classList.remove("is-outpainting");
    this.host.classList.remove("outpaint-mode");
    this.anchorCard = null;
    if (this.dragMove) window.removeEventListener("pointermove", this.dragMove);
    if (this.dragUp) window.removeEventListener("pointerup", this.dragUp);
    this.dragMove = null;
    this.dragUp = null;
    this.drag = null;
    if (this.outside) {
      document.removeEventListener("pointerdown", this.outside, true);
      this.outside = null;
    }
  }

  get visible(): boolean {
    return !this.overlay.hidden;
  }

  destroy(): void {
    this.hide();
    this.overlay.remove();
    this.controls.remove();
  }
}
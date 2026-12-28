/**
 * 角度微调面板（Angle Editor）
 *
 * 从零实现：
 *   · 标题「微调无需模型角度」+ 关闭
 *   · 左侧 3D 立方体预览（正面贴图，标「前」）
 *   · 右侧三个滑块：旋转 / 倾斜 / 缩放（带数值）
 *   · 缩放下方：提示词输入区块
 *   · 右下角：生成按钮（左下有重置）
 *
 * 面板挂在 host 层（与提示词面板同级），不侵入卡片 DOM。
 */

import "./angle-editor.css";

export interface AngleResult {
  prompt: string;
  rotation: number;
  tilt: number;
  zoom: number;
}

interface AngleState {
  /** 绕 Y 轴旋转（度） */
  rotation: number;
  /** 绕 X 轴倾斜（度） */
  tilt: number;
  /** 缩放倍率 */
  zoom: number;
}

const DEFAULT: AngleState = { rotation: 0, tilt: 0, zoom: 1 };

export class AngleEditor {
  private el: HTMLElement;
  private host: HTMLElement;
  private cube: HTMLElement | null = null;
  private state: AngleState = { ...DEFAULT };
  private onClose: (() => void) | null = null;
  private outside: ((e: PointerEvent) => void) | null = null;
  /** 当前定位所依据的卡片（打开后由引擎在移动/缩放时回调重定位） */
  private anchorCard: HTMLElement | null = null;
  /** 点「生成」时的回调（由引擎注入） */
  private onGenerate: ((r: AngleResult) => void) | null = null;
  /** 拖拽中的指针事件引用（面板关闭时清理） */
  private dragMove: ((e: PointerEvent) => void) | null = null;
  private dragUp: (() => void) | null = null;

  constructor(host: HTMLElement) {
    this.host = host;
    this.el = document.createElement("div");
    this.el.className = "angle-editor";
    this.el.hidden = true;
    this.el.innerHTML = `
      <div class="ae-head">
        <span class="ae-title">微调无需模型角度</span>
        <button type="button" class="ae-close" title="关闭">×</button>
      </div>

      <div class="ae-body">
        <div class="ae-preview">
          <div class="ae-stage">
            <div class="ae-cube">
              <div class="ae-face ae-front"></div>
              <div class="ae-face ae-back"></div>
              <div class="ae-face ae-left"></div>
              <div class="ae-face ae-right"></div>
              <div class="ae-face ae-top"></div>
              <div class="ae-face ae-bottom"></div>
            </div>
          </div>
          <span class="ae-face-label">前</span>
        </div>

        <div class="ae-controls">
          <div class="ae-ctrl">
            <label class="ae-label">旋转</label>
            <input type="range" class="ae-range" data-key="rotation" min="0" max="360" step="1" value="0" />
            <span class="ae-val" data-val="rotation">0°</span>
          </div>
          <div class="ae-ctrl">
            <label class="ae-label">倾斜</label>
            <input type="range" class="ae-range" data-key="tilt" min="0" max="180" step="1" value="0" />
            <span class="ae-val" data-val="tilt">0°</span>
          </div>
          <div class="ae-ctrl">
            <label class="ae-label">缩放</label>
            <input type="range" class="ae-range" data-key="zoom" min="60" max="180" step="1" value="100" />
            <span class="ae-val" data-val="zoom">中等</span>
          </div>

          <!-- 缩放下方：提示词输入区块 -->
          <div class="ae-prompt">
            <textarea class="ae-input" placeholder="输入提示词..." spellcheck="false"></textarea>
          </div>
        </div>
      </div>

      <div class="ae-foot">
        <button type="button" class="ae-reset" title="重置">重置</button>
        <button type="button" class="ae-gen">生成</button>
      </div>
    `;
    this.host.appendChild(this.el);
    this.cube = this.el.querySelector<HTMLElement>(".ae-cube");
    this.bind();
  }

  private bind(): void {
    // 关闭
    this.el.querySelector<HTMLElement>(".ae-close")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this.hide();
      this.onClose?.();
    });

    // 滑块
    this.el.querySelectorAll<HTMLInputElement>(".ae-range").forEach((range) => {
      range.addEventListener("input", (e) => {
        e.stopPropagation();
        const key = range.dataset.key as keyof AngleState;
        if (!key) return;
        const raw = Number(range.value);
        const val = key === "zoom" ? raw / 100 : raw;
        this.state[key] = val;
        this.updateValLabel(key, val);
        this.apply();
      });
      // 阻止拖拽卡片
      range.addEventListener("pointerdown", (e) => e.stopPropagation());
    });

    // 输入框：避免按键冒泡到画布快捷键（退格删卡片等）
    const input = this.el.querySelector<HTMLTextAreaElement>(".ae-input");
    input?.addEventListener("pointerdown", (e) => e.stopPropagation());
    input?.addEventListener("keydown", (e) => e.stopPropagation());

    // 左侧立方体：按住拖拽可直接旋转（同步右侧滑块）
    const preview = this.el.querySelector<HTMLElement>(".ae-preview");
    if (preview) {
      let dragging = false;
      let startX = 0;
      let startY = 0;
      let startRot = 0;
      let startTilt = 0;

      const onMove = (ev: PointerEvent) => {
        if (!dragging) return;
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        // 水平拖 → 旋转（360° 循环）；垂直拖 → 倾斜
        // 向下拖方块向下；倾斜只在正面半球内（0~180 → 视线 0~90°），不会转到背后
        let rot = startRot + dx * 0.6;
        rot = ((rot % 360) + 360) % 360;
        let tilt = startTilt + dy * 0.6;
        tilt = Math.max(0, Math.min(180, tilt));
        this.state.rotation = rot;
        this.state.tilt = tilt;
        this.loadStateToControls();
        this.apply();
      };
      const onUp = () => {
        dragging = false;
        preview.classList.remove("is-dragging");
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        this.dragMove = null;
        this.dragUp = null;
      };
      preview.addEventListener("pointerdown", (ev) => {
        // 阻止卡片拖拽 / 文本选择
        ev.stopPropagation();
        ev.preventDefault();
        dragging = true;
        startX = ev.clientX;
        startY = ev.clientY;
        startRot = this.state.rotation;
        startTilt = this.state.tilt;
        preview.classList.add("is-dragging");
        this.dragMove = onMove;
        this.dragUp = onUp;
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
      });

      // 滚轮缩放
      preview.addEventListener(
        "wheel",
        (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          const step = ev.deltaY > 0 ? -0.08 : 0.08;
          const z = Math.max(0.6, Math.min(1.8, this.state.zoom + step));
          this.state.zoom = z;
          this.loadStateToControls();
          this.apply();
        },
        { passive: false },
      );
    }

    // 重置
    this.el.querySelector<HTMLElement>(".ae-reset")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this.state = { ...DEFAULT };
      this.loadStateToControls();
      this.apply();
    });

    // 生成
    this.el.querySelector<HTMLElement>(".ae-gen")?.addEventListener("click", (e) => {
      e.stopPropagation();
      const prompt = input?.value.trim() ?? "";
      if (!prompt) {
        input?.focus();
        return;
      }
      this.onGenerate?.({
        prompt,
        rotation: this.state.rotation,
        tilt: this.state.tilt,
        zoom: this.state.zoom,
      });
    });
  }

  /** 注入「生成」回调 */
  setGenerateHandler(fn: (r: AngleResult) => void): void {
    this.onGenerate = fn;
  }

  private loadStateToControls(): void {
    const s = this.state;
    this.el.querySelectorAll<HTMLInputElement>(".ae-range").forEach((range) => {
      const key = range.dataset.key as keyof AngleState;
      if (!key) return;
      range.value = key === "zoom" ? String(Math.round(s[key] * 100)) : String(s[key]);
      this.updateValLabel(key, s[key]);
    });
  }

  private updateValLabel(key: keyof AngleState, val: number): void {
    const label = this.el.querySelector<HTMLElement>(`[data-val="${key}"]`);
    if (!label) return;
    if (key === "zoom") {
      label.textContent = val < 0.85 ? "偏小" : val > 1.3 ? "偏大" : "中等";
    } else {
      label.textContent = `${Math.round(val)}°`;
    }
  }

  private apply(): void {
    if (!this.cube) return;
    const s = this.state;
    // 倾斜 0~180 映射为视线 0~90°：最大只到「上面朝下」，永远不停留在背后
    const visualTilt = s.tilt / 2;
    this.cube.style.transform = `rotateX(${visualTilt}deg) rotateY(${s.rotation}deg) scale(${s.zoom})`;

    // 方块下方：显示当前角度 + 景别
    const label = this.el.querySelector<HTMLElement>(".ae-face-label");
    if (label) {
      const rot = Math.round(s.rotation) % 360;
      const tilt = Math.round(s.tilt);
      const zoom = s.zoom < 0.85 ? "近景" : s.zoom > 1.3 ? "远景" : "中景";
      label.textContent = `${rot}° · ${tilt}° · ${zoom}`;
    }
  }

  /** 设置正面贴图 */
  setImage(url: string): void {
    const front = this.el.querySelector<HTMLElement>(".ae-front");
    if (!front) return;
    front.style.backgroundImage = url ? `url("${url}")` : "";
  }

  /** 量取面板真实尺寸（即使当前隐藏也能量，用于相机居中预计算） */
  measureSize(): { width: number; height: number } {
    const wasHidden = this.el.hidden;
    if (wasHidden) {
      this.el.hidden = false;
      this.el.style.visibility = "hidden";
    }
    const width = this.el.offsetWidth || 342;
    const height = this.el.offsetHeight || 340;
    if (wasHidden) {
      this.el.style.visibility = "";
      this.el.hidden = true;
    }
    return { width, height };
  }

  /**
   * 打开并定位到「卡片下方」，占据提示词输入框原本的位置。
   * 水平居中于卡片，顶边贴卡片底边 + 间距（与输入框一致）。
   */
  show(cardEl: HTMLElement, onClose?: () => void): void {
    this.onClose = onClose ?? null;
    this.loadStateToControls();
    this.apply();
    this.el.hidden = false;
    this.anchorCard = cardEl;
    this.reposition();
    this.bindOutside();
  }

  /** 重新按锚点卡片定位（卡片移动/缩放时由引擎调用）
   *  始终贴卡片下方；下方空间不够时按比例缩小整个面板，不翻到上方。 */
  reposition(): void {
    if (this.el.hidden || !this.anchorCard) return;
    // 读取未缩放前的真实尺寸
    this.el.style.transform = "";
    const mw = this.el.offsetWidth || 342;
    const mh = this.el.offsetHeight || 340;
    const hostRect = this.host.getBoundingClientRect();
    const r = this.anchorCard.getBoundingClientRect();
    const GAP = 20;

    let left = r.left - hostRect.left + r.width / 2 - mw / 2;
    if (left < 6) left = 6;
    if (left + mw > hostRect.width - 6) left = Math.max(6, hostRect.width - mw - 6);

    // 固定在卡片下方
    const top = r.bottom - hostRect.top + GAP;
    this.el.style.left = `${left}px`;
    this.el.style.top = `${top}px`;

    // 下方放不下 → 缩小面板适配剩余空间（最小缩到 0.55）
    const avail = hostRect.height - top - 6;
    const scale = mh > avail && avail > 0 ? Math.max(0.55, avail / mh) : 1;
    this.el.style.transform = scale < 1 ? `scale(${scale})` : "";
  }

  /** 绑定「点击外部关闭」 */
  private bindOutside(): void {
    // 点击外部关闭
    this.outside = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (!t || this.el.contains(t)) return;
      this.hide();
      this.onClose?.();
    };
    window.setTimeout(() => {
      if (this.outside) document.addEventListener("pointerdown", this.outside, true);
    }, 0);
  }

  hide(): void {
    this.el.hidden = true;
    this.anchorCard = null;
    // 清理可能残留的拖拽监听
    if (this.dragMove) window.removeEventListener("pointermove", this.dragMove);
    if (this.dragUp) window.removeEventListener("pointerup", this.dragUp);
    this.dragMove = null;
    this.dragUp = null;
    this.el.querySelector(".ae-preview")?.classList.remove("is-dragging");
    if (this.outside) {
      document.removeEventListener("pointerdown", this.outside, true);
      this.outside = null;
    }
  }

  get visible(): boolean {
    return !this.el.hidden;
  }

  destroy(): void {
    this.hide();
    this.el.remove();
  }
}
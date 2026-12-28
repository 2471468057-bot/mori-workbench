/**
 * frame-picker.ts — 视频「选取静帧」面板
 *
 * 视频卡片工具栏上有一个胶片按钮，点击后打开这个面板：
 *   · 上方是视频预览（可播放/暂停）
 *   · 下方是一条时间轴滑块，拖动精确选帧
 *   · 「取这一帧」→ 把当前画面画到 canvas 上导出 PNG，
 *     存盘后在画布上生成一张新的图片卡
 *
 * 挂在 host（#mori-canvas-mount）下，屏幕坐标居中，不受相机变换影响。
 */

import "./frame-picker.css";

export interface FramePickerOptions {
  /** 视频本地路径 */
  srcPath: string;
  /** 已知时长（秒），没有则等元数据加载 */
  duration?: number;
  /** 确认某一帧：拿到 PNG 的 base64（不含 data: 前缀） */
  onCapture: (base64Png: string) => void;
}

export class FramePicker {
  private el: HTMLDivElement;
  private video: HTMLVideoElement;
  private range: HTMLInputElement;
  private timeLabel: HTMLElement;
  private visible = false;
  private opts: FramePickerOptions | null = null;
  private objectUrl: string | null = null;

  constructor(host: HTMLElement) {
    this.el = document.createElement("div");
    this.el.className = "fp-backdrop";
    this.el.hidden = true;
    this.el.innerHTML = `
      <div class="fp-panel" role="dialog" aria-label="选取静帧">
        <div class="fp-head">
          <span class="fp-title">选取静帧</span>
          <button type="button" class="fp-close" title="关闭" aria-label="关闭">×</button>
        </div>
        <div class="fp-stage">
          <video class="fp-video" playsinline preload="auto"></video>
        </div>
        <div class="fp-controls">
          <button type="button" class="fp-play" title="播放/暂停">▶</button>
          <input class="fp-range" type="range" min="0" max="1000" value="0" step="1" />
          <span class="fp-time">0.00s</span>
        </div>
        <div class="fp-actions">
          <button type="button" class="fp-btn fp-btn-ghost" data-act="cancel">取消</button>
          <button type="button" class="fp-btn fp-btn-primary" data-act="capture">取这一帧</button>
        </div>
      </div>
    `;
    host.appendChild(this.el);

    this.video = this.el.querySelector<HTMLVideoElement>(".fp-video")!;
    this.range = this.el.querySelector<HTMLInputElement>(".fp-range")!;
    this.timeLabel = this.el.querySelector<HTMLElement>(".fp-time")!;

    this.el.querySelector(".fp-close")?.addEventListener("click", () => this.hide());
    this.el.querySelector('[data-act="cancel"]')?.addEventListener("click", () => this.hide());
    this.el.querySelector('[data-act="capture"]')?.addEventListener("click", () => this.capture());
    this.el.querySelector(".fp-play")?.addEventListener("click", () => this.togglePlay());
    this.el.addEventListener("pointerdown", (e) => {
      // 点背景关闭，点面板不关
      if (e.target === this.el) this.hide();
    });

    // 拖动滑块 → 定位视频
    this.range.addEventListener("input", () => {
      const d = this.video.duration;
      if (!Number.isFinite(d) || d <= 0) return;
      const t = (Number(this.range.value) / 1000) * d;
      this.video.currentTime = Math.min(d - 0.001, Math.max(0, t));
    });
    // 播放时同步滑块
    this.video.addEventListener("timeupdate", () => {
      const d = this.video.duration;
      if (!Number.isFinite(d) || d <= 0) return;
      if (document.activeElement === this.range) return;
      this.range.value = String(Math.round((this.video.currentTime / d) * 1000));
      this.updateLabel();
    });
    this.video.addEventListener("loadedmetadata", () => {
      this.range.value = "0";
      this.updateLabel();
      // 停在第 0 帧，避免黑屏
      this.video.currentTime = Math.min(0.04, (this.video.duration || 1) * 0.01);
    });
  }

  private updateLabel(): void {
    const t = this.video.currentTime || 0;
    this.timeLabel.textContent = `${t.toFixed(2)}s`;
  }

  private togglePlay(): void {
    if (this.video.paused) void this.video.play();
    else this.video.pause();
  }

  open(opts: FramePickerOptions): void {
    this.opts = opts;
    // 清掉上一次的 blob URL
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    this.el.hidden = false;
    this.visible = true;
    void this.loadVideo(opts.srcPath);
    this.el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" });
  }

  private async loadVideo(srcPath: string): Promise<void> {
    try {
      // 走 asset 协议直接给 video 用，避免整段视频读进内存再转 blob
      const { convertFileSrc } = await import("@tauri-apps/api/core");
      this.video.src = convertFileSrc(srcPath);
    } catch {
      // 失败时退回 IPC 读 blob（大视频会慢，但能用）
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const dataUrl = await invoke<string>("fs_read_media_data_url", { path: srcPath });
        this.video.src = dataUrl;
      } catch (err) {
        console.warn("[frame-picker] 视频加载失败:", err);
      }
    }
  }

  /** 把当前帧画到离屏 canvas 上，导出 PNG base64 */
  private capture(): void {
    const v = this.video;
    const w = v.videoWidth;
    const h = v.videoHeight;
    if (!w || !h) {
      console.warn("[frame-picker] 视频尺寸未知，无法截帧");
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(v, 0, 0, w, h);
    let dataUrl = "";
    try {
      dataUrl = canvas.toDataURL("image/png");
    } catch (err) {
      // 跨域污染：asset 协议偶发 CC 问题
      console.warn("[frame-picker] 截帧失败（canvas 被污染）:", err);
      return;
    }
    const comma = dataUrl.indexOf(",");
    const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
    const cb = this.opts?.onCapture;
    this.hide();
    cb?.(base64);
  }

  hide(): void {
    if (!this.visible) return;
    this.visible = false;
    this.video.pause();
    this.video.removeAttribute("src");
    this.video.load();
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    this.el.hidden = true;
  }

  destroy(): void {
    this.hide();
    this.el.remove();
  }
}

/**
 * photocraft-panel.ts — 内置开源图像编辑器（PhotoCraft Web / WASM）
 *
 * 侧栏图标点击进入：在主区上方浮出全屏编辑器（同源 iframe 加载
 * /photocraft/index.html，前端资源已随 Vite 打包内嵌）。
 *
 * 界面只有编辑器本体 + 一个角落的关闭键（用户要求去掉整条顶栏）。
 * 因此互通做成**全自动**，不再依赖任何按钮：
 *   · 打开时：自动把画布当前卡片的图片投递进编辑器；
 *   · 编辑后按 Ctrl+C：自动捕获剪贴板图片，存盘回填成画布新卡。
 */

import "./photocraft-panel.css";
import { loadMediaDataUrl } from "./production-card";
import { bridgeIframeMouse } from "../iframe-mouse-bridge";
import { showPhotoCraftToolRail, hidePhotoCraftToolRail } from "./photocraft-tool-rail";

/** 运动模糊强度，与其它页面推屏保持一致 */
const PANEL_BLUR = "18px";

export interface PhotoCraftPanelOptions {
  /** 取当前要送进编辑器的图片路径（画布选中卡） */
  getSourcePath: () => string | null;
  /** 编辑器导出的图片（base64 PNG data URL）回填到画布 */
  onImportBack: (dataUrl: string) => void;
}

export class PhotoCraftPanel {
  private host: HTMLElement;
  private el: HTMLElement;
  private frame: HTMLIFrameElement;
  private opts: PhotoCraftPanelOptions;
  private visible = false;
  private loadedOnce = false;
  private copyHandler: ((e: Event) => void) | null = null;
  /** 显式指定要编辑的图片（右键「用图片编辑器打开」时传入），优先于默认取图 */
  private explicitSource: string | null = null;
  /** 回填后短暂显示的小提示（无顶栏，用浮层告知结果） */
  private toast: HTMLElement;

  constructor(host: HTMLElement, opts: PhotoCraftPanelOptions) {
    this.host = host;
    this.opts = opts;

    this.el = document.createElement("div");
    this.el.className = "pc-panel";
    this.el.hidden = true;
    this.host.appendChild(this.el);
    this.el.innerHTML = `
      <iframe id="mori-pc-frame" class="pc-frame" src="/photocraft/index.html" title="PhotoCraft"></iframe>
      <div class="pc-toast" hidden></div>
    `;
    this.frame = this.el.querySelector<HTMLIFrameElement>(".pc-frame")!;
    this.toast = this.el.querySelector<HTMLElement>(".pc-toast")!;
    // 转发 iframe 内的鼠标位置给父窗口，恢复侧栏触边开合
    bridgeIframeMouse(this.frame);
  }

  /** 打开 / 关闭 */
  toggle(): void {
    if (this.visible) this.hide();
    else this.show();
  }

  /**
   * 打开编辑器。
   * @param srcPath 指定要编辑的图片；省略则自动取画布当前选中的卡片。
   */
  show(srcPath?: string): void {
    this.explicitSource = srcPath ?? null;
    this.visible = true;
    // 清掉上一次退出动画的 fill 残留，否则会从半透明位置起播
    this.el.getAnimations().forEach((a) => a.cancel());
    this.el.hidden = false;
    // 左窗显示原生重建的 PhotoCraft 工具竖栏
    showPhotoCraftToolRail();
    /*
     * 进入动画：整屏从右侧推入（进入子页面 = 向左移），铺满右边主区。
     */
    void this.el.offsetWidth;
    this.el.animate(
      [
        { transform: "translateX(100%)", filter: `blur(${PANEL_BLUR})` },
        { transform: "translateX(0)", filter: "blur(0px)" },
      ],
      { duration: 420, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
    this.attachCopy();
    // 打开时自动导入当前画布图片
    if (!this.loadedOnce) {
      this.loadedOnce = true;
      this.frame.addEventListener(
        "load",
        () => window.setTimeout(() => void this.importFromCanvas(), 1200),
        { once: true },
      );
    } else {
      window.setTimeout(() => void this.importFromCanvas(), 300);
    }
  }

  hide(): void {
    if (!this.visible) return;
    this.visible = false;
    this.detachCopy();
    /*
     * 退出动画：向右整屏推出，动画播完再 hidden。
     */
    const anim = this.el.animate(
      [
        { transform: "translateX(0)", filter: "blur(0px)" },
        { transform: "translateX(100%)", filter: `blur(${PANEL_BLUR})` },
      ],
      { duration: 420, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "both" },
    );
    const done = () => {
      this.el.hidden = true;
      hidePhotoCraftToolRail();
      anim.cancel();
    };
    anim.finished.then(done).catch(done);
  }

  get isVisible(): boolean {
    return this.visible;
  }

  /**
   * 导入画布当前图片到 PhotoCraft：
   * 同源 iframe 可直接拿到 contentDocument，把图片做成 File，
   * 合成 DataTransfer + drop 事件投递到编辑器 canvas。
   */
  private async importFromCanvas(): Promise<void> {
    // 右键指定的图片优先，否则用画布当前选中的卡片
    const src = this.explicitSource ?? this.opts.getSourcePath();
    // 用完即清：下次从侧栏图标打开时回到「取当前选中卡」的默认行为
    this.explicitSource = null;
    if (!src) return;
    const doc = this.frame.contentDocument;
    const canvas = doc?.getElementById("photocraft_canvas");
    if (!doc || !canvas) return;
    try {
      const url = await loadMediaDataUrl(src);
      const blob = await fetch(url).then((r) => r.blob());
      const fileName = src.split(/[\\/]/).pop() || "canvas-image.png";
      const file = new File([blob], fileName, { type: blob.type || "image/png" });
      const win = doc.defaultView!;
      const dt = new win.DataTransfer();
      dt.items.add(file);
      const rect = canvas.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      canvas.dispatchEvent(
        new win.DragEvent("dragover", {
          bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y,
        }),
      );
      canvas.dispatchEvent(
        new win.DragEvent("drop", {
          bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y,
        }),
      );
    } catch (err) {
      console.warn("[photocraft] 导入图片失败:", err);
    }
  }

  /**
   * 挂 copy 监听：用户在 PhotoCraft 里按 Ctrl+C 复制图片时，
   * 直接抓 clipboardData 的 PNG 回填画布并关闭面板（无按钮方案）。
   */
  private attachCopy(): void {
    const doc = this.frame.contentDocument;
    if (!doc) return;
    this.detachCopy();
    this.copyHandler = (e: Event) => {
      const ce = e as ClipboardEvent;
      const items = Array.from(ce.clipboardData?.items ?? []);
      for (const it of items) {
        if (!it.type.startsWith("image/")) continue;
        const file = it.getAsFile();
        if (!file) continue;
        const reader = new FileReader();
        reader.onload = () => {
          this.opts.onImportBack(String(reader.result));
          this.showToast("已回填到画布");
          window.setTimeout(() => this.hide(), 700);
        };
        reader.readAsDataURL(file);
        break;
      }
    };
    doc.addEventListener("copy", this.copyHandler, true);
  }

  private detachCopy(): void {
    if (!this.copyHandler) return;
    try {
      this.frame.contentDocument?.removeEventListener("copy", this.copyHandler, true);
    } catch {
      /* 忽略 */
    }
    this.copyHandler = null;
  }

  private showToast(text: string): void {
    this.toast.textContent = text;
    this.toast.hidden = false;
    this.toast.classList.remove("is-visible");
    void this.toast.offsetWidth;
    this.toast.classList.add("is-visible");
    window.setTimeout(() => this.toast.classList.remove("is-visible"), 1400);
  }

  destroy(): void {
    this.detachCopy();
    this.el.remove();
  }
}

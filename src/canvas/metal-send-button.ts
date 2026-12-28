/**
 * 金属发送按钮（Metal Send Button）
 *
 * 复用 vendor/metal-fx 的渲染引擎（WebGL），但不走 React——
 * metal-fx 明确导出了面向非 React 集成的底层接口
 * （createInstance / updateInstance / destroyInstance / setSharedPreset）。
 *
 * 视觉与参考项目一致：圆形金属球（chromatic 预设）+ 内阴影，
 * 暂停时冻结当前帧（对应参考项目的 paused={sendDisabled}）。
 */

import {
  createInstance,
  destroyInstance,
  setSharedPreset,
  updateInstance,
} from "../vendor/metal-fx/src/engine/renderer/loop";
import {
  isMetalFxSupported,
  type MetalFxInstance,
} from "../vendor/metal-fx/src/engine/renderer/core";

const SIZE = 30;

export class MetalSendButton {
  private host: HTMLElement;
  private canvas: HTMLCanvasElement;
  private instance: MetalFxInstance | null = null;
  private failed = false;

  constructor(host: HTMLElement) {
    this.host = host;
    this.canvas = document.createElement("canvas");
    this.canvas.className = "metal-send-canvas";
    this.host.appendChild(this.canvas);
    this.init();
  }

  private init(): void {
    if (this.failed) return;
    if (!isMetalFxSupported()) {
      this.failed = true;
      this.canvas.style.display = "none";
      return;
    }
    try {
      // 参考项目用的是 chromatic（深色主题）/ silver（浅色主题）
      setSharedPreset("chromatic", "dark");
      this.instance = createInstance({
        hostCanvas: this.canvas,
        cssWidth: SIZE,
        cssHeight: SIZE,
        cornerRadius: SIZE / 2,
        kind: "circle",
        ringCssPx: 2,
        // strength=0.81 → opacityMul；光晕额外用 glowGain 放大
        opacityMul: 0.81,
        glowGain: 1.15,
        paused: false,
      });
      this.canvas.style.width = `${SIZE}px`;
      this.canvas.style.height = `${SIZE}px`;
    } catch {
      this.failed = true;
      this.canvas.style.display = "none";
    }
  }

  /** 冻结/恢复动画（禁用时冻结在当前帧） */
  setPaused(paused: boolean): void {
    if (!this.instance) return;
    updateInstance(this.instance, { paused });
  }

  destroy(): void {
    if (this.instance) {
      destroyInstance(this.instance);
      this.instance = null;
    }
    this.canvas.remove();
  }
}

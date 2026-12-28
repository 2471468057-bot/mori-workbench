/**
 * resize-grip.ts — 右下角窗口缩放拖柄
 *
 * 无边框窗口没有系统自带的缩放手柄，这里自绘一个：
 * 按住右下角拖动，按指针位移增量实时调用 Tauri 的 setSize 改变窗口尺寸。
 *
 * 显隐规则：
 *   - 默认隐藏，只有鼠标进入右下角感应区才淡入；
 *   - 鼠标离开感应区后淡出（拖动中不淡出）；
 *   - 感应区是手柄外扩的方形区域，比手柄本身大，方便鼠标靠近。
 *
 * 约束：
 *   - 最小尺寸与 tauri.conf.json 的 minWidth/minHeight 一致（1219×600）；
 *   - 拖动过程中只改尺寸、不做任何重排动画，避免掉帧；
 *   - 指针事件全部用 pointer capture，移出窗口也能继续拖。
 *   - 使用「增量累加」而不是「总量差值」：每次 pointermove 只应用
 *     与上一次的位置增量，因此一次拖动可以一直拖到任意尺寸，
 *     不会被总差值限幅截断。
 */

import { getCurrentWindow, LogicalSize } from "@tauri-apps/api/window";

const MIN_WIDTH = 1219;
const MIN_HEIGHT = 600;
/** 单次 pointermove 的增量上限。
 *  增量模式下这个值只用于防止异常事件（如指针跳变），
 *  正常拖动的增量很小，不会触发它。 */
const MAX_STEP = 1000;
/** 鼠标进入多少像素内算"靠近" */
const NEAR_DISTANCE = 90;

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

function initResizeGrip() {
  const grip = document.getElementById("mori-resize-grip");
  if (!grip) return;

  let dragging = false;
  /** 上一次 pointermove 的指针位置（增量模式的基准） */
  let lastX = 0;
  let lastY = 0;
  let startWidth = 0;
  let startHeight = 0;
  let near = false;

  /** 鼠标是否靠近右下角 */
  const isNearCorner = (clientX: number, clientY: number): boolean => {
    const dx = window.innerWidth - clientX;
    const dy = window.innerHeight - clientY;
    return dx >= 0 && dy >= 0 && dx <= NEAR_DISTANCE && dy <= NEAR_DISTANCE;
  };

  const setNear = (value: boolean) => {
    if (near === value) return;
    near = value;
    grip.classList.toggle("is-near", value);
  };

  const onMove = (event: MouseEvent) => {
    if (dragging) return;
    setNear(isNearCorner(event.clientX, event.clientY));
  };

  const onLeave = () => {
    if (dragging) return;
    setNear(false);
  };

  const onDown = (event: PointerEvent) => {
    if (event.button !== 0) return;
    dragging = true;
    lastX = event.clientX;
    lastY = event.clientY;
    grip.setPointerCapture(event.pointerId);
    grip.classList.add("is-dragging");
    setNear(true);
    event.preventDefault();
  };

  const onDrag = async (event: PointerEvent) => {
    if (!dragging) return;
    // 增量：只用本次与上一次的差，因此可以一次拖很远
    const rawDx = event.clientX - lastX;
    const rawDy = event.clientY - lastY;
    const dx = Math.min(MAX_STEP, Math.max(-MAX_STEP, rawDx));
    const dy = Math.min(MAX_STEP, Math.max(-MAX_STEP, rawDy));
    if (dx === 0 && dy === 0) return;
    lastX = event.clientX;
    lastY = event.clientY;

    startWidth = Math.max(MIN_WIDTH, startWidth + dx);
    startHeight = Math.max(MIN_HEIGHT, startHeight + dy);
    try {
      const win = getCurrentWindow();
      await win.setSize(new LogicalSize(startWidth, startHeight));
    } catch {
      /* 浏览器预览时忽略 */
    }
  };

  const onUp = (event: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    grip.classList.remove("is-dragging");
    try {
      grip.releasePointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
  };

  grip.addEventListener("pointerdown", onDown);
  grip.addEventListener("pointermove", onDrag);
  grip.addEventListener("pointerup", onUp);
  grip.addEventListener("pointercancel", onUp);
  grip.addEventListener("dblclick", () => {
    // 双击恢复默认尺寸
    if (!isTauri) return;
    void getCurrentWindow()
      .setSize(new LogicalSize(1729, 894))
      .catch(() => undefined);
  });

  // 记录初始尺寸（窗口可能被用户拖过）
  const syncSize = () => {
    if (!isTauri) return;
    void getCurrentWindow()
      .outerSize()
      .then((size) => {
        startWidth = size.width;
        startHeight = size.height;
      })
      .catch(() => undefined);
  };
  syncSize();

  // 每次按下时重新取一次当前尺寸，保证基准准确
  grip.addEventListener("pointerdown", syncSize);

  // 靠近检测用捕获阶段的 mousemove，避免被 iframe 内的指针事件吞掉
  window.addEventListener("mousemove", onMove, { passive: true });
  document.addEventListener("mouseleave", onLeave);
  window.addEventListener("blur", onLeave);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initResizeGrip);
} else {
  initResizeGrip();
}

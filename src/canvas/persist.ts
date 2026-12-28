/**
 * 画布持久化（自动保存）
 *
 * 只用一个 localStorage 键存整份画布快照：节点、连线、相机。
 * 采用「变化后节流写入」：任何 store 变更（移动节点、连线、缩放等）
 * 都会在短暂延迟后落盘，避免拖拽过程中每帧写盘。
 *
 * 数据形状与 CanvasStore.snapshot() 完全一致，后续换成 IndexedDB / 文件存储
 * 时只需替换本文件的读写实现，调用方不用改。
 */

import type { Snapshot } from "./store";

const STORAGE_KEY = "mori:canvas:v1";
/** 变更后延迟多久落盘（毫秒） */
const SAVE_DELAY = 400;

/** 读取上次保存的画布；不存在或损坏时返回 null */
export function loadCanvas(): Snapshot | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Snapshot;
    if (!parsed || !Array.isArray(parsed.nodes) || !Array.isArray(parsed.edges)) {
      return null;
    }
    if (!parsed.camera || typeof parsed.camera.scale !== "number") return null;
    /*
     * 相机坐标兜底：Agent 偶尔会发来离谱的 camera 值（1e17 量级），
     * 那样所有节点都在视野外、画布看起来是空的。
     *
     * 两种情况都要处理：
     *   1) 相机坐标本身离谱 → 直接重置到原点；
     *   2) 相机坐标正常，但离所有节点都极远 → 对准内容中心。
     */
    const CAM_LIMIT = 1_000_000;
    const cam = parsed.camera;
    const nodes = parsed.nodes;
    const farFromAll = (cx: number, cy: number): boolean => {
      if (nodes.length === 0) return false;
      const reach = 4000 / (cam.scale || 1);
      return nodes.every((n) => Math.hypot(n.x - cx, n.y - cy) > reach);
    };
    const camOk =
      Number.isFinite(cam.x) && Number.isFinite(cam.y) &&
      Math.abs(cam.x) <= CAM_LIMIT && Math.abs(cam.y) <= CAM_LIMIT;
    if (!camOk) {
      parsed.camera = { x: 0, y: 0, scale: cam.scale || 1 };
    } else if (farFromAll(cam.x, cam.y)) {
      // 相机离所有节点都很远：把视角拉到内容中心，保证用户看得见
      const cx = nodes.reduce((s, n) => s + n.x + n.width / 2, 0) / nodes.length;
      const cy = nodes.reduce((s, n) => s + n.y + n.height / 2, 0) / nodes.length;
      parsed.camera = { x: cx, y: cy, scale: cam.scale || 1 };
    }
    return parsed;
  } catch {
    return null;
  }
}

/** 立即写入（不做节流） */
export function saveCanvasNow(snap: Snapshot): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(snap));
  } catch {
    /* 配额满或隐私模式：静默失败，不阻断画布使用 */
  }
}

/**
 * 绑定自动保存：store 每次变更后节流落盘。
 * 返回一个 flush 函数，用于在切走画布前立即保存一次。
 */
export function bindAutoSave(
  store: { subscribe: (fn: () => void) => () => void; snapshot: () => Snapshot },
): { flush: () => void; dispose: () => void } {
  let timer = 0;

  const flush = () => {
    if (timer) {
      window.clearTimeout(timer);
      timer = 0;
    }
    saveCanvasNow(store.snapshot());
  };

  const unsub = store.subscribe(() => {
    if (timer) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = 0;
      saveCanvasNow(store.snapshot());
    }, SAVE_DELAY);
  });

  // 页面关闭/隐藏前兜底保存，避免丢失最后一次改动
  const onHide = () => flush();
  window.addEventListener("beforeunload", onHide);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush();
  });

  return {
    flush,
    dispose: () => {
      unsub();
      if (timer) window.clearTimeout(timer);
      window.removeEventListener("beforeunload", onHide);
    },
  };
}

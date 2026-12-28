/**
 * sharp-viewer.ts — 3D 高斯泼溅（SHARP）卡片查看器
 *
 * 用 @mkkellogg/gaussian-splats-3d 渲染 PLY。
 * SHARP 生成的 PLY 带完整球谐系数（f_dc / f_rest）+ log scale + logit opacity，
 * 库的标准 PLY 路径会正确反变换，渲染出那种柔和云雾状的 3DGS 质感。
 *
 * 交互与 3D 模型卡一致：
 *   · 左键拖拽 → 旋转（库内置 OrbitControls）
 *   · Alt/Shift + 左键 → 交还主画布：拖卡片
 *   · Alt + 滚轮 → 缩放模型；普通滚轮 → 缩放画布
 */

import * as THREE from "three";
import { Viewer, SceneFormat, SceneRevealMode } from "@mkkellogg/gaussian-splats-3d";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import "./sharp-viewer.css";

interface SharpViewerHandle {
  dispose(): void;
  pause(): void;
  resume(): void;
}

const viewers = new WeakMap<HTMLElement, SharpViewerHandle>();

/*
 * 已读过的 PLY 字节缓存：卡片重建（切尺寸、改标题…）时不必再走一次 IPC。
 * 只留最近 2 个，避免几十 MB 的 buffer 越堆越多。
 */
const bytesCache = new Map<string, Uint8Array>();
const OFFLINE_CACHE_LIMIT = 2;

function cacheBytes(path: string, bytes: Uint8Array): void {
  bytesCache.set(path, bytes);
  while (bytesCache.size > OFFLINE_CACHE_LIMIT) {
    const oldest = bytesCache.keys().next().value;
    if (oldest === undefined) break;
    bytesCache.delete(oldest);
  }
}

/** 停掉某张卡片上的旧查看器（传卡片根元素） */
export function disposeSharpViewer(cardEl: HTMLElement): void {
  viewers.get(cardEl)?.dispose();
}

/** 卡片划出视野时暂停渲染（高斯排序逐帧开销大） */
export function setSharpViewerPaused(cardEl: HTMLElement, paused: boolean): void {
  const h = viewers.get(cardEl);
  if (!h) return;
  if (paused) h.pause();
  else h.resume();
}

/**
 * 从 PLY 字节算点云包围盒，用于自动取景。
 * PLY 头是 ASCII：element vertex N + 每个 property 占 4 字节（float）。
 */
function computeBounds(bytes: Uint8Array): { center: THREE.Vector3; radius: number } | null {
  try {
    const probe = new TextDecoder("ascii").decode(bytes.subarray(0, Math.min(8192, bytes.length)));
    const endIdx = probe.indexOf("end_header");
    if (endIdx < 0) return null;
    let dataStart = endIdx + "end_header".length;
    while (dataStart < probe.length && (probe[dataStart] === "\n" || probe[dataStart] === "\r")) dataStart++;
    const header = probe.slice(0, endIdx);
    let props = 0, count = 0, inVertex = false;
    for (const raw of header.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith("element vertex")) {
        inVertex = true;
        count = Number(line.split(/\s+/)[2]) || 0;
        continue;
      }
      if (line.startsWith("element ")) { inVertex = false; continue; }
      if (inVertex && line.startsWith("property ")) props++;
    }
    if (!props || !count) return null;
    const stride = props * 4;
    if (dataStart + count * stride > bytes.length) count = Math.floor((bytes.length - dataStart) / stride);
    if (count <= 0) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < count; i++) {
      const o = dataStart + i * stride;
      const x = view.getFloat32(o, true), y = view.getFloat32(o + 4, true), z = view.getFloat32(o + 8, true);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
    if (!Number.isFinite(minX)) return null;
    const center = new THREE.Vector3((minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2);
    const radius = 0.5 * Math.max(maxX - minX, maxY - minY, maxZ - minZ) || 0.5;
    return { center, radius };
  } catch {
    return null;
  }
}

export function mountSharpViewer(
  host: HTMLElement,
  plyPath: string,
  cardEl: HTMLElement = host,
): void {
  disposeSharpViewer(cardEl);

  const holder = document.createElement("div");
  holder.className = "sv-root";
  host.appendChild(holder);

  let disposed = false;
  let viewer: Viewer | null = null;
  let loaded = false;
  let running = false;
  let modifierHeld = false;

  const resume = () => {
    if (disposed || running || !loaded || !viewer) return;
    viewer.start();
    running = true;
  };
  const pause = () => {
    if (!running || !viewer) return;
    try { viewer.stop(); } catch { /* 忽略 */ }
    running = false;
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Alt" || e.key === "Shift") modifierHeld = true;
  };
  const onKeyUp = (e: KeyboardEvent) => {
    if (e.key === "Alt" || e.key === "Shift") modifierHeld = false;
  };
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("keyup", onKeyUp, true);

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const toCanvas = modifierHeld || e.altKey || e.shiftKey;
    holder.classList.toggle("pcard-no-drag", !toCanvas);
    if (viewer?.controls) {
      viewer.controls.mouseButtons.LEFT = toCanvas ? null : THREE.MOUSE.ROTATE;
    }
  };
  holder.addEventListener("pointerdown", onPointerDown, true);
  const restoreIsolation = () => holder.classList.add("pcard-no-drag");
  holder.addEventListener("pointerup", restoreIsolation, true);
  holder.addEventListener("pointercancel", restoreIsolation, true);

  const onWheelCapture = (e: WheelEvent) => {
    if (!viewer?.controls) return;
    viewer.controls.enableZoom = Boolean(e.altKey);
  };
  holder.addEventListener("wheel", onWheelCapture, { capture: true, passive: true });
  const onWheelBubble = (e: WheelEvent) => {
    if (e.altKey) e.stopPropagation();
  };
  holder.addEventListener("wheel", onWheelBubble, { passive: true });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    running = false;
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("keyup", onKeyUp, true);
    holder.removeEventListener("pointerdown", onPointerDown, true);
    holder.removeEventListener("pointerup", restoreIsolation, true);
    holder.removeEventListener("pointercancel", restoreIsolation, true);
    holder.removeEventListener("wheel", onWheelCapture, true);
    holder.removeEventListener("wheel", onWheelBubble);
    try { viewer?.dispose(); } catch { /* 忽略 */ }
    viewer = null;
    holder.remove();
    const h = viewers.get(cardEl);
    if (h?.dispose === dispose) viewers.delete(cardEl);
  };
  viewers.set(cardEl, { dispose, pause, resume });

  const showError = (msg: string) => {
    if (disposed) return;
    const hint = document.createElement("div");
    hint.className = "sv-error";
    hint.textContent = msg;
    holder.appendChild(hint);
  };

  try {
    viewer = new Viewer({
      rootElement: holder,
      cameraUp: [0, 1, 0],
      initialCameraPosition: [0, 1.2, 2.4],
      initialCameraLookAt: [0, 0, 0],
      selfDrivenMode: true,
      useBuiltInControls: true,
      sharedMemoryForWorkers: false,
      gpuAcceleratedSort: false,
      /*
       * 出现动画：Instant 是「啪一下全画出来」，没有任何过渡。
       * Default 在渐进构建期用慢速淡入、最终建完再快速淡入，
       * 视觉上就是高斯点由虚到实逐渐浮现。
       */
      sceneRevealMode: SceneRevealMode.Default,
    });
  } catch (err) {
    console.warn("[sharp-viewer] 创建查看器失败:", err);
    showError("高斯查看器初始化失败");
    return;
  }

  /*
   * 立刻启动渲染循环：渐进加载/构建时能边建边显示，
   * 不用等 117 万个高斯点全部建完才有画面。
   */
  loaded = true;
  if (!cardEl.classList.contains("is-culled")) resume();
  // 一挂上就接管指针，否则加载期间拖动会误拖卡片
  holder.classList.add("pcard-no-drag");

  // 载入中的呼吸提示：高斯点建完（或首帧出现）后移除
  const loader = document.createElement("div");
  loader.className = "sv-loading";
  loader.innerHTML = "<i></i><i></i><i></i>";
  holder.appendChild(loader);

  let blobUrl: string | null = null;
  let rawBytes: Uint8Array | null = null;

  const load = async (): Promise<string> => {
    // 命中缓存直接复用，省掉几十 MB 的 IPC 传输
    let bytes = bytesCache.get(plyPath) ?? null;
    if (!bytes) {
      try {
        // Raw IPC：Tauri 直接把文件字节以 ArrayBuffer 返回，没有 base64 膨胀
        const buf = await invoke<ArrayBuffer>("fs_read_bytes", { path: plyPath });
        bytes = new Uint8Array(buf);
        cacheBytes(plyPath, bytes);
      } catch (err) {
        console.warn("[sharp-viewer] Raw IPC 读取失败，退回 base64:", err);
        try {
          const dataUrl = await invoke<string>("fs_read_media_data_url", { path: plyPath });
          const comma = dataUrl.indexOf(",");
          const body = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
          const bin = atob(body);
          const fallback = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) fallback[i] = bin.charCodeAt(i);
          bytes = fallback;
          cacheBytes(plyPath, bytes);
        } catch (inner) {
          console.warn("[sharp-viewer] base64 也失败，改用 asset URL:", inner);
          return convertFileSrc(plyPath);
        }
      }
    }
    rawBytes = bytes;
    // blob URL 引用缓存里的同一块 buffer，不再复制
    blobUrl = URL.createObjectURL(new Blob([bytes as unknown as BlobPart], { type: "application/octet-stream" }));
    return blobUrl;
  };

  void load()
    .then((url) => {
      if (disposed) return null;
      /*
       * SHARP 输出的 PLY 用的是相机系（Y 向下、X 与查看器相反），
       * 直接渲染会「上下翻转 + 左右镜像」——等价于画面内旋转 180°。
       * 绕视线轴 Z 转 180°（四元数 [0,0,1,0]）正好抵消这两个翻转。
       */
      const ORIENT_FIX = [0, 0, 1, 0];
      return viewer!.addSplatScene(url, {
        showLoadingUI: false,
        // 渐进构建：大的 PLY 也能尽早出画面，而不是卡住等全部建完
        progressiveLoad: true,
        format: SceneFormat.Ply,
        rotation: ORIENT_FIX,
      });
    })
    .then(() => {
      if (disposed) return;
      loader.remove();
      // 自动取景：按包围盒摆相机，避免模型缩成一小坨
      if (rawBytes && viewer) {
        const bounds = computeBounds(rawBytes);
        if (bounds) {
          const fovRad = (50 * Math.PI) / 180;
          const dist = (bounds.radius / Math.tan(fovRad / 2)) * 1.15;
          const dir = new THREE.Vector3(0.5, 0.32, 0.8).normalize();
          viewer.camera.position.copy(bounds.center).addScaledVector(dir, Math.max(dist, 0.01));
          viewer.camera.near = Math.max(0.001, dist / 200);
          viewer.camera.far = dist * 200;
          viewer.camera.updateProjectionMatrix();
          if (viewer.controls) {
            viewer.controls.target.copy(bounds.center);
            viewer.controls.update?.();
          }
        }
      }
      if (!cardEl.classList.contains("is-culled")) resume();
      holder.classList.add("pcard-no-drag");
    })
    .catch((err: unknown) => {
      console.warn("[sharp-viewer] 加载高斯文件失败:", err);
      showError("高斯模型加载失败");
    })
    .finally(() => {
      if (blobUrl) {
        URL.revokeObjectURL(blobUrl);
        blobUrl = null;
      }
    });
}

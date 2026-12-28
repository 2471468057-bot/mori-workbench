/**
 * model3d-viewer.ts — 3D 模型卡片里的可交互 GLB 查看器
 *
 * 用 three.js 真正渲染 GLB，支持：
 *   · 左键拖拽旋转（ OrbitControls）
 *   · 滚轮缩放
 *   · 自动居中 + 自适应相机距离
 *
 * 设计要点：
 *   · 每个 GLB 路径只解码一次（WeakMap 缓存 parsed scene），多张卡共享同一模型；
 *   · canvas 挂卡片内（.pcard-3d-viewer），监听 pointerdown 并 stopPropagation，
 *     避免画布引擎把拖拽当成"移动卡片"；
 *   · 卡片被重建/移除时，dispose renderer 与 rAF，避免泄漏。
 */

import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { invoke } from "@tauri-apps/api/core";
import { convertFileSrc } from "@tauri-apps/api/core";
import "./model3d-viewer.css";

/** 本地路径 → asset 协议 URL（内联，避免和 production-card 循环依赖） */
function assetUrlOf(path: string): string {
  try {
    return convertFileSrc(path);
  } catch {
    return "";
  }
}

/** 已解析的 GLB：路径 → Promise<THREE.Group> */
const modelCache = new Map<string, Promise<THREE.Object3D>>();

/** 正在运行的查看器：容器元素 → dispose */
/*
 * 用**卡片根元素**做键，不用视口容器：
 * 卡片重建时 innerHTML 会换掉容器，旧容器拿不到了，
 * 只能靠卡片元素在重建前稳定地找到并销毁旧查看器 ——
 * 否则每次重建（切比例、改标题…）都会漏一个 WebGL 上下文 + 常驻 rAF。
 */
const viewers = new WeakMap<HTMLElement, () => void>();

/** 读取本地 GLB 为 ArrayBuffer（asset 协议 WebView 可直接 fetch） */
async function loadGlbBuffer(srcPath: string): Promise<ArrayBuffer> {
  const asset = assetUrlOf(srcPath);
  try {
    const res = await fetch(asset);
    if (res.ok) return await res.arrayBuffer();
  } catch {
    /* asset 失败 → 退回 IPC */
  }
  // IPC 兜底：Rust 读文件转 base64
  const b64 = await invoke<string>("fs_read_media_data_url", { path: srcPath });
  const comma = b64.indexOf(",");
  const body = comma >= 0 ? b64.slice(comma + 1) : b64;
  const bin = atob(body);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

/** 解析 GLB（带缓存，同一路径只解析一次） */
function parseModel(srcPath: string): Promise<THREE.Object3D> {
  let hit = modelCache.get(srcPath);
  if (hit) return hit;
  hit = (async () => {
    const buffer = await loadGlbBuffer(srcPath);
    const loader = new GLTFLoader();
    const gltf = await new Promise<import("three/examples/jsm/loaders/GLTFLoader.js").GLTF>(
      (resolve, reject) => loader.parse(buffer, "", resolve, reject),
    );
    return gltf.scene;
  })();
  modelCache.set(srcPath, hit);
  return hit;
}

/** 计算模型包围盒中心与尺寸，用于自动居中与相机距离 */
function frameModel(scene: THREE.Object3D): {
  center: THREE.Vector3;
  radius: number;
} {
  const box = new THREE.Box3().setFromObject(scene);
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const radius = Math.max(size.x, size.y, size.z) / 2 || 1;
  return { center, radius };
}

/** 停掉某张卡片上的旧查看器（传卡片根元素） */
export function disposeViewer(cardEl: HTMLElement): void {
  viewers.get(cardEl)?.();
}

/**
 * 在容器里挂载可交互 3D 查看器。
 * @param host    容器元素（.pcard-inner.pcard-3d）
 * @param glbPath GLB 文件绝对路径
 */
export function mountModelViewer(
  host: HTMLElement,
  glbPath: string,
  cardEl: HTMLElement = host,
): void {
  // 先清掉旧的
  disposeViewer(cardEl);

  const canvas = document.createElement("canvas");
  /*
   * 分工（按用户要求）：
   *   · 普通鼠标 → 主画布：拖动卡片
   *   · Alt/Shift + 鼠标 → 操作模型：旋转（XYZ）
   * 所以默认**不加** pcard-no-drag：左键正常冒泡给主画布拖卡片。
   * 只有按住修饰键那一刻，onPointerDown 才临时加上这个类隔离主画布，
   * 让 OrbitControls 独占这次拖拽（见下面 onPointerDown）。
   */
  canvas.className = "m3d-canvas";
  host.appendChild(canvas);

  let renderer: THREE.WebGLRenderer | null = null;
  let disposed = false;
  let raf = 0;
  let controls: OrbitControls | null = null;

  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  } catch {
    canvas.remove();
    return;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(0x000000, 0);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 100000);
  camera.position.set(0, 0, 5);

  // 灯光：环境 + 两盏方向光，模型任何角度都看得清
  scene.add(new THREE.AmbientLight(0xffffff, 1.6));
  const key = new THREE.DirectionalLight(0xffffff, 2.2);
  key.position.set(5, 8, 6);
  scene.add(key);
  const fill = new THREE.DirectionalLight(0x9dc0ff, 1.1);
  fill.position.set(-6, -2, -5);
  scene.add(fill);

  /*
   * 交互分工（用户指定）：
   *   · 普通左键拖拽        → 主画布：拖动整张卡片
   *   · Alt / Shift + 左键拖拽 → 操作模型：旋转（XYZ）
   *   · 右键拖拽            → 旋转模型
   *   · Alt + 滚轮          → 缩放模型
   *   · 普通滚轮            → 主画布缩放
   *
   * ⚠ 顺序很关键：下面的 pointerdown 监听**必须在 new OrbitControls 之前注册**。
   * 同一个元素上的监听器按注册顺序执行，OrbitControls 在 pointerdown 里读
   * this.mouseButtons.LEFT；如果它先执行，读到的永远是初始值，
   * 动态切换 mouseButtons 就完全无效（这就是"按住 Alt 也转不了"的真凶）。
   */
  let modifierHeld = false;
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Alt" || e.key === "Shift") modifierHeld = true;
  };
  const onKeyUp = (e: KeyboardEvent) => {
    if (e.key === "Alt" || e.key === "Shift") modifierHeld = false;
  };
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("keyup", onKeyUp, true);

  /**
   * 按下时决定这次左键归谁：
   *   有修饰键（Alt/Shift） → 操作模型：临时加上 pcard-no-drag 隔离主画布，
   *                            OrbitControls 独占这次拖拽 → 旋转
   *   无修饰键             → 主画布：不加类，正常冒泡 → 拖动卡片
   *
   * ⚠ 绝对不要在这里 stopPropagation！
   * OrbitControls 的 pointerdown 监听挂在同一个 canvas 上，
   * 在捕获阶段拦掉事件会让它收不到 → 表现就是「卡片内部完全不动」（踩过）。
   * 隔离交给 pcard-no-drag 类名，而不是拦事件。
   */
  const onPointerDown = (e: PointerEvent) => {
    if (!controls || e.button !== 0) return;
    const operateModel = modifierHeld || e.altKey || e.shiftKey;
    controls.mouseButtons.LEFT = operateModel
      ? THREE.MOUSE.ROTATE
      : (null as unknown as THREE.MOUSE);
    // 只有「操作模型」时才隔离主画布；其余时候让主画布正常拖卡片
    canvas.classList.toggle("pcard-no-drag", operateModel);
  };
  canvas.addEventListener("pointerdown", onPointerDown, true);

  /** 拖完立即撤销隔离，保证下一次普通左键仍由主画布拖卡片 */
  const restoreIsolation = () => {
    canvas.classList.remove("pcard-no-drag");
  };
  canvas.addEventListener("pointerup", restoreIsolation, true);
  canvas.addEventListener("pointercancel", restoreIsolation, true);

  controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.12;
  controls.rotateSpeed = 0.85;
  controls.zoomSpeed = 0.9;
  controls.mouseButtons = {
    LEFT: THREE.MOUSE.ROTATE,
    MIDDLE: THREE.MOUSE.DOLLY,
    RIGHT: THREE.MOUSE.ROTATE,
  };

  /*
   * 滚轮归属（二选一）：
   *   · 普通滚轮 → 交还主画布缩放：临时关掉 OrbitControls 的 zoom，事件继续冒泡；
   *   · Alt + 滚轮 → 缩放模型：开着 zoom，并在**冒泡阶段（OrbitControls 之后）**
   *     阻止继续冒泡到主画布，避免画布跟着一起缩放。
   *
   * 这里同样不能在捕获阶段 stopPropagation —— 那会先于 OrbitControls 把它自己的
   * wheel 监听挡掉（模型缩放就失效）。所以拆成两个监听：
   *   capture：只负责切 enableZoom
   *   bubble（后注册）：只负责在 Alt 时阻断冒泡
   */
  const onWheelCapture = (e: WheelEvent) => {
    if (!controls) return;
    controls.enableZoom = Boolean(e.altKey);
  };
  canvas.addEventListener("wheel", onWheelCapture, { capture: true, passive: true });
  // 注册在 OrbitControls 之后：此刻模型已经缩放完，再拦冒泡给主画布
  const onWheelBubble = (e: WheelEvent) => {
    if (e.altKey) e.stopPropagation();
  };
  canvas.addEventListener("wheel", onWheelBubble, { passive: true });
  // 右键旋转模型时，阻止节点右键菜单弹出
  const stopContext = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
  };
  canvas.addEventListener("contextmenu", stopContext);

  const resize = () => {
    if (disposed || !renderer) return;
    const w = host.clientWidth || 300;
    const h = host.clientHeight || 210;
    renderer.setSize(w, h, false);
    camera.aspect = w / Math.max(1, h);
    camera.updateProjectionMatrix();
  };
  const ro = new ResizeObserver(resize);
  ro.observe(host);
  resize();

  const animate = () => {
    if (disposed) return;
    raf = requestAnimationFrame(animate);
    controls?.update();
    renderer?.render(scene, camera);
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(raf);
    ro.disconnect();
    canvas.removeEventListener("pointerdown", onPointerDown, true);
    canvas.removeEventListener("pointerup", restoreIsolation, true);
    canvas.removeEventListener("pointercancel", restoreIsolation, true);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("keyup", onKeyUp, true);
    canvas.removeEventListener("wheel", onWheelCapture, true);
    canvas.removeEventListener("wheel", onWheelBubble);
    canvas.removeEventListener("contextmenu", stopContext);
    controls?.dispose();
    renderer?.dispose();
    canvas.remove();
    if (viewers.get(cardEl) === dispose) viewers.delete(cardEl);
  };
  viewers.set(cardEl, dispose);

  raf = requestAnimationFrame(animate);

  // 异步加载模型
  parseModel(glbPath)
    .then((model) => {
      if (disposed) return;
      scene.add(model);
      const { center, radius } = frameModel(model);
      // 模型归中：把几何中心移到原点，相机对准原点
      model.position.sub(center);
      controls?.target.set(0, 0, 0);
      // 相机距离按模型半径自适应（45° FOV）
      const dist = (radius / Math.sin((45 * Math.PI) / 360)) * 1.25;
      camera.position.set(dist * 0.7, dist * 0.45, dist * 0.7);
      camera.near = Math.max(0.001, dist / 1000);
      camera.far = dist * 100;
      camera.updateProjectionMatrix();
      controls?.update();
    })
    .catch((err) => {
      console.warn("[model3d-viewer] 加载 GLB 失败:", err);
      if (!disposed) {
        const hint = document.createElement("div");
        hint.className = "m3d-error";
        hint.textContent = "模型加载失败";
        host.appendChild(hint);
      }
    });
}

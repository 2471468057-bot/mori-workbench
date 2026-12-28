/**
 * 无限画布内核 · 几何纯函数
 *
 * 全部是无副作用的纯函数，不碰 DOM / Store。
 * 坐标约定：
 *   - 世界坐标：节点存储用，与缩放无关
 *   - 屏幕坐标：鼠标事件用，相对画布容器左上角
 *   - 相机 camera = { x, y, scale }：世界 → 屏幕的平移与缩放
 */

import {
  MAX_SCALE,
  MIN_SCALE,
  type Camera,
  type CanvasEdge,
  type CanvasNode,
  type Point,
  type Rect,
} from "./types";

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 屏幕坐标 → 世界坐标 */
export function screenToWorld(camera: Camera, screen: Point): Point {
  return {
    x: (screen.x - camera.x) / camera.scale,
    y: (screen.y - camera.y) / camera.scale,
  };
}

/** 世界坐标 → 屏幕坐标 */
export function worldToScreen(camera: Camera, world: Point): Point {
  return {
    x: world.x * camera.scale + camera.x,
    y: world.y * camera.scale + camera.y,
  };
}

/**
 * 以某个屏幕锚点缩放：缩放前后该点下的世界坐标不变。
 */
export function zoomAt(camera: Camera, factor: number, anchor: Point): Camera {
  const next = clamp(camera.scale * factor, MIN_SCALE, MAX_SCALE);
  const world = screenToWorld(camera, anchor);
  return {
    scale: next,
    x: anchor.x - world.x * next,
    y: anchor.y - world.y * next,
  };
}

/** 点在矩形内（含边界） */
export function pointInRect(point: Point, rect: Rect): boolean {
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height
  );
}

/** 两个矩形相交 */
export function rectsIntersect(a: Rect, b: Rect): boolean {
  return !(
    a.x + a.width < b.x ||
    b.x + b.width < a.x ||
    a.y + a.height < b.y ||
    b.y + b.height < a.y
  );
}

export function nodeRect(node: CanvasNode): Rect {
  return { x: node.x, y: node.y, width: node.width, height: node.height };
}

/** 把两个屏幕点归一化为矩形（支持反向拖拽） */
export function rectFromPoints(a: Point, b: Point): Rect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}

/** 端口中心相对卡片边缘的外伸距离（世界单位，加号与卡片留空隙） */
export const PORT_GAP = 36;
/** 端口圆半径（世界单位，与 CSS 的 52px 直径对应） */
export const PORT_RADIUS = 26;

/** 端口默认位置（未跟随时）与实际跟随位置（世界坐标，2D 自由） */
export interface PortPos {
  in?: Point;
  out?: Point;
}

/** 节点输出端口的默认位置（右侧中点，世界坐标） */
export function outPortOf(node: CanvasNode, pos?: Point): Point {
  return pos ?? { x: node.x + node.width + PORT_GAP, y: node.y + node.height / 2 };
}

/** 节点输入端口的默认位置（左侧中点，世界坐标） */
export function inPortOf(node: CanvasNode, pos?: Point): Point {
  return pos ?? { x: node.x - PORT_GAP, y: node.y + node.height / 2 };
}

/**
 * 连线端点：贴住卡片边缘（而不是端口中心）。
 *
 * 端口加号浮在卡片外 PORT_GAP 处便于点击，但如果连线也画到端口中心，
 * 线与卡片之间就会空出 30px 的缝隙，看起来"没连上"。
 * 所以连线一律锚到卡片边缘。
 */
export function outAnchorOf(node: CanvasNode, pos?: Point): Point {
  const p = outPortOf(node, pos);
  // 跟随鼠标时不做贴边处理（保持自由跟随的手感）
  if (pos) return p;
  return { x: node.x + node.width, y: p.y };
}

export function inAnchorOf(node: CanvasNode, pos?: Point): Point {
  const p = inPortOf(node, pos);
  if (pos) return p;
  return { x: node.x, y: p.y };
}

/**
 * 命中连线端口（左右两个加号都算），返回 { nodeId, side }。
 * portPos 提供各加号当前的实际位置（世界坐标，含跟随鼠标的 2D 位移）。
 */
export function hitPort(
  nodes: CanvasNode[],
  screen: Point,
  camera: Camera,
  portPos?: Map<string, PortPos>,
): { nodeId: string; side: "in" | "out" } | null {
  const radius = PORT_RADIUS * camera.scale + 6;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    const pos = portPos?.get(node.id);
    const out = worldToScreen(camera, outPortOf(node, pos?.out));
    if (Math.hypot(out.x - screen.x, out.y - screen.y) <= radius) {
      return { nodeId: node.id, side: "out" };
    }
    const inn = worldToScreen(camera, inPortOf(node, pos?.in));
    if (Math.hypot(inn.x - screen.x, inn.y - screen.y) <= radius) {
      return { nodeId: node.id, side: "in" };
    }
  }
  return null;
}

/** 命中节点卡片（屏幕坐标，从上层往下） */
export function hitNode(
  nodes: CanvasNode[],
  screen: Point,
  camera: Camera,
): string | null {
  const world = screenToWorld(camera, screen);
  for (let i = nodes.length - 1; i >= 0; i--) {
    if (pointInRect(world, nodeRect(nodes[i]))) return nodes[i].id;
  }
  return null;
}

/** 框选：返回与选框相交的节点 id */
export function nodesInRect(
  nodes: CanvasNode[],
  worldRect: Rect,
): string[] {
  return nodes.filter((n) => rectsIntersect(nodeRect(n), worldRect)).map((n) => n.id);
}

/** 贝塞尔连线路径（世界坐标，供 SVG path 使用） */
export function edgePath(from: Point, to: Point): string {
  const dx = Math.max(40, Math.abs(to.x - from.x) * 0.5);
  return `M ${from.x} ${from.y} C ${from.x + dx} ${from.y}, ${to.x - dx} ${to.y}, ${to.x} ${to.y}`;
}

/**
 * 连线的中点（世界坐标）——用于「鼠标靠近线中心时显示删除按钮」。
 * 和 edgePath 用同一套控制点，取三次贝塞尔 t=0.5 的点。
 */
export function edgeMidpoint(from: Point, to: Point): Point {
  const dx = Math.max(40, Math.abs(to.x - from.x) * 0.5);
  const p1 = { x: from.x + dx, y: from.y };
  const p2 = { x: to.x - dx, y: to.y };
  // B(0.5) = (p0 + 3p1 + 3p2 + p3) / 8
  return {
    x: (from.x + 3 * p1.x + 3 * p2.x + to.x) / 8,
    y: (from.y + 3 * p1.y + 3 * p2.y + to.y) / 8,
  };
}

/** 删除节点时一并删除相关连线 */
export function edgesWithoutNode(edges: CanvasEdge[], nodeId: string): CanvasEdge[] {
  return edges.filter((e) => e.from !== nodeId && e.to !== nodeId);
}

/**
 * 计算「让世界点 world 落在视口屏幕中心」所需的相机位置。
 * viewport 尺寸用屏幕像素；相机 x/y 是屏幕平移量。
 */
export function cameraCenteringOn(
  camera: Camera,
  world: Point,
  viewport: { width: number; height: number },
  targetScale = camera.scale,
): Camera {
  return {
    ...camera,
    scale: targetScale,
    x: viewport.width / 2 - world.x * targetScale,
    y: viewport.height / 2 - world.y * targetScale,
  };
}

/**
 * 点击卡片居中后的自适应缩放：
 * 以最小窗口宽度 1219 对应 70% 为基准，按窗口宽度等比放大；
 * 全屏（约 1920）约 110%，最大封顶 120%。
 */
const MIN_WINDOW_W = 1219;
const MIN_FOCUS_SCALE = 0.6;
const MAX_FOCUS_SCALE = 1.2;

export function adaptiveFocusScale(windowWidth: number): number {
  const s = (windowWidth / MIN_WINDOW_W) * MIN_FOCUS_SCALE;
  return Math.min(MAX_FOCUS_SCALE, Math.max(MIN_FOCUS_SCALE, s));
}

/** 节点中心（世界坐标） */
export function nodeCenter(node: CanvasNode): Point {
  return { x: node.x + node.width / 2, y: node.y + node.height / 2 };
}

/** easeInOutCubic 缓动（等价于贝塞尔位移曲线，平滑加减速） */
export function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/**
 * 轻微回弹缓动（soft back-out）：冲过目标一点点再弹回 1。
 * overshoot 越大过冲越明显；1.15 属于"轻微"，不会像强 back 那样过头很多。
 */
export function easeOutBackSoft(t: number, overshoot = 1.15): number {
  const c = overshoot + 1;
  const p = t - 1;
  return 1 + c * p * p * p + overshoot * p * p;
}

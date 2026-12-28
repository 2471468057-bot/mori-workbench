/**
 * 无限画布 · 软件内整合入口
 *
 * 整个 MORI 工作台只用 1420 一个端口：
 *   首页(#mori-home) 与 画布(#mori-canvas-mount) 是同一页面的两个视图。
 *   点「画布空间」→ home.ts 调 showCanvasView()；
 *   点侧栏主页 → shell.ts 调 showHomeView()。
 * 没有 iframe、没有 1421 dev server、没有 postMessage。
 *
 * 切换转场：旧视图缩小向右退出，新视图从右往左放大进入，
 * 两条轨道同时播放，均使用带过冲的 cubic-bezier（贝塞尔 + 反弹）。
 */

import { startCanvasBridge } from "../canvas-bridge";
import "./canvas.css";
import "./minimap.css";
import { initDotGrid } from "../dotgrid-spring";
import { CanvasEngine } from "./CanvasEngine";
import { bindAutoSave, loadCanvas } from "./persist";
import { CanvasStore } from "./store";
import { initUiScale } from "../ui-scale";
import { invoke } from "@tauri-apps/api/core";
import { playSidebarSwap } from "../sidebar-transition";

let engine: CanvasEngine | null = null;
let store: CanvasStore | null = null;
/** 自动保存句柄（切走画布时用于立即落盘） */
let autosave: { flush: () => void; dispose: () => void } | null = null;
/** 画布背景点阵 canvas（视图切换时暂停/恢复，避免不可见时还跑 rAF） */
let bgGrid: HTMLCanvasElement | null = null;

type ViewName = "home" | "canvas";
let currentView: ViewName = "home";
let transitioning = false;

/**
 * 视图切换动画参数 —— 与设置页推屏（page-transition.ts）完全一致，
 * 让「首页 ↔ 画布」「首页 ↔ 设置」所有切换观感统一。
 */
const MOVE_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
const DURATION = 420;
/** 运动模糊强度（推屏时模拟相机拖影，到位归零） */
const MOTION_BLUR = "18px";

function viewEl(name: ViewName): HTMLElement | null {
  return name === "home"
    ? document.getElementById("mori-home")
    : document.getElementById("mori-canvas-mount");
}

/**
 * 首页背景动画的暂停/恢复。
 *
 * 这些动画（点阵网格、流星、点阵标题、地球）各自跑独立 rAF，
 * 切到画布后 canvas 已经 display:none、画面完全看不到，
 * 但循环仍在每帧计算路径/重力（纯浪费 CPU + 抢 GPU）。
 * 所以视图切换时统一挂起，回到首页再恢复。
 */
type Pausable = { __dispose?: () => void; __pause?: () => void; __resume?: () => void };

function setHomeAnimationsRunning(running: boolean): void {
  const els = document.querySelectorAll<HTMLElement & Pausable>(
    "#mori-dotgrid, #mori-meteors, #mori-dot-text",
  );
  els.forEach((el) => {
    if (running) el.__resume?.();
    else el.__pause?.();
  });
}

/** 真正显示/隐藏（动画结束后才隐藏退出方，动画期间两方都可见） */
function setVisible(name: ViewName, visible: boolean): void {
  const el = viewEl(name);
  if (!el) return;
  if (name === "home") {
    el.classList.toggle("is-hidden", !visible);
    // 首页隐藏 → 停掉背景动画；重新显示 → 恢复
    setHomeAnimationsRunning(visible);
  } else {
    el.style.display = visible ? "block" : "none";
    // 画布自己的背景点阵同理：离开画布就别再空转
    const g = bgGrid as (HTMLCanvasElement & Pausable) | null;
    if (g) {
      if (visible) g.__resume?.();
      else g.__pause?.();
    }
    // 显示画布时清掉任何残留定位，保证它铺满 #mori-main。
    // 侧栏开合会让 main 的 left 变化，画布必须始终 inset:0 跟随。
    if (visible) {
      el.style.transform = "";
      el.style.translate = "";
      el.style.left = "";
      el.style.top = "";
      el.style.width = "";
      el.style.height = "";
    }
  }
}

/**
 * 同步首页胶囊导航的高亮与指示圆点，让它始终和当前视图一致。
 * 必须在进入方可见且尚未加 transform 时调用，否则量到的矩形是错的。
 */
function syncNavHighlight(kind: "home" | "space"): void {
  const nav = document.querySelector<HTMLElement>(".pill-nav");
  const dot = nav?.querySelector<HTMLElement>(".pill-nav-dot") ?? null;
  const buttons = Array.from(
    document.querySelectorAll<HTMLElement>("[data-home-nav]"),
  );
  buttons.forEach((b) =>
    b.classList.toggle("is-active", b.dataset.homeNav === kind),
  );
  const active = buttons.find((b) => b.dataset.homeNav === kind) ?? null;
  if (!nav || !dot || !active) return;
  const navRect = nav.getBoundingClientRect();
  const itemRect = active.getBoundingClientRect();
  const x = itemRect.left - navRect.left + itemRect.width / 2;
  const y = itemRect.bottom - navRect.top - 5;
  dot.style.transform = `translate(${x - 2.5}px, ${y - 2.5}px)`;
  nav.classList.add("has-dot");
}

/** 首次进入画布时才创建实例（懒加载，不影响首页性能） */
function ensureEngine(): CanvasEngine | null {
  if (engine) return engine;
  const host = document.getElementById("mori-canvas-mount");
  if (!host) return null;
  /*
   * 界面缩放必须在 loadSnapshot **之前**初始化 ——
   * loadSnapshot 会读 uiScale() 把存档尺寸换算到当前窗口比例，
   * 晚初始化的话换算基准是错的（卡片会偏小/偏大一圈）。
   */
  initUiScale();
  store = new CanvasStore();

  // 恢复上次保存的画布；没有存档时才创建初始卡片
  const saved = loadCanvas();
  if (saved) {
    store.loadSnapshot(saved);
  } else {
    store.batch(() => {
      store!.addNode("image", { x: 0, y: 0 });
      store!.clearSelection();
    });
  }

  engine = new CanvasEngine({ host, store });

  // 启动 Agent 操控画布的文件桥（读命令 / 写快照）
  // generate 要真正出图、focus 要把视角带到新卡片，所以两个回调都传进去
  startCanvasBridge(store, {
    generate: (nodeId, prompt, opts) =>
      engine?.generateForAgent(nodeId, prompt, opts) ??
      Promise.resolve({ ok: false, error: "画布引擎未就绪" }),
    focus: (nodeId) => engine?.focusOnNode(nodeId) ?? false,
  });

  // 自动保存：任何变更节流写盘，切页/关闭前兜底保存
  autosave = bindAutoSave(store);
  /*
   * 绑定后立即落盘一次。
   * loadSnapshot 里清洗过的坏坐标/相机（1e171 那种历史脏数据）只改了内存，
   * 而 autosave 是在 loadSnapshot 之后才绑定的，之前那次 commit 没人订阅、
   * 存档不会被更新。这里主动 flush，把干净数据写回，否则下次刷新又读到坏值。
   */
  autosave.flush();

  // 与主页同款背景：弹簧点阵（鼠标推开 + 弹回 + 彩色），铺在视口最底层
  const viewport = host.querySelector<HTMLElement>(".canvas-viewport");
  if (viewport) {
    const grid = document.createElement("canvas");
    grid.className = "canvas-bg-dotgrid";
    viewport.prepend(grid);
    bgGrid = grid;
    /*
     * 用原版弹簧点阵（dotgrid-spring）：点被鼠标推开、离开后弹回、位移点有蓝青紫渐变。
     * 传 worldCamera 让点阵当作「世界网格」跟着相机缩放/平移（缩放很小时间距自动放大，
     * 点数封顶防爆炸）。
     */
    initDotGrid(grid, {
      ripple: true,
      worldCamera: () => (store ? store.camera : { x: 0, y: 0, scale: 1 }),
    });
    // 相机变化时让点阵重建网格（由 CanvasEngine.updateBgGrid 调用）
    (viewport as unknown as { __refreshBgGrid?: () => void }).__refreshBgGrid = () =>
      (grid as HTMLCanvasElement & { __refresh?: () => void }).__refresh?.();
    // 生成期间暂停点阵（省掉生成时点阵的 CPU/GPU 占用，避免和出图抢主线程）
    (viewport as unknown as { __pauseBgGrid?: () => void }).__pauseBgGrid = () =>
      (grid as HTMLCanvasElement & { __pause?: () => void }).__pause?.();
    (viewport as unknown as { __resumeBgGrid?: () => void }).__resumeBgGrid = () => {
      const g = grid as HTMLCanvasElement & { __resume?: () => void; __refresh?: () => void };
      g.__resume?.();
      // 生成期间相机可能变了，恢复后重建一次网格对齐
      g.__refresh?.();
    };
  }


  return engine;
}

/**
 * 视图切换动画：
 *   旧视图  REST → EXIT_TO（缩小 + 右移 + 淡出）
 *   新视图  ENTER_FROM → REST（从右 + 平滑放大到 1 + 淡入）
 * 位移与缩放都单调到位，不过冲、不放大超过 1，避免边缘冲出容器。
 * 两条轨道同时跑；结束后才真正隐藏旧视图并清理所有 inline 样式。
 */
async function switchView(to: ViewName): Promise<void> {
  if (transitioning || to === currentView) return;
  const from = currentView;
  const fromEl = viewEl(from);
  const toEl = viewEl(to);
  if (!fromEl || !toEl) return;

  transitioning = true;

  // 先切换界面标识与侧栏宽度，让侧栏收窄(0.52s)与画布转场(0.68s)同步进行。
  // 进入画布也恢复默认触边行为（不强制展开）：侧栏收起，鼠标贴左边才滑出。
  document.body.dataset.surface = to;
  window.dispatchEvent(new CustomEvent("mori:restore-sidebar"));
  playSidebarSwap(to === "canvas" ? "in" : "out");

  // 进入方先可见（尚未加 transform），此时量导航矩形最准确
  setVisible(to, true);
  syncNavHighlight(to === "canvas" ? "space" : "home");
  if (to === "canvas") ensureEngine();

  // 层级与硬件加速
  toEl.style.zIndex = "30";
  fromEl.style.zIndex = "20";
  for (const el of [toEl, fromEl]) {
    el.style.willChange = "transform, opacity";
    el.style.opacity = "1";
  }

  /*
   * 推屏方向必须按「进入子页面 / 返回主页面」区分 ——
   *   进入子页面（home → canvas）：新页面从右侧推入（向左移动），
   *                               旧页面同时向左让开并淡出。
   *   返回主页面（canvas → home）：当前页面向右推出（向右移动），
   *                               主页面从左侧回位并淡入。
   *
   * 之前不区分方向，一律「新页面从右推入」，导致回首页时也是向左动，
   * 和用户要求的「子页面向左、回主页向右」正好相反。
   */
  const goingDeeper = to === "canvas";

  const enterMove = toEl.animate(
    goingDeeper
      ? [
          { transform: "translateX(100%)", filter: `blur(${MOTION_BLUR})` },
          { transform: "translateX(0)", filter: "blur(0px)" },
        ]
      : [
          {
            transform: "translateX(-34%)",
            opacity: 0,
            filter: `blur(${MOTION_BLUR})`,
          },
          { transform: "translateX(0)", opacity: 1, filter: "blur(0px)" },
        ],
    { duration: DURATION, easing: MOVE_EASING, fill: "both" },
  );
  const exitMove = fromEl.animate(
    goingDeeper
      ? [
          { transform: "translateX(0)", opacity: 1, filter: "blur(0px)" },
          {
            transform: "translateX(-34%)",
            opacity: 0,
            filter: `blur(${MOTION_BLUR})`,
          },
        ]
      : [
          { transform: "translateX(0)", filter: "blur(0px)" },
          { transform: "translateX(100%)", filter: `blur(${MOTION_BLUR})` },
        ],
    { duration: DURATION, easing: MOVE_EASING, fill: "both" },
  );

  const anims = [enterMove, exitMove];
  try {
    await Promise.all(anims.map((a) => a.finished));
  } catch {
    /* 被中断时也走收尾，保证状态干净 */
  }

  // 收尾：先隐藏旧视图，再取消动画（顺序反了会闪一帧回原位）
  try {
    setVisible(from, false);
    anims.forEach((a) => a.cancel());
    for (const el of [fromEl, toEl]) {
      el.style.zIndex = "";
      el.style.willChange = "";
      el.style.transform = "";
      el.style.scale = "";
      el.style.opacity = "";
      // 彻底清掉 Web Animations 留下的 fill 效果：
      // cancel() 在某些时序下不释放 composite 的 transform，
      // 导致画布 mount 停在转场中间位置（x 偏移）不回位。
      el.getAnimations().forEach((a) => a.cancel());
    }
    currentView = to;
  } finally {
    /*
     * 无论收尾是否抛错，都必须复位 transitioning。
     * 之前它放在最后一行：只要上面任何一步抛异常（getAnimations 不可用等），
     * transitioning 就永久为 true —— 之后所有切换都被守卫吞掉，
     * 表现就是「点按钮右边窗口完全没反应」（用户反馈）。
     */
    transitioning = false;
  }
}

/**
 * 显示画布视图（供 home.ts 调用）。
 *
 * 用户要求删掉「正在加载画布」的全屏过场遮罩 —— 进画布直接切换，
 * 不再有任何盖在界面上的加载动画。
 * 图片解码仍会在后台等（prepareCanvasEnter），只是不再挡界面。
 */
export function showCanvasView(): void {
  void switchView("canvas")
    .then(async () => {
      // 重建卡片内容并等待图片加载完成（最多 4s 兜底）。
      // 不遮挡界面：卡片自己会在解码完成后淡入。
      await engine?.prepareCanvasEnter();
    })
    .catch((err) => {
      console.warn("[canvas] 进入画布时出错:", err);
    });
}

/** 显示首页视图（供 shell.ts 调用） */
export function showHomeView(): void {
  // 离开画布前立即落盘一次，避免丢失最后一次改动
  autosave?.flush();
  void switchView("home");
}

// 默认在首页：画布挂载点先隐藏
const initialMount = document.getElementById("mori-canvas-mount");
if (initialMount) initialMount.style.display = "none";
document.body.dataset.surface = "home";

/** 暴露 store 供将来接入项目持久化 */
export function getCanvasStore(): CanvasStore | null {
  return store;
}

/* ==================== 内置 PhotoCraft 桥接 ==================== */

/**
 * 取「当前选中卡片的图片路径」，供内置编辑器导入。
 * 引擎可能还没创建（在首页时）——那就返回 null，编辑器只是空白打开。
 */
export function getSelectedImagePath(): string | null {
  const s = store;
  if (!s) return null;
  const sel = s.selection?.[0];
  const node = sel
    ? s.nodes.find((n) => n.id === sel)
    : s.nodes.find((n) => n.kind === "image" && n.srcPath);
  return node?.srcPath ?? null;
}

/**
 * 把编辑器导出的图片回填成画布新卡。
 * 会先确保画布已创建（首页点开编辑器时也能用），再走引擎的建卡逻辑。
 */
export async function importImageToCanvas(dataUrl: string): Promise<void> {
  const eng = ensureEngine();
  if (!eng) return;
  await eng.importPhotoCraftResult(dataUrl);
}

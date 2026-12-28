/**
 * 无限画布内核 · 渲染与交互引擎
 *
 * 不依赖任何框架：一个宿主元素 + 一个 store，自己管 DOM。
 * 渲染结构：
 *   host
 *     └─ .canvas-viewport   (接收所有指针/滚轮事件)
 *          ├─ svg.canvas-edges      (连线层，跟随相机变换)
 *          ├─ div.canvas-world      (节点层，跟随相机 transform)
 *          │    └─ div.canvas-node ...
 *          └─ div.canvas-marquee    (框选矩形，屏幕坐标)
 *
 * 交互约定：
 *   · 空白处左键拖拽        → 平移相机
 *   · Shift + 左键拖拽空白   → 框选节点
 *   · 滚轮                  → 以光标为锚点缩放
 *   · 拖拽节点              → 移动（可多选一起移动）
 *   · 从右侧端口拖出         → 连线，落到目标节点即建立连接
 *   · 点击节点              → 选中（Shift 加选）
 *   · Delete / Backspace    → 删除选中
 */

import {
  adaptiveFocusScale,
  cameraCenteringOn,
  easeOutBackSoft,
  edgePath,
  edgeMidpoint,
  hitNode,
  hitPort,
  inAnchorOf,
  inPortOf,
  nodeCenter,
  outAnchorOf,
  outPortOf,
  rectFromPoints,
  screenToWorld,
} from "./geometry";
import {
  createProductionCard,
  dropMediaCache,
  assetUrlOf,
  loadMediaDataUrl,
  loadMediaAsDataUri,
  refreshCardMedia,
  loraCatalogCache,
  setLoraCatalog,
  setEnteredMarker,
  setMediaReloadHandler,
  setMediaSizeHandler,
  updateProductionCard,
  refreshQyinGlass,
} from "./production-card";
import { initUiScale, uiScale } from "../ui-scale";
import { disposeViewer } from "./model3d-viewer";
import { disposeSharpViewer, setSharpViewerPaused } from "./sharp-viewer";
import { ContextMenu } from "./context-menu";
import { NodeMenu, type NodeMenuAction } from "./node-menu";
import { MarqueeActionBar } from "./marquee-actions";
import { Minimap } from "./minimap";
import { LoraPicker } from "./lora-picker";
import { playDoneSound } from "./sound";

import { PromptPanel } from "./prompt-panel";
import type { ReferenceImage } from "./prompt-panel";
import { AngleEditor } from "./angle-editor";
import { OutpaintEditor } from "./outpaint-editor";
import { InpaintEditor, makeMaskBlob, type InpaintRegion } from "./inpaint-editor";
import { FramePicker } from "./frame-picker";
import { CanvasStore } from "./store";
import type { Camera, CanvasNode, GenerationParams, NodeKind, Point, Quality, Ratio, AreaRegion } from "./types";
import { defaultGenerationParams } from "./types";
import { MODEL3D_QUALITIES, type Model3DQuality } from "./types";
import { invoke } from "@tauri-apps/api/core";
import {
  dataUrlToBlob,
  editImages,
  generate3D,
  generateSharp3D,
  generateImages,
  listModels,
  listAllModels,
  listStyleLoras,
  FALLBACK_IMAGE_MODELS,
  sizeForRatio,
  upscaleImage,
  generateDepthMap,
} from "./generation-api";
import { generateAreaImage } from "./area-generate";
import { getCurrentWebview } from "@tauri-apps/api/webview";

/** 卡片与下方提示词面板之间的固定间距（px） */
const PANEL_GAP = 20;

type DragMode =
  | { kind: "none" }
  | {
      kind: "pan";
      startScreen: Point;
      startCameraX: number;
      startCameraY: number;
      /** 是否发生了实质位移（用于区分「单击空白」与「平移」） */
      moved?: boolean;
    }
  | { kind: "marquee"; startScreen: Point }
  | {
      kind: "node";
      nodeId: string;
      startScreen: Point;
      /** 拖拽开始时每个选中节点的原始世界坐标 */
      origins: Map<string, Point>;
      /** 是否发生了实质位移（用于区分点击与拖拽） */
      moved: boolean;
    }
  | { kind: "connect"; from: string; cursor: Point; target: string | null };

export interface CanvasEngineOptions {
  host: HTMLElement;
  store: CanvasStore;
}

export class CanvasEngine {
  readonly host: HTMLElement;
  readonly store: CanvasStore;

  private viewport: HTMLDivElement;
  /** 上一次同步给背景点阵的相机：只有相机真的变了才重建点阵网格 */
  private lastBgCam: { x: number; y: number; scale: number } | null = null;
  private edgeLayer: SVGSVGElement;
  private world: HTMLDivElement;
  private marquee: HTMLDivElement;
  /** 拖拽吸附对齐参考线（挂在 edgeLayer，随相机变换，世界坐标） */
  private alignGuides: SVGGElement;
  /** 连线中点的删除按钮（挂 host，屏幕坐标） */
  private edgeDeleteBtn: HTMLButtonElement;
  /** 每条可见连线的中点（世界坐标）→ edgeId，供鼠标靠近检测 */
  private edgeMidpoints: Array<{ id: string; x: number; y: number }> = [];
  /** 当前删除按钮对应正在悬停的 edgeId */
  private hoveredEdgeId: string | null = null;
  /** 刚建立的连线 id（播放一次出现动画后移除） */
  private newEdgeIds = new Set<string>();
  /** 框选后浮在框上沿的操作条（编组 / 模型生成） */
  private marqueeActions: MarqueeActionBar;
  /** 工具条对应的框原点（host 相对屏幕坐标）+ 拖拽起点屏幕坐标。
   *  拖多选卡片时按位移让工具条跟随（见 onPointerMove 的 node 分支）。 */
  private marqueeOrigin: {
    rect: { x: number; y: number; width: number; height: number };
    dragStart: Point;
  } | null = null;
  private drag: DragMode = { kind: "none" };

  /** 各节点加号当前的实际位置（世界坐标，2D 自由跟随鼠标） */
  private portPos = new Map<string, { in?: Point; out?: Point }>();
  /** 各节点加号 DOM 引用（避免每帧重建，做出现/消失动画） */
  private portEls = new Map<string, { in?: HTMLElement; out?: HTMLElement }>();
  /** 各节点卡片 DOM 引用：增量渲染，避免每帧重建整层 */
  private cardEls = new Map<string, HTMLElement>();
  /** 点击卡片后出现的提示词面板 */
  private panel: PromptPanel;
  /** 角度微调面板（媒体卡工具栏立方体按钮） */
  private angleEditor: AngleEditor;
  /** 扩图面板（媒体卡工具栏扩图按钮） */
  private outpaintEditor: OutpaintEditor;
  /** 精准修改（局部重绘）框选编辑器 */
  private inpaintEditor!: InpaintEditor;
  /** 正在做精准修改的源卡 id */
  private inpaintSourceId: string | null = null;
  /** 精准修改的当前选区列表（可连续框选多个） */
  private inpaintRegions: InpaintRegion[] = [];
  /** 进入精准修改前的相机（退出时还原） */
  private inpaintCameraBefore: Camera | null = null;
  /**
   * 精准修改的双态：
   *   · "card"  → 卡片态：镜头对准卡片居中放大，输入框缩成一小条
   *   · "input" → 输入态：卡片缩小、镜头移到输入框，输入框放大
   */
  private inpaintMode: "card" | "input" = "card";
  /** 扩图来源卡片 id */
  private outpaintSourceId: string | null = null;
  /** 打开角度面板的来源卡片（关闭后用于恢复输入框） */
  private angleSourceId: string | null = null;
  /** 角度面板的相机后拉动画是否进行中（防止重复触发） */
  private angleOpening = false;
  /** 当前面板正在编辑的节点 id */
  private activeNodeId: string | null = null;
  /** 被点选的节点：两侧连线加号常显（不随鼠标出现/消失） */
  private pinnedNodeId: string | null = null;
  /** 生成请求回调（外部接入生成后端） */
  onGenerate: ((params: GenerationParams) => void) | null = null;
  /** 画布右键菜单 */
  private menu: ContextMenu;
  /** 卡片右键菜单：删除 / 下载 */
  private nodeMenu: NodeMenu;
  /** 视频「选取静帧」面板 */
  private framePicker: FramePicker;
  /** 右键选中的世界坐标（菜单项点击时在此处新建节点） */
  private pendingSpawn: Point | null = null;
  /** 每个节点上次渲染的几何：用于让面板在尺寸过渡期间平滑跟随卡片底边 */
  private lastGeom = new Map<string, { x: number; y: number; w: number; h: number }>();

  private unsub: () => void;
  private onKeyDown: (e: KeyboardEvent) => void;
  private onDblClick: (e: MouseEvent) => void;
  /** 高清设置卡下拉框的 change 监听 */
  /** LoRA 选择浮层 */
  private loraPicker!: LoraPicker;
  /**
   * 模型下拉的本地清单：**始终有内容**（先用静态兜底，拿到网关真实列表后覆盖）。
   * 后端没启动时也能看到并选择模型，点生成时才去拉起后端。
   */
  private modelCache: Array<{ id: string; label: string; available: boolean }> =
    FALLBACK_IMAGE_MODELS.map((m) => ({ id: m.id, label: m.label, available: true }));
  /** 当前正在编辑 LoRA 的节点 id */
  private loraPickerNodeId = "";
  
  private boundPointerMove!: (e: PointerEvent) => void;
  private boundPointerUp!: (e: PointerEvent) => void;
  /** HTML5 拖拽期间没有 pointerup，用它兜底清拖拽状态 */
  private boundPointerCancel!: () => void;
  private boundDragEnd!: () => void;
  /** 相机居中动画的 rAF 句柄 */
  private centerRaf = 0;
  /** 上一次给液态玻璃组件做重测时的相机缩放（缩放停止后重测） */
  private lastQyinScale = 1;
  private qyinRefreshTimer = 0;
  /** 高斯卡「生成」的点击去重（pointerdown 与 click 双路触发） */
  private hdLastTrigger = new Map<string, number>();
  /** 加号跟随的 rAF 合并句柄 + 最近的指针位置 */
  private hoverRaf = 0;
  private hoverScreen: Point | null = null;
  /** 滚轮缩放的 rAF 合并：累计因子 + 锚点 */
  private zoomRaf = 0;
  private pendingZoom = 1;
  private zoomAnchor: Point | null = null;
  /** 按住空格 = 平移模式（空白处默认是框选） */
  private spaceDown = false;
  /** 右下角小地图（画布缩略 + 视口框，可点/拖导航） */
  private minimap!: Minimap;
  /**
   * 观察视口元素实际尺寸（含 CSS 过渡期间）。
   * 小地图的尺寸要跟着它走，只靠 window resize 会读到过渡中间值。
   */
  private viewportResizeObserver: ResizeObserver | null = null;
  private onKeyUp!: (e: KeyboardEvent) => void;

  constructor(opts: CanvasEngineOptions) {
    this.host = opts.host;
    this.store = opts.store;

    this.viewport = document.createElement("div");
    this.viewport.className = "canvas-viewport";

    this.edgeLayer = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    this.edgeLayer.classList.add("canvas-edges");

    this.world = document.createElement("div");
    this.world.className = "canvas-world";

    this.marquee = document.createElement("div");
    this.marquee.className = "canvas-marquee";

    // 拖拽吸附对齐线：挂 edgeLayer（世界坐标、随相机），默认空
    this.alignGuides = document.createElementNS("http://www.w3.org/2000/svg", "g");
    this.alignGuides.classList.add("canvas-align-guides");

    this.viewport.append(this.edgeLayer, this.world, this.marquee);
    this.edgeLayer.appendChild(this.alignGuides);
    this.host.appendChild(this.viewport);

    /*
     * 右下角小地图：点/拖它就把相机移到对应位置。
     * 挂在 host 上（不受相机变换影响）。
     */
    this.minimap = new Minimap(this.host, {
      onNavigate: (worldX, worldY) => {
        const rect = this.viewport.getBoundingClientRect();
        const { camera } = this.store;
        this.applyCameraOnly({
          x: rect.width / 2 - worldX * camera.scale,
          y: rect.height / 2 - worldY * camera.scale,
          scale: camera.scale,
        });
      },
      /*
       * 复位按钮：回到默认视图 —— scale=1，相机对准所有内容的中心。
       * 空画布就回到世界原点。用动画过渡，避免瞬间跳变。
       */
      onReset: () => {
        const nodes = this.store.nodes;
        const rect = this.viewport.getBoundingClientRect();
        let cx = 0;
        let cy = 0;
        if (nodes.length) {
          let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
          for (const n of nodes) {
            x0 = Math.min(x0, n.x);
            y0 = Math.min(y0, n.y);
            x1 = Math.max(x1, n.x + n.width);
            y1 = Math.max(y1, n.y + n.height);
          }
          cx = (x0 + x1) / 2;
          cy = (y0 + y1) / 2;
        }
        this.panel.hide();
        this.animateCameraTo({
          x: rect.width / 2 - cx,
          y: rect.height / 2 - cy,
          scale: 1,
        });
      },
    });

    // 框选操作条：挂在 host（屏幕坐标），框选结束时浮在框上沿
    this.marqueeActions = new MarqueeActionBar(this.host);

    /*
     * 连线中点的圆圈按钮（挂 host，屏幕坐标）：
     *   · 常态：一个很小的圆点，轻轻呼吸（告诉用户这里能操作）
     *   · 鼠标靠近：圆圈展开变大，露出 × 图标
     *   · 点击：删除这条连线
     */
    this.edgeDeleteBtn = document.createElement("button");
    this.edgeDeleteBtn.type = "button";
    this.edgeDeleteBtn.className = "canvas-edge-dot";
    this.edgeDeleteBtn.setAttribute("aria-label", "删除连线");
    this.edgeDeleteBtn.innerHTML = `<span class="canvas-edge-dot-x">×</span>`;
    // 用 is-off class 控制显隐（不用 hidden 属性），初始隐藏
    this.edgeDeleteBtn.classList.add("is-off");
    this.edgeDeleteBtn.addEventListener("pointerdown", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (this.hoveredEdgeId) {
        this.store.removeEdge(this.hoveredEdgeId);
        this.hoveredEdgeId = null;
        this.edgeDeleteBtn.classList.remove("is-active");
        this.edgeDeleteBtn.classList.add("is-off");
      }
    });
    this.host.appendChild(this.edgeDeleteBtn);

    // 提示词面板：挂在 host（不受相机变换影响），默认隐藏
    // 面板的读写都落到"当前选中节点"的参数上
    this.panel = new PromptPanel(this.host, {
      onChange: (patch) => {
        const id = this.activeNodeId;
        if (!id) return;
        /*
         * 比例变化：尺寸插值由 store.animateSize 负责（底边 + 水平中心锁定）。
         *
         * 关键：插值期间必须关掉卡片 left/top 的 CSS 过渡（.no-anim）。
         * .pcard 默认带 `left/top 0.5s cubic-bezier(.34,1.42,.64,1)` 的回弹过渡，
         * 而插值每帧都在改 left/top —— 过渡会滞后追赶，表现就是
         * 「切比例瞬间卡片先抖一下（甚至反向弹），然后才开始变形」。
         * 插值走完再把过渡恢复，让堆叠展开/收回的滑动效果不受影响。
         */
        if (patch.ratio) {
          const el = this.cardEls.get(id);
          el?.classList.add("no-anim");
          window.setTimeout(() => el?.classList.remove("no-anim"), 320);
        }
        this.store.updateParams(id, patch);
        if (patch.ratio) this.startPanelFollow();
      },
      onSend: (params) => {
        /*
         * 精准修改模式：有选区 + 源卡时，这次「发送」= 对**所有选区**做局部重绘，
         * 而不是整张重新生成。提示词就用原版输入框里刚写的。
         */
        const inpaintId = this.inpaintSourceId;
        const regions = this.inpaintRegions;
        if (inpaintId && regions.length) {
          const prompt = params.prompt.trim();
          if (!prompt) {
            this.panel.setBusy(false, "请先写这块要改成什么");
            window.setTimeout(() => {
              if (!this.hasGenerating) this.panel.setBusy(false);
            }, 2200);
            return;
          }
          // 收尾：退出专注模式、关掉框选层
          this.exitInpaintFocus();
          this.inpaintEditor.hide();
          this.inpaintSourceId = null;
          this.inpaintRegions = [];
          /*
           * 提示词按「@选区N」切分：
           *   · 有 @选区N 的 → 该选区用自己的内容
           *   · 没有 @ 的（整图描述）→ 所有选区共用
           */
          const parsed = this.panel.parseInpaintPrompts(params.prompt);
          void this.runInpaint(inpaintId, regions, prompt, parsed);
          return;
        }
        void this.handleGenerate(params);
      },
      onFocusInput: () => {
        // 只有精准修改模式才切到「输入态」（卡片缩小、镜头移到输入框）
        if (this.inpaintSourceId && this.inpaintRegions.length) {
          if (this.inpaintMode !== "input") {
            this.inpaintMode = "input";
            this.enterInpaintFocus();
          }
        }
      },
      onQualityChange: (quality) => {
        const id = this.activeNodeId;
        if (!id) return;
        const node = this.store.nodes.find((n) => n.id === id);
        if (!node?.model3d && node?.kind !== "model3d") return;
        this.store.setNode3D(id, {
          glbPath: node.model3d?.glbPath ?? "",
          previewPath: node.model3d?.previewPath,
          stats: node.model3d?.stats,
          quality,
        });
      },
      onAreaAdd: () => {
        const id = this.activeNodeId;
        if (!id) return;
        const node = this.store.nodes.find((n) => n.id === id);
        if (!node || node.kind !== "area") return;
        this.addAreaToNode(node);
      },
      onAreaDelete: (areaId) => {
        const id = this.activeNodeId;
        if (!id) return;
        this.store.removeArea(id, areaId);
        // 删除后刷新面板上的区域条
        const node = this.store.nodes.find((n) => n.id === id);
        if (node) this.panel.bindAreas(node.areas ?? []);
      },
      onAreaToggleRegions: () => {
        const id = this.activeNodeId;
        if (!id) return;
        const node = this.store.nodes.find((n) => n.id === id);
        if (!node) return;
        this.store.setNodeHideRegions(id, !node.hideRegions);
        this.panel.setRegionsHidden(!node.hideRegions);
      },
    });

    /*
     * 面板一创建就灌入模型清单：后端不在线也照样显示，
     * 点生成时才由 ensureGateway() 自动拉起后端。
     */
    this.panel.setModels(this.modelCache);

    // 角度微调面板（点媒体卡工具栏的立方体按钮打开）
    this.angleEditor = new AngleEditor(this.host);
    this.angleEditor.setGenerateHandler((r) => {
      const id = this.angleSourceId;
      if (!id) return;
      const node = this.store.nodes.find((n) => n.id === id);
      if (!node) return;
      // 用该卡片现有参数 + 面板里的提示词，允许媒体节点直接出图
      const params: GenerationParams = {
        ...(node.params ?? defaultGenerationParams()),
        prompt: r.prompt,
      };
      void this.handleGenerate(params, { nodeId: id, allowMedia: true });
    });

    // 扩图面板
    this.outpaintEditor = new OutpaintEditor(this.host);
    this.outpaintEditor.setGenerateHandler((r) => {
      const id = this.outpaintSourceId;
      if (!id) return;
      const node = this.store.nodes.find((n) => n.id === id);
      if (!node) return;
      // 比例用面板选的（orig 则沿用卡片参数），带提示词走图生图
      const ratio = r.ratio === "orig" ? (node.params?.ratio ?? "1:1") : r.ratio;
      const params: GenerationParams = {
        ...(node.params ?? defaultGenerationParams()),
        prompt: r.prompt,
        ratio: ratio as GenerationParams["ratio"],
        quality: r.resolution as GenerationParams["quality"],
      };
      this.outpaintEditor.hide();
      void this.handleGenerate(params, { nodeId: id, allowMedia: true });
    });

    /*
     * 精准修改（局部重绘）编辑器：
     * 点工具栏「精准修改」→ 卡片放大 + 图上框选 → **用画布原版输入框**
     * 填写「这块改成什么」→ 点发送走 ComfyUI 的 qwen inpaint 工作流。
     */
    this.inpaintEditor = new InpaintEditor(this.host, {
      onRegionsChange: (regions) => {
        this.inpaintRegions = regions;
        // 框好区域后，把原版输入框切到「区域重绘」提示状态
        this.syncInpaintPanel();
      },
      onCancel: () => {
        this.exitInpaintFocus();
        this.inpaintSourceId = null;
        this.inpaintRegions = [];
      },
      onFocusInput: () => {
        this.enterInpaintFocus();
      },
    });

    this.bindEvents();
    // 用 rAF 合并同一帧内的多次 commit → 只重绘一次（批量操作时明显更顺）
    this.unsub = this.store.subscribe(() => this.scheduleRender());

    // 卡片入场动画播完后回写标记，避免重绘时重播
    setEnteredMarker((id) => this.store.markEntered(id));
    // 媒体（图片/视频）读完后按原始比例自适应卡片大小
    setMediaSizeHandler((id, w, h) => this.store.applyMediaNaturalSize(id, w, h));
    // 图片解码失败 → 立即重绘该卡片（缓存已在 production-card 里丢弃，会重新读盘）
    setMediaReloadHandler((id) => {
      const node = this.store.nodes.find((n) => n.id === id);
      const el = this.cardEls.get(id);
      if (node && el) refreshCardMedia(el, node);
    });

    // 右键菜单：在空白处右键弹出，可新建 文本/绘画/视频
    this.menu = new ContextMenu(this.host, (kind) => {
      const at = this.pendingSpawn;
      this.pendingSpawn = null;
      if (!at) return;
      const id = this.store.addNode(kind, at);
      this.store.clearSelection();
      this.store.select(id, false);
    });

    // 卡片右键菜单：删除 / 下载
    this.nodeMenu = new NodeMenu(this.host, (action, id) => {
      void this.handleNodeMenu(action, id);
    });

    // 订阅 Tauri 原生文件拖放（图片/视频）
    void this.bindTauriDrop();
    // 页面内拖放（工作区 → 画布）
    this.bindHtml5Drop();
    /*
     * 窗口尺寸变化 → 整体等比缩放（卡片 + 相机）。
     * 用户把窗口拉大后，卡片占屏比例会变小、显得很小；
     * 这里按 uiScale 的比例同步放大已有卡片，保持观感。
     */
    initUiScale((next, prev) => {
      const r = prev > 0 ? next / prev : 1;
      const vr = this.viewport.getBoundingClientRect();
      this.store.scaleWorld(r, vr.width, vr.height);
      this.render();
    });

    this.onKeyDown = (e) => {
      // 空格 = 临时切换为平移模式（否则空白处拖动是框选）
      if (e.code === "Space" || e.key === " ") {
        this.spaceDown = true;
        if (this.viewport.contains(e.target as Node) || e.target === document.body) {
          e.preventDefault();
        }
        return;
      }
      if (e.key !== "Delete" && e.key !== "Backspace") return;
      // 焦点在输入框/文本域/可编辑元素里时，不当成"删除卡片"
      // （否则在提示词输入框里按退格键会直接删掉卡片）
      const t = e.target as HTMLElement | null;
      if (t) {
        const tag = t.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || t.isContentEditable) return;
      }
      // 若删掉的是当前正在编辑的节点，收起面板
      if (this.activeNodeId && this.store.selection.includes(this.activeNodeId)) {
        this.panel.hide();
        this.activeNodeId = null;
      }
      // 删掉的是被点选的卡片 → 一并清掉常显加号
      if (this.pinnedNodeId && this.store.selection.includes(this.pinnedNodeId)) {
        this.pinnedNodeId = null;
      }
      this.store.removeSelected();
      // 删除后框选工具条必须一起消失（否则选中项没了，工具条还悬在空中）
      this.marqueeActions.hide();
      this.marqueeOrigin = null;
      this.syncPinnedPorts();
    };
    window.addEventListener("keydown", this.onKeyDown);

    // 松开空格 → 退出平移模式
    this.onKeyUp = (e) => {
      if (e.code === "Space" || e.key === " ") this.spaceDown = false;
    };
    window.addEventListener("keyup", this.onKeyUp);
    // 失焦时也清掉，避免卡在平移模式
    window.addEventListener("blur", () => {
      this.spaceDown = false;
    });

    this.onDblClick = (e) => {
      const card = (e.target as HTMLElement).closest<HTMLElement>(".pcard");
      if ((e.target as HTMLElement).closest(".canvas-node")) return;
      const screen = this.toLocal(e);
      const world = screenToWorld(this.store.camera, screen);
      this.store.addNode("text", world);
    };
    this.viewport.addEventListener("dblclick", this.onDblClick);

    /*
     * 高清设置卡：模型下拉与预设滑杆都是自绘组件，选中后由卡片派发事件。
     * （原生 <select> 的浅灰系统菜单无法定制，已彻底删除。）
     */
    this.host.addEventListener("mori:hd-model", (e) => {
      const detail = (e as CustomEvent<{ nodeId: string; model: string }>).detail;
      if (!detail?.nodeId || !detail.model) return;
      const node = this.store.nodes.find((n) => n.id === detail.nodeId);
      if (!node?.hd) return;
      this.store.setHD(detail.nodeId, { ...node.hd, model: detail.model });
    });
    this.host.addEventListener("mori:hd-preset", (e) => {
      const detail = (e as CustomEvent<{ nodeId: string; preset: "1K" | "2K" | "4K" }>).detail;
      if (!detail?.nodeId || !detail.preset) return;
      const node = this.store.nodes.find((n) => n.id === detail.nodeId);
      if (!node?.hd) return;
      const { preset } = detail;
      this.store.setHD(detail.nodeId, {
        ...node.hd,
        preset,
        scale: preset === "1K" ? 2 : preset === "2K" ? 4 : 8,
      });
    });
    // 高斯卡的「生成」按钮（卡片自己派发，绕开画布的指针分发链）
    this.host.addEventListener("mori:hd-gen", (e) => {
      const detail = (e as CustomEvent<{ nodeId: string }>).detail;
      if (!detail?.nodeId) return;
      const node = this.store.nodes.find((n) => n.id === detail.nodeId);
      if (!node?.hd) return;
      void this.hdUpscaleFromCard(detail.nodeId, node);
    });
    /*
     * 兜底：document 级点击委托。
     * 画布指针链路太长（pointerdown → 选中 → 拖拽判定 → pointerup），
     * 任何一个分支提前 return 都会让按钮「点了没反应」。
     * 这里直接认 DOM 里的 [data-hd-gen]，无论卡片怎么重建都能接住；
     * 重复触发由 hdUpscaleFromCard 里的 800ms 去重挡掉。
     */
    document.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-hd-gen]");
      if (!btn) return;
      const card = btn.closest<HTMLElement>(".pcard");
      const id = card?.dataset.nodeId;
      if (!id) return;
      const node = this.store.nodes.find((n) => n.id === id);
      if (!node?.hd) return;
      e.preventDefault();
      e.stopPropagation();
      void this.hdUpscaleFromCard(id, node);
    });

    // 视频「选取静帧」面板：点工具栏胶片按钮时打开
    this.framePicker = new FramePicker(this.host);

    /*
     * 图像对比节点：把图片拖进左/右格时，卡片派发这个事件，
     * 引擎负责落盘（如果是 blob/临时文件）并写回节点。
     */
    this.host.addEventListener("mori:compare-drop", (e) => {
      const detail = (e as CustomEvent<{ nodeId: string; side: "before" | "after"; path: string }>)
        .detail;
      if (!detail?.nodeId || !detail.path) return;
      this.store.setCompareSide(detail.nodeId, detail.side, detail.path);
    });

    /*
     * 对比卡「全精度」：图片解码后上报原始像素，把卡片撑到原图大小。
     */
    this.host.addEventListener("mori:compare-natural-size", (e) => {
      const detail = (e as CustomEvent<{ nodeId: string; width: number; height: number }>)
        .detail;
      if (!detail?.nodeId) return;
      this.store.setCompareNaturalSize(detail.nodeId, detail.width, detail.height);
    });

    /*
     * 区域构图卡里的提示词输入：实时写回节点（不重绘，避免打断光标）。
     * 卡片重绘时机由 cardSignature 控制 —— 签名不含 prompt，
     * 所以打字时不会重建卡片。
     */
    /*
     * 区域构图卡的区域内容现在由**输入框里的 @区域N 指定**，
     * 卡片内的小窗口只是占位（只读），所以这里不再监听卡内输入。
     */

    /*
     * LoRA 选择窗口：独立浮层，多选 + 每项独立强度。
     * 打开时传入当前节点已选列表，勾选即时写回画布节点。
     */
    this.loraPicker = new LoraPicker(this.host, {
      onChange: (list) => {
        const id = this.loraPickerNodeId;
        if (!id) return;
        this.store.setLoras(id, list);
      },
    });

    // 从后台/别的视图切回来时，检查一遍图片是否还活着（WebView 可能已丢弃解码结果）
    this.onVisibility = () => {
      if (document.hidden) return;
      window.setTimeout(() => this.verifyRenderedMedia(), 150);
    };
    document.addEventListener("visibilitychange", this.onVisibility);
    this.onWindowFocus = () => {
      window.setTimeout(() => this.verifyRenderedMedia(), 200);
    };
    window.addEventListener("focus", this.onWindowFocus);

    this.render();
    // 预拉风格 LoRA 目录，LoRA 卡片打开时即可直接渲染
    void this.refreshLoraCatalog();
  }

  /** 可见性/窗口焦点回调（销毁时移除） */
  private onVisibility: () => void = () => {};
  private onWindowFocus: () => void = () => {};

  /** 事件坐标 → 相对 viewport 的屏幕坐标 */
  private toLocal(e: { clientX: number; clientY: number }): Point {
    const rect = this.viewport.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  /**
   * 用带轻微回弹的贝塞尔缓动（easeOutBackSoft）把某世界点平滑移到视口中央：
   * 冲过目标一点点再弹回，手感更柔和。
   * 动画期间若用户开始平移/缩放/再次点击，会取消上一段动画避免打架。
   */
  private centerNode(world: Point, duration = 560, onDone?: () => void): void {
    const rect = this.viewport.getBoundingClientRect();
    const start: Camera = { ...this.store.camera };
    // 目标缩放按窗口宽度自适应（最小窗 70%，全屏约 110%，封顶 120%）
    const targetScale = adaptiveFocusScale(window.innerWidth);
    const target = cameraCenteringOn(
      start,
      world,
      { width: rect.width, height: rect.height },
      targetScale,
    );
    // 已在中心附近且缩放一致则不动（直接回调，让面板立即出现）
    if (
      Math.abs(start.x - target.x) < 0.5 &&
      Math.abs(start.y - target.y) < 0.5 &&
      Math.abs(start.scale - target.scale) < 0.01
    ) {
      onDone?.();
      return;
    }

    if (this.centerRaf) cancelAnimationFrame(this.centerRaf);
    const t0 = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - t0) / duration);
      const e = easeOutBackSoft(t);
      // 只更新变换，不重建 DOM
      this.applyCameraOnly({
        x: start.x + (target.x - start.x) * e,
        y: start.y + (target.y - start.y) * e,
        scale: start.scale + (target.scale - start.scale) * e,
      });
      if (t < 1) {
        this.centerRaf = requestAnimationFrame(step);
      } else {
        // 精确落在目标值，避免回弹插值留下极小误差
        this.store.setCamera(target);
        this.centerRaf = 0;
        // 卡片已到位，此时才让面板出现
        onDone?.();
      }
    };
    this.centerRaf = requestAnimationFrame(step);
  }

  /**
   * 删除节点：先播放退场动画（缩放淡出），再真正从 store 移除。
   * 动画期间该卡片仍在 DOM 里，但已禁用指针事件。
   */
  private deleteNode(id: string): void {
    // 删除的是当前正在编辑的节点 → 收起面板并清空引用，
    // 否则节点没了但输入框还留在屏幕上
    if (this.activeNodeId === id) {
      this.panel.hide();
      this.activeNodeId = null;
    }
    // 删掉的是被点选的卡片 → 清掉常显的加号
    if (this.pinnedNodeId === id) {
      this.pinnedNodeId = null;
      this.syncPinnedPorts();
    }
    const el = this.world.querySelector<HTMLElement>(
      `.pcard[data-node-id="${id}"]`,
    );
    if (!el) {
      this.store.removeNode(id);
      return;
    }
    el.classList.add("is-leaving");
    el.style.pointerEvents = "none";
    const anim = el.animate(
      [
        { opacity: 1, transform: "scale(1)" },
        { opacity: 0, transform: "scale(0.82)" },
      ],
      { duration: 200, easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "both" },
    );
    anim.finished
      .then(() => this.store.removeNode(id))
      .catch(() => this.store.removeNode(id));
  }

  /** 面板跟随动画的 rAF 句柄 */
  private followRaf = 0;

  /**
   * 在卡片尺寸过渡期间，用 rAF 逐帧把面板贴到卡片下方，
   * 保持与卡片底边的固定间距。因为相机和卡片底边都不动，
   * 面板实际上不会移动，但逐帧跟随可消除任何中间态跳切。
   */
  private startPanelFollow(): void {
    if (this.followRaf) cancelAnimationFrame(this.followRaf);
    const until = performance.now() + 240; // 略长于尺寸插值的 200ms
    const tick = () => {
      this.repositionPanel();
      if (performance.now() < until) {
        this.followRaf = requestAnimationFrame(tick);
      } else {
        this.followRaf = 0;
      }
    };
    this.followRaf = requestAnimationFrame(tick);
  }

  /** 按卡片当前矩形把面板贴到卡片下方（保持固定间距） */
  private repositionPanel(): void {
    // 角度面板 / 扩图控制条 / 精准修改框选层都占用卡片周边，卡片移动缩放时要跟着走
    if (this.angleEditor?.visible) this.angleEditor.reposition();
    if (this.outpaintEditor?.visible) this.outpaintEditor.reposition();
    if (this.inpaintEditor?.isVisible) this.inpaintEditor.reposition();
    /*
     * 精准修改双态：面板位置由状态决定 ——
     *   · 输入态（inpaint-input）→ 固定在视口底部居中（放大）
     *   · 卡片态（inpaint-card）  → 缩成一小条贴在卡片下方
     * 不能再按卡片矩形统一拉回去，否则两态的位置都会被破坏。
     */
    if (document.body.classList.contains("inpaint-input")) {
      this.placePanelBottom();
      return;
    }
    if (document.body.classList.contains("inpaint-card")) {
      const inpaintId = this.inpaintSourceId;
      const inpaintNode = inpaintId
        ? this.store.nodes.find((n) => n.id === inpaintId)
        : null;
      if (inpaintNode) {
        this.placePanelCompact(inpaintNode);
        return;
      }
    }
    const id = this.activeNodeId;
    if (!id || !this.panel.isVisible()) return;
    const el = this.world.querySelector<HTMLElement>(
      `.pcard[data-node-id="${id}"]`,
    );
    if (!el) return;
    const hostRect = this.host.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    this.placePanelQuiet(
      r.left - hostRect.left,
      r.top - hostRect.top,
      r.width,
      r.height,
    );
  }

  /** 无动画地摆放面板（避免跟随过程中反复触发出现动画） */
  private placePanelQuiet(left: number, top: number, width: number, height: number): void {
    const hostRect = this.host.getBoundingClientRect();
    /*
     * 面板宽度必须和首次摆放时**完全一致**（都要乘 uiScale）。
     * 之前这里漏了 uiScale，用的是裸 PANEL_WIDTH(720)，
     * 而首次摆放用的是 720×uiScale(≈864)——两处宽度不同，
     * left = 卡片中心 - 宽度/2 就会变，面板在切换比例时"跳一下"（用户反馈的 bug）。
     */
    const panelWidth = Math.min(
      Math.round(PromptPanel.PANEL_WIDTH * uiScale()),
      hostRect.width - 32,
    );
    const cardCenterX = left + width / 2;
    // 面板顶边 = 卡片底边 + 固定间距
    const panelTop = top + height + PANEL_GAP;
    this.panel.placeAt(panelWidth, cardCenterX, panelTop);
  }

  /**
   * 打开角度面板前的「后拉居中」：
   *   相机带回弹地把「卡片 + 下方操作台」作为一个整体移到视口中心，
   *   到位之后才让角度面板出现（避免边动边弹，动画合理）。
   */
  private centerForAngleEditor(node: CanvasNode, cardEl: HTMLElement, onDone: () => void): void {
    const rect = this.viewport.getBoundingClientRect();
    // 比常规聚焦再退一点（后拉），给下方操作台留空间
    const targetScale = Math.max(0.5, adaptiveFocusScale(window.innerWidth) * 0.85);
    const start: Camera = { ...this.store.camera };

    const size = this.angleEditor.measureSize();
    const GAP = 20;
    // 组合体高度 = 卡片屏幕高 + 间距 + 操作台高
    const cardScreenH = node.height * targetScale;
    const stackH = cardScreenH + GAP + size.height;
    // 让组合体中点落在视口中心 → 卡片中心需上移 stackH/2 - cardScreenH/2
    const screenCenterY = rect.height / 2 - (stackH / 2 - cardScreenH / 2);

    const probe = cameraCenteringOn(
      start,
      nodeCenter(node),
      { width: rect.width, height: rect.height },
      targetScale,
    );
    const target: Camera = {
      ...probe,
      y: screenCenterY - (node.y + node.height / 2) * targetScale,
    };

    if (this.centerRaf) cancelAnimationFrame(this.centerRaf);
    const t0 = performance.now();
    const duration = 620;
    const step = (now: number) => {
      const t = Math.min(1, (now - t0) / duration);
      const e = easeOutBackSoft(t, 1.1); // 轻微回弹（不过冲太多，避免露底）
      this.applyCameraOnly({
        x: start.x + (target.x - start.x) * e,
        y: start.y + (target.y - start.y) * e,
        scale: start.scale + (target.scale - start.scale) * e,
      });
      if (t < 1) {
        this.centerRaf = requestAnimationFrame(step);
      } else {
        this.store.setCamera(target);
        this.centerRaf = 0;
        // 到位后再弹出面板
        onDone();
      }
    };
    this.centerRaf = requestAnimationFrame(step);
  }

  /**
   * 只更新相机与层变换，不重建节点/连线 DOM。
   * 相机动画期间使用，避免每帧全量重绘导致卡顿。
   */
  private applyCameraOnly(camera: Camera): void {
    this.store.setCameraSilent(camera);
    const transform = `translate(${camera.x}px, ${camera.y}px) scale(${camera.scale})`;
    this.world.style.transform = transform;
    this.edgeLayer.style.transform = transform;
    this.updateBgGrid(camera);
    const vr = this.viewport.getBoundingClientRect();
    this.minimap?.render(this.store.nodes, camera, vr.width, vr.height);

    /*
     * 相机缩放会让卡片的屏幕尺寸变化，但 layout 尺寸没变，
     * 青音液态玻璃组件的 ResizeObserver 不会触发 → 药丸会错位。
     * 缩放停止后统一重测一次（动画期间不刷，避免每帧重排）。
     */
    if (Math.abs(camera.scale - this.lastQyinScale) > 0.002) {
      this.lastQyinScale = camera.scale;
      window.clearTimeout(this.qyinRefreshTimer);
      this.qyinRefreshTimer = window.setTimeout(() => {
        for (const [id, el] of this.cardEls) {
          const n = this.store.nodes.find((x) => x.id === id);
          if (n?.kind === "hd") refreshQyinGlass(el);
        }
      }, 140);
    }
  }

  /** 执行建线动作并标记新增的线，渲染时播放一次「生长」动画 */
  private withNewEdgeAnimation(action: () => void): void {
    const before = new Set(this.store.edges.map((e) => e.id));
    action();
    for (const e of this.store.edges) {
      if (!before.has(e.id)) {
        this.newEdgeIds.add(e.id);
        // 动画播完移除标记（1s 后）
        window.setTimeout(() => this.newEdgeIds.delete(e.id), 1000);
      }
    }
  }

  /** 建连线并播放出现动画 */
  private connectWithAnimation(from: string, to: string): void {
    this.withNewEdgeAnimation(() => this.store.connect(from, to));
  }

  /** 画拖拽吸附参考线（世界坐标，随相机）。传空数组即清除。 */
  private drawAlignGuides(
    lines: Array<{ x1: number; y1: number; x2: number; y2: number }>,
  ): void {
    this.alignGuides.replaceChildren();
    for (const l of lines) {
      const path = document.createElementNS("http://www.w3.org/2000/svg", "line");
      path.setAttribute("x1", String(l.x1));
      path.setAttribute("y1", String(l.y1));
      path.setAttribute("x2", String(l.x2));
      path.setAttribute("y2", String(l.y2));
      path.setAttribute("class", "canvas-align-guide");
      this.alignGuides.appendChild(path);
    }
  }

  /**
   * 画布背景点阵跟随相机：点阵是世界网格（由 dotgrid-spring 用 worldCamera 绘制），
   * 相机缩放/平移后需要重建网格，否则点阵不会跟着动。
   */
  /** 生成期间暂停/恢复背景点阵（避免出图时点和卡片渲染抢主线程） */
  private setBgGridPaused(paused: boolean): void {
    const vp = this.viewport as unknown as {
      __pauseBgGrid?: () => void;
      __resumeBgGrid?: () => void;
    };
    if (paused) vp.__pauseBgGrid?.();
    else vp.__resumeBgGrid?.();
  }

  private updateBgGrid(camera: Camera): void {
    /*
     * 只有相机真的变了才重建点阵网格。
     *
     * 这个方法会在每次 render() 里被调（store 任何变更都会 render，比如生成进度、
     * 卡片状态刷新）。如果不做变化判断，每次 render 都让 dotgrid rebuild 一遍
     * （最多 2 万点 + 静态层重绘，几十毫秒），生成时频繁 render 就会把主线程卡死。
     * 点阵只需要在缩放/平移后重建，其他 render 一律跳过。
     */
    const p = this.lastBgCam;
    if (p && p.x === camera.x && p.y === camera.y && p.scale === camera.scale) return;
    this.lastBgCam = { x: camera.x, y: camera.y, scale: camera.scale };
    (this.viewport as unknown as { __refreshBgGrid?: () => void }).__refreshBgGrid?.();
  }

  /**
   * 把「卡片 + 下方提示词面板」作为一个整体居中：
   * 先按目标缩放预排面板量出高度，再让整体（卡片高度 + 间距 + 面板高度）
   * 的中心对齐视口中心；动画到位后才显示面板。
   *
   * @param showPanel 面板是否需要重新显示。比例变化导致重新居中时传 false，
   *                 面板已经开着，只更新它的位置即可。
   */
  /**
   * 堆叠展开/收回时调整相机：
   *   · 展开 → 缩小画面，让整叠（3 列网格）全部可见；
   *   · 收回 → 恢复到展开前的缩放。
   * 用相机动画做平滑过渡。
   */
  private stackCameraRaf = 0;
  private stackCamBefore: Camera | null = null;

  private animateCameraTo(target: Camera, duration = 520): void {
    const start: Camera = { ...this.store.camera };
    /*
     * 先取消其它相机动画（居中动画 / 滚轮缩放），否则多个 rAF 同时改相机、
     * 互相打架 —— 表现就是"点了回中却没反应"或来回抖。
     */
    if (this.centerRaf) {
      cancelAnimationFrame(this.centerRaf);
      this.centerRaf = 0;
    }
    if (this.zoomRaf) {
      cancelAnimationFrame(this.zoomRaf);
      this.zoomRaf = 0;
    }
    if (this.stackCameraRaf) cancelAnimationFrame(this.stackCameraRaf);
    const t0 = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - t0) / duration);
      // 带回弹的缓动（轻微过冲后回落），和卡片动画的手感一致
      const c1 = 1.42;
      const c3 = c1 + 1;
      const e = 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
      this.applyCameraOnly({
        x: start.x + (target.x - start.x) * e,
        y: start.y + (target.y - start.y) * e,
        scale: start.scale + (target.scale - start.scale) * e,
      });
      if (t < 1) {
        this.stackCameraRaf = requestAnimationFrame(step);
      } else {
        this.store.setCamera(target);
        this.stackCameraRaf = 0;
      }
    };
    this.stackCameraRaf = requestAnimationFrame(step);
  }

  /** 展开：缩小相机，让整叠网格全部可见 */
  private zoomOutForStack(stackId: string): void {
    const members = this.store.stackMembers(stackId);
    if (!members.length) return;
    if (!this.stackCamBefore) this.stackCamBefore = { ...this.store.camera };
    // 网格包围盒
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const m of members) {
      x0 = Math.min(x0, m.x);
      y0 = Math.min(y0, m.y);
      x1 = Math.max(x1, m.x + m.width);
      y1 = Math.max(y1, m.y + m.height);
    }
    const vr = this.viewport.getBoundingClientRect();
    const pad = 60;
    const scale = Math.min(
      (vr.width - pad * 2) / Math.max(1, x1 - x0),
      (vr.height - pad * 2) / Math.max(1, y1 - y0),
      1,
    );
    const s = Math.max(0.15, scale);
    /*
     * 以**主卡（栈顶 = 最上面那张）为中心**对齐视口 ——
     * 展开时主卡原地不动、其余向它四周散开，所以视口中心也该落在主卡上，
     * 而不是整叠包围盒的几何中心（那样主卡会偏到一边，看着像"主卡跑了"）。
     */
    const main = members[members.length - 1];
    const cx = main ? main.x + main.width / 2 : (x0 + x1) / 2;
    const cy = main ? main.y + main.height / 2 : (y0 + y1) / 2;
    this.animateCameraTo({
      x: vr.width / 2 - cx * s,
      y: vr.height / 2 - cy * s,
      scale: s,
    });
  }

  /** 收回：恢复到展开前的缩放 */
  private zoomBackFromStack(): void {
    const before = this.stackCamBefore;
    this.stackCamBefore = null;
    if (!before) return;
    this.animateCameraTo(before);
  }

  /**
   * 把卡片放大到「半个屏幕」并居中（精准修改用）。
   *
   * 目标：卡片宽度约占视口宽度的 55%（若卡片很高则按高度不超过 60% 反推），
   * 这样框选细节时看得清，也给下方的输入框留出空间。
   */
  private focusCardToHalfScreen(node: CanvasNode): void {
    const vr = this.viewport.getBoundingClientRect();
    if (vr.width < 1 || vr.height < 1) return;
    const byWidth = (vr.width * 0.55) / Math.max(1, node.width);
    const byHeight = (vr.height * 0.6) / Math.max(1, node.height);
    const scale = Math.max(0.2, Math.min(byWidth, byHeight));
    const target = cameraCenteringOn(
      this.store.camera,
      nodeCenter(node),
      { width: vr.width, height: vr.height },
      scale,
    );
    this.animateCameraTo(target, 520);
  }

  private centerCardWithPanel(node: CanvasNode, showPanel = true): void {
    const GAP = PANEL_GAP;
    const rect = this.viewport.getBoundingClientRect();
    const targetScale = adaptiveFocusScale(window.innerWidth);
    const start: Camera = { ...this.store.camera };

    // 先按目标缩放下卡片在视口中心时的屏幕矩形，预排面板并量高
    const probe = cameraCenteringOn(
      start,
      nodeCenter(node),
      { width: rect.width, height: rect.height },
      targetScale,
    );
    const cardW = node.width * targetScale;

    /**
     * 居中策略：
     *   · 需要显示面板 → 让「卡片 + 间距 + 面板」整体居中（卡片略偏上）
     *   · 不显示面板（图片/视频节点）→ 卡片自身居中于视口
     */
    let screenCenterY: number;
    if (showPanel) {
      const panelH = this.panel.measureHeightForWidth(cardW);
      screenCenterY = rect.height / 2 - (PANEL_GAP + panelH) / 2;
    } else {
      screenCenterY = rect.height / 2;
    }

    const target: Camera = {
      ...probe,
      y: screenCenterY - (node.y + node.height / 2) * targetScale,
    };

    if (this.centerRaf) cancelAnimationFrame(this.centerRaf);
    const t0 = performance.now();
    const duration = 560;
    /*
     * 面板在动画**后段**（50%）就提前出现，而不是等 560ms 全部结束 ——
     * 那时卡片已基本到位（easeOutBackSoft 前半程完成大部分位移），
     * 面板淡入正好和卡片收尾衔接，用户感觉"点一下输入框就出来了"。
     * 用 shown 标志保证只触发一次，动画结束后只做最终定位校正。
     */
    let shown = false;
    const placePanel = (): void => {
      if (!showPanel) return;
      const hostRect = this.host.getBoundingClientRect();
      const el = this.world.querySelector<HTMLElement>(
        `.pcard[data-node-id="${node.id}"]`,
      );
      if (el) {
        const r = el.getBoundingClientRect();
        this.panel.show(
          {
            left: r.left - hostRect.left,
            top: r.top - hostRect.top,
            width: r.width,
            height: r.height,
          },
          GAP,
        );
      } else {
        this.panel.show();
      }
    };
    const step = (now: number) => {
      const t = Math.min(1, (now - t0) / duration);
      const e = easeOutBackSoft(t);
      // 动画期间只更新变换，不重建 DOM（否则每帧全量重绘会明显卡顿）
      this.applyCameraOnly({
        x: start.x + (target.x - start.x) * e,
        y: start.y + (target.y - start.y) * e,
        scale: start.scale + (target.scale - start.scale) * e,
      });
      // 到一半就先把面板摆出来（卡片此时已接近最终位置）
      if (!shown && t >= 0.5) {
        shown = true;
        placePanel();
      }
      if (t < 1) {
        this.centerRaf = requestAnimationFrame(step);
      } else {
        this.store.setCamera(target);
        this.centerRaf = 0;
        // 最终到位后再校正一次面板位置（动画尾段卡片还有微小位移）
        if (showPanel) placePanel();
      }
    };
    this.centerRaf = requestAnimationFrame(step);
  }

  private bindEvents(): void {
    this.boundPointerMove = (e) => this.onPointerMove(e);
    this.boundPointerUp = (e) => this.onPointerUp(e);
    // HTML5 拖拽期间没有 pointerup，用 dragend/pointercancel 兜底清拖拽状态
    this.boundPointerCancel = () => {
      this.drag = { kind: "none" };
      for (const el of this.cardEls.values()) el.classList.remove("no-anim");
    };
    this.boundDragEnd = () => this.boundPointerCancel();
    this.viewport.addEventListener("pointerdown", (e) => this.onPointerDown(e));
    window.addEventListener("pointermove", this.boundPointerMove);
    window.addEventListener("pointerup", this.boundPointerUp);
    /*
     * 兜底：HTML5 拖拽（从工作区拖缩略图进画布）期间，浏览器**不会**派发 pointerup，
     * 只发 dragend / pointercancel。如果这时画布的 drag 状态停在 "node"，
     * 后续鼠标移动就会一直被当成"在拖卡片" → 界面卡死。
     * 所以这两个事件都要强制清掉拖拽状态。
     */
    window.addEventListener("pointercancel", this.boundPointerCancel);
    window.addEventListener("dragend", this.boundDragEnd);
    window.addEventListener("blur", this.boundPointerCancel);
    /*
     * 窗口/容器尺寸变化 → 重绘小地图，让它跟随实际窗口大小
     * （宽 = 视口宽 * 比例，位置由 CSS 的 right/bottom 决定）。
     */
    /*
     * resize 用 rAF 节流：拖窗口时每秒几十次 resize，
     * 每次都 getBoundingClientRect + 小地图全量重绘（遍历所有节点）→ 拖窗口卡顿。
     * 攒到下一帧只画一次。
     */
    let resizeRaf = 0;
    const relayoutMinimap = () => {
      if (resizeRaf) return;
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        const vr = this.viewport.getBoundingClientRect();
        this.minimap?.render(this.store.nodes, this.store.camera, vr.width, vr.height);
      });
    };
    window.addEventListener("resize", relayoutMinimap, { passive: true });
    /*
     * 仅靠 window resize 不够 —— 这是「缩略图不跟窗口走」的根因：
     *   · #mori-main 有 transition（left .52s），窗口变化那一刻
     *     getBoundingClientRect 拿到的是**过渡中的中间值**，
     *     小地图据此算出一个错误尺寸，之后没有事件再触发重算；
     *   · 侧栏展开/收起、进入全屏等场景根本不触发 window resize，
     *     但画布容器宽度确实变了。
     * ResizeObserver 监听**视口元素自身的实际尺寸**：过渡中每帧、过渡结束
     * 都会回调，小地图就能真正贴着新的右下角、按新宽度重画。
     */
    if (typeof ResizeObserver !== "undefined") {
      this.viewportResizeObserver = new ResizeObserver(relayoutMinimap);
      this.viewportResizeObserver.observe(this.viewport);
    }
    /*
     * 首帧兜底：引擎构造时容器尺寸可能还没定下来（首页覆盖层未隐藏、
     * flex 布局未完成），那时算出来的小地图尺寸是错的，
     * 而 ResizeObserver 只在尺寸**变化**时回调，若初值就错且之后不再变
     * （如固定窗口），小地图会一直保持错误尺寸。
     * 这里再补两次延迟重算，确保拿到最终布局。
     */
    requestAnimationFrame(relayoutMinimap);
    window.setTimeout(relayoutMinimap, 120);
    window.setTimeout(relayoutMinimap, 400);
    this.viewport.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        if (this.centerRaf) {
          cancelAnimationFrame(this.centerRaf);
          this.centerRaf = 0;
        }
        /*
         * 滚轮事件频率远高于刷新率，每次 commit 都会触发一轮卡片/连线重算。
         * 把累计的缩放因子攒到下一帧统一应用一次。
         */
        this.pendingZoom *= e.deltaY < 0 ? 1.1 : 1 / 1.1;
        this.zoomAnchor = this.toLocal(e);
        if (!this.zoomRaf) {
          this.zoomRaf = requestAnimationFrame(() => {
            this.zoomRaf = 0;
            const f = this.pendingZoom;
            const a = this.zoomAnchor;
            this.pendingZoom = 1;
            if (f !== 1 && a) {
              this.store.zoomBy(f, a);
              this.repositionPanel();
            }
          });
        }
      },
      { passive: false },
    );

    // 右键：在空白处弹出新建菜单
    this.viewport.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const screen = this.toLocal(e);
      const hitId = hitNode(this.store.nodes, screen, this.store.camera);
      if (hitId) {
        // 右键卡片：弹出菜单（图片类卡片多一项「用图片编辑器打开」）
        const node = this.store.nodes.find((n) => n.id === hitId);
        const canEdit =
          !!node &&
          !!node.srcPath &&
          (node.kind === "image" || node.kind === "draw");
        this.menu.hide();
        this.nodeMenu.show(e.clientX, e.clientY, hitId, canEdit);
        return;
      }
      // 空白处：弹出「新建卡片」菜单
      this.nodeMenu.hide();
      this.pendingSpawn = screenToWorld(this.store.camera, screen);
      this.menu.show(e.clientX, e.clientY);
    });

  }

  /** 拖放提示层的 DOM 句柄 */
  private dropIndicator: HTMLElement | null = null;
  /** Tauri 拖放事件取消订阅函数 */
  private unlistenDrop: (() => void) | null = null;
  private clearDropIndicator(): void {
    this.dropIndicator?.remove();
    this.dropIndicator = null;
  }

  /** 同步视频自绘控件的图标状态（播放/暂停、静音/有声） */
  private syncVideoCtl(video: HTMLVideoElement): void {
    const box = video.parentElement?.querySelector<HTMLElement>("[data-vctl]");
    if (!box) return;
    const playBtn = box.querySelector<HTMLElement>('[data-v="play"]');
    const muteBtn = box.querySelector<HTMLElement>('[data-v="mute"]');
    const icoPlay = playBtn?.querySelector<HTMLElement>(".pvc-ico-play");
    const icoPause = playBtn?.querySelector<HTMLElement>(".pvc-ico-pause");
    const icoVol = muteBtn?.querySelector<HTMLElement>(".pvc-ico-vol");
    const icoMuted = muteBtn?.querySelector<HTMLElement>(".pvc-ico-muted");
    if (icoPlay) icoPlay.hidden = !video.paused;
    if (icoPause) icoPause.hidden = video.paused;
    if (icoVol) icoVol.hidden = video.muted;
    if (icoMuted) icoMuted.hidden = !video.muted;
  }

  /**
   * 把视频**当前帧**截成图片，存盘后生成一张新的图片卡。
   *
   * 和「选取静帧」面板共用同一套落盘逻辑，区别只是这里的帧来自
   * 卡片内正在播放的视频元素，位置就是当前播放进度。
   */
  private captureVideoFrame(videoId: string, video: HTMLVideoElement): void {
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (!w || !h) return;
    const time = video.currentTime || 0;

    /*
     * 直接截当前帧。
     *
     * asset:// 协议读的视频会污染 canvas，toDataURL 抛 SecurityError。
     * 这时退回「用 IPC 把视频读成 blob → 同源 blob URL → 隐藏 video 定位到同一时刻再截」，
     * 全程自动，不弹任何面板 —— 用户要求点一下就出图。
     */
    const tryDraw = (src: HTMLVideoElement): string | null => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) return null;
        ctx.drawImage(src, 0, 0, w, h);
        const dataUrl = canvas.toDataURL("image/png");
        const comma = dataUrl.indexOf(",");
        return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
      } catch {
        return null;
      }
    };

    const direct = tryDraw(video);
    if (direct) {
      void this.createImageFromFrame(videoId, direct);
      return;
    }

    // canvas 被污染 → 走 blob 兜底
    const node = this.store.nodes.find((n) => n.id === videoId);
    if (!node?.srcPath) return;
    void this.captureViaBlob(videoId, node.srcPath, time);
  }

  /** blob 兜底截帧：IPC 读文件 → 同源 blob URL → 隐藏 video 定位 → 截图 */
  private async captureViaBlob(videoId: string, srcPath: string, time: number): Promise<void> {
    try {
      const dataUrl = await invoke<string>("fs_read_media_data_url", { path: srcPath });
      const blob = await (await fetch(dataUrl)).blob();
      const url = URL.createObjectURL(blob);
      try {
        const v = document.createElement("video");
        v.src = url;
        v.muted = true;
        v.preload = "auto";
        await new Promise<void>((resolve, reject) => {
          v.addEventListener("loadedmetadata", () => resolve(), { once: true });
          v.addEventListener("error", () => reject(new Error("视频解码失败")), { once: true });
          // 兜底超时，避免永久卡住
          window.setTimeout(() => reject(new Error("视频加载超时")), 15000);
        });
        v.currentTime = Math.min(time, Math.max(0, (v.duration || time) - 0.01));
        await new Promise<void>((resolve, reject) => {
          v.addEventListener("seeked", () => resolve(), { once: true });
          window.setTimeout(() => reject(new Error("定位超时")), 8000);
        });
        const canvas = document.createElement("canvas");
        canvas.width = v.videoWidth;
        canvas.height = v.videoHeight;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
        const png = canvas.toDataURL("image/png");
        const comma = png.indexOf(",");
        await this.createImageFromFrame(videoId, comma >= 0 ? png.slice(comma + 1) : png);
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch (err) {
      console.warn("[canvas] 截图失败:", err);
      this.panel.setBusy(false, "截图失败，请稍后重试");
      window.setTimeout(() => {
        if (!this.hasGenerating) this.panel.setBusy(false);
      }, 2200);
    }
  }

  /**
   * 视频截帧结果 → 存盘并生成一张新的图片卡（放在视频卡右侧）。
   */
  private async createImageFromFrame(videoId: string, base64: string): Promise<void> {
    const source = this.store.nodes.find((n) => n.id === videoId);
    const at = {
      x: (source?.x ?? 0) + (source?.width ?? 320) + 80,
      y: source?.y ?? 0,
    };
    try {
      const saved = await invoke<string>("fs_save_generated_image", {
        base64Data: base64,
        ext: "png",
      });
      /*
       * 先探测尺寸再建卡：卡片第一帧就是真实比例，
       * 不会出现「先占位比例 → 播揭示动画 → 再变真实比例」。
       */
      let frameNat: [number, number] | null = null;
      try {
        const size = await invoke<[number, number]>("fs_probe_image_size", { path: saved });
        if (size && size[0] > 0 && size[1] > 0) frameNat = size;
      } catch {
        /* 探测失败用默认尺寸 */
      }
      const id = this.store.addNode("image", at, {
        srcPath: saved,
        mediaType: "image",
        fileName: `静帧-${new Date().toLocaleTimeString("zh-CN", { hour12: false }).replace(/:/g, "")}.png`,
        natural: frameNat ? { width: frameNat[0], height: frameNat[1] } : undefined,
      });
      // 和视频卡连线，表示这一帧来自它
      this.store.connect(videoId, id);
      const node = this.store.nodes.find((n) => n.id === id);
      if (node) this.centerCardWithPanel(node, false);
      playDoneSound();
    } catch (err) {
      console.warn("[canvas] 静帧保存失败:", err);
    }
  }

  /**
   * 订阅 Tauri 原生文件拖放事件。
   * Tauri 开启 dragDropEnabled 后会拦截 WebView 的 DOM drop，
   * 必须通过 onDragDropEvent 才能拿到真实文件路径。
   */
  /** 卡片右键菜单的动作：图片编辑器 / 下载 / 删除 */
  private async handleNodeMenu(action: NodeMenuAction, id: string): Promise<void> {
    const node = this.store.nodes.find((n) => n.id === id);
    if (!node) return;
    if (action === "edit") {
      /*
       * 把这张图送进内置图片编辑器（PhotoCraft）。
       * 编辑器由 photocraft-mount 独立挂载，这里用事件把「要编辑哪张图」
       * 传过去，避免两个模块互相 import 造成循环依赖。
       */
      if (!node.srcPath) return;
      window.dispatchEvent(
        new CustomEvent("mori:edit-image", { detail: { srcPath: node.srcPath } }),
      );
      return;
    }
    if (action === "delete") {
      this.store.removeNode(id);
      if (this.activeNodeId === id) {
        this.activeNodeId = null;
        this.panel.hide();
      }
      return;
    }
    if (action === "compress219") {
      /*
       * 21:9 压缩开关：非破坏性切换，只改显示不改源文件。
       */
      if (!node.srcPath || node.mediaType !== "image") return;
      const ok = this.store.toggleCompress219(id);
      if (!ok) {
        this.panel.setBusy(false, "仅宽于 21:9 的图片可用");
        window.setTimeout(() => {
          if (!this.hasGenerating) this.panel.setBusy(false);
        }, 1800);
      }
      return;
    }
    if (action === "download") {
      if (!node.srcPath) return;
      try {
        const name = node.fileName || `${node.title || "卡片"}-${Date.now()}.png`;
        await invoke<string | null>("fs_export_file", {
          srcPath: node.srcPath,
          suggestedName: name,
        });
      } catch (err) {
        console.warn("[canvas] 下载失败:", err);
      }
    }
  }


  /**
   * 判断一个屏幕坐标是否落在「图像对比」卡片的左/右格上。
   *
   * 用来实现「把图片直接拖到对比卡的某一格」——
   * 拖到左半就是 before，右半就是 after。
   */
  private hitCompareSlot(
    localX: number,
    localY: number,
  ): { nodeId: string; side: "before" | "after" } | null {
    const world = screenToWorld(this.store.camera, { x: localX, y: localY });
    const id = hitNode(this.store.nodes, { x: localX, y: localY }, this.store.camera);
    if (!id) return null;
    const node = this.store.nodes.find((n) => n.id === id);
    if (!node || node.kind !== "compare") return null;
    const cx = node.x + node.width / 2;
    return { nodeId: id, side: world.x < cx ? "before" : "after" };
  }

  private async bindTauriDrop(): Promise<void> {
    try {
      const webview = getCurrentWebview();
      this.unlistenDrop = await webview.onDragDropEvent((event) => {
        const p = event.payload;
        if (p.type === "enter" || p.type === "over") {
          // 仅当光标在画布区域内时显示提示层
          const vr = this.viewport.getBoundingClientRect();
          const dpr = window.devicePixelRatio || 1;
          const cx = p.position.x / dpr;
          const cy = p.position.y / dpr;
          const inside =
            cx >= vr.left && cx <= vr.right && cy >= vr.top && cy <= vr.bottom;
          if (inside && !this.dropIndicator) {
            this.dropIndicator = document.createElement("div");
            this.dropIndicator.className = "canvas-drop-indicator";
            this.dropIndicator.textContent = "释放以添加图片 / 视频 / 音频";
            this.viewport.appendChild(this.dropIndicator);
          } else if (!inside) {
            this.clearDropIndicator();
          }
          return;
        }
        if (p.type === "leave") {
          this.clearDropIndicator();
          return;
        }
        if (p.type === "drop") {
          this.clearDropIndicator();
          /*
           * 拖入位置换算。
           * Tauri 给的 position 是物理像素，不同机器 DPR / 缩放不同，
           * 除以 DPR 后有可能落到视口外 —— 那样卡片虽然建了却看不见，
           * 表现就是「拖进来没反应」。所以落点越界时兜底到视口中心。
           */
          const vr = this.viewport.getBoundingClientRect();
          const dpr = window.devicePixelRatio || 1;
          let localX = p.position.x / dpr - vr.left;
          let localY = p.position.y / dpr - vr.top;
          if (localX < 0 || localX > vr.width || localY < 0 || localY > vr.height) {
            localX = vr.width / 2;
            localY = vr.height / 2;
          }

          const world = screenToWorld(this.store.camera, { x: localX, y: localY });
          /*
           * 落点如果是「图像对比」卡片的某一格，就把图片放进那一格，
           * 而不是新建一张卡。
           */
          const slot = this.hitCompareSlot(localX, localY);
          if (slot) {
            const first = p.paths[0];
            if (first) {
              this.store.setCompareSide(slot.nodeId, slot.side, first);
              return;
            }
          }
          /*
           * 批量拖入同样按网格排列（和 HTML5 drop 一致）——
           * 之前每张只错开 24px，多张图全叠在一起、排序看着很乱。
           */
          const COLS = 4;
          const COL_GAP = 300 * uiScale();
          const ROW_GAP = 240 * uiScale();
          p.paths.forEach((path, i) => {
            const col = i % COLS;
            const row = Math.floor(i / COLS);
            void this.addMediaNodeFromPath(path, {
              x: world.x + col * COL_GAP,
              y: world.y + row * ROW_GAP,
            });
          });
        }
      });
    } catch {
      // 浏览器环境（非 Tauri）不支持，静默降级
    }
  }

  /**
   * 按文件路径建一张媒体卡（图片/视频/音频）。
   * 系统拖放（bindTauriDrop）和工作区拖入（HTML5 drag）共用这个。
   *
   * 关键：**建卡前先探测像素尺寸**，卡片一次就是正确比例、且中心正好落在
   * 鼠标位置。之前是「先按默认尺寸建卡、再异步校正」，而校正走的是
   * 「底边固定」逻辑 → 尺寸变化时卡片中心会偏移，看着就不在鼠标处了。
   * 现在 Rust 读图片头只要 3~4ms，同步探测完全无感。
   */
  private async addMediaNodeFromPath(path: string, at: Point): Promise<void> {
    const lower = path.toLowerCase();
    const isVideo = /\.(mp4|webm|mov|m4v|avi|mkv)$/.test(lower);
    const isImage = /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)$/.test(lower);
    const isAudio = /\.(mp3|wav|m4a|aac|flac|ogg|opus|aiff?)$/.test(lower);
    if (!isVideo && !isImage && !isAudio) return;
    const kind: NodeKind = isVideo ? "video" : isAudio ? "audio" : "image";
    const fileName = path.split(/[\\/]/).pop() ?? "";

    /*
     * **先探测尺寸，再建卡。**
     *
     * 直接建卡会先按默认尺寸渲染一帧，随后尺寸校准才回来 ——
     * 用户看到的就是「先是一个占位比例，过一下才变成真实比例」，
     * 而且揭示动画会跑在那个错误的占位尺寸上。
     *
     * 探测本身只要 3~4ms（单张），这点延迟肉眼不可见；
     * 批量拖入时调用方是并行发起的，互不阻塞。
     */
    let nat: [number, number] | null = null;
    if (isImage) {
      try {
        const size = await invoke<[number, number]>("fs_probe_image_size", { path });
        if (size && size[0] > 0 && size[1] > 0) nat = size;
      } catch {
        /* 探测失败就用默认尺寸，不影响拖入 */
      }
    }

    const id = this.store.addNode(kind, at, {
      srcPath: path,
      mediaType: isVideo ? "video" : isAudio ? "audio" : "image",
      fileName,
      // 直接把探测到的尺寸带进建卡，卡片第一帧就是真实比例
      natural: nat ? { width: nat[0], height: nat[1] } : undefined,
    });
    this.store.markEntered(id);
    this.store.select(id, false);
  }

  /**
   * 绑定 HTML5 拖放：接收从「工作区」面板拖过来的文件，以及从资源管理器拖进来的文件。
   *
   * 重要：tauri.conf.json 里必须设 `dragDropEnabled: false` ——
   * Tauri 在 Windows 上会替换 WebView2 的拖放处理器（wry 的 DragDropController），
   * 原生拖放开启时页内 HTML5 的 dragenter/dragover/drop **完全不派发**，
   * 两者互斥（见 Tauri 文档 dragDropEnabled 说明）。
   */
  private bindHtml5Drop(): void {
    this.viewport.addEventListener("dragover", (e) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    });
    this.viewport.addEventListener("drop", async (e) => {
      const dt = e.dataTransfer;
      if (!dt) return;
      e.preventDefault();
      e.stopPropagation();

      // 1) 工作区拖来的：自定义 MIME 里直接是磁盘路径
      const custom = dt.getData("application/x-mori-file");
      const paths: string[] = [];
      if (custom) {
        paths.push(...custom.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
      }
      /*
       * 2) 从资源管理器拖进来的：dataTransfer.files 里的 File 对象。
       *
       * 注意：**只有 custom 为空时才走这里**。
       * 工作区拖拽是页内元素拖放，WebView2 有可能会把被拖元素也塞进 dt.files，
       * 如果两个分支都取，就会「拖一张变成两张」（用户反馈的 bug）。
       */
      const files = custom ? null : dt.files;
      // 外部文件走下面「blob 先出卡 + 后台落盘」的分支，这里不再预读
      if (!paths.length && !(files && files.length)) return;

      const screen = this.toLocal(e);
      const vr = this.viewport.getBoundingClientRect();
      const cx = screen.x < 0 || screen.x > vr.width ? vr.width / 2 : screen.x;
      const cy = screen.y < 0 || screen.y > vr.height ? vr.height / 2 : screen.y;
      const world = screenToWorld(this.store.camera, { x: cx, y: cy });
      /*
       * 落点在「图像对比」卡片的某一格 → 直接填进那一格，不新建卡片。
       * 只有工作区拖拽能提供真实磁盘路径（custom MIME），系统文件拖入
       * 需要先落盘才有路径，那一步在下面的 blob 分支里处理。
       */
      const slot = this.hitCompareSlot(cx, cy);
      if (slot && custom && paths.length) {
        this.store.setCompareSide(slot.nodeId, slot.side, paths[0]);
        return;
      }
      /*
       * 批量导入：按**网格整齐排列**（每行 4 张，列 300 / 行 240），
       * 位置在导入前一次性算好，顺序稳定。
       */
      const COLS = 4;
      const COL_GAP = 300 * uiScale();
      const ROW_GAP = 240 * uiScale();
      const at = (i: number): Point => ({
        x: world.x + (i % COLS) * COL_GAP,
        y: world.y + Math.floor(i / COLS) * ROW_GAP,
      });

      if (files && files.length && !custom) {
        /*
         * 从系统拖入的文件：**先用 blob URL 立刻出卡**，再后台落盘。
         *
         * 之前必须等「读成字节 → IPC → Rust 写盘」全部完成才建卡 ——
         * 大图要等一两秒、多张更久，用户感受就是「拖进桌面文件很卡」。
         * 现在：URL.createObjectURL(File) 是零拷贝的，卡片瞬间出现并显示图片，
         * 落盘在后台跑，完成后把 srcPath 补上（卡片内容不变，只是切到正式路径）。
         */
        const jobs: Array<{ i: number; file: File; direct?: string }> = [];
        for (let i = 0; i < files.length; i++) {
          const f = files[i] as File & { path?: string };
          const direct = f.path ?? (f as unknown as { __path?: string }).__path;
          jobs.push({ i, file: f, direct });
        }
        /*
         * 逐个 await：尺寸探测只要几毫秒，但顺序处理能保证
         * 每张卡「建出来就是最终尺寸」，不会先占位再校准。
         */
        for (let order = 0; order < jobs.length; order++) {
          const { file, direct } = jobs[order];
          const point = at(paths.length + order);
          if (direct) {
            // 有真实路径：直接建卡，零延迟
            await this.addMediaNodeFromPath(direct, point);
            continue;
          }
          // 无路径：先用 blob 出卡
          const blobUrl = URL.createObjectURL(file);
          const kind: NodeKind = /\.(mp4|webm|mov|m4v|avi|mkv)$/i.test(file.name)
            ? "video"
            : /\.(mp3|wav|m4a|aac|flac|ogg|opus|aiff?)$/i.test(file.name)
              ? "audio"
              : "image";

          /*
           * 建卡前先量出 blob 的真实尺寸（本地数据，几十毫秒内完成）。
           * 否则卡片会先按占位比例出现一帧、随后才校准成真实比例，
           * 揭示动画也会跑在错误的占位尺寸上。
           */
          let blobNat: [number, number] | null = null;
          if (kind === "image") {
            blobNat = await new Promise<[number, number] | null>((resolve) => {
              const probe = new Image();
              probe.onload = () => resolve([probe.naturalWidth, probe.naturalHeight]);
              probe.onerror = () => resolve(null);
              probe.src = blobUrl;
            });
          }

          const id = this.store.addNode(kind, point, {
            mediaType: kind === "video" ? "video" : kind === "audio" ? "audio" : "image",
            fileName: file.name || "imported",
            tempUrl: blobUrl,
            // 已量出真实尺寸 → 第一帧就按真实比例
            natural:
              blobNat && blobNat[0] > 0 && blobNat[1] > 0
                ? { width: blobNat[0], height: blobNat[1] }
                : undefined,
          });
          this.store.markEntered(id);
          this.store.select(id, false);
          // 后台落盘 → 补上 srcPath（卡片自动切到正式路径）
          void (async () => {
            try {
              const buf = await file.arrayBuffer();
              const bytes = new Uint8Array(buf);
              if (!bytes.length) return;
              /*
               * 关键性能点：顶层直接传 Uint8Array（Raw IPC body）。
               * 若写成 invoke(cmd, { data: bytes, fileName })，Tauri 会把
               * Uint8Array 序列化成几百万个数字的 JSON 字符串，主线程直接卡死。
               * 顶层二进制 → fetch body 原样传输，零序列化开销；
               * 文件名放 header（Rust 端从 headers 读）。
               */
              const saved = await invoke<string>("fs_import_bytes", bytes, {
                headers: {
                  "x-mori-file-name": encodeURIComponent(file.name || "imported"),
                },
              });
              if (!saved) return;
              this.store.setNodeSrcPath(id, saved, file.name || "imported");
              // 探测真实像素尺寸再校准（只改尺寸，不重建 DOM）
              if (kind === "image") {
                void invoke<[number, number]>("fs_probe_image_size", { path: saved })
                  .then((size) => {
                    if (size && size[0] > 0 && size[1] > 0) {
                      this.store.applyMediaNaturalSize(id, size[0], size[1]);
                    }
                  })
                  .catch(() => {
                    /* 忽略 */
                  });
              }
            } catch (err) {
              console.warn("[canvas] 外部文件导入失败:", file?.name, err);
              this.store.setGenError(id, "导入失败");
            }
            /*
             * 不 revoke blobUrl：卡片继续用这个 blob 显示（落盘后保留 tempUrl，
             * 避免换 src 时 <img> 重建闪一下）。blob 留在内存直到页面刷新，
             * 刷新时 loadSnapshot 会清掉 tempUrl 改走磁盘文件。
             */
          })();
        }
        return;
      }

      if (!paths.length) return;
      // 去重兜底：同一次拖放里同一路径只建一张卡
      const uniqPaths = [...new Set(paths)];
      uniqPaths.forEach((p, i) => {
        this.addMediaNodeFromPath(p, at(i));
      });
    });
  }

/**
   * 关闭角度面板后的收尾：
   *   · 卡片始终回到居中状态；
   *   · 只有非图片/视频节点才恢复输入框（媒体节点本来就不该有输入框）。
   */
  private finishAngleEditor(): void {
    this.angleEditor.hide();
    const node = this.angleSourceId
      ? this.store.nodes.find((n) => n.id === this.angleSourceId)
      : null;
    this.angleSourceId = null;

    if (!node) return;
    const isMedia = node.kind === "image" || node.kind === "video";
    if (isMedia) {
      // 图片/视频节点：不恢复输入框，只把卡片自身居中
      this.panel.hide();
      this.activeNodeId = null;
      this.centerCardWithPanel(node, false);
    } else if (node.kind === "compare") {
      /*
       * 图像对比节点：纯查看用，没有生成参数。
       * 打开输入框只会有害（用户会以为能在这里生成图），
       * 所以和媒体卡一样只居中卡片。
       */
      this.panel.hide();
      this.activeNodeId = null;
      this.centerCardWithPanel(node, false);
    } else {
      // 绘画/文本等：恢复输入框并整体居中
      this.activeNodeId = node.id;
      this.panel.bindParams(node.params ?? defaultGenerationParams());
      this.panel.bindReferences(this.collectIncomingImages(node.id));
      this.centerCardWithPanel(node);
    }
  }

  /**
   * 为某个节点打开下方输入框（按类型切换控件、居中卡片）。
   * 供框选「模型生成」等程序化创建节点后复用。
   */
  private openPanelFor(node: CanvasNode): void {
    this.panel.hide();
    this.activeNodeId = node.id;
    this.panel.bindKind(node.kind);
    this.panel.bindParams(node.params ?? defaultGenerationParams());
    this.panel.setQuality(node.model3d?.quality ?? "fast");
    this.panel.bindReferences(this.collectIncomingImages(node.id));
    void this.refreshPanelModels();
    this.centerCardWithPanel(node);
  }

  private onPointerDown(e: PointerEvent): void {
    if (e.button !== 0) return;
    // 用户主动交互优先：取消正在进行的居中动画
    if (this.centerRaf) {
      cancelAnimationFrame(this.centerRaf);
      this.centerRaf = 0;
    }
    const screen = this.toLocal(e);
    const nodeId = hitNode(this.store.nodes, screen, this.store.camera);
    const port = hitPort(this.store.nodes, screen, this.store.camera, this.portPos);

    // 删除按钮在卡片边框外，hitNode 命不中，需单独识别
    const closeBtn = (e.target as HTMLElement | null)?.closest<HTMLElement>(
      ".pcard-close",
    );
    if (closeBtn) {
      const delId = closeBtn.dataset.delete;
      this.drag = { kind: "none" };
      e.preventDefault();
      e.stopPropagation();
      if (delId) this.deleteNode(delId);
      return;
    }

    // ---- 区域构图卡片：卡内拖动/缩放/增删/生成 ----
    const areaCanvas = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-pa-canvas]");
    if (areaCanvas) {
      const id = areaCanvas.dataset.paCanvas!;
      const node = this.store.nodes.find((n) => n.id === id);
      if (node) {
        /*
         * 卡片上不再有「+」「生成」按钮 —— 都在输入框上方的区域条里。
         * 这里只处理小窗口自身的拖动/缩放。
         */
        // 删除某个区域
        const del = (e.target as HTMLElement).closest<HTMLElement>("[data-pa-del]");
        if (del) {
          this.drag = { kind: "none" };
          e.preventDefault();
          e.stopPropagation();
          this.store.removeArea(id, del.dataset.paDel!);
          return;
        }
        // 提示词输入框：不拦截默认行为
        if ((e.target as HTMLElement).closest("[data-pa-prompt]")) {
          this.drag = { kind: "none" };
          return;
        }

        // 整个小窗口可拖动（长按窗口即拖）；右下角手柄优先判定为缩放
        const gripEl = (e.target as HTMLElement).closest<HTMLElement>("[data-pa-grip]");
        const dragEl = (e.target as HTMLElement).closest<HTMLElement>("[data-pa-drag]");
        if (gripEl || dragEl) {
          e.preventDefault();
          e.stopPropagation();
          // 手柄在小窗口内部，必须先判手柄，否则会被当成拖动
          const isResize = Boolean(gripEl);
          const rid = (gripEl ?? dragEl)!.dataset[gripEl ? "paGrip" : "paDrag"]!;
          const region = node.areas?.find((a) => a.id === rid);
          if (!region) return;
          const stage = areaCanvas.getBoundingClientRect();
          const sx = e.clientX;
          const sy = e.clientY;
          const ox = region.x;
          const oy = region.y;
          const ow = region.w;
          const oh = region.h;
          this.drag = { kind: "none" };
          const onMove = (me: PointerEvent) => {
            const dx = (me.clientX - sx) / stage.width;
            const dy = (me.clientY - sy) / stage.height;
            if (isResize) {
              this.store.updateArea(id, rid, {
                w: clamp01(ow + dx, 0.1, 1 - ox),
                h: clamp01(oh + dy, 0.1, 1 - oy),
              });
            } else {
              this.store.updateArea(id, rid, {
                x: clamp01(ox + dx, 0, 1 - ow),
                y: clamp01(oy + dy, 0, 1 - oh),
              });
            }
          };
          const onUp = () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
          };
          window.addEventListener("pointermove", onMove);
          window.addEventListener("pointerup", onUp);
          return;
        }
        /*
         * 点卡内空白：允许**拖动整张卡片**。
         * 只点不拖（pointerup 时 moved=false）会走 onPointerUp 的 area 分支，
         * 打开下方输入框并居中——两种操作互不冲突。
         */
        /*
         * 框选多张后拖其中一张：要带着整组一起动。
         * 之前无条件 select(id, e.shiftKey)，不按 Shift 时会清空其他选择
         * → 只剩一张被拖（用户反馈"框选后不能一起移动"）。
         * 现在：该卡已在多选里就保持选择；只有点未选中的卡才单选。
         */
        const alreadySelected = this.store.selection.includes(id);
        if (!alreadySelected) this.store.select(id, e.shiftKey);
        const origins = new Map<string, Point>();
        const ids = this.store.selection.includes(id) ? this.store.selection.slice() : [id];
        const group = new Set<string>(ids);
        for (const gid of [...ids]) {
          for (const m of this.store.groupMembersOf(gid)) group.add(m);
        }
        // 堆叠成员跟随主卡移动：拖一张，整叠一起动
        for (const gid of [...group]) {
          const n0 = this.store.nodes.find((x) => x.id === gid);
          if (n0?.stackId) {
            for (const m of this.store.stackMembers(n0.stackId)) group.add(m.id);
          }
        }
        group.forEach((gid) => {
          const n = this.store.nodes.find((x) => x.id === gid);
          if (n) origins.set(gid, { x: n.x, y: n.y });
        });
        this.drag = { kind: "node", nodeId: id, startScreen: screen, origins, moved: false };
        // 工具条跟随：把框原点的拖拽起点更新为本次按下位置
        if (this.marqueeOrigin) this.marqueeOrigin.dragStart = { ...screen };
        return;
      }
    }

    // ---- LoRA 卡片：打开选择窗口 / 移除单个 ----
    const loraOpen = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-plora-open]");
    if (loraOpen) {
      this.drag = { kind: "none" };
      e.preventDefault();
      e.stopPropagation();
      const id = loraOpen.dataset.ploraOpen;
      if (id) {
        this.loraPickerNodeId = id;
        const node = this.store.nodes.find((n) => n.id === id);
        this.loraPicker.open(id, loraCatalogCache, node?.loras ?? []);
      }
      return;
    }

    const loraDel = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-plora-del]");
    if (loraDel) {
      this.drag = { kind: "none" };
      e.preventDefault();
      e.stopPropagation();
      const card = loraDel.closest<HTMLElement>(".pcard");
      const id = card?.dataset.nodeId;
      const name = loraDel.dataset.ploraDel;
      if (id && name) {
        const node = this.store.nodes.find((n) => n.id === id);
        this.store.setLoras(id, (node?.loras ?? []).filter((x) => x.name !== name));
      }
      return;
    }

    // ---- 高清设置卡上的控件 ----
    const hdCard = (e.target as HTMLElement | null)?.closest<HTMLElement>(".pcard-hd");
    if (hdCard) {
      const card = hdCard.closest<HTMLElement>(".pcard");
      const id = card?.dataset.nodeId;
      const node = id ? this.store.nodes.find((n) => n.id === id) : null;

      /*
       * 「生成」按钮走**双保险**：pointerdown 这里直接触发一次，
       * 卡片自己的 click 委托也会派发 mori:hd-gen。
       * 不会重复生成 —— hdUpscaleFromCard 里有 800ms 去重。
       * 注意不要 preventDefault/stopPropagation，否则 click 可能不触发。
       */
      if ((e.target as HTMLElement).closest("[data-hd-gen]")) {
        this.drag = { kind: "none" };
        if (node?.hd && id) void this.hdUpscaleFromCard(id, node);
        return;
      }

      // 自绘下拉 / 滑杆自己吃掉指针事件，别让画布开始拖卡片
      if ((e.target as HTMLElement).closest(".hd-select, .hd-slider")) {
        this.drag = { kind: "none" };
        return;
      }
    }

    /*
     * 视频卡片自绘控件：播放/暂停、静音、截图。
     * 走捕获阶段的 pointerdown，避免被画布的拖拽逻辑吃掉。
     */
    const vBtn = (e.target as HTMLElement | null)?.closest<HTMLElement>(".pvc-btn");
    if (vBtn) {
      this.drag = { kind: "none" };
      e.preventDefault();
      e.stopPropagation();
      const card = vBtn.closest<HTMLElement>(".pcard");
      const video = card?.querySelector<HTMLVideoElement>("video.pcard-media");
      if (!video) return;
      const act = vBtn.dataset.v;
      if (act === "play") {
        if (video.paused) void video.play();
        else video.pause();
        this.syncVideoCtl(video);
      } else if (act === "mute") {
        video.muted = !video.muted;
        this.syncVideoCtl(video);
      } else if (act === "frame") {
        const srcPath = card?.dataset.nodeId
          ? this.store.nodes.find((n) => n.id === card.dataset.nodeId)?.srcPath
          : undefined;
        const nodeId = card?.dataset.nodeId;
        if (!srcPath || !nodeId) return;
        // 用当前播放位置截帧：把 video 当前帧画到 canvas 再存
        this.captureVideoFrame(nodeId, video);
      }
      return;
    }

    // 媒体卡工具栏按钮：立方体 → 角度面板；扩图 → 扩图面板
    const toolBtn = (e.target as HTMLElement | null)?.closest<HTMLElement>(
      ".ptb-btn",
    );
    if (toolBtn) {
      this.drag = { kind: "none" };
      e.preventDefault();
      e.stopPropagation();
      const card = toolBtn.closest<HTMLElement>(".pcard");
      const cardId = card?.dataset.nodeId;

      // ---- 视频选取静帧：打开帧选择面板，取到的帧存盘成新图片卡 ----
      if (toolBtn.dataset.tool === "frame" && cardId) {
        const source = this.store.nodes.find((n) => n.id === cardId);
        if (!source?.srcPath) {
          this.panel.setBusy(false, "这段视频还没有文件");
          return;
        }
        this.framePicker.open({
          srcPath: source.srcPath,
          onCapture: (base64) => {
            void this.createImageFromFrame(cardId, base64);
          },
        });
        return;
      }

      // ---- 生成深度图：把这张卡转成深度图，结果作为新卡放在右侧 ----
      if (toolBtn.dataset.tool === "depth" && cardId) {
        const source = this.store.nodes.find((n) => n.id === cardId);
        if (!source?.srcPath) {
          this.panel.setBusy(false, "这张卡还没有图片");
          return;
        }
        // 防止重复点击：给来源卡打个「生成中」标记
        if (source.generating) return;
        const depthId = this.store.addNode(
          "image",
          {
            x: (source.x ?? 0) + (source.width ?? 300) + 80,
            y: source.y ?? 0,
          },
          { fileName: "深度图生成中.png" },
        );
        this.store.setGenerating(depthId, true);
        // 新卡和原卡连线（表示深度图来自这张原图）
        this.store.connect(cardId, depthId);
        const depthNode = this.store.nodes.find((n) => n.id === depthId);
        if (depthNode) this.centerCardWithPanel(depthNode, false);

        void (async () => {
          try {
            const url = await loadMediaDataUrl(source.srcPath!);
            const blob = await (await fetch(url)).blob();
            const b64 = await generateDepthMap(blob);
      const saved = await invoke<string>("fs_save_generated_image", {
        base64Data: b64,
        ext: "png",
      });
      /*
       * 先探测尺寸，再换图 + 同步校准 —— 两步在同一段同步代码里完成，
       * 图片真正 load（异步）时尺寸已经是对的，揭示动画不会跑在占位比例上。
       */
      let depthNat: [number, number] | null = null;
      try {
        const size = await invoke<[number, number]>("fs_probe_image_size", { path: saved });
        if (size && size[0] > 0 && size[1] > 0) depthNat = size;
      } catch {
        /* 忽略 */
      }
      this.store.setNodeImage(depthId, {
        srcPath: saved,
        fileName: `深度图-${Date.now()}.png`,
      });
      if (depthNat) this.store.applyMediaNaturalSize(depthId, depthNat[0], depthNat[1]);
      this.playConnectPop(depthId);
            playDoneSound();
          } catch (err) {
            console.error("[canvas] 深度图生成失败:", err);
            const msg = err instanceof Error ? err.message : String(err);
            this.store.setGenError(depthId, msg.slice(0, 90));
            this.store.setGenerating(depthId, false);
          }
        })();
        return;
      }

      // ---- 压缩比例到 21:9：横向压扁整张画面 ----
      if (toolBtn.dataset.tool === "compress219" && cardId) {
        const source = this.store.nodes.find((n) => n.id === cardId);
        if (source?.srcPath && source.mediaType === "image") {
          const ok = this.store.toggleCompress219(cardId);
          if (!ok) {
            this.panel.setBusy(false, "仅宽于 21:9 的图片可用");
            window.setTimeout(() => {
              if (!this.hasGenerating) this.panel.setBusy(false);
            }, 1800);
          }
        }
        return;
      }

      // ---- HD 高清处理：新建一张「高清设置卡」（模型/预设/生成） ----
      if (toolBtn.dataset.tool === "hd" && cardId) {
        const source = this.store.nodes.find((n) => n.id === cardId);
        const id = this.store.addNode(
          "hd",
          { x: (source?.x ?? 0) + (source?.width ?? 300) + 80, y: source?.y ?? 0 },
          {},
        );
        this.store.setHD(id, {
          sourceId: cardId,
          srcPath: source?.srcPath,
          model: "image-seedvr2-upscale",
          preset: "2K",
          scale: 4,
        });
        const node = this.store.nodes.find((n) => n.id === id);
        if (node) this.centerCardWithPanel(node, false);
        return;
      }

      // ---- 扩图 ----
      if (toolBtn.dataset.tool === "outpaint" && cardId) {
        if (this.outpaintEditor.visible) {
          this.outpaintEditor.hide();
          this.outpaintSourceId = null;
        } else if (card) {
          const node = this.store.nodes.find((n) => n.id === cardId);
          this.outpaintSourceId = cardId;
          this.outpaintEditor.setModel(
            node?.params?.model === "moss" ? "MOSS" : "Krea2",
          );
          // 扩图期间收起输入框（控制条占据它下方位置）
          this.panel.hide();
          if (node?.srcPath) {
            void loadMediaDataUrl(node.srcPath).then((url) => {
              if (!card.isConnected) return;
              this.outpaintEditor.show(
                card,
                url,
                node.mediaNatural
                  ? { w: node.mediaNatural.width, h: node.mediaNatural.height }
                  : undefined,
                () => {
                  this.outpaintSourceId = null;
                },
              );
            });
          }
        }
        return;
      }

      // ---- 精准修改（框选区域重绘）----
      if (toolBtn.dataset.tool === "inpaint" && cardId) {
        if (this.inpaintEditor.isVisible) {
          // 再点一次 = 退出精准修改
          this.exitInpaintFocus();
          this.inpaintEditor.hide();
          this.inpaintSourceId = null;
          this.inpaintRegions = [];
          this.panel.hide();
        } else if (card) {
          const node = this.store.nodes.find((n) => n.id === cardId);
          if (!node?.srcPath) {
            this.panel.setBusy(false, "这张卡还没有图片");
            return;
          }
          this.inpaintSourceId = cardId;
          this.inpaintRegions = [];
          // 初始为「卡片态」：镜头对准卡片居中放大，输入框缩成一小条
          this.inpaintMode = "card";
          // 记住进入前的相机，退出时还原
          this.inpaintCameraBefore = { ...this.store.camera };
          this.panel.hide();
          // 卡片放大到**半个屏幕**（宽度占视口约 55%），方便框选细节
          this.focusCardToHalfScreen(node);
          /*
           * 不要用 loadMediaDataUrl —— 那是「点精准修改会卡一下」的元凶：
           * 它走 IPC 读整个文件 → base64 → 解码大图 → canvas 重编码，
           * 十几 MB 的图要几百毫秒到一两秒，主线程整个被占住。
           *
           * 这里直接用 asset:// 协议：卡片本身早就用同一个 URL 显示过这张图，
           * 浏览器已有缓存，赋值给 <img> 几乎瞬时，不占主线程。
           * 反正编辑器层只用来框选和画蒙版，不需要 base64。
           */
          const assetUrl = assetUrlOf(node.srcPath);
          /*
           * 镜头动画约 520ms，等它到位再挂框选层
           * （用户要求：先移动到位再让面板出现）。
           * 这里只是 setTimeout，不做任何读盘/解码，不阻塞主线程。
           */
          window.setTimeout(() => {
            if (!card.isConnected || this.inpaintSourceId !== cardId) return;
            this.applyInpaintEditor(card, cardId, node, assetUrl);
          }, 560);
        }
        return;
      }

      if (toolBtn.dataset.tool === "model" && cardId) {
        // 后拉动画期间忽略重复点击
        if (this.angleOpening) return;
        if (this.angleEditor.visible) {
          // 关闭 → 卡片回居中；仅非媒体节点恢复输入框
          this.finishAngleEditor();
        } else {
          const node = this.store.nodes.find((n) => n.id === cardId);
          if (node?.srcPath) {
            void loadMediaDataUrl(node.srcPath).then((url) => {
              this.angleEditor.setImage(url);
            });
          }
          // 角度面板占用输入框的位置 → 先收起输入框
          this.panel.hide();
          this.activeNodeId = null;
          this.angleSourceId = cardId;
          this.angleOpening = true;
          const srcNode = node;
          if (card) {
            // 先后拉居中到「卡片 + 操作台」，到位后再弹出面板
            this.centerForAngleEditor(srcNode!, card, () => {
              this.angleOpening = false;
              if (card.isConnected) {
                this.angleEditor.show(card, () => {
                  // 点外部关闭 → 卡片回居中，媒体节点不恢复输入框
                  this.finishAngleEditor();
                });
              }
            });
          }
        }
      }
      return;
    }

    if (port) {
      // 从左加号拖出连到别的卡片，或从右加号拖出，都从该节点出发
      this.drag = { kind: "connect", from: port.nodeId, cursor: screen, target: null };
      e.preventDefault();
      return;
    }

    if (nodeId) {
      /*
       * 媒体卡拖拽：框选多张后拖其中一张，要整组一起动。
       * 之前无条件 select(nodeId, e.shiftKey) 会清空其他选择 → 只动一张。
       * 已在多选里就保持选择不清空。
       */
      const mediaAlreadySelected = this.store.selection.includes(nodeId);
      if (!mediaAlreadySelected) this.store.select(nodeId, e.shiftKey);
      // 工具栏/输入框/删除按钮等交互区：不进入节点拖拽，也不拦截其默认事件
      const target = e.target as HTMLElement;
        if (
          target.closest(".pcard-no-drag") ||
          target.closest(".pcard-close") ||
          /*
           * 对比卡片的分割线：只有按住那条线才是调对比，不拖卡片。
           * 卡片的其它区域必须能正常拖动移动位置
           * （之前这里拦的是整个 .pcard-compare，导致整张对比卡拖不动）。
           */
          target.closest(".pcard-cmp-handle")
        ) {
          this.drag = { kind: "none" };
          return;
        }
      const origins = new Map<string, Point>();
      const ids = this.store.selection.includes(nodeId)
        ? this.store.selection
        : [nodeId];
      // 编组成员跟随整体移动：被拖节点所在组的全部成员一起纳入
      const group = new Set<string>(ids);
      for (const id of [...ids]) {
        for (const member of this.store.groupMembersOf(id)) group.add(member);
      }
      // 堆叠成员跟随主卡移动：拖一张，整叠一起动
      for (const id of [...group]) {
        const n0 = this.store.nodes.find((x) => x.id === id);
        if (n0?.stackId) {
          for (const m of this.store.stackMembers(n0.stackId)) group.add(m.id);
        }
      }
      group.forEach((id) => {
        const n = this.store.nodes.find((x) => x.id === id);
        if (n) origins.set(id, { x: n.x, y: n.y });
      });
      this.drag = { kind: "node", nodeId, startScreen: screen, origins, moved: false };
      // 工具条跟随：把框原点的拖拽起点更新为本次按下位置
      if (this.marqueeOrigin) this.marqueeOrigin.dragStart = { ...screen };
      e.preventDefault();
      return;
    }

    /*
     * 空白处的拖拽语义：
     *   · 左键拖动 = 平移画布
     *   · Alt + 左键拖动 = 框选（弹出编组 / 模型生成操作条）
     */
    if (e.altKey) {
      this.drag = { kind: "marquee", startScreen: screen };
    } else {
      this.store.clearSelection();
      this.drag = {
        kind: "pan",
        startScreen: screen,
        startCameraX: this.store.camera.x,
        startCameraY: this.store.camera.y,
        moved: false,
      };
    }
    e.preventDefault();
  }

  private onPointerMove(e: PointerEvent): void {
    const drag = this.drag;
    const screen = this.toLocal(e);
    /*
     * 保险：拖拽状态还在，但鼠标按键已经松开（buttons === 0）→
     * 说明是异常中断（HTML5 拖拽吞掉了 pointerup、窗口失焦等）。
     * 这时必须清掉状态，否则鼠标一动就被当成"在拖卡片"，界面直接卡死。
     *
     * 例外：**框选（marquee）不清状态**。
     * WebView2 在 Alt+拖拽时，pointermove 偶尔会读到 buttons===0（Alt 被系统
     * 当作菜单修饰键处理），若这里把 marquee 清掉，框线就永远留在屏幕上、
     * 操作条也不出现（用户反馈"框选 UI 会卡住"）。框选交给真正的 pointerup 收尾，
     * 那里有「框线可见但状态已失效」的兜底。
     */
    if (drag.kind !== "none" && drag.kind !== "marquee" && e.buttons === 0) {
      this.drag = { kind: "none" };
      for (const el of this.cardEls.values()) el.classList.remove("no-anim");
      return;
    }
    /*
     * 空闲态：加号显隐/跟随。
     * 这个处理会遍历所有节点 + 重排端口位置，鼠标一动就跑代价不小。
     * 用 rAF 合并成每帧最多一次（pointermove 触发频率常高于屏幕刷新率）。
     */
    if (drag.kind === "none") {
      this.hoverScreen = screen;
      if (!this.hoverRaf) {
        this.hoverRaf = requestAnimationFrame(() => {
          this.hoverRaf = 0;
          const s = this.hoverScreen;
          if (s) {
            this.updatePortHover(s);
            this.updateEdgeDeleteHover(s);
          }
        });
      }
      return;
    }
    // 拖拽中：隐藏连线圆圈按钮，避免误点
    if (this.hoveredEdgeId) {
      this.hoveredEdgeId = null;
      this.edgeDeleteBtn.classList.remove("is-active");
    }
    this.edgeDeleteBtn.classList.add("is-off");

    if (drag.kind === "pan") {
      const dx = screen.x - drag.startScreen.x;
      const dy = screen.y - drag.startScreen.y;
      if (!drag.moved && Math.hypot(dx, dy) > 4) drag.moved = true;
      // 平移只改变相机，不重建节点 DOM（否则拖动会卡）
      this.applyCameraOnly({
        ...this.store.camera,
        x: drag.startCameraX + dx,
        y: drag.startCameraY + dy,
      });
      // 输入框是 host 上的浮层，不随相机 transform 走，
      // 平移时必须逐帧重新贴到卡片下方，否则会"卡片走了、输入框留在原地"。
      this.repositionPanel();
    } else if (drag.kind === "marquee") {
      this.marquee.style.display = "block";
      const r = rectFromPoints(drag.startScreen, screen);
      Object.assign(this.marquee.style, {
        left: `${r.x}px`,
        top: `${r.y}px`,
        width: `${r.width}px`,
        height: `${r.height}px`,
      });
    } else if (drag.kind === "node") {
      const { scale } = this.store.camera;
      const dx = (screen.x - drag.startScreen.x) / scale;
      const dy = (screen.y - drag.startScreen.y) / scale;
      // 超过阈值才算拖拽（点击时会有 1~2px 抖动，不当成拖拽）
      if (Math.hypot(screen.x - drag.startScreen.x, screen.y - drag.startScreen.y) > 4) {
        drag.moved = true;
      }
      /*
       * 框选工具条跟随：按**屏幕位移**（不是世界位移/scale）移动工具条，
       * 这样它始终贴着被拖的那组卡。每次从原始 rect + 本次绝对位移算，不累积。
       */
      if (drag.moved && this.marqueeOrigin && this.marqueeActions.isVisible) {
        const o = this.marqueeOrigin;
        this.marqueeActions.follow(
          o.rect,
          screen.x - o.dragStart.x,
          screen.y - o.dragStart.y,
        );
      }
      /*
       * 拖拽吸附对齐：把被拖主卡的 左/中/右、上/中/下 6 条线，
       * 和其他卡片的对应线比较，足够近就吸附过去并显示参考线。
       * 只拖一张卡时吸附；多选整组拖动时不做（避免整组被拉偏）。
       */
      let snapDx = 0;
      let snapDy = 0;
      const guideLines: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
      if (drag.origins.size === 1) {
        const dragId = drag.nodeId;
        const origin = drag.origins.get(dragId);
        const dragged = this.store.nodes.find((n) => n.id === dragId);
        if (origin && dragged) {
          const SNAP = 8 / scale; // 屏幕 8px 的吸附阈值（换算到世界）
          const myX = origin.x + dx;
          const myY = origin.y + dy;
          // 我方 6 条线（世界坐标）
          const myLeft = myX;
          const myCX = myX + dragged.width / 2;
          const myRight = myX + dragged.width;
          const myTop = myY;
          const myCY = myY + dragged.height / 2;
          const myBottom = myY + dragged.height;
          // 找最近的 X 吸附 和 Y 吸附
          let bestX: { delta: number; at: number } | null = null;
          let bestY: { delta: number; at: number } | null = null;
          for (const other of this.store.nodes) {
            if (other.id === dragId || other.stackId) continue;
            const oLeft = other.x;
            const oCX = other.x + other.width / 2;
            const oRight = other.x + other.width;
            const oTop = other.y;
            const oCY = other.y + other.height / 2;
            const oBottom = other.y + other.height;
            // X 方向：我方 left/center/right 对 对方 left/center/right
            for (const mine of [myLeft, myCX, myRight]) {
              for (const theirs of [oLeft, oCX, oRight]) {
                const d = theirs - mine;
                if (Math.abs(d) <= SNAP && (!bestX || Math.abs(d) < Math.abs(bestX.delta))) {
                  bestX = { delta: d, at: theirs };
                }
              }
            }
            // Y 方向：我方 top/center/bottom 对 对方 top/center/bottom
            for (const mine of [myTop, myCY, myBottom]) {
              for (const theirs of [oTop, oCY, oBottom]) {
                const d = theirs - mine;
                if (Math.abs(d) <= SNAP && (!bestY || Math.abs(d) < Math.abs(bestY.delta))) {
                  bestY = { delta: d, at: theirs };
                }
              }
            }
          }
          if (bestX) {
            snapDx = bestX.delta;
            // 参考竖线：覆盖被拖卡和对方卡的范围（这里取被拖卡 y 范围）
            guideLines.push({
              x1: bestX.at,
              y1: myY - 40 / scale,
              x2: bestX.at,
              y2: myY + dragged.height + 40 / scale,
            });
          }
          if (bestY) {
            snapDy = bestY.delta;
            guideLines.push({
              x1: myX - 40 / scale,
              y1: bestY.at,
              x2: myX + dragged.width + 40 / scale,
              y2: bestY.at,
            });
          }
        }
      }

      this.store.batch(() => {
        // 拖拽期间关掉 left/top 过渡，保证跟手（展开/收回时才需要动画）
        for (const id of drag.origins.keys()) {
          this.cardEls.get(id)?.classList.add("no-anim");
        }
        drag.origins.forEach((origin, id) => {
          // 多选整组：整组一起吸附（snapDx/snapDy 已算好，单卡时才有值）
          this.store.moveNode(id, origin.x + dx + snapDx, origin.y + dy + snapDy);
        });
      });
      // 画/清对齐参考线
      this.drawAlignGuides(guideLines);
      // 拖动的是当前正在编辑的卡片 → 让面板跟着走，否则输入框会留在原地
      if (drag.nodeId === this.activeNodeId) this.repositionPanel();
    } else if (drag.kind === "connect") {
      drag.cursor = screen;
      const target = hitNode(this.store.nodes, screen, this.store.camera);
      drag.target = target && target !== drag.from ? target : null;
      /*
       * 目标是自己这一叠的其它成员 → 不算目标（避免整叠内部自连）。
       * 目标在别的堆叠里 → 换成那一叠的栈顶（整叠对外是一张卡）。
       */
      const fromNode = this.store.nodes.find((n) => n.id === drag.from);
      if (drag.target && fromNode?.stackId) {
        const sameStack = this.store
          .stackMembers(fromNode.stackId)
          .some((m) => m.id === drag.target);
        if (sameStack) drag.target = null;
      }
      if (drag.target) {
        const tn = this.store.nodes.find((n) => n.id === drag.target);
        if (tn?.stackId) {
          const members = this.store.stackMembers(tn.stackId);
          const top = members[members.length - 1];
          if (top) drag.target = top.id;
        }
      }
      this.render();
    }
  }

  /**
   * 正在生成的任务集合（按节点 id）。
   *
   * 之前是一个全局布尔锁 `generating`：任何一张卡在生成，
   * 其它卡的生成请求都会被 `if (this.generating) return` 悄悄丢掉 ——
   * 用户要求「允许多个窗口同时生成」，所以改成按节点并发：
   *   · 同一张卡重复点 → 仍然拦截（避免重复提交）
   *   · 不同卡 → 互不影响，可以同时跑
   */
  private generatingNodes = new Set<string>();
  /** 该节点是否正在生成 */
  private isGenerating(nodeId: string): boolean {
    return this.generatingNodes.has(nodeId);
  }
  /** 是否有任意生成任务在跑（给面板 busy / 背景网格暂停用） */
  private get hasGenerating(): boolean {
    return this.generatingNodes.size > 0;
  }
  /**
   * 标记某节点开始生成；若该节点已在生成返回 false（调用方应直接 return）。
   * start 交给调用方在真正发请求前调用，finally 里必须调 end。
   */
  private beginGenerate(nodeId: string): boolean {
    if (this.generatingNodes.has(nodeId)) return false;
    this.generatingNodes.add(nodeId);
    // 第一个任务开始：暂停背景网格动画（省 GPU）
    if (this.generatingNodes.size === 1) this.setBgGridPaused(true);
    return true;
  }
  /** 生成结束（无论成败）；最后一个任务结束时恢复全局状态 */
  private endGenerate(nodeId: string): void {
    if (!this.generatingNodes.delete(nodeId)) return;
    if (this.generatingNodes.size === 0) {
      this.setBgGridPaused(false);
      // 最后一个任务收尾：清掉面板 busy（可能残留的失败提示）
      window.setTimeout(() => {
        if (!this.hasGenerating) this.panel.setBusy(false);
      }, 3000);
    }
  }

  /**
   * 面板里只展示两条「最快」工作流：
   *   · MOSS-Image 4步（约 17s，原生支持 edit 变体 → 文生图 / 参考图 / 图生图）
   *   · Krea2 Turbo 3步（约 19s，文生图；有参考图时自动切 Krea2 Edit）
   */
  private readonly LOGICAL_MODELS = [
    {
      key: "moss",
      label: "MOSS",
      t2i: "image-moss-sft-int8-8step",
      i2i: "image-moss-sft-int8-8step", // 同一工作流，靠 mode=edit 接参考图
      i2iMode: "edit",
    },
    {
      key: "krea2",
      label: "Krea2",
      t2i: "image-krea2-turbo",
      i2i: "image-krea2-edit",
      i2iMode: "",
    },
  ] as const;

  /** 拉取网关模型列表，映射成两条逻辑模型绑定到面板 */
  /**
   * 拉取风格 LoRA 目录并写入卡片渲染缓存。
   * 只拉一次；之后 LoRA 卡片直接用缓存渲染。
   */
  private async refreshLoraCatalog(): Promise<void> {
    try {
      const groups = await listStyleLoras();
      setLoraCatalog(groups);
      /*
       * LoRA 卡片本身不再渲染长列表（只剩已选列表），
       * 目录只供选择窗口使用，所以这里不必强制重建卡片。
       * 若选择窗口正好开着，把新目录喂给它。
       */
      if (this.loraPicker?.isOpen) {
        const id = this.loraPickerNodeId;
        const node = id ? this.store.nodes.find((n) => n.id === id) : null;
        this.loraPicker.open(id, groups, node?.loras ?? []);
      }
    } catch (err) {
      console.warn("[canvas] 拉取 LoRA 列表失败:", err);
    }
  }

  private async refreshPanelModels(): Promise<void> {
    /*
     * 先用上次拿到的缓存立刻渲染（面板一开就有模型，不会先空一下），
     * 再后台拉最新列表覆盖。
     */
    if (this.modelCache.length) this.panel.setModels(this.modelCache);
    try {
      const all = await listAllModels();
      /*
       * 直接展示模型家族列表（listModels 已归并成 MOSS/Krea2/Z-Image/Qwen，
       * 每个家族代表是 int8 8步等最快变体），不再二次排序、不再只列两项。
       */
      const visible = all.map((m) => ({
        id: m.id,
        label: m.label,
        available: m.available,
      }));
      this.modelCache = visible;
      this.panel.setModels(visible);
    } catch (err) {
      console.warn("[canvas] 拉取模型列表失败:", err);
      // 拉不到就保留缓存；连缓存都没有才显示「未连接」
      if (!this.modelCache.length) this.panel.setModels([]);
    }
  }

  /**
   * 点击发送 → 调本地 comfyui-gateway 生成图片 → 落盘 → 画布新建卡片并连线。
   *
   * 只允许在「绘画节点」上触发生成；若该节点有连入的图片，则自动走图生图：
   *   · MOSS：同一工作流传 mode=edit
   *   · Krea2：切到 krea2-edit
   */
  /**
   * 3D 模型（Pixal3D）：
   *   · 有输入图（连入的图片 / 自身图片）→ 图生 3D
   *   · 没有输入图但有提示词 → 文生 3D：先用提示词生成一张图，再走 3D 重建
   * 拿到底图后 → 网关 /v1/3d/generations → GLB 落盘 → 回写卡片。
   */
  private async generate3DModel(node: CanvasNode, prompt = ""): Promise<void> {
    // 找输入图：优先连入的图片，其次节点自身 srcPath
    const incoming = this.collectIncomingImages(node.id);
    const ref = incoming[0];
    let mediaPath = ref?.srcPath ?? node.srcPath;
    const text = prompt.trim();

    if (!mediaPath && !text) {
      this.panel.setBusy(false, "输入提示词或连一张图片");
      window.setTimeout(() => {
        if (!this.hasGenerating) this.panel.setBusy(false);
      }, 2200);
      return;
    }

    // 标记本卡开始生成（同卡重复请求已被上面的 isGenerating 拦掉）
    if (!this.beginGenerate(node.id)) return;

    const quality: Model3DQuality = node.model3d?.quality ?? "fast";
    const qLabel = MODEL3D_QUALITIES.find((q) => q.key === quality)?.label ?? "快速";
    const t2i = !mediaPath;
    const t0 = Date.now();
    let stage = t2i ? "文生 3D：生成底图" : `3D 重建（${qLabel}）`;
    /** 面板上的实时耗时提示（卡片上的秒数可能因重绘而不可见） */
    const setProgress = () => {
      const sec = Math.floor((Date.now() - t0) / 1000);
      const mm = Math.floor(sec / 60);
      const ss = sec % 60;
      const spent = mm > 0 ? `${mm}分${ss}秒` : `${ss}秒`;
      this.panel.setBusy(true, `${stage} · 已用 ${spent}`);
    };
    setProgress();
    this.store.setGenerating(node.id, true);
    this.startGenTimer(node.id);
    // 每 3 秒刷新一次面板耗时，让用户知道还在跑
    const progressTimer = window.setInterval(setProgress, 3000);
    try {
      /*
       * 文生 3D：先用生图模型把提示词渲成一张正面图，再拿它做 3D 重建。
       * 提示词补一句「单体、正面、纯色背景」——3D 重建需要干净主体轮廓，
       * 复杂背景会让 Pixal3D 把背景也当成几何重建进去。
       */
      if (t2i && text) {
        stage = "文生 3D：生成底图";
        setProgress();
        const images = await generateImages({
          model: this.LOGICAL_MODELS[0].t2i,
          prompt: `${text}，单体居中，正面视角，全身完整入镜，纯净白底，无背景杂物，三分之四侧面轻微仰角`,
          size: "1024x1024",
          count: 1,
          quality: "1K",
        });
        const b64 = images[0];
        if (!b64) throw new Error("底图生成失败");
        // 底图落盘（同时留作卡片参考）
        mediaPath = await invoke<string>("fs_save_generated_image", {
          base64Data: b64,
          ext: "png",
        });
        stage = "文生 3D：重建模型";
        setProgress();
      }

      stage = `3D 重建（${qLabel}）`;
      setProgress();

      const url = await loadMediaDataUrl(mediaPath);
      const blob = await this.mediaUrlToBlob(url);
      const result = await generate3D({ image: blob, quality });

      // GLB 落盘
      const glbPath = await invoke<string>("fs_save_generated_image", {
        base64Data: result.glbBase64,
        ext: "glb",
      });
      // 预览图（可选）
      let previewPath: string | undefined;
      if (result.previewBase64) {
        previewPath = await invoke<string>("fs_save_generated_image", {
          base64Data: result.previewBase64,
          ext: "png",
        });
      }

      this.store.setNode3D(node.id, {
        glbPath,
        previewPath,
        // 底图作为卡片缩略图（ComfyUI 的预览图是 temp，网关不返回）
        sourceImage: mediaPath,
        stats: result.stats,
        quality,
      });
      this.playConnectPop(node.id);
    } catch (err) {
      console.warn("[canvas] 3D 生成失败:", err);
      const msg = err instanceof Error ? err.message : "3D 生成失败";
      this.panel.setBusy(false, msg.slice(0, 60));
      window.setTimeout(() => {
        if (!this.hasGenerating) this.panel.setBusy(false);
      }, 3000);
    } finally {
      window.clearInterval(progressTimer);
      this.stopGenTimer();
      this.store.setGenerating(node.id, false);
      this.endGenerate(node.id);
      // 还有别的卡在生成时不清除 busy（让它们的进度继续显示）
      if (!this.hasGenerating) this.panel.setBusy(false);
    }
  }

  /**
   * 3D 高斯生成（Apple SHARP 图生 3DGS，约 1 秒）。
   * 只吃「连入的图片」——没有图就提示先连图，不做文生图兜底
   * （SHARP 是单目重建模型，提示词对它没有意义）。
   */
  private async generateSharp3DModel(node: CanvasNode): Promise<void> {
    const incoming = this.collectIncomingImages(node.id);
    const mediaPath = incoming[0]?.srcPath ?? node.srcPath;

    if (!mediaPath) {
      this.store.setGenError(node.id, "先连一张图片，再点卡片生成");
      window.setTimeout(() => this.store.setGenError(node.id, ""), 2400);
      return;
    }
    if (!this.beginGenerate(node.id)) return;

    const t0 = Date.now();
    const setProgress = () => {
      const sec = Math.floor((Date.now() - t0) / 1000);
      this.panel.setBusy(true, `3D 高斯重建（SHARP）· 已用 ${sec}秒`);
    };
    setProgress();
    this.store.setGenerating(node.id, true);
    this.startGenTimer(node.id);
    const progressTimer = window.setInterval(setProgress, 1000);
    try {
      const url = await loadMediaDataUrl(mediaPath);
      const blob = await this.mediaUrlToBlob(url);
      const result = await generateSharp3D({ image: blob });

      const plyPath = await invoke<string>("fs_save_generated_image", {
        base64Data: result.plyBase64,
        ext: "ply",
      });
      this.store.setNodeSharp3D(node.id, {
        plyPath,
        sourceImage: mediaPath,
        stats: result.stats,
      });
      this.playConnectPop(node.id);
    } catch (err) {
      console.warn("[canvas] 3D 高斯生成失败:", err);
      const msg = err instanceof Error ? err.message : "3D 高斯生成失败";
      this.store.setGenError(node.id, msg.slice(0, 60));
      window.setTimeout(() => this.store.setGenError(node.id, ""), 3000);
    } finally {
      window.clearInterval(progressTimer);
      this.stopGenTimer();
      this.store.setGenerating(node.id, false);
      this.endGenerate(node.id);
      if (!this.hasGenerating) this.panel.setBusy(false);
    }
  }

  /**
   * HD 高清处理（从「高清设置卡」触发）：
   *   取源图 → 网关超分 → 落盘 → 新建图片卡片 → 把新卡片移到画布中心。
   *
   * 预设 1K/2K/4K 表示目标短边：先用 Canvas 把源图预缩到「目标 / 倍数」，
   * 再交给固定倍数的超分模型，这样输出尺寸可控且不浪费算力。
   */
  /**
   * 给区域构图卡新增一个小窗口。
   * 自动挑一个不和现有区域重叠的位置（简单网格排布）。
   */
  private addAreaToNode(node: CanvasNode): void {
    const W = 0.34;
    const H = 0.3;
    const existing = node.areas ?? [];
    const overlaps = (x: number, y: number) =>
      existing.some(
        (a) =>
          Math.abs(a.x - x) < (a.w + W) / 2 - 0.02 &&
          Math.abs(a.y - y) < (a.h + H) / 2 - 0.02,
      );
    let x = 0.08;
    let y = 0.08;
    outer: for (let row = 0; row < 5; row++) {
      for (let col = 0; col < 3; col++) {
        const cx = 0.08 + col * (W + 0.04);
        const cy = 0.08 + row * (H + 0.04);
        if (!overlaps(cx, cy)) {
          x = cx;
          y = cy;
          break outer;
        }
      }
    }
    const region: AreaRegion = {
      id: `ar-${Date.now().toString(36)}`,
      x,
      y,
      w: W,
      h: H,
      prompt: "",
    };
    this.store.addArea(node.id, region);
    // 刷新面板上的区域条
    const fresh = this.store.nodes.find((n) => n.id === node.id);
    if (fresh) this.panel.bindAreas(fresh.areas ?? []);
  }

  /**
   * 360 全景卡生成。
   *
   * ERP（等距柱状投影）必须是 2:1，所以这里不读节点的比例/画质，
   * 固定按 2:1 出图；并按「有没有连入图片」自动选工作流和全景 LoRA：
   *   · 有参考图 → image-krea2-360-i2i + Krea2_360_全景_画面延伸
   *   · 无参考图 → image-krea2-360-t2i + Krea2_360_全景_文字生图
   *
   * 用户不用手动挂 LoRA、也不用管比例。
   */
  private async generatePanoNode(node: CanvasNode, prompt: string): Promise<void> {
    const text =
      prompt.trim() ||
      node.params?.prompt?.trim() ||
      "";
    if (!text) {
      this.panel.setBusy(false, "请先写全景描述");
      window.setTimeout(() => {
        if (!this.hasGenerating) this.panel.setBusy(false);
      }, 2000);
      return;
    }

    if (!this.beginGenerate(node.id)) return;
    this.store.setGenerating(node.id, true);
    this.startGenTimer(node.id);

    // 全景固定 2:1；清晰度决定实际像素
    const q = node.params?.quality ?? "2K";

    try {
      const refs = this.collectIncomingImages(node.id);
      const extraLoras = this.collectIncomingLoras(node.id);

      /*
       * 360 全景固定走 Krea2（MOSS 没有等距柱状全景 LoRA，Qwen 版在 12GB 上跑不动）：
       *   · 接了参考图 → 图生全景（image-krea2-360-i2i）
       *   · 没接参考图 → 文生全景（image-krea2-360-t2i）
       */
      const SIZE =
        q === "4K" ? "4096x2048" : q === "1K" ? "1024x512" : "2048x1024";
      const wantI2i = refs.length > 0;

      if (wantI2i) {
        this.panel.setBusy(true, "图生 360 全景…");
        const PANO_LORA = "全景\\Krea2_360_全景_画面延伸.safetensors";
        const blobs: Blob[] = [];
        for (const r of refs) {
          try {
            const url = await loadMediaDataUrl(r.srcPath);
            blobs.push(await this.mediaUrlToBlob(url));
          } catch (err) {
            console.warn("[canvas] 全景参考图读取失败:", r.srcPath, err);
          }
        }
        if (!blobs.length) throw new Error("参考图读取失败");
        const paths = await editImages({
          model: "image-krea2-360-i2i",
          prompt: text,
          size: SIZE,
          count: 1,
          images: blobs,
          // 全景 LoRA 必须挂上，否则出的是普通图
          loras: [{ name: PANO_LORA, strength: 1.0 }, ...extraLoras],
        });
        const p = paths[0];
        if (!p) throw new Error("没有返回图片");
        this.store.setNodeImage(node.id, {
          srcPath: p,
          fileName: `${node.title || "360全景"}.png`,
        });
      } else {
        this.panel.setBusy(true, "文生 360 全景…");
        const PANO_LORA = "全景\\Krea2_360_全景_文字生图.safetensors";
        const paths = await generateImages({
          model: "image-krea2-360-t2i",
          prompt: text,
          size: SIZE,
          count: 1,
          loras: [{ name: PANO_LORA, strength: 1.0 }, ...extraLoras],
        });
        const p = paths[0];
        if (!p) throw new Error("没有返回图片");
        this.store.setNodeImage(node.id, {
          srcPath: p,
          fileName: `${node.title || "360全景"}.png`,
        });
      }
      this.playConnectPop(node.id);
    } catch (err) {
      console.warn("[canvas] 360 全景生成失败:", err);
      const msg = err instanceof Error ? err.message : String(err);
      this.store.setGenError(node.id, msg.slice(0, 90));
      this.panel.setBusy(false, `全景生成失败：${msg.slice(0, 40)}`);
      window.setTimeout(() => {
        if (!this.hasGenerating) this.panel.setBusy(false);
      }, 3000);
    } finally {
      this.stopGenTimer();
      this.store.setGenerating(node.id, false);
      this.endGenerate(node.id);
      if (!this.hasGenerating) this.panel.setBusy(false);
    }
  }

  /**
   * 区域构图生成：用 ComfyUI 原生区域条件节点（遮罩 + ConditioningSetMaskAndCombine）
   * 让每个小窗口真正约束到画面对应位置，而不是把提示词拼成一段文字。
   */
  private async generateAreaNode(node: CanvasNode, areas: AreaRegion[]): Promise<void> {
    if (!this.beginGenerate(node.id)) return;
    this.panel.setBusy(true, `区域生成中…（${areas.length} 个区域）`);
    this.store.setGenerating(node.id, true);
    this.startGenTimer(node.id);
    try {
      // 连入的风格 LoRA 一起带上
      const loras = this.collectIncomingLoras(node.id);
      /*
       * 提示词解析：
       *   输入框里写 "@区域1 一只机械猫 @区域2 黄昏天空"，
       *   就把内容分派给对应的小窗口；
       *   没有 @ 标记的段落作为**整图描述**（scene prompt）。
       *   节点上残留的旧拼接提示词（以「一张完整画面」开头）直接丢弃 ——
       *   Region Genie 看到分区清单会退化成拼贴。
       */
      const raw = node.params?.prompt?.trim() ?? "";
      const parsed = this.panel.parseAreaPrompts(raw);
      const byIndex = new Map(parsed.areas.map((a) => [a.index, a.prompt]));

      const finalAreas = areas.map((a, i) => ({
        ...a,
        prompt: byIndex.get(i)?.trim() || a.prompt.trim(),
      }));
      // 解析后仍没有内容的区域直接跳过（没写内容的区域不参与生成）
      const usable = finalAreas.filter((a) => a.prompt.trim());
      if (!usable.length) {
        throw new Error("请在输入框里用 @区域1… 指定每个区域的内容");
      }

      let scenePrompt = parsed.scenePrompt;
      if (!scenePrompt) {
        const legacy = raw.startsWith("一张完整画面") || raw.startsWith("区域构图");
        scenePrompt = legacy ? "" : raw;
      }

      // 写回节点：让卡片上的小窗口显示各自内容
      for (const a of usable) {
        const prev = node.areas?.find((x) => x.id === a.id)?.prompt;
        if (a.prompt !== prev) this.store.updateArea(node.id, a.id, { prompt: a.prompt });
      }

      const res = await generateAreaImage({
        areas: usable,
        basePrompt: scenePrompt || undefined,
        /*
         * 用面板里选的模型。MOSS 在区域构图下是逐框渲染、会拼成几张独立的图，
         * 所以这里兜底：即使节点上残留 MOSS，也换回 Krea2。
         */
        model: /moss/i.test(node.params?.model ?? "")
          ? "image-krea2-turbo"
          : node.params?.model || "image-krea2-turbo",
        size: sizeForRatio(
          node.params?.ratio ?? "1:1",
          node.params?.quality ?? "1K",
        ),
        loras,
      });
      const path = await invoke<string>("fs_save_generated_image", {
        base64Data: res.imageBase64,
        ext: "png",
      });
      this.store.setNodeImage(node.id, {
        srcPath: path,
        fileName: `${node.title || "区域"}-${areas.length}区.png`,
      });
      this.playConnectPop(node.id);
    } catch (err) {
      console.warn("[canvas] 区域生成失败:", err);
      const msg = err instanceof Error ? err.message : String(err);
      this.store.setGenError(node.id, msg.slice(0, 90));
      this.panel.setBusy(false, `区域生成失败：${msg.slice(0, 40)}`);
      window.setTimeout(() => {
        if (!this.hasGenerating) this.panel.setBusy(false);
      }, 3000);
    } finally {
      this.stopGenTimer();
      this.store.setGenerating(node.id, false);
      this.endGenerate(node.id);
      if (!this.hasGenerating) this.panel.setBusy(false);
    }
  }

  private async hdUpscaleFromCard(hdId: string, hdNode: CanvasNode): Promise<void> {
    /*
     * 去重：pointerdown 与 click 两条路径都会触发，800ms 内只认第一次。
     * 不然一次点击会发起两次超分请求。
     */
    const now = Date.now();
    if (now - (this.hdLastTrigger.get(hdId) ?? 0) < 800) return;
    this.hdLastTrigger.set(hdId, now);

    const cfg = hdNode.hd;
    if (!cfg) {
      this.store.setGenError(hdId, "这张卡还没有高清配置");
      window.setTimeout(() => this.store.setGenError(hdId, ""), 2400);
      return;
    }

    // 源图：优先 hd.sourceId 指向的节点，其次记录的 srcPath
    const srcNode = cfg.sourceId
      ? this.store.nodes.find((n) => n.id === cfg.sourceId)
      : null;
    const srcPath = srcNode?.srcPath ?? cfg.srcPath;
    if (!srcPath) {
      // 高斯卡已经不显示面板：提示直接写到卡片上
      this.store.setGenError(hdId, "找不到源图片");
      window.setTimeout(() => this.store.setGenError(hdId, ""), 2400);
      return;
    }

    if (!this.beginGenerate(hdId)) {
      // 已经在生成中：别静默返回，否则用户以为按钮坏了
      this.store.setGenError(hdId, "这张卡正在处理中…");
      window.setTimeout(() => this.store.setGenError(hdId, ""), 2000);
      return;
    }
    this.panel.setBusy(true, `HD ${cfg.preset} 处理中…（约 30 秒）`);
    this.store.setGenerating(hdId, true);
    this.startGenTimer(hdId);
    try {
      /*
       * 关键：源图必须是**原始字节**，不能走 loadMediaDataUrl
       * （它会把宽图压到 740px，送进超分等于先毁一半画质）。
       * fs_read_media_data_url 在 Rust 侧直接读盘编码，不做任何缩放。
       */
      const rawUrl = await invoke<string>("fs_read_media_data_url", { path: srcPath });
      const blob = dataUrlToBlob(rawUrl);

      /*
       * 预设 → 输出像素尺寸。
       * SeedVR2 工作流用 width/height（节点 4 ImageScale）控制目标大小，
       * 按源图比例换算，保证放大后不拉伸变形。
       */
      let srcNat: { w: number; h: number } | undefined;
      if (srcNode?.mediaNatural) {
        srcNat = { w: srcNode.mediaNatural.width, h: srcNode.mediaNatural.height };
      }
      if (!srcNat) {
        try {
          const probe = new Image();
          probe.src = assetUrlOf(srcPath);
          await probe.decode();
          srcNat = { w: probe.naturalWidth, h: probe.naturalHeight };
        } catch {
          /* 探测失败 → 用工作流默认尺寸 */
        }
      }
      const targetLong = cfg.preset === "1K" ? 1024 : cfg.preset === "2K" ? 2048 : 4096;
      let outW = 2048;
      let outH = 1024;
      if (srcNat && srcNat.w > 0 && srcNat.h > 0) {
        const ratio = srcNat.w / srcNat.h;
        if (ratio >= 1) {
          outW = targetLong;
          outH = Math.max(64, Math.round(targetLong / ratio));
        } else {
          outH = targetLong;
          outW = Math.max(64, Math.round(targetLong * ratio));
        }
      }

      const b64 = await upscaleImage(blob, {
        // 旧卡片可能存着已下线的 image-esrgan-upscale，回退到当前可用的超分工作流
        model: cfg.model === "image-esrgan-upscale" ? "image-seedvr2-upscale" : cfg.model,
        width: outW,
        height: outH,
      });
      const savedPath = await invoke<string>("fs_save_generated_image", {
        base64Data: b64,
        ext: "png",
      });

      // 探测真实尺寸（用 asset 协议读原图，不压缩）
      let nat: { w: number; h: number } | undefined;
      try {
        const img = new Image();
        img.src = assetUrlOf(savedPath);
        await img.decode();
        nat = { w: img.naturalWidth, h: img.naturalHeight };
      } catch {
        /* 尺寸探测失败不影响卡片生成 */
      }
      // 探测失败就退回源图的像素尺寸，保证比例仍然来自「接入进来的那张图」
      if (!nat && srcNode?.mediaNatural) {
        nat = { w: srcNode.mediaNatural.width, h: srcNode.mediaNatural.height };
      }

      /* 新卡片贴在 HD 卡右侧，垂直与 HD 卡居中对齐 */
      const hdGap = Math.round(80 * uiScale());
      const id = this.store.addNode(
        "image",
        {
          x: hdNode.x + hdNode.width + hdGap,
          y: hdNode.y + hdNode.height / 2,
        },
      {
        srcPath: savedPath,
        mediaType: "image",
        fileName: `${srcNode?.fileName || "图片"}-HD-${cfg.preset}.png`,
        // 尺寸已在上面探测过 → 建卡即正确比例
        natural: nat ? { width: nat.w, height: nat.h } : undefined,
      },
    );
      // 挂上前后对比：原图 vs 高清图
      this.store.setCompare(id, srcPath, savedPath);
      this.store.select(id, false);
      this.playConnectPop(id);

      /*
       * addNode 的坐标是**卡片中心**，所以这里再按左上角贴一次：
       * 左边缘 = HD 卡右边缘 + 间距，纵向与 HD 卡居中对齐。
       */
      const placed = this.store.nodes.find((n) => n.id === id);
      if (placed) {
        this.store.moveNode(
          id,
          hdNode.x + hdNode.width + hdGap,
          hdNode.y + (hdNode.height - placed.height) / 2,
        );
      }

      // 把新卡片移到画布中心（不弹输入框）
      const created = this.store.nodes.find((n) => n.id === id);
      if (created) this.centerCardWithPanel(created, false);
    } catch (err) {
      console.warn("[canvas] HD 处理失败:", err);
      const msg = err instanceof Error ? err.message : "HD 处理失败";
      // 失败提示写在卡片上（面板不再显示）
      this.store.setGenError(hdId, msg.slice(0, 60));
      window.setTimeout(() => this.store.setGenError(hdId, ""), 3600);
    } finally {
      this.stopGenTimer();
      this.store.setGenerating(hdId, false);
      this.endGenerate(hdId);
      if (!this.hasGenerating) this.panel.setBusy(false);
    }
  }

  /**
   * 把相机对准某个节点（供 Agent 的 focus 命令用）。
   * 节点不在场或 id 无效时返回 false。
   */
  focusOnNode(nodeId: string): boolean {
    const node = this.store.nodes.find((n) => n.id === nodeId);
    if (!node) return false;
    this.centerNode({ x: node.x + node.width / 2, y: node.y + node.height / 2 });
    return true;
  }

  /**
   * 供 Agent（画布命令）触发生成。
   *
   * Agent 通过 .mori/canvas.jsonl 下发 generate 命令，由这里真正调 ComfyUI 出图。
   * 不传 nodeId 时用当前选中节点；节点必须是绘图类（draw / image / video）。
   */
  async generateForAgent(
    nodeId: string | undefined,
    prompt: string,
    opts?: { model?: string; quality?: Quality; ratio?: Ratio; count?: number },
  ): Promise<{ ok: boolean; nodeId?: string; error?: string }> {
    /*
     * 目标节点正在生成时明确报错，不要静默返回 ok:true。
     * 之前用全局 this.generating：任何一张卡在生成，Agent 都不能再发起 ——
     * 现在改成按节点判断，只有「目标卡自己正忙」才拒绝，
     * 其它卡的生成不影响。
     */
    let id = nodeId || this.activeNodeId || "";
    if (!id) {
      const images = this.store.nodes.filter((n) => n.kind === "image" || n.kind === "draw");
      const newest = images.reduce<typeof images[number] | null>(
        (best, n) => (!best || (n.bornAt ?? 0) > (best.bornAt ?? 0) ? n : best),
        null,
      );
      id = newest?.id ?? "";
    }
    if (!id) return { ok: false, error: "画布上没有可用的图片节点" };
    if (this.isGenerating(id)) {
      return { ok: false, nodeId: id, error: "这张卡正在生成中，请稍后" };
    }
    const node = this.store.nodes.find((n) => n.id === id);
    if (!node) return { ok: false, error: `找不到节点 ${id}` };

    /*
     * 区域构图卡：走真正的区域条件生成（遮罩 + ConditioningSetMaskAndCombine），
     * 而不是把区域提示词拼成一段文字。
     */
    if (node.kind === "area") {
      // 区域内容可能写在输入框（@区域1…），所以传全部区域由 generateAreaNode 解析
      const all = node.areas ?? [];
      if (!all.length) return { ok: false, error: "请先添加区域" };
      try {
        await this.generateAreaNode(node, all);
        return { ok: true, nodeId: id };
      } catch (err) {
        return {
          ok: false,
          nodeId: id,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // 360 全景卡：固定 2:1，自动挂全景 LoRA
    if (node.kind === "pano") {
      try {
        await this.generatePanoNode(node, prompt);
        return { ok: true, nodeId: id };
      } catch (err) {
        return {
          ok: false,
          nodeId: id,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const text = prompt.trim();
    if (!text) return { ok: false, error: "提示词为空" };

    const nodeParams = node.params ?? defaultGenerationParams();

    // 先把提示词写进节点参数，UI 上也能看到
    this.store.updateParams(id, {
      prompt: text,
      ...(opts?.model ? { model: opts.model } : {}),
      ...(opts?.quality ? { quality: opts.quality } : {}),
      ...(opts?.ratio ? { ratio: opts.ratio } : {}),
    });

    const params: GenerationParams = {
      prompt: text,
      model: opts?.model ?? nodeParams.model ?? this.LOGICAL_MODELS[0].key,
      quality: opts?.quality ?? nodeParams.quality ?? "2K",
      ratio: opts?.ratio ?? nodeParams.ratio ?? "1:1",
      count: opts?.count ?? nodeParams.count ?? 1,
      seed: nodeParams.seed ?? null,
      useSeed: nodeParams.useSeed ?? false,
      transparent: nodeParams.transparent ?? false,
    };

    try {
      await this.handleGenerate(params, { nodeId: id, allowMedia: true });
      return { ok: true, nodeId: id };
    } catch (err) {
      return {
        ok: false,
        nodeId: id,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * 精准修改模式下同步原版输入框：
   * 框好选区后把面板显示出来（绑当前卡参数、提示词留空让用户写），
   * 并把**每个选区的裁剪缩略图**放到输入框上方（可 @ 引用）。
   */
  private syncInpaintPanel(): void {
    const id = this.inpaintSourceId;
    if (!id) return;
    if (!this.inpaintRegions.length) {
      this.panel.hide();
      return;
    }
    const node = this.store.nodes.find((n) => n.id === id);
    if (!node) return;
    const el = this.cardEls.get(id);
    if (!el) return;
    // 用原版输入框：绑定这张卡的参数，但提示词清空（用户写"这块改成什么"）
    this.activeNodeId = id;
    this.panel.bindKind(node.kind);
    this.panel.bindParams({
      ...(node.params ?? defaultGenerationParams()),
      prompt: "",
    });
    this.panel.bindReferences([]);
    /*
     * 选区缩略图条（@选区1…）。
     *
     * 这里**不做 canvas 裁剪、不读 data URL**：
     *   · canvas 画 asset:// 图片会被判定跨域污染，toDataURL 直接抛 SecurityError，
     *     结果每张缩略图都是空串 → 输入框上那一排全是纯黑块（用户反馈）；
     *   · 读 base64 又慢（点按钮会卡）。
     * 改成把原图 URL + 选区矩形交给面板，用 CSS 的
     * background-size / background-position 裁出那一块，纯渲染、零开销。
     */
    const assetUrl = node.srcPath ? assetUrlOf(node.srcPath) : "";
    this.panel.bindInpaintRegions(
      this.inpaintRegions.map((r, i) => ({
        id: `sel-${i}`,
        name: `选区${i + 1}`,
        src: assetUrl,
        region: r,
      })),
    );
    const hostRect = this.host.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    this.panel.show({
      left: r.left - hostRect.left,
      top: r.top - hostRect.top,
      width: r.width,
      height: r.height,
    });
    // 卡片态：输入框缩成一小条贴在卡片下方；输入态：放大贴视口底部
    if (this.inpaintMode === "input") this.placePanelBottom();
    else this.placePanelCompact(node);
  }

  /**
   * 进入专注模式：主窗口（画布）缩小、输入框放大并移到视口底部。
   *
   * 用户要求「点下方的输入框 → 窗口缩小、输入框放大」。
   *
   * 关键：**画布缩小用相机缩放实现，不能用 CSS transform** ——
   * CSS transform 会让卡片屏幕矩形变形，而面板是按卡片矩形定位的，
   * 两套坐标系脱节 → 输入框飞到角落（用户反馈的 bug）。
   * 用相机缩放后卡片矩形始终正确，面板定位自然跟随。
   */
  /**
   * 精准修改的双态切换（用户 2026-12-14 要求）：
   *
   *   · **卡片态**（inpaint-card）：镜头对准卡片，卡片**居中放大**到半屏，
   *     输入框**缩成一小条**贴在卡片下方（只留一点，方便看到内容）。
   *   · **输入态**（inpaint-input）：卡片**缩小**，镜头**移动到输入框的位置**，
   *     输入框放大，方便专心写提示词。
   *
   * 点击输入框 → 切到输入态；点击卡片 → 切回卡片态（镜头回到卡片位置并放大）。
   * 只在精准修改功能里生效。
   */
  private enterInpaintFocus(): void {
    if (!this.inpaintRegions.length) return;
    const id = this.inpaintSourceId;
    if (!id) return;
    const node = this.store.nodes.find((n) => n.id === id);
    if (!node) return;

    const mode = this.inpaintMode === "input" ? "input" : "card";
    this.inpaintMode = mode;
    document.body.classList.toggle("inpaint-input", mode === "input");
    document.body.classList.toggle("inpaint-card", mode === "card");

    const vr = this.viewport.getBoundingClientRect();
    if (vr.width < 1 || vr.height < 1) return;

    if (mode === "card") {
      /*
       * 卡片态：镜头对准卡片 → 卡片居中并放大到半屏。
       * 缩放取「宽度占视口 55% / 高度占 60%」的较小值，保证整卡可见。
       */
      const scale = Math.max(
        0.2,
        Math.min(
          (vr.width * 0.55) / Math.max(1, node.width),
          (vr.height * 0.6) / Math.max(1, node.height),
        ),
      );
      this.animateCameraTo(
        cameraCenteringOn(
          this.store.camera,
          nodeCenter(node),
          { width: vr.width, height: vr.height },
          scale,
        ),
        420,
      );
      // 输入框缩成一小条，贴在卡片下方
      this.placePanelCompact(node);
    } else {
      /*
       * 输入态：卡片缩小，镜头移动到**输入框的位置**（输入框在视口底部）。
       * 缩放用**绝对值公式**（不是「当前 × 系数」）——
       * 后者在卡片态/输入态反复切换时会逐次累减，越切越小。
       */
      const focusScale = Math.max(
        0.18,
        Math.min(
          (vr.width * 0.3) / Math.max(1, node.width),
          (vr.height * 0.34) / Math.max(1, node.height),
        ),
      );
      // 镜头目标：卡片中心移到视口上半部（给底部输入框留空间）
      const target: Camera = {
        x: vr.width * 0.5 - nodeCenter(node).x * focusScale,
        y: vr.height * 0.3 - nodeCenter(node).y * focusScale,
        scale: focusScale,
      };
      this.animateCameraTo(target, 420);
      // 输入框放大，固定在视口底部
      this.placePanelBottom();
    }
  }

  /**
   * 卡片态的输入框：缩成一小条，固定在**视口底部居中**。
   *
   * 之前是贴在「卡片下方」—— 但卡片在卡片态被放大到半屏，
   * 底边已经接近视口底部，再往下贴就整条跑到视口外，
   * 表现就是"框选后输入框没了"（用户反馈）。
   * 固定贴视口底部才能保证一定可见。
   */
  private placePanelCompact(_node: CanvasNode): void {
    const hostRect = this.host.getBoundingClientRect();
    const vr = this.viewport.getBoundingClientRect();
    if (hostRect.width < 1) return;
    // 和 CSS 的 body.inpaint-card .ppanel 宽度一致
    const panelW = 320;
    const panelH = this.panel.measure().height || 64;
    // 底边留 16px
    let panelTop = vr.bottom - hostRect.top - panelH - 16;
    // 兜底：绝不超过视口顶部
    panelTop = Math.max(vr.top - hostRect.top + 8, panelTop);
    this.panel.placeAt(panelW, hostRect.width / 2, panelTop);
  }

  /**
   * 把精准修改的框选层挂到卡片上。
   *
   * 关键：锚点用**图片容器**（.pcard-media-holder），不是整张卡 ——
   * 卡片里的图是 contain 显示在 holder 里，用整卡当锚点会让
   * 选区层的图和卡片的图错位，看起来像"重影"。
   *
   * 用 asset:// URL（不读 IPC），避免点按钮时卡顿。
   */
  private applyInpaintEditor(
    card: HTMLElement,
    cardId: string,
    node: CanvasNode,
    assetUrl: string,
  ): void {
    if (!card.isConnected || this.inpaintSourceId !== cardId) return;
    const holder = card.querySelector<HTMLElement>(".pcard-media-holder") ?? card;
    this.inpaintEditor.show(
      holder,
      assetUrl,
      node.mediaNatural
        ? { w: node.mediaNatural.width, h: node.mediaNatural.height }
        : undefined,
    );
    // 进入「卡片态」：镜头对准卡片，输入框缩成一小条
    document.body.classList.add("inpaint-card");
    document.body.classList.remove("inpaint-input");
    this.inpaintMode = "card";
  }

  /**
   * 把面板放到视口底部居中（输入态用）
   */
  private placePanelBottom(): void {
    const hostRect = this.host.getBoundingClientRect();
    const vr = this.viewport.getBoundingClientRect();
    const width = Math.min(
      PromptPanel.PANEL_WIDTH * uiScale(),
      hostRect.width - 32,
    );
    const panelH = this.panel.measure().height || 160;
    // 底边留 24px
    const panelTop = vr.bottom - hostRect.top - panelH - 24;
    this.panel.placeAt(width, hostRect.width / 2, panelTop);
  }

  /** 退出精准修改的双态（发送 / 取消 / 关闭时调用） */
  private exitInpaintFocus(): void {
    document.body.classList.remove("inpaint-input", "inpaint-card");
    this.inpaintMode = "card";
    // 相机还原到进入精准修改之前
    const before = this.inpaintCameraBefore;
    if (before) {
      this.inpaintCameraBefore = null;
      this.animateCameraTo(before, 420);
    }
    // 面板回到卡片下方（取消缩放）
    const id = this.inpaintSourceId;
    if (id) {
      const el = this.cardEls.get(id);
      if (el) {
        const hostRect = this.host.getBoundingClientRect();
        const r = el.getBoundingClientRect();
        this.placePanelQuiet(
          r.left - hostRect.left,
          r.top - hostRect.top,
          r.width,
          r.height,
        );
      }
    }
  }

  /** 发一次 inpaint 请求（本地 ComfyUI 的 qwen repaint 工作流） */
  private async runInpaintRequest(
    srcBlob: Blob,
    maskBlob: Blob,
    prompt: string,
    nat: { w: number; h: number },
  ): Promise<string[]> {
    return editImages({
      model: "image-qwen21",
      /*
       * 变体名是 **repaint**（不是 inpaint）——
       * 网关 registry 里 image-qwen21 的变体为：t2i / edit / outpaint / remove /
       * repaint / upscale。repaint 就是「原图 + 二值蒙版」的区域重绘。
       */
      mode: "repaint",
      prompt,
      size: `${nat.w}x${nat.h}`,
      count: 1,
      images: [srcBlob],
      mask: maskBlob,
    });
  }

  /**
   * 精准修改（局部重绘）。
   *
   * 流程：
   *   1. 用当前卡的图片 + 框选区域生成二值蒙版（白=改，黑=留）
   *   2. 走 ComfyUI 的 Qwen inpaint 工作流（mode=inpaint，原图 + 蒙版两张）
   *   3. 结果写回**同一张卡**（就地替换），并播放赛博朋克马赛克揭示动画
   *
   * @param regions 框选的区域列表
   * @param prompt 用户在框选后的输入框里填写的「这块要改成什么」
   * @param parsed  按 @选区N 切分后的提示词（各选区独立内容 + 整图描述）
   */
  private async runInpaint(
    cardId: string,
    regions: InpaintRegion[],
    prompt: string,
    parsed?: {
      selections: Array<{ index: number; prompt: string }>;
      scenePrompt: string;
    },
  ): Promise<void> {
    const node = this.store.nodes.find((n) => n.id === cardId);
    if (!node?.srcPath) return;
    const cardEl = this.cardEls.get(cardId);
    if (!cardEl) return;

    const nat = node.mediaNatural
      ? { w: node.mediaNatural.width, h: node.mediaNatural.height }
      : { w: 1024, h: 1024 };

    /*
     * 每个选区用各自的提示词，逐个重绘（顺序执行：后一个基于前一个的结果）。
     *   · @选区N 后面写的内容 → 只作用于该选区
     *   · 没写 @ 的整图描述 → 所有选区共用
     */
    const perRegion = regions.map((_, i) => {
      const own = parsed?.selections.find((s) => s.index === i)?.prompt?.trim();
      const scene = parsed?.scenePrompt?.trim() ?? "";
      return own || scene || prompt;
    });
    // 所有选区提示词都一样 → 合并成一次请求（省时间）
    const uniform = perRegion.every((p) => p === perRegion[0]);

    if (!this.beginGenerate(cardId)) return;
    this.panel.setBusy(true);
    this.store.setGenerating(cardId, true);
    this.startGenTimer(cardId);

    try {

      // 原图 → Blob
      const srcUrl = await loadMediaDataUrl(node.srcPath);
      let srcBlob = await (await fetch(srcUrl)).blob();
      let lastSaved = "";

      if (uniform) {
        // 一次请求：所有选区合并到同一张蒙版
        const maskBlob = await makeMaskBlob(regions, nat.w, nat.h);
        const images = await this.runInpaintRequest(srcBlob, maskBlob, perRegion[0], nat);
        if (!images.length) throw new Error("重绘没有返回图片");
        lastSaved = await invoke<string>("fs_save_generated_image", {
          base64Data: images[0],
          ext: "png",
        });
      } else {
        // 逐个选区重绘：每个选区一张独立蒙版 + 各自提示词
        for (let i = 0; i < regions.length; i++) {
          const maskBlob = await makeMaskBlob([regions[i]], nat.w, nat.h);
          const images = await this.runInpaintRequest(srcBlob, maskBlob, perRegion[i], nat);
          if (!images.length) throw new Error("重绘没有返回图片");
          lastSaved = await invoke<string>("fs_save_generated_image", {
            base64Data: images[0],
            ext: "png",
          });
          // 下一轮基于上一轮的结果
          const nextUrl = await loadMediaDataUrl(lastSaved);
          srcBlob = await (await fetch(nextUrl)).blob();
        }
      }
      const saved = lastSaved;

      this.stopGenTimer();
      this.store.setGenerating(cardId, false);
      /* 精准修改完成：先换图，再播「漂浮光线」转场 */
      this.store.setNodeImage(cardId, {
        srcPath: saved,
        fileName: node.fileName || `精准修改-${Date.now()}.png`,
      });
      // 重新探测尺寸（保持中心不动的校准逻辑在 store 里）
      void invoke<[number, number]>("fs_probe_image_size", { path: saved })
        .then((size) => {
          if (size && size[0] > 0 && size[1] > 0) {
            this.store.applyMediaNaturalSize(cardId, size[0], size[1]);
          }
        })
        .catch(() => {
          /* 忽略 */
        });
      playDoneSound();
      // 揭示动画统一由 production-card 的 revealOnce 在图片首次渲染时播放
    } catch (err) {
      console.error("[canvas] 精准修改失败:", err);
      const msg = err instanceof Error ? err.message : String(err);
      this.stopGenTimer();
      this.store.setGenerating(cardId, false);
      this.store.setGenError(cardId, msg.slice(0, 90));
      this.panel.setBusy(false, `精准修改失败：${msg.slice(0, 40)}`);
    } finally {
      this.endGenerate(cardId);
      window.setTimeout(() => {
        if (!this.hasGenerating) this.panel.setBusy(false);
      }, 2000);
    }
  }

  /**
   * 赛博朋克马赛克揭示动画：
   * 在卡片上盖一层霓虹马赛克，约 1.05s 后开始淡出，
   * 淡出开始时执行 swap（把新图换进去），于是用户看到"马赛克碎开露出新画面"。
   */
  private async handleGenerate(
    params: GenerationParams,
    opts?: { nodeId?: string; allowMedia?: boolean },
  ): Promise<void> {
    const prompt = params.prompt.trim();
    const sourceId = opts?.nodeId ?? this.activeNodeId;
    const sourceKind = sourceId
      ? this.store.nodes.find((n) => n.id === sourceId)?.kind
      : undefined;
    // 3D 高斯卡不吃提示词（SHARP 是单目重建），其余卡片必须有提示词
    if (!prompt && sourceKind !== "sharp3d") return;
    // 同一张卡正在生成 → 忽略重复提交；不同卡可以同时生成
    if (sourceId && this.isGenerating(sourceId)) return;
    const sourceNode = sourceId
      ? this.store.nodes.find((n) => n.id === sourceId)
      : null;

    // 3D 模型节点：图生 3D（有图）或文生 3D（无图时用提示词先生成底图）
    if (sourceNode?.kind === "model3d") {
      await this.generate3DModel(sourceNode, prompt);
      return;
    }
    // 3D 高斯卡：点卡片直接生成，不吃输入框的提示词
    if (sourceNode?.kind === "sharp3d") {
      await this.generateSharp3DModel(sourceNode);
      return;
    }
    /*
     * 区域构图卡：输入框的发送按钮 = 按区域生成。
     * 区域内容来自输入框里的 @区域1…，整图描述是其余文字。
     */
    if (sourceNode?.kind === "area") {
      const all = sourceNode.areas ?? [];
      if (!all.length) {
        this.panel.setBusy(false, "请先添加小窗口");
        window.setTimeout(() => {
          if (!this.hasGenerating) this.panel.setBusy(false);
        }, 2000);
        return;
      }
      await this.generateAreaNode(sourceNode, all);
      return;
    }

    /*
     * 360 全景卡：固定 2:1，自动选工作流与全景 LoRA。
     * 有连入图片 → 图生全景；没有 → 文生全景。
     */
    if (sourceNode?.kind === "pano") {
      await this.generatePanoNode(sourceNode, prompt);
      return;
    }

    // 图片 / 视频节点的输入框用于「图生图 / 编辑」：以自身图片为底图
    const allowMedia = opts?.allowMedia === true;
    const isMediaNode = sourceNode?.kind === "image" || sourceNode?.kind === "video";
    const kindOk =
      !!sourceNode &&
      (sourceNode.kind === "draw" ||
        (allowMedia && isMediaNode) ||
        // 从图片/视频节点下方的输入框发送时，自动允许（自身图作参考）
        isMediaNode);
    if (!sourceNode || !kindOk) {
      this.panel.setBusy(false, "请在绘画节点上使用生成");
      window.setTimeout(() => {
        if (!this.hasGenerating) this.panel.setBusy(false);
      }, 2000);
      return;
    }

    if (!this.beginGenerate(sourceNode.id)) return;
    this.panel.setBusy(true);
    // 卡片进入「生成中」动画（海浪 + 进度条 + 环绕光条 + 每秒计时）
    this.store.setGenerating(sourceNode.id, true);
    this.startGenTimer(sourceNode.id);

    try {
      // 逻辑模型（moss / krea2），缺省取第一个
      const modelKey = params.model?.trim() || this.LOGICAL_MODELS[0].key;
      /*
       * 支持两种写法：
       *   · 逻辑键 moss / krea2 → 走 LOGICAL_MODELS 映射（含 edit 变体）
       *   · 完整工作流 id（如 image-krea2-turbo）→ 直接透传给网关
       */
      const lm = this.LOGICAL_MODELS.find((m) => m.key === modelKey);
      /** 文生图实际使用的工作流 id */
      const t2iWorkflow = lm ? lm.t2i : modelKey;

      // 连入的参考图 → 图生图
      let refs = this.collectIncomingImages(sourceNode.id);
      /*
       * 只有「图片 / 视频」节点才把自身图片当底图（它的输入框本来就是编辑自己）。
       * 绘画卡（draw）自己出过图后也带 srcPath，但那只是上一次的结果 ——
       * 再点生成应该是按当前比例重新文生图，不能拿旧图去做图生图，
       * 否则会走进编辑工作流、忽略比例（实测出的是 832x1216 默认竖图）。
       */
      const ownAsRef =
        (sourceNode.kind === "image" || sourceNode.kind === "video") &&
        sourceNode.srcPath &&
        sourceNode.mediaType === "image";
      if (!refs.length && ownAsRef) {
        refs = [
          {
            id: sourceNode.id,
            srcPath: sourceNode.srcPath!,
            name: sourceNode.fileName || sourceNode.title || "底图",
          },
        ];
      }
      const size = sizeForRatio(params.ratio, params.quality);

      // 连入的 LoRA 卡片 → 生成时带上（网关插到模型加载器后面）
      const loras = this.collectIncomingLoras(sourceNode.id);

      let images: string[];
      if (refs.length) {
        /**
         * MOSS 的 edit 变体要同时加载 5GB UNet + 9GB 文本编码器，
         * 12GB 显存的机器会显存打满直到超时；所以参考图模式统一走 Krea2 Edit，
         * 保证「文生图 / 参考图生图 / 图生图」都能真正出图。
         */
        // 有逻辑映射就走它的 edit 变体；直接指定工作流 id 时用它自己做图生图
        const i2iModel =
          lm?.key === "moss"
            ? "image-krea2-edit"
            : lm
              ? lm.i2i
              : t2iWorkflow;
        const i2iMode = lm?.key === "moss" ? "" : lm?.i2iMode || "";

        // 读取参考图字节，作为 multipart 上传
        const blobs: Blob[] = [];
        for (const r of refs) {
          try {
            // loadMediaDataUrl 返回的是「显示用 URL」（可能是 blob: / asset: / data:）
            const url = await loadMediaDataUrl(r.srcPath);
            blobs.push(await this.mediaUrlToBlob(url));
          } catch (err) {
            console.warn("[canvas] 参考图读取失败:", r.srcPath, err);
          }
        }
        if (!blobs.length) throw new Error("参考图读取失败");
        images = await editImages({
          model: i2iModel,
          mode: i2iMode || undefined,
          prompt,
          size,
          count: params.count ?? 1,
          images: blobs,
          loras,
        });
      } else {
        /*
         * 外部 API 分支：参考图必须一起传过去。
         *
         * 之前这里只给本地 editImages 喂了参考图，外部 API 完全没带 ——
         * 所以「外部厂商 + 参考图」时服务端根本收不到图（65535 还会报
         * reference_image_unfetchable / 退化成纯文生图）。
         * 这里把参考图读成 data URI 一起传（本地图片没有公网 URL）。
         */
        const refDataUris: string[] = [];
        for (const r of refs.slice(0, 16)) {
          try {
            // 必须是 data URI：blob:/asset: 外部 API 取不到
            const url = await loadMediaAsDataUri(r.srcPath);
            if (url && url.startsWith("data:")) refDataUris.push(url);
          } catch (err) {
            console.warn("[canvas] 参考图读取失败:", r.srcPath, err);
          }
        }
        images = await generateImages({
          model: t2iWorkflow,
          prompt,
          size,
          count: params.count ?? 1,
          quality: params.quality,
          loras,
          refImages: refDataUris,
        });
      }
      if (!images.length) throw new Error("网关没有返回图片");

      /*
       * 保存所有生成的图片。
       * count 可能 >1（"…"里可设 1~4 张），之前只存了 images[0] 第一张，
       * 导致「设了多张 / 连点两次」时只出一张。
       */
      const paths: string[] = [];
      for (let i = 0; i < images.length; i++) {
        const p = await invoke<string>("fs_save_generated_image", {
          base64Data: images[i],
          ext: "png",
        });
        paths.push(p);
      }
      // 豆包 CLI 视频返回的是本地文件路径（mp4/webm），不是 data URI，直接当产物路径
      if (t2iWorkflow.startsWith("doubao-video-")) {
        paths.length = 0;
        for (const raw of images) {
          if (raw.startsWith("data:") || raw.startsWith("http")) continue;
          paths.push(raw);
        }
        if (!paths.length) throw new Error("豆包 CLI 未返回视频文件");
      }
      const stamp = new Date()
        .toLocaleTimeString("zh-CN", { hour12: false })
        .replace(/:/g, "");
      this.stopGenTimer();

      /*
       * 结果归属：
       *   · 第一张：绘图卡还没有图 → 挂在这张绘图卡上；否则新建结果卡。
       *   · 其余每张各新建一张结果卡。
       *   · 多张统一叠成一叠，并「自动展开」，这样一次生成 / 连点多次都能立刻看全；
       *     想整齐叠成一叠时点一下栈顶即可收起。
       */
      const newIds: string[] = [];
      /*
       * 先并行探测所有结果图的尺寸，再决定建卡/挂图 ——
       * 卡片第一帧就是真实比例，揭示动画不会跑在占位尺寸上。
       */
      const resultNats = await Promise.all(
        paths.map(async (p) => {
          if (t2iWorkflow.startsWith("doubao-video-")) return null;
          try {
            const size = await invoke<[number, number]>("fs_probe_image_size", { path: p });
            return size && size[0] > 0 && size[1] > 0 ? size : null;
          } catch {
            return null;
          }
        }),
      );
      const firstToSource = !sourceNode.srcPath;
      if (firstToSource) {
        this.store.setNodeImage(sourceNode.id, {
          srcPath: paths[0],
          fileName: `生成-${stamp}-1.png`,
        });
        // 换图后同一段同步代码里立刻校准，避免先占位再变形
        const nat0 = resultNats[0];
        if (nat0) this.store.applyMediaNaturalSize(sourceNode.id, nat0[0], nat0[1]);
        this.playConnectPop(sourceNode.id);
        newIds.push(sourceNode.id);
      }
      const cx = sourceNode.x + sourceNode.width / 2;
      const cy = sourceNode.y + sourceNode.height / 2;
      for (let i = firstToSource ? 1 : 0; i < paths.length; i++) {
        const off = newIds.length * 26;
        const nat = resultNats[i];
        const rid = this.store.addNode(
          "image",
          { x: cx + off, y: cy + off },
          {
            srcPath: paths[i],
            mediaType: t2iWorkflow.startsWith("doubao-video-") ? "video" : "image",
            fileName: t2iWorkflow.startsWith("doubao-video-")
              ? `豆包视频-${stamp}-${i + 1}${paths[i].split(".").pop() ? "." + paths[i].split(".").pop() : ".mp4"}`
              : `生成-${stamp}-${i + 1}.png`,
            natural: nat ? { width: nat[0], height: nat[1] } : undefined,
          },
        );
        this.store.markEntered(rid);
        newIds.push(rid);
      }

      const base = sourceNode.stackId
        ? this.store.stackMembers(sourceNode.stackId)
        : [sourceNode];
      const allIds = [...new Set([...base.map((n) => n.id), ...newIds])];
      if (allIds.length > 1) {
        /*
         * 用户要的堆叠规则：
         *   · **最新生成的图 = 主卡**，显示在最上层（替换掉之前那张的视觉位置）
         *   · 老的卡（含绘画源卡、历次生成结果）压在它下面
         *   · 连线一直锚在「最上面那张」上
         *
         * 位置锚点仍然是源卡（原堆叠的位置）—— 整叠不该跳位置，
         * 只是新图叠到最上层。所以 mainId = 最新图，anchorId = 源卡。
         */
        const newestId = newIds.length
          ? newIds[newIds.length - 1]
          : sourceNode.id;
        const sid = this.store.stackNodes(allIds, newestId, sourceNode.id);
        /*
         * 生成后**保持收起（堆叠在一起）**：
         *   · 新生成的那张 = 主卡，就在原来那张卡的位置显示
         *   · 老图压在下面一层（只露出一点边），最下面是"最老"的
         *   · 每次生成都这样累加：新的永远在最上面
         *
         * 不要自动展开 —— 展开会把卡片铺开、位置全变（用户明确要"堆叠在一起"）。
         * 想看全部时点一下 ×N 角标展开即可。
         */
        if (sid) this.store.setStackExpanded(sid, false);
      }
      const lastId = newIds.length ? newIds[newIds.length - 1] : sourceNode.id;
      this.store.select(lastId, false);
      this.playConnectPop(lastId);
      // 揭示动画统一由 production-card 的 revealOnce 在图片首次渲染时播放
    } catch (err) {
      console.error("[canvas] 生成失败:", err);
      const msg = err instanceof Error ? err.message : String(err);
      this.stopGenTimer();
      this.store.setGenerating(sourceNode.id, false);
      // 把原因留在卡片上，避免「点了没反应」式的静默失败
      this.store.setGenError(sourceNode.id, msg.slice(0, 90));
      // 还有别的卡在生成 → 不要抢面板的 busy 状态（否则别的卡进度被清掉）
      if (!this.hasGenerating) {
        this.panel.setBusy(false, `生成失败：${msg.slice(0, 40)}`);
      }
      this.endGenerate(sourceNode.id);
      window.setTimeout(() => {
        if (!this.hasGenerating) this.panel.setBusy(false);
      }, 3000);
      return;
    }

    this.endGenerate(sourceNode.id);
    // 还有别的卡在生成时，不清除 busy、不放完成音（避免误导）
    if (!this.hasGenerating) {
      this.panel.setBusy(false);
      playDoneSound();
    }
  }

  /**
   * 收集连入本节点的 LoRA 卡片配置（用于生成时注入）。
   * 一张卡片只能选一个 LoRA；多个 LoRA 卡片可叠加。
   */
  private collectIncomingLoras(nodeId: string): Array<{ name: string; strength: number }> {
    const out: Array<{ name: string; strength: number }> = [];
    const seen = new Set<string>();
    for (const edge of this.store.edges) {
      if (edge.to !== nodeId) continue;
      const src = this.store.nodes.find((n) => n.id === edge.from);
      if (!src || src.kind !== "lora") continue;
      // 一张 LoRA 卡片可带多个 LoRA，全部收集
      for (const it of src.loras ?? []) {
        if (!it.name || seen.has(it.name)) continue;
        seen.add(it.name);
        out.push({ name: it.name, strength: it.strength ?? 1 });
      }
    }
    return out;
  }

  /** 生成计时器（每秒更新卡片上的秒数） */
  private genTimer = 0;

  private startGenTimer(nodeId: string): void {
    this.stopGenTimer();
    /*
     * 所有生成路径统一在这里暂停背景点阵 rAF ——
     * 之前只有一条生成链路做了暂停，其它（3D / HD / 区域 / 360）仍让点阵
     * 60fps 空转，和 ComfyUI 抢主线程，用户感觉「生成时卡死」。
     */
    this.setBgGridPaused(true);
    const tick = () => {
      /*
       * 每帧重新查元素：setGenerating 之后卡片是 rAF 异步重绘的，
       * 调用瞬间 .pcard-gensec 还不存在。之前找到就 return 会让计时器
       * 永久失效（卡片一直停在 0s，看起来像没在生成）。
       */
      const el = this.cardEls.get(nodeId);
      const sec = el?.querySelector<HTMLElement>(".pcard-gensec");
      if (!sec) return;
      const since = Number(sec.dataset.since ?? Date.now());
      sec.textContent = `${Math.max(0, Math.floor((Date.now() - since) / 1000))}s`;
    };
    tick();
    this.genTimer = window.setInterval(tick, 1000);
  }

  private stopGenTimer(): void {
    if (this.genTimer) {
      window.clearInterval(this.genTimer);
      this.genTimer = 0;
    }
    // 生成结束恢复背景点阵
    this.setBgGridPaused(false);
  }

  /**
   * 把一个「显示用 URL」转成 Blob。
   * data: 直接解码；blob:/asset: 等交给 fetch 读取字节。
   */
  private async mediaUrlToBlob(url: string): Promise<Blob> {
    if (url.startsWith("data:")) return dataUrlToBlob(url);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.blob();
  }

  /**
   * 连线落定后，让被连接的卡片播放一段 3D 放大弹跳，
   * 播完自动回到正常形态。
   */
  private playConnectPop(nodeId: string): void {
    const el = this.cardEls.get(nodeId);
    if (!el) return;
    el.classList.remove("is-connect-pop");
    // 读一次布局，保证重复连接时动画能重新触发
    void el.offsetWidth;
    el.classList.add("is-connect-pop");
    window.setTimeout(() => {
      el.classList.remove("is-connect-pop");
    }, 620);
  }

  /**
   * 收集「连入本节点的图片卡片」作为参考图。
   * 连线方向是 from（源）→ to（目标），所以取 to === nodeId 的边，
   * 再找出 from 端那些有本地图片文件的节点。
   */
  /**
   * 找「堆叠的编辑源卡」—— 点堆叠里任意一张卡编辑时，参数/提示词/参考图
   * 都应该取**绘画源卡**（kind="draw"）的，而不是当前这张（可能是生成结果，
   * prompt 为空、也没连参考图）。
   * 非堆叠卡返回自身。
   */
  private stackEditSource(node: CanvasNode): CanvasNode {
    if (!node.stackId) return node;
    const members = this.store.stackMembers(node.stackId);
    // 优先绘画卡；没有就退回数组第一个（通常是原始卡）
    return members.find((m) => m.kind === "draw") ?? members[0] ?? node;
  }

  /**
   * 收集某节点的参考图（连入它的图片）。
   *
   * 对堆叠卡：收集**整个堆叠所有成员**的连入图片 ——
   * 因为连线可能连在绘画源卡上，而用户点的是生成结果卡（堆叠主卡），
   * 只查当前卡会拿到空（用户反馈"输入框内完全没有参考图"）。
   */
  /**
   * 收集连入某节点的参考图。
   *
   * 堆叠作为一个整体对待：
   *   · 目标在堆叠里 → 收集连到整叠每张成员的图片
   *   · **来源在堆叠里 → 把整叠所有有图的成员都算作参考图**
   *     （用户要求：堆叠整体连到别的节点时，直接显示全部图片，不只是连出去那张主卡）
   */
  private collectIncomingImages(nodeId: string): ReferenceImage[] {
    const node = this.store.nodes.find((n) => n.id === nodeId);
    // 需要查询的目标节点集合：堆叠卡查整叠，普通卡只查自己
    const ids = new Set<string>([nodeId]);
    if (node?.stackId) {
      for (const m of this.store.stackMembers(node.stackId)) ids.add(m.id);
    }

    const out: ReferenceImage[] = [];
    const pushRef = (src: CanvasNode): void => {
      if (!src.srcPath) return;
      /*
       * 只排除视频，其余「有图片路径的节点」都算参考图。
       * 早先要求 mediaType === "image"，但导入/Agent 建卡等路径可能没写这个字段，
       * 结果连进来的图被静默跳过、生成退化成纯文生图（用户反馈「没按图生成」）。
       */
      const isVideo =
        src.mediaType === "video" || /\.(mp4|webm|mov|mkv|avi|m4v)$/i.test(src.srcPath);
      if (isVideo) return;
      if (out.some((r) => r.id === src.id)) return;
      out.push({
        id: src.id,
        srcPath: src.srcPath,
        name: src.fileName || src.title || "参考图",
      });
    };

    for (const edge of this.store.edges) {
      if (!ids.has(edge.to)) continue;
      const src = this.store.nodes.find((n) => n.id === edge.from);
      if (!src) continue;
      /*
       * 来源在堆叠里 → 展开成整叠所有成员（堆叠视为一个整体，
       * 连一条线就把整叠图片都作为参考输入）。
       */
      if (src.stackId) {
        for (const m of this.store.stackMembers(src.stackId)) pushRef(m);
      } else {
        pushRef(src);
      }
    }
    return out;
  }

  private onPointerUp(e: PointerEvent): void {
    // 松开鼠标：清掉拖拽时的吸附对齐参考线
    this.drawAlignGuides([]);
    /*
     * 兜底：框选过程中若拖拽状态被意外清掉（WebView2 在 Alt 组合键下
     * 偶尔会让 pointermove 读到 buttons===0，见 onPointerMove 的保险分支），
     * 框线会永远留在屏幕上、操作条也不出现（用户反馈"框选 UI 会卡住"）。
     * 这里检测「框线还可见但状态已不是 marquee」→ 强制收尾并隐藏框线。
     */
    if (this.drag.kind !== "marquee" && this.marquee.style.display === "block") {
      this.marquee.style.display = "none";
      this.marqueeActions.hide();
      this.marqueeOrigin = null;
    }
    /*
     * 只处理画布视口内的 pointerup。
     *
     * pointerup 绑在 window 上，输入框面板、模型选择弹窗、设置页等画布外区域的
     * 点击也会冒泡到这里。若此时 drag 还残留着 "node"（上一次拖卡没清干净），
     * 就会被误判成「点了一下节点卡」，触发居中动画 / 弹输入框 / 堆叠展开，
     * 表现为点一下界面就乱跳、甚至感觉卡住。这里先在入口把画布外点击挡掉。
     */
    const t = e.target as Node | null;
    if (t && !this.viewport.contains(t)) {
      this.drag = { kind: "none" };
      return;
    }
    const drag = this.drag;
    // 点击节点（未发生拖拽）→ 先居中，动画到位后再出现提示词面板
    if (drag.kind === "node" && !drag.moved) {
      const node = this.store.nodes.find((n) => n.id === drag.nodeId);
      /*
       * 点在卡片内部控件上（按钮 / 下拉 / 滑杆 / 开关 / 输入框…）：
       * 这类操作只是调参数或执行动作，**镜头不动、不居中放大、不弹输入框**。
       * 控件自己的点击已由 onPointerDown / 组件监听处理完毕，这里直接返回。
       */
      const hitEl = e.target as HTMLElement | null;
      const inCardControl =
        hitEl?.closest<HTMLElement>(".pcard") &&
        hitEl.closest<HTMLElement>(
          ".pcard-no-drag, .qg-host, .hd-select, .hd-tabs, .pcard-hd [data-hd-gen], " +
            "button, select, input, textarea, [data-hd-opt], [data-qg-tab]",
        );
      if (inCardControl) {
        // 仅保留「选中」这个轻量状态，不做任何镜头动作
        if (node && !this.store.selection.includes(node.id)) {
          this.store.select(node.id, e.shiftKey);
        }
        return;
      }
      /*
       * 精准修改模式：点卡片 = 在「卡片态」和「输入态」之间切换。
       * 用户要求可以随时点卡片或输入框切换：
       *   · 输入态（卡片缩小、镜头在输入框）→ 点卡片 → 卡片态（镜头回卡片位置并放大卡片）
       *   · 卡片态 → 点输入框 → 输入态
       */
      if (this.inpaintSourceId && node?.id === this.inpaintSourceId) {
        /*
         * 点卡片始终回到「卡片态」：镜头移到卡片位置并放大卡片。
         * 用显式状态而不是 toggle —— 切换方向固定，不会点两下反倒乱了。
         * 还没框选任何区域时不切（保持卡片态继续框选）。
         */
        if (this.inpaintRegions.length && this.inpaintMode !== "card") {
          this.inpaintMode = "card";
          this.enterInpaintFocus();
        }
        return;
      }
      if (node) {
        /*
         * 堆叠卡（**收起状态**）：点卡片本身什么都不做。
         *
         * 展开/收起只由两个真实按钮触发：
         *   · 收起时 → 栈顶右上角的「×N」角标（见 render 里的 .pcard-stack-badge）
         *   · 展开时 → 栈顶的「收回」按钮（.pcard-stack-collapse）
         * 之前是「点一下展开 / 再点一下收回」，很容易和"想打开这张图"混淆，
         * 而且误触会把整叠铺开。现在收起状态点卡片不响应。
         *
         * 展开状态则保持正常行为（可以点某张卡打开输入框继续生成）。
         */
                if (node.stackId) {
          const members = this.store.stackMembers(node.stackId);
          if (members.length > 1 && !members.some((m) => m.stackExpanded)) {
            /*
             * 收起状态：默认点卡片不展开（展开只由 ×N 角标触发）。
             * 例外（要能点开输入框）：
             *   · 绘画卡 kind="draw"
             *   · 生成结果卡（fileName "生成-xxx"，虽是 image 但要能继续改词重生成）
             * 其它图片/视频等纯媒体卡仍不响应（避免误触）。
             */
            const isGenerated = node.fileName?.startsWith("生成-");
            if (node.kind !== "draw" && !isGenerated) {
              this.drag = { kind: "none" };
              return;
            }
          }
        }
        // 点选卡片 → 两侧加号常显
        this.pinnedNodeId = node.id;
        this.syncPinnedPorts();
        /*
         * LoRA 卡片是纯设置卡：不需要输入框，点选只居中。
         */
        if (node.kind === "lora") {
          this.panel.hide();
          this.activeNodeId = null;
          this.centerCardWithPanel(node, false);
        } else if (node.kind === "sharp3d") {
          /*
           * 3D 高斯卡：**不要输入框**。
           * 连一张图后点卡片 = 直接开跑；进度由卡片自身的生成动画显示。
           * 已有结果就只居中（避免旋转查看时误点又重跑）。
           */
          this.panel.hide();
          this.activeNodeId = null;
          this.centerCardWithPanel(node, false);
          if (!node.sharp3d && !this.isGenerating(node.id)) {
            void this.generateSharp3DModel(node);
          }
        } else if (node.kind === "compare") {
          /*
           * 图像对比节点：纯查看工具，没有任何生成参数，
           * 点选时**不弹输入框**（用户明确要求），只把卡片居中显示。
           */
          this.panel.hide();
          this.activeNodeId = null;
          this.centerCardWithPanel(node, false);
        } else if (node.kind === "image" || node.kind === "video" || node.kind === "hd" || node.kind === "audio") {
          /*
           * 纯媒体 / 纯设置卡：图片（含生成的成品图、导入图）、视频、HD 高清设置。
           * 点选只把卡片居中，不弹输入框——它们没有可编辑的提示词，
           * 后续操作都走卡片上方的工具条（切换角度 / 扩图 / HD）。
           *
           * 例外：**生成结果卡**（fileName "生成-xxx.png"）要点开输入框 ——
           * 用户生成完还要继续改词再生成。绘画卡 kind="draw" 走下面的通用分支。
           */
          if (node.fileName?.startsWith("生成-") || node.stackId) {
            /*
             * 生成卡 / 堆叠卡：按绘画卡处理，能改词重生成。
             * 参数取**堆叠内的绘画源卡**（stackEditSource）——
             * 生成结果卡自己的 params.prompt 是空的，直接用会得到空输入框。
             */
            const editSrc = this.stackEditSource(node);
            this.panel.hide();
            /*
             * activeNodeId 必须是**可见的主卡**（node），不能是堆叠里隐藏的绘画源卡 ——
             * 否则切比例时 repositionPanel 查 .pcard[data-node-id=源卡] 拿到的是
             * display:none 的元素，rect 全 0，面板就飞到左上角（用户反复反馈的 bug）。
             * 参数/提示词/参考图照样取源卡（editSrc），只是"面板跟随谁"用主卡。
             */
            this.activeNodeId = node.id;
            this.panel.bindKind("draw");
            this.panel.bindParams(editSrc.params ?? defaultGenerationParams());
            this.panel.bindReferences(this.collectIncomingImages(editSrc.id));
            void this.refreshPanelModels();
            this.centerCardWithPanel(node);
          } else {
            this.panel.hide();
            this.activeNodeId = null;
            this.centerCardWithPanel(node, false);
          }
        } else if (node.kind === "area") {
          /*
           * 区域构图卡：区域画在卡片里，提示词走下方输入框
           * （用 @区域1… 给每块指定内容），所以面板要绑区域。
           */
          this.panel.hide();
          this.activeNodeId = node.id;
          this.panel.bindKind(node.kind);
          this.panel.bindParams(node.params ?? defaultGenerationParams());
          this.panel.bindAreas(node.areas ?? []);
          this.panel.setRegionsHidden(node.hideRegions === true);
          // 连入本卡的图片作为参考图（缩略图 + @ 引用）
          this.panel.bindReferences(this.collectIncomingImages(node.id));
          void this.refreshPanelModels();
          this.centerCardWithPanel(node);
        } else if (!(this.activeNodeId === node.id && this.panel.isVisible())) {
          this.panel.hide(); // 切换卡片时先收起旧面板
          // 记录当前编辑的节点，并把它的参数同步进面板
          this.activeNodeId = node.id;
          // 按节点类型切换面板控件（图片/视频/绘画/3D 各不相同）
          this.panel.bindKind(node.kind);
          this.panel.bindParams(node.params ?? defaultGenerationParams());
          this.panel.setQuality(node.model3d?.quality ?? "fast");
          // 把「连入本节点的图片」作为参考图传给面板（缩略图 + @ 引用）
          this.panel.bindReferences(this.collectIncomingImages(node.id));
          // 打开面板时同步一次可用模型（网关可能刚启动/刚切换）
          void this.refreshPanelModels();
          this.centerCardWithPanel(node);
        }
      }
    } else if (drag.kind === "pan") {
      // 单击空白（没有实际位移）→ 收起面板，加号也恢复「靠近才出现」
      if (!drag.moved) {
        this.panel.hide();
        this.marqueeActions.hide();
        this.marqueeOrigin = null;
        this.activeNodeId = null;
        this.pinnedNodeId = null;
        this.syncPinnedPorts();
      }
    } else if (drag.kind === "marquee") {
      // 框选 → 收起面板
      this.panel.hide();
      this.activeNodeId = null;
      this.pinnedNodeId = null;
      this.syncPinnedPorts();
    }
    if (drag.kind === "marquee") {
      const endScreen = this.toLocal(e);
      const r = rectFromPoints(drag.startScreen, endScreen);
      const a = screenToWorld(this.store.camera, { x: r.x, y: r.y });
      const b = screenToWorld(this.store.camera, {
        x: r.x + r.width,
        y: r.y + r.height,
      });
      const worldRect = {
        x: a.x,
        y: a.y,
        width: b.x - a.x,
        height: b.y - a.y,
      };
      this.store.selectInRect(worldRect);
      this.marquee.style.display = "none";

      /*
       * 框选结束：只在框到卡片时浮出「编组」操作条。
       * 空白框选不再生成 3D 模型；框太小时不弹，避免误触。
       */
      const picked = this.store.selection.slice();
      const bigEnough = r.width > 24 && r.height > 24;
      if (bigEnough && picked.length > 0) {
        // 框的屏幕坐标转成 host 坐标（viewport 相对 host 可能有偏移）
        const vp = this.viewport.getBoundingClientRect();
        const hostRect = this.host.getBoundingClientRect();
        const ox = vp.left - hostRect.left;
        const oy = vp.top - hostRect.top;
        const barRect = { x: r.x + ox, y: r.y + oy, width: r.width, height: r.height };
        this.marqueeActions.show(
          barRect,
          {
            cardCount: picked.length,
            onGroup: () => {
              const gid = this.store.groupNodes(picked);
              if (gid) {
                // 编组后给成员一个轻微的弹跳反馈
                for (const id of picked) this.playConnectPop(id);
              }
            },
            onStack: () => {
              // 点完堆叠按钮后清掉任何可能残留的拖拽状态，避免卡片被鼠标带着走
              this.drag = { kind: "none" };
              const sid = this.store.stackNodes(picked);
              if (sid) {
                for (const id of picked) this.playConnectPop(id);
              }
            },
          },
        );
        // 记住框原点，供后续拖多选卡片时让工具条跟随
        // dragStart 用框结束时的本地坐标（全局 screen 是 window.screen，不是这里的位置）
        this.marqueeOrigin = { rect: barRect, dragStart: { ...endScreen } };
      }
    } else if (drag.kind === "connect" && drag.target) {
      const targetId = drag.target;
      /*
       * 从堆叠的统一加号连线 → 对整叠每个成员都建立连线。
       * 堆叠对外就是一张卡，连接它应该连到整叠（不然下面的成员连不上）。
       */
      const fromNode = this.store.nodes.find((n) => n.id === drag.from);
      if (fromNode?.stackId) {
        const members = this.store.stackMembers(fromNode.stackId);
        const sid = fromNode.stackId; // 收窄值捕获到闭包，避免 TS 认为可能 undefined
        this.withNewEdgeAnimation(() => this.store.connectStackTo(sid, targetId));
        for (const m of members) this.playConnectPop(m.id);
      } else {
        this.connectWithAnimation(drag.from, targetId);
        // 连接成功 → 给被连接的卡片来一段 3D 放大弹跳
        this.playConnectPop(targetId);
      }
      /*
       * 面板正开着被连接的卡片时，立刻刷新参考图缩略图 ——
       * 否则刚连进来的图片要等下次点卡片才出现。
       */
      if (this.panel.isVisible() && this.activeNodeId === targetId) {
        this.panel.bindReferences(this.collectIncomingImages(targetId));
      }
    }
    this.drag = { kind: "none" };
    // 拖拽结束：恢复位置过渡动画（展开/收回时才有动画）
    for (const el of this.cardEls.values()) el.classList.remove("no-anim");
    // 平移/缩放全程是静默更新（不重绘），松手时提交一次：
    // 既触发渲染，也触发自动保存
    if (drag.kind === "pan") {
      this.store.setCamera({ ...this.store.camera });
      return;
    }
    this.render();
  }

  /** 渲染节流句柄：同一帧内的多次 commit 合并成一次重绘 */
  private renderRaf = 0;

  /** 合并同一帧的重绘请求（批量操作、拖拽时显著降低开销） */
  private scheduleRender(): void {
    if (this.renderRaf) return;
    this.renderRaf = requestAnimationFrame(() => {
      this.renderRaf = 0;
      this.render();
    });
  }

  /** 重绘（节点层为增量更新，不会整层重建） */
  private render(): void {
    const { camera, nodes, edges, selection } = this.store;
    /*
     * 一次性索引：render 里有三处 O(N²) 全量扫描
     *   · 编组边框 nodes.filter(group)
     *   · 每条边 nodes.find 两次
     *   · 每个节点的 stackOf（nodes.filter）
     * 全都攒到这两个 Map / 分组里，后续 O(1) 查表。
     */
    const nodeById = new Map(nodes.map((n) => [n.id, n] as const));
    const groupById = new Map<string, CanvasNode[]>();
    const stackGroups = new Map<string, CanvasNode[]>();
    for (const n of nodes) {
      if (n.groupId) {
        let g = groupById.get(n.groupId);
        if (!g) {
          g = [];
          groupById.set(n.groupId, g);
        }
        g.push(n);
      }
      if (n.stackId) {
        let s = stackGroups.get(n.stackId);
        if (!s) {
          s = [];
          stackGroups.set(n.stackId, s);
        }
        s.push(n);
      }
    }
    // 和 store.stackMembers 一致：主卡排最后（stackTopId 取 m[last]）
    for (const g of stackGroups.values()) {
      const main = g.find((n) => n.stackMain);
      if (main && g[g.length - 1] !== main) {
        const rest = g.filter((n) => n !== main);
        g.length = 0;
        g.push(...rest, main);
      }
    }
    const transform = `translate(${camera.x}px, ${camera.y}px) scale(${camera.scale})`;
    this.world.style.transform = transform;
    this.edgeLayer.style.transform = transform;
    this.updateBgGrid(camera);
    // 同步小地图
    const vr = this.viewport.getBoundingClientRect();
    this.minimap?.render(nodes, camera, vr.width, vr.height);

    // 连线层
    const ns = "http://www.w3.org/2000/svg";
    this.edgeLayer.replaceChildren(this.alignGuides);

    // 编组边框：每个编组的成员算一个外框，画虚线矩形容器（随相机缩放/平移）
    for (const g of this.store.groups) {
      const gm = groupById.get(g.id) ?? [];
      if (!gm.length) continue;
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const n of gm) {
        x0 = Math.min(x0, n.x);
        y0 = Math.min(y0, n.y);
        x1 = Math.max(x1, n.x + n.width);
        y1 = Math.max(y1, n.y + n.height);
      }
      const pad = 18;
      const gbox = document.createElementNS(ns, "rect");
      gbox.setAttribute("x", String(x0 - pad));
      gbox.setAttribute("y", String(y0 - pad));
      gbox.setAttribute("width", String(x1 - x0 + pad * 2));
      gbox.setAttribute("height", String(y1 - y0 + pad * 2));
      gbox.setAttribute("rx", "18");
      gbox.setAttribute("class", "canvas-group-box");
      this.edgeLayer.appendChild(gbox);
    }

    /*
     * 连线渲染：堆叠对外是一张卡，所以整叠连到同一目标时**只画一条线**。
     * 否则整叠 N 张就会画出 N 条几乎重叠的线，看着很乱。
     * 做法：把边的起点按「起点所在堆叠」归组（没有堆叠就按节点本身），
     *       同一组里起点不同的，只用栈顶那条来画。
     */
    /*
     * 连线渲染：堆叠对外是一张卡。
     *   · 从堆叠出发的边 → 画**一条主线**（不画 N 条几乎重叠的线）；
     *   · 终点在堆叠里 → 画一条主线到该堆叠，并在终点处**扇出**短线连到每张成员，
     *     这样「连接到地方显示全部的」能看出来，但主线只有一条、不乱。
     */
    const drawnEdgeKeys = new Set<string>();
    this.edgeMidpoints = []; // 每帧重建
    for (const edge of edges) {
      const from = nodeById.get(edge.from);
      const to = nodeById.get(edge.to);
      if (!from || !to) continue;
      // 同一叠的多条边 → 用同一个 key，只画一条
      const groupKey = from.stackId ? `stack:${from.stackId}:${edge.to}` : `node:${edge.from}:${edge.to}`;
      if (drawnEdgeKeys.has(groupKey)) continue;
      drawnEdgeKeys.add(groupKey);

      // 起点在堆叠里：改用栈顶那张来画线（线从最上面那张出，视觉最自然）
      let anchorFrom = from;
      let fromMembers: CanvasNode[] = [];
      if (from.stackId) {
        fromMembers = stackGroups.get(from.stackId) ?? [];
        const top = fromMembers[fromMembers.length - 1];
        if (top) anchorFrom = top;
      }
      // 终点在堆叠里：主线接到那一叠的栈顶
      let anchorTo = to;
      let toMembers: CanvasNode[] = [];
      if (to.stackId) {
        toMembers = stackGroups.get(to.stackId) ?? [];
        const top = toMembers[toMembers.length - 1];
        if (top) anchorTo = top;
      }

      const addPath = (d: string, cls: string): void => {
        const path = document.createElementNS(ns, "path");
        path.setAttribute("d", d);
        // 新连线播放一次生长动画
        if (this.newEdgeIds.has(edge.id)) cls += " is-new";
        path.setAttribute("class", cls);
        this.edgeLayer.appendChild(path);
      };

      // 主线
      const aFrom = outAnchorOf(anchorFrom);
      const aTo = inAnchorOf(anchorTo);
      addPath(edgePath(aFrom, aTo), "canvas-edge-path");
      // 记录这条主线的中点（世界坐标），供圆圈按钮靠近检测
      const mid = edgeMidpoint(aFrom, aTo);
      this.edgeMidpoints.push({ id: edge.id, x: mid.x, y: mid.y });
      // 叠加一层流动高光：同一条路径上的短虚线沿路径循环移动
      addPath(edgePath(aFrom, aTo), "canvas-edge-flow");

      /*
       * 终点扇出：主线接到目标堆叠的栈顶后，再从主线终点分出短线连到其余成员，
       * 让「这一叠全部连上了」一眼可见。线条较淡，避免抢主线的视觉。
       */
      if (toMembers.length > 1) {
        const hub = inAnchorOf(anchorTo);
        for (const m of toMembers) {
          if (m.id === anchorTo.id) continue;
          const d = edgePath(hub, inAnchorOf(m));
          const path = document.createElementNS(ns, "path");
          path.setAttribute("d", d);
          path.setAttribute("class", "canvas-edge-path is-fanout");
          this.edgeLayer.appendChild(path);
        }
      }

      /*
       * 起点扇出：这一叠自身也要看得见「整叠都连上了」——
       * 从主线起点分出短线连到本叠的其余成员。
       */
      if (fromMembers.length > 1) {
        const hub = outAnchorOf(anchorFrom);
        for (const m of fromMembers) {
          if (m.id === anchorFrom.id) continue;
          const d = edgePath(hub, outAnchorOf(m));
          const path = document.createElementNS(ns, "path");
          path.setAttribute("d", d);
          path.setAttribute("class", "canvas-edge-path is-fanout");
          this.edgeLayer.appendChild(path);
        }
      }
    }
    // 正在拖拽的临时连线
    const connecting = this.drag;
    if (connecting.kind === "connect") {
      const from = nodes.find((n) => n.id === connecting.from);
      if (from) {
        const path = document.createElementNS(ns, "path");
        // 终点：悬停在目标卡片上时吸附到它的左边缘，
        // 否则跟随鼠标 —— 避免看起来「线插进了卡片里」
        const target = connecting.target
          ? nodes.find((n) => n.id === connecting.target)
          : null;
        const end = target
          ? inAnchorOf(target)
          : screenToWorld(camera, connecting.cursor);
        path.setAttribute("d", edgePath(outAnchorOf(from), end));
        path.setAttribute("class", "canvas-edge-path is-draft");
        this.edgeLayer.appendChild(path);
      }
    }

    // 节点层：增量更新（不整层重建）
    // 拖拽/缩放时每帧都会走 render，若每次都 replaceChildren() 重建卡片，
    // 就会反复重建 DOM + 重新解码图片，导致明显卡顿。
    const seen = new Set<string>();
    const nodeIds = new Set(nodes.map((n) => n.id));
    // 先移除已删除的卡片
    for (const [id, el] of this.cardEls) {
      if (!nodeIds.has(id)) {
        // 卡片被删除：先销毁它挂着的 3D 查看器，否则 WebGL 上下文与 rAF 循环会泄漏
        disposeViewer(el);
        disposeSharpViewer(el);
        el.remove();
        this.cardEls.delete(id);
      }
    }

    /*
     * 堆叠：同一个 stackId 视为一叠卡。
     *   · 收起时只显示栈顶（数组里最靠后的一张），其余隐藏
     *   · 展开时成员沿对角线错开，方便一次看全
     */
    const stackOf = (n: CanvasNode) =>
      n.stackId ? (stackGroups.get(n.stackId) ?? []) : [];
    const stackTopId = (n: CanvasNode) => {
      const m = stackOf(n);
      return m.length ? m[m.length - 1].id : "";
    };
    const stackExpanded = (n: CanvasNode) => {
      const g = n.stackId ? stackGroups.get(n.stackId) : null;
      return !!g?.some((m) => m.stackExpanded);
    };

    /*
     * 视口懒加载：只给「视野附近」的卡片渲染内容并加载图片/视频。
     * 之前每张卡一建出来就读盘解码，几百张卡的画布一打开就卡死。
     * 这里按相机算出的世界视口矩形 + 一圈余量判断，视野外的卡片只保留空壳，
     * 等滚动/缩放到附近时再由 updateProductionCard 正常填充。
     */
    const vpRect = this.viewport.getBoundingClientRect();
    const worldTL = screenToWorld(camera, { x: 0, y: 0 });
    const worldBR = screenToWorld(camera, { x: vpRect.width, y: vpRect.height });
    const cullMargin = 360 * uiScale();

    for (const node of nodes) {
      let el = this.cardEls.get(node.id);
      const visible =
        node.x + node.width >= worldTL.x - cullMargin &&
        node.x <= worldBR.x + cullMargin &&
        node.y + node.height >= worldTL.y - cullMargin &&
        node.y <= worldBR.y + cullMargin;
      if (!el) {
        // 新节点：视野外先建空壳，避免一次性解码所有图片
        el = createProductionCard(node, !visible);
        this.cardEls.set(node.id, el);
        this.world.appendChild(el);
        this.lastGeom.set(node.id, {
          x: node.x,
          y: node.y,
          w: node.width,
          h: node.height,
        });
        // 新建卡片的连线加号
        const left = this.makePortEl(node.id, "in");
        const right = this.makePortEl(node.id, "out");
        this.world.append(left, right);
        this.portEls.set(node.id, { in: left, out: right });
      } else {
        // 已存在：视野外跳过内容更新（保持旧内容），等进入视野再补
        if (visible) updateProductionCard(el, node, selection.includes(node.id));
      }
      // 堆叠显隐 / 错位 / 角标
      const members = stackOf(node);
      const stacked = members.length > 1;
      if (stacked) {
        const isTop = node.id === stackTopId(node);
        const expanded = stackExpanded(node);
        const idx = members.findIndex((m) => m.id === node.id);
        // fromTop: 0 = 栈顶，往下依次 +1
        const fromTop = members.length - 1 - idx;
        let hidden = false;

        if (expanded) {
          // 展开：位置已写进真实坐标（见 store.setStackExpanded，垂直排列、每张完整可见），
          // 这里只管层级：主图（栈顶 fromTop=0）压在最上面。
          el.style.display = "";
          el.style.transform = "";
          el.style.zIndex = String(100 - fromTop);
          el.style.left = `${node.x}px`;
          el.style.top = `${node.y}px`;
        } else {
          /*
           * 收起：**同一中心锚点 + 左右交替倾斜**（用户研究出的正确方式）——
           *   · 所有成员共用主卡的中心点，不做位置平移
           *   · 每张绕中心旋转：奇数层左倾、偶数层右倾，形成扇形（图1 默认）
           *   · hover 时倾角加大（见 CSS），扇形摊得更开（图2）
           *   · 只显示最上面 5 张，其余隐藏
           */
          hidden = fromTop >= 5;
          el.style.display = hidden ? "none" : "";
          if (!hidden) {
            el.style.left = `${node.x}px`;
            el.style.top = `${node.y}px`;
            el.style.zIndex = String(100 - fromTop);
            if (fromTop === 0) {
              // 主卡：居中、不旋转；不写内联 transform，保留 CSS hover 放大
              el.style.transform = "";
              el.style.transformOrigin = "";
              delete el.dataset.stackSide;
            } else {
              /*
               * 左右交替倾斜：奇数层往左、偶数层往右。
               * tier 让同侧越往下倾角越大，形成层次分明的扇形。
               * 所有卡中心重合（left/top 都等于主卡坐标），只靠 rotate 错开。
               */
              const side = fromTop % 2 === 1 ? -1 : 1; // -1 左倾 / +1 右倾
              const tier = Math.ceil(fromTop / 2);
              const baseAngle = 3 + (tier - 1) * 1.5;
              el.dataset.stackSide = side < 0 ? "left" : "right";
              // 默认倾角 + hover 倾角（hover 时加大到约 1.9 倍，扇形摊开）
              el.style.setProperty("--stack-base-angle", `${side * baseAngle}deg`);
              el.style.setProperty("--stack-hover-angle", `${side * baseAngle * 1.9}deg`);
              el.style.transformOrigin = "center center";
              el.style.transform = "rotate(var(--stack-base-angle, 0deg))";
            }
          }
        }

        // 被压住看不见的成员，连线加号也一起收起
        const ports = this.portEls.get(node.id);
        const hidePort = (p?: HTMLElement) => {
          if (p) p.style.display = hidden ? "none" : "";
        };
        hidePort(ports?.in);
        hidePort(ports?.out);

        /*
         * 堆叠统一用一个加号：收起状态下只有栈顶显示加号（代表整叠），
         * 下面成员的加号全部隐藏，避免一堆加号挤在重叠的卡片边缘。
         * 连线时会对整叠每个成员都建立连线（见 store.connectStackTo）。
         */
        if (stacked && !expanded) {
          const showForTop = isTop;
          if (ports?.in) ports.in.style.display = showForTop ? "" : "none";
          if (ports?.out) ports.out.style.display = showForTop ? "" : "none";
        }

        if (isTop && !expanded) {
          el.classList.add("is-stack-top");
          el.dataset.stackCount = String(members.length);
          /*
           * 「×N」是一个真实按钮，不是 CSS 伪元素 ——
           * 需求：点卡片本身不展开，只有点这个角标才展开整叠。
           * 伪元素收不到点击事件，所以必须渲染成 <button>。
           */
          if (!el.querySelector(".pcard-stack-badge")) {
            const badge = document.createElement("button");
            badge.type = "button";
            badge.className = "pcard-stack-badge";
            badge.title = "展开这一叠";
            /*
             * 用 pointerdown 而不是 click。
             *
             * 卡片悬停时有 0.4s 的缩放动画（.is-stack-top:hover 里 scale + translateY），
             * 角标作为子元素会跟着一起移动 —— 快点点下去时，按下和抬起时角标已经移位，
             * 浏览器就把 click 派发给了共同祖先（.pcard），角标的 click 处理器永远收不到
             * （实测：真实鼠标点不动，但 element.click() 有效）。
             * pointerdown 那一刻指针肯定在角标上（命中测试通过），所以在这里直接展开。
             */
            badge.addEventListener("pointerdown", (ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              const sid = node.stackId;
              if (!sid) return;
              this.drag = { kind: "none" };
              this.store.setStackExpanded(sid, true);
              this.panel.hide();
              this.zoomOutForStack(sid);
            });
            el.appendChild(badge);
          }
          // 成员数会变（新图叠进来），每次渲染同步文案
          const badgeEl = el.querySelector<HTMLElement>(".pcard-stack-badge");
          if (badgeEl) badgeEl.textContent = `×${members.length}`;
        } else {
          el.classList.remove("is-stack-top");
          delete el.dataset.stackCount;
          el.querySelector(".pcard-stack-badge")?.remove();
        }
        // 堆叠成员标记：悬停整叠时（非栈顶成员）一起散开
        if (stacked && !expanded) el.dataset.stackMember = "1";
        else delete el.dataset.stackMember;

        /*
         * 收起状态下只有栈顶显示标题/工具栏：
         * 下面几张的标题都在卡片上方、位置几乎重合，会叠成一团看不清。
         * 只留栈顶的标题，下面的交给角标（×N）表达「这是一叠」。
         */
        const hideChrome = stacked && !expanded && !isTop;
        if (hideChrome) el.classList.add("is-stack-under");
        else el.classList.remove("is-stack-under");

        /*
         * 展开时在「主卡」右上角放「收回」按钮。
         * 主卡 = 栈顶（最上面那张，也是收起时看到的那张）——
         * 和 setStackExpanded 的排布顺序保持一致（主卡排第一格、原位不动）。
         */
        if (expanded && members.length && node.id === stackTopId(node)) {
          if (!el.querySelector(".pcard-stack-collapse")) {
            const cbtn = document.createElement("button");
            cbtn.type = "button";
            cbtn.className = "pcard-stack-collapse";
            cbtn.textContent = "收回";
            cbtn.addEventListener("pointerdown", (ev) => {
              // 同角标：用 pointerdown，避免卡片悬停缩放动画期间 click 落不到按钮上
              ev.preventDefault();
              ev.stopPropagation();
              if (!node.stackId) return;
              this.drag = { kind: "none" };
              this.store.setStackExpanded(node.stackId, false);
              // 恢复到展开前的缩放（展开时 zoomOutForStack 拉远过）
              this.zoomBackFromStack();
            });
            el.appendChild(cbtn);
          }
        } else {
          el.querySelector(".pcard-stack-collapse")?.remove();
        }

        // 收起时在栈顶主图上放「解除堆叠」按钮：把这叠拆成互相独立的卡片
        if (!expanded && isTop && members.length > 1) {
          if (!el.querySelector(".pcard-stack-unstack")) {
            const ubtn = document.createElement("button");
            ubtn.type = "button";
            ubtn.className = "pcard-stack-unstack";
            ubtn.textContent = "解除";
            ubtn.title = "解除堆叠：拆成互相独立的卡片";
            ubtn.addEventListener("pointerdown", (ev) => {
              // 同上：pointerdown 更可靠（卡片悬停时有缩放动画）
              ev.preventDefault();
              ev.stopPropagation();
              const sid = node.stackId;
              if (!sid) return;
              this.drag = { kind: "none" };
              // 解散时保留各卡当前的位置（展开状态下就是网格位置）
              this.store.unstack(sid);
              this.stackCamBefore = null;
            });
            el.appendChild(ubtn);
          }
        } else {
          el.querySelector(".pcard-stack-unstack")?.remove();
        }
      } else {
        /*
         * 非堆叠卡（含刚从堆叠拆出的）：彻底清掉堆叠残留。
         *
         * 关键：收起态下 fromTop>=3 的成员被设了 display:none，
         * 解除堆叠后 stackId 没了、不再走 stacked 分支，若不清 display
         * 这几张就永远隐藏 —— 表现就是"解除后只出现 3 张，下面两张没图片"。
         * 同时清掉 is-stack-under（它带实底遮罩盖住图片）、错位变量、加号隐藏、解除按钮。
         */
        el.style.display = "";
        if (el.style.transform) el.style.transform = "";
        el.style.removeProperty("--stack-lift-x");
        el.style.removeProperty("--stack-lift-y");
        el.style.removeProperty("--stack-rotate");
        el.classList.remove("is-stack-under", "is-stack-top");
        delete el.dataset.stackCount;
        delete el.dataset.stackMember;
        delete el.dataset.stackSide;
        el.querySelector(".pcard-stack-unstack")?.remove();
        const ports = this.portEls.get(node.id);
        if (ports?.in) ports.in.style.display = "";
        if (ports?.out) ports.out.style.display = "";
      }

      /*
       * 视野外：整卡隐藏（CSS !important，压过堆叠的 display 写入），
       * 连线加号也一起收起，避免边缘漂浮着小圆点。
       */
      if (!visible) {
        el.classList.add("is-culled");
        // 3D 高斯卡划出视野：暂停渲染（高斯排序逐帧开销大）
        if (node.kind === "sharp3d") setSharpViewerPaused(el, true);
        const pe = this.portEls.get(node.id);
        if (pe) {
          if (pe.in) pe.in.style.display = "none";
          if (pe.out) pe.out.style.display = "none";
        }
      } else {
        el.classList.remove("is-culled");
        if (node.kind === "sharp3d") setSharpViewerPaused(el, false);
      }

      seen.add(node.id);
    }

    // 清理已删除节点的几何记录
    for (const id of Array.from(this.lastGeom.keys())) {
      if (!seen.has(id)) this.lastGeom.delete(id);
    }
    // 移除已删除节点的加号
    for (const [id, ports] of this.portEls) {
      if (!seen.has(id)) {
        ports.in?.remove();
        ports.out?.remove();
        this.portEls.delete(id);
      }
    }
    // 被点选的卡片：新建的加号元素也要立刻常显
    if (this.pinnedNodeId) {
      const els = this.portEls.get(this.pinnedNodeId);
      els?.in?.classList.add("is-visible");
      els?.out?.classList.add("is-visible");
    }
    // 立即把加号放到当前跟踪位置（Y 缺省为卡片中点）
    this.layoutPorts();
    // 连线圆点跟随中点（相机移动/缩放后要重新贴住）
    this.syncEdgeDotIdle();
  }

  /**
   * 进入画布前的准备：重建所有卡片媒体内容，并等待图片真正解码完成。
   *
   * 由外层的过场加载动画调用 —— 加载条转完再进入，用户看不到黑图。
   */
  async prepareCanvasEnter(): Promise<void> {
    // 先重绘连线（自动连线）
    this.render();

    // 重灌所有卡片内容：图片元素被重建 → 强制重新解码
    for (const node of this.store.nodes) {
      const el = this.cardEls.get(node.id);
      if (el) refreshCardMedia(el, node);
    }

    await this.waitForMediaReady(4000);
    // 兜底：仍没出图的重读一次
    this.verifyRenderedMedia();
  }

  /**
   * 等待所有卡片媒体加载完成（最多 maxMs 毫秒）。
   * 判定标准：图片 complete 且有像素；视频 readyState >= 1。
   */
  private waitForMediaReady(maxMs: number): Promise<void> {
    const start = performance.now();
    return new Promise<void>((resolve) => {
      const check = () => {
        const ready = this.store.nodes.every((node) => {
          if (!node.srcPath || !node.mediaType) return true;
          const el = this.cardEls.get(node.id);
          if (!el) return true;
          const holder = el.querySelector<HTMLElement>(".pcard-media-holder");
          if (!holder) return true;
          const video = holder.querySelector<HTMLVideoElement>("video");
          if (video) return video.readyState >= 1;
          const img = holder.querySelector<HTMLImageElement>("img");
          // 还没建出 <img> → 视为未就绪，继续等
          if (!img) return false;
          return img.complete && img.naturalWidth > 0;
        });
        if (ready || performance.now() - start >= maxMs) {
          resolve();
          return;
        }
        window.setTimeout(check, 60);
      };
      check();
    });
  }

  /**
   * 强制刷新所有卡片的媒体显示。
   *
   * 从首页切回画布时调用：WebView 可能已把不可见区域的图片数据丢弃，
   * 卡片会显示成黑块，重新灌一次内容即可恢复。
   */
  refreshMedia(): void {
    for (const node of this.store.nodes) {
      const el = this.cardEls.get(node.id);
      if (el) refreshCardMedia(el, node);
    }
    // 补一次校验：万一重灌后仍然没出图，就丢缓存重读
    this.verifyRenderedMedia();
  }

  /**
   * 校验已渲染卡片上的媒体是否真的解码成功。
   *
   * 有的情况下 <img> 元素还在、src 也在，但解码结果被 WebView 丢弃了
   * （卡片表现为黑块），此时任何样式/布局变化都不会让它恢复。
   * 这里主动检查 naturalWidth，为 0 就丢弃缓存重新读盘。
   */
  verifyRenderedMedia(): void {
    for (const node of this.store.nodes) {
      if (!node.srcPath || !node.mediaType) continue;
      const el = this.cardEls.get(node.id);
      if (!el) continue;
      const holder = el.querySelector<HTMLElement>(".pcard-media-holder");
      if (!holder) continue;

      const img = holder.querySelector<HTMLImageElement>("img");
      const video = holder.querySelector<HTMLVideoElement>("video");

      // 1) 根本没有媒体元素 → 重新灌内容
      if (!img && !video) {
        refreshCardMedia(el, node);
        continue;
      }
      // 2) 图片已完成加载却没有任何像素 → 解码失败，丢缓存重读
      if (img && img.complete && img.naturalWidth === 0) {
        console.warn("[canvas] 检测到黑图，重新读取:", node.srcPath);
        dropMediaCache(node.srcPath);
        refreshCardMedia(el, node);
      }
    }
  }

  /** 创建一张卡片的连线加号元素 */
  private makePortEl(nodeId: string, side: "in" | "out"): HTMLElement {
    const el = document.createElement("div");
    el.className = "canvas-port-add";
    el.dataset.portOf = nodeId;
    el.dataset.port = side;
    el.textContent = "+";
    return el;
  }

  /** 把所有加号摆到其当前位置（世界坐标，含 2D 跟随） */
  private layoutPorts(): void {
    for (const node of this.store.nodes) {
      const els = this.portEls.get(node.id);
      const pos = this.portPos.get(node.id);
      if (!els) continue;
      // 跟随中的一侧即时移动；鼠标离开、从跟随位置回到默认位时带回弹。
      // 只有「元素已经可见」才归位动画，避免首次出现时从 (0,0) 飞过来。
      const settlingIn = !pos?.in && els.in?.classList.contains("is-visible") === true;
      const settlingOut = !pos?.out && els.out?.classList.contains("is-visible") === true;
      if (els.in) {
        els.in.classList.toggle("is-settling", settlingIn);
        const p = inPortOf(node, pos?.in);
        els.in.style.left = `${p.x}px`;
        els.in.style.top = `${p.y}px`;
      }
      if (els.out) {
        els.out.classList.toggle("is-settling", settlingOut);
        const p = outPortOf(node, pos?.out);
        els.out.style.left = `${p.x}px`;
        els.out.style.top = `${p.y}px`;
      }
    }
  }

  /**
   * 点选卡片 → 该卡片两侧的加号常显；点其他卡片/空白则切换。
   * 不依赖鼠标位置，所以点完卡片立刻能看到两侧加号。
   */
  private syncPinnedPorts(): void {
    for (const [id, els] of this.portEls) {
      if (id === this.pinnedNodeId) {
        els.in?.classList.add("is-visible");
        els.out?.classList.add("is-visible");
        // 常显时用默认位置（左右中点），不跟随鼠标
        this.portPos.delete(id);
      } else {
        els.in?.classList.remove("is-visible");
        els.out?.classList.remove("is-visible");
      }
    }
    this.layoutPorts();
  }

  /**
   * 鼠标靠近卡片某侧时显示对应加号，并让它 2D 完全跟随鼠标位置；
   * 离开则淡出。只在非拖拽状态生效。
   *
   * 被点选的卡片（pinnedNodeId）：两侧加号始终保持可见，
   * 但鼠标靠近某一侧时，那一侧的加号同样会跟随鼠标移动。
   */
  /**
   * 连线中点的圆点 + 展开成 ×：
   *   · 常态：只有一条连线时，圆点就贴着中点显示（会轻微呼吸）
   *   · 鼠标进入 26px 内 → 该圆点展开成 × 并高亮
   *   · 点击 → 删除那条连线
   */
  private updateEdgeDeleteHover(screen: Point): void {
    const HOVER = 26; // 屏幕像素：进入这个半径就展开
    const { camera } = this.store;
    let best: { id: string; sx: number; sy: number; dist: number } | null = null;
    for (const m of this.edgeMidpoints) {
      // 世界 → 屏幕
      const sx = m.x * camera.scale + camera.x;
      const sy = m.y * camera.scale + camera.y;
      const d = Math.hypot(sx - screen.x, sy - screen.y);
      if (d <= HOVER && (!best || d < best.dist)) {
        best = { id: m.id, sx, sy, dist: d };
      }
    }
    if (!best) {
      if (this.hoveredEdgeId) {
        this.hoveredEdgeId = null;
        this.edgeDeleteBtn.classList.remove("is-active");
      }
      // 没靠近时**不隐藏**：改由 syncEdgeDotIdle 把圆点定位到第一条连线的中点（常态可见）
      this.syncEdgeDotIdle();
      return;
    }
    this.hoveredEdgeId = best.id;
    const vp = this.viewport.getBoundingClientRect();
    const hostRect = this.host.getBoundingClientRect();
    this.edgeDeleteBtn.classList.remove("is-off");
    this.edgeDeleteBtn.style.left = `${vp.left - hostRect.left + best.sx}px`;
    this.edgeDeleteBtn.style.top = `${vp.top - hostRect.top + best.sy}px`;
    this.edgeDeleteBtn.classList.add("is-active");
  }

  /**
   * 空闲态：把圆点贴到第一条（或已悬停的）连线中点上，保持可见。
   * 没有连线时隐藏。
   *
   * 注意：不用 `hidden` 属性（它受 [hidden] 规则影响，容易被别处覆盖），
   * 改用 is-off class 控制显示，状态更可控。
   */
  private syncEdgeDotIdle(): void {
    if (!this.edgeMidpoints.length) {
      this.edgeDeleteBtn.classList.add("is-off");
      return;
    }
    const target =
      this.edgeMidpoints.find((m) => m.id === this.hoveredEdgeId) ??
      this.edgeMidpoints[0];
    const { camera } = this.store;
    const sx = target.x * camera.scale + camera.x;
    const sy = target.y * camera.scale + camera.y;
    const vp = this.viewport.getBoundingClientRect();
    const hostRect = this.host.getBoundingClientRect();
    this.edgeDeleteBtn.classList.remove("is-off");
    this.edgeDeleteBtn.style.left = `${vp.left - hostRect.left + sx}px`;
    this.edgeDeleteBtn.style.top = `${vp.top - hostRect.top + sy}px`;
  }

  private updatePortHover(screen: Point): void {
    if (this.drag.kind !== "none") return;
    const world = screenToWorld(this.store.camera, screen);
    /** 显示范围：离卡片左右边缘多近才出现加号（屏幕像素）—— 水平更宽 */
    const SHOW_ZONE = 80;
    /** 纵向容差：卡片上下各放宽这么多（屏幕像素）—— 上下收紧 */
    const Y_SLACK = 6;
    const worldZone = SHOW_ZONE / this.store.camera.scale;
    const ySlack = Y_SLACK / this.store.camera.scale;

    /*
     * 遮挡检测：卡片没有 z-index，靠 DOM 顺序叠放（数组越靠后越在上）。
     * 鼠标若落在某张卡片内部，则**比它更靠下**的卡片都不再响应加号——
     * 否则两卡重叠时，鼠标在上方卡片上，下方卡片的加号会在缝隙处被激活。
     */
    const nodes = this.store.nodes;
    let topHitIdx = -1;
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      if (
        world.x >= n.x &&
        world.x <= n.x + n.width &&
        world.y >= n.y &&
        world.y <= n.y + n.height
      ) {
        topHitIdx = i;
        break;
      }
    }

    nodes.forEach((node, idx) => {
      const els = this.portEls.get(node.id);
      if (!els) return;

      // 被更上层的卡片盖住 → 直接隐藏加号，且不跟随
      const covered = topHitIdx > idx;
      if (covered) {
        this.portPos.set(node.id, {});
        els.in?.classList.remove("is-visible");
        els.out?.classList.remove("is-visible");
        return;
      }

      const isPinned = node.id === this.pinnedNodeId;
      let pos = this.portPos.get(node.id) ?? {};

      // 纵向范围放宽到卡片上下各 ySlack
      const yInCard =
        world.y >= node.y - ySlack && world.y <= node.y + node.height + ySlack;
      // 只在卡片「外侧」才跟随：鼠标进入卡片内部时时用默认位置
      const nearLeft =
        yInCard && world.x <= node.x && node.x - world.x <= worldZone;
      const nearRight =
        yInCard &&
        world.x >= node.x + node.width &&
        world.x - (node.x + node.width) <= worldZone;

      // 左加号：靠近就跟鼠标；被点选时反之保持常显（默认位置）
      if (nearLeft && els.in) {
        pos = { ...pos, in: { x: world.x, y: world.y } };
        els.in.classList.add("is-visible");
      } else if (els.in) {
        if (isPinned) {
          pos = { ...pos, in: undefined };
          els.in.classList.add("is-visible");
        } else {
          pos = { ...pos, in: undefined };
          els.in.classList.remove("is-visible");
        }
      }

      // 右加号：同理
      if (nearRight && els.out) {
        pos = { ...pos, out: { x: world.x, y: world.y } };
        els.out.classList.add("is-visible");
      } else if (els.out) {
        if (isPinned) {
          pos = { ...pos, out: undefined };
          els.out.classList.add("is-visible");
        } else {
          pos = { ...pos, out: undefined };
          els.out.classList.remove("is-visible");
        }
      }

      this.portPos.set(node.id, pos);
    });
    this.layoutPorts();
  }

  /**
   * PhotoCraft 编辑结果回填画布：把 data URL 存盘后在视口中心新建一张图片卡。
   * （公开方法：供 photocraft-mount 的画布桥接调用）
   */
  async importPhotoCraftResult(dataUrl: string): Promise<void> {
    try {
      const comma = dataUrl.indexOf(",");
      const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
      const saved = await invoke<string>("fs_save_generated_image", {
        base64Data: base64,
        ext: "png",
      });
      const vr = this.viewport.getBoundingClientRect();
      const center = screenToWorld(this.store.camera, {
        x: vr.width / 2,
        y: vr.height / 2,
      });
      // 先探测尺寸再建卡：第一帧就是真实比例，动画不会跑在占位尺寸上
      let editNat: [number, number] | null = null;
      try {
        const size = await invoke<[number, number]>("fs_probe_image_size", { path: saved });
        if (size && size[0] > 0 && size[1] > 0) editNat = size;
      } catch {
        /* 探测失败用默认尺寸 */
      }
      const id = this.store.addNode("image", center, {
        srcPath: saved,
        mediaType: "image",
        fileName: `编辑-${new Date().toLocaleTimeString("zh-CN", { hour12: false }).replace(/:/g, "")}.png`,
        natural: editNat ? { width: editNat[0], height: editNat[1] } : undefined,
      });
      this.store.markEntered(id);
      this.store.select(id, false);
      playDoneSound();
    } catch (err) {
      console.warn("[photocraft] 回填画布失败:", err);
      this.panel.setBusy(false, "编辑器结果导入失败");
      window.setTimeout(() => {
        if (!this.hasGenerating) this.panel.setBusy(false);
      }, 2000);
    }
  }

  /** 销毁：移除事件与 DOM */
  destroy(): void {
    this.viewportResizeObserver?.disconnect();
    this.viewportResizeObserver = null;
    this.minimap?.destroy();
    this.unsub();
    if (this.centerRaf) cancelAnimationFrame(this.centerRaf);
    if (this.hoverRaf) cancelAnimationFrame(this.hoverRaf);
    this.hoverRaf = 0;
    if (this.zoomRaf) cancelAnimationFrame(this.zoomRaf);
    this.zoomRaf = 0;
    if (this.followRaf) cancelAnimationFrame(this.followRaf);
    if (this.renderRaf) cancelAnimationFrame(this.renderRaf);
    this.clearDropIndicator();
    this.unlistenDrop?.();
    this.unlistenDrop = null;
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("keyup", this.onKeyUp);
    document.removeEventListener("visibilitychange", this.onVisibility);
    window.removeEventListener("focus", this.onWindowFocus);
    window.removeEventListener("pointermove", this.boundPointerMove);
    window.removeEventListener("pointerup", this.boundPointerUp);
    window.removeEventListener("pointercancel", this.boundPointerCancel);
    window.removeEventListener("dragend", this.boundDragEnd);
    window.removeEventListener("blur", this.boundPointerCancel);
    this.viewport.removeEventListener("dblclick", this.onDblClick);
    this.loraPicker?.destroy();
    this.panel.destroy();
    this.marqueeActions.destroy();
    this.angleEditor?.destroy();
    this.outpaintEditor?.destroy();
    this.inpaintEditor?.destroy();
    this.menu.destroy();
    this.nodeMenu.destroy();
    this.framePicker?.destroy();
    this.viewport.remove();
  }
}

/** 把数值夹到 [min,max]（区域坐标用） */
function clamp01(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

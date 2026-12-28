/**
 * 无限画布内核 · 状态容器
 *
 * 手写极简 store（不依赖 zustand 等任何库）：
 *   - 只存纯数据（节点、连线、相机、选择集）
 *   - 所有写操作走方法，渲染层通过 subscribe 订阅变更
 *   - 与渲染层彻底解耦，方便以后替换渲染实现
 */

import {
  edgesWithoutNode,
  nodeRect,
  zoomAt,
} from "./geometry";
import type {
  Camera,
  CanvasEdge,
  CanvasNode,
  GenerationParams,
  NodeKind,
  Point,
  Rect,
} from "./types";
import { defaultGenerationParams, sizeForRatio } from "./types";
import { uiScale } from "../ui-scale";
import type { Model3DQuality, CanvasGroup, LoraEntry, AreaRegion } from "./types";

/**
 * 卡片默认尺寸（按 1729 宽窗口的基准值）。
 *
 * 建卡时再乘 uiScale() —— 窗口拉大后新卡也更大，
 * 否则在 2000+ 宽的窗口里 300px 的卡片会显得很小。
 */
/*
 * 用户要求：**所有卡片在任何状态都是统一大小**。
 * 不再按类型（视频/图片/对比/音频…）、不再按媒体比例、
 * 不再按生成前后去改变尺寸 —— 全部卡片永远都是这一个尺寸。
 * 图片/视频在卡内用 object-fit: contain 完整显示，不会变形或裁切。
 */
const UNIFIED_CARD = { width: 400, height: 260 };

/**
 * 高清设置卡的专属尺寸：它只是三行控件的设置面板，没有预览图，
 * 用 UNIFIED_CARD 会显得空荡荡一大块，所以单独给个小尺寸。
 */
function hdCardSize(): { width: number; height: number } {
  const s = uiScale();
  /*
   * 高度按内容贴合：上留白 30（避开左上角删除按钮）+ 两行控件 + 生成按钮 + 底部留白。
   * 之前 196 太高，按钮被 margin-top:auto 顶到底部，中间空出一大片。
   */
  return { width: Math.round(300 * s), height: Math.round(140 * s) };
}

/**
 * 按「恒定面积 + 真实比例」算卡片尺寸。
 *
 * 用户要求：卡片比例必须跟图片真实比例一致（不变形、不裁切），
 * 同时所有卡片看起来大小差不多 —— 唯一同时满足的办法是**面积恒定**：
 * 不管 8:1 还是 1:1，卡片面积都等于 UNIFIED_CARD 的面积，
 * 只按真实宽高比改变形状。这样长图的卡又宽又扁、方图的卡接近正方，
 * 但占屏面积一致，视觉上"大小差不多"。
 *
 *  extremes 保护：极长条（如 20:1）宽度会超标，夹一个长边上限，
 *  超限时退化为「最长边封顶」，面积会略小，但避免一张卡横穿整个画布。
 */
function sizeForNatural(natW: number, natH: number): { width: number; height: number } {
  if (!natW || !natH) return { ...UNIFIED_CARD };
  const s = uiScale();
  const area = UNIFIED_CARD.width * UNIFIED_CARD.height * s * s;
  const aspect = natW / natH;
  let w = Math.round(Math.sqrt(area * aspect));
  let h = Math.round(area / Math.max(1, w));
  // 长边封顶：极端比例下不让卡片横穿画布
  const MAX_EDGE = 900 * s;
  if (w > MAX_EDGE) {
    w = Math.round(MAX_EDGE);
    h = Math.round(w / aspect);
  } else if (h > MAX_EDGE) {
    h = Math.round(MAX_EDGE);
    w = Math.round(h * aspect);
  }
  return { width: Math.max(1, w), height: Math.max(1, h) };
}
const NODE_SIZE: Record<NodeKind, { width: number; height: number }> = {
  image: UNIFIED_CARD,
  text: UNIFIED_CARD,
  draw: UNIFIED_CARD,
  video: UNIFIED_CARD,
  compare: UNIFIED_CARD,
  model3d: UNIFIED_CARD,
  sharp3d: UNIFIED_CARD,
  // 用 getter 取，保证跟随 uiScale（记录里存的是函数结果）
  get hd() {
    return hdCardSize();
  },
  lora: UNIFIED_CARD,
  area: UNIFIED_CARD,
  pano: UNIFIED_CARD,
  audio: UNIFIED_CARD,
};

/** 各节点类型的显示标题 */
const NODE_TITLE: Record<NodeKind, string> = {
  image: "图片",
  text: "文本",
  draw: "绘画",
  video: "视频",
  compare: "图像对比",
  model3d: "3D 模型",
  sharp3d: "3D 高斯",
  hd: "高清处理",
  lora: "LoRA",
  area: "区域构图",
  pano: "360 全景",
  audio: "音频",
};

let seq = 0;
function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq}`;
}

export interface Snapshot {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  camera: Camera;
  /**
   * 存档时的界面缩放系数（按窗口宽度算）。
   *
   * 窗口大小变化会整体等比缩放卡片；下次启动时用这个值还原，
   * 否则在更大的窗口里打开旧存档，卡片会显得很小。
   */
  uiScale?: number;
  /** 存量堆叠主卡迁移版本（内部用，避免重复迁移） */
  stackMainV?: number;
}

/**
 * 画布状态。subscribe 返回取消订阅函数；每次 commit 后通知所有订阅者。
 */
export class CanvasStore {
  nodes: CanvasNode[] = [];
  edges: CanvasEdge[] = [];
  /** 编组集合（框选「编组」后写入，成员节点带 groupId） */
  groups: CanvasGroup[] = [];
  selection: string[] = [];
  camera: Camera = { x: 0, y: 0, scale: 1 };

  private listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private commit(): void {
    this.listeners.forEach((l) => l());
  }

  /** 批量修改后统一通知，避免中间态重绘 */
  batch(fn: () => void): void {
    fn();
    this.commit();
  }

  snapshot(): Snapshot {
    return {
      nodes: this.nodes.map((n) => ({ ...n })),
      edges: this.edges.map((e) => ({ ...e })),
      camera: { ...this.camera },
      uiScale: uiScale(),
      stackMainV: 4,
    };
  }

  loadSnapshot(data: Snapshot): void {
    // 恢复时清掉「生成中」标记：上次异常退出留下的 generating 会让卡片一直转动画
    const badIds = new Set<string>();
    this.nodes = data.nodes.map((n) => {
      /*
       * 兼容旧存档：早期 LoRA 卡片只存单个 `lora` 字段，
       * 现在改成 `loras` 数组（支持叠加多个）。读到旧的自动升级。
       */
      const legacy = (n as CanvasNode & { lora?: { name: string; strength?: number; group?: string } }).lora;
      const loras = n.loras ?? (legacy?.name
        ? [{ name: legacy.name, strength: legacy.strength ?? 1, group: legacy.group ?? "" }]
        : undefined);
      const node = {
        ...n,
        ...(loras ? { loras } : {}),
        generating: false,
        genStartedAt: undefined,
        // blob: URL 刷新后失效，存档恢复时必须清掉，改走 srcPath（asset 协议）
        tempUrl: undefined,
      } as CanvasNode;
      /*
       * 坐标 / 尺寸清洗：历史上被 Agent 命令或拖拽写入过 1e171 这种指数爆炸值。
       * 后果：缩略图的包围盒被撑到宇宙尺度 → 所有卡片被压成 0 像素（缩略图全白、
       * 看不到卡片、也看不出视口在哪），卡片本身也跑到极远处看不见。
       * 这里把非法坐标清零并记下来，稍后统一重排到可见区域。
       */
      const LIM = 1_000_000;
      const bad = (v: number) => !Number.isFinite(v) || Math.abs(v) > LIM;
      if (bad(node.x) || bad(node.y)) {
        badIds.add(node.id);
        node.x = 0;
        node.y = 0;
      }
      /*
       * 恢复卡片尺寸：
       *   · 有 mediaNatural 的媒体卡（导入图/生成图/视频）→ 按真实像素比例恢复，
       *     保证刷新后和导入时一样大（用户要求"与实际图片尺寸一致"）；
       *   · 绘画卡（无图或按 ratio）→ 按存档 ratio 用统一面积基准恢复形状；
       *   · 对比卡 → 尺寸由 setCompareNaturalSize 按原图 1:1 撑开，这里不动。
       */
      if (node.kind !== "compare") {
        if (node.kind === "model3d" || node.kind === "sharp3d") {
          // 3D 卡固定 1:1
          const side = Math.round(360 * uiScale());
          node.width = side;
          node.height = side;
        } else if (node.kind === "hd") {
          // 高清设置卡：尺寸由类型决定，刷新后按当前定义恢复（不会保留旧的过大尺寸）
          const fit = hdCardSize();
          node.width = fit.width;
          node.height = fit.height;
        } else {
          const nat = node.mediaNatural;
          if (nat && nat.width > 0 && nat.height > 0) {
          const fit = sizeForNatural(nat.width, nat.height);
          node.width = fit.width;
          node.height = fit.height;
        } else {
          const fitted = this.drawSizeFor(node.params?.ratio ?? "1:1");
          node.width = fitted.width;
          node.height = fitted.height;
        }
        }
      }
      return node;
    });
    // 被清洗的坏节点按网格重新排布，避免全部叠在 (0,0)
    if (badIds.size) {
      let k = 0;
      for (const n of this.nodes) {
        if (!badIds.has(n.id)) continue;
        n.x = (k % 3) * 380;
        n.y = Math.floor(k / 3) * 300 + 400;
        k++;
      }
    }
    this.edges = data.edges.map((e) => ({ ...e }));
    /*
     * 存档里的「图像对比」卡片：按已有连线补齐左右图。
     * 之前只靠手动拖入，连线过来的图片不会出现在卡上（用户反馈）。
     */
    this.nodes
      .filter((n) => n.kind === "compare")
      .forEach((n) => this.syncCompareFromEdges(n.id));
    /*
     * 存量堆叠迁移（版本 2）：把**源卡/绘画卡**（非「生成-」前缀）设为主卡。
     *
     * 说明：老存档没有 stackMain。第一次上线时已按「数组最后一个」标过一次，
     * 但那个是生成结果、不是源卡。这里用 snapshot 上的 stackMainV 版本号
     * 强制重跑一次正确逻辑（只在版本号缺失/过低时执行一次）。
     */
    if ((data as { stackMainV?: number }).stackMainV !== 4) {
      const byStack = new Map<string, CanvasNode[]>();
      for (const n of this.nodes) {
        if (!n.stackId) continue;
        const arr = byStack.get(n.stackId) ?? [];
        arr.push(n);
        byStack.set(n.stackId, arr);
      }
      for (const arr of byStack.values()) {
        if (!arr.length) continue;
        // 清掉已有的错误标记，重新判定
        for (const n of arr) n.stackMain = false;
        /*
         * 主卡 = **最新生成的图**（用户要求：生成的新图替换旧卡显示在最上层，
         * 老卡压在下面，连线锚定最上层那张）。
         *
         * 判断"最新"：生成结果文件名是「生成-<时间戳><序号>-<i>.png」，
         * 里面的时间戳越大越新。非生成卡（绘画源卡/导入图）没有这个时间戳，
         * 视为最旧。全部没有时间戳时才退回数组最后一个。
         */
        const genStamp = (n: CanvasNode): number => {
          const m = /生成-(\d{6,})/.exec(String(n.fileName ?? ""));
          return m ? Number(m[1]) : -1;
        };
        let main = arr[arr.length - 1];
        let best = -Infinity;
        for (const n of arr) {
          const s = genStamp(n);
          // 时间戳大的更新；同时间戳取数组靠后的（同批最后一张）
          if (s >= best) {
            best = s;
            main = n;
          }
        }
        if (main) main.stackMain = true;
      }
      (data as { stackMainV?: number }).stackMainV = 4;
    }
    /*
     * 相机坐标兜底：Agent 偶尔会发来离谱的 camera 值（1e17 量级），
     * 那样所有节点都在视野外、画布看起来是空的。这里夹回合理范围，
     * 越界就重置到原点。
     */
    const CAM_LIMIT = 1_000_000;
    const cam = data.camera ?? { x: 0, y: 0, scale: 1 };
    const sane = (v: number, fallback: number) =>
      Number.isFinite(v) && Math.abs(v) <= CAM_LIMIT ? v : fallback;
    this.camera = {
      x: sane(cam.x, 0),
      y: sane(cam.y, 0),
      scale: sane(cam.scale, 1) || 1,
    };
    this.selection = [];

    /*
     * 界面缩放迁移：存档时的 uiScale 与当前窗口的 uiScale 不同 → 等比换算。
     * 老存档没有 uiScale 字段，按 1 处理（当时的基准）。
     * 不这样做的话，在更大的窗口里打开旧画布，卡片会比新窗口的比例小一圈。
     */
    const savedScale = Number(data.uiScale);
    const nowScale = uiScale();
    if (Number.isFinite(savedScale) && savedScale > 0 && Math.abs(nowScale - savedScale) > 0.02) {
      const r = nowScale / savedScale;
      for (const n of this.nodes) {
        n.x *= r;
        n.y *= r;
        /*
         * 宽高不再乘 r：上面已经按**当前** uiScale 用 drawSizeFor 重算过卡片形状，
         * 这里再乘一次会重复缩放（窗口越大卡片越超标）。
         * 对比卡尺寸由 setCompareNaturalSize 按原图撑开，也不该被这里改动。
         */
      }
      this.camera.x *= r;
      this.camera.y *= r;
    }

    this.commit();
  }

  /* ---------------- 相机 ---------------- */

  setCamera(camera: Camera): void {
    /*
     * 相机坐标夹取：Agent 偶尔会发来 1e17 量级的坐标，
     * 那样所有节点都在视野外。这里挡在入口，不让坏值进内存也不落盘。
     */
    const CAM_LIMIT = 1_000_000;
    const clamp = (v: number, fallback: number) =>
      Number.isFinite(v) && Math.abs(v) <= CAM_LIMIT ? v : fallback;
    this.camera = {
      x: clamp(camera.x, this.camera.x),
      y: clamp(camera.y, this.camera.y),
      scale: clamp(camera.scale, this.camera.scale),
    };
    this.commit();
  }

  /**
   * 只更新相机、不触发重绘。
   * 用于相机动画：动画期间画面整体位移，如果每帧都 commit 会导致
   * 节点/连线 DOM 全量重建，动画明显卡顿。动画结束后再手动 render 一次。
   */
  setCameraSilent(camera: Camera): void {
    // 与 setCamera 同样的夹取：动画帧里算出的相机值也必须挡住坏值，
    // 否则 1e225 之类会经动画写进 camera 再落盘（setCameraSilent 原来直接赋值）。
    const LIMIT = 1_000_000;
    const clamp = (v: number, fallback: number) =>
      Number.isFinite(v) && Math.abs(v) <= LIMIT ? v : fallback;
    this.camera = {
      x: clamp(camera.x, this.camera.x),
      y: clamp(camera.y, this.camera.y),
      scale: clamp(camera.scale, this.camera.scale),
    };
  }

  zoomBy(factor: number, anchor: Point): void {
    this.camera = zoomAt(this.camera, factor, anchor);
    this.commit();
  }

  resetCamera(): void {
    this.camera = { x: 0, y: 0, scale: 1 };
    this.commit();
  }

  /* ---------------- 节点 ---------------- */

  /**
   * 绘画卡按比例的**标准尺寸**。
   *
   * 面积恒定（= NODE_SIZE.draw），只在比例之间改变形状 ——
   * 于是同一比例的两张卡尺寸完全相同，切比例也不会突然变大变小。
   * 建卡、切比例、生成完成都走这一个基准，尺寸才能始终一致。
   */
  private drawSizeFor(ratio: string): { width: number; height: number } {
    const s = uiScale();
    // 统一面积、按比例定形状：同比例的两张卡尺寸完全相同，
    // 切比例只改变形状不改变面积（"统一大小"= 统一面积）。
    return sizeForRatio(ratio, {
      width: Math.round(UNIFIED_CARD.width * s),
      height: Math.round(UNIFIED_CARD.height * s),
    });
  }

  addNode(
    kind: NodeKind,
    at: Point,
    extra?: {
      srcPath?: string;
      /** 落盘完成前的临时预览 URL（blob:），见 CanvasNode.tempUrl */
      tempUrl?: string;
      mediaType?: "image" | "video" | "audio";
      fileName?: string;
      /** 已知像素尺寸：建卡时就能按真实比例定尺寸，避免「先默认比例→加载后再变」的跳动 */
      natural?: { width: number; height: number };
    },
  ): string {
    const base0 = NODE_SIZE[kind];
    // 窗口越大卡片越大（基准 1729 宽）
    const s0 = uiScale();
    const size = { width: Math.round(base0.width * s0), height: Math.round(base0.height * s0) };
    const id = nextId("node");
    /*
     * 有图片路径但没给媒体类型时，按扩展名推断 ——
     * 否则下游「连入参考图」会因为 mediaType 缺失而跳过这张图。
     */
    const guessedMedia: "image" | "video" | "audio" | undefined =
      extra?.mediaType ??
      (extra?.srcPath
        ? /\.(mp4|webm|mov|mkv|avi|m4v)$/i.test(extra.srcPath)
          ? "video"
          : /\.(mp3|wav|m4a|aac|flac|ogg|opus|aiff?)$/i.test(extra.srcPath)
            ? "audio"
            : "image"
        : undefined);

    /*
     * 已知像素尺寸 → 直接按真实比例算卡片大小（和 applyMediaNaturalSize 同一套算法）。
     * 这样卡片一建出来就是最终比例，不会出现「先 1:1 → 加载完突然变形」的闪烁。
     */
    /*
     * 导入的图片/视频：按**真实像素比例**定卡片尺寸（装进一个方框内等比缩放）。
     * 用户要求导入图要与实际尺寸比例一致，不能再一刀切成统一大小。
     * natural 只在这里定一次尺寸；之后 applyMediaNaturalSize 不再改尺寸。
     */
    let cardW = size.width;
    let cardH = size.height;
    if (extra?.natural && extra.natural.width > 0 && extra.natural.height > 0) {
      // 恒定面积 + 真实比例：比例一致，且所有卡片占屏面积差不多
      const fit = sizeForNatural(extra.natural.width, extra.natural.height);
      cardW = fit.width;
      cardH = fit.height;
    }

    const node: CanvasNode = {
      id,
      kind,
      x: at.x - cardW / 2,
      y: at.y - cardH / 2,
      width: cardW,
      height: cardH,
      title: NODE_TITLE[kind],
      bornAt: Date.now(),
      params: defaultGenerationParams(),
      ...(kind === "text" ? { body: "双击编辑内容" } : {}),
      /*
       * 图像对比节点：建出来就是「两个空槽」状态。
       * 必须初始化 compare，否则 fillCardContent 里的 `if (node.compare)`
       * 不成立，卡片会走普通图片卡分支（显示单调的占位图标）。
       */
      ...(kind === "compare" ? { compare: { beforePath: "", afterPath: "", split: 0.5 } } : {}),
      ...(extra?.srcPath ? { srcPath: extra.srcPath } : {}),
      ...(extra?.tempUrl ? { tempUrl: extra.tempUrl } : {}),
      ...(guessedMedia ? { mediaType: guessedMedia } : {}),
      ...(extra?.fileName ? { fileName: extra.fileName } : {}),
      ...(extra?.natural ? { mediaNatural: extra.natural } : {}),
    };
    this.nodes.push(node);
    this.selection = [id];
    this.commit();
    return id;
  }

  /** 尺寸插值动画的 rAF 句柄（按节点 id） */
  private sizeRafs = new Map<string, number>();

  /** 更新节点的生成参数（合并式） */
  updateParams(id: string, patch: Partial<GenerationParams>): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node) return;
    const prev = node.params ?? defaultGenerationParams();
    node.params = { ...prev, ...patch };

    // 比例变化：按统一面积基准重算卡片形状（平滑插值），面积恒定
    if (patch.ratio && patch.ratio !== prev.ratio) {
      const next =
        node.kind === "pano"
          ? { width: Math.round(UNIFIED_CARD.width * uiScale()), height: Math.round(UNIFIED_CARD.height * uiScale() / 2) }
          : this.drawSizeFor(patch.ratio);
      // animateSize 内部每帧 commit；这里直接插值到新形状
      this.animateSize(id, node, next);
      this.commit();
      return;
    }

    this.commit();
  }

  /**
   * 尺寸插值：从当前宽高平滑过渡到目标宽高。
   * 锚点是**卡片底边 + 水平中心**：底边（贴输入框那条）全程锁死不动，
   * 只从顶边和左右两侧变形，切换比例时视觉上「下面稳住、上面伸缩」。
   */
  private animateSize(
    id: string,
    node: CanvasNode,
    target: { width: number; height: number },
  ): void {
    const existing = this.sizeRafs.get(id);
    if (existing) cancelAnimationFrame(existing);

    // 起点用当前实际尺寸（可能是上一次插值中间态）
    const fromW = node.width;
    const fromH = node.height;
    /*
     * 底边 / 水平中心在**插值开始时**取一次快照，之后全程复用常量。
     * 不能在每帧里重新算 node.y + node.height —— 那样一旦别处（面板居中、
     * 堆叠、自动居中）动过 node.y，底边就会跟着漂移，表现为「底部在动」。
     */
    const bottom = node.y + node.height;
    const centerX = node.x + node.width / 2;
    const t0 = performance.now();
    /*
     * 平滑缓动，**不做回弹**。
     *
     * 之前用 easeOutBack（OVERSHOOT=1.22）让尺寸先超过目标再弹回，
     * 叠加每帧 Math.round 取整，切换比例时卡片会「抖一下」——超调那几帧
     * 明显比最终尺寸大一圈，眼睛看得很清楚（用户反馈）。
     * 改成 easeOutCubic：单调收敛到目标值，全程不超调，也就不会抖。
     */
    const DURATION = 200;
    const easeOutCubic = (p: number): number => 1 - Math.pow(1 - p, 3);

    const step = (now: number) => {
      const t = Math.min(1, (now - t0) / DURATION);
      const e = easeOutCubic(t);
      /*
       * 插值期间**不取整**：Math.round 会在两个整数间来回跳（尤其尺寸接近时），
       * 表现就是卡片边缘像素抖动。用浮点值直接写，浏览器子像素渲染很平滑，
       * 最后一帧再对齐到精确目标。
       */
      node.width = fromW + (target.width - fromW) * e;
      node.height = fromH + (target.height - fromH) * e;
      node.y = bottom - node.height;
      node.x = centerX - node.width / 2;
      this.commit();
      if (t < 1) {
        this.sizeRafs.set(id, requestAnimationFrame(step));
      } else {
        // 收尾对齐到精确目标值，避免浮点误差
        node.width = target.width;
        node.height = target.height;
        node.y = bottom - node.height;
        node.x = centerX - node.width / 2;
        this.commit();
        this.sizeRafs.delete(id);
      }
    };
    this.sizeRafs.set(id, requestAnimationFrame(step));
  }

  /** 标记节点入场动画已播放完毕（之后重绘不再重播） */
  markEntered(id: string): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node || node.entered) return;
    node.entered = true;
    // 刻意不 commit：重绘会把 is-entering class 重新加上，导致动画重播
  }

  /** 设置节点「生成中」状态（卡片显示生成动画 + 计时） */
  setGenerating(id: string, on: boolean): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node) return;
    node.generating = on;
    node.genStartedAt = on ? Date.now() : undefined;
    // 开始新一轮生成时清掉上次的错误提示
    if (on) node.genError = undefined;
    this.commit();
  }

  /** 记录生成失败原因（卡片上显示，避免「点了没反应」） */
  setGenError(id: string, message?: string): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node) return;
    node.genError = message;
    this.commit();
  }

  /**
   * 把生成结果直接挂到节点上（绘图卡片自己显示图片，不再新建图片节点）。
   * 清掉生成中状态，让卡片从动画切回图片。
   */
  setNodeImage(
    id: string,
    image: { srcPath: string; fileName?: string },
  ): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node) return;
    node.srcPath = image.srcPath;
    node.mediaType = "image";
    if (image.fileName) node.fileName = image.fileName;
    // 尺寸交给 applyMediaNaturalSize 重新探测/校准
    node.mediaNatural = undefined;
    node.generating = false;
    node.genStartedAt = undefined;
    /*
     * 3D 模型卡固定 1:1 正方形：它不该继承生成时那张超宽底图的比例，
     * 也方便在卡内旋转查看模型（用户要求）。
     */
    const s = uiScale();
    const side = Math.round(360 * s);
    const cx = node.x + node.width / 2;
    const cy = node.y + node.height / 2;
    node.width = side;
    node.height = side;
    node.x = cx - side / 2;
    node.y = cy - side / 2;
    this.commit();
  }

  /**
   * 落盘完成后，把临时预览（tempUrl）换成正式磁盘路径。
   *
   * 用于「从系统拖入大文件」：卡片先用 blob URL 秒出，后台写完盘再调这个，
   * 之后生成/导出等依赖磁盘路径的功能才能用。
   */
  setNodeSrcPath(id: string, srcPath: string, fileName?: string): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node) return;
    node.srcPath = srcPath;
    if (fileName) node.fileName = fileName;
    /*
     * **保留 tempUrl（blob 预览）不清掉**：
     * blob 与落盘文件是同一张图，继续用 blob 显示可避免
     * 「换 src → <img> 重建 → 空一帧」的闪烁。
     * cardSignature 里 tempUrl 优先，签名恒定，DOM 不重建；
     * tempUrl 只在 loadSnapshot 时清掉（blob URL 刷新后失效）。
     */
    this.commit();
  }

  /**
   * 写入 3D 模型（Pixal3D 图生 3D）：GLB 路径 + 预览图，递增 version 触发重建。
   */
  setNode3D(
    id: string,
    info: {
      glbPath: string;
      previewPath?: string;
      sourceImage?: string;
      stats?: string;
      quality?: Model3DQuality;
    },
  ): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node) return;
    const prev = node.model3d;
    node.model3d = {
      glbPath: info.glbPath,
      previewPath: info.previewPath ?? prev?.previewPath,
      sourceImage: info.sourceImage ?? prev?.sourceImage,
      stats: info.stats ?? prev?.stats,
      quality: info.quality ?? prev?.quality,
      version: (prev?.version ?? 0) + 1,
    };
    node.generating = false;
    node.genStartedAt = undefined;
    this.commit();
  }

  /** 写入 3D 高斯（SHARP）结果，卡片固定 1:1 */
  setNodeSharp3D(
    id: string,
    info: { plyPath: string; sourceImage?: string; stats?: string },
  ): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node) return;
    const prev = node.sharp3d;
    node.sharp3d = {
      plyPath: info.plyPath,
      sourceImage: info.sourceImage ?? prev?.sourceImage,
      stats: info.stats ?? prev?.stats,
      version: (prev?.version ?? 0) + 1,
    };
    node.generating = false;
    node.genStartedAt = undefined;
    const side = Math.round(360 * uiScale());
    const cx = node.x + node.width / 2;
    const cy = node.y + node.height / 2;
    node.width = side;
    node.height = side;
    node.x = cx - side / 2;
    node.y = cy - side / 2;
    this.commit();
  }

  /**
   * 把若干卡片编为一组（同组卡片拖动时一起移动）。
   * @returns 新建的编组 id
   */
  groupNodes(nodeIds: string[], name?: string): string {
    const ids = nodeIds.filter((id) => this.nodes.some((n) => n.id === id));
    if (ids.length < 1) return "";
    const groupId = nextId("group");
    for (const n of this.nodes) {
      if (ids.includes(n.id)) n.groupId = groupId;
    }
    this.groups.push({
      id: groupId,
      name: name?.trim() || `编组 ${this.groups.length + 1}`,
      nodeIds: ids,
    });
    this.commit();
    return groupId;
  }

  /** 解散一个编组（成员保留，只解除关联） */
  ungroup(groupId: string): void {
    for (const n of this.nodes) {
      if (n.groupId === groupId) delete n.groupId;
    }
    this.groups = this.groups.filter((g) => g.id !== groupId);
    this.commit();
  }

  /** 取某个节点所在组的成员 id（含自身）；无组时只返回自身 */
  groupMembersOf(nodeId: string): string[] {
    const node = this.nodes.find((n) => n.id === nodeId);
    if (!node?.groupId) return [nodeId];
    return this.nodes.filter((n) => n.groupId === node.groupId).map((n) => n.id);
  }

  /** 挂上高清前后对比（原图 / 高清图），触发卡片重建 */
  setCompare(id: string, beforePath: string, afterPath: string): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node) return;
    node.compare = { beforePath, afterPath, split: 0.5 };
    this.commit();
  }

  /**
   * 图像对比节点：往左侧（原图）或右侧（对比图）放一张图。
   * 空串表示清空该格。两格都还是空的时候卡片显示占位提示。
   */
  setCompareSide(id: string, side: "before" | "after", srcPath: string): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node) return;
    if (!node.compare) {
      node.compare = { beforePath: "", afterPath: "", split: 0.5 };
    }
    if (side === "before") node.compare.beforePath = srcPath;
    else node.compare.afterPath = srcPath;
    node.fileName = undefined;
    /*
     * 清掉已记录的原始尺寸，强制卡片重新探测 ——
     * 否则换了一张分辨率不同的图，卡片还按旧尺寸显示。
     */
    node.mediaNatural = undefined;
    this.commit();
  }

  /** 记录对比分割线位置（拖动时高频调用，不 commit 以免整卡重建） */
  setCompareSplit(id: string, split: number): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node?.compare) return;
    node.compare.split = Math.max(0, Math.min(1, split));
  }

  /**
   * 图像对比节点：按原图**比例**给一个合适的卡片尺寸。
   *
   * 对比卡是看细节用的，图片来源是原文件（asset，不压缩）。
   * 清晰度关键在「显示尺寸别太小」：按原图比例等比缩放，最长边封顶 1600px ——
   * 比普通卡的恒定面积大得多（超宽图能看清细节），又不会像 4096 那样横穿画布。
   */
  setCompareNaturalSize(id: string, natW: number, natH: number): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node || node.kind !== "compare") return;
    if (!natW || !natH) return;

    node.mediaNatural = { width: natW, height: natH };

    /*
     * 按原图比例等比缩放，最长边封顶 1600px（乘 uiScale）：
     * 小图保持原始尺寸 1:1（最清晰），大图等比缩到 1600 长边（仍看得清）。
     */
    const MAX_EDGE = 1600 * uiScale();
    const scale = Math.min(1, MAX_EDGE / Math.max(natW, natH));
    const width = Math.max(1, Math.round(natW * scale));
    const height = Math.max(1, Math.round(natH * scale));
    if (node.width === width && node.height === height) {
      this.commit();
      return;
    }
    // 中心固定，避免尺寸变化时卡片位移
    const cx = node.x + node.width / 2;
    const cy = node.y + node.height / 2;
    node.width = width;
    node.height = height;
    node.x = cx - width / 2;
    node.y = cy - height / 2;
    this.commit();
  }

  /** 整组替换区域列表（画布桥 / Agent 用） */
  setAreas(id: string, areas: AreaRegion[]): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node) return;
    node.areas = areas;
    this.commit();
  }

  /**
   * 堆叠多张卡片：对齐到同一位置，只显示最上面一张（主卡）。
   *
   * @param ids      参与堆叠的节点
   * @param mainId   主卡（栈顶，最上层、连线锚定它）。不传则用数组最后一个。
   * @param anchorId 位置锚点（整叠对齐到它的坐标）。不传则用主卡坐标。
   *
   * 为什么把「主卡」和「位置锚点」分开：
   *   生成新图后，用户要的是**新图当主卡显示在最上层**（替换旧卡），
   *   但整叠不该跳位置 —— 位置应该留在原来那张卡的地方。
   *   之前 mainId 同时决定位置，导致新图在主卡时整叠跳到新图坐标（看起来"卡片跑了"）。
   */
  stackNodes(ids: string[], mainId?: string, anchorId?: string): string {
    const members = this.nodes.filter((n) => ids.includes(n.id));
    if (members.length < 2) return "";
    const stackId = nextId("stack");
    // 主卡：优先 mainId，否则数组最后一个
    const main =
      (mainId && members.find((n) => n.id === mainId)) ||
      members[members.length - 1];
    // 位置锚点：优先 anchorId，否则用主卡
    const anchor =
      (anchorId && members.find((n) => n.id === anchorId)) || main;
    /*
     * 统一尺寸：取**出现次数最多的那种尺寸**（众数），而不是主卡的 ——
     * 一叠通常是同一次生成/同一批导入的图，尺寸大多一致；
     * 用众数最不容易让多数卡片变形。同票时优先主卡尺寸。
     * 记录各自原始尺寸，解散时恢复。
     */
    const sizeKey = (n: CanvasNode): string =>
      `${Math.round(n.width)}x${Math.round(n.height)}`;
    const tally = new Map<string, { count: number; w: number; h: number }>();
    for (const n of members) {
      const k = sizeKey(n);
      const cur = tally.get(k);
      if (cur) cur.count += 1;
      else tally.set(k, { count: 1, w: n.width, h: n.height });
    }
    let uniW = main.width;
    let uniH = main.height;
    let bestCount = 0;
    for (const [, v] of tally) {
      // 严格大于才替换 → 同票时保留主卡尺寸（先入为主）
      if (v.count > bestCount) {
        bestCount = v.count;
        uniW = v.w;
        uniH = v.h;
      }
    }

    for (const n of members) {
      n.stackId = stackId;
      n.stackExpanded = false;
      n.stackMain = n.id === main.id; // 显式标记主卡
      n.x = anchor.x;
      n.y = anchor.y;
      // 统一尺寸：堆叠成员本来就是统一大小，无需记录旧尺寸或改宽高
      void uniW;
      void uniH;
    }
    this.commit();
    return stackId;
  }

  /** 展开 / 收起堆叠 */
  setStackExpanded(stackId: string, expanded: boolean): void {
    // 用 stackMembers 取正确顺序（主卡永远在最后）
    const members = this.stackMembers(stackId);
    if (!members.length) return;
    const top = members[members.length - 1]; // 主卡（栈顶）
    if (expanded) {
      /*
       * 展开：**主卡原地不动**，其余成员依次排在它**正下方**（竖排）。
       *
       * 之前是 3 列横铺，主卡外的卡片会跑到右边、把画面撑得很宽，
       * 生成新图时整叠还会重排、位置乱跳（用户反馈"卡片会移动出去/向下移"）。
       * 现在改成主卡在顶、旧卡往下叠，主卡坐标始终不变 —— 稳定、不乱跑。
       */
      const GAP = 16;
      // 主卡排第一，其余按原顺序跟在下面
      const ordered = [top, ...members.filter((n) => n.id !== top.id)];
      let y = top.y;
      ordered.forEach((n, i) => {
        n.x = top.x; // 全部左对齐到主卡
        if (i === 0) {
          y = top.y + n.height + GAP; // 第一张是主卡，下一张从它下方开始
        } else {
          n.y = y;
          y += n.height + GAP;
        }
      });
    } else {
      // 收起：全部对齐到主卡坐标，成为一叠
      for (const n of members) {
        n.x = top.x;
        n.y = top.y;
      }
    }
    for (const n of members) n.stackExpanded = expanded;
    this.commit();
  }

  /** 解散堆叠（成员恢复独立尺寸，并按原始尺寸整齐散开） */
  unstack(stackId: string): void {
    const members = this.nodes.filter((n) => n.stackId === stackId);
    const top = members[members.length - 1];

    // 1) 统一尺寸：解散后仍是统一大小，不再恢复各卡历史尺寸
    for (const n of members) {
      n.width = Math.round(UNIFIED_CARD.width * uiScale());
      n.height = Math.round(UNIFIED_CARD.height * uiScale());
      n.preStackSize = undefined;
    }

    // 2) 再按网格散开：收起时所有成员坐标相同，不散开会完全重叠
    if (members.length > 1 && top) {
      const COLS = 3;
      const GAP = 16;
      const colW = Math.max(...members.map((m) => m.width));
      const rowH = Math.max(...members.map((m) => m.height));
      members.forEach((m, i) => {
        const col = i % COLS;
        const row = Math.floor(i / COLS);
        m.x = top.x + col * (colW + GAP);
        m.y = top.y + row * (rowH + GAP);
      });
    }

    for (const n of this.nodes) {
      if (n.stackId === stackId) {
        n.stackId = undefined;
        n.stackExpanded = undefined;
        n.stackMain = undefined;
      }
    }
    this.commit();
  }

  /**
   * 取某个堆叠的全部成员。**主卡（stackMain）永远排在最后**，
   * 这样所有用 `members[members.length-1]` 当栈顶的既有逻辑都自动拿到主卡。
   */
  stackMembers(stackId: string): CanvasNode[] {
    const all = this.nodes.filter((n) => n.stackId === stackId);
    // 主卡排最后（= 视觉最上层），其余保持原顺序
    const main = all.filter((n) => n.stackMain);
    const rest = all.filter((n) => !n.stackMain);
    // 没有主卡标记（旧存档）时退回原顺序，最后一个当栈顶
    return main.length ? [...rest, ...main] : all;
  }

  /** 区域构图：切换卡片内小窗口的显示/隐藏 */
  setNodeHideRegions(id: string, hide: boolean): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node) return;
    node.hideRegions = hide;
    this.commit();
  }

  /** 新增一个区域窗口（归一化坐标） */
  addArea(id: string, region: AreaRegion): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node) return;
    node.areas = [...(node.areas ?? []), region];
    this.commit();
  }

  /** 更新区域窗口（位置/大小/提示词） */
  updateArea(id: string, regionId: string, patch: Partial<AreaRegion>): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node?.areas) return;
    node.areas = node.areas.map((r) => (r.id === regionId ? { ...r, ...patch } : r));
    this.commit();
  }

  /** 删除区域窗口 */
  removeArea(id: string, regionId: string): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node?.areas) return;
    node.areas = node.areas.filter((r) => r.id !== regionId);
    this.commit();
  }

  /** 设置 LoRA 卡片选中的风格 LoRA */
  setLoras(id: string, list: LoraEntry[]): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node) return;
    // 去重（按 name），保持传入顺序
    const seen = new Set<string>();
    const next: LoraEntry[] = [];
    for (const it of list) {
      const name = String(it.name || "").trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const s = Number(it.strength);
      next.push({
        name,
        group: String(it.group || ""),
        strength: Number.isFinite(s) ? Math.max(0, Math.min(2, s)) : 1,
      });
    }
    node.loras = next;
    /*
     * 只在标题还是默认值时自动命名。
     * 用户/Agent 显式起的标题（如 "MEGA-LORA"）必须保留——
     * 之前无条件改名，导致后续按标题引用找不到这张卡。
     */
    const autoTitle =
      !node.title || node.title === "LoRA" || node.title.startsWith("LoRA ×");
    if (autoTitle) {
      node.title = next.length
        ? next.length === 1
          ? next[0].name.split("\\").pop()!.replace(/\.safetensors$/i, "")
          : `LoRA × ${next.length}`
        : "LoRA";
    }
    this.commit();
  }

  /** 取某节点已选 LoRA（兼容旧单值字段） */
  lorasOf(id: string): LoraEntry[] {
    const node = this.nodes.find((n) => n.id === id);
    return node?.loras ?? [];
  }

  /** 更新高清设置卡（模型 / 预设 / 倍数），版本号 +1 触发卡片重建 */
  setHD(
    id: string,
    patch: { sourceId?: string; srcPath?: string; model: string; preset: "1K" | "2K" | "4K"; scale: number },
  ): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node) return;
    const prev = node.hd;
    node.hd = { ...patch, sourceId: patch.sourceId ?? prev?.sourceId, srcPath: patch.srcPath ?? prev?.srcPath };
    node.title = node.title === "高清处理" ? `高清处理 · ${patch.preset}` : node.title;
    this.commit();
  }

  /**
   * 媒体文件尺寸探测完成后：按图片原始宽高比调整卡片大小。
   *
   * 规则：
   *   · 卡片宽度统一固定为 260，与普通卡片（300 宽）拉开一点但不再过大
   *   · 高度按图片比例算，限制在 [150, 230]，方形图不会撑成巨块
   *   · 保持底边位置不变（向上/下扩展），与比例切换的锚定规则一致
   */
  /**
   * 整体缩放世界（窗口尺寸变化时调用）。
   *
   * 用户把窗口拉大后，屏幕上的卡片占屏比例会变小、显得很小。
   * 这里把所有节点的坐标与尺寸同乘 ratio，并调整相机，
   * 让「视口中心那一点」保持在原来的屏幕位置 —— 观感就是整体等比放大。
   *
   * 只改数据，不做动画（拖窗口过程中每帧都可能触发）。
   */
  scaleWorld(ratio: number, viewportW: number, viewportH: number): void {
    if (!Number.isFinite(ratio) || ratio <= 0 || Math.abs(ratio - 1) < 0.001) return;

    // 视口中心对应的世界坐标（缩放前）
    const cam = this.camera;
    const wc = {
      x: (viewportW / 2 - cam.x) / cam.scale,
      y: (viewportH / 2 - cam.y) / cam.scale,
    };

    for (const n of this.nodes) {
      n.x *= ratio;
      n.y *= ratio;
      n.width *= ratio;
      n.height *= ratio;
      /*
       * mediaNatural 是图片的**原始像素**尺寸（不是卡片尺寸），不参与缩放 ——
       * 否则下次 applyMediaNaturalSize 会拿缩放过的「原始尺寸」再算一遍，比例就错了。
       */
    }

    /*
     * 相机补偿：让原来的世界中心点仍然落在屏幕中心。
     * screen = world*scale + cam  →  cam' = C - r*wc*scale
     */
    cam.x = viewportW / 2 - wc.x * ratio * cam.scale;
    cam.y = viewportH / 2 - wc.y * ratio * cam.scale;

    this.commit();
  }

  applyMediaNaturalSize(id: string, natW: number, natH: number): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node) return;
    if (!natW || !natH) return;
    node.mediaNatural = { width: natW, height: natH };

    /*
     * 卡片形状必须跟着图片真实比例走 —— 这是修复「设了 21:9 却显示成 1:1」的关键：
     * 生成结果写回源卡时只调了本方法，若这里不重算尺寸，卡片会一直保持旧形状。
     *
     * 跳过的情况：
     *   · 堆叠成员：尺寸由 stackNodes 统一，各自重算会让整叠散架；
     *   · 对比卡：尺寸由 setCompareNaturalSize 按原图撑开；
     *   · 开了 21:9 压缩开关：卡片框固定 21:9，不能被原图比例覆盖。
     */
    if (node.stackId || node.kind === "compare" || node.compress219) {
      this.commit();
      return;
    }
    // 只有媒体类卡片按真实比例成型；文本/LoRA/HD 等非媒体卡保持原尺寸
    const isMediaKind =
      node.kind === "image" ||
      node.kind === "video" ||
      node.kind === "draw" ||
      node.kind === "pano";
    if (!isMediaKind) {
      this.commit();
      return;
    }

    const fit = node.kind === "pano"
      // 360 全景固定 2:1 ERP
      ? { width: Math.round(360 * uiScale()), height: Math.round(180 * uiScale()) }
      : sizeForNatural(natW, natH);
    if (node.width === fit.width && node.height === fit.height) {
      this.commit();
      return;
    }
    // 中心固定，避免尺寸变化时卡片位移
    const cx = node.x + node.width / 2;
    const cy = node.y + node.height / 2;
    node.width = fit.width;
    node.height = fit.height;
    node.x = cx - fit.width / 2;
    node.y = cy - fit.height / 2;
    this.commit();
  }

  /**
   * 直接设置卡片宽高（保持中心不动）。
   * 供「压缩比例到 21:9」这类需要真正改变画幅的操作使用 ——
   * applyMediaNaturalSize 只记录像素不改尺寸，画幅变化必须用这个方法。
   */
  setNodeSize(id: string, width: number, height: number): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node || !width || !height) return;
    const cx = node.x + node.width / 2;
    const cy = node.y + node.height / 2;
    node.width = Math.max(1, Math.round(width));
    node.height = Math.max(1, Math.round(height));
    node.x = cx - node.width / 2;
    node.y = cy - node.height / 2;
    this.commit();
  }

  /**
   * 切换 21:9 压缩开关（非破坏性，只改显示不改源文件）。
   *
   * 开启：卡片框变 21:9，图片靠 CSS 横向压扁塞满（见 production-card 的 .is-219）。
   * 关闭：按 mediaNatural 原始比例恢复卡片尺寸。
   * @returns 是否成功切换（原图比例 ≤ 21:9 时不允许开启）
   */
  toggleCompress219(id: string): boolean {
    const node = this.nodes.find((n) => n.id === id);
    if (!node) return false;
    const nat = node.mediaNatural;
    if (!nat || !nat.width || !nat.height) return false;

    const next = !node.compress219;
    if (next) {
      // 只有原图宽高比 > 21:9（2.333）才允许压缩
      if (nat.width / nat.height <= 21 / 9) return false;
      node.compress219 = true;
      const s = uiScale();
      const h = Math.round(9 * 40 * s);
      const w = Math.round(21 * 40 * s);
      const cx = node.x + node.width / 2;
      const cy = node.y + node.height / 2;
      node.width = w;
      node.height = h;
      node.x = cx - w / 2;
      node.y = cy - h / 2;
    } else {
      node.compress219 = false;
      // 恢复原始比例（恒定面积 + 真实比例）
      const fit = sizeForNatural(nat.width, nat.height);
      const cx = node.x + node.width / 2;
      const cy = node.y + node.height / 2;
      node.width = fit.width;
      node.height = fit.height;
      node.x = cx - fit.width / 2;
      node.y = cy - fit.height / 2;
    }
    this.commit();
    return true;
  }

  moveNode(id: string, x: number, y: number): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node) return;
    // 坏坐标挡在入口：1e171 这种会让画布/缩略图彻底失效
    if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 1_000_000 || Math.abs(y) > 1_000_000) {
      return;
    }
    node.x = x;
    node.y = y;
    this.commit();
  }

  updateNode(id: string, patch: Partial<CanvasNode>): void {
    const node = this.nodes.find((n) => n.id === id);
    if (!node) return;
    // 坐标/尺寸字段先过一遍合法性：非有限 number（含 undefined / null / NaN / 超限）一律剔除，
    // 坏值不进内存不落盘（之前只拦 number 类型，undefined 会漏过把坐标写成 undefined）。
    const clean: Partial<CanvasNode> = { ...patch };
    const LIM = 1_000_000;
    const badCoord = (v: unknown) =>
      !(typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= LIM);
    if ("x" in clean && badCoord(clean.x)) delete clean.x;
    if ("y" in clean && badCoord(clean.y)) delete clean.y;
    if ("width" in clean && (badCoord(clean.width) || (clean.width as number) <= 0)) delete clean.width;
    if ("height" in clean && (badCoord(clean.height) || (clean.height as number) <= 0)) delete clean.height;
    /*
     * 统一尺寸：忽略一切外部写入的 width/height（Agent / bridge / 旧代码），
     * 卡片大小只会由 UNIFIED_CARD 决定，任何状态都不变。
     */
    delete clean.width;
    delete clean.height;
    Object.assign(node, clean);
    this.commit();
  }

  /** 用世界坐标矩形整体平移节点（拖拽多个节点时用） */
  translateNodes(ids: string[], dx: number, dy: number): void {
    // 位移量本身必须是有限的合理值，否则一次拖动就能把卡片甩到 1e171
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || Math.abs(dx) > 1_000_000 || Math.abs(dy) > 1_000_000) {
      return;
    }
    const set = new Set(ids);
    this.nodes.forEach((n) => {
      if (set.has(n.id)) {
        n.x += dx;
        n.y += dy;
      }
    });
    this.commit();
  }

  /* ---------------- 选择 ---------------- */

  select(id: string, additive: boolean): void {
    if (!additive) {
      this.selection = [id];
    } else if (this.selection.includes(id)) {
      this.selection = this.selection.filter((v) => v !== id);
    } else {
      this.selection.push(id);
    }
    this.commit();
  }

  setSelection(ids: string[]): void {
    this.selection = ids;
    this.commit();
  }

  clearSelection(): void {
    if (this.selection.length === 0) return;
    this.selection = [];
    this.commit();
  }

  /** 框选（世界坐标矩形） */
  selectInRect(worldRect: Rect): void {
    const ids = this.nodes
      .filter((n) => {
        const r = nodeRect(n);
        return !(
          r.x + r.width < worldRect.x ||
          worldRect.x + worldRect.width < r.x ||
          r.y + r.height < worldRect.y ||
          worldRect.y + worldRect.height < r.y
        );
      })
      .map((n) => n.id);
    this.selection = ids;
    this.commit();
  }

  /* ---------------- 连线 ---------------- */

  connect(from: string, to: string): void {
    if (from === to) return;
    if (this.edges.some((e) => e.from === from && e.to === to)) return;
    this.edges.push({ id: nextId("edge"), from, to });
    this.syncCompareFromEdges(to);
    this.commit();
  }

  /** 删除单条连线（供「连线中心删除按钮」使用） */
  removeEdge(edgeId: string): void {
    const before = this.edges.length;
    this.edges = this.edges.filter((e) => e.id !== edgeId);
    if (this.edges.length !== before) {
      // 连线断开后对比卡可能少了一张图，重新同步
      this.nodes
        .filter((n) => n.kind === "compare")
        .forEach((n) => this.syncCompareFromEdges(n.id));
      this.commit();
    }
  }

  /**
   * 按**连线**自动填充「图像对比」卡片的左右两格。
   *
   * 用户把两张图片卡分别连到对比节点上时，应该直接显示这两张图，
   * 不需要再手动拖一遍。规则：
   *   · 收集所有连入本卡的图片（排除视频）；
   *   · 按连线创建顺序，第一张填左、第二张填右；
   *   · 超过两张的忽略；
   *   · 已经手动拖入的图片**不覆盖**（手动优先），
   *     除非连线带来的图片填的是空着的那一格。
   */
  private syncCompareFromEdges(nodeId: string): void {
    const node = this.nodes.find((n) => n.id === nodeId);
    if (!node || node.kind !== "compare") return;
    if (!node.compare) node.compare = { beforePath: "", afterPath: "", split: 0.5 };

    const incoming: string[] = [];
    for (const edge of this.edges) {
      /*
       * 两个方向都算：绝大多数是「图片卡 → 对比卡」，
       * 但也可能从对比卡的加号拖向图片卡，方向反过来同样应该生效。
       */
      const otherId =
        edge.to === nodeId ? edge.from : edge.from === nodeId ? edge.to : null;
      if (!otherId) continue;
      const src = this.nodes.find((n) => n.id === otherId);
      if (!src?.srcPath) continue;
      const isVideo =
        src.mediaType === "video" || /\.(mp4|webm|mov|mkv|avi|m4v)$/i.test(src.srcPath);
      if (isVideo) continue;
      if (incoming.includes(src.srcPath)) continue;
      incoming.push(src.srcPath);
    }
    if (!incoming.length) return;

    /*
     * 已有手动拖入的图时，只在空着的格子补图，不覆盖用户的选择；
     * 两格都空则按连线顺序填（第一张左、第二张右）。
     */
    const cmp = node.compare;
    const before = cmp.beforePath;
    const after = cmp.afterPath;
    if (!before) cmp.beforePath = incoming[0] ?? "";
    if (!after) {
      const rest = incoming.find((p) => p !== cmp.beforePath);
      if (rest) cmp.afterPath = rest;
    }
    /*
     * 路径变了就清掉旧尺寸记录，卡片会重新探测原图像素并撑到全精度。
     */
    if (cmp.beforePath !== before || cmp.afterPath !== after) {
      node.mediaNatural = undefined;
    }
  }

  /**
   * 从堆叠的统一加号连线：整叠作为一张卡，只存**一条**边（栈顶 ↔ 目标）。
   *
   * 之前是给整叠每个成员各存一条边，结果：
   *   · 渲染时画出 N 条几乎重叠的线，很乱；
   *   · 解除堆叠后这些边全留着，变成一堆重复连线。
   * 现在只存一条，渲染时按堆叠分组自动代表整叠（见 CanvasEngine 的连线渲染）。
   */
  connectStackTo(stackId: string, to: string): void {
    const members = this.stackMembers(stackId);
    if (!members.length) return;
    const top = members[members.length - 1];
    if (top.id === to) return;
    if (this.edges.some((e) => e.from === top.id && e.to === to)) return;
    this.edges.push({ id: nextId("edge"), from: top.id, to });
    this.commit();
  }

  /* ---------------- 删除 ---------------- */

  /** 删除指定节点及其相关连线 */
  removeNode(id: string): void {
    const doomed = new Set([id]);
    this.nodes = this.nodes.filter((n) => !doomed.has(n.id));
    this.edges = edgesWithoutSelection(this.edges, doomed);
    this.selection = this.selection.filter((s) => !doomed.has(s));
    this.commit();
  }

  removeSelected(): void {
    if (this.selection.length === 0) return;
    const doomed = new Set(this.selection);
    this.nodes = this.nodes.filter((n) => !doomed.has(n.id));
    this.edges = edgesWithoutSelection(this.edges, doomed);
    this.selection = [];
    this.commit();
  }
}

function edgesWithoutSelection(edges: CanvasEdge[], doomed: Set<string>): CanvasEdge[] {
  return edges.filter((e) => !doomed.has(e.from) && !doomed.has(e.to));
}

/** 方便外部按需导入（保留单节点删除能力） */
export { edgesWithoutNode };

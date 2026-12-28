/**
 * 无限画布内核 · 数据模型
 *
 * 只放可序列化的纯数据：不出现 DOM、SVG、事件对象。
 * 相机变换只在此层描述，实际变换由渲染层套用。
 */

export type NodeKind =
  | "image"
  | "text"
  | "draw"
  | "video"
  | "compare"
  | "model3d"
  | "sharp3d"
  | "hd"
  | "lora"
  | "area"
  | "pano"
  | "audio";

/** 区域构图里的一个小窗口（强指定该区域生成什么） */
export interface AreaRegion {
  id: string;
  /** 归一化坐标 0~1（相对大画布） */
  x: number;
  y: number;
  w: number;
  h: number;
  /** 该区域的提示词（由输入框里 @区域N 指定的内容填入） */
  prompt: string;
}

/**
 * 3D 生成质量档位
 *  · ultra 极速：约 1–2 分钟，素模无贴图（步数 4/4/6/4、768、face 15 万）
 *  · fast  快速：约 5 分钟，完整纹理（步数 8/8/12/8、1024、face 30 万）
 *  · normal 精细：约 19 分钟，最高质量（步数 12/12/20/12、1536、face 70 万）
 */
export type Model3DQuality = "ultra" | "fast" | "normal";

/** 档位 → 网关工作流 id + 展示名 */
export const MODEL3D_QUALITIES: {
  key: Model3DQuality;
  label: string;
  hint: string;
  workflow: string;
}[] = [
  { key: "ultra", label: "极速", hint: "1–2 分钟 · 素模", workflow: "image-pixal3d-ultra" },
  { key: "fast", label: "快速", hint: "约 5 分钟 · 带纹理", workflow: "image-pixal3d-fast" },
  { key: "normal", label: "精细", hint: "约 19 分钟 · 最高质量", workflow: "image-pixal3d" },
];

/** 画质档位 */
export type Quality = "auto" | "1K" | "2K" | "4K" | "8K";

/**
 * 画面比例。
 *
 * 基础比例为通用模型所用；后面那批（1:4/4:1/1:8/8:1/4:5/5:4）是
 * **Banana 3 官方支持**的扩展比例，只在选中 banana-3 时显示，
 * 其它模型不显示（避免选了服务端不支持的比例而报错）。
 *
 * Banana 3 官方全量：1:1, 1:4, 1:8, 2:3, 3:2, 3:4, 4:1, 4:3, 4:5, 5:4, 8:1, 9:16, 16:9, 21:9
 */
export type Ratio =
  | "auto"
  | "1:1"
  | "16:9"
  | "9:16"
  | "4:3"
  | "3:4"
  | "21:9"
  | "3:2"
  | "2:3"
  // ↓ Banana 3 专属扩展比例
  | "1:4"
  | "4:1"
  | "1:8"
  | "8:1"
  | "4:5"
  | "5:4";

/** Banana 3 专属比例集合（用于 UI 按模型显隐） */
export const BANANA3_RATIOS: ReadonlySet<string> = new Set([
  "1:4",
  "4:1",
  "1:8",
  "8:1",
  "4:5",
  "5:4",
]);

/**
 * 一次生成的参数集合。
 * 挂在节点上，随节点一起持久化；提示词面板直接读写它。
 */
export interface GenerationParams {
  /** 提示词 */
  prompt: string;
  /** 选中的模型（当前无模型列表，保留字段备用） */
  model: string;
  /** 画质 */
  quality: Quality;
  /** 比例 */
  ratio: Ratio;
  /** 生成张数 */
  count: number;
  /** 固定种子（未开启时为 null） */
  seed: number | null;
  /** 是否使用固定种子 */
  useSeed: boolean;
  /** 透明图层 */
  transparent: boolean;
}

/** 记住用户上次选的生图模型（新卡默认用它，避免每次重开都变回第一个） */
const LAST_MODEL_KEY = "mori:canvas:last-model:v1";
/** 记住上次选的比例 / 清晰度（同样避免新卡回落成写死的默认值） */
const LAST_RATIO_KEY = "mori:canvas:last-ratio:v1";
const LAST_QUALITY_KEY = "mori:canvas:last-quality:v1";

export function getLastUsedModel(): string {
  try {
    const v = localStorage.getItem(LAST_MODEL_KEY) ?? "";
    // 老版本记住的 banana-2.1 已下线，迁移到 banana-3
    return /banana-?2/i.test(v) ? "banana-3" : v;
  } catch {
    return "";
  }
}

export function setLastUsedModel(id: string): void {
  try {
    if (id) localStorage.setItem(LAST_MODEL_KEY, id);
  } catch {
    /* 隐私模式忽略 */
  }
}

/** 所有合法比例（用于校验 localStorage 里读出来的值） */
const ALL_RATIOS: ReadonlySet<string> = new Set<Ratio>([
  "auto",
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "21:9",
  "3:2",
  "2:3",
  "1:4",
  "4:1",
  "1:8",
  "8:1",
  "4:5",
  "5:4",
]);
/** 所有合法清晰度 */
const ALL_QUALITIES: ReadonlySet<string> = new Set<Quality>([
  "auto",
  "1K",
  "2K",
  "4K",
  "8K",
]);

/** 上次选的比例（非法值 → 空，回落默认 1:1） */
export function getLastUsedRatio(): Ratio | "" {
  try {
    const v = localStorage.getItem(LAST_RATIO_KEY) ?? "";
    return ALL_RATIOS.has(v) ? (v as Ratio) : "";
  } catch {
    return "";
  }
}

export function setLastUsedRatio(ratio: string): void {
  try {
    if (ratio) localStorage.setItem(LAST_RATIO_KEY, ratio);
  } catch {
    /* 隐私模式忽略 */
  }
}

/** 上次选的清晰度（非法值 → 空，回落默认 1K） */
export function getLastUsedQuality(): Quality | "" {
  try {
    const v = localStorage.getItem(LAST_QUALITY_KEY) ?? "";
    return ALL_QUALITIES.has(v) ? (v as Quality) : "";
  } catch {
    return "";
  }
}

export function setLastUsedQuality(quality: string): void {
  try {
    if (quality) localStorage.setItem(LAST_QUALITY_KEY, quality);
  } catch {
    /* 隐私模式忽略 */
  }
}

/** 默认生成参数（模型 / 比例 / 清晰度都跟随上次选择） */
export function defaultGenerationParams(): GenerationParams {
  return {
    prompt: "",
    // 用上次选的模型，而不是每次都空 → 回落成列表第一个（用户选的 GPT 会丢）
    model: getLastUsedModel(),
    quality: getLastUsedQuality() || "1K",
    ratio: getLastUsedRatio() || "1:1",
    count: 1,
    seed: null,
    useSeed: false,
    transparent: false,
  };
}

/** 单个已选 LoRA（LoRA 卡片可叠加多个） */export interface LoraEntry {
  /** lora 文件相对名（如 "风格\\水粉墨水风格_T_ral-gouache-ink.safetensors"） */
  name: string;
  /** 强度，默认 1 */
  strength: number;
  /** 所属模型分组 id（krea2 / moss_image / ...） */
  group: string;
}

/** 画布节点（世界坐标） */
export interface CanvasNode {
  id: string;
  kind: NodeKind;
  x: number;
  y: number;
  width: number;
  height: number;
  title: string;
  body?: string;
  color?: string;
  /** 该节点的生成参数 */
  params?: GenerationParams;
  /** 创建时间戳（ms）：用于判断是否为"刚出现"的新节点，播放入场动画 */
  bornAt?: number;
  /** 入场动画是否已播放完毕（重绘时不再重播） */
  entered?: boolean;
  /** 拖入的本地文件路径（图片/视频），用于卡片内预览 */
  srcPath?: string;
  /**
   * 落盘完成前的**临时显示 URL**（blob:）。
   *
   * 从系统拖入大文件时，要先经过「读成字节 → IPC → Rust 写盘」才能拿到 srcPath，
   * 这期间卡片无法显示。用 blob URL 先把卡建出来、立刻显示，
   * 落盘完成后写入 srcPath 并清掉本字段（见 CanvasEngine 的 drop 处理）。
   * 注意：只有它而没有 srcPath 时，卡片是"只读预览"状态，不能用于生成/导出。
   */
  tempUrl?: string;
  /** 文件媒体类型：image / video / audio */
  mediaType?: "image" | "video" | "audio";
  /** 原始文件名（用于卡片右下角信息显示） */
  fileName?: string;
  /** 媒体原始像素尺寸（读文件后探测，用于卡片自适应大小） */
  mediaNatural?: { width: number; height: number };
  /**
   * 是否加载**原图全清晰度**。
   *
   * 默认（false/未设置）：卡片内预览走缩略图（最长边 512px 的 JPEG，带磁盘缓存），
   *   画质够看且极小、极快，符合「画质越小越好」的默认策略。
   * 特定节点（如需要精细查看的对比图）才置 true，直接读原始文件。
   */
  fullQuality?: boolean;
  /**
   * 21:9 压缩开关（非破坏性）：
   *   · true  → 图片横向压扁到 21:9（卡片框也变 21:9），只改显示，不改源文件；
   *   · false/未设置 → 按原始比例显示。
   * 只有原图宽高比大于 21:9 时才允许开启。
   */
  compress219?: boolean;
  /** 是否正在生成（卡片显示生成动画） */
  generating?: boolean;
  /** 生成开始时间戳，用于卡片上的计时 */
  genStartedAt?: number;
  /** 上次生成失败的简短原因（卡片上显示，避免静默失败） */
  genError?: string;
  /** 区域构图：是否隐藏卡片内的小窗口（出图后一键看干净画面） */
  hideRegions?: boolean;
  /** 堆叠组 id：多张卡叠在一起时共用同一个值 */
  stackId?: string;
  /** 堆叠是否展开（展开后成员按对角线错开显示） */
  stackExpanded?: boolean;
  /**
   * 堆叠「主卡」标记：每个堆叠里有且只有一张主卡（栈顶）。
   *
   * 生成新图后，主卡仍固定是**发起生成的那张卡**（绘画卡），新图叠在它下面。
   * 之前按「nodes 数组最后一个」当栈顶，新生成的图会被追加到末尾 → 顶掉主卡，
   * 连线也跟着挪到新图上（用户反馈的 bug）。
   * 现在显式标记主卡，排序时它永远排最后（= 视觉最上层）。
   */
  stackMain?: boolean;
  /**
   * 堆叠前的原始尺寸。堆叠时所有成员会被统一成主卡尺寸（便于整齐叠放），
   * 解散堆叠时按这里记录的值恢复各自原来的大小。
   */
  preStackSize?: { width: number; height: number };
  /** 所属编组 id（框选多张卡片后「编组」，同组一起移动） */
  groupId?: string;
  /**
   * 高清前后对比：原图与高清图（左右拖动分割线对比）。
   * 两张图都用原始文件、不走压缩，保证对比真实。
   */
  compare?: {
    /** 左侧（原图）本地路径；空串表示这一格还没放图 */
    beforePath: string;
    /** 右侧（对比图）本地路径 */
    afterPath: string;
    /** 分割线位置 0~1（默认 0.5） */
    split?: number;
  };
  /**
   * LoRA 卡片：可叠加多个风格 LoRA，连线到图片/视频生成节点后全部生效。
   * 只列「改风格」类，功能性（分割/修复/加速等）不在此列。
   */
  loras?: LoraEntry[];
  /**
   * 区域构图节点：一个大画布，里面叠多个小窗口，
   * 每个窗口写提示词强指定该区域生成什么。
   */
  areas?: AreaRegion[];
  /** 高清处理设置卡：模型 / 倍率 / 预设 */
  hd?: {
    /** 源图片节点 id（连入的图片） */
    sourceId?: string;
    /** 源图片本地路径（兜底） */
    srcPath?: string;
    /** 高清模型 id */
    model: string;
    /** 输出预设：1K / 2K / 4K */
    preset: "1K" | "2K" | "4K";
    /** 放大倍数（模型决定） */
    scale: number;
  };
  /** 3D 模型（Pixal3D 图生 3D）：GLB 文件与预览图 */
  model3d?: {
    /** 生成的 GLB 绝对路径 */
    glbPath: string;
    /** 预览渲染图路径（ComfyUI 输出的 PNG），可能为空 */
    previewPath?: string;
    /** 生成用的底图路径（ComfyUI 的预览图是 temp 类型，网关不返回，
     *  所以卡片优先用这张底图做缩略显示） */
    sourceImage?: string;
    /** 面数/顶点数等统计文案 */
    stats?: string;
    /** 生成质量档位 */
    quality?: Model3DQuality;
    /** 每次重新生成递增，卡片据此重建 */
    version: number;
  };
  /** 3D 高斯泼溅（Apple SHARP 图生 3DGS）：PLY 文件与预览图 */
  sharp3d?: {
    /** PLY 绝对路径 */
    plyPath: string;
    /** 生成用的底图路径 */
    sourceImage?: string;
    /** 统计文案（高斯点数） */
    stats?: string;
    /** 每次重新生成递增，卡片据此重建 */
    version: number;
  };
}

/** 连线：from 的输出端口 → to 的输入端口 */
export interface CanvasEdge {
  id: string;
  from: string;
  to: string;
}

/** 相机：世界 → 屏幕的仿射变换（平移 + 缩放） */
export interface Camera {
  x: number;
  y: number;
  scale: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 缩放边界 */
export const MIN_SCALE = 0.1;
export const MAX_SCALE = 4;

/**
 * 各比例的宽高比（宽 / 高）。
 * 「自适应」用 null 表示跟随内容，卡片保持原比例。
 */
export const RATIO_ASPECT: Record<string, number | null> = {
  auto: null,
  "1:1": 1,
  "16:9": 16 / 9,
  "9:16": 9 / 16,
  "4:3": 4 / 3,
  "3:4": 3 / 4,
  "21:9": 21 / 9,
  "3:2": 3 / 2,
  "2:3": 2 / 3,
  // Banana 3 扩展比例
  "1:4": 1 / 4,
  "4:1": 4,
  "1:8": 1 / 8,
  "8:1": 8,
  "4:5": 4 / 5,
  "5:4": 5 / 4,
};

/**
 * 按比例算出卡片尺寸。
 *
 * 尺寸策略：保持面积不变，w = sqrt(area * aspect)，h = area / w。
 * 这样 1:1 → 16:9 时卡片不会突然变大或变小，只改变形状。
 */
export function sizeForRatio(
  ratio: string,
  base: { width: number; height: number },
): { width: number; height: number } {
  const aspect = RATIO_ASPECT[ratio];
  if (aspect === null || aspect === undefined) return { ...base };
  const area = base.width * base.height;
  const width = Math.round(Math.sqrt(area * aspect));
  const height = Math.round(area / width);
  return { width, height };
}

/** 编组：把若干卡片视为一个整体（框选后「编组」生成） */
export interface CanvasGroup {
  id: string;
  /** 显示名 */
  name: string;
  /** 成员节点 id */
  nodeIds: string[];
}

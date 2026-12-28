/**
 * 区域条件注入（Region Genie）
 *
 * 用 ComfyUI-Region-Genie 插件的 `Region-Genie_Main` 节点做分区生成。
 * 它走 MOSS-Image / Krea 2 原生的**布局提示词**（layout prompt），
 * 各区域在同一张图上按位置加权 —— 出的是**一张统一画面**，
 * 而不是 ComfyUI 原生 area 条件那种「裁一块单独生成再贴回」的拼贴。
 *
 * 数据经 paint_data 传入（JSON 字符串）：
 *   regions[] : { id, color, prompt, type }        区域与提示词
 *   layers[]  : { id, region, shape:"rect", bw, bh, ox, oy }   矩形位置
 *
 * 坐标换算（相对画面中心，单位是短边比例）：
 *   x = 0.5 + ox - bw / 2
 *   y = 0.5 + oy - bh / 2
 *   w = bw, h = bh
 *
 * 节点输出：model / positive / negative / latent，直接接采样器。
 */

/** 区域配色（画布上区分不同区域用的颜色） */
const REGION_COLORS = [
  "#8F73D1", "#E3B341", "#3FA9A0", "#D9736F", "#5B8FD9",
  "#C77DBB", "#6FA86F", "#D98F3F", "#4FA8B8", "#B06FA8",
];

const REGION_TYPES = ["object", "background", "style", "character"];

const DEFAULTS = {
  clipNode: "2",
  // 用 LoRA 链之后的模型节点（6 = LoraLoaderModelOnly），区域 LoRA 才会生效
  unetNode: "6",
  vaeNode: "3",
  samplerNode: "8",
  saveNode: "10",
};

/** 找到工作流里未被占用的最小节点 id */
function nextFreeId(workflow, from) {
  let id = from;
  while (workflow[String(id)]) id += 1;
  return id;
}

/** 把 0~1 的归一化区域转成 Region Genie 的中心偏移表示 */
/**
 * 把「按画布宽高各自归一化」的区域，转成 Region Genie 的图层表示。
 *
 * Region Genie 的 ox/oy/bw/bh 单位都是**画面短边**，而我们的区域是
 * x/w 相对宽度、y/h 相对高度。非正方形画布（如 21:9 全景比例）直接换算会缩水，
 * 所以这里先换回像素、再按短边折算。
 */
function toLayerRect(a, width, height) {
  const w = Math.max(0.02, Math.min(1, Number(a.w ?? 0.3)));
  const h = Math.max(0.02, Math.min(1, Number(a.h ?? 0.3)));
  const x = Math.max(0, Math.min(1 - w, Number(a.x ?? 0)));
  const y = Math.max(0, Math.min(1 - h, Number(a.y ?? 0)));

  const short = Math.min(width, height);
  const pw = w * width;
  const ph = h * height;
  // 区域中心相对画面中心的偏移（像素）→ 折算成短边比例
  const cx = x * width + pw / 2 - width / 2;
  const cy = y * height + ph / 2 - height / 2;

  return {
    // 略微外扩，让相邻区域有一点重叠，模型才有上下文把边界融在一起
    bw: (pw + short * 0.024) / short,
    bh: (ph + short * 0.024) / short,
    ox: cx / short,
    oy: cy / short,
  };
}

/**
 * 给工作流注入 Region Genie 节点并改写采样器连接。
 *
 * @param workflow 已完成 bindings / lora 注入的工作流（就地修改）
 * @param areas 区域数组 [{ x, y, w, h, prompt }]，坐标 0~1
 * @param opts.width / opts.height 目标像素
 * @param opts.scenePrompt 整图描述
 * @param opts.negative 负面提示词
 * @param opts.nodes 关键节点 id（可覆盖默认值）
 * @returns 注入的节点 id 列表
 */
export function applyAreaConditions(workflow, areas, opts = {}) {
  const list = (areas || []).filter(
    (a) => a && String(a.prompt || "").trim() && Number.isFinite(Number(a.x)),
  );
  if (!list.length) return [];

  const nodes = { ...DEFAULTS, ...(opts.nodes || {}) };
  const width = Math.max(64, Math.round(Number(opts.width) || 1024));
  const height = Math.max(64, Math.round(Number(opts.height) || 1024));

  /*
   * 节点定位：按 **class_type** 自动识别，而不是写死 id。
   * MOSS / Krea2 / 其它底模的节点编号完全不同，写死 id 会在换模型时接错线。
   */
  const ids = Object.keys(workflow);
  const pick = (type, preferConnectedTo) => {
    if (preferConnectedTo) {
      const linked = workflow[preferConnectedTo]?.inputs;
      if (linked) {
        for (const v of Object.values(linked)) {
          if (Array.isArray(v) && v.length === 2) {
            const cand = workflow[String(v[0])];
            if (cand?.class_type === type) return String(v[0]);
          }
        }
      }
    }
    return ids.find((k) => workflow[k]?.class_type === type);
  };

  const samplerId =
    nodes.samplerNode && workflow[nodes.samplerNode]?.class_type === "KSampler"
      ? nodes.samplerNode
      : pick("KSampler");
  const sampler = samplerId ? workflow[samplerId] : null;
  if (!sampler?.inputs) {
    throw new Error("区域构图需要带 KSampler 的工作流");
  }

  const clipId =
    (workflow[nodes.clipNode]?.class_type === "CLIPLoader" && nodes.clipNode) ||
    pick("CLIPLoader");
  const vaeId =
    (workflow[nodes.vaeNode]?.class_type === "VAELoader" && nodes.vaeNode) ||
    pick("VAELoader");
  // 模型链末端：优先取 LoRA 之后的节点，保证风格/加速 LoRA 不丢
  const loraId = pick("LoraLoaderModelOnly");
  const modelId = loraId || pick("UNETLoader") || pick("CheckpointLoaderSimple");
  if (!clipId || !vaeId || !modelId) {
    throw new Error("区域构图需要工作流里有 CLIPLoader / VAELoader / UNETLoader");
  }

  /* ---- 构造 paint_data ---- */
  const regions = [];
  const layers = [];
  list.forEach((a, i) => {
    const rid = i + 1;
    regions.push({
      id: rid,
      color: REGION_COLORS[i % REGION_COLORS.length],
      prompt: String(a.prompt).trim(),
      type: REGION_TYPES[i % REGION_TYPES.length],
      text: "",
    });
    const rect = toLayerRect(a, width, height);
    layers.push({
      id: rid,
      name: `Rectangle ${rid}`,
      region: rid,
      visible: true,
      shape: "rect",
      sides: 5,
      bw: rect.bw,
      bh: rect.bh,
      sx: 1,
      sy: 1,
      rot: 0,
      ox: rect.ox,
      oy: rect.oy,
      ops: [],
    });
  });

  const paintData = JSON.stringify({
    v: 2,
    regions,
    layers,
    loraOpts: { separation: 0.85, until: 0.1 },
  });

  /* ---- 注入 Region-Genie_Main ---- */
  const rgId = String(nextFreeId(workflow, 2000));
  /*
   * 整图描述：Region Genie 需要一句「整体画面」来统一各区域。
   *
   * 用户只写 @区域N 时，把各区域内容拼成一句完整场景描述，
   * 让模型知道这些内容是**同一幅画面**，而不是各画各的（否则会出现硬拼接、中间白缝）。
   * 用户显式写了整体描述时优先用用户的。
   */
  const joinedRegions = regions
    .map((r) => r.prompt.replace(/^[左侧右上下中前后]+\s*[:：]\s*/, "").trim())
    .filter(Boolean)
    .join("；");
  const sceneFallback = joinedRegions
    ? `一幅完整画面，画面中包含：${joinedRegions}。整体光照、色调与透视统一，同一场景，写实摄影，细节丰富`
    : "一幅完整画面，自然光照，色调统一，细节丰富";

  const rgInputs = {
    width,
    height,
    scene_prompt_positive: (opts.scenePrompt || "").trim() || sceneFallback,
    // 背景描述：区域没覆盖到的地方用它填，避免出现白缝
    scene_prompt_background: sceneFallback,
    scene_prompt_negative: opts.negative || "worst quality, bad anatomy, watermark, jpeg artifact",
    image_mode: "backdrop (trace over)",
    min_region_pixels: 64,
    paint_data: paintData,
    mode: "generate",
    // whole image：整张图一起生成（区域只作为内容引导）。
    // 用 "only the regions" 会把每块区域各画一张、缝隙留白 → 硬拼接。
    edit_area: "whole image",
    import_mode: "always replace",
    wildcard_seed: 0,
  };
  // 模型 / clip / vae：优先用工作流里已有的（LoRA 已在模型链上）
  if (modelId) rgInputs.model = [modelId, 0];
  if (clipId) rgInputs.clip = [clipId, 0];
  if (vaeId) rgInputs.vae = [vaeId, 0];

  workflow[rgId] = {
    class_type: "Region-Genie_Main",
    inputs: rgInputs,
    _meta: { title: "Gateway Region Genie" },
  };

  /* ---- 采样器改接 Region Genie 的输出 ---- */
  // model(0) positive(1) negative(2) latent(3)
  sampler.inputs.model = [rgId, 0];
  sampler.inputs.positive = [rgId, 1];
  sampler.inputs.negative = [rgId, 2];
  sampler.inputs.latent_image = [rgId, 3];

  return [rgId];
}

/**
 * 从请求参数里取出区域数组（兼容 body.areas / params.areas）。
 */
export function readAreas(body, params) {
  const raw =
    (Array.isArray(body?.areas) && body.areas) ||
    (Array.isArray(params?.areas) && params.areas) ||
    [];
  return raw
    .map((a) => ({
      x: Number(a?.x),
      y: Number(a?.y),
      w: Number(a?.w),
      h: Number(a?.h),
      prompt: String(a?.prompt ?? ""),
    }))
    .filter(
      (a) =>
        Number.isFinite(a.x) &&
        Number.isFinite(a.y) &&
        Number.isFinite(a.w) &&
        Number.isFinite(a.h) &&
        a.prompt.trim(),
    );
}

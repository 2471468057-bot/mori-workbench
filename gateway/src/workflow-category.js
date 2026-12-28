/**
 * 工作流自动分类引擎。
 *
 * 目标：导入工作流时不再需要人工指定分类，根据工作流里的节点类型推断用途。
 *
 * 做法：规则表 + 加权打分。
 *  - 每条规则是一个正则 + 权重，命中该权重就累加到对应分类。
 *  - 采样器（KSampler 等）是「生成」与「处理」的分水岭：
 *    纯放大/补帧通常没有采样器，而重绘一定有。
 *  - 最后按分数取最高；分数都不够时退回 type（image/video/audio）映射。
 *
 * 分类取值与前端 WORKFLOW_CATEGORIES 保持一致：
 *   image | video | upscale | redraw | other
 */

/** 全部合法分类。 */
export const WORKFLOW_CATEGORIES = ["image", "video", "upscale", "redraw", "other"];

/** 采样器正则：命中说明这条工作流真的在「生成」而不是纯后处理。 */
const SAMPLER_RE = /KSampler|SamplerCustom|KSamplerAdvanced|KSamplerSelect|SamplerEuler/i;

/**
 * 分类信号表。
 * weight 越大越能定性；低权重信号（例如 ImageScaleBy）只作辅助，
 * 因为它们经常出现在普通出图流程里。
 */
const SIGNALS = {
  upscale: [
    { re: /UpscaleModelLoader|ImageUpscaleWithModel/i, w: 7 },
    { re: /SeedVR2|VideoUpscaler|VideoUpscale/i, w: 7 },
    { re: /RealESRGAN|ESRGAN|SwinIR|Swin2SR|Swin2SR|HAT|DAT_Upscale/i, w: 6 },
    { re: /UltimateSDUpscale/i, w: 6 },
    { re: /RIFE|IFRNet|FrameInterp|FilmNet|GMFSS/i, w: 6 },
    { re: /LatentUpscale|ImageScaleBy|ImageScale/i, w: 2 },
  ],
  redraw: [
    { re: /InpaintModelConditioning|VAEEncodeForInpaint|SetLatentNoiseMask/i, w: 7 },
    { re: /CharacterSwap|character-swap|CharacterReplacement/i, w: 7 },
    { re: /IPAdapter|InstantID|PuLID|IPAdapterAdvanced/i, w: 6 },
    { re: /ControlNetApply|ControlNetApplyAdvanced/i, w: 5 },
    { re: /FaceDetailer|DetailerForEach|DetailerForEachDebug/i, w: 5 },
    { re: /StyleModelApply|StyleTransfer/i, w: 6 },
    { re: /ReferenceLatent|CLIPVisionEncode|CLIPVisionLoader/i, w: 3 },
  ],
  video: [
    { re: /SaveVideo|VHS_VideoCombine|SaveWebM/i, w: 7 },
    { re: /WanImageToVideo|WanFirstLastFrame|WanVace|WanFun/i, w: 6 },
    { re: /MiniMaxH3|H3.*(?:Video|Ref)|VDN-H3|MinimaxH3/i, w: 6 },
    { re: /AnimateDiff|ADE_AnimateDiff|ADE_LoadAnimateDiffModel/i, w: 6 },
    { re: /SVD|StableVideoDiffusion|VideoHelperSuite/i, w: 5 },
    { re: /LTXV|CogVideo|HunyuanVideo/i, w: 5 },
  ],
  image: [
    { re: /SaveImage|ImageSave/i, w: 4 },
    { re: /EmptyLatentImage|EmptySD3LatentImage|EmptyLatentImageSDXL/i, w: 3 },
    { re: /VAEDecode(?!.*Audio)/i, w: 2 },
  ],
};

/**
 * 名称信号表。
 * 节点类型无法表达用途时（例如「角色替换」用的是普通采样器，只是模型/提示词不同），
 * 只能靠工作流名称/文件名推断。
 */
const NAME_SIGNALS = {
  upscale: [/upscale|放大|超分|超清|高清化|补帧|提清/i],
  redraw: [/character.?swap|角色替换|换脸|转绘|重绘|重画|inpaint|redraw|风格迁移|风格化/i],
  video: [/video|视频|t2v|i2v|首尾帧|文生视频|图生视频/i],
  image: [/image|图片|生图|文生图|图生图|txt2img|img2img/i],
};

/**
 * 名称命中的分类加分。
 * 名称是弱信号：只加 4 分，不足以盖过强节点信号，但能区分节点类型相同的工作流。
 */
const NAME_BONUS = 4;

/** 收集工作流里所有节点的 class_type。 */
function classTypes(workflow) {
  if (!workflow || typeof workflow !== "object") return [];
  return Object.values(workflow)
    .map((node) => String(node?.class_type || node?.type || ""))
    .filter(Boolean);
}

/**
 * 给每个分类打分。
 * @param {string[]} classes 节点类型列表
 * @param {string} [name] 工作流名称/文件名，用于名称信号
 * @returns {Record<string, number>} 分类 -> 分数
 */
function scoreAll(classes, name = "") {
  const joined = classes.join(" ");
  const scores = { upscale: 0, redraw: 0, video: 0, image: 0 };
  for (const [category, rules] of Object.entries(SIGNALS)) {
    for (const rule of rules) {
      if (rule.re.test(joined)) scores[category] += rule.w;
    }
  }
  // 名称信号：弱加分，用于区分节点类型相同的工作流（如角色替换 vs 普通图生视频）
  if (name) {
    for (const [category, patterns] of Object.entries(NAME_SIGNALS)) {
      if (patterns.some((re) => re.test(name))) scores[category] += NAME_BONUS;
    }
  }
  return scores;
}

/**
 * 推断工作流分类。
 *
 * @param {object} workflow ComfyUI API 格式工作流
 * @param {object} [options]
 * @param {string} [options.categoryHint] 显式指定时直接返回（必须是合法分类）
 * @param {string} [options.typeHint] 已知 type（image/video/audio/text），作为兜底
 * @param {string} [options.name] 工作流名称/文件名，用于名称信号
 * @returns {"image"|"video"|"upscale"|"redraw"|"other"}
 */
export function inferCategory(workflow, { categoryHint, typeHint, name } = {}) {
  // 显式指定优先
  if (categoryHint && WORKFLOW_CATEGORIES.includes(categoryHint)) return categoryHint;

  const classes = classTypes(workflow);
  if (!classes.length) return typeHint === "video" ? "video" : typeHint === "image" ? "image" : "other";

  const scores = scoreAll(classes, name);
  const hasSampler = SAMPLER_RE.test(classes.join(" "));

  // 排序取最高分
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [topCategory, topScore] = ranked[0] || ["other", 0];
  const [, secondScore] = ranked[1] || ["other", 0];

  // ---- 规则 1（最高优先）：强「后处理」节点信号 ----
  // 纯放大/补帧流程通常没有采样器；此时节点证据比文件名可靠
  // （例如 video-esrgan_2x 名字里有 video，但它做的是视频超分）。
  if (!hasSampler) {
    if (scores.upscale >= 6 || scores.redraw >= 6) {
      return scores.redraw > scores.upscale ? "redraw" : "upscale";
    }
  }

  // ---- 规则 2：名称指向 redraw 且节点有弱一致信号 ----
  // 处理「角色替换」这类节点类型普通（普通采样器）、只能靠名称区分的工作流。
  if (name) {
    const nameSaysRedraw = NAME_SIGNALS.redraw.some((re) => re.test(name));
    if (nameSaysRedraw && scores.redraw >= 4) return "redraw";
  }

  // ---- 规则 3：处理类（upscale/redraw）压过生成类才采纳 ----
  // 「出图 + 顺带放大」这种流程仍应算 image，所以要求分差。
  if (topCategory === "upscale" || topCategory === "redraw") {
    const generatingScore = Math.max(scores.image, scores.video);
    if (topScore >= generatingScore + 3) {
      if (scores.upscale >= 6 && scores.redraw >= 6) {
        return scores.upscale >= scores.redraw ? "upscale" : "redraw";
      }
      return topCategory;
    }
  }

  // 规则 2：视频信号足够强就算 video（即使也有 SaveImage）
  if (scores.video >= 5) return "video";

  // 规则 3：重绘信号强且没有采样器 → redraw（局部重绘常配采样器，上面已处理）
  if (scores.redraw >= 6 && !hasSampler) return "redraw";

  // 规则 4：放大信号极强且无采样器 → upscale
  if (scores.upscale >= 6 && !hasSampler) return "upscale";

  // 规则 5：有采样器 + SaveImage → image
  if (hasSampler || scores.image >= 3) return "image";

  // 兜底：用 type
  if (typeHint === "video") return "video";
  if (typeHint === "image") return "image";
  return "other";
}

/** 给前端/接口用的诊断信息：返回分数与命中原因，便于排查误判。 */
export function explainCategory(workflow, { typeHint, name } = {}) {
  const classes = classTypes(workflow);
  const joined = classes.join(" ");
  const scores = scoreAll(classes, name);
  const hits = [];
  for (const [category, rules] of Object.entries(SIGNALS)) {
    for (const rule of rules) {
      if (rule.re.test(joined)) hits.push({ category, weight: rule.w, pattern: String(rule.re) });
    }
  }
  if (name) {
    for (const [category, patterns] of Object.entries(NAME_SIGNALS)) {
      if (patterns.some((re) => re.test(name))) hits.push({ category, weight: NAME_BONUS, pattern: `name:${category}` });
    }
  }
  return {
    category: inferCategory(workflow, { typeHint, name }),
    scores,
    hasSampler: SAMPLER_RE.test(joined),
    hits,
    nodeCount: classes.length,
  };
}

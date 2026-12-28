/**
 * 模型 / LoRA 选型能力清单
 *
 * 目的：让 Agent 知道「什么任务该用什么模型、挂什么 LoRA」，
 * 下次生成时自动挑合适的组合，而不是盲选默认 MOSS。
 *
 * 这里只描述「适合什么」，不涉及拉动漫等具体提示词写法。
 * 清单同时通过 canvas-bridge 写进 .mori/canvas-state.json，
 * Agent 读画布状态时就能看到；也能用 query_capabilities 命令主动查询。
 */

export interface Capability {
  /** 标识（模型工作流 id 或 LoRA 相对名） */
  id: string;
  /** 显示名 */
  label: string;
  /** 擅长场景（中文短句，Agent 据此匹配用户意图） */
  goodAt: string[];
  /** 不擅长 / 注意事项 */
  avoid?: string;
  /** 该 LoRA 适用的基座模型 id（LoRA 用；模型此项省略） */
  baseModels?: string[];
  /** 推荐强度（LoRA 用） */
  strength?: number;
}

/* ==================== 生图 / 视频模型 ==================== */

export const MODEL_CAPABILITIES: Capability[] = [
  {
    id: "image-moss-sft-int8-8step",
    label: "MOSS 8 步",
    goodAt: ["通用文生图", "中文提示词理解好", "日常插画", "概念图", "漫画分镜", "写实人物"],
    avoid: "名字不含 Moss/MOSS 的 LoRA 无法注入此工作流",
  },
  {
    id: "image-moss-sft-int8-50step",
    label: "MOSS 50 步",
    goodAt: ["高细节写实", "精致插画", "对画质要求高的静态图"],
    avoid: "比 8 步慢很多；同样只接受 Moss 系 LoRA",
  },
  {
    id: "image-krea2-turbo",
    label: "Krea2 Turbo",
    goodAt: ["风格化图像", "巨构/建筑", "二次元/Niji 画风", "赛博朋克", "概念设计", "快速出图 8 步"],
    avoid: "只接受名字含 Krea2/krea2/K2- 的 LoRA",
  },
  {
    id: "image-krea2-edit",
    label: "Krea2 Edit",
    goodAt: ["图生图", "参考图改图", "局部编辑", "风格迁移到已有图"],
    avoid: "只接受 Krea2 系 LoRA",
  },
  {
    id: "image-qwen21",
    label: "Qwen Image 2.1",
    goodAt: ["局部重绘", "元素移除", "扩图", "换脸/换头", "一致性编辑"],
    avoid: "功能性工作流，不要挂风格 LoRA",
  },
  {
    id: "video-h3-ref2va",
    label: "MiniMax H3 图生视频",
    goodAt: ["图生视频", "镜头运动", "让静态图动起来"],
    avoid: "需先有底图",
  },
  {
    id: "video-wan2-wrap",
    label: "Wan2 图生视频",
    goodAt: ["短视频生成", "运镜", "动态效果"],
    avoid: "需先有底图",
  },
];

/* ==================== 风格 LoRA ==================== */

/*
 * 说明：这里列的是「当前已安装、且适合风格化」的 LoRA。
 * 功能性 LoRA（加速/控制/扩图/移除等）不列入——它们不是用来改画风的。
 * 名字符合工作流的 filter 才会真正注入：
 *   - MOSS 系工作流：名字含 Moss/MOSS/moss
 *   - Krea2 系工作流：名字含 Krea2/krea2/K2-
 */

export const LORA_CAPABILITIES: Capability[] = [
  {
    id: "全景\\Krea2_360_全景_文字生图.safetensors",
    label: "Krea2 360° 全景（文生图）",
    goodAt: [
      "360度全景",
      "等距柱状投影 ERP",
      "虚拟场景全环绕",
      "VR 环境图",
      "HDRI 天空/室内",
      "游戏全景背景",
    ],
    baseModels: ["image-krea2-turbo", "image-krea2-aesthetic"],
    strength: 1.0,
  },
  {
    id: "全景\\Krea2_360_全景_画面延伸.safetensors",
    label: "Krea2 360° 全景（图扩全景）",
    goodAt: [
      "普通图扩成360全景",
      "单图转 ERP",
      "补齐环绕环境",
      "VR 场景外围延伸",
    ],
    baseModels: ["image-krea2-turbo", "image-krea2-aesthetic", "image-krea2-edit"],
    strength: 1.0,
  },
  {
    id: "风格\\Krea2_科幻巨构繁筑器.safetensors",
    label: "科幻巨构繁筑器",
    goodAt: ["巨构建筑", "科幻城市", "太空巨构", "赛博朋克都市", "超大尺度建筑", "天桥/摩天楼峡谷"],
    baseModels: ["image-krea2-turbo", "image-krea2-edit"],
    strength: 1.0,
  },
  {
    id: "绝区零风格.safetensors",
    label: "绝区零风格",
    goodAt: ["二次元游戏风", "赛博都市角色", "硬朗线条", "游戏美术"],
    baseModels: ["image-krea2-turbo", "image-krea2-edit"],
    strength: 0.6,
  },
  {
    id: "SinoX\\SinoX_Krea2_Niji_Illustration_V1.0.safetensors",
    label: "SinoX Niji 插画",
    goodAt: ["二次元插画", "日系", "精致角色", "Niji 画风"],
    baseModels: ["image-krea2-turbo", "image-krea2-edit"],
    strength: 0.8,
  },
  {
    id: "SinoX\\SinoX_Krea2_Niji_Semi_V1.0.safetensors",
    label: "SinoX Niji Semi",
    goodAt: ["半写实二次元", "日系插画", "角色立绘"],
    baseModels: ["image-krea2-turbo", "image-krea2-edit"],
    strength: 0.8,
  },
  {
    id: "风格\\梦幻的千禧霓虹色调_T_y2kneon.safetensors",
    label: "千禧霓虹色调",
    goodAt: ["Y2K 风格", "霓虹色调", "复古未来", "高饱和色彩"],
    baseModels: ["image-moss-sft-int8-8step", "image-moss-sft-int8-50step"],
    strength: 0.8,
  },
  {
    id: "风格\\水下镜头拍摄underwateractioncamconcept.safetensors",
    label: "水下镜头",
    goodAt: ["水下场景", " swimming/潜水", "水下光影", "海洋题材"],
    baseModels: ["image-moss-sft-int8-8step", "image-moss-sft-int8-50step"],
    strength: 0.8,
  },
  {
    id: "风格\\水粉墨水风格_T_ral-gouache-ink.safetensors",
    label: "水粉墨水",
    goodAt: ["水粉画", "墨水插画", "手绘质感", "漫画分镜", "清透水彩"],
    baseModels: ["image-moss-sft-int8-8step", "image-moss-sft-int8-50step"],
    strength: 0.8,
  },
  {
    id: "风格\\汉服美学·风雅宋韵HanfuSongMoss_V1_T_hfsong.safetensors",
    label: "汉服宋韵",
    goodAt: ["汉服", "中国风", "宋韵美学", "古风人物", "传统服饰"],
    baseModels: ["image-moss-sft-int8-8step", "image-moss-sft-int8-50step"],
    strength: 0.8,
  },
  {
    id: "风格\\高质量风景图_T_highlandscape.safetensors",
    label: "高质量风景",
    goodAt: ["风景", "自然风光", "山川湖海", "环境概念图", "大场景"],
    baseModels: ["image-moss-sft-int8-8step", "image-moss-sft-int8-50step"],
    strength: 0.8,
  },
];

/** 导出给桥/状态文件用的精简结构 */
export function capabilityCatalog() {
  return {
    models: MODEL_CAPABILITIES,
    loras: LORA_CAPABILITIES,
    /** Agent 选型时必须遵守的硬规则 */
    rules: [
      "LoRA 只能注入名字符合工作流 filter 的模型：MOSS 系只认名字含 Moss/MOSS 的 LoRA；Krea2 系只认含 Krea2/krea2/K2- 的 LoRA。选 LoRA 前先看它的 baseModels 是否包含目标模型。",
      "一个 LoRA 卡片可叠加多个 LoRA，但要属于同一模型分组；跨基座混挂会被网关拒绝。",
      "风格 LoRA 与功能 LoRA（加速/控制/扩图/移除）分开：只有风格 LoRA 用于改画风。",
      "用户没指明风格时优先用默认模型（MOSS 8 步），不要强行挂 LoRA。",
      "360° 全景（VR/HDRI/环绕场景）必须用「全景」分组里的 LoRA，且尺寸必须是 2:1（如 2048x1024）；提示词里带上 360 equirectangular panorama、seamless left and right edges、level horizon。普通模型不挂全景 LoRA 出不了全景。",
      "画布上的「360 全景」卡（pano）已内置这套规则：自动挂全景 LoRA、固定 2:1、有参考图走图生全景（image-krea2-360-i2i）、无参考图走文生全景（image-krea2-360-t2i）。要出全景优先用这张卡，不要自己手拼。",
    ],
  };
}

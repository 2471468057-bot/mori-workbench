import { getActiveDoubaoAccount } from "../doubao-cli-card";
/**
 * 生成后端客户端 —— 对接本地 comfyui-gateway（OpenAI 兼容）。
 *
 * 网关把本地 ComfyUI 工作流暴露成「模型」：
 *   GET  /v1/models                  → { object:"list", data:[{ id, name?, availability }] }
 *   GET  /health
 *   POST /v1/images/generations      → { created, data:[{ b64_json }] }   (response_format=b64_json)
 *
 * 地址解析（换设备也能用，优先级从高到低）：
 *   1) localStorage["mori.comfy.base"]（本机临时覆盖）
 *   2) ./mori.config.json 的 comfyBase（随项目走的固定配置）
 *   3) http://127.0.0.1:8190（默认）
 *   4) http://localhost:8190（兜底）
 * 实际请求时会依次尝试这些地址，谁先连通就记住谁。
 */


import { invoke } from "@tauri-apps/api/core";
import type { Model3DQuality } from "./types";
import { MODEL3D_QUALITIES } from "./types";
import { leaseToComfy, releaseFromComfy } from "./gpu-lease";
import {
  advanceCursorTo,
  allVariantsFull,
  pickVariant,
  pickVariantFull,
  type PickedVariant,
} from "../model-registry";
import { LORA_CAPABILITIES } from "./capabilities";

const DEFAULT_BASE = "http://127.0.0.1:8190";

declare global {
  interface Window {
    __MORI_CONFIG__?: { comfyBase?: string };
  }
}

/** 只加载一次 ./mori.config.json（vite 会把 public/ 原样拷到产物里） */
let configPromise: Promise<void> | null = null;
function loadConfigOnce(): Promise<void> {
  if (!configPromise) {
    configPromise = fetch("./mori.config.json", { cache: "no-store" })
      .then((r) => (r.ok ? (r.json() as Promise<{ comfyBase?: string }>) : null))
      .then((cfg) => {
        if (cfg?.comfyBase) {
          window.__MORI_CONFIG__ = {
            ...(window.__MORI_CONFIG__ ?? {}),
            comfyBase: cfg.comfyBase,
          };
        }
      })
      .catch(() => {
        /* 没有配置文件也能跑，走默认地址 */
      });
  }
  return configPromise;
}

function storedOverride(): string {
  try {
    const v = localStorage.getItem("mori.comfy.base");
    if (v && v.trim()) return v.trim().replace(/\/+$/, "");
  } catch {
    /* 忽略 */
  }
  return "";
}

/** 候选基地址（去重、按优先级） */
export function candidateBases(): string[] {
  const raw = [
    storedOverride(),
    window.__MORI_CONFIG__?.comfyBase ?? "",
    DEFAULT_BASE,
    "http://localhost:8190",
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of raw) {
    const v = s.trim().replace(/\/+$/, "");
    if (v && !seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

/** 当前优先使用的基地址（同步；可能尚未探通） */
export function gatewayBase(): string {
  return candidateBases()[0];
}

/** 已探通的基地址（连通后缓存） */
let workingBase: string | null = null;

/**
 * 带多地址兜底的请求：
 * 依次尝试候选地址，首个连通的记下来，后续优先用它。
 */
export async function gwFetch(path: string, init?: RequestInit): Promise<Response> {
  await loadConfigOnce();
  const bases = workingBase
    ? [workingBase, ...candidateBases().filter((b) => b !== workingBase)]
    : candidateBases();

  let lastErr: unknown = null;
  for (const base of bases) {
    try {
      const res = await fetch(`${base}${path}`, init);
      workingBase = base;
      return res;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("无法连接生成网关（8190）");
}

export interface GatewayModel {
  id: string;
  label: string;
  available: boolean;
  /** 模型类型：image / video 等 */
  type: string;
}

interface RawModel {
  id?: string;
  name?: string;
  label?: string;
  metadata?: {
    label?: string;
    type?: string;
    availability?: { available?: boolean };
  };
  availability?: { available?: boolean };
}

/**
 * 静态模型清单（网关离线时的兜底）。
 * 与网关 registry.json 里的图片生成工作流保持一致，
 * 这样服务没启动时下拉框也能显示全部模型，而不是「未连接生成服务」。
 */
/*
 * 模型下拉只显示「模型家族」，每个家族只留一个代表（默认最快、int8 版）：
 *   MOSS        → image-moss-sft-int8-8step（低显存 8 步，最快）
 *   Krea2       → image-krea2-turbo
 *   Z-Image     → image-z-image-turbo
 *   Qwen Image  → image-qwen21
 * 变体（50步 / 非 int8）不在下拉里逐个列出。
 */
export const FALLBACK_IMAGE_MODELS: GatewayModel[] = [
  { id: "image-moss-sft-int8-8step", label: "MOSS", available: true, type: "image" },
  { id: "image-krea2-turbo", label: "Krea2", available: true, type: "image" },
  { id: "image-z-image-turbo", label: "Z-Image", available: true, type: "image" },
  { id: "image-qwen21", label: "Qwen Image", available: true, type: "image" },
];

/** 模型家族归并：把 50步/非int8 变体映射到家族代表，并给出简洁显示名 */
const MODEL_FAMILY: Record<string, { id: string; label: string; order: number }> = {
  "image-moss-sft-8step": { id: "image-moss-sft-int8-8step", label: "MOSS", order: 0 },
  "image-moss-sft-50step": { id: "image-moss-sft-int8-8step", label: "MOSS", order: 0 },
  "image-moss-sft-int8-8step": { id: "image-moss-sft-int8-8step", label: "MOSS", order: 0 },
  "image-moss-sft-int8-50step": { id: "image-moss-sft-int8-8step", label: "MOSS", order: 0 },
  "image-krea2-turbo": { id: "image-krea2-turbo", label: "Krea2", order: 1 },
  "image-krea2-edit": { id: "image-krea2-turbo", label: "Krea2", order: 1 },
  "image-z-image-turbo": { id: "image-z-image-turbo", label: "Z-Image", order: 2 },
  "image-qwen21": { id: "image-qwen21", label: "Qwen Image", order: 3 },
};

/**
 * 拉取可用模型列表。
 * 网关在线 → 用真实列表（含 availability）；离线 → 用静态兜底，
 * 保证下拉框永远有全部图片生成模型可选。
 */
export async function listModels(): Promise<GatewayModel[]> {
  try {
    const res = await gwFetch("/v1/models", {
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as { data?: RawModel[] };
    const data = Array.isArray(json.data) ? json.data : [];
    const live = data
      .map((m) => {
        const meta = m.metadata ?? {};
        return {
          id: String(m.id ?? ""),
          label: String(meta.label ?? m.name ?? m.label ?? m.id ?? ""),
          available:
            (meta.availability?.available ?? m.availability?.available) !== false,
          type: String(meta.type ?? "image"),
        };
      })
      .filter((m) => m.id && m.type === "image");
    if (live.length) {
      /*
       * 归并成模型家族：50步/非int8 变体映射到家族代表（int8 8步），
       * 显示名只留纯模型名，不带「极速/低显存/8步/int8」等后缀。
       */
      const families = new Map<string, GatewayModel>();
      for (const m of live) {
        const f = MODEL_FAMILY[m.id];
        if (!f) continue;
        if (!families.has(f.id)) {
          families.set(f.id, { id: f.id, label: f.label, available: m.available, type: "image" });
        } else if (m.available) {
          families.get(f.id)!.available = true;
        }
      }
      if (families.size) {
        return [...families.values()].sort(
          (a, b) => (MODEL_FAMILY[a.id]?.order ?? 99) - (MODEL_FAMILY[b.id]?.order ?? 99),
        );
      }
    }
  } catch {
    /* 网关离线 → 落到静态清单 */
  }
  return FALLBACK_IMAGE_MODELS.map((m) => ({ ...m }));
}

/**
 * 当前可用模型 = 本地 ComfyUI 工作流 + 用户在「配置」里加的自定义 API 模型。
 *
 * 自定义厂商的模型来自 localStorage（见 api-settings.ts 的 customVendorModels），
 * 用户在配置页加了 API 并拉到模型后，画布的绘图节点下拉里就能直接选到。
 */
/**
 * 画布绘图节点能用的模型 = 本地 ComfyUI 工作流 + 自定义 API 里的**图像类**模型。
 *
 * 自定义厂商往往有几百个模型（文本/图像/视频/向量混在一起），
 * 全塞进绘图下拉会完全没法选，所以这里只放图像类的进来。
 * 判断复用 api-settings 的分类逻辑（customVendorModels 已带 kind 字段）。
/**
 * 画布绘图节点的模型下拉：**固定这几个，跑代码写死**。
 *
 * 不再从网关 / 厂商模型列表里拼——厂商那边动辄几百个模型，
 * 全列出来没法选。用户只要这几项：
 *   · MOSS / Krea2 / Qwen Image —— 本地 ComfyUI 工作流
 *   · banana-3 / gpt-image-2.6 —— 自定义 API 厂商（走它自己的接口）
 *
 * 要增删就改这个数组。
 */
export const CANVAS_MODELS: GatewayModel[] = [
  // 速度优先：MOSS 用 8step 加速版（4步 + moss_image_sft_4step 加速 LoRA），约 17 秒出图。
  { id: "image-moss-sft-int8-8step", label: "MOSS", available: true, type: "image" },
  // 速度优先：Krea2 用 Turbo 3步加速版（krea2_turbo_4step 加速 LoRA），约 19 秒出图。
  { id: "image-krea2-turbo", label: "Krea2", available: true, type: "image" },
  { id: "image-qwen21", label: "Qwen Image", available: true, type: "image" },
  // banana 3（gemini-nano-banana-3，官方支持 15 种比例 + 1K/2K/4K/8K）
  { id: "banana-3", label: "Banana 3", available: true, type: "image" },
  { id: "gpt-image-2.6", label: "GPT Image 2.6", available: true, type: "image" },
  // 豆包 CLI（@bytedance/doubao-cli，本机登录态调用）：Seedream 3 个可用模型
  { id: "doubao-seedream-5.5", label: "Seedream 5.5", available: true, type: "image" },
  { id: "doubao-seedream-4.5", label: "Seedream 4.5", available: true, type: "image" },
  { id: "doubao-seedream-5.0-flash", label: "Seedream 5.0 Flash", available: true, type: "image" },
];

/** 画布下拉模型（固定列表，不再查网关/厂商） */
export async function listAllModels(): Promise<GatewayModel[]> {
  return CANVAS_MODELS.map((m) => ({ ...m }));
}

/**
 * 把用户在下拉里选到的规范名解析成这次要用的真实模型 id。
 * 本地 ComfyUI 工作流（image-xxx）原样返回；规范名走轮询池。
 */
function resolveModelForGeneration(canonical: string): string {
  if (canonical.startsWith("image-")) return canonical;
  return pickVariant(canonical) ?? canonical;
}

/**
 * 确保生成后端在线：离线时调后端命令拉起 ComfyUI + 网关。
 * 供生成前调用（按需加载）。
 */
/*
 * ensureGateway 的并发保护：多个生成同时进来时，只允许一个拉起流程，
 * 其余复用同一个 Promise。否则每个请求都各自 ping + 各自拉起 + 各自轮询，
 * 界面会同时卡在好几个 240 秒轮询上（用户反馈「生成总卡死」）。
 */
let ensurePromise: Promise<boolean> | null = null;

/**
 * 确保生成后端就绪。
 *
 * 优化要点（针对「生成卡死」）：
 *   · 并发去重：同一时刻只跑一次拉起流程
 *   · 快速失败：拉起命令本身失败就立即返回，不再空等 240 秒
 *   · 短轮询：最多 30 秒（15 次 × 2s），且带进度回调，界面不会假死
 *   · ping 缩到 1.5 秒超时，避免服务半死不活时干等
 */
export async function ensureGateway(
  onProgress?: (text: string) => void,
): Promise<boolean> {
  if (ensurePromise) return ensurePromise;
  ensurePromise = doEnsureGateway(onProgress).finally(() => {
    ensurePromise = null;
  });
  return ensurePromise;
}

async function doEnsureGateway(onProgress?: (text: string) => void): Promise<boolean> {
  // 服务在就直接用，一次 ping 都不浪费在服务正常的情况
  if ((await pingGateway()) && (await pingComfy())) return true;

  onProgress?.("正在启动生成服务…");
  try {
    // 成功返回 bat 路径；找不到脚本会抛错走下面的 catch
    await invoke<string>("comfy_launch_backend");
  } catch (err) {
    console.warn("[canvas] 自动拉起生成后端失败:", err);
    return false;
  }

  // 最多等 30 秒：正常启动 ComfyUI 20~40 秒，超时就明确报错让用户知道
  for (let i = 0; i < 15; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    onProgress?.(`正在启动生成服务… ${(i + 1) * 2}s`);
    if (await pingComfy()) return true;
  }
  console.warn("[canvas] 生成服务启动超时（30s）");
  return false;
}

/** 探测 ComfyUI 本体是否就绪（8188） */
export async function pingComfy(): Promise<boolean> {
  try {
    const res = await fetch("http://127.0.0.1:8188/system_stats", {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** 释放 ComfyUI 显存（网关 /api/system/free-memory），用于空闲时卸载 */
export async function freeGenerationMemory(): Promise<boolean> {
  try {
    const res = await gwFetch("/api/system/free-memory", {
      method: "POST",
      signal: AbortSignal.timeout(15000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/* ---- 空闲自动卸载：生成完成后计时，闲置一段时间释放显存 ---- */
let idleUnloadTimer = 0;
/** 空闲多久释放显存（毫秒）：默认 3 分钟 */
const IDLE_UNLOAD_MS = 3 * 60 * 1000;

/** 取消待执行的空闲卸载（新生成开始时调用） */
export function cancelIdleUnload(): void {
  if (idleUnloadTimer) {
    window.clearTimeout(idleUnloadTimer);
    idleUnloadTimer = 0;
  }
}

/**
 * 生成完成后调用：安排一次空闲卸载。
 * 若期间又有新生成（cancelIdleUnload 被调用），旧的定时器会被取消。
 */
export function scheduleIdleUnload(): void {
  cancelIdleUnload();
  idleUnloadTimer = window.setTimeout(async () => {
    idleUnloadTimer = 0;
    const ok = await freeGenerationMemory();
    if (ok) console.info("[canvas] 生成服务空闲，已释放显存");
  }, IDLE_UNLOAD_MS);
}

/** 探测网关是否在线（用于面板状态提示） */
/**
 * 发请求；只有「连不上网关」时才尝试拉起后端并重试一次。
 *
 * 注意：绝不能在正常请求前先做一次健康探测就据此重启后端 ——
 * 网关忙于出图时 /health 会变慢，被判成离线后去重启服务，
 * 会把正在跑的任务直接打断（用户反馈的「点生成后台直接断开」）。
 */
async function gwFetchOrWake(path: string, init?: RequestInit): Promise<Response> {
  try {
    return await gwFetch(path, init);
  } catch (err) {
    const woke = await ensureGateway().catch(() => false);
    if (!woke) throw err;
    return await gwFetch(path, init);
  }
}

export async function pingGateway(): Promise<boolean> {
  try {
    const res = await gwFetch("/health", { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * 按「比例 + 画质」算出网关要的 size（像素）。
 * 画质 → 短边基准：1K=1024 / 2K=1536 / 4K=2048。
 */
export function sizeForRatio(ratio: string, quality: string): string {
  /*
   * 各档位的「长边像素」基准：
   *   1K=1024, 2K=1536, 4K=2048, 8K=4096
   * 8K 官方可到 10880（约 69MB/张、生成 2-3 分钟），这里取 4096 更实用 ——
   * 比 4K 大一档，又不至于慢到不可用。要更大把下面的 4096 调高即可。
   */
  const base =
    quality === "8K"
      ? 4096
      : quality === "4K"
        ? 2048
        : quality === "2K"
          ? 1536
          : 1024;
  const [rw, rh] = ratio.split(":").map((s) => Number(s.trim()));
  if (!rw || !rh) return `${base}x${base}`;
  const q = rw / rh;
  let w = base;
  let h = base;
  if (q >= 1) {
    w = base;
    h = Math.round(base / q);
  } else {
    h = base;
    w = Math.round(base * q);
  }
  // 对齐到 8 的倍数（大部分模型要求）
  const snap = (n: number) => Math.max(64, Math.round(n / 8) * 8);
  return `${snap(w)}x${snap(h)}`;
}

export interface GenerateOptions {
  model: string;
  prompt: string;
  size?: string;
  count?: number;
  quality?: string;
  negative?: string;
  /** 风格 LoRA（网关会插到模型加载器后面） */
  loras?: Array<{ name: string; strength: number }>;
  /**
   * 参考图（data URI 或 URL）—— 外部 API 用。
   *
   * 外部 API（尤其 65535 原生任务接口）需要靠它才能"输入图片"：
   * 65535 走 input.image / input.image_urls，本地图片没有公网 URL，
   * 所以这里统一转成 data URI 传。
   */
  refImages?: string[];
}

/** LoRA 三元信息：分组 id / 显示名 / 文件相对名 */
export interface LoraGroupInfo {
  id: string;
  label: string;
  loras: string[];
}

/**
 * 判断一个 LoRA 是否是「改风格」类。
 *
 * 用户明确要求：只显示改变风格类的 LoRA，功能性（分割/修复/加速/换脸/扩图等）不需要。
 * 这里用文件名 + 目录名做启发式判断：
 *   命中功能性关键词 → 排除；命中风格关键词或位于「风格」目录 → 保留。
 */
const LORA_FUNCTIONAL_HINTS = [
  // 控制类目录整体排除（里面的 style_reference 也是控制用途，不是换画风）
  "专用控制",
  "控制lora",
  "control",
  "depth",
  "reference",
  "identity",
  "remove",
  "inpaint",
  "outpaint",
  "expand",
  "分割",
  "修复",
  "扩图",
  "移除",
  "万物",
  "换脸",
  "body_swap",
  "head_swap",
  "turbo",
  "4step",
  "8step",
  "step",
  "accel",
  "加速",
  "sft",
  "一致性",
  "consistency",
  "edit",
  "nsfw-edit",
];

const LORA_STYLE_HINTS = [
  "风格",
  "style",
  "画风",
  "水粉",
  "墨水",
  "gouache",
  "ink",
  "霓虹",
  "neon",
  "y2k",
  "写真",
  "胶片",
  "film",
  "paint",
  "插画",
  "illustration",
  "anime",
  "二次元",
  "赛博",
  "cyber",
  "水墨",
  "油画",
  "oil",
  "水彩",
  "watercolor",
  "写实",
  "realistic",
  "汉服",
  "hfsong",
  "风景",
  "landscape",
  "niji",
  // 360° 全景（ERP 等距柱状投影）：Krea2 / Qwen 系列的全景 LoRA
  "全景",
  "panorama",
  "360",
  "pano",
  "equirect",
];

export function isStyleLora(name: string): boolean {
  const lower = name.toLowerCase();
  // 功能性优先排除，避免「风格修复」这类混名误判
  if (LORA_FUNCTIONAL_HINTS.some((k) => lower.includes(k))) return false;
  if (LORA_STYLE_HINTS.some((k) => lower.includes(k))) return true;
  // 位于「风格」目录下的一律视为风格类
  if (name.includes("风格\\") || name.includes("风格/")) return true;
  // 其余不确定的：不显示（用户要求只显示风格类）
  return false;
}

/** 静态兜底：网关离线时用能力清单里的风格 LoRA 按基座分组 */
function fallbackStyleLoras(): LoraGroupInfo[] {
  const groups = new Map<string, LoraGroupInfo>();
  for (const c of LORA_CAPABILITIES) {
    const base = c.baseModels?.[0] ?? "";
    const id = base.includes("krea2")
      ? "krea2"
      : base.includes("moss")
        ? "moss_image"
        : "other";
    const label = id === "krea2" ? "Krea2" : id === "moss_image" ? "MOSS Image" : "其它";
    if (!groups.has(id)) groups.set(id, { id, label, loras: [] });
    groups.get(id)!.loras.push(c.id);
  }
  return [...groups.values()].filter((g) => g.loras.length > 0);
}

/** 拉取按模型分组的风格 LoRA 列表（网关离线时用静态兜底） */
export async function listStyleLoras(): Promise<LoraGroupInfo[]> {
  try {
    const res = await gwFetch("/api/loras", { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return fallbackStyleLoras();
    const json = (await res.json()) as {
      groups?: Array<{ id: string; label: string; loras: string[] }>;
    };
    const live = (json.groups ?? [])
      .map((g) => ({
        id: g.id,
        label: g.label || g.id,
        loras: (g.loras ?? []).filter((n) => isStyleLora(n)),
      }))
      .filter((g) => g.loras.length > 0);
    return live.length ? live : fallbackStyleLoras();
  } catch {
    return fallbackStyleLoras();
  }
}

/**
 * 生成前让出显卡给 ComfyUI。
 *
 * 12 GB 卡上 LLM 占 8 GB（-ncmoe 12，33 tok/s），ComfyUI 出图还要 8 GB 上下，
 * 两者同时跑必 OOM。所以按用户要求：生成前卸载 LLM，生成结束后重新加载。
 *
 * 注意：重载必须等生成真正结束（在各函数的 finally 里），
 * 不能在调用时挂定时器 —— 生成要 60~90 秒，提前重载会立刻抢回显存。
 */
/*
 * 并发生成计数（允许用户同时开多个窗口生成）。
 *
 * 之前 releaseNinfer/reclaimLlm 是「一进一出」：任何一个生成结束
 * 就 reclaimLlm() → scheduleIdleUnload()，在 A 生成完、B 还在跑时会
 * 把 ComfyUI 显存卸载掉，打断 B（表现为并发生成时后面那张失败/卡住）。
 * 改成引用计数：只有最后一个生成结束才真正安排卸载。
 */
let inflightGenerations = 0;

async function releaseNinfer(): Promise<void> {
  inflightGenerations += 1;
  try {
    // 新生成开始：取消上一次安排的空闲卸载
    cancelIdleUnload();
    // 按需加载：生成前确保 ComfyUI + 网关在线（离线会自动拉起并等待就绪）
    await ensureGateway();
    await leaseToComfy();
  } catch (err) {
    // 拉起失败：计数回滚，避免永久卡住后续生成
    inflightGenerations = Math.max(0, inflightGenerations - 1);
    throw err;
  }
}

/** 生成结束，把 LLM 抢回来（失败不抛，不能影响画布） */
async function reclaimLlm(): Promise<void> {
  inflightGenerations = Math.max(0, inflightGenerations - 1);
  // 还有别的生成在跑 → 保持让出的显存，不安排卸载
  if (inflightGenerations > 0) return;
  await releaseFromComfy();
  // 空闲一段时间后释放 ComfyUI 显存（不用时就卸载）
  scheduleIdleUnload();
}

/**
 * 外部 API 生成（带**厂商回退**）。
 *
 * 之前是 pickVariantFull 轮询到一个厂商就直接发，那个厂商挂了就整单失败，
 * 不会试池子里的其它厂商 —— 用户看到的「之前能生成、现在生不成」就是这个：
 * 轮询正好转到 65535 那个不可用的源。
 *
 * 现在：从轮询到的那个开始，失败就依次试同池里的其它厂商，全部失败才报错。
 * 成功时把游标推进到用掉的那个之后，保持轮换语义。
 */
async function generateWithVendorFallback(
  canonical: string,
  opts: GenerateOptions,
): Promise<string[]> {
  const all = allVariantsFull(canonical);
  if (!all.length) {
    // 池子空（用户把这家厂商的模型全排除了）→ 退回原来的行为拿一次错误
    const one = pickVariantFull(canonical);
    if (!one) throw new Error(`模型 ${canonical} 没有可用的 API 厂商`);
    return generateViaExternalApi(one, opts);
  }
  /*
   * 起点：沿用 pickVariantFull 的轮询顺序（保证负载均衡），
   * 但它会推进游标 —— 失败重试时不要再推进，所以先记下起点。
   */
  const startPicked = pickVariantFull(canonical);
  const startAt = startPicked
    ? Math.max(0, all.findIndex((v) => v.id === startPicked.id))
    : 0;
  let lastErr: unknown = null;
  for (let step = 0; step < all.length; step++) {
    const picked = all[(startAt + step) % all.length];
    try {
      const out = await generateViaExternalApi(picked, opts);
      // 成功了 → 让下次从下一个厂商开始
      advanceCursorTo(canonical, picked.id);
      return out;
    } catch (err) {
      lastErr = err;
      console.warn(
        `[canvas] 外部 API 厂商 ${picked.vendorName} 失败，尝试下一个：`,
        err instanceof Error ? err.message.split("\n")[0] : err,
      );
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error("所有 API 厂商都失败了");
}

/** 发起一次图片生成，返回 base64 数组 */
export async function generateImages(opts: GenerateOptions): Promise<string[]> {
  // 豆包 CLI 生图：直接调用本机登录态的 doubao CLI，不走本地 ComfyUI / 厂商 API
  if (opts.model.startsWith("doubao-seedream-")) {
    return invoke<string[]>("doubao_cli_generate_image", {
      prompt: opts.prompt,
      model: opts.model,
      profileId: getActiveDoubaoAccount(),
      timeoutSecs: 360,
    });
  }
  /*
   * 先判断这个模型是哪来的：
   *   · 本地 ComfyUI 工作流（image-xxx）→ 走本地网关 8190
   *   · 自定义 API 厂商           → 走厂商自己的 /images/generations
   * 之前一律发给网关，网关只认 ComfyUI 工作流注册表，会报
   * 404「未找到模型：gpt-image-2.6-flare」。
   */
  if (!opts.model.startsWith("image-")) {
    return generateWithVendorFallback(opts.model, opts);
  }

  const actualModel = resolveModelForGeneration(opts.model);
  if (actualModel !== opts.model) {
    console.info(`[canvas] 模型轮询 ${opts.model} → ${actualModel}`);
  }

  await releaseNinfer();
  try {
    const res = await gwFetchOrWake("/v1/images/generations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: actualModel,
        prompt: opts.prompt,
        size: opts.size,
        n: opts.count ?? 1,
        quality: opts.quality,
        negative: opts.negative,
        response_format: "b64_json",
        // 网关把 params.loras 插到模型加载器后面（见 lora-chain.js）
        ...(opts.loras?.length ? { params: { loras: opts.loras } } : {}),
      }),
      // 生成可能比较久，给足 10 分钟
      signal: AbortSignal.timeout(600_000),
    });
  
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`生成失败 HTTP ${res.status} ${text.slice(0, 200)}`);
    }
    const json = (await res.json()) as {
      data?: Array<{ b64_json?: string; url?: string }>;
    };
    const data = Array.isArray(json.data) ? json.data : [];
    return data.map((d) => String(d.b64_json ?? "")).filter(Boolean);
  } finally {
    await reclaimLlm();
  }
}

/**
 * 用外部 API 厂商自己的接口生图。
 *
 * 走 Rust 的 api_generate_image（内部用 PowerShell 发请求），
 * 因为浏览器 / WebView2 直接 fetch 第三方 API 会被 CORS 挡死。
 */
/**
 * 该厂商是否用 65535 原生异步任务接口（POST /v1/tasks）。
 *
 * 65535 的原生接口和 OpenAI 兼容的 /v1/images/generations 不一样：
 *   · 提交是异步的，返回 202 + 任务 id，要再轮询 /v1/tasks/{id} 拿结果；
 *   · 参考图用 input.image / input.image_urls 传（URL 或 data URI），
 *     而不是 multipart 的 /images/edits。
 * 走错接口的表现就是「参考图传不进去」。
 */
function usesNativeTasksApi(baseUrl: string): boolean {
  return /65536\.space/i.test(baseUrl);
}

/**
 * 走 65535 原生任务接口：提交任务 → 轮询 → 取 result_urls。
 *
 * 关于「要 2 张只出 1 张」：
 *   65535 的 `input.n` 只是「期望数量」，实际返回多少**由模型/渠道决定**。
 *   实测 gpt-image-2.6-flare 传 n=2 也只回 1 张（文档也写了 Gemini 原生
 *   generateContent 单次通常只返回 1 张）。所以这里在客户端补足：
 *   拿到的比要的少 → 再补发差额的任务（n=1），直到凑够 count。
 */
async function generateViaNativeTasks(
  picked: PickedVariant,
  opts: GenerateOptions,
): Promise<string[]> {
  const base = (picked.baseUrl ?? "").replace(/\/+$/, "");
  const want = Math.max(1, Math.min(4, opts.count ?? 1));
  const refImages = opts.refImages?.length ? opts.refImages : [];

  const submit = (n: number): Promise<string[]> =>
    invoke<string[]>("api_create_image_task", {
      baseUrl: base,
      apiKey: picked.apiKey,
      model: picked.id,
      prompt: opts.prompt,
      size: opts.size ?? "1024x1024",
      n,
      images: refImages,
    });

  // 第一次按 want 提交（支持 n>1 的模型一次就能拿全）
  const raw: string[] = [];
  raw.push(...(await submit(want)));

  // 不够就补发差额，多个任务并行（每个 n=1）
  const missing = want - raw.length;
  if (missing > 0) {
    const jobs: Promise<string[]>[] = [];
    for (let i = 0; i < missing; i++) jobs.push(submit(1));
    const settled = await Promise.allSettled(jobs);
    for (const r of settled) {
      // 补齐时允许部分失败：已经拿到的图仍然要交出去，不能整单失败
      if (r.status === "fulfilled") raw.push(...r.value);
    }
    if (!raw.length) {
      const first = settled.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
      const why = first ? String(first.reason).slice(0, 200) : "未知原因";
      throw new Error(why);
    }
  }

  // URL:: 前缀的下载成 base64，统一返回
  const out: string[] = [];
  for (const item of raw) {
    if (item.startsWith("URL::")) {
      const url = item.slice(5);
      try {
        const res = await fetch(url);
        if (!res.ok) continue;
        out.push(bytesToBase64(await res.arrayBuffer()));
      } catch {
        /* 下载失败就跳过 */
      }
    } else {
      out.push(item);
    }
  }
  if (!out.length) throw new Error("任务完成但没有拿到图片");
  return out;
}

async function generateViaExternalApi(
  picked: PickedVariant,
  opts: GenerateOptions,
): Promise<string[]> {
  if (!picked.baseUrl) {
    throw new Error(`模型 ${picked.id} 找不到所属厂商地址`);
  }
  console.info(`[canvas] 走外部 API：${picked.vendorName} → ${picked.baseUrl} (${picked.id})`);

  // 65535 原生任务接口（异步 + input.image 传参考图）
  if (picked.baseUrl && usesNativeTasksApi(picked.baseUrl)) {
    try {
      return await generateViaNativeTasks(picked, opts);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      // 地址按实际请求拼（baseUrl 已到 /v1，任务路径是 /tasks），别再拼出 /v1/v1 误导排查
      const tasksUrl = picked.baseUrl.replace(/\/+$/, "").endsWith("/v1")
        ? `${picked.baseUrl.replace(/\/+$/, "")}/tasks`
        : `${picked.baseUrl.replace(/\/+$/, "")}/v1/tasks`;
      throw new Error(
        `外部 API 失败\n` +
          `厂商：${picked.vendorName}\n` +
          `地址：${tasksUrl}\n` +
          `模型：${picked.id}\n` +
          `原因：${detail}`,
      );
    }
  }

  let raw: string[];
  try {
    raw = await invoke<string[]>("api_generate_image", {
      baseUrl: picked.baseUrl,
      apiKey: picked.apiKey,
      model: picked.id,
      prompt: opts.prompt,
      size: opts.size ?? "1024x1024",
      n: opts.count ?? 1,
      // 有参考图时 Rust 侧自动走 /images/edits multipart
      images: opts.refImages?.length ? opts.refImages : [],
    });
  } catch (err) {
    /*
     * 把请求上下文拼进错误里——第三方网关的报错往往只说
     * 「this group is not served by this gateway」，不告诉你是哪个
     * 模型 / 哪个地址出的问题，加进来才看得出该改哪。
     */
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `外部 API 失败\n` +
        `厂商：${picked.vendorName}\n` +
        `地址：${picked.baseUrl}/images/generations\n` +
        `模型：${picked.id}\n` +
        `原因：${detail}`,
    );
  }

  // URL 形式的先下载成 base64，统一返回
  const out: string[] = [];
  for (const item of raw) {
    if (item.startsWith("URL::")) {
      const url = item.slice(5);
      const res = await fetch(url);
      if (!res.ok) continue;
      const buf = await res.arrayBuffer();
      out.push(bytesToBase64(buf));
    } else {
      out.push(item);
    }
  }
  if (!out.length) throw new Error("外部 API 没有返回可用的图片");
  return out;
}

/** ArrayBuffer → base64（不带 data: 前缀） */
function bytesToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export interface EditOptions extends GenerateOptions {
  /** 参考图（参考图生图 / 图生图） */
  images: Blob[];
  /** 工作流变体模式，例如 "edit" / "inpaint" */
  mode?: string;
  /**
   * 局部重绘蒙版（inpaint / repaint 用）。
   * 网关约定：mode="inpaint" 时**必须传 2 张图**——原图 + 二值蒙版；
   * 传了 mask 就自动排在原图后面，不需要调用方自己拼。
   */
  mask?: Blob;
}

/**
 * 图生图 / 参考图生图：走 /v1/images/edits（multipart）。
 * 同一个工作流只要声明了 edit 变体，就能在这里接收参考图。
 */
export async function editImages(opts: EditOptions): Promise<string[]> {
  /*
   * 外部 API 厂商的模型（gpt-image-2.6 等）不能发给本地 ComfyUI 网关 ——
   * 网关只认自己的工作流注册表，会报 404「未找到模型」。
   * 和 generateImages 一样，这里也按模型来源分流。
   */
  if (!opts.model.startsWith("image-")) {
    // 把 Blob 参考图转成 data URL，交给 Rust 走厂商自己的 /images/edits
    const images: string[] = [];
    for (const blob of opts.images) {
      const data = await new Promise<string>((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result));
        fr.onerror = () => reject(new Error("参考图读取失败"));
        fr.readAsDataURL(blob);
      });
      images.push(data);
    }
    // 同样走厂商回退：某个厂商挂了就换下一个
    return generateWithVendorFallback(opts.model, {
      ...opts,
      // 参考图转成 data URI（外部 API / 65535 只认 URL 或 data URI）
      refImages: images,
    });
  }

  await releaseNinfer();
  try {
    const fd = new FormData();
    fd.append("model", opts.model);
    fd.append("prompt", opts.prompt);
    if (opts.size) fd.append("size", opts.size);
    if (opts.count) fd.append("n", String(opts.count));
    if (opts.quality) fd.append("quality", opts.quality);
    if (opts.negative) fd.append("negative", opts.negative);
    if (opts.mode) fd.append("mode", opts.mode);
    fd.append("response_format", "b64_json");
    // multipart 里 params 走 JSON 字符串（网关 parseParams 支持）
    if (opts.loras?.length) fd.append("params", JSON.stringify({ loras: opts.loras }));
    opts.images.forEach((blob, i) => {
      fd.append("image", blob, `ref-${i}.png`);
    });
    /*
     * 局部重绘蒙版：网关要求「原图 + 二值蒙版」共 2 张，顺序固定 ——
     * 原图在前、蒙版在后，所以这里追加到 images 之后。
     */
    if (opts.mask) fd.append("image", opts.mask, "mask.png");
  
    const res = await gwFetchOrWake("/v1/images/edits", {
      method: "POST",
      // 不要手动设置 content-type，交给浏览器补 multipart 边界
      body: fd,
      signal: AbortSignal.timeout(600_000),
    });
  
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`图生图失败 HTTP ${res.status} ${text.slice(0, 200)}`);
    }
    const json = (await res.json()) as {
      data?: Array<{ b64_json?: string; url?: string }>;
    };
    const data = Array.isArray(json.data) ? json.data : [];
    return data.map((d) => String(d.b64_json ?? "")).filter(Boolean);
  } finally {
    await reclaimLlm();
  }
}

/** 高清处理可用的模型（与网关 /api/upscale/workflows 对齐） */
export interface UpscaleModelOption {
  id: string;
  label: string;
  /** 该模型固定的放大倍数 */
  scale: number;
  available: boolean;
}

/** 兜底列表：网关不可达时也能渲染出选择器 */
export const UPSCALE_MODELS: UpscaleModelOption[] = [
  { id: "image-seedvr2-upscale", label: "SeedVR2 高清放大（2×）", scale: 2, available: true },
];

/**
 * 图片高清处理：POST /v1/images/upscale（multipart，单图）。
 * 后端是 SeedVR2 一步扩散超分（网关 image-seedvr2-upscale 工作流）。
 * 返回放大后的图片 base64。
 */
export async function upscaleImage(
  image: Blob,
  opts: { model?: string; width?: number; height?: number } = {},
): Promise<string> {
  await releaseNinfer();
  try {
    const fd = new FormData();
    fd.append("model", opts.model || "image-seedvr2-upscale");
    fd.append("response_format", "b64_json");
    // 目标输出尺寸（SeedVR2 工作流用 width/height 控制放大后大小）。
    // 网关只从 params（JSON）里取绑定参数，不认顶层 width/height 表单字段。
    if (opts.width || opts.height) {
      const params: Record<string, number> = {};
      if (opts.width) params.width = Math.round(opts.width);
      if (opts.height) params.height = Math.round(opts.height);
      fd.append("params", JSON.stringify(params));
    }
    fd.append("image", image, "input.png");
  
    const res = await gwFetch("/v1/images/upscale", {
      method: "POST",
      body: fd,
      signal: AbortSignal.timeout(600_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`高清处理失败 HTTP ${res.status} ${text.slice(0, 200)}`);
    }
    const json = (await res.json()) as {
      data?: Array<{ b64_json?: string; url?: string }>;
    };
    const b64 = json.data?.[0]?.b64_json;
    if (!b64) throw new Error("高清处理没有返回图片");
    return b64;
  } finally {
    await reclaimLlm();
  }
}

/**
 * 把一张图片转成**深度图**（走本地 ComfyUI 的 image-depth-map 工作流，
 * 内部用 DepthAnything 估计景深）。
 *
 * 走 /v1/images/edits：它是唯一「支持上传图片 + 指定任意 model」的接口，
 * image-depth-map 在网关注册表里是可用的 image 工作流（只是默认隐藏）。
 * 返回 base64 图片。
 */
export async function generateDepthMap(image: Blob): Promise<string> {
  /*
   * 先把 ComfyUI / 网关拉起来（和正常生成流程一样）。
   * 不调这个的话，ComfyUI 没启动就会直接 503「ComfyUI 未就绪且无法按需拉起」。
   */
  const ready = await ensureGateway();
  if (!ready) throw new Error("生成服务没能启动（ComfyUI 未就绪）");
  await releaseNinfer();
  try {
    const fd = new FormData();
    fd.append("model", "image-depth-map");
    fd.append("response_format", "b64_json");
    // 深度图不需要提示词，但 edits 接口需要 image 字段
    fd.append("image", image, "input.png");

    const res = await gwFetch("/v1/images/edits", {
      method: "POST",
      body: fd,
      signal: AbortSignal.timeout(600_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`深度图生成失败 HTTP ${res.status} ${text.slice(0, 200)}`);
    }
    const json = (await res.json()) as {
      data?: Array<{ b64_json?: string; url?: string }>;
    };
    const b64 = json.data?.[0]?.b64_json;
    if (!b64) throw new Error("深度图工作流没有返回图片");
    return b64;
  } finally {
    await reclaimLlm();
  }
}

/** 拉取网关可用的超分工作流（含可用性） */export async function listUpscaleModels(): Promise<UpscaleModelOption[]> {
  try {
    const res = await gwFetch("/api/upscale/workflows", {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return UPSCALE_MODELS;
    const json = (await res.json()) as {
      workflows?: Array<{ id: string; label?: string; description?: string; available?: boolean }>;
    };
    const list = (json.workflows ?? [])
      .filter((w) => w.available !== false)
      .map((w) => ({
        id: w.id,
        label: w.label || w.id,
        scale: 4,
        available: true,
      }));
    return list.length ? list : UPSCALE_MODELS;
  } catch {
    return UPSCALE_MODELS;
  }
}

/** 图生 3D（Pixal3D）：返回 GLB 的 base64 + 预览图 base64 */
export interface Model3DResult {
  /** GLB 文件 base64（不含 data URL 前缀） */
  glbBase64: string;
  /** 预览渲染图 base64（可选） */
  previewBase64?: string;
  /** 面数等统计文案 */
  stats?: string;
}

/**
 * 图生 3D：POST /v1/3d/generations（multipart，单图）。
 * 后端是 ComfyUI 的 Pixal3D + Trellis2 链路，输出 GLB。
 *
 * 三档质量（实测 RTX 2060 12GB）：
 *   ultra  42 秒   素模，无贴图
 *   fast   5 分钟  带纹理
 *   normal 19 分钟 最高质量
 */
export async function generate3D(opts: {
  image: Blob;
  /** 水平视场角（度），默认 49.13（官方 Pixal3D 默认） */
  fov?: number;
  /** 质量档位，默认 fast */
  quality?: Model3DQuality;
  /** 直接指定工作流（优先级高于 quality） */
  model?: string;
}): Promise<Model3DResult> {
  await releaseNinfer();
  try {
    const quality: Model3DQuality = opts.quality ?? "fast";
    const workflow =
      opts.model ??
      MODEL3D_QUALITIES.find((q) => q.key === quality)?.workflow ??
      "image-pixal3d-fast";
  
    const fd = new FormData();
    fd.append("model", workflow);
    fd.append("fov", String(opts.fov ?? 49.13));
    fd.append("response_format", "b64_json");
    fd.append("image", opts.image, "input.png");
  
    const res = await gwFetch("/v1/3d/generations", {
      method: "POST",
      body: fd,
      /*
       * 3D 超时给足 2 小时：
       * 精细档在 12GB 卡上实测可跑 40 分钟以上（文生 3D 还要先生成底图），
       * 之前设 30 分钟会在纹理 VAE 解码阶段被前端 abort，
       * 网关随即 interrupt 掉 ComfyUI 任务 → 表现为「跑很久但没结果」。
       */
      signal: AbortSignal.timeout(7_200_000),
    });
  
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`3D 生成失败 HTTP ${res.status} ${text.slice(0, 300)}`);
    }
    const json = (await res.json()) as {
      data?: Array<{
        b64_json?: string;
        glb_base64?: string;
        preview_b64_json?: string;
        stats?: string;
      }>;
    };
    const d = json.data?.[0];
    const glb = d?.glb_base64 ?? d?.b64_json ?? "";
    if (!glb) throw new Error("3D 接口没有返回模型文件");
    return {
      glbBase64: glb,
      previewBase64: d?.preview_b64_json,
      stats: d?.stats,
    };
  } finally {
    await reclaimLlm();
  }
}

/** 3D 高斯（SHARP）生成结果 */
export interface Sharp3DResult {
  /** PLY 文件 base64 */
  plyBase64: string;
  /** 预览图 base64（可选） */
  previewBase64?: string;
  /** 统计文案 */
  stats?: string;
}

/**
 * Apple SHARP 图生 3D 高斯（单图 → PLY，约 1 秒）。
 * 走网关 /v1/3d/generations，按 model 名分流到 image-sharp 工作流。
 */
export async function generateSharp3D(opts: {
  image: Blob;
  /** 焦距（mm），默认 30，0=自动 */
  focalLength?: number;
}): Promise<Sharp3DResult> {
  await releaseNinfer();
  try {
    const fd = new FormData();
    fd.append("model", "image-sharp");
    fd.append("response_format", "b64_json");
    if (opts.focalLength !== undefined) fd.append("focal_length", String(opts.focalLength));
    fd.append("image", opts.image, "input.png");

    const res = await gwFetch("/v1/3d/generations", {
      method: "POST",
      body: fd,
      signal: AbortSignal.timeout(7_200_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`SHARP 生成失败 HTTP ${res.status} ${text.slice(0, 300)}`);
    }
    const json = (await res.json()) as {
      data?: Array<{
        ply_base64?: string;
        preview_b64_json?: string | null;
        stats?: string;
      }>;
    };
    const d = json.data?.[0];
    const ply = d?.ply_base64 ?? "";
    if (!ply) throw new Error("SHARP 接口没有返回 PLY 文件");
    return {
      plyBase64: ply,
      previewBase64: d?.preview_b64_json ?? undefined,
      stats: d?.stats,
    };
  } finally {
    await reclaimLlm();
  }
}

/** data URL → Blob（参考图落盘后要当 multipart 上传） */
export function dataUrlToBlob(dataUrl: string): Blob {
  const comma = dataUrl.indexOf(",");
  const head = comma >= 0 ? dataUrl.slice(0, comma) : "";
  const body = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  const mime = /data:([^;]+)/.exec(head)?.[1] ?? "image/png";
  const bin = atob(body);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

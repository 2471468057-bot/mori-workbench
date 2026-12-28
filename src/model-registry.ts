/**
 * model-registry.ts — 模型统一登记处
 *
 * 一个核心问题：用户会在多个厂商那里配同一个模型的不同变体，
 * 例如 gpt-image-2.6 / gpt-image-2.6a / gpt-image-2.6-flare / xxx-gpt-image-2.6，
 * 但它们其实是「同一个模型」。
 *
 * 这里的做法：
 *   1. 把模型 id 归一成「规范名」（canonical）——前端只显示规范名，不带后缀
 *   2. 同一规范名的所有真实变体（可能跨厂商）放进一个轮询池
 *   3. 每次生成从池里轮换一个真实 id，达到自动分流/绕过额度的作用
 *
 * 配置页和画布都从这里读，不再各自维护一套。
 */

/** 自定义厂商配置（持久化到 localStorage） */
export interface CustomVendorConfig {
  id: string;
  name: string;
  url: string;
  apiKey: string;
  /** 拉取到的真实模型 id */
  models: string[];
  /** 用户手动隐藏的 */
  hidden: string[];
  /** 手动补充的 */
  manual: string[];
  /**
   * 勾选的模型 id。语义由 listMode 决定：
   *   whitelist（默认）：只有勾选的才进轮询池
   *   blacklist        ：勾选的被排除，其余进轮询池
   */
  allowed?: string[];
  /**
   * 用户主动「取消全选」过。
   *
   * 不能只靠 allowed 为空来表达「一个都不用」——因为空数组同时代表
   * 「没配置过 = 全部可用」。点取消全选产生空数组后会又变回全部可用，
   * 表现为「取消全选没反应」。用这个显式标记区分：
   *   true  → 一个都不选
   *   false/未设置 → 空数组 = 全部可用（兼容旧数据）
   */
  noneSelected?: boolean;
  /** 名单模式：whitelist=只用勾选的；blacklist=排除勾选的 */
  listMode?: "whitelist" | "blacklist";
}

/** 一个规范模型（前端显示单元） */
export interface CanonicalModel {
  /** 规范名，例如 gpt-image-2.6 —— 下拉里只显示这个 */
  canonical: string;
  /** 用途分类 */
  kind: "text" | "image" | "video" | "audio" | "embed" | "other";
  /** 轮询池：所有真实变体 */
  variants: Array<{
    id: string;
    vendorId: string;
    vendorName: string;
    /** 原始 id，调试用 */
    raw: string;
  }>;
}

const STORE_KEY = "mori:api-vendors:v1";

/* ==================== 存储 ==================== */

export function loadVendors(): CustomVendorConfig[] {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw) as CustomVendorConfig[];
    if (!Array.isArray(arr)) return [];
    /*
     * 读出来就把 URL 归一化（补 /v1）。
     * 旧数据里存的是 https://api-cn.65536.space 这种不带 /v1 的地址，
     * 直接拿去拼 /images/generations 会打到错误路径。这里统一修正，
     * 输入框显示的和实际请求的都用规范形式。
     */
    return arr.map((v) => ({ ...v, url: normalizeBaseUrl(v.url) }));
  } catch {
    return [];
  }
}

export function saveVendors(list: CustomVendorConfig[]): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(list));
  } catch {
    /* 配额满忽略 */
  }
  window.dispatchEvent(new CustomEvent("mori:api-vendors-change"));
}

/* ==================== 规范名归并 ==================== */

/**
 * 把真实模型 id 归成规范名。
 *
 * 规则（按优先级）：
 *   1. 去掉厂商前缀路径（a/b/c → c）
 *   2. 去掉常见的版本/变体后缀：
 *      -a / -b / -v2 / -flare / -auto / -preview / -latest
 *      -@20250101 之类的日期戳
 *      -int8 / -fp16 之类的精度后缀
 *   3. 保留主版本号（2.6、2.5 这些不能去掉）
 *
 * 例：
 *   gpt-image-2.6-flare        → gpt-image-2.6
 *   gpt-image-2.6a             → gpt-image-2.6
 *   openai/gpt-image-2.6-auto  → gpt-image-2.6
 *   gemini-nano-banana-2.1     → gemini-nano-banana-2.1
 */
export function canonicalName(id: string): string {
  let s = String(id || "").trim().toLowerCase();

  // 1. 去路径前缀
  s = s.split("/").pop() || s;

  // 2. 去日期戳 / 时间后缀
  s = s.replace(/[-_]?@?\d{8,14}$/i, "");

  // 3. 去常见变体后缀（反复剥，因为可能叠多个，如 -2.6-flare-auto）
  const SUFFIXES = [
    /-?(?:flare|sunburst|auto|preview|latest|turbo|fast|balanced|quality|hd|pro|plus|native|eco|guan)$/i,
    /-?(?:int8|int4|fp16|fp8|bf16|q4_k_m|q8_0)$/i,
    /(?<=\d)[ab](?=$|[-_])/i, // 2.6a → 2.6（只脱末尾字母，版本号保留）
    /-?(?:exp|experimental|beta|rc\d*)$/i,
    /-token$/, // 某些厂商的计费变体后缀
  ];
  for (let i = 0; i < 5; i++) {
    let changed = false;
    for (const re of SUFFIXES) {
      const next = s.replace(re, "");
      if (next !== s && next.length > 2) {
        s = next;
        changed = true;
      }
    }
    if (!changed) break;
  }

  /*
   * 4. 跨厂商别名归一。
   *
   * 同一个模型在不同中转商那里叫法完全不同：
   *   65535 → gpt-image-2.6 / gpt-image-2.5
   *   优创  → tt-image-2.6 / tt-image-2.5
   * 但它们其实是同一个模型家族的同一版本。这里把各家前缀统一成 gpt-image，
   * 这样「gpt-image-2.6」的轮询池能汇集所有厂商的 2.6 变体，
   * 生成时各自用自己厂商的真实名字发请求。
   */
  const alias: Array<[RegExp, string]> = [
    [/^tt-image-/, "gpt-image-"], // 优创
    [/^gk-image-/, "gpt-image-"], // 其他中转
    [/^gpt-image-/, "gpt-image-"], // 标准写法（保持一致）
    // 香蕉系列：banana-2.1 / gemini-nano-banana-2.1 是同一个模型
    [/^(?:gemini-)?(?:nano-)?banana-/, "banana-"],
  ];
  for (const [re, rep] of alias) {
    if (re.test(s)) {
      s = s.replace(re, rep);
      break;
    }
  }

  // 5. 收尾清理
  s = s.replace(/[-_]+$/, "").replace(/^[-_]+/, "");
  return s || String(id || "unknown").toLowerCase();
}

/* ==================== 用途分类 ==================== */

export function classifyModel(id: string): CanonicalModel["kind"] {
  const s = String(id || "").toLowerCase();
  if (/(embed|rerank|bge[-_]|gte[-_])/.test(s)) return "embed";
  if (/(whisper|audio|tts|speech|voice|music|suno|minimax[-_]?audio)/.test(s)) return "audio";
  if (/(video|sora|kling|veo|runway|pika|hailuo|seedance|wanx?[-_]|cogvideo)/.test(s)) return "video";
  if (/^(image|img[-_])/.test(s) || s.startsWith("image-")) return "image";
  if (
    /(image|img[-_]|dall[-_]?e|midjourney|^mj[-_]|flux|stable[-_]?diffusion|sdxl|sd3|kolors|seedream|seededit|nano[-_]?banana|banana|imagen|krea|moss|pixal3d|upscale|esrgan|draw|paint|t2i|i2i|vision-gen)/.test(
      s,
    )
  ) {
    return "image";
  }
  if (/(gpt|claude|gemini|deepseek|qwen|llama|glm|moonshot|kimi|chat|text|instruct|reason)/.test(s)) {
    return "text";
  }
  return "other";
}

/* ==================== 构建规范模型列表 ==================== */

/**
 * 从所有厂商拉到的真实模型，构建「规范模型」列表。
 * 同一规范名的变体合并进一个轮询池。
 */
/**
 * 硬性排除的模型（太贵，不进轮询池）。
 *
 * 这些是实测单价偏高的变体，用户明确要求不要用。写死在这里而不是
 * 每次手动勾黑名单——避免换厂商/重新拉取模型后又混进来。
 */
const EXPENSIVE_MODELS = [
  "gpt-image-2.6-sunburst-eco",
  "gpt-image-2.6-flare-native",
];

export function canonicalModels(): CanonicalModel[] {
  const map = new Map<string, CanonicalModel>();

  for (const v of loadVendors()) {
    const all = [...v.models, ...v.manual];
    for (const raw of all) {
      if (!raw || v.hidden.includes(raw)) continue;
      // 太贵的模型直接跳过，不进池也不进下拉
      if (EXPENSIVE_MODELS.includes(raw)) continue;
      /*
       * 名单过滤：
       *   noneSelected      ：用户主动全取消 → 一个都不进池
       *   blacklist         ：勾上的被排除，其余进池
       *   whitelist（默认） ：勾上的才进池；没勾过（空且非 noneSelected）= 全部允许
       */
      const picked = new Set(v.allowed ?? []);
      if (v.noneSelected) continue;
      if (v.listMode === "blacklist") {
        if (picked.has(raw)) continue;
      } else if (picked.size > 0 && !picked.has(raw)) {
        continue;
      }
      const key = canonicalName(raw);
      if (!map.has(key)) {
        map.set(key, {
          canonical: key,
          kind: classifyModel(raw),
          variants: [],
        });
      }
      const entry = map.get(key)!;
      // 同一厂商 + 同一真实 id 只放一次
      if (entry.variants.some((x) => x.raw === raw && x.vendorId === v.id)) continue;
      entry.variants.push({ id: raw, vendorId: v.id, vendorName: v.name, raw });
    }
  }

  return [...map.values()];
}

/* ==================== 轮询 ==================== */

/** 每个规范名的轮询游标（内存态，重启归零） */
const cursors = new Map<string, number>();

/**
 * 取本次生成要用的真实模型 id。
 * 同一规范名下的所有变体按顺序轮换，达到自动分流。
 */
export function pickVariant(canonical: string): string | null {
  return pickVariantFull(canonical)?.id ?? null;
}

/**
 * 取本次生成要用的完整变体信息（真实 id + 厂商 base url + key）。
 *
 * 生成时必须知道这个模型属于哪个厂商——自定义厂商的模型要发到它自己的
 * `/v1/images/generations`，不能一律丢给本地 ComfyUI 网关（网关只认
 * ComfyUI 工作流注册表，会报 404「未找到模型」）。
 */
export interface PickedVariant {
  id: string;
  vendorId: string;
  vendorName: string;
  /** 厂商接口地址（已到 /v1）；内置本地厂商为 null */
  baseUrl: string | null;
  apiKey: string;
}

/**
 * 归一化厂商接口地址，保证以 /v1 结尾。
 *
 * 用户填的地址千奇百怪：有的带 /v1（api.lk888.ai/v1），
 * 有的不带（api-cn.65536.space）。不统一会在拼路径时缺 /v1，
 * 请求直接打到根路径上，拿回 HTML 或 404。
 */
export function normalizeBaseUrl(raw: string): string {
  let s = String(raw || "").trim().replace(/\/+$/, "");
  if (!s) return s;
  // 已经以 /v1 或 /v1beta 等版本段结尾就不动
  if (/\/v\d+[a-z]*$/i.test(s)) return s;
  return `${s}/v1`;
}

export function pickVariantFull(canonical: string): PickedVariant | null {
  const entry = canonicalModels().find((m) => m.canonical === canonical);
  if (!entry || !entry.variants.length) return null;
  const idx = cursors.get(canonical) ?? 0;
  const variant = entry.variants[idx % entry.variants.length];
  cursors.set(canonical, (idx + 1) % entry.variants.length);

  const vendor = loadVendors().find((v) => v.id === variant.vendorId);
  console.info(
    `[model-registry] ${canonical} → ${variant.id} (${variant.vendorName}) ` +
      `[${(idx % entry.variants.length) + 1}/${entry.variants.length}]`,
  );
  return {
    id: variant.id,
    vendorId: variant.vendorId,
    vendorName: variant.vendorName,
    baseUrl: vendor ? normalizeBaseUrl(vendor.url) : null,
    apiKey: vendor?.apiKey ?? "",
  };
}

/** 供 generation-api 用：规范名对应的轮询池大小 */
export function variantCount(canonical: string): number {
  return canonicalModels().find((m) => m.canonical === canonical)?.variants.length ?? 0;
}

/**
 * 取规范名轮询池里的**全部**变体（不推进游标）。
 *
 * 给"某个厂商挂了就换下一个"用：外部 API 失败时按顺序试其它厂商，
 * 全失败才报错。之前是轮询到一个就发，碰上不可用的厂商直接整单失败
 * （用户反馈「之前能生成、现在生不成」就是这个原因）。
 */
export function allVariantsFull(canonical: string): PickedVariant[] {
  const entry = canonicalModels().find((m) => m.canonical === canonical);
  if (!entry || !entry.variants.length) return [];
  const vendors = loadVendors();
  return entry.variants.map((variant) => {
    const vendor = vendors.find((v) => v.id === variant.vendorId);
    return {
      id: variant.id,
      vendorId: variant.vendorId,
      vendorName: variant.vendorName,
      baseUrl: vendor ? normalizeBaseUrl(vendor.url) : null,
      apiKey: vendor?.apiKey ?? "",
    };
  });
}

/**
 * 把轮询游标推进到"这次成功用掉的那个变体"之后。
 * 失败回退成功后调用，保证下次从下一个开始轮换（保持负载均衡语义）。
 */
export function advanceCursorTo(canonical: string, variantId: string): void {
  const entry = canonicalModels().find((m) => m.canonical === canonical);
  if (!entry || !entry.variants.length) return;
  const at = entry.variants.findIndex((v) => v.id === variantId);
  if (at >= 0) cursors.set(canonical, (at + 1) % entry.variants.length);
}

/** 展示名：规范名（可带变体数提示） */
export function displayLabel(canonical: string): string {
  const n = variantCount(canonical);
  return n > 1 ? `${canonical} (${n} 个源轮换)` : canonical;
}

/**
 * 供画布读取：所有自定义厂商的可见模型（带用途分类）。
 * 画布的模型下拉只放图像类，避免几百个模型把下拉撑爆。
 */
export function customVendorModels(): Array<{ id: string; label: string; vendor: string; kind: string }> {
  const out: Array<{ id: string; label: string; vendor: string; kind: string }> = [];
  for (const v of loadVendors()) {
    const ids = [...v.models, ...v.manual].filter(
      (id, i, a) => id && a.indexOf(id) === i && !v.hidden.includes(id),
    );
    for (const id of ids) {
      out.push({ id, label: id.replace(/^.*\//, ""), vendor: v.name, kind: classifyModel(id) });
    }
  }
  return out;
}

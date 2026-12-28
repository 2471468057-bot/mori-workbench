/**
 * 区域构图生成（走本地 comfyui-gateway，与其它生成接口一致）
 *
 * 与普通生成的差别：不是把区域提示词拼成一段文字，而是由网关用 ComfyUI 原生的
 * 区域条件节点（遮罩 + ConditioningSetMaskAndCombine）真正做分区约束：
 *
 *   每个区域 → CLIPTextEncode(该区提示词)
 *            → SolidMask(1, 区域宽, 区域高)
 *            → MaskComposite(黑底, 矩形, x, y, add)   ← 拼出矩形遮罩
 *   所有区域 → ConditioningSetMaskAndCombine3/5
 *            → KSampler 的 positive / negative
 *
 * 区域数据放在 params.areas 里（坐标 0~1，与画布区域卡一致），
 * 网关的 runner 会在提交 ComfyUI 前注入这些节点。
 */

import type { AreaRegion } from "./types";
import { gwFetch } from "./generation-api";

export interface AreaGenerateOptions {
  /** 区域列表（归一化坐标 0~1） */
  areas: AreaRegion[];
  /** 整图基准提示词（可为空） */
  basePrompt?: string;
  /** 负面提示词 */
  negative?: string;
  /** 输出尺寸（"1024x768"） */
  size?: string;
  /** 叠加的风格 LoRA（名称 + 强度） */
  loras?: Array<{ name: string; strength: number }>;
  /** 使用的生图模型（网关工作流 id），默认走 int8 8 步的 MOSS */
  model?: string;
}

export interface AreaGenerateResult {
  /** 图片 base64（不含 data URL 前缀） */
  imageBase64: string;
  /** 实际使用的区域数 */
  areaCount: number;
  /** 耗时（秒） */
  seconds: number;
}

/**
 * 发起区域构图生成，返回图片 base64。
 * 走网关 /v1/images/generations，区域条件通过 params.areas 传入。
 */
export async function generateAreaImage(
  opts: AreaGenerateOptions,
): Promise<AreaGenerateResult> {
  const areas = opts.areas.filter((a) => a.prompt.trim());
  if (!areas.length) throw new Error("请先给区域写提示词");

  const t0 = Date.now();
  const res = await gwFetch("/v1/images/generations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: opts.model || "image-moss-sft-int8-8step",
      prompt: opts.basePrompt || "a cinematic composition, highly detailed",
      negative: opts.negative,
      size: opts.size || "1024x1024",
      n: 1,
      response_format: "b64_json",
      params: {
        areas: areas.map((a) => ({
          x: a.x,
          y: a.y,
          w: a.w,
          h: a.h,
          prompt: a.prompt.trim(),
        })),
        ...(opts.loras?.length ? { loras: opts.loras } : {}),
      },
    }),
    // 区域构图要拼遮罩节点，比普通出图慢一点
    signal: AbortSignal.timeout(900_000),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`区域生成失败 HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  const json = (await res.json()) as { data?: Array<{ b64_json?: string }> };
  const b64 = json.data?.[0]?.b64_json;
  if (!b64) throw new Error("网关没有返回图片");

  return {
    imageBase64: b64,
    areaCount: areas.length,
    seconds: (Date.now() - t0) / 1000,
  };
}

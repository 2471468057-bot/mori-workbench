/**
 * gpu-lease.ts — 显存租约（LLM 与 ComfyUI 互斥）
 *
 * 12 GB 卡上，LLM 用 8 GB（-ncmoe 12，33 tok/s），ComfyUI 出图还要 8 GB 上下，
 * 两个同时跑会 OOM。所以按用户要求：
 *
 *   生图前：卸载 LLM → 让 ComfyUI 独占显卡
 *   生成后：**不重新加载 LLM**
 *
 * 为什么生成后不重装（用户明确要求）：
 *   LLM 只在「用 Agent」和「优化提示词」时才需要，其它时间（浏览画布、生图）
 *   完全用不到。让它自己待在显存里只是白占 8 GB，而且重装（加载 8.5 GB 模型）
 *   会把 CPU/磁盘打满、界面卡顿。
 *   真正要用 LLM 的入口（Agent 发消息 / 优化提示词）都会自己调 ensureNinfer()，
 *   那时才按需启动，不冲突。
 *
 * 这里是唯一的管理点，generation-api 的所有生成入口都走它。
 */

import { invoke } from "@tauri-apps/api/core";

/** LLM 显存预算：专家层卸到 CPU 的层数。
 *
 *  实测（MiniCPM5-15B Q4_K_M，16K 上下文）：
 *    -cmoe    3.4 GB  20.0 tok/s
 *    -ncmoe20 5.7 GB  24.4 tok/s
 *    -ncmoe16 6.8 GB  28.9 tok/s
 *    -ncmoe12 7.9 GB  33.1 tok/s  ← 目标 8 GB，最快
 *    -ncmoe10 8.5 GB  36.9 tok/s  （超预算）
 *
 *  NCMOE 越小 → 越多专家上显存 → 越快；12 是 8 GB 内最快的档。
 */
export const DEFAULT_NCMOE = 12;

/** 显卡上给 LLM 的预算（GB），仅用于说明；实际由 NCMOE 控制 */
export const LLM_VRAM_BUDGET_GB = 8;

/** 投机解码方式：ngram-simple 不需要起草器，实测比不加速快约 16% */
export const DEFAULT_SPEC_TYPE = "ngram-simple";

/** KV cache 量化：q4_0 压到 4 bit，128K 上下文只占 8.4 GB */
export const DEFAULT_KV_TYPE = "q4_0";

let leasedOut = false;

/** 当前是否处于「LLM 已卸载」状态 */
export function isLeasedOut(): boolean {
  return leasedOut;
}

/**
 * 卸载 LLM，把显卡让给 ComfyUI。
 *
 * LLM 本来没跑时什么也不做（不该为此启动它）。
 */
export async function leaseToComfy(): Promise<void> {
  if (leasedOut) return;
  try {
    await invoke("llama_stop");
  } catch {
    /* 本来就没在跑 */
  }
  leasedOut = true;
}

/**
 * 生成结束：把显卡还给 LLM。
 *
 * 现在**什么都不做** —— 不重新加载 LLM。
 * 理由：LLM 只在 Agent / 优化提示词时需要，那些入口自己会调 ensureNinfer() 按需启动；
 * 而这里无脑重装 8.5 GB 模型既慢又会和用户接下来的操作抢资源。
 */
export async function releaseFromComfy(): Promise<void> {
  leasedOut = false;
}

/**
 * 包住一次生成：先让出显卡，跑完（无论成败）再交还。
 * 现在交还时不会重装 LLM（见 releaseFromComfy 的说明）。
 */
export async function withGpu<T>(fn: () => Promise<T>): Promise<T> {
  await leaseToComfy();
  try {
    return await fn();
  } finally {
    await releaseFromComfy();
  }
}

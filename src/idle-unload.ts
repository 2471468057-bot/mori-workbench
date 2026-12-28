/**
 * idle-unload.ts — LLM 空闲自动卸载
 *
 * LLM（llama-server）只在「用 Agent」和「优化提示词」时才需要，
 * 但一旦启动就会一直占着 8 GB 显存。所以要按 idle 配置在空闲一段时间后自动卸载。
 *
 * 规则：
 *   · idle = 0 → 永不卸载（常驻）
 *   · idle = N 秒 → 距离上一次「使用 LLM」超过 N 秒就 llama_stop
 *
 * 「使用 LLM」的时机 = 每次 ensureNinfer() 成功启动/复用引擎之后，
 * 由 ninfer-config 调 noteUsed() 记一次。
 */

import { invoke } from "@tauri-apps/api/core";
import { readConfig } from "./ninfer-config";

let timer: number | null = null;
/** 上一次使用 LLM 的时间戳 */
let lastUsed = Date.now();
/** LLM 现在是否在跑（避免给没跑的引擎发 stop） */
let running = false;

const CHECK_INTERVAL_MS = 5_000;

/** 记一次「用了 LLM」，重置空闲计时 */
export function noteUsed(): void {
  lastUsed = Date.now();
}

/** 告知引擎状态变化（用于避免对没在跑的引擎发 stop） */
export function setRunning(v: boolean): void {
  running = v;
  if (v) lastUsed = Date.now();
}

/** 立即卸载 LLM（Agent 面板关闭时用） */
export async function unloadNow(): Promise<void> {
  try {
    await invoke("llama_stop");
  } catch {
    /* 本来就没在跑 */
  }
  running = false;
}

/** 空闲多少毫秒后卸载（0 = 不卸载） */
function idleMs(): number {
  const cfg = readConfig();
  return cfg.idle > 0 ? cfg.idle * 1000 : 0;
}

async function tick(): Promise<void> {
  const limit = idleMs();
  if (limit <= 0) return;
  if (!running) return;
  if (Date.now() - lastUsed < limit) return;
  // 到点了：卸载，释放显存
  await unloadNow();
  console.info(`[idle] LLM 空闲 ${Math.round(limit / 1000)}s，已卸载释放显存`);
}

/**
 * 启动空闲监控（全局一份，重复调用只会重置计时器）。
 * 应用启动时调一次即可。
 */
export function startIdleUnloadWatch(): void {
  if (timer !== null) return;
  timer = window.setInterval(() => void tick(), CHECK_INTERVAL_MS);
}

/** 停止空闲监控 */
export function stopIdleUnloadWatch(): void {
  if (timer === null) return;
  window.clearInterval(timer);
  timer = null;
}

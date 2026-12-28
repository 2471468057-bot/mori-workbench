/**
 * ninfer-config.ts — 本地推理后端的配置与启停
 *
 * 历史：这个文件最早是 NInfer 的配置，后来换成 Strata，现在（2026-12-06）
 * 用户要求「只保留 llama.cpp」，所以底层全部改为 llama-server。
 *
 * 为什么文件名还叫 ninfer-config：它被 chat-config / chat-page / input-tools /
 * model-switch / canvas-agent 多处引用，导出名保持不变可以把改动压在
 * 这个文件里，避免牵动一片 UI 代码。
 *
 * 现在真正干活的：
 *   · llama_start / llama_status / llama_stop  → Rust 起 llama-server
 *   · 模型清单由 models.ts 提供（当前选中的那个）
 */

import { invoke } from "@tauri-apps/api/core";
import { currentModelSync } from "./models";
import { noteUsed, setRunning } from "./idle-unload";

/* ==================== 类型 ==================== */

export interface NinferStatus {
  running: boolean;
  ready: boolean;
  pid?: number | null;
  port: number | null;
  engine?: string | null;
  model: string | null;
  baseUrl: string | null;
  logTail: string[];
  /** 距上次请求的秒数（保留字段，llama 后端不用空闲卸载） */
  idleSecs?: number;
  /** 当前生效的配置 */
  config?: StrataConfig;
}

/** 配置结构沿用原来的字段名，UI 的 /配置 菜单不用改 */
export interface StrataConfig {
  context: string;
  kv: string;
  vision: string;
  mtp: boolean;
  idle: number;
}

/** 兼容别名 */
export type NinferConfig = StrataConfig;

/* ==================== 可选项 ==================== */

/** 上下文档位（映射到 llama -c） */
export const CONTEXT_CHOICES = ["16k", "32k", "64k", "128k"] as const;
/** KV 压缩（llama 用 --cache-type-k/v） */
export const KV_CHOICES = ["fp16", "q8_0", "q4_0"] as const;
/** 视觉（llama 需要 mmproj，这里先只保留关闭/CPU） */
export const VISION_CHOICES = ["off", "cpu", "gpu"] as const;
/** 空闲卸载（llama 后端不主动卸载，0 = 常驻） */
export const IDLE_CHOICES = [0, 60, 300, 900] as const;

const STORE_KEY = "mori.llama.config:v1";

const readStr = <T extends string>(raw: unknown, choices: readonly T[], fallback: T): T => {
  const v = String(raw ?? "");
  return (choices as readonly string[]).includes(v) ? (v as T) : fallback;
};

/** 读配置 */
export const readConfig = (): StrataConfig => {
  let raw: Record<string, unknown> = {};
  try {
    raw = JSON.parse(localStorage.getItem(STORE_KEY) ?? "{}") as Record<string, unknown>;
  } catch {
    raw = {};
  }
  const idleRaw = Number(raw.idle);
  return {
    context: readStr(raw.context, CONTEXT_CHOICES, "128k"),
    // 实际启动参数由 buildStartConfig() 固定为 q4_0，读取时也以它为准，
    // 避免旧缓存里的 fp16 让界面显示与实际不符。
    kv: "q4_0",
    vision: readStr(raw.vision, VISION_CHOICES, "off"),
    mtp: raw.mtp === true,
    idle: IDLE_CHOICES.includes(idleRaw as (typeof IDLE_CHOICES)[number]) ? idleRaw : 0,
  };
};

/** 写配置（合并 patch），返回写入后的完整配置 */
export const writeConfig = (patch: Partial<StrataConfig>): StrataConfig => {
  const next = { ...readConfig(), ...patch };
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(next));
  } catch {
    /* 忽略 */
  }
  return next;
};

/* ==================== 显示名 ==================== */

export const describeContext = (value: string): string => value.toUpperCase();

export const describeKv = (value: string): string => {
  switch (value) {
    case "q8_0":
      return "q8_0（省一半）";
    case "q4_0":
      return "q4_0（最省）";
    case "fp16":
    default:
      return "fp16（默认）";
  }
};

export const describeVision = (value: string): string => {
  switch (value) {
    case "gpu":
      return "GPU";
    case "cpu":
      return "CPU";
    case "off":
    default:
      return "关闭";
  }
};

export const describeIdle = (seconds: number): string => {
  if (seconds <= 0) return "常驻";
  if (seconds < 60) return `${seconds} 秒`;
  return `${Math.round(seconds / 60)} 分钟`;
};

/* ==================== 引擎地址 ==================== */

/** llama-server 固定监听这个地址；DSH 的 llama provider 也指向它 */
const ENGINE_BASE = "http://127.0.0.1:8081";
const ENGINE_PORT = 8081;

/** 上下文档位 → token 数 */
const contextTokens = (value: string): number => {
  const m = /^(\d+)k$/i.exec(value);
  if (m) return Number(m[1]) * 1024;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 131072;
};

/* ==================== 状态 ==================== */

interface LlamaStatus {
  running: boolean;
  ready: boolean;
  port: number;
  model: string | null;
  baseUrl: string;
  logTail: string[];
}

const status = async (): Promise<LlamaStatus> => {
  try {
    const s = await invoke<LlamaStatus>("llama_status");
    // 同步给空闲卸载监控：引擎在跑才需要考虑卸载
    setRunning(s.running);
    return s;
  } catch {
    setRunning(false);
    return { running: false, ready: false, port: ENGINE_PORT, model: null, baseUrl: `${ENGINE_BASE}/v1`, logTail: [] };
  }
};

/** 转成 UI 用的状态对象 */
const toNinferStatus = (s: LlamaStatus): NinferStatus => {
  const cfg = readConfig();
  /*
   * KV 显示必须反映「实际启动值」，不能用 localStorage 缓存：
   * buildStartConfig() 把 kvType 硬编码为 q4_0（Rust 侧默认值同样是 q4_0），
   * 而旧缓存里可能存着 fp16，导致界面显示 fp16、实际却是 q4_0。
   * 这里以启动参数为准覆盖显示值。
   */
  return {
    running: s.running,
    ready: s.ready,
    pid: null,
    port: s.port || ENGINE_PORT,
    engine: "llama.cpp",
    model: s.model,
    baseUrl: s.baseUrl || `${ENGINE_BASE}/v1`,
    logTail: s.logTail ?? [],
    idleSecs: 0,
    config: { ...cfg, kv: "q4_0" },
  };
};

/* ==================== 启停 ==================== */

/** 当前选中的模型路径（没有就用第一个可用的） */
function pickModelPath(): string | null {
  const cur = currentModelSync();
  return cur?.path ?? null;
}

/** 按配置组装 llama 启动参数 */
function buildStartConfig(modelPath: string): Record<string, unknown> {
  const cfg = readConfig();
  return {
    modelPath,
    context: contextTokens(cfg.context),
    gpuLayers: 99,
    ncmoe: 12,
    cmoe: false,
    specType: "ngram-simple",
    kvType: "q4_0",
    port: ENGINE_PORT,
    alias: currentModelSync()?.id ?? "local-model",
  };
}

/** 停止 llama-server，释放显存 */
export async function stopNinfer(): Promise<void> {
  try {
    await invoke("llama_stop");
  } catch {
    /* 本来就没在跑 */
  }
}

/** 启动 llama-server（已跑会直接返回状态） */
export async function startNinfer(): Promise<NinferStatus> {
  const modelPath = pickModelPath();
  if (!modelPath) {
    return toNinferStatus({
      running: false,
      ready: false,
      port: ENGINE_PORT,
      model: null,
      baseUrl: `${ENGINE_BASE}/v1`,
      logTail: ["没有可用模型"],
    });
  }
  const cfg = buildStartConfig(modelPath);
  const s = await invoke<LlamaStatus>("llama_start", { cfg });
  return toNinferStatus(s);
}

/** 重启（改配置后用） */
export async function restartNinfer(): Promise<NinferStatus> {
  await stopNinfer();
  await new Promise<void>((r) => window.setTimeout(r, 600));
  return startNinfer();
}

const delay = (ms: number): Promise<void> => new Promise((r) => window.setTimeout(r, ms));

/** 让 ComfyUI 释放缓存（两者共用一块卡，生成前腾地方） */
async function releaseComfyUI(): Promise<void> {
  let base: string | null = null;
  try {
    const mod = await import("./canvas/generation-api");
    base = mod.gatewayBase();
  } catch {
    return;
  }
  if (!base) return;
  try {
    await fetch(`${base}/api/system/free-memory`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    /* 网关没开或释放失败都不阻断 LLM */
  }
}

/**
 * 发消息前调用：确保 llama-server 就绪。
 *
 * 签名沿用原 ensureNinfer(onNote?, timeoutMs?)，调用方不用改。
 * onNote 会把加载过程喂给界面（模型加载要几十秒，不给反馈用户以为卡死）。
 */
export async function ensureNinfer(
  onNote?: (text: string) => void,
  timeoutMs = 300_000,
): Promise<boolean> {
  await releaseComfyUI();

  let current = await status();
  if (current.running && current.ready) {
    onNote?.("模型已就绪");
    noteUsed(); // 记一次「用了 LLM」，重置空闲卸载计时
    return true;
  }

  const modelPath = pickModelPath();
  if (!modelPath) {
    onNote?.("没有找到可用的 .gguf 模型");
    return false;
  }

  onNote?.("启动本地模型…");
  try {
    await invoke("llama_start", { cfg: buildStartConfig(modelPath) });
  } catch (e) {
    onNote?.(`启动失败：${e instanceof Error ? e.message : String(e)}`);
    return false;
  }

  /*
   * 加载中：持续把日志尾行喂给界面。
   * 注意不能一看到 !running 就退出 —— 刚发出启动请求时状态还没置位，
   * 立刻判失败会让「面板打开了但引擎起不来」。给一段宽限期再判定。
   */
  const deadline = Date.now() + timeoutMs;
  const graceMs = 15_000;
  const startedAt = Date.now();
  let lastNote = "";
  let sawRunning = false;

  while (Date.now() < deadline) {
    await delay(1200);
    current = await status();
    if (current.ready) {
      onNote?.("模型已就绪");
      noteUsed(); // 记一次「用了 LLM」，重置空闲卸载计时
      return true;
    }
    if (current.running) {
      sawRunning = true;
    } else if (sawRunning || Date.now() - startedAt > graceMs) {
      if (!sawRunning) {
        try {
          await invoke("llama_start", { cfg: buildStartConfig(modelPath) });
        } catch {
          /* 忽略 */
        }
      } else {
        onNote?.("模型进程已退出");
        return false;
      }
    }
    const tail = current.logTail;
    if (tail.length > 0) {
      const line = tail[tail.length - 1] ?? "";
      if (line && line !== lastNote) {
        lastNote = line;
        onNote?.(line);
      }
    } else if (!lastNote) {
      onNote?.("加载模型中…");
    }
  }
  onNote?.("模型加载超时");
  return false;
}

/** 当前引擎地址（供别处拼 URL） */
export function engineBaseUrl(): string {
  return ENGINE_BASE;
}

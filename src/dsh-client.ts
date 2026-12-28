/**
 * dsh-client.ts — 前端侧的 DSH 接入层
 *
 * 后端 dsh_bridge.rs 已经把 DSH 运行时以 stdio JSON-RPC 跑起来了，
 * 暴露了一组 Tauri command：
 *   dsh_start()   启动运行时，返回 { running, pid, runtimeDir, cursor, stderrTail }
 *   dsh_request() 发一条 JSON-RPC 请求，返回后端分配的 id
 *   dsh_notify()  发一条 JSON-RPC 通知
 *   dsh_poll()    按 cursor 拉取一批待处理帧（响应 / 通知都在这里）
 *   dsh_respond() 应答服务端发起的请求（approval/request、user-questions/request）
 *   dsh_status() 查运行时状态
 *   dsh_stop()    关闭运行时
 *
 * 本模块负责：
 *   1. 初始化运行时（initialize：provider / model / cwd）
 *   2. 维护轮询循环，把 session.event / session.status / approval 事件分发给回调
 *   3. 发消息（session/prompt）并收集增量回复
 *
 * 协议方法名取自 dsh-sdk-jsonrpc-server：
 *   initialize / session.prompt / session.query / session.resume / session.wait
 *   working-directory.set / shutdown
 * 通知：session.event / session.status / approval.request / user-questions.request
 */

import { invoke } from "@tauri-apps/api/core";
import { getActivePresetId, buildPresetPreamble } from "./presets";
import { loadWorkspace } from "./workspace-store";
import { buildToolProtocol } from "./agent-protocol";
import {
  buildThinkDirective,
  currentReasoningEffort,
  readThinkLevel,
} from "./think-level";
import { currentModelSync } from "./models";
import { getAgentModel } from "./agent-model";



/** 模型调用统计 */
export interface ModelStats {
  /** 当前轮数 */
  turn: number;
  /** 本轮内的步数（工具调用/回合推进） */
  step?: number;
  /** 本轮输入 token */
  inputTokens: number;
  /** 本轮输出 token */
  outputTokens: number;
  /** 累计 token */
  totalTokens: number;
  /** 上下文窗口大小 */
  contextWindow: number;
  /** 命中前缀缓存的输入 token */
  cacheReadTokens?: number;
  /** 未命中缓存的输入 token */
  uncachedInputTokens?: number;
  /** 透过速率 tokens/s（若有） */
  tokensPerSecond?: number;
}

/** 工具调用信息（来自 tool/call） */
export interface ToolCallInfo {
  name: string;
  /** 原始参数（JSON 字符串已解析） */
  args: unknown;
  /** 一行摘要 */
  summary: string;
  callId: string;
}

/** 工具结果（来自 tool/result） */
export interface ToolResultInfo {
  callId: string;
  ok: boolean;
  /** 完整输出文本 */
  output: string;
}

/** 轨迹条目 */
export interface TraceEntry {
  type: string;
  /** 发生时间戳 */
  at: number;
  /** 展示用摘要 */
  label: string;
  /** 原始数据（可展开查看） */
  raw: unknown;
}

export interface DshStatus {
  running: boolean;
  pid: number | null;
  runtimeDir: string | null;
  cursor: number;
  stderrTail: string[];
}

export interface DshPollResult {
  frames: unknown[];
  cursor: number;
}

export interface DshEvent {
  type: string;
  [key: string]: unknown;
}

export interface DshCallbacks {
  /** 文本增量 */
  onText?: (delta: string, full: string) => void;
  /** 回合结束 */
  onDone?: (status: string) => void;
  /** 状态变化 */
  onStatus?: (status: string) => void;
  /** 需要审批 */
  onApproval?: (id: unknown, params: unknown) => void;
  /** 需要用户回答问题 */
  onQuestion?: (id: unknown, params: unknown) => void;
  /** 任意事件（调试用） */
  onEvent?: (event: DshEvent) => void;
  /** 模型请求工具（如 ask_user_question） */
  onToolCall?: (name: string, args: unknown) => void;
  /** 工具调用开始（带完整参数与可读摘要） */
  onToolStart?: (call: ToolCallInfo) => void;
  /** 工具调用结束（带完整输出） */
  onToolEnd?: (result: ToolResultInfo) => void;
  /** 思考 / 步骤进度（step 从 1 开始） */
  onStep?: (text: string, step: number, turn: number) => void;
  /** 轨迹：任意 session 事件，供「轨迹」标签页展示 */
  onTrace?: (entry: TraceEntry) => void;
  /** 模型统计：轮数 / token / 上下文 */
  onStats?: (stats: ModelStats) => void;
  /** 回合错误 */
  onError?: (message: string) => void;
}

/** 当前会话累积的文本 */
let sessionText = "";
let sessionId: string | null = null;

/**
 * 当前会话已注入过哪个模式（预设）的说明。
 * 用于避免每轮都重复拼接，并在切换模式后重新注入一次。
 */
let injectedPresetId: string | null = null;

/** 上次注入过的思考档位；切档后下一条消息会重新注入 */
let injectedThinkLevel: string | null = null;
let pollTimer: number | null = null;
let pollCursor = 0;
let callbacks: DshCallbacks = {};
/**
 * 旁路会话路由：sessionId -> 专属回调。
 * 侧栏 Agent 等独立对话注册到这里，事件按 params.sessionId 分发，
 * 不干扰主对话页的全局 callbacks。
 */
const sessionRouters = new Map<string, DshCallbacks>();
const sessionTexts = new Map<string, string>();

/** 注册一个旁路会话的回调。取消时传 null。 */
export function setSessionRouter(id: string, cb: DshCallbacks | null): void {
  if (cb) sessionRouters.set(id, cb);
  else {
    sessionRouters.delete(id);
    sessionTexts.delete(id);
  }
}
/** id -> { method, params }，用于把响应关联回请求 */
const pending = new Map<
  number,
  { method: string; params: Record<string, unknown>; resolve?: (v: unknown) => void; reject?: (e: Error) => void }
>();

/** 等待某个 id 的响应到达 */
function waitResponse(id: number, timeoutMs = 15000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const entry = pending.get(id);
    if (!entry) {
      reject(new Error("请求未登记"));
      return;
    }
    entry.resolve = resolve;
    entry.reject = reject;
    setTimeout(() => {
      const e = pending.get(id);
      if (e && e.resolve) {
        pending.delete(id);
        reject(new Error("等待响应超时"));
      }
    }, timeoutMs);
  });
}

function log(...args: unknown[]) {
  console.log("[dsh]", ...args);
}

/**
 * 从 session.event 载荷里抽出助手文本。
 *
 * 实测的帧结构（dsh-sdk-jsonrpc-server 原样透传）：
 *   { method: "session.event",
 *     params: { sessionId, event: { type, seq, time, data } } }
 *
 * 帮助手文本在 assistant/message 的 data.contentBlocks[] 里，
 * 可能是 { type: "text", text } 或 { type: "text", content: string }。
 */
/**
 * Tauri IPC 在 Windows 上会把非 ASCII 字符按 ANSI 转换，中文会变成一串 "?"。
 * 所以走 IPC 的文本一律先在前端编成 base64，Rust 侧再解码回 UTF-8。
 */
function b64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}


/** 会进入「轨迹」页的事件类型。 */
/** 从 request/context 记下的上下文窗口 */
let statsContextWindow = 0;

const TRACE_TYPES = new Set([
  "turn/start",
  "turn/end",
  "step/start",
  "step/end",
  "tool/call",
  "tool/result",
  "assistant/message",
  "session/title",
]);

/** 给轨迹条目生成一行标签。 */
function traceLabel(type: string, ev: Record<string, unknown>): string {
  const d = (ev.data ?? {}) as Record<string, unknown>;
  switch (type) {
    case "turn/start":
      return `回合 ${d.turn ?? 1} 开始`;
    case "turn/end":
      return `回合 ${d.turn ?? 1} 结束`;
    case "step/start":
      return `步骤 ${d.step ?? 1} 开始`;
    case "step/end":
      return `步骤 ${d.step ?? 1} 结束`;
    case "tool/call":
      return `调用 ${d.name ?? "?"}`;
    case "tool/result":
      return (d.message as { isError?: boolean } | undefined)?.isError
        ? "工具失败"
        : "工具完成";
    case "assistant/message":
      return "模型输出";
    case "session/title":
      return `会话标题：${d.title ?? ""}`;
    default:
      return type;
  }
}

/**
 * 把工具参数压成一行可读摘要，用于卡片标题。
 * 不做完整展开，避免内容过长撑破布局。
 */
function summarizeToolArgs(name: string, args: unknown): string {
  const rec = (args ?? {}) as Record<string, unknown>;
  const pick =
    rec.path ?? rec.file ?? rec.filePath ?? rec.command ?? rec.query ?? rec.objective ?? rec.text;
  let text = typeof pick === "string" ? pick : "";
  if (!text) {
    try {
      text = JSON.stringify(rec);
    } catch {
      text = "";
    }
  }
  text = text.replace(/\s+/g, " ").trim();
  if (text.length > 64) text = text.slice(0, 64) + "\u2026";
  return text || name;
}

function blocksToText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  const out: string[] = [];
  for (const b of blocks) {
    if (!b || typeof b !== "object") continue;
    const rec = b as { type?: string; text?: string; content?: unknown };
    // 只取正式回复；reasoning 是模型的思考过程，不该当正文显示
    if (rec.type !== "text") continue;
    if (typeof rec.text === "string") out.push(rec.text);
    else if (typeof rec.content === "string") out.push(rec.content);
  }
  return out.join("");
}

/** 思考内容（单独拿，供「思考中」提示用，不混进正文） */
function blocksToReasoning(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  const out: string[] = [];
  for (const b of blocks) {
    if (!b || typeof b !== "object") continue;
    const rec = b as { type?: string; text?: string; content?: unknown };
    if (rec.type !== "reasoning") continue;
    if (typeof rec.text === "string") out.push(rec.text);
    else if (typeof rec.content === "string") out.push(rec.content);
  }
  return out.join("");
}

/**
 * 从 assistant/message 的 content[] 里提取工具调用。
 * 实测形态：{ type: "tool-call", name, id, arguments: "<json string>" }
 */
function blocksToToolCalls(blocks: unknown): {
  id: string;
  name: string;
  args: unknown;
}[] {
  if (!Array.isArray(blocks)) return [];
  const out: { id: string; name: string; args: unknown }[] = [];
  for (const b of blocks) {
    if (!b || typeof b !== "object") continue;
    const rec = b as {
      type?: string;
      name?: string;
      id?: string;
      arguments?: unknown;
      args?: unknown;
    };
    if (rec.type !== "tool-call" || !rec.name) continue;
    let parsed: unknown = rec.arguments ?? rec.args;
    if (typeof parsed === "string") {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        /* 保留原文本 */
      }
    }
    out.push({ id: rec.id ?? "", name: rec.name, args: parsed });
  }
  return out;
}

function extractText(payload: Record<string, unknown>): string {
  const direct = payload.text ?? payload.delta;
  if (typeof direct === "string") return direct;

  const data = payload.data;
  if (!data || typeof data !== "object") {
    return blocksToText(payload.contentBlocks);
  }
  const d = data as Record<string, unknown>;

  const dBlocks = blocksToText(d.contentBlocks);
  if (dBlocks) return dBlocks;

  // 实测结构: data.message.content[{ type: "text", text }]
  const msg = d.message as Record<string, unknown> | undefined;
  if (msg && typeof msg === "object") {
    const mText = blocksToText(msg.content);
    if (mText) return mText;
    const mBlocks = blocksToText(msg.contentBlocks);
    if (mBlocks) return mBlocks;
    if (typeof msg.text === "string") return msg.text;
    /*
     * 兜底：这一条只有 reasoning 没有正文（模型还在思考、或只想了没答）。
     * 拿出来当「思考中」显示，总比面板一片空白好。
     */
    const mThink = blocksToReasoning(msg.content);
    if (mThink) return mThink;
    const mThinkBlocks = blocksToReasoning(msg.contentBlocks);
    if (mThinkBlocks) return mThinkBlocks;
  }

  if (typeof d.text === "string") return d.text;
  if (typeof d.content === "string") return d.content;
  return blocksToText(payload.contentBlocks);
}

/** 处理一批帧：分派通知、匹配响应 */
function handleFrames(frames: unknown[]) {
  for (const raw of frames) {
    if (!raw || typeof raw !== "object") continue;
    const frame = raw as {
      id?: number | string;
      method?: string;
      params?: Record<string, unknown>;
      result?: unknown;
      error?: unknown;
      __raw?: string;
    };

    if (frame.__raw) {
      log("raw", frame.__raw);
      continue;
    }

    // 响应
    if (frame.id !== undefined && frame.method === undefined) {
      const id = Number(frame.id);
      const entry = pending.get(id);
      if (entry) {
        pending.delete(id);
        const failed = !!frame.error;
        log(
          "response",
          id,
          entry.method,
          failed ? "ERROR" : "ok",
          failed ? JSON.stringify(frame.error).slice(0, 200) : "",
        );
        const resolver = entry.resolve;
        const rejecter = entry.reject;
        if (resolver) {
          if (failed) {
            const msg = (frame.error as { message?: string } | undefined)?.message ?? "DSH 请求失败";
            rejecter?.(new Error(msg));
          } else {
            resolver(frame.result);
          }
        }
      }
      continue;
    }

    // 通知 / 服务端请求
    const method = frame.method;
    if (!method) continue;
    const params = (frame.params ?? {}) as Record<string, unknown>;
    const evType =
      method === "session.event"
        ? String(((params.event ?? params) as Record<string, unknown>).type ?? "")
        : "";
    log(
      "event",
      method,
      evType,
      "sid=" + String(params.sessionId ?? (params as { event?: { sessionId?: string } }).event?.sessionId ?? "-"),
      "routed=" + (sessionRouters.has(String(params.sessionId ?? "")) ? "yes" : "no"),
    );

    switch (method) {
      case "session.event": {
        // 事件在 params.event 里；params.sessionId 标识是哪个会话
        const inner = (params.event ?? params) as Record<string, unknown>;
        const ev = inner as unknown as DshEvent;
        const sid = String(params.sessionId ?? "");
        const router = sid ? sessionRouters.get(sid) : undefined;
        const target = router ?? callbacks;
        target.onEvent?.(ev);
        const type = String(ev.type ?? "");
        // 只收助手回复：system/message、user/message 等事件同样带 content[].text，
        // 若不过滤，面板会被系统提示词污染。
        if (type === "assistant/message") {
          const text = extractText(inner);
          if (text) {
            if (router) {
              const acc = (sessionTexts.get(sid) ?? "") + text;
              sessionTexts.set(sid, acc);
              router.onText?.(text, acc);
            } else {
              sessionText += text;
              callbacks.onText?.(text, sessionText);
            }
          }          // 提取 usage（inputTokens / outputTokens / totalTokens / 缓存明细）
          const d = (inner.data ?? {}) as {
            usage?: {
              inputTokens?: number;
              outputTokens?: number;
              totalTokens?: number;
              cacheReadTokens?: number;
              uncachedInputTokens?: number;
            };
          };
          if (d.usage) {
            target.onStats?.({
              turn: 0,
              inputTokens: d.usage.inputTokens ?? 0,
              outputTokens: d.usage.outputTokens ?? 0,
              totalTokens: d.usage.totalTokens ?? 0,
              contextWindow: statsContextWindow,
              cacheReadTokens: d.usage.cacheReadTokens ?? 0,
              uncachedInputTokens: d.usage.uncachedInputTokens ?? 0,
            });
          }
        }

        // request/context 里拿上下文窗口
        if (type === "request/context") {
          const d = (inner.data ?? {}) as { contextWindow?: number };
          if (d.contextWindow) statsContextWindow = d.contextWindow;
        }

        // 回合统计（若有 turn/end usage）
        if (type === "turn/end") {
          const d = (inner.data ?? {}) as {
            turn?: number;
            usage?: {
              inputTokens?: number;
              outputTokens?: number;
              totalTokens?: number;
              cacheReadTokens?: number;
              uncachedInputTokens?: number;
            };
          };
          if (d.usage || d.turn) {
            target.onStats?.({
              turn: d.turn ?? 0,
              inputTokens: d.usage?.inputTokens ?? 0,
              outputTokens: d.usage?.outputTokens ?? 0,
              totalTokens: d.usage?.totalTokens ?? 0,
              contextWindow: statsContextWindow,
              cacheReadTokens: d.usage?.cacheReadTokens ?? 0,
              uncachedInputTokens: d.usage?.uncachedInputTokens ?? 0,
            });
          }
        }
        // assistant/message 里的工具调用（部分形态会从这里出）
        if (type === "assistant/message") {
          const data = inner.data as { message?: { content?: unknown } } | undefined;
          for (const call of blocksToToolCalls(data?.message?.content)) {
            target.onToolCall?.(call.name, call.args);
          }
        }

        // tool/call：完整参数在 data.arguments（JSON 字符串）
        if (type === "tool/call") {
          const d = (inner.data ?? {}) as {
            name?: string;
            arguments?: string;
            callId?: string;
          };
          let args: unknown = d.arguments ?? {};
          if (typeof args === "string") {
            try {
              args = JSON.parse(args);
            } catch {
              /* 保留原文本 */
            }
          }
          const name = d.name ?? "";
          target.onToolStart?.({
            name,
            args,
            summary: summarizeToolArgs(name, args),
            callId: d.callId ?? "",
          });
        }

        // tool/result：完整输出在 data.message.content[].text
        if (type === "tool/result") {
          const d = (inner.data ?? {}) as {
            message?: { content?: unknown; isError?: boolean };
            toolCallId?: string;
            callId?: string;
            error?: string;
          };
          const output = blocksToText(d.message?.content) || d.error || "";
          target.onToolEnd?.({
            /*
             * DSH 的 tool/result 事件 data 里只有 message/meta/step/turn，
             * 没有 toolCallId 也没有 callId（实测 keys 就是这四个）。
             * 取不到时留空字符串，由渲染层按「最近未完成的卡片」兜底匹配，
             * 否则圆点永远停在执行中，卡片也永远不标记完成。
             */
            callId: d.toolCallId ?? d.callId ?? "",
            ok: !d.message?.isError && !d.error,
            output,
          });
        }

        // 步骤进度
        if (type === "step/start") {
          const d = (inner.data ?? {}) as { step?: number; turn?: number };
          target.onStep?.("思考中", d.step ?? 1, d.turn ?? 1);
        } else if (type === "step/end") {
          target.onStep?.("", 0, 0);
        }

        // 轨迹：把关键事件都推给「轨迹」页
        if (TRACE_TYPES.has(type)) {
          target.onTrace?.({
            type,
            at: Number((inner as { time?: number }).time ?? Date.now()),
            label: traceLabel(type, inner),
            raw: inner,
          });
        }
        if (type === "turn/end") {
          const reason = (inner.data as { reason?: { kind?: string; error?: { message?: string } } } | undefined)?.reason;
          const status = reason?.kind === "error" ? "error" : "completed";
          const message = reason?.error?.message;
          target.onDone?.(status);
          if (status === "error" && message) target.onError?.(message);
        }
        break;
      }
      case "session.status": {
        const status = String(params.status ?? "");
        callbacks.onStatus?.(status);
        break;
      }
      case "approval/request": {
        callbacks.onApproval?.(frame.id, params);
        break;
      }
      case "user-questions/request": {
        callbacks.onQuestion?.(frame.id, params);
        break;
      }
      default:
        break;
    }
  }
}

/** 启动轮询循环（唯一的一条） */
function ensurePolling() {
  if (pollTimer !== null) return;
  const tick = async () => {
    try {
      const res = await invoke<DshPollResult>("dsh_poll", { cursor: pollCursor });
      pollCursor = res.cursor;
      if (res.frames.length) handleFrames(res.frames);
    } catch (err) {
      log("poll error", err);
    }
    pollTimer = window.setTimeout(tick, 120);
  };
  pollTimer = window.setTimeout(tick, 120);
}

/** 停止轮询 */
export function stopDshPolling() {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
}

/**
 * 内置 Agent 默认走商汤 SenseNova（用户 2026-12-13 要求）。
 * 本机 llama.cpp 仍保留在 profile 里（llama provider），但 Agent 对话默认不用它；
 * 「优化提示词」等本地功能仍直接 fetch llama-server，不受这里影响。
 */
const AGENT_PROVIDER = "sensenova";
const LOCAL_PROVIDER = "llama";
const LOCAL_MODEL = "minicpm5-15b";

/** Agent 当前选中的模型（商汤菜单里选的，存 localStorage） */
function currentAgentModelId(): string {
  return getAgentModel();
}

/** 当前选中的本地模型 id（与 sdk profile 里声明的一致） */
function currentLocalModelId(): string {
  return currentModelSync()?.id ?? LOCAL_MODEL;
}

/**
 * 初始化 DSH 运行时。
 * @param provider 模型提供方，默认本机 llama.cpp（llama）
 * @param model    模型名，默认 bonsai2.5-t5-mtp-q4
 * @param cwd      工作目录
 */
export async function initDsh(options?: {
  provider?: string;
  model?: string;
  cwd?: string;
  callbacks?: DshCallbacks;
}): Promise<DshStatus> {
  if (options?.callbacks) callbacks = options.callbacks;

  /*
   * 运行时只初始化一次。
   * 之前每次调用都发一遍 initialize，会与并发的另一次 initialize 抢同一个
   * SDK server（报 "SDK server is not initialized"），而且覆盖全局 callbacks。
   * 侧栏 Agent 与主对话页都会调它，必须复用同一个 Promise。
   */
  if (initPromise) {
    await initPromise;
    return initStatus;
  }
  initPromise = doInitDsh(options);
  try {
    initStatus = await initPromise;
    return initStatus;
  } finally {
    initPromise = null;
  }
}

/** 初始化中的 Promise（复用，避免并发重复 initialize） */
let initPromise: Promise<DshStatus> | null = null;
let initStatus: DshStatus = { running: false, pid: null, runtimeDir: null, cursor: 0, stderrTail: [] };

async function doInitDsh(options?: {
  provider?: string;
  model?: string;
  cwd?: string;
  callbacks?: DshCallbacks;
}): Promise<DshStatus> {

  /*
   * 启动运行时时把工作区与权限模式传过去：
   * · workspace 会成为 DSH 进程的 cwd，也就是沙箱根；
   * · permission 对应界面上的「请求批准 / 完全放行」。
   */
  const ws = options?.cwd ?? loadWorkspace().current;
  let permission = "ask";
  try {
    permission = localStorage.getItem("mori:approval-policy:v1") ?? "ask";
  } catch {
    /* 忽略 */
  }
  const status = await invoke<DshStatus>("dsh_start", { workspace: ws, permission });
  if (!status.running) throw new Error("DSH 运行时未能启动");

  ensurePolling();
  /*
   * reasoningEffort 是真实生效的开关：
   * profile 里已为模型声明 reasoningEfforts，
   * 这里传对应档位后，引擎会收到 reasoning_effort。
   * 智能档（effort 为空）不传，用引擎默认。
   */
  const effort = currentReasoningEffort();
  const initParams: Record<string, unknown> = {
    // 内置 Agent 默认走商汤 SenseNova（profile 里声明了 sensenova provider）
    provider: options?.provider ?? AGENT_PROVIDER,
    // 跟随 Agent 模型菜单里选的那个（未选时用商汤默认模型）
    model: options?.model ?? currentAgentModelId(),
    cwd: ws,
    approvalRequests: true,
  };
  if (effort) initParams.reasoningEffort = effort;

  const id = await invoke<number>("dsh_request", {
    method: "initialize",
    params: initParams,
  });
  // 先登记再等待：waitResponse 依赖 pending 里的回调槽位
  pending.set(id, { method: "initialize", params: {} });
  // 等 initialize 响应到达：服务器在 initialize 完成前会拒绝 session/prompt
  await waitResponse(id);
  return status;
}

/** 每个旁路会话各自的注入状态：避免与主会话互相干扰 */
const sideInjected = new Map<string, { preset: string | null; think: string | null }>();

/**
 * 以指定 sessionId 发送一条消息（旁路会话，如侧栏 Agent）。
 * 不改动主会话的 sessionId / sessionText；事件由 setSessionRouter 注册的回调接收。
 * 与主会话一样注入模式说明 + 画布工具协议，因此 Agent 能操控画布。
 */
export async function sendDshPromptAs(id: string, text: string): Promise<string> {
  if (!sessionTexts.has(id)) sessionTexts.set(id, "");

  const injected = sideInjected.get(id) ?? { preset: null, think: null };
  const think = readThinkLevel();
  if (think !== injected.think) {
    text = buildThinkDirective(think) + text;
    injected.think = think;
  }
  const activePreset = getActivePresetId();
  if (activePreset !== injected.preset) {
    text = buildPresetPreamble(activePreset)
      + buildToolProtocol(loadWorkspace().current)
      + text;
    injected.preset = activePreset;
  }
  sideInjected.set(id, injected);

  const rid = await invoke<number>("dsh_prompt", {
    sessionId: id,
    textB64: b64(text),
  });
  pending.set(rid, { method: "session/prompt", params: {} });
  return id;
}

/** 旁路会话切换/结束时清掉注入状态 */
export function resetSideSession(id: string): void {
  sideInjected.delete(id);
}

/** 发送一条消息，返回 sessionId */
export async function sendDshPrompt(text: string): Promise<string> {
  if (!sessionId) {
    // 新会话：用一个稳定的本地 id
    sessionId = `mori-${Date.now().toString(36)}`;
  }
  sessionText = "";

  /*
   * 注入当前模式（预设）的 instructions。
   * sdk profile 没有「切换预设」的 RPC，所以由 MORI 把所选模式的行为指引
   * 拼在用户输入前面。同一个模式只注入一次，切换模式后会重新注入新模式的。
   */
  // 思考档位变化：当场生效（不需要重启运行时）
  const think = readThinkLevel();
  if (think !== injectedThinkLevel) {
    text = buildThinkDirective(think) + text;
    injectedThinkLevel = think;
  }

  const activePreset = getActivePresetId();
  if (activePreset !== injectedPresetId) {
    const preamble = buildPresetPreamble(activePreset);
    // 同时告知工具协议（源码可直接改、画布走文件桥）
    const protocol = buildToolProtocol(loadWorkspace().current);
    text = preamble + protocol + text;
    injectedPresetId = activePreset;
  }

  // 走 dsh_prompt：Rust 侧解码 base64 后再发给运行时，避免中文被 ANSI 转换
  const id = await invoke<number>("dsh_prompt", {
    sessionId,
    textB64: b64(text),
  });
  pending.set(id, { method: "session/prompt", params: {} });
  return sessionId;
}

/** 读取当前累积文本 */
export function getDshText(): string {
  return sessionText;
}

/** 应答审批请求 */
export async function respondDshApproval(
  id: unknown,
  allowed: boolean,
): Promise<void> {
  await invoke("dsh_respond", {
    id,
    result: { outcome: allowed ? "allowed-once" : "rejected" },
    error: null,
  });
}

/** 切换会话时重置，使下一次发送重新注入当前模式说明 */
export function resetPresetInjection(): void {
  injectedPresetId = null;
  injectedThinkLevel = null;
}

/** 关闭运行时 */
export async function stopDsh(): Promise<void> {
  resetPresetInjection();
  stopDshPolling();
  try {
    await invoke("dsh_stop");
  } catch {
    /* ignore */
  }
}

/** 查询状态 */
export async function getDshStatus(): Promise<DshStatus> {
  return invoke<DshStatus>("dsh_status");
}

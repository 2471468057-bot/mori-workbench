/**
 * canvas-agent.ts — 画布侧栏 Agent 对话（3/7 宽）
 *
 * 顶部 Agent 按钮 → 侧栏从 1/9 扩到 3/7 → 对话面板淡入。
 * 对话 UI 与主对话页对齐：思考中指示、可展开工具卡片、tokens/速度统计、流式光标。
 *
 * Agent 走独立 DSH 会话（sendDshPromptAs + setSessionRouter），
 * sendDshPromptAs 注入画布工具协议（buildToolProtocol），故能操控画布。
 */

import {
  initDsh,
  sendDshPromptAs,
  setSessionRouter,
  type DshCallbacks,
  type ModelStats,
  type ToolCallInfo,
  type ToolResultInfo,
} from "./dsh-client";
import { invoke } from "@tauri-apps/api/core";
import { renderMarkdown } from "./markdown-lite";
import { getThinkLevel, writeThinkLevel, THINK_LEVELS, readThinkLevel } from "./think-level";
import { currentModelSync } from "./models";
import { getAgentModel, setAgentModel, listAgentModels } from "./agent-model";
import {
  restartNinfer,
  describeContext,
  describeKv,
  describeVision,
  describeIdle,
  readConfig,
  type NinferStatus,
} from "./ninfer-config";
import {
  createSession,
  appendMessage as storeAppend,
  updateLastMessage,
  loadSessions,
  getSession,
  deleteSession,
  renameSession,
  type ChatSession,
} from "./chat-store";

/** Agent 会话在 chat-store 里的标题前缀，用于筛选 */
const PREFIX = "mori-canvas-agent";

let inited = false;
let busy = false;
/** 当前对话（chat-store 的会话 id；null = 还没建立） */
let currentId: string | null = null;
/** 正在流式输出的助手消息元素 */
let currentAgentEl: HTMLElement | null = null;
let lastAgentText = "";
/** 最近一次发出的文本（会话冲突时自动重发） */
let lastSentText = "";
/** 工具卡片：callId → 卡片元素 */
const toolCards = new Map<string, { card: HTMLElement; detail: HTMLElement; dot: HTMLElement }>();
/** 最近一次模型统计（用于状态条右侧显示） */
let lastStats: ModelStats | null = null;

/**
 * chat-store 会话 id → DSH 会话 id。
 *
 * DSH 不允许重复使用已存在的 sessionId（报 "session ... already exists"），
 * 但同一个对话里连续发消息必须复用同一个 DSH 会话，否则上下文断了。
 * 所以第一次发送时生成唯一 id，之后按 storeId 复用。
 */
const dshSessionIds = new Map<string, string>();

function dshSessionIdFor(storeId: string): string {
  const existing = dshSessionIds.get(storeId);
  if (existing) return existing;
  const fresh = `mori-agent-${storeId.replace(/[^a-zA-Z0-9_-]/g, "-")}-${Date.now().toString(36)}`;
  dshSessionIds.set(storeId, fresh);
  return fresh;
}

const $ = (id: string): HTMLElement | null => document.getElementById(id);

/* ==================== 显隐 ==================== */

export function isCanvasAgentOpen(): boolean {
  return document.body.classList.contains("canvas-agent-open");
}

export async function openCanvasAgent(): Promise<void> {
  if (isCanvasAgentOpen()) return;
  document.body.classList.add("canvas-agent-open");
  $("mori-sidebar")?.classList.add("is-open");
  $("mori-window")?.classList.add("sidebar-open");
  const panel = $("mori-canvas-agent");
  panel?.classList.remove("is-hidden");
  if (panel) {
    panel.style.animation = "none";
    void panel.offsetWidth;
    panel.style.animation = "";
  }
  refreshToolLabels();
  renderHistory();
  restoreLatest();
  bindTools();
  /*
   * Agent 已改走商汤 SenseNova 云端 API（2026-12-13），
   * 打开面板不再需要预加载本地模型列表 / 拉起本机引擎。
   * 这里只显示引擎状态（供参考），不主动加载。
   */
  renderEngineStatus(await readEngineStatus());
  startEnginePolling();
  await ensureSession();
  ($("mori-ca-prompt") as HTMLTextAreaElement | null)?.focus();
}

export function closeCanvasAgent(): void {
  document.body.classList.remove("canvas-agent-open");
  $("mori-canvas-agent")?.classList.add("is-hidden");
  stopEnginePolling();
  hideStatus();
}

/* ==================== 对话记录 ==================== */

/**
 * 通知主页/侧栏刷新对话列表。
 *
 * 画布 Agent 和主页 Agent 共用同一份 localStorage（mori:chats:v1），
 * 但主页的历史列表只在启动和侧栏展开时重绘。画布这边增删会话后
 * 广播这个事件，主页收到就立刻重绘，两边的记录才能对得上。
 */
function broadcastChatsChanged(): void {
  window.dispatchEvent(new CustomEvent("mori:chats-changed"));
}

function agentSessions(): ChatSession[] {
  return loadSessions()
    .filter((s) => s.title.includes(PREFIX))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

function renderHistory(): void {
  const list = $("mori-ca-history-list");
  if (!list) return;
  list.textContent = "";
  const sessions = agentSessions();
  if (sessions.length === 0) {
    const empty = document.createElement("span");
    empty.className = "mori-ca-history-empty";
    empty.textContent = "暂无记录";
    list.appendChild(empty);
    return;
  }
  sessions.slice(0, 3).forEach((s, i) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "mori-ca-history-chip" + (s.id === currentId ? " is-active" : "");
    // 标题去掉前缀，只显示时间与摘要
    chip.textContent = s.title.replace(`${PREFIX} · `, "");
    chip.title = s.title;
    chip.style.animationDelay = `${i * 0.03}s`;
    chip.addEventListener("click", () => void switchSession(s.id));
    const del = document.createElement("span");
    del.className = "mori-ca-history-del";
    del.textContent = "×";
    del.title = "删除这条对话";
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      deleteSession(s.id);
      broadcastChatsChanged();
      if (currentId === s.id) {
        currentId = null;
        clearMessages();
      }
      renderHistory();
    });
    chip.appendChild(del);
    list.appendChild(chip);
  });

  /*
   * 面板要窄，对话记录只留最近 3 条，多的收进一个「更多」。
   * 不把列表做成横向滚动——滚轮和拖动都很难用，点一下看全更好找。
   */
  if (sessions.length > 3) {
    const more = document.createElement("button");
    more.type = "button";
    more.className = "mori-ca-history-more";
    more.textContent = `+${sessions.length - 3}`;
    more.title = "查看更多对话";
    more.addEventListener("click", (e) => {
      e.stopPropagation();
      showHistoryMenu(more, sessions);
    });
    list.appendChild(more);
  }
}

/** 展开全部对话记录的小浮层 */
function showHistoryMenu(anchor: HTMLElement, sessions: ReturnType<typeof agentSessions>): void {
  document.querySelector(".mori-ca-history-menu")?.remove();
  const menu = document.createElement("div");
  menu.className = "mori-ca-history-menu";
  for (const s of sessions) {
    const row = document.createElement("div");
    row.className = "mori-ca-history-menu-row" + (s.id === currentId ? " is-active" : "");
    const label = document.createElement("button");
    label.type = "button";
    label.className = "mori-ca-history-menu-open";
    label.textContent = s.title.replace(`${PREFIX} · `, "");
    label.title = s.title;
    label.addEventListener("click", () => {
      menu.remove();
      void switchSession(s.id);
    });
    const del = document.createElement("button");
    del.type = "button";
    del.className = "mori-ca-history-menu-del";
    del.textContent = "×";
    del.title = "删除这条对话";
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      deleteSession(s.id);
      broadcastChatsChanged();
      if (currentId === s.id) {
        currentId = null;
        clearMessages();
      }
      menu.remove();
      renderHistory();
    });
    row.appendChild(label);
    row.appendChild(del);
    menu.appendChild(row);
  }
  const rect = anchor.getBoundingClientRect();
  menu.style.position = "fixed";
  menu.style.left = `${rect.left}px`;
  menu.style.top = `${rect.bottom + 4}px`;
  menu.style.zIndex = "60";
  document.body.appendChild(menu);
  const close = (ev: MouseEvent) => {
    if (!menu.contains(ev.target as Node)) {
      menu.remove();
      document.removeEventListener("mousedown", close);
    }
  };
  window.setTimeout(() => document.addEventListener("mousedown", close), 0);
}

function clearMessages(): void {
  const box = $("mori-ca-messages");
  if (box) box.textContent = "";
  toolCards.clear();
  currentAgentEl = null;
  hideStatus();
}

/** 把历史会话的消息渲染出来 */
function loadMessages(id: string): void {
  clearMessages();
  const s = getSession(id);
  if (!s) return;
  for (const m of s.messages) {
    if (m.role === "user") appendUser(m.text);
    else if (m.role === "assistant" && m.text.trim()) appendAgentStatic(m.text);
  }
  scrollBottom();
}

function restoreLatest(): void {
  const sessions = agentSessions();
  if (sessions.length === 0) {
    currentId = null;
    clearMessages();
    renderHistory();
    return;
  }
  void switchSession(sessions[0].id);
}

async function switchSession(id: string): Promise<void> {
  if (busy) return;
  currentId = id;
  loadMessages(id);
  renderHistory();
  const dshId = dshSessionIdFor(id);
  setSessionRouter(dshId, agentCallbacks());
  await ensureSession();
}

function newSession(): void {
  /*
   * 不再因为 busy 就无视点击：任务卡住时（比如出图挂了、模型报错），
   * 用户最想做的就是开新会话重来，挡着不给开反而更难受。
   * 这里改成允许强制新开，同时把上一轮的等待标记清掉并解绑回调，
   * 免得旧回合迟到的消息串到新会话里。
   */
  currentId = null;
  busy = false;
  stopEnginePolling();
  clearMessages();
  closeToolGroup();
  renderHistory();
  ($("mori-ca-prompt") as HTMLTextAreaElement | null)?.focus();
}

/* ==================== 工具行标签 ==================== */

function refreshToolLabels(): void {
  const model = $("mori-ca-model");
  // Agent 现在走商汤 SenseNova，标签显示当前选中的云端模型
  if (model) model.textContent = getAgentModel();
  const thinkBtn = document.querySelector<HTMLElement>(".mori-ca-tool[title='思考等级']");
  if (thinkBtn) {
    const caret = thinkBtn.querySelector("svg");
    thinkBtn.textContent = getThinkLevel(readThinkLevel()).label;
    if (caret) thinkBtn.appendChild(caret);
  }
}

/* ==================== 消息渲染 ==================== */

function scrollBottom(): void {
  const box = $("mori-ca-messages");
  if (box) box.scrollTop = box.scrollHeight;
}

function appendUser(text: string): void {
  const box = $("mori-ca-messages");
  if (!box) return;
  const el = document.createElement("div");
  el.className = "mori-ca-msg is-user";
  el.textContent = text;
  box.appendChild(el);
  scrollBottom();
}

/** 历史回放：静态渲染一条助手消息 */
function appendAgentStatic(text: string): void {
  const box = $("mori-ca-messages");
  if (!box) return;
  const el = document.createElement("div");
  el.className = "mori-ca-msg is-agent";
  el.innerHTML = renderMarkdown(text);
  box.appendChild(el);
  scrollBottom();
}

function appendError(text: string): void {
  const box = $("mori-ca-messages");
  if (!box) return;
  const el = document.createElement("div");
  el.className = "mori-ca-msg is-error";
  el.textContent = text;
  box.appendChild(el);
  scrollBottom();
}

/* ==================== 状态条 ==================== */

function showStatus(text: string, spinning = true): void {
  const bar = $("mori-ca-status");
  const sp = $("mori-ca-spinner");
  const t = $("mori-ca-status-text");
  const prog = $("mori-ca-progress");
  if (bar) bar.hidden = false;
  if (sp) sp.hidden = !spinning;
  if (prog) prog.hidden = !spinning;
  if (t) t.textContent = text;
}

function hideStatus(): void {
  const bar = $("mori-ca-status");
  if (bar) bar.hidden = true;
  const sp = $("mori-ca-spinner");
  if (sp) sp.hidden = true;
  const t = $("mori-ca-status-text");
  if (t) t.textContent = "";
  const prog = $("mori-ca-progress");
  if (prog) prog.hidden = true;
}

/** 底部右侧显示 tokens / 速度 */
function renderStats(stats: ModelStats): void {
  const box = $("mori-ca-stats");
  if (!box) return;
  const parts: string[] = [];
  if (stats.inputTokens > 0) parts.push(`↑${stats.inputTokens}`);
  if (stats.outputTokens > 0) parts.push(`↓${stats.outputTokens}`);
  if (stats.contextWindow > 0 && stats.inputTokens > 0) {
    const pct = Math.round((stats.inputTokens / stats.contextWindow) * 100);
    parts.push(`${pct}%`);
  }
  box.textContent = parts.join(" · ");
}

/* ==================== 工具卡片 ==================== */

function toolIconSvg(name: string): string {
  const n = name.toLowerCase();
  if (n.includes("bash") || n.includes("pwsh") || n.includes("terminal")) {
    return '<svg class="mori-ca-tool-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 7l5 5-5 5"/><path d="M12 17h8"/></svg>';
  }
  if (n.includes("read") || n.includes("fs") || n.includes("file")) {
    return '<svg class="mori-ca-tool-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>';
  }
  if (n.includes("skill")) {
    return '<svg class="mori-ca-tool-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/></svg>';
  }
  return '<svg class="mori-ca-tool-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="8"/><path d="M12 8v4l2.5 2.5"/></svg>';
}

function appendToolCard(call: ToolCallInfo): void {
  const box = $("mori-ca-messages");
  if (!box) return;

  /*
   * 一轮任务里工具会连着调十几次。每张缩成一行也还是一行行堆着，
   * 九张就把面板占满了。所以收进一个可折叠的「工具调用」组：
   *   · 折叠时只显示「工具调用 · N 次 · 最近那个」一行
   *   · 点开才逐条列出来
   * 组是懒创建的，一轮结束（出现助手正文）后会自然被下一个组接替。
   */
  const group = ensureToolGroup(box);
  const body = group.body;

  const card = document.createElement("div");
  card.className = "mori-ca-tool-card";

  const head = document.createElement("button");
  head.type = "button";
  head.className = "mori-ca-tool-head";
  head.innerHTML =
    toolIconSvg(call.name) +
    `<span class="mori-ca-tool-name">${escapeHtml(call.name)}</span>` +
    `<span class="mori-ca-tool-summary">${escapeHtml(call.summary || "")}</span>` +
    '<span class="mori-ca-tool-dot"></span>' +
    '<svg class="mori-ca-tool-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 6l6 6-6 6"/></svg>';

  const detail = document.createElement("div");
  detail.className = "mori-ca-tool-detail";
  // 参数默认就渲染，结果等 tool/result 填
  const argsText = formatArgs(call.args);
  detail.innerHTML =
    `<div class="mori-ca-tool-sec">参数</div><pre class="mori-ca-tool-pre"></pre>` +
    `<div class="mori-ca-tool-sec" data-out hidden>输出</div><pre class="mori-ca-tool-pre" data-out-pre hidden></pre>`;
  const preArgs = detail.querySelector<HTMLElement>(".mori-ca-tool-pre");
  if (preArgs) preArgs.textContent = argsText;

  head.addEventListener("click", () => card.classList.toggle("is-open"));
  card.appendChild(head);
  card.appendChild(detail);
  body.appendChild(card);

  const dot = head.querySelector<HTMLElement>(".mori-ca-tool-dot");
  if (dot) toolCards.set(call.callId, { card, detail, dot });

  updateToolGroupSummary(group);
  scrollBottom();
}

/** 一轮里所有工具卡共用的折叠组 */
interface ToolGroup {
  root: HTMLElement;
  body: HTMLElement;
  label: HTMLElement;
  count: HTMLElement;
  names: string[];
}

let currentGroup: ToolGroup | null = null;

function ensureToolGroup(box: HTMLElement): ToolGroup {
  if (currentGroup && currentGroup.root.isConnected && !currentGroup.root.dataset.closed) {
    return currentGroup;
  }

  const root = document.createElement("div");
  root.className = "mori-ca-tool-group";

  const header = document.createElement("button");
  header.type = "button";
  header.className = "mori-ca-tool-group-head";
  header.innerHTML =
    '<svg class="mori-ca-tool-group-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M14.7 6.3a5 5 0 0 0-6.4 6.4l-5 5a1.5 1.5 0 0 0 2.1 2.1l5-5a5 5 0 0 0 6.4 6.4"/><circle cx="16.5" cy="7.5" r="2"/></svg>' +
    '<span class="mori-ca-tool-group-label">工具调用</span>' +
    '<span class="mori-ca-tool-group-count"></span>' +
    '<svg class="mori-ca-tool-group-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 6l6 6-6 6"/></svg>';

  const body = document.createElement("div");
  body.className = "mori-ca-tool-group-body";

  header.addEventListener("click", () => root.classList.toggle("is-open"));

  root.appendChild(header);
  root.appendChild(body);
  box.appendChild(root);

  const group: ToolGroup = {
    root,
    body,
    label: header.querySelector<HTMLElement>(".mori-ca-tool-group-label")!,
    count: header.querySelector<HTMLElement>(".mori-ca-tool-group-count")!,
    names: [],
  };
  currentGroup = group;
  return group;
}

/** 更新组头摘要：显示总次数 + 最近一次的工具名 */
function updateToolGroupSummary(group: ToolGroup): void {
  const cards = group.body.querySelectorAll(".mori-ca-tool-card");
  const n = cards.length;
  group.count.textContent = `${n}`;
  group.label.textContent = n === 1 ? "工具调用" : "工具调用";
  // 折叠时把最近那个工具名缀在后面，让人一眼知道在干嘛
  const last = group.body.lastElementChild as HTMLElement | null;
  const lastTool = last?.querySelector(".mori-ca-tool-name")?.textContent ?? "";
  const tail = group.root.querySelector<HTMLElement>(".mori-ca-tool-group-tail");
  if (lastTool) {
    if (tail) {
      tail.textContent = lastTool;
    } else {
      const span = document.createElement("span");
      span.className = "mori-ca-tool-group-tail";
      span.textContent = lastTool;
      group.count.after(span);
    }
  }
}

/** 新一轮开始前把上一组封口，下次工具调用会新建一组 */
function closeToolGroup(): void {
  if (currentGroup) currentGroup.root.dataset.closed = "1";
  currentGroup = null;
}

function fillToolResult(res: ToolResultInfo): void {
  /*
   * DSH 的 tool/result 事件不带 callId（data 只有 message/meta/step/turn），
   * 所以先按 callId 找，找不到就退回「最近一个还没标记完成的卡片」。
   * 工具是顺序执行的，最近未完成的就是它对应那张。
   */
  let entry = res.callId ? toolCards.get(res.callId) : undefined;
  if (!entry) {
    for (const [, v] of toolCards) {
      if (!v.dot.classList.contains("is-done") && !v.dot.classList.contains("is-fail")) {
        entry = v;
      }
    }
  }
  if (!entry) return;

  entry.dot.classList.add(res.ok ? "is-done" : "is-fail");
  const outLabel = entry.detail.querySelector<HTMLElement>("[data-out]");
  const outPre = entry.detail.querySelector<HTMLElement>("[data-out-pre]");
  if (outLabel) outLabel.hidden = false;
  if (outPre) {
    outPre.hidden = false;
    outPre.textContent = res.output || "（无输出）";
  }
  // 跑完就收起来，避免一堆展开的卡片把对话挤没
  entry.card.classList.remove("is-open");
}

function formatArgs(args: unknown): string {
  if (args === null || args === undefined) return "（无参数）";
  if (typeof args === "string") return args;
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
  );
}

/* ==================== 引擎状态 ==================== */

/** 引擎状态轮询定时器 */
let engineTimer: number | null = null;

/** 一次性读取引擎状态（失败返回 null） */
async function readEngineStatus(): Promise<NinferStatus | null> {
  try {
    const s = await invoke<{
      running: boolean;
      ready: boolean;
      port: number;
      model: string | null;
      baseUrl: string;
      logTail?: string[];
    }>("llama_status");
    // 适配成 NinferStatus，面板渲染逻辑不用改
    return {
      running: s.running,
      ready: s.ready,
      pid: null,
      port: s.port,
      engine: "llama.cpp",
      model: s.model,
      baseUrl: s.baseUrl,
      logTail: s.logTail ?? [],
      idleSecs: 0,
      config: readConfig(),
    };
  } catch {
    return null;
  }
}
/** 把状态渲染到面板 */
function renderEngineStatus(st: NinferStatus | null): void {
  const wrap = $("mori-ca-engine");
  if (!wrap) return;
  wrap.hidden = false;

  const dot = $("mori-ca-engine-dot");
  const name = $("mori-ca-engine-name");
  const badge = $("mori-ca-engine-badge");
  const cfg = st?.config ?? readConfig();

  // 名称：优先用引擎报的模型名，退回当前选中项
  if (name) name.textContent = st?.model ?? currentModelSync()?.short ?? "本地模型";

  // 状态判定
  let cls = "is-off";
  let text = "未启动";
  if (st?.ready) {
    cls = "is-ready";
    text = "就绪";
  } else if (st?.running) {
    cls = "is-loading";
    text = "加载中";
  }
  if (st && !st.running && !st.ready) {
    cls = "is-off";
    text = "已停止";
  }
  if (dot) {
    dot.className = "mori-ca-engine-dot " + cls;
  }
  if (badge) {
    badge.textContent = text;
    badge.className = "mori-ca-engine-badge " + cls;
  }

  // 详情
  const ctx = $("mori-ca-engine-ctx");
  if (ctx) ctx.textContent = describeContext(cfg.context);
  const kv = $("mori-ca-engine-kv");
  if (kv) kv.textContent = describeKv(cfg.kv);
  const vision = $("mori-ca-engine-vision");
  if (vision) vision.textContent = describeVision(cfg.vision);
  const idle = $("mori-ca-engine-idle");
  if (idle) {
    const secs = st?.idleSecs;
    idle.textContent = typeof secs === "number" ? describeIdle(secs) : describeIdle(cfg.idle);
  }

  // 日志尾行 → 显示加载进度
  const logEl = $("mori-ca-engine-log");
  if (logEl) {
    const tail = (st?.logTail ?? []).slice(-4).join("\n").trim();
    logEl.textContent = tail;
  }

  // 显存（异步查，失败就留 —）
  void refreshVram();
}

/** 查显存与生图后端状态（走 ComfyUI 网关的 stats） */
async function refreshVram(): Promise<void> {
  const vramEl = $("mori-ca-engine-vram");
  const comfyEl = $("mori-ca-engine-comfy");
  try {
    const r = await fetch("http://127.0.0.1:8190/api/system/stats", { method: "GET" });
    if (!r.ok) throw new Error("no stats");
    const j = (await r.json()) as {
      gpu?: { memoryUsedMb?: number; memoryTotalMb?: number }[];
      comfy?: { reachable?: boolean };
    };
    const g = j.gpu?.[0];
    if (vramEl) {
      vramEl.textContent =
        g?.memoryUsedMb != null && g?.memoryTotalMb != null
          ? `${(g.memoryUsedMb / 1024).toFixed(1)} / ${(g.memoryTotalMb / 1024).toFixed(0)} GB`
          : "—";
    }
    if (comfyEl) {
      const ok = j.comfy?.reachable === true;
      comfyEl.textContent = ok ? "就绪" : "未启动";
      comfyEl.style.color = ok ? "#9ee7b6" : "rgba(236,238,238,0.5)";
    }
  } catch {
    if (vramEl) vramEl.textContent = "—";
    if (comfyEl) {
      comfyEl.textContent = "未启动";
      comfyEl.style.color = "rgba(236,238,238,0.5)";
    }
  }
}

/** 启动状态轮询（面板打开时） */
function startEnginePolling(): void {
  stopEnginePolling();
  const tick = async (): Promise<void> => {
    const st = await readEngineStatus();
    renderEngineStatus(st);
  };
  void tick();
  engineTimer = window.setInterval(() => void tick(), 3000);
}

function stopEnginePolling(): void {
  if (engineTimer !== null) {
    window.clearInterval(engineTimer);
    engineTimer = null;
  }
}


/* ==================== DSH 回调 ==================== */

function agentCallbacks(): DshCallbacks {
  return {
    onText: (_delta, full) => {
      lastAgentText = full;
      hideStatus();
      const box = $("mori-ca-messages");
      if (!box) return;
      if (!currentAgentEl || !currentAgentEl.isConnected || currentAgentEl.dataset.done === "1") {
        currentAgentEl = document.createElement("div");
        currentAgentEl.className = "mori-ca-msg is-agent";
        box.appendChild(currentAgentEl);
        // 助手开始说话 = 上一批工具调用结束了，封口，下次调用另起一组
        closeToolGroup();
      }
      currentAgentEl.innerHTML = renderMarkdown(full) + '<span class="mori-ca-caret"></span>';
      if (currentId) updateLastMessage(currentId, "assistant", full);
      scrollBottom();
    },
    onStep: (text, step) => {
      if (text) showStatus(text);
      else if (step > 0) showStatus(`第 ${step} 步`);
    },
    onToolStart: (call) => {
      showStatus(`正在调用 ${call.name}…`);
      appendToolCard(call);
    },
    onToolEnd: (res) => {
      fillToolResult(res);
      showStatus("处理中…");
    },
    onStats: (stats) => {
      lastStats = stats;
      renderStats(stats);
    },
    onError: (msg) => {
      // 会话冲突自愈：换新 id 重发
      if (/already exists/i.test(msg) && currentId && lastSentText) {
        const fresh = `mori-agent-${currentId.replace(/[^a-zA-Z0-9_-]/g, "-")}-${Date.now().toString(36)}`;
        dshSessionIds.set(currentId, fresh);
        setSessionRouter(fresh, agentCallbacks());
        const retry = lastSentText;
        lastSentText = "";
        void sendDshPromptAs(fresh, retry).catch(() => undefined);
        return;
      }
      hideStatus();
      appendError(msg);
      busy = false;
      syncSendState();
    },
    onDone: () => {
      if (currentAgentEl) {
        currentAgentEl.dataset.done = "1";
        // 去掉流式光标
        const caret = currentAgentEl.querySelector(".mori-ca-caret");
        caret?.remove();
      }
      if (currentId && lastAgentText) updateLastMessage(currentId, "assistant", lastAgentText);
      busy = false;
      hideStatus();
      renderHistory();
      syncSendState();
    },
  };
}

async function ensureSession(): Promise<void> {
  if (inited) return;
  await initDsh();
  inited = true;
}

/* ==================== 发送 ==================== */

function syncSendState(): void {
  const input = $("mori-ca-prompt") as HTMLTextAreaElement | null;
  const send = $("mori-ca-send") as HTMLButtonElement | null;
  if (!input || !send) return;
  send.disabled = !busy && input.value.trim().length === 0;
  send.classList.toggle("is-stop", busy);
  send.title = busy ? "停止" : "发送";
}

async function submit(text: string): Promise<void> {
  if (busy || !text.trim()) return;
  busy = true;
  syncSendState();
  appendUser(text);

  if (!currentId) {
    const s = createSession(text);
    currentId = s.id;
    renameSession(s.id, `${PREFIX} · ${s.title}`);
  }
  storeAppend(currentId, { role: "user", text, at: Date.now() });
  // 画布侧新增了对话，通知主页刷新列表
  broadcastChatsChanged();
  lastAgentText = "";
  currentAgentEl = null;
  toolCards.clear();
  lastStats = null;

  /*
   * Agent 走商汤 SenseNova 云端 API（2026-12-13），不再需要本机 LLM：
   * 跳过 ensureNinfer（原来要启动本地 llama、腾显存、等加载，又慢又占显存），
   * 直接进入"正在思考"。ComfyUI 也不用释放 —— 云端模型不占本机显存。
   */
  showStatus("正在思考…");
  await ensureSession();

  const dshSessionId = dshSessionIdFor(currentId);
  setSessionRouter(dshSessionId, agentCallbacks());
  lastSentText = text;

  try {
    await sendDshPromptAs(dshSessionId, text);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    hideStatus();
    appendError(`发送失败：${msg}`);
    busy = false;
    syncSendState();
  }
}

/* ==================== 工具行 ==================== */

function openMiniMenu(
  anchor: HTMLElement,
  title: string,
  items: Array<{ label: string; onPick?: () => void }>,
): void {
  document.querySelector(".mori-ca-menu")?.remove();
  const menu = document.createElement("div");
  menu.className = "mori-ca-menu";
  const head = document.createElement("div");
  head.className = "mori-ca-menu-head";
  head.textContent = title;
  menu.appendChild(head);
  items.forEach((item) => {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "mori-ca-menu-item";
    el.textContent = item.label;
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      item.onPick?.();
      menu.remove();
    });
    menu.appendChild(el);
  });
  document.body.appendChild(menu);
  const r = anchor.getBoundingClientRect();
  menu.style.left = `${Math.max(8, r.left)}px`;
  menu.style.top = `${Math.max(8, r.top - menu.offsetHeight - 8)}px`;
  const close = (e: MouseEvent): void => {
    if (!menu.contains(e.target as Node) && e.target !== anchor) {
      menu.remove();
      document.removeEventListener("mousedown", close);
    }
  };
  setTimeout(() => document.addEventListener("mousedown", close), 0);
}

function bindTools(): void {
  document.querySelectorAll<HTMLElement>(".mori-ca-tool").forEach((btn) => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const title = btn.getAttribute("title") ?? "";
      if (title === "思考等级") {
        openMiniMenu(
          btn,
          "思考等级",
          THINK_LEVELS.map((lv) => ({
            label: lv.label,
            onPick: () => {
              writeThinkLevel(lv.value);
              refreshToolLabels();
            },
          })),
        );
      } else if (title === "模型") {
        void (async () => {
          /*
           * Agent 模型菜单：列商汤 SenseNova 的可用模型（用户 2026-12-13 要求
           * Agent 走商汤 API）。选中后存 localStorage，DSH 初始化时读取。
           * 不再涉及本机 llama —— 所以也不用 llama_stop。
           */
          const models = await listAgentModels();
          const active = getAgentModel();
          openMiniMenu(
            btn,
            "选择模型（商汤）",
            models.map((id) => ({
              label: `${id}${id === active ? " ✓" : ""}`,
              onPick: () => {
                setAgentModel(id);
                refreshToolLabels();
              },
            })),
          );
        })();
      } else {
        openMiniMenu(btn, title || "工具", [
          { label: "当前版本暂不支持", onPick: () => undefined },
        ]);
      }
    });
  });
}

/* ==================== 初始化 ==================== */

export function initCanvasAgent(): void {
  const agentBtn = $("mori-sidebar-agent");
  const closeBtn = $("mori-ca-close");
  const newBtn = $("mori-ca-new");
  const input = $("mori-ca-prompt") as HTMLTextAreaElement | null;
  const send = $("mori-ca-send") as HTMLButtonElement | null;

  agentBtn?.addEventListener("click", () => void openCanvasAgent());
  closeBtn?.addEventListener("click", closeCanvasAgent);
  newBtn?.addEventListener("click", newSession);

  // 状态区展开/收起
  $("mori-ca-engine-toggle")?.addEventListener("click", () => {
    $("mori-ca-engine")?.classList.toggle("is-open");
  });

  input?.addEventListener("input", syncSendState);
  input?.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.shiftKey) return;
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    void submit(text);
  });
  send?.addEventListener("click", () => {
    if (!input) return;
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    void submit(text);
  });
}

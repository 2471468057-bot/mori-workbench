/**
 * chat-page.ts — 全屏对话页（对齐 DSH 原版体验）
 *
 * 三块补齐：
 *   1. Markdown 渲染：粗体/斜体/行内代码/代码块/列表/标题/引用/链接
 *   2. 工具卡片完整内容：点击展开显示完整输入参数与输出结果
 *   3. 轨迹页：按时间顺序列出回合、步骤、工具调用等事件
 *
 * 架构不变：仍走 dsh-client 的 stdio SDK 链路。
 */

import { initDsh, sendDshPrompt, respondDshApproval } from "./dsh-client";
import type { ToolCallInfo, ToolResultInfo, TraceEntry, ModelStats } from "./dsh-client";
import { setSidebarOpen } from "./shell";
import { refreshInputTools } from "./input-tools";
import {
  abortConfig,
  configBlocksSend,
  handleConfigKey,
  handleSlashInput,
  handleSlashKey,
  initChatConfig,
  submitSlashText,
} from "./chat-config";
import { ensureNinfer } from "./ninfer-config";
import { renderMarkdown } from "./markdown-lite";
import { currentWorkspace } from "./workspace-ui";
import { pushAside, slideBackIn } from "./page-transition";
import {
  createSession,
  appendMessage,
  updateLastMessage,
  loadSessions,
  type ChatSession,
} from "./chat-store";

/* ==================== 可调常量 ==================== */

const INPUT_PLACEHOLDER = "提出后续变更要求";
/** 工具卡片里输出预览的最大行数（完整内容在展开后显示）。 */
const OUTPUT_PREVIEW_LINES = 3;

/* ==================== 状态 ==================== */

let chatReady = false;
let chatBusy = false;
let currentAssistant: HTMLElement | null = null;
let assistantText = "";
let sessionId: string | null = null;
let thinkingRow: HTMLElement | null = null;
/** callId -> 工具卡片，用于把结果回填到对应卡片 */
const toolCards = new Map<string, { card: HTMLElement; detail: HTMLElement }>();
/** 轨迹条目 */
const trace: TraceEntry[] = [];
/** 当前标签页 */
let activeTab: "dialog" | "trace" = "dialog";

/* ==================== 元素 ==================== */

const el = () => ({
  root: document.getElementById("mori-chat"),
  scroll: document.getElementById("mori-chat-scroll"),
  messages: document.getElementById("mori-chat-messages"),
  input: document.getElementById("mori-chat-input") as HTMLTextAreaElement | null,
  send: document.getElementById("mori-chat-send") as HTMLButtonElement | null,
  tracePane: document.getElementById("mori-chat-trace"),
  tabs: Array.from(document.querySelectorAll<HTMLElement>("[data-chat-tab]")),
});

/* ==================== 工具图标 ==================== */

const toolIcon = (name: string): string => {
  const n = name.toLowerCase();
  if (n.includes("read") || n.includes("file"))
    return "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z M14 3v5h5";
  if (n.includes("write") || n.includes("edit"))
    return "M12 20h9 M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z";
  if (n.includes("bash") || n.includes("command")) return "M4 17l6-5-6-5 M12 19h8";
  if (n.includes("search") || n.includes("grep"))
    return "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z M21 21l-4.3-4.3";
  if (n.includes("glob"))
    return "M3 7a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z";
  if (n.includes("web"))
    return "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z M3 12h18 M12 3c2.5 2.5 2.5 15 0 18";
  if (n.includes("todo") || n.includes("list"))
    return "M8 6h13 M8 12h13 M8 18h13 M3.5 6h.01 M3.5 12h.01 M3.5 18h.01";
  return "M4 7h16 M4 12h16 M4 17h10";
};

/* ==================== 通用 ==================== */

const scrollToBottom = () => {
  const { scroll } = el();
  if (scroll) scroll.scrollTop = scroll.scrollHeight;
};

const appendUser = (text: string) => {
  const { messages } = el();
  if (!messages) return;
  const wrap = document.createElement("div");
  wrap.className = "mori-chat-user";

  const bubble = document.createElement("div");
  bubble.className = "mori-chat-bubble";
  bubble.textContent = text;
  wrap.appendChild(bubble);

  const actions = document.createElement("div");
  actions.className = "mori-chat-user-actions";
  for (const [d, title] of [
    ["M6 3v6a3 3 0 0 0 3 3h9 M15 9l3 3-3 3", "分支"],
    ["M4 7h16 M9 7V5h6v2 M6 7l1 13h10l1-13", "删除"],
  ] as const) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "mori-chat-mini";
    b.title = title;
    b.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`;
    actions.appendChild(b);
  }
  wrap.appendChild(actions);
  messages.appendChild(wrap);
  scrollToBottom();
};

const startAssistant = (): HTMLElement => {
  const { messages } = el();
  const box = document.createElement("div");
  box.className = "mori-chat-assistant";
  messages?.appendChild(box);
  assistantText = "";
  targetText = "";
  typedCount = 0;
  replyFinalized = false;
  stopTypewriter();
  currentAssistant = box;
  scrollToBottom();
  return box;
};

/**
 * 以助手身份追加一段本地生成的 Markdown（不经过模型）。
 * 用于 `/配置` 菜单、状态提示这类即时反馈。
 */
export function appendLocalReply(markdown: string): void {
  const { messages } = el();
  if (!messages) return;
  const box = document.createElement("div");
  box.className = "mori-chat-assistant";
  box.innerHTML = renderMarkdown(markdown);
  messages.appendChild(box);
  scrollToBottom();
}

/* ---- 打字机队列 ---- */
/** 已经显示出来的字符数 */
let typedCount = 0;
/** DSH 收到的完整文本 */
let targetText = "";
/** 打字机定时器，一个回复期间只跑一个 */
let typeTimer: number | null = null;

/** 单个字符的显示间隔（毫秒），越大越慢 */
const TYPE_CHAR_MS = 18;
/** 每帧最多补多少字，防止长文本堆积时越落越远 */
const TYPE_BATCH = 2;

const stopTypewriter = () => {
  if (typeTimer !== null) {
    window.clearTimeout(typeTimer);
    typeTimer = null;
  }
};

/** 回合是否已结束（结束后打字机吐完最后一个字会渲染 Markdown） */
let replyFinalized = false;

/** 打字机主循环：把 targetText 逐字显示到 currentAssistant */
const typestep = () => {
  typeTimer = null;
  if (!currentAssistant) return;

  if (typedCount < targetText.length) {
    typedCount = Math.min(targetText.length, typedCount + TYPE_BATCH);
    currentAssistant.textContent = targetText.slice(0, typedCount);
    const cursor = document.createElement("span");
    cursor.className = "mori-chat-cursor";
    currentAssistant.appendChild(cursor);
    scrollToBottom();
    typeTimer = window.setTimeout(typestep, TYPE_CHAR_MS);
    return;
  }

  // 全部吐完：若回合已结束，换成 Markdown 渲染
  if (replyFinalized) {
    currentAssistant.innerHTML = renderMarkdown(assistantText);
    currentAssistant = null;
    replyFinalized = false;
  }
};

/** 流式写入：只更新目标文本，由打字机逐字吐出 */
const writeAssistantStream = (full: string) => {
  targetText = full;
  assistantText = full;
  if (!currentAssistant) return;
  if (typeTimer === null) typestep();
};

/** 回合结束：先把队列补完，再换成 Markdown 渲染结果 */
const finalizeAssistant = () => {
  if (!currentAssistant) return;

  // 回合结束不打断打字机：让它把剩余字符慢慢吐完，
  // 在 typestep 里检测到 replyFinalized 后再渲染 Markdown。
  // 这样即使 onText 与 onDone 同帧到达，也能看到完整打字过程。
  replyFinalized = true;

  // 若打字机已经吐完（typedCount 追上 targetText），立即渲染
  if (typeTimer === null && typedCount >= targetText.length) {
    currentAssistant.innerHTML = renderMarkdown(assistantText);
    currentAssistant = null;
    replyFinalized = false;
  }
};

/** 直接渲染一段静态 Markdown（用于历史回放） */
const renderAssistantStatic = (text: string) => {
  const { messages } = el();
  if (!messages) return;
  const box = document.createElement("div");
  box.className = "mori-chat-assistant";
  box.innerHTML = renderMarkdown(text);
  messages.appendChild(box);
};

const showThinking = (text: string) => {
  const { messages } = el();
  if (!messages) return;
  if (!text) {
    thinkingRow?.remove();
    thinkingRow = null;
    return;
  }
  if (!thinkingRow) {
    thinkingRow = document.createElement("div");
    thinkingRow.className = "mori-chat-thinking";
    thinkingRow.innerHTML =
      '<span class="mori-chat-spinner"></span><span class="mori-chat-thinking-text"></span>';
    messages.appendChild(thinkingRow);
  }
  const t = thinkingRow.querySelector<HTMLElement>(".mori-chat-thinking-text");
  if (t) t.textContent = text;
  scrollToBottom();
};

/* ==================== 工具卡片 ==================== */

/** 把参数对象格式化成可读的多行文本 */
const formatArgs = (args: unknown): string => {
  if (args === null || args === undefined) return "（无参数）";
  if (typeof args === "string") return args;
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
};

/** 输出预览：取前若干行 */
const previewOutput = (output: string): string => {
  const lines = output.split("\n");
  const head = lines.slice(0, OUTPUT_PREVIEW_LINES).join("\n");
  return lines.length > OUTPUT_PREVIEW_LINES ? `${head}\n\u2026` : head;
};

const appendToolCard = (call: ToolCallInfo) => {
  const { messages } = el();
  if (!messages) return;

  const card = document.createElement("div");
  card.className = "mori-tool-card";

  const head = document.createElement("button");
  head.type = "button";
  head.className = "mori-tool-head";

  const caret = document.createElement("span");
  caret.className = "mori-tool-caret";
  caret.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>';

  const icon = document.createElement("span");
  icon.className = "mori-tool-icon";
  icon.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="${toolIcon(call.name)}"/></svg>`;

  const label = document.createElement("span");
  label.className = "mori-tool-name";
  label.textContent = call.name;

  const summary = document.createElement("span");
  summary.className = "mori-tool-summary";
  summary.textContent = call.summary;

  const dot = document.createElement("span");
  dot.className = "mori-tool-dot";
  dot.hidden = true;

  head.append(caret, icon, label, summary, dot);

  // 详情区：输入 + 输出
  const detail = document.createElement("div");
  detail.className = "mori-tool-detail";
  detail.hidden = true;

  const argBlock = document.createElement("div");
  argBlock.className = "mori-tool-section";
  argBlock.innerHTML =
    '<div class="mori-tool-section-title">输入</div>' +
    `<pre class="mori-tool-pre">${escapeHtml(formatArgs(call.args))}</pre>`;

  const outBlock = document.createElement("div");
  outBlock.className = "mori-tool-section";
  outBlock.hidden = true;

  detail.append(argBlock, outBlock);

  head.addEventListener("click", () => {
    const open = !card.classList.contains("is-open");
    card.classList.toggle("is-open", open);
    detail.hidden = !open;
  });

  card.append(head, detail);
  messages.appendChild(card);
  toolCards.set(call.callId, { card, detail });
  scrollToBottom();
};

/** 工具结果回填 */
const fillToolResult = (res: ToolResultInfo) => {
  const entry = toolCards.get(res.callId);
  if (!entry) return;
  const { card, detail } = entry;

  card.classList.add(res.ok ? "is-ok" : "is-fail");
  const dot = card.querySelector<HTMLElement>(".mori-tool-dot");
  if (dot) dot.hidden = false;

  const outBlock = detail.querySelectorAll(".mori-tool-section")[1] as HTMLElement | undefined;
  if (outBlock) {
    outBlock.hidden = false;
    outBlock.innerHTML =
      `<div class="mori-tool-section-title">${res.ok ? "输出" : "错误"}</div>` +
      `<pre class="mori-tool-pre">${escapeHtml(res.output || "（无输出）")}</pre>`;
  }

  // 折叠态下用输出首行做摘要提示
  const summary = card.querySelector<HTMLElement>(".mori-tool-summary");
  if (summary && res.output) {
    const first = res.output.split("\n").find((l) => l.trim()) ?? "";
    if (first) {
      summary.textContent = previewOutput(first).replace(/\n/g, " ");
      summary.title = first.slice(0, 300);
    }
  }
  scrollToBottom();
};

const appendError = (title: string, detail: string) => {
  const { messages } = el();
  if (!messages) return;
  const box = document.createElement("div");
  box.className = "mori-chat-errbox";
  box.innerHTML =
    `<div class="mori-chat-error-title">${escapeHtml(title)}</div>` +
    `<div class="mori-chat-error">${escapeHtml(detail)}</div>`;
  messages.appendChild(box);
  scrollToBottom();
};

const escapeHtml = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/* ==================== 运行统计条 ==================== */

/** 一次对话的实时统计（步数 / 速度 / token / 缓存 / 上下文） */
const liveStats = {
  turn: 0,
  step: 0,
  input: 0,
  output: 0,
  total: 0,
  window: 0,
  cacheRead: 0,
  uncached: 0,
  /** 本轮开始时间，用来算平均 tok/s */
  startedAt: 0,
};

const formatNum = (n: number): string => {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
  if (n >= 10_000) return (n / 1_000).toFixed(1) + "k";
  return String(n);
};

/** 每次发消息时重置 */
const resetStats = (): void => {
  liveStats.turn = 0;
  liveStats.step = 0;
  liveStats.input = 0;
  liveStats.output = 0;
  liveStats.total = 0;
  liveStats.cacheRead = 0;
  liveStats.uncached = 0;
  liveStats.startedAt = Date.now();
};

/** 把 ModelStats 合并进来（字段可能分批到达，缺的保留旧值） */
const mergeStats = (s: ModelStats): void => {
  if (s.turn > 0) liveStats.turn = s.turn;
  if (typeof s.step === "number" && s.step > 0) liveStats.step = s.step;
  if (s.inputTokens > 0) liveStats.input = s.inputTokens;
  if (s.outputTokens > 0) liveStats.output = s.outputTokens;
  if (s.totalTokens > 0) liveStats.total = s.totalTokens;
  if (s.contextWindow > 0) liveStats.window = s.contextWindow;
  if ((s.cacheReadTokens ?? 0) > 0) liveStats.cacheRead = s.cacheReadTokens ?? 0;
  if ((s.uncachedInputTokens ?? 0) > 0) liveStats.uncached = s.uncachedInputTokens ?? 0;
  renderStats();
};

/** 渲染五项：轮/步 · 平均 tok/s · token 用量 · 缓存命中 · 上下文 */
const renderStats = (): void => {
  const box = document.getElementById("mori-chat-stats");
  if (!box) return;
  const s = liveStats;
  const hasAny = s.turn > 0 || s.step > 0 || s.total > 0 || s.output > 0;
  if (!hasAny) {
    box.textContent = "";
    box.hidden = true;
    return;
  }
  box.hidden = false;

  const parts: string[] = [];

  // 1. 轮数 / 步数
  parts.push(`${s.turn || 1} 轮 ${s.step} 步`);

  // 2. 本轮平均输出速度
  const elapsed = (Date.now() - s.startedAt) / 1000;
  if (s.output > 0 && elapsed > 0.2) {
    parts.push(`${(s.output / elapsed).toFixed(1)} tok/s`);
  }

  // 3. token 用量（累计）
  if (s.total > 0) parts.push(`${formatNum(s.total)} tok`);

  // 4. 缓存命中率 = 命中 / (命中 + 未命中)
  const promptTokens = s.cacheRead + s.uncached;
  if (promptTokens > 0) {
    parts.push(`缓存 ${Math.round((s.cacheRead / promptTokens) * 100)}%`);
  } else if (s.cacheRead > 0) {
    parts.push(`缓存 ${formatNum(s.cacheRead)}`);
  }

  // 5. 上下文占用
  if (s.window > 0) {
    const used = promptTokens || s.input;
    const pct = used > 0 ? Math.min(100, Math.round((used / s.window) * 100)) : 0;
    parts.push(`上下文 ${formatNum(used)}/${formatNum(s.window)} · ${pct}%`);
  }

  box.innerHTML = parts
    .map((p, i) => `<span class="mori-stat${i === 0 ? " is-first" : ""}">${escapeHtml(p)}</span>`)
    .join('<span class="mori-stat-sep"></span>');
};

/* ==================== 轨迹页 ==================== */

const renderTrace = () => {
  const { tracePane } = el();
  if (!tracePane) return;

  if (!trace.length) {
    tracePane.innerHTML = '<div class="mori-trace-empty">本轮还没有轨迹</div>';
    return;
  }

  const rows = trace
    .map((e) => {
      const t = new Date(e.at);
      const hh = String(t.getHours()).padStart(2, "0");
      const mm = String(t.getMinutes()).padStart(2, "0");
      const ss = String(t.getSeconds()).padStart(2, "0");
      return (
        `<div class="mori-trace-row" data-trace-type="${escapeHtml(e.type)}">` +
        `<span class="mori-trace-time">${hh}:${mm}:${ss}</span>` +
        `<span class="mori-trace-type">${escapeHtml(e.type)}</span>` +
        `<span class="mori-trace-label">${escapeHtml(e.label)}</span>` +
        `</div>`
      );
    })
    .join("");

  tracePane.innerHTML = `<div class="mori-trace-list">${rows}</div>`;
};

const pushTrace = (entry: TraceEntry) => {
  trace.push(entry);
  if (activeTab === "trace") renderTrace();
};

/* ==================== 标签切换 ==================== */

const switchTab = (tab: "dialog" | "trace") => {
  activeTab = tab;
  const { messages, tracePane, tabs } = el();
  tabs.forEach((b) => b.classList.toggle("is-active", b.dataset.chatTab === tab));
  if (messages) messages.hidden = tab !== "dialog";
  if (tracePane) tracePane.hidden = tab !== "trace";
  if (tab === "trace") renderTrace();
};

/* ==================== 输入状态 ==================== */

const syncSendState = () => {
  const { input, send } = el();
  if (!input || !send) return;
  // 只有「待确认的数字」或「参数输入模式」才拦发送，普通文本随时可发
  const blockedByConfig = configBlocksSend(input.value);
  send.disabled = blockedByConfig || !(input.value.trim().length > 0 && !chatBusy);
};

/* ==================== DSH ==================== */

async function ensureDsh(): Promise<boolean> {
  if (chatReady) return true;
  try {
    await initDsh({
      cwd: currentWorkspace(),
      callbacks: {
        onText: (_d, full) => {
          showThinking("");
          writeAssistantStream(full);
          if (sessionId) updateLastMessage(sessionId, "assistant", full);
        },
        onStep: (text, step, turn) => {
          if (step > 0) liveStats.step = step;
          if (turn > 0) liveStats.turn = turn;
          if (text) showThinking(text);
          renderStats();
        },
        onToolStart: (call) => {
          showThinking("");
          appendToolCard(call);
        },
        onToolEnd: (res) => {
          fillToolResult(res);
        },
        onToolCall: (name, args) => {
          if (name !== "ask_user_question") return;
          const payload = args as
            | { questions?: { question?: string; options?: { label?: string }[] }[] }
            | undefined;
          for (const q of payload?.questions ?? []) {
            const lines = [q.question ?? ""];
            for (const o of q.options ?? []) lines.push(`  · ${o.label ?? ""}`);
            showThinking("");
            renderAssistantStatic(lines.join("\n"));
          }
        },
        onTrace: pushTrace,
        onStats: (s) => {
          mergeStats(s);
        },
        onDone: (status) => {
          showThinking("");
          finalizeAssistant();
          if (sessionId && assistantText) {
            updateLastMessage(sessionId, "assistant", assistantText);
          }
          if (status === "error" && !assistantText) {
            appendError("执行失败", "本轮没有产生输出，请检查模型接口配置。");
          }
          chatBusy = false;
          syncSendState();
        },
        onError: (msg) => appendError("执行失败", msg),
        onApproval: (id) => void respondDshApproval(id, true),
        onQuestion: (id) => void respondDshApproval(id, false),
      },
    });
    chatReady = true;
    return true;
  } catch (err) {
    appendError("启动失败", `DSH 运行时未能启动：${String(err)}`);
    return false;
  }
}

async function submit(text: string): Promise<void> {
  if (chatBusy) return;
  chatBusy = true;
  syncSendState();
  toolCards.clear();
  trace.length = 0;
  // 新一轮：统计条清空，平均速度计时从现在开始
  resetStats();
  renderStats();

  if (!sessionId) sessionId = createSession(text).id;
  const now = Date.now();
  appendUser(text);
  appendMessage(sessionId, { role: "user", text, at: now });

  showThinking("思考中");
  startAssistant();
  appendMessage(sessionId, { role: "assistant", text: "", at: now });

  // 先把本地模型拉起来：空闲卸载开着时它不会常驻，所以每次发送前都确认
  const modelReady = await ensureNinfer((note) => showThinking(note || "启动本地模型…"));
  if (!modelReady) {
    showThinking("");
    finalizeAssistant();
    appendError(
      "本地模型未就绪",
      "NInfer 没有在 120 秒内就绪。在输入框输入 /配置，可以调小上下文或加大保留显存。",
    );
    chatBusy = false;
    syncSendState();
    return;
  }
  showThinking("思考中");

  const ok = await ensureDsh();
  if (!ok) {
    showThinking("");
    finalizeAssistant();
    chatBusy = false;
    syncSendState();
    return;
  }

  try {
    await sendDshPrompt(text);
  } catch (err) {
    showThinking("");
    finalizeAssistant();
    appendError("发送失败", String(err));
    chatBusy = false;
    syncSendState();
  }
}

/* ==================== 显隐（进入 / 消失动画） ==================== */

/** 转场时长与画布保持一致；动画期间锁定，避免快速连点交错 */
/**
 * 与「首页 ↔ 设置页」「首页 ↔ 画布」统一：420ms 推屏。
 * 进入的页面从右侧整屏推入，退出的页面向右整屏推出。
 */
const VIEW_DURATION = 420;
const VIEW_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
/** 运动模糊强度（推屏时模拟相机拖影，到位归零） */
const VIEW_BLUR = "18px";
let transitioning = false;
let activeAnim: Animation | null = null;

/** 从右侧淡入进入 */
const animateIn = (root: HTMLElement): Promise<void> => {
  // 有进行中的动画（含上次退场）先取消，保证这次从干净状态起播
  activeAnim?.cancel();
  root.style.opacity = "";
  root.style.transform = "";
  root.style.willChange = "transform, opacity";
  const anim = root.animate(
    [
      { transform: "translateX(100%)", filter: `blur(${VIEW_BLUR})` },
      { transform: "translateX(0)", filter: "blur(0px)" },
    ],
    { duration: VIEW_DURATION, easing: VIEW_EASE, fill: "both" },
  );
  activeAnim = anim;
  return anim.finished.then(() => {
    root.style.opacity = "";
    root.style.transform = "";
    root.style.willChange = "";
    anim.cancel();
    if (activeAnim === anim) activeAnim = null;
  }).catch(() => {
    // 被 cancel 时 finished 会 reject，清掉即可
    if (activeAnim === anim) activeAnim = null;
  });
};

/** 向右淡出消失 */
const animateOut = (root: HTMLElement): Promise<void> => {
  activeAnim?.cancel();
  const anim = root.animate(
    [
      { transform: "translateX(0)", filter: "blur(0px)" },
      { transform: "translateX(100%)", filter: `blur(${VIEW_BLUR})` },
    ],
    { duration: VIEW_DURATION, easing: VIEW_EASE, fill: "both" },
  );
  activeAnim = anim;
  return anim.finished.then(() => {
    root.style.opacity = "";
    root.style.transform = "";
    root.style.willChange = "";
    anim.cancel();
    if (activeAnim === anim) activeAnim = null;
  }).catch(() => {
    if (activeAnim === anim) activeAnim = null;
  });
};

export async function openChat(firstMessage?: string, replayAnimation = false): Promise<void> {
  const { root, input } = el();
  if (!root) return;
  // 历史记录切换（replayAnimation）允许打断进行中的动画直接重播
  if (transitioning && !replayAnimation) return;

  const wasHidden = root.classList.contains("is-hidden");
  // 从隐藏态打开，或历史记录切换要求重播，都要走入场动画
  const shouldAnimate = wasHidden || replayAnimation;
  if (wasHidden) {
    root.classList.remove("is-hidden");
    // display:none → flex 后强制一次布局，避免紧接着 animate 丢起始帧
    void root.offsetWidth;
  }
  if (shouldAnimate) {
    transitioning = true;
    root.style.willChange = "transform, opacity";
  }
  // 首页向左让开淡出，和对话页的推入叠成一次完整推屏
  const homeEl = document.getElementById("mori-home");
  if (homeEl && !homeEl.classList.contains("is-hidden")) pushAside(homeEl);
  // 画布挂载点不在 #mori-home 内，必须单独隐藏，否则从画布进对话会叠着显示
  const canvasMount = document.getElementById("mori-canvas-mount");
  if (canvasMount) canvasMount.style.display = "none";
  document.body.dataset.surface = "chat";
  setSidebarOpen(true);

  if (input) {
    input.placeholder = INPUT_PLACEHOLDER;
    input.value = "";
  }
  refreshInputTools();
  switchTab("dialog");
  syncSendState();

  if (shouldAnimate) {
    await animateIn(root);
    transitioning = false;
  }
  input?.focus();

  if (firstMessage?.trim()) await submit(firstMessage.trim());
}

export async function closeChat(): Promise<void> {
  const { root } = el();
  if (!root || transitioning || root.classList.contains("is-hidden")) return;
  transitioning = true;
  /*
   * 并行推屏：对话页向右推出的同时，首页从左侧回位淡入。
   * 之前是 await animateOut 之后才让首页出现，两段动画一前一后，
   * 看不出「整个窗口在移动」。
   */
  slideBackIn(document.getElementById("mori-home"));
  await animateOut(root);
  root.classList.add("is-hidden");
  delete document.body.dataset.surface;
  setSidebarOpen(false);
  transitioning = false;
}

export function isChatOpen(): boolean {
  const { root } = el();
  return !!root && !root.classList.contains("is-hidden");
}

/* ==================== 初始化 ==================== */

export function initChatPage(): void {
  const { input, send, tabs } = el();
  if (!input || !send) return;

  initChatConfig({ input, render: appendLocalReply, onModeChange: syncSendState });

  input.addEventListener("input", () => {
    syncSendState();
    handleSlashInput(input.value);
  });
  input.addEventListener("keydown", (e) => {
    // 配置流程优先吃掉数字键与 Esc
    if (handleConfigKey(e)) {
      e.preventDefault();
      return;
    }
    // `/` 浮层的上下移动与回车选中
    if (handleSlashKey(e)) return;

    if (e.key !== "Enter" || e.shiftKey) return;
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    syncSendState();
    // `/配置` 或 `/配置 context=64k mtp=off`：走配置流程，不发给模型
    if (submitSlashText(text)) return;
    // 正常发送：配置流程若还开着就静默收尾，避免吞掉后续回车
    abortConfig();
    void submit(text);
  });

  send.addEventListener("click", () => {
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    abortConfig();
    syncSendState();
    void submit(text);
  });

  tabs.forEach((b) => {
    b.addEventListener("click", () => {
      const t = b.dataset.chatTab;
      if (t === "dialog" || t === "trace") switchTab(t);
    });
  });

  syncSendState();
}

/* ==================== 侧栏历史 ==================== */

function clearMessages(): void {
  const { messages } = el();
  if (messages) messages.textContent = "";
  stopTypewriter();
  currentAssistant = null;
  thinkingRow = null;
  assistantText = "";
  targetText = "";
  typedCount = 0;
  replyFinalized = false;
  toolCards.clear();
  trace.length = 0;
  liveStats.turn = 0;
  liveStats.step = 0;
  liveStats.input = 0;
  liveStats.output = 0;
  liveStats.total = 0;
  liveStats.cacheRead = 0;
  liveStats.uncached = 0;
  liveStats.startedAt = 0;
  renderStats();
}

function renderSession(session: ChatSession): void {
  clearMessages();
  el().root?.classList.remove("is-hidden");
  document.getElementById("mori-home")?.classList.add("is-hidden");
  document.body.dataset.surface = "chat";
  setSidebarOpen(true);
  switchTab("dialog");

  for (const m of session.messages) {
    if (m.role === "user") appendUser(m.text);
    else if (m.role === "assistant") {
      if (m.text) renderAssistantStatic(m.text);
    } else if (m.role === "error") appendError("执行失败", m.text);
  }
  scrollToBottom();
}

export function refreshHistoryList(): void {
  const list = document.getElementById("mori-history-list");
  if (!list) return;
  list.textContent = "";

  const sessions = loadSessions();
  if (!sessions.length) {
    const empty = document.createElement("div");
    empty.className = "mori-history-empty";
    empty.textContent = "暂无对话";
    list.appendChild(empty);
    return;
  }

  for (const s of sessions) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "mori-history-item";
    item.title = s.title;

    const title = document.createElement("span");
    title.className = "mori-history-item-title";
    // 画布 Agent 的会话在这里补个标记，免得和主页对话分不清
    const isCanvas = s.title.includes("mori-canvas-agent");
    const shown = s.title.replace("mori-canvas-agent · ", "");
    title.textContent = isCanvas ? `画布 · ${shown}` : shown;
    item.appendChild(title);

    const del = document.createElement("span");
    del.className = "mori-history-item-del";
    del.title = "删除";
    del.textContent = "×";
    del.addEventListener("click", (ev) => {
      ev.stopPropagation();
      import("./chat-store").then(({ deleteSession }) => {
        deleteSession(s.id);
        refreshHistoryList();
      });
    });
    item.appendChild(del);

    item.addEventListener("click", () => {
      sessionId = s.id;
      renderSession(s);
      // 点记录总是重播入场动画：从首页打开窗口，或已在对话页重新进场
      void openChat(undefined, true);
    });
    list.appendChild(item);
  }
}

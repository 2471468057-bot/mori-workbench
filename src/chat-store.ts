/**
 * chat-store.ts — 对话记录持久化
 *
 * 每次对话自动保存，不需要用户手动「保存到项目库」。
 * 存储结构：
 *   localStorage["mori:chats:v1"] = ChatSession[]
 *
 * 会话命名规则（按时间 + 内容自动生成）：
 *   "09-10 14:32 · 把常用流程写成 Skill"
 *   前半是首次消息时间，后半是首条用户消息的摘要。
 */

/* ==================== 可调常量 ==================== */

/** localStorage 键名。 */
const STORE_KEY = "mori:chats:v1";
/** 最多保留多少条会话，超出时丢弃最旧的。 */
const MAX_SESSIONS = 60;
/** 摘要截取的最大字符数。 */
const TITLE_MAX = 18;

/* ==================== 类型 ==================== */

export interface ChatMessage {
  role: "user" | "assistant" | "error";
  text: string;
  /** 毫秒时间戳 */
  at: number;
}

export interface ChatSession {
  /** 会话 id */
  id: string;
  /** 自动生成的标题 */
  title: string;
  /** 首次消息时间 */
  createdAt: number;
  /** 最后更新时间 */
  updatedAt: number;
  messages: ChatMessage[];
}

/* ==================== 读写 ==================== */

export function loadSessions(): ChatSession[] {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return [];
    const list = JSON.parse(raw) as ChatSession[];
    if (!Array.isArray(list)) return [];
    return list.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

function persist(list: ChatSession[]): void {
  try {
    const trimmed = list
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_SESSIONS);
    localStorage.setItem(STORE_KEY, JSON.stringify(trimmed));
  } catch {
    /* 存储满或隐私模式，忽略 */
  }
}

/* ==================== 标题生成 ==================== */

/** 两位补零 */
const pad = (n: number) => String(n).padStart(2, "0");

/** 按「月-日 时:分」格式化 */
export function formatStamp(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 从首条用户消息生成摘要 */
function summarize(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= TITLE_MAX) return clean;
  return `${clean.slice(0, TITLE_MAX)}…`;
}

/* ==================== 会话操作 ==================== */

/** 新建一个空会话并落盘，返回它 */
export function createSession(firstUserText: string): ChatSession {
  const now = Date.now();
  const session: ChatSession = {
    id: `c-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    title: `${formatStamp(now)} · ${summarize(firstUserText)}`,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
  const list = loadSessions();
  list.unshift(session);
  persist(list);
  return session;
}

/** 往会话追加一条消息并落盘 */
export function appendMessage(
  sessionId: string,
  message: ChatMessage
): ChatSession | null {
  const list = loadSessions();
  const idx = list.findIndex((s) => s.id === sessionId);
  if (idx < 0) return null;
  const session = list[idx];
  session.messages.push(message);
  session.updatedAt = message.at;
  persist(list);
  return session;
}

/** 更新会话里最后一条指定角色的消息（用于流式回复落盘） */
export function updateLastMessage(
  sessionId: string,
  role: ChatMessage["role"],
  text: string
): void {
  const list = loadSessions();
  const session = list.find((s) => s.id === sessionId);
  if (!session) return;
  for (let i = session.messages.length - 1; i >= 0; i--) {
    if (session.messages[i].role === role) {
      session.messages[i].text = text;
      session.updatedAt = Date.now();
      persist(list);
      return;
    }
  }
}

/** 删除一条会话 */
export function deleteSession(sessionId: string): void {
  const list = loadSessions().filter((s) => s.id !== sessionId);
  persist(list);
}

/** 取一条会话 */
export function getSession(sessionId: string): ChatSession | null {
  return loadSessions().find((s) => s.id === sessionId) ?? null;
}

/** 改一条会话的标题（旁路会话标记用） */
export function renameSession(sessionId: string, title: string): void {
  const list = loadSessions();
  const item = list.find((s) => s.id === sessionId);
  if (!item) return;
  item.title = title;
  persist(list);
}

/**
 * chat-config.ts — 对话内的「/配置」快捷菜单
 *
 * 交互（按用户要求修改过）：
 *   敲 `/` → 浮出候选（「/配置」进菜单、「/配置 <参数>」直接写参数）；
 *   菜单里**先输入数字、再按 Enter 确认**，避免一按就跳转误触；
 *   也可以直接发一条 `/配置 context=64k mtp=off` 这样的文本。
 *
 * 任何改动都会立刻重启引擎，让自动适配生效。
 */

import {
  CONTEXT_CHOICES,
  IDLE_CHOICES,
  KV_CHOICES,
  VISION_CHOICES,
  describeContext,
  describeIdle,
  describeKv,
  describeVision,
  readConfig,
  restartNinfer,
  writeConfig,
} from "./ninfer-config";
import type { NinferConfig } from "./ninfer-config";
import { invoke } from "@tauri-apps/api/core";

export interface ChatConfigHost {
  input: HTMLTextAreaElement;
  /** 把一段 Markdown 作为助手消息渲染到对话里 */
  render: (markdown: string) => void;
  /** 配置流程进出时通知外部（用来刷新发送按钮可用状态） */
  onModeChange?: () => void;
}

type SettingKey = keyof NinferConfig;

interface SettingDef {
  key: SettingKey;
  title: string;
  current: (cfg: NinferConfig) => string;
  choices: () => Array<{ label: string; apply: () => void }>;
}

/** 根菜单最后一项：直接输入参数 */
const TEXT_OPTION_INDEX = 5;

let host: ChatConfigHost | null = null;
let panel: HTMLElement | null = null;
let panelIndex = 0;
let currentItems: SlashItem[] = [];

/**
 * 配置流程状态：
 *   null         未进入
 *   root         选设置（输入数字 + Enter）
 *   value        选具体值（输入数字 + Enter）
 *   text         直接输入参数文本
 */
let mode: { kind: "root" } | { kind: "value"; setting: SettingDef } | { kind: "text" } | null = null;

/** 已输入但还没按 Enter 的数字 */
let pending: number | null = null;
let busy = false;

/* ==================== 设置表 ==================== */

const SETTINGS: SettingDef[] = [
  {
    key: "context",
    title: "上下文",
    current: (cfg) => describeContext(cfg.context),
    choices: () =>
      CONTEXT_CHOICES.map((value) => ({
        label: describeContext(value),
        apply: () => writeConfig({ context: value }),
      })),
  },
  {
    key: "kv",
    title: "KV 压缩",
    current: (cfg) => describeKv(cfg.kv),
    choices: () =>
      KV_CHOICES.map((value) => ({
        label: describeKv(value),
        apply: () => writeConfig({ kv: value }),
      })),
  },
  {
    key: "mtp",
    title: "投机解码 MTP",
    current: (cfg) => (cfg.mtp ? "开" : "关"),
    choices: () => [
      { label: "开", apply: () => writeConfig({ mtp: true }) },
      { label: "关", apply: () => writeConfig({ mtp: false }) },
    ],
  },
  {
    key: "vision",
    title: "视觉读取",
    current: (cfg) => describeVision(cfg.vision),
    choices: () =>
      VISION_CHOICES.map((value) => ({
        label: describeVision(value),
        apply: () => writeConfig({ vision: value }),
      })),
  },
  {
    key: "idle",
    title: "空闲卸载",
    current: (cfg) => describeIdle(cfg.idle),
    choices: () =>
      IDLE_CHOICES.map((value) => ({
        label: describeIdle(value),
        apply: () => writeConfig({ idle: value }),
      })),
  },
];

/* ==================== 菜单文本 ==================== */

const rootMenu = (): string => {
  const cfg = readConfig();
  const lines = [
    "**模型配置**（当前引擎：llama.cpp）",
    "",
    "输入数字后再按 **Enter** 确认，避免误触；`Esc` 返回/退出。",
    "",
    "改完自动重启引擎生效；上下文 / KV / 视觉 / MTP 会写入启动参数。",
    "",
  ];
  SETTINGS.forEach((setting, index) => {
    lines.push(`${index + 1}. ${setting.title} · ${setting.current(cfg)}`);
  });
  lines.push(`${TEXT_OPTION_INDEX + 1}. 直接输入参数`);
  lines.push("", "也可以直接发：`/配置 context=64k kv=int8 mtp=off vision=cpu idle=60`");
  return lines.join("\n");
};

const valueMenu = (setting: SettingDef): string => {
  const lines = [`**${setting.title}**`, "", "输入数字后再按 **Enter** 确认，`Esc` 返回。", ""];
  setting.choices().forEach((choice, index) => {
    lines.push(`${index + 1}. ${choice.label}`);
  });
  return lines.join("\n");
};

const render = (markdown: string): void => {
  host?.render(markdown);
};

/** 清掉输入框里回显的待确认数字 */
const clearEcho = (): void => {
  if (!host) return;
  if (/^\d$/.test(host.input.value.trim())) {
    host.input.value = "";
    host.input.dispatchEvent(new Event("input"));
  }
};

/* ==================== 重启并适配 ==================== */

const applyAndRestart = async (summary: string): Promise<void> => {
  busy = true;
  mode = { kind: "root" };
  pending = null;
  clearEcho();
  render(`${summary}，正在重新启动并自动适配…`);
  try {
    const status = await invoke<{ running: boolean }>("llama_status");
    if (status.running) {
      await restartNinfer();
      render("已按新配置重新适配完成。\n\n" + rootMenu());
    } else {
      render("已保存（当前未运行，下次启动生效）。\n\n" + rootMenu());
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    render(`重新适配失败：${detail}\n\n` + rootMenu());
  } finally {
    busy = false;
  }
};

const applyChoice = (setting: SettingDef, index: number): void => {
  const choice = setting.choices()[index];
  if (!choice) {
    render(`没有第 ${index + 1} 项。\n\n` + valueMenu(setting));
    return;
  }
  choice.apply();
  void applyAndRestart(`已设置 **${setting.title}** → ${choice.label}`);
};

/* ==================== 直接输入参数 ==================== */

/** "64k" / "128" / "8m" → 数字 */
const parseNumber = (raw: string): number | null => {
  const match = /^(\d+(?:\.\d+)?)\s*([kKmM])?$/.exec(raw.trim());
  if (!match) return null;
  const base = Number(match[1]);
  const unit = (match[2] ?? "").toLowerCase();
  if (unit === "k") return Math.round(base * 1024);
  if (unit === "m") return Math.round(base * 1024 * 1024);
  return Math.round(base);
};

/** 兼容中英文键名 */
const KEY_ALIASES: Record<string, SettingKey> = {
  context: "context",
  ctx: "context",
  "上下文": "context",
  kv: "kv",
  "压缩": "kv",
  vision: "vision",
  "视觉": "vision",
  mtp: "mtp",
  idle: "idle",
  "卸载": "idle",
};

/**
 * 解析并应用一段参数文本。
 * 例：`context=64k kv=int8 mtp=off vision=cpu idle=60`
 */
const applyText = (text: string): void => {
  const patch: Partial<NinferConfig> = {};
  const applied: string[] = [];
  const failed: string[] = [];

  for (const token of text.split(/[\s,;]+/).filter(Boolean)) {
    const match = /^([^=]+)=(.+)$/.exec(token);
    if (!match) {
      failed.push(`${token}（缺少 =）`);
      continue;
    }
    const rawKey = (match[1] ?? "").trim().toLowerCase();
    const rawValue = (match[2] ?? "").trim();
    const key = KEY_ALIASES[rawKey];
    if (!key) {
      failed.push(`${token}（未知参数）`);
      continue;
    }

    if (key === "context") {
      // llama 上下文档位：16k / 32k / 64k / 128k
      const value = rawValue.toLowerCase();
      if ((CONTEXT_CHOICES as readonly string[]).includes(value)) {
        patch.context = value;
        applied.push(`上下文=${describeContext(value)}`);
      } else failed.push(`${token}（可选 ${CONTEXT_CHOICES.join("/")}）`);
    } else if (key === "kv") {
      if ((KV_CHOICES as readonly string[]).includes(rawValue)) {
        patch.kv = rawValue;
        applied.push(`KV=${describeKv(rawValue)}`);
      } else failed.push(`${token}（可选 ${KV_CHOICES.join("/")}）`);
    } else if (key === "vision") {
      if ((VISION_CHOICES as readonly string[]).includes(rawValue)) {
        patch.vision = rawValue;
        applied.push(`视觉=${describeVision(rawValue)}`);
      } else failed.push(`${token}（可选 ${VISION_CHOICES.join("/")}）`);
    } else if (key === "mtp") {
      const on = /^(on|1|true|开|是)$/i.test(rawValue);
      const off = /^(off|0|false|关|否)$/i.test(rawValue);
      if (on || off) {
        patch.mtp = on;
        applied.push(`MTP=${on ? "开" : "关"}`);
      } else failed.push(`${token}（用 on/off）`);
    } else if (key === "idle") {
      if (/^(off|0|false|关)$/i.test(rawValue)) {
        patch.idle = 0;
        applied.push("空闲卸载=不卸载");
      } else {
        const n = parseNumber(rawValue);
        if (n && n >= 0) {
          patch.idle = n;
          applied.push(`空闲卸载=${describeIdle(n)}`);
        } else failed.push(`${token}（用 off 或秒数，如 60 / 1m）`);
      }
    }
  }

  if (applied.length === 0) {
    const detail = failed.length > 0 ? `未识别：${failed.join("；")}` : "没有可应用的参数";
    render(`${detail}\n\n示例：\`context=64k kv=rk4v4-e8 mtp=off idle=60 vram=3072 ram=8192\``);
    return;
  }

  writeConfig(patch);
  const failedNote = failed.length > 0 ? `\n\n忽略：${failed.join("；")}` : "";
  void applyAndRestart(`已应用参数：${applied.join("，")}${failedNote}`);
};

/* ==================== 流程 ==================== */

const enterTextMode = (): void => {
  mode = { kind: "text" };
  pending = null;
  host?.onModeChange?.();
  render(
    [
      "**直接输入参数**",
      "",
      "在输入框写好后按 **Enter** 应用，`Esc` 取消。",
      "",
      "示例：`context=64k kv=rk4v4-e8 mtp=off idle=60 vram=3072 ram=8192`",
      "",
      "可用键名：context（上下文）/ kv / mtp / idle（空闲卸载）/ vram（保留显存）/ ram（保留内存）",
    ].join("\n"),
  );
  host?.input.focus();
};

/** 打开配置菜单（由 `/配置` 选择触发） */
export function openConfigMenu(): void {
  closeSlashPanel();
  mode = { kind: "root" };
  pending = null;
  clearEcho();
  host?.onModeChange?.();
  render(rootMenu());
}

export function isConfigActive(): boolean {
  return mode !== null;
}

/** 退出配置流程（不留提示，用于用户直接发消息时静默收尾） */
export function abortConfig(): void {
  if (!mode) return;
  mode = null;
  pending = null;
  host?.onModeChange?.();
}

/**
 * 发送按钮此刻是否必须禁用。
 * 只有两种情况要拦：待确认的单个数字会被误发；直接输入模式下文本是参数不是消息。
 */
export function configBlocksSend(value: string): boolean {
  if (!mode) return false;
  if (mode.kind === "text") return true;
  return /^\d$/.test(value.trim());
}

/** 退出配置流程 */
export function closeConfig(note = "已退出配置。"): void {
  if (!mode) return;
  mode = null;
  pending = null;
  clearEcho();
  host?.onModeChange?.();
  render(note);
}

/**
 * 处理配置流程里的按键。
 * @returns true 表示这次按键已被消费，不应再输入到输入框
 */
export function handleConfigKey(event: KeyboardEvent): boolean {
  if (!mode) return false;

  // Esc：有待确认数字先清掉，其次退回上一层，最后退出
  if (event.key === "Escape") {
    if (pending !== null) {
      pending = null;
      clearEcho();
      return true;
    }
    if (mode.kind === "value") {
      mode = { kind: "root" };
      render(rootMenu());
    } else if (mode.kind === "text") {
      closeConfig("已取消参数输入。");
    } else {
      closeConfig();
    }
    return true;
  }

  if (busy) return true;

  // 直接输入模式：除 Enter/Esc 外都交给输入框正常打字
  if (mode.kind === "text") {
    if (event.key !== "Enter") return false;
    const text = host?.input.value.trim() ?? "";
    if (!text) return true;
    if (host) {
      host.input.value = "";
      host.input.dispatchEvent(new Event("input"));
    }
    applyText(text);
    return true;
  }

  // 数字：只回显到输入框，等 Enter 再确认
  if (/^[1-9]$/.test(event.key)) {
    const digit = Number(event.key);
    const total = mode.kind === "root" ? SETTINGS.length + 1 : mode.setting.choices().length;
    if (digit > total) {
      render(`没有第 ${digit} 项，最多 ${total} 项。\n\n` + (mode.kind === "root" ? rootMenu() : valueMenu(mode.setting)));
      pending = null;
      clearEcho();
      return true;
    }
    pending = digit;
    if (host) {
      host.input.value = String(digit);
      host.input.dispatchEvent(new Event("input"));
    }
    return true;
  }

  // Enter：有待确认项才拦截；否则放行给正常发送，避免配置态把消息吞掉
  if (event.key === "Enter") {
    if (pending === null) return false;
    const digit = pending;
    pending = null;
    clearEcho();

    if (mode.kind === "root") {
      if (digit === TEXT_OPTION_INDEX + 1) {
        enterTextMode();
        return true;
      }
      const setting = SETTINGS[digit - 1];
      if (!setting) return true;
      mode = { kind: "value", setting };
      render(valueMenu(setting));
      return true;
    }

    const setting = mode.setting;
    applyChoice(setting, digit - 1);
    return true;
  }

  return false;
}

/* ==================== `/` 浮层 ==================== */

interface SlashItem {
  id: string;
  label: string;
  desc: string;
  run: () => void;
}

const SLASH_ITEMS: SlashItem[] = [
  {
    id: "config",
    label: "/配置",
    desc: "逐项修改（数字 + Enter 确认）",
    run: () => openConfigMenu(),
  },
  {
    id: "config-text",
    label: "/配置 <参数>",
    desc: "直接写参数，如 context=64k mtp=off",
    run: () => enterTextMode(),
  },
];

const closeSlashPanel = (): void => {
  panel?.remove();
  panel = null;
  panelIndex = 0;
  currentItems = [];
};

const paintPanel = (): void => {
  if (!host) return;
  const items = currentItems;
  if (items.length === 0) {
    closeSlashPanel();
    return;
  }
  if (!panel) {
    panel = document.createElement("div");
    panel.className = "mori-skill-panel";
    panel.style.position = "fixed";
    document.body.appendChild(panel);
  }
  panel.textContent = "";
  const head = document.createElement("div");
  head.className = "mori-skill-head";
  head.textContent = "快捷指令";
  panel.appendChild(head);

  items.forEach((item, index) => {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "mori-skill-item";
    const body = document.createElement("div");
    body.className = "mori-skill-body";
    const nameRow = document.createElement("div");
    nameRow.className = "mori-skill-row";
    const name = document.createElement("span");
    name.className = "mori-skill-name";
    name.textContent = `${index + 1}. ${item.label}`;
    nameRow.appendChild(name);
    const desc = document.createElement("div");
    desc.className = "mori-skill-desc";
    desc.textContent = item.desc;
    body.append(nameRow, desc);
    row.appendChild(body);
    row.addEventListener("mousedown", (event) => {
      event.preventDefault();
      closeSlashPanel();
      if (host) {
        host.input.value = "";
        host.input.dispatchEvent(new Event("input"));
        host.input.focus();
      }
      item.run();
    });
    panel?.appendChild(row);
    if (index === panelIndex) row.classList.add("is-active");
  });

  const rect = host.input.getBoundingClientRect();
  const width = Math.max(260, Math.min(rect.width, 420));
  panel.style.width = `${width}px`;
  panel.style.left = `${Math.max(8, rect.left)}px`;
  const height = panel.offsetHeight;
  panel.style.top = `${Math.max(8, rect.top - height - 8)}px`;
};

/** 由 chat-page 在输入变化时调用：以 `/` 开头就浮出候选 */
export function handleSlashInput(value: string): void {
  if (mode) {
    closeSlashPanel();
    return;
  }
  const trimmed = value.trimStart();
  if (!trimmed.startsWith("/") || trimmed.includes(" ")) {
    closeSlashPanel();
    return;
  }
  const query = trimmed.slice(1).toLowerCase();
  currentItems = SLASH_ITEMS.filter(
    (item) => query === "" || item.label.slice(1).toLowerCase().startsWith(query),
  );
  panelIndex = 0;
  paintPanel();
}

/**
 * 浮层打开时的按键处理（上下移动、回车选中、Esc 关闭）。
 * @returns true 表示已消费
 */
export function handleSlashKey(event: KeyboardEvent): boolean {
  if (mode || !panel) return false;
  const items = currentItems;
  if (event.key === "Escape") {
    closeSlashPanel();
    return true;
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    if (items.length === 0) return false;
    const delta = event.key === "ArrowDown" ? 1 : -1;
    panelIndex = (panelIndex + delta + items.length) % items.length;
    paintPanel();
    return true;
  }
  if (event.key === "Enter") {
    const item = items[panelIndex];
    if (!item) return false;
    event.preventDefault();
    closeSlashPanel();
    if (host) {
      host.input.value = "";
      host.input.dispatchEvent(new Event("input"));
      host.input.focus();
    }
    item.run();
    return true;
  }
  return false;
}

/** 初始化：绑定输入框与渲染回调 */
export function initChatConfig(nextHost: ChatConfigHost): void {
  host = nextHost;
}

/** 输入框失焦时收起浮层 */
export function dismissSlashPanel(): void {
  closeSlashPanel();
}

/**
 * 主动弹出 `/` 候选（工具栏「模型」按钮用）。
 * 等价于在输入框敲一个 `/`，不直接进配置流程。
 */
export function openSlashPanel(): void {
  if (!host) return;
  host.input.focus();
  host.input.value = "/";
  host.input.dispatchEvent(new Event("input"));
  handleSlashInput("/");
}

/** 处理一条以 `/配置` 开头的文本（从输入框直接发送时调用） */
export function submitSlashText(text: string): boolean {
  const trimmed = text.trim();
  const direct = /^\/(?:配置|config)\s+(.+)$/.exec(trimmed);
  if (direct?.[1]) {
    // 直接带参数：不进菜单，避免先刷一屏根菜单
    mode = { kind: "text" };
    pending = null;
    host?.onModeChange?.();
    applyText(direct[1]);
    return true;
  }
  if (/^\/(?:配置|config)$/.test(trimmed)) {
    openConfigMenu();
    return true;
  }
  return false;
}
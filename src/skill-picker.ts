/**
 * skill-picker.ts — 输入框输入 `/` 唤起「技能 / 配置」选择
 *
 * 交互：
 *   · 输入框为空时按 `/` 打开面板（`/` 会正常留在输入框里）
 *   · ↑ / ↓ 移动、Enter 确认、Esc 关闭，也可以直接点选
 *   · 选技能：写入 localStorage，更新副标签栏上的当前技能标签
 *   · 选「模型配置」：跳到对话页并展开 `/配置` 数字菜单
 *
 * 选中的技能会在发送消息时注入到 prompt 开头（见 dsh-client.ts）。
 * 这里只负责"选哪个"，不负责注入。
 */

import {
  PRESETS,
  getActivePresetId,
  setActivePresetId,
  type Preset,
} from "./presets";

/* ==================== 状态 ==================== */

let panel: HTMLElement | null = null;
let activeIndex = 0;
let anchorInput: HTMLTextAreaElement | null = null;

/** 面板条目：一条固定的「模型配置」+ 若干技能 */
type Entry = { kind: "config" } | { kind: "preset"; preset: Preset };

const entries = (): Entry[] => [
  { kind: "config" },
  ...PRESETS.map((preset) => ({ kind: "preset", preset }) as Entry),
];

/* ==================== 面板 ==================== */

const closePanel = (): void => {
  panel?.remove();
  panel = null;
  anchorInput = null;
};

const applyActiveClass = (): void => {
  if (!panel) return;
  const items = panel.querySelectorAll<HTMLElement>(".mori-skill-item");
  items.forEach((el, i) => {
    el.classList.toggle("is-active", i === activeIndex);
  });
  const cur = items[activeIndex];
  cur?.scrollIntoView({ block: "nearest" });
};

/** 把输入框里用于唤起面板的 `/`（可能带查询）清掉 */
const clearSlash = (input: HTMLTextAreaElement | null): void => {
  if (!input) return;
  // 面板只从空输入框按 `/` 打开，所以此时框内内容一定是斜杠查询
  if (input.value.trim().startsWith("/")) {
    input.value = "";
    input.dispatchEvent(new Event("input"));
  }
};

/** 选「模型配置」：跳到对话页再展开数字菜单 */
const openModelConfig = (): void => {
  // 动态 import：chat-page 依赖本模块的调用链不宜成环
  void (async () => {
    const [{ openChat, isChatOpen }, config] = await Promise.all([
      import("./chat-page"),
      import("./chat-config"),
    ]);
    if (!isChatOpen()) await openChat();
    config.openConfigMenu();
  })();
};

const choose = (entry: Entry): void => {
  // 先留住输入框引用：closePanel 会把 anchorInput 清空
  const input = anchorInput;
  if (entry.kind === "config") {
    clearSlash(input);
    closePanel();
    openModelConfig();
    return;
  }
  setActivePresetId(entry.preset.id);
  clearSlash(input);
  closePanel();
  input?.focus();
};

const buildPanel = (input: HTMLTextAreaElement): HTMLElement => {
  const box = document.createElement("div");
  box.className = "mori-skill-panel";
  box.setAttribute("role", "listbox");

  const head = document.createElement("div");
  head.className = "mori-skill-head";
  head.textContent = "选择技能或配置";
  box.appendChild(head);

  const current = getActivePresetId();
  entries().forEach((entry, i) => {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "mori-skill-item" + (i === activeIndex ? " is-active" : "");
    item.setAttribute("role", "option");

    const body = document.createElement("span");
    body.className = "mori-skill-body";

    const row = document.createElement("span");
    row.className = "mori-skill-row";
    const name = document.createElement("span");
    name.className = "mori-skill-name";
    row.appendChild(name);

    let description: string;
    if (entry.kind === "config") {
      name.textContent = "模型配置";
      const badge = document.createElement("span");
      badge.className = "mori-skill-badge";
      badge.textContent = "配置";
      row.appendChild(badge);
      description = "改上下文 / KV 压缩 / MTP / 卸载与显存内存预算";
    } else {
      name.textContent = entry.preset.title;
      if (entry.preset.badge) {
        const badge = document.createElement("span");
        badge.className = "mori-skill-badge";
        badge.textContent = entry.preset.badge;
        row.appendChild(badge);
      }
      description = entry.preset.description;
      if (entry.preset.id === current) item.classList.add("is-current");
    }
    body.appendChild(row);

    const desc = document.createElement("span");
    desc.className = "mori-skill-desc";
    desc.textContent = description;
    body.appendChild(desc);

    item.appendChild(body);
    item.addEventListener("mouseenter", () => {
      activeIndex = i;
      applyActiveClass();
    });
    item.addEventListener("click", (e) => {
      e.stopPropagation();
      choose(entry);
    });

    box.appendChild(item);
  });

  const foot = document.createElement("div");
  foot.className = "mori-skill-foot";
  foot.textContent = "↑↓ 选择 · Enter 确认 · Esc 取消";
  box.appendChild(foot);

  document.body.appendChild(box);

  // 定位：输入卡片上方，宽度收窄（不要跟卡片一样宽）
  const wrap = input.closest(".mori-prompt-wrap") ?? input;
  const card = wrap.closest(".mori-input-card") ?? wrap;
  const cr = card.getBoundingClientRect();
  const br = box.getBoundingClientRect();
  const width = Math.min(360, Math.max(260, Math.round(cr.width)));
  box.style.width = `${width}px`;
  box.style.position = "fixed";
  const left = Math.min(Math.round(cr.left), window.innerWidth - width - 8);
  box.style.left = `${Math.max(8, left)}px`;
  const top = cr.top - br.height - 8;
  box.style.top = `${Math.round(top >= 8 ? top : Math.max(8, cr.top + 8))}px`;

  return box;
};

const openPanel = (input: HTMLTextAreaElement): void => {
  closePanel();
  anchorInput = input;
  // 默认落在「模型配置」上，和技能列表一样可以上下选
  activeIndex = 0;
  panel = buildPanel(input);
};

/* ==================== 键盘 ==================== */

const onKeyDown = (e: KeyboardEvent): void => {
  const input = e.currentTarget as HTMLTextAreaElement;
  const list = entries();

  // 面板打开时：拦截上下与确认键
  if (panel) {
    if (e.key === "Escape") {
      e.preventDefault();
      closePanel();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      activeIndex = (activeIndex + 1) % list.length;
      applyActiveClass();
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      activeIndex = (activeIndex - 1 + list.length) % list.length;
      applyActiveClass();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      const entry = list[activeIndex];
      if (entry) choose(entry);
      return;
    }
  }

  // 输入框为空时按 `/` 唤起面板；字符照常写入，不清空用户输入
  if (e.key === "/" && !panel && input.value.length === 0) {
    openPanel(input);
  }
};

/* ==================== 初始化 ==================== */

export function initSkillPicker(): void {
  const input = document.getElementById("mori-prompt") as HTMLTextAreaElement | null;
  if (!input) return;

  input.addEventListener("keydown", onKeyDown);

  // 输入框被清空（或不再以 / 开头）时收起面板
  input.addEventListener("input", () => {
    if (panel && !input.value.startsWith("/")) closePanel();
  });

  // 失焦 / 点外部关闭
  input.addEventListener("blur", () => {
    // 延迟一点，避免点击面板项时先触发 blur 把面板关掉
    window.setTimeout(() => {
      if (!panel) return;
      const focused = document.activeElement;
      if (focused && panel.contains(focused)) return;
      closePanel();
    }, 120);
  });
  document.addEventListener("click", (e) => {
    if (!panel) return;
    const t = e.target;
    if (t instanceof Node && (panel.contains(t) || t === input)) return;
    closePanel();
  });
  window.addEventListener("resize", () => closePanel());
}
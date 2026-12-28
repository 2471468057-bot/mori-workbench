/**
 * input-tools.ts — 输入卡片工具栏与副标签页的交互
 *
 * 现状：这些按钮之前只是装饰，没有任何点击处理。
 * 本模块补上真实交互：
 *   · 对话 / Harness 两个 tab 可切换（高亮 + 记忆选择）
 *   · 工具栏各按钮点击有明确反馈（菜单 / 提示）
 *
 * 注意：MORI 当前跑 DSH 的 sdk profile，没有模型切换、附件上传的接口，
 * 所以这里只做「界面可用」：tab 真切换、按钮弹出可选项或给出说明，
 * 不假装已经改了后端配置。
 */

import {
  THINK_LEVELS,
  readThinkLevel,
  writeThinkLevel,
  getThinkLevel,
} from "./think-level";
import {
  currentModel,
  loadLocalModels,
  setCurrentModel,
  type LocalModel,
} from "./models";
import { restartNinfer } from "./ninfer-config";
import { readLlamaStatus } from "./model-switch";
import { invoke } from "@tauri-apps/api/core";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;

/* ==================== 副标签页：对话 / Harness ==================== */

/* ==================== 通用小菜单 ==================== */

let openMenu: HTMLElement | null = null;
let openAnchor: HTMLElement | null = null;

const closeMenu = (): void => {
  openMenu?.remove();
  openMenu = null;
  openAnchor = null;
};

interface Option {
  label: string;
  desc?: string;
  onPick?: () => void;
  active?: boolean;
}

/* ==================== 工具栏 ==================== */

/** 更新工具栏按钮文字（保留末尾的 caret svg） */
const setToolLabel = (btn: HTMLElement, label: string): void => {
  const svgs = btn.querySelectorAll("svg");
  const caret = svgs[svgs.length - 1];
  btn.textContent = label;
  if (caret) btn.appendChild(caret);
};

/** 把选中的模型名同步到主页、对话页与画布 Agent 的模型按钮 */
const syncModelLabels = (name: string): void => {
  const home = document.getElementById("mori-model-label");
  if (home) home.textContent = name;
  const chat = document.getElementById("mori-chat-model");
  if (chat) chat.textContent = name;
  const agent = document.getElementById("mori-ca-model");
  if (agent) agent.textContent = name;
};

/**
 * 选中模型后「只记住选择 + 停掉当前引擎」，不立即加载新模型。
 *
 * 之前这里会 switchModel → llama_stop + llama_start，把 8.5GB 模型整块读进显存，
 * 点一下模型选择就卡死。现在改为惰性加载：停掉旧实例释放显存，
 * 真正用新模型加载留到下次发消息时由 ensureNinfer 按当前选择自动启动。
 */
const stopEngineForLazySwitch = async (): Promise<void> => {
  try {
    const s = await readLlamaStatus();
    if (s?.running) await invoke("llama_stop");
  } catch {
    /* 本来就没跑 */
  }
};

const openOptionMenu = (anchor: HTMLElement, title: string, options: Option[]): void => {
  if (openAnchor === anchor) {
    closeMenu();
    return;
  }
  closeMenu();

  const menu = document.createElement("div");
  menu.className = "mori-menu";

  const head = document.createElement("div");
  head.className = "mori-menu-head";
  head.textContent = title;
  menu.appendChild(head);

  for (const opt of options) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "mori-menu-item" + (opt.active ? " is-active" : "");
    const check = document.createElement("span");
    check.className = "mori-menu-check";
    check.textContent = opt.active ? "✓" : "";
    const body = document.createElement("span");
    body.className = "mori-menu-body";
    const name = document.createElement("span");
    name.className = "mori-menu-name";
    name.textContent = opt.label;
    body.appendChild(name);
    if (opt.desc) {
      const d = document.createElement("span");
      d.className = "mori-menu-desc";
      d.textContent = opt.desc;
      body.appendChild(d);
    }
    item.append(check, body);
    item.addEventListener("click", (e) => {
      e.stopPropagation();
      opt.onPick?.();
      closeMenu();
    });
    menu.appendChild(item);
  }

  document.body.appendChild(menu);
  const br = anchor.getBoundingClientRect();
  const mr = menu.getBoundingClientRect();
  // 优先向上弹（工具栏在页面下方），空间不足再向下
  const upTop = br.top - mr.height - 6;
  menu.style.position = "fixed";
  menu.style.top = `${Math.round(upTop >= 8 ? upTop : Math.min(br.bottom + 6, window.innerHeight - mr.height - 8))}px`;
  let left = Math.round(br.left + br.width / 2 - mr.width / 2);
  left = Math.max(8, Math.min(left, window.innerWidth - mr.width - 8));
  menu.style.left = `${left}px`;

  openMenu = menu;
  openAnchor = anchor;
};

/* ==================== 工具栏按钮 ==================== */

/** 找出带某个文字/标题的工具栏按钮 */
const toolByTitle = (title: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`.mori-input-tools .mori-tool[title="${title}"]`);

/** 按钮就绪回调：给工具栏补上可点击行为 */
function bindTools(): void {
  // 主页工具栏与聊天页工具栏 DOM 结构不同，但交互应当一致，两处都绑定。
  // 底部状态条只绑显式声明了菜单的项（工作区按钮由 workspace-ui 单独处理）。
  const tools = Array.from(
    document.querySelectorAll<HTMLElement>(
      ".mori-input-tools .mori-tool, .mori-chat-tools .mori-chat-tool, .mori-chat-statusbar .mori-chat-sublink[data-mori-menu]",
    ),
  );

  for (const tool of tools) {
    // 已经绑定过就跳过
    if (tool.dataset.bound === "1") continue;
    tool.dataset.bound = "1";

    const title = tool.getAttribute("title") ?? "";
    const text = tool.textContent?.trim() ?? "";

    // 思考等级按钮（主页与聊天页各一个）：按存储的档位初始化文字
    if (title === "思考等级") setToolLabel(tool, getThinkLevel(readThinkLevel()).label);

    tool.addEventListener("click", (e) => {
      e.stopPropagation();

      // 模型选择：只认 title，不能用文字匹配——
      // 「思考等级」按钮的显示文字也是 Pro，会被误伤。
      if (title === "模型") {
        // 「模型」只负责选模型；改参数请到输入框敲 `/配置`。
        void (async () => {
          const models = await loadLocalModels();
          if (models.length === 0) {
            openOptionMenu(tool, "选择模型", [
              { label: "未找到本地模型", desc: "把 .strata / .gguf 放到桌面或下载目录" },
            ]);
            return;
          }
          const active = currentModel(models);
          openOptionMenu(
            tool,
            "选择模型",
            models.map((m) => ({
              label: m.short,
              desc: `GGUF · ${m.sizeGb.toFixed(1)} GB · ${m.id}`,
              active: m.path === active?.path,
              onPick: () => {
                setCurrentModel(m.path);
                syncModelLabels(m.short);
                // 只记住选择、停掉旧引擎（不加载新模型，避免一点就卡）
                void stopEngineForLazySwitch();
              },
            })),
          );
        })();
        return;
      }

      if (title === "添加" || text === "+") {
        openOptionMenu(tool, "添加内容", [
          { label: "上传文件", desc: "当前版本暂不支持附件上传" },
          { label: "引用工作区文件", desc: "在输入框里输入 @ 引用" },
          { label: "插入技能", desc: "输入 / 唤起技能列表" },
        ]);
        return;
      }

      // 思考等级：全中文，六个档位，选完更新按钮文字
      if (title === "思考等级") {
        const cur = readThinkLevel();
        openOptionMenu(
          tool,
          "思考等级",
          THINK_LEVELS.map((lv) => ({
            label: lv.label,
            desc: lv.desc,
            active: lv.value === cur,
            onPick: () => {
              writeThinkLevel(lv.value);
              setToolLabel(tool, lv.label);
            },
          })),
        );
        return;
      }

      if (title === "图片") {
        openOptionMenu(tool, "图片", [
          { label: "选择本地图片", desc: "当前版本暂不支持" },
          { label: "粘贴截图", desc: "可直接 Ctrl+V 粘贴到输入框" },
        ]);
        return;
      }

      if (title === "文档") {
        openOptionMenu(tool, "文档", [
          { label: "上传文档", desc: "当前版本暂不支持" },
          { label: "引用工作区文档", desc: "在输入框里输入 @ 引用" },
        ]);
        return;
      }

      if (title === "列表") {
        openOptionMenu(tool, "输入格式", [
          { label: "普通文本", active: true },
          { label: "待办清单" },
          { label: "代码片段" },
        ]);
        return;
      }

      // 状态条里的审批策略：MORI 暂未接后端，按「界面可用」给说明性选项。
      if (tool.dataset.moriMenu === "approval") {
        openOptionMenu(tool, "请求批准", [
          { label: "每次询问", desc: "工具调用前逐个确认（当前）", active: true },
          { label: "自动批准", desc: "不再询问，直接执行" },
          { label: "全部拒绝", desc: "拒绝一切工具调用" },
        ]);
        return;
      }

    });
  }
}

/* ==================== 初始化 ==================== */

export function initInputTools(): void {
  // 副标签栏只保留 Harness，不再需要 tab 切换

  // 工具栏
  bindTools();

  // 3) 点外部 / Esc 关闭菜单
  document.addEventListener("click", (e) => {
    if (!openMenu) return;
    const t = e.target;
    if (t instanceof Node && (openMenu.contains(t) || openAnchor?.contains(t))) return;
    closeMenu();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && openMenu) closeMenu();
  });
  window.addEventListener("resize", () => closeMenu());
}

/** 供页面切换后重新绑定（工具栏可能被重建） */
export function refreshInputTools(): void {
  bindTools();
}

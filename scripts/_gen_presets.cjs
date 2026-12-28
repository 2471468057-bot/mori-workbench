// 从用户的 DSH 预设配置生成 src/presets.ts（含每个模式的可注入「技能」文本）
const fs = require("fs");

const SRC = "D:\\Desktop\\新建 文本文档.txt";
const OUT = "G:\\_ref-mori-legacy\\hypergryph-launcher\\src\\presets.ts";

const cfg = JSON.parse(fs.readFileSync(SRC, "utf8"));
// 删除 DSH 固定的「内置」模式（standard / ptc / minimal / cordis），
// 只保留「推荐」与「创作台」两个可作为技能选择的模式。
const presets = (cfg.presets || []).filter((p) => p.badge !== "内置");
const def = cfg.defaultPreset || (presets[0] && presets[0].id) || "standard";

const q = (s) => JSON.stringify(String(s));

/* 插件 id -> 能力取向。按出现顺序输出，用于给没有 instructions 的模式补内容。 */
const PLUGIN_CAPS = [
  [/^persona$/, "遵循该模式的身份与语气"],
  [/^agent-instructions$/, "按该模式的工作方式行事"],
  [/^tool-(bash|pwsh|win-bash)$/, "执行本机命令"],
  [/^tool-fs$/, "读写工作区文件"],
  [/^tool-fs-search$/, "搜索文件内容"],
  [/^tool-jobs$/, "管理后台任务"],
  [/^(tool-skill|skill-filesystem)$/, "加载并使用技能"],
  [/^(tool-goal|command-goal)$/, "维护长期目标"],
  [/^tool-todo$/, "拆分并跟踪待办"],
  [/^tool-ask-user$/, "必要时向用户确认"],
  [/^(compaction-basic|command-compact|tool-result-pruner)$/, "压缩与裁剪上下文"],
  [/^tool-facts$/, "记录关键事实"],
  [/^tool-run-code$/, "用代码批量编排操作"],
  [/^tool-web$/, "访问网页资料"],
  [/^tool-preset-author$/, "编写自定义预设"],
];

function capsOf(plugins) {
  const out = [];
  for (const p of plugins) {
    for (const [re, label] of PLUGIN_CAPS) {
      if (re.test(p)) {
        if (!out.includes(label)) out.push(label);
        break;
      }
    }
  }
  return out;
}

const rows = presets.map((p) => {
  const parts = [
    `    id: ${q(p.id)}`,
    `    title: ${q(p.title)}`,
    `    badge: ${q(p.badge || "")}`,
    `    description: ${q(p.description || "")}`,
  ];
  if (p.instructions) parts.push(`    instructions: ${q(p.instructions)}`);
  parts.push(`    plugins: ${JSON.stringify(p.plugins || [])}`);
  parts.push(`    capabilities: ${JSON.stringify(capsOf(p.plugins || []))}`);
  return `  {\n${parts.join(",\n")},\n  },`;
});

const body = `/**
 * presets.ts — 对话模式（预设）清单 + 可注入的「技能」文本
 *
 * 内容由 scripts/_gen_presets.cjs 从用户的 DSH 预设配置生成，不要手改。
 *
 * 用途：
 *   · 副标签栏「模式」菜单的数据源
 *   · 发送消息时把所选模式当作一段「技能」注入到 prompt 开头
 *
 * 说明：MORI 走 DSH 的 sdk profile，工具集由运行环境固定，
 * 所以这里只注入工作方式与能力取向，不声称拥有未提供的工具。
 */

export interface Preset {
  id: string;
  title: string;
  badge: string;
  description: string;
  /** 该模式原始的完整行为指引；只有部分预设带 */
  instructions?: string;
  plugins: string[];
  /** 从 plugins 推导出的能力取向，用于补齐没有 instructions 的模式 */
  capabilities: string[];
}

export const PRESETS: Preset[] = [
${rows.join("\n")}
];

/** 与配置里的 defaultPreset 一致 */
export const DEFAULT_PRESET_ID = ${q(def)};

const STORE_KEY = "mori:studio-mode:v1";

export function getActivePresetId(): string {
  try {
    const v = localStorage.getItem(STORE_KEY);
    if (v && PRESETS.some((p) => p.id === v)) return v;
  } catch {
    /* 忽略 */
  }
  return DEFAULT_PRESET_ID;
}

export function setActivePresetId(id: string): void {
  try {
    localStorage.setItem(STORE_KEY, id);
  } catch {
    /* 忽略 */
  }
}

export function getActivePreset(): Preset {
  const id = getActivePresetId();
  return PRESETS.find((p) => p.id === id) ?? PRESETS[0];
}

/**
 * 把某个模式拼成一段可直接注入 prompt 的「技能」文本。
 *
 * 结构：
 *   【当前模式：名称】
 *   定位：<description>
 *   能力取向：<capabilities>
 *   <instructions 原文，若有>
 *   运行环境说明（避免模型假装拥有工具）
 */
export function buildPresetSkill(id?: string): string {
  const preset =
    PRESETS.find((p) => p.id === (id ?? getActivePresetId())) ?? PRESETS[0];
  if (!preset) return "";

  const lines: string[] = [
    \`【当前模式：\${preset.title}】\`,
    \`定位：\${preset.description}\`,
  ];

  if (preset.capabilities.length) {
    lines.push(\`能力取向：\${preset.capabilities.join("；")}。\`);
  }

  if (preset.instructions) {
    lines.push("");
    lines.push(preset.instructions);
  }

  lines.push("");
  lines.push(
    "当前会话实际可用的工具由运行环境决定：只使用工具列表里确实存在的工具，" +
      "不要声称拥有未提供的工具，也不要把「能力取向」当作已授权的操作。",
  );

  return lines.join("\\n") + "\\n\\n---\\n\\n";
}

/** 兼容旧调用名 */
export const buildPresetPreamble = buildPresetSkill;
`;

fs.writeFileSync(OUT, body, "utf8");
console.log("presets:", presets.length, "default:", def);
for (const p of presets) {
  const caps = capsOf(p.plugins || []);
  console.log(`  ${p.id.padEnd(18)} caps=${caps.length}  instr=${p.instructions ? "yes" : "no"}`);
}
console.log("bytes:", body.length);
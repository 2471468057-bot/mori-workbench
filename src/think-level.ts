/**
 * think-level.ts — 思考等级的唯一定义处
 *
 * 四档：智能（默认，不传参数）+ 快速 / 深度 / 极限。
 * 菜单高度按四档预算，保证全部选项一屏显示、不出现滚动条。
 *
 * 真正生效的两个途径：
 *   1. 每次启动 DSH 运行时，把当前档位的 effort 作为 `reasoningEffort`
 *      传给 initialize —— profile 里已为模型声明了 reasoningEfforts，
 *      网关会收到对应的 `reasoning_effort`。
 *   2. 会话中切换档位时，在下一条消息前注入一段思考要求，
 *      让模型立刻改变行为，不必重启运行时。
 */

export interface ThinkLevel {
  /** 显示名 */
  label: string;
  /** 一句话说明 */
  desc: string;
  /** 存储值 */
  value: string;
  /**
   * 传给 initialize 的 reasoningEffort。
   * 空字符串表示不传参数，使用网关默认行为。
   */
  effort: "" | "minimal" | "low" | "medium" | "high";
  /** 注入给模型的行为要求 */
  directive: string;
}

export const THINK_LEVELS: ThinkLevel[] = [
  {
    label: "智能",
    desc: "默认档，按任务难度自动权衡",
    value: "auto",
    effort: "",
    directive: "按任务难度自行决定思考深度：简单任务直接答，复杂任务先规划再动手。",
  },
  {
    label: "快速",
    desc: "最少思考，优先快出结果",
    value: "fast",
    effort: "minimal",
    directive: "尽量少思考，直接给出结果。不要展开推理过程，不要列举多种方案。",
  },
  {
    label: "深度",
    desc: "先规划再执行，会验证结果",
    value: "deep",
    effort: "medium",
    directive: "回答前先拆解问题并列出步骤，执行后再检查结果是否正确。",
  },
  {
    label: "极限",
    desc: "最慢，多轮自查，适合难题",
    value: "max",
    effort: "high",
    directive:
      "使用尽可能充分的思考：拆解问题、列出假设、考虑边界情况与反例，完成后重新检查一遍再给结论。",
  },
];

const STORE_KEY = "mori:think-level:v1";

export function readThinkLevel(): string {
  try {
    return localStorage.getItem(STORE_KEY) ?? "auto";
  } catch {
    return "auto";
  }
}

export function writeThinkLevel(value: string): void {
  try {
    localStorage.setItem(STORE_KEY, value);
  } catch {
    /* 忽略 */
  }
}

export function getThinkLevel(value?: string): ThinkLevel {
  const v = value ?? readThinkLevel();
  return THINK_LEVELS.find((lv) => lv.value === v) ?? THINK_LEVELS[0];
}

/** 当前档位要传给 initialize 的 effort；空串表示不传 */
export function currentReasoningEffort(): string {
  return getThinkLevel().effort;
}

/** 注入用的思考要求文本 */
export function buildThinkDirective(value?: string): string {
  const lv = getThinkLevel(value);
  return `【思考等级：${lv.label}】${lv.directive}\n\n`;
}
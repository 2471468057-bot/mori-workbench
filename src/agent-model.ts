/**
 * agent-model.ts — 内置 Agent 的模型管理（商汤 SenseNova）
 *
 * 用户 2026-12-13 要求：内部 Agent 使用商汤 SenseNova API
 * （https://token.sensenova.cn/v1），不再走本机 llama.cpp。
 *
 * 本机 LLM 仍保留给「优化提示词」等本地功能（prompt-panel 直接 fetch llama-server，
 * 不走 DSH），所以这里只管 Agent 对话用哪个云端模型。
 *
 * 模型选择存 localStorage（mori:agent-model:v1），
 * DSH 初始化（dsh-client.initDsh）和 Agent 面板的模型菜单都读它。
 */

import { invoke } from "@tauri-apps/api/core";

/** 商汤 SenseNova 接口地址（OpenAI 兼容） */
export const SENSENOVA_BASE = "https://token.sensenova.cn/v1";
/**
 * 商汤 API key：不写死在源码里（仓库公开会泄露）。
 * 优先读 localStorage（配置页保存），其次读构建期环境变量。
 */
const KEY_STORE = "mori:sensenova-key";
export function getSenseNovaKey(): string {
  try {
    const saved = localStorage.getItem(KEY_STORE);
    if (saved) return saved;
  } catch { /* ignore */ }
  const envKey = (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_SENSENOVA_KEY;
  return envKey || "";
}
export const SENSENOVA_KEY = getSenseNovaKey();

/** 默认模型（商汤自家 flash，速度快；菜单里可换 kimi-k3 / deepseek-flash 等） */
export const AGENT_DEFAULT_MODEL = "sensenova-6.8-flash";

const STORE_KEY = "mori:agent-model:v1";

/** 当前 Agent 选中的模型 id */
export function getAgentModel(): string {
  try {
    return localStorage.getItem(STORE_KEY) || AGENT_DEFAULT_MODEL;
  } catch {
    return AGENT_DEFAULT_MODEL;
  }
}

/** 记住 Agent 模型选择 */
export function setAgentModel(id: string): void {
  try {
    if (id) localStorage.setItem(STORE_KEY, id);
  } catch {
    /* 隐私模式忽略 */
  }
}

/**
 * 拉取商汤可用模型列表（走后端 api_fetch_models，绕开 WebView CORS）。
 * 失败时退回默认模型，保证菜单永远有东西可选。
 */
export async function listAgentModels(): Promise<string[]> {
  try {
    const ids = await invoke<string[]>("api_fetch_models", {
      baseUrl: SENSENOVA_BASE,
      apiKey: getSenseNovaKey(),
    });
    if (Array.isArray(ids) && ids.length) return ids;
  } catch {
    /* 网络/限流失败：退回默认 */
  }
  return [AGENT_DEFAULT_MODEL];
}

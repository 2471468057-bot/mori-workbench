/**
 * model-switch.ts — 切换模型
 *
 * 只保留 llama.cpp 一个后端后，切模型就是「停掉旧的 → 用新模型重启」，
 * 不再需要在 Strata / llama 之间切换引擎。
 */

import { invoke } from "@tauri-apps/api/core";
import { setCurrentModel, type LocalModel } from "./models";

export interface SwitchResult {
  ok: boolean;
  message: string;
}

/** 读 llama 后端状态（供状态区显示） */
export async function readLlamaStatus(): Promise<{
  running: boolean;
  ready: boolean;
  port: number;
  model: string | null;
  logTail?: string[];
} | null> {
  try {
    return await invoke("llama_status");
  } catch {
    return null;
  }
}

/**
 * 切换到某个模型：记录选择 → 停掉当前实例 → 用新模型重启。
 */
export async function switchModel(model: LocalModel): Promise<SwitchResult> {
  setCurrentModel(model.path);
  try {
    await invoke("llama_stop");
  } catch {
    /* 本来就没跑 */
  }
  try {
    await invoke("llama_start", {
      cfg: {
        modelPath: model.path,
        context: 131072,
        gpuLayers: 99,
        ncmoe: 12,
        cmoe: false,
        specType: "ngram-simple",
        kvType: "q4_0",
        port: 8081,
        alias: model.id,
      },
    });
    return { ok: true, message: `已加载 ${model.short}` };
  } catch (e) {
    return {
      ok: false,
      message: `加载失败：${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

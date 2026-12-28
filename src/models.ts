/**
 * models.ts — 本机模型清单（主页 / 对话页 / 画布 Agent 的模型菜单共用）
 *
 * 2026-12-06 起只保留 llama.cpp 一个后端，所以这里只扫 llama_models
 * （Strata 相关代码已按用户要求全部移除）。
 *
 * 扫描范围由 Rust 侧 llama_models 决定：各盘 Desktop / Downloads、
 * Documents\MORI\models，并过滤掉起草器（DSpark）、视觉投影（mmproj）、
 * 嵌入模型（embed）这类不能单独加载的文件。
 */

import { invoke } from "@tauri-apps/api/core";

export interface ModelFile {
  path: string;
  fileName: string;
  label: string;
  sizeGb: number;
  kind: "strata" | "gguf";
  modifiedMs?: number;
}

export interface LocalModel extends ModelFile {
  /** 传给 DSH 的 model id（必须与 profile 里声明的一致） */
  id: string;
  /** 按钮上显示的短名 */
  short: string;
}

const KEY = "mori.model.path";

/**
 * 从文件名推导 DSH model id。
 *
 * llama-server 会接受任意 model 名（实测传不存在的名字也能正常推理），
 * 所以这里可以放心按文件名生成 id，不必在 profile 里一个一个声明。
 * 生成规则：小写、非字母数字换短横线、去掉首尾短横线。
 */
function modelIdOf(file: ModelFile): string {
  const base = file.label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || "local-model";
}

/**
 * 按钮上显示的短名。
 *
 * 自适应：从文件名里抽「模型名 + 参数量 + 量化」这几段，
 * 不去维护一个写死的对照表——用户往目录里放什么就显示什么。
 */
function shortOf(file: ModelFile): string {
  const raw = file.label;
  const lower = raw.toLowerCase();

  // 参数量：15B / 27B / 7b 这类
  const size = /\b(\d+(?:\.\d+)?)\s*[bB]\b/.exec(raw);
  // 量化：Q4_K_M / Q8_0 / IQ3_XS 这类
  const quant = /\b(I?Q\d+(?:_[A-Z0-9]+)*)\b/i.exec(raw);
  // 家族名：取第一段（到第一个 - 或空格或量化标记为止）
  const family = raw
    .split(/[-_\s]/)[0]
    .replace(/\.gguf$/i, "")
    .trim();

  const parts: string[] = [];
  if (family) parts.push(family);
  if (size) parts.push(`${size[1]}B`);
  if (quant) parts.push(quant[1].toUpperCase());

  const built = parts.join(" · ");
  if (built.length >= 4) return built;
  // 实在抽不出来就退回文件名（截断）
  return raw.length > 24 ? `${raw.slice(0, 24)}…` : raw;
}

let cache: LocalModel[] = [];

/** 扫描本机模型（结果缓存，刷新页面才会重扫） */
export async function loadLocalModels(): Promise<LocalModel[]> {
  if (cache.length > 0) return cache;
  try {
    const files = await invoke<ModelFile[]>("llama_models");
    cache = files.map((f) => ({
      ...f,
      kind: "gguf",
      id: modelIdOf(f),
      short: shortOf(f),
    }));
  } catch {
    cache = [];
  }
  return cache;
}

/** 当前选中的模型路径 */
export function currentModelPath(): string {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}

/** 记住选中的模型 */
export function setCurrentModel(path: string): void {
  try {
    localStorage.setItem(KEY, path);
  } catch {
    /* 忽略 */
  }
}

/** 当前选中的模型（找不到就退回第一个） */
export function currentModel(models: LocalModel[]): LocalModel | null {
  const path = currentModelPath();
  return models.find((m) => m.path === path) ?? models[0] ?? null;
}

/** 同步取当前模型（用已缓存的清单） */
export function currentModelSync(): LocalModel | null {
  const path = currentModelPath();
  if (path) {
    const hit = cache.find((m) => m.path === path);
    if (hit) return hit;
  }
  return cache[0] ?? null;
}

/** 强制下次 loadLocalModels 重新扫描 */
export function invalidateModelCache(): void {
  cache = [];
}

/**
 * workspace-store.ts — 工作区（DSH 会话工作目录）配置
 *
 * 默认工作区：
 *   G:\_ref-mori-legacy\agent-runtime
 *   —— 与 DSH 运行时当前的 cwd 一致，开箱即用。
 *
 * 手动设置：
 *   用户可以指定任意文件夹作为工作区，路径存 localStorage。
 *   initDsh({ cwd }) 会用它作为 session 的工作目录。
 */

/* ==================== 可调常量 ==================== */

const STORE_KEY = "mori:workspace:v1";

/** 默认工作区路径。 */
export const DEFAULT_WORKSPACE = "G:\\_ref-mori-legacy\\hypergryph-launcher";

/** 历史工作区最多保留多少个（供手动选择时快速切换）。 */
const MAX_RECENT = 8;

/* ==================== 类型 ==================== */

export interface WorkspaceConfig {
  /** 当前工作区绝对路径 */
  current: string;
  /** 最近使用过的工作区 */
  recent: string[];
}

/* ==================== 读写 ==================== */

/** 取显示用的短名（末级目录名） */
export function shortName(path: string): string {
  const clean = path.replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || clean;
}

export function loadWorkspace(): WorkspaceConfig {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const cfg = JSON.parse(raw) as WorkspaceConfig;
      if (cfg.current && typeof cfg.current === "string") {
        return {
          current: cfg.current,
          recent: Array.isArray(cfg.recent) ? cfg.recent.slice(0, MAX_RECENT) : [],
        };
      }
    }
  } catch {
    /* 损坏则回退默认 */
  }
  return { current: DEFAULT_WORKSPACE, recent: [] };
}

function persist(cfg: WorkspaceConfig): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(cfg));
  } catch {
    /* 忽略 */
  }
}

/** 设置当前工作区，并加入最近列表 */
export function setWorkspace(path: string): WorkspaceConfig {
  const clean = path.trim().replace(/[\\/]+$/, "");
  const cfg = loadWorkspace();
  cfg.current = clean;
  cfg.recent = [clean, ...cfg.recent.filter((p) => p !== clean)].slice(0, MAX_RECENT);
  persist(cfg);
  return cfg;
}

/** 恢复默认工作区 */
export function resetWorkspace(): WorkspaceConfig {
  const cfg: WorkspaceConfig = { current: DEFAULT_WORKSPACE, recent: loadWorkspace().recent };
  persist(cfg);
  return cfg;
}

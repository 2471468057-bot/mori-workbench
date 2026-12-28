/**
 * sidebar-ui.ts — 侧栏真实可用的交互
 *
 * 只保留确实接了后端的入口：
 *   · 新会话：关对话页回首页、清空输入
 *   · 工作区表头 3 个按钮：复用已有的工作区选择弹窗
 *
 * 假的页面（插件 / 自动化 / 设置）已删除：当前 DSH 用 sdk profile，
 * JSON-RPC 只实现会话相关方法，没有任何插件/任务/设置接口，做不成真的。
 */

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;

/** 新会话：回到首页并清空输入框 */
const newSession = (): void => {
  window.dispatchEvent(new CustomEvent("mori:new-session"));
};

export function initSidebarUI(): void {
  $("mori-sidebar-new")?.addEventListener("click", newSession);

  // 工作区表头按钮 -> 打开真实的工作区选择弹窗
  $("mori-workspace-search")?.addEventListener("click", () => $("mori-home-workspace")?.click());
  $("mori-workspace-manage")?.addEventListener("click", () => $("mori-home-workspace")?.click());
  $("mori-workspace-add")?.addEventListener("click", () => $("mori-home-workspace")?.click());

  // 内置 PhotoCraft 编辑器：通知 CanvasEngine 打开/关闭（它在画布实例里管理面板）
  $("mori-sidebar-photocraft")?.addEventListener("click", () => {
    window.dispatchEvent(new CustomEvent("mori:open-photocraft"));
  });
}

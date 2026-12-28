/**
 * versions-panel.ts — 设置页「版本与更新」面板
 *
 * 显示：
 *   · MORI 工作台版本（默认只使用 MORI 自制前端 UI）
 *   · 内置 ComfyUI 前端版本（随 MORI 仓库）
 *   · PhotoCraft 图像编辑器版本（MORI 中文定制版 rev N）
 * 每项提供「下载更新」按钮，从 MORI 自己的 GitHub 仓库拉取当前这套前端，
 * 不替换为官方版本。
 */

import { invoke } from "@tauri-apps/api/core";
import "./builtin-components.css";

interface VersionPart {
  installed: boolean;
  version: string;
  detail: string;
}

interface VersionInfo {
  appVersion: string;
  frontendVersion: string;
  comfyui: VersionPart;
  photocraft: VersionPart;
  updateSource: string;
}

let hostEl: HTMLElement | null = null;
let timer = 0;

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function render(info: VersionInfo, progress?: { state?: string; percent?: number; message?: string; component?: string }): void {
  if (!hostEl) return;
  const running = progress?.state === "running" || false;

  const rows: Array<{ id: string; name: string; part: VersionPart; updateId: string }> = [
    { id: "app", name: "MORI 工作台", part: { installed: true, version: `v${info.appVersion}`, detail: "默认仅使用 MORI 自制前端 UI" }, updateId: "all" },
    { id: "comfyui", name: "内置 ComfyUI 前端", part: info.comfyui, updateId: "comfyui" },
    { id: "photocraft", name: "PhotoCraft 图片修改器", part: info.photocraft, updateId: "photocraft" },
  ];

  let html = `<div class="mori-builtin-path"><b>更新来源</b><span>${escapeHtml(info.updateSource)}</span></div>`;
  for (const r of rows) {
    const ok = r.part.installed;
    html += `
      <div class="mori-builtin-row${ok ? " is-installed" : ""}">
        <div class="mori-builtin-info">
          <b>${escapeHtml(r.name)}</b>
          <small>${escapeHtml(r.part.version)} · ${escapeHtml(r.part.detail)}</small>
        </div>
        <span class="mori-builtin-badge${ok ? " is-ok" : ""}">${ok ? "已安装" : "未安装"}</span>
      </div>`;
  }
  hostEl.innerHTML = html;

  // 每个组件一行下载更新按钮
  const actions = document.createElement("div");
  actions.className = "mori-builtin-actions";
  for (const r of rows) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mori-builtin-btn";
    btn.textContent = running && progress?.component === r.updateId ? "更新中…" : `下载更新 · ${r.name}`;
    btn.disabled = running;
    btn.addEventListener("click", () => void update(r.updateId));
    actions.appendChild(btn);
  }
  hostEl.appendChild(actions);

  if (running) {
    const pct = typeof progress?.percent === "number" ? progress.percent : 0;
    const bar = document.createElement("div");
    bar.className = "mori-builtin-progress";
    bar.innerHTML = `
      <div class="mori-builtin-progress-track"><i style="width:${Math.max(0, Math.min(100, pct)).toFixed(1)}%"></i></div>
      <div class="mori-builtin-progress-text">${escapeHtml(progress?.message || "更新中…")}</div>`;
    hostEl.appendChild(bar);
  } else if (progress?.state === "error") {
    const err = document.createElement("div");
    err.className = "mori-builtin-error";
    err.textContent = String(progress.message || "更新失败");
    hostEl.appendChild(err);
  }
}

async function refresh(): Promise<void> {
  try {
    const info = await invoke<VersionInfo>("mori_version_info");
    const progress = await invoke<{ state?: string; percent?: number; message?: string; component?: string }>("builtin_install_progress");
    render(info, progress);
  } catch (err) {
    if (hostEl) hostEl.innerHTML = `<div class="mori-builtin-error">${escapeHtml(String(err))}</div>`;
  }
}

async function update(id: string): Promise<void> {
  try {
    await invoke("mori_update_frontend", { component: id });
    await refresh();
  } catch (err) {
    if (hostEl) {
      const el = document.createElement("div");
      el.className = "mori-builtin-error";
      el.textContent = String(err);
      hostEl.appendChild(el);
    }
  }
}

export function initVersionsPanel(): void {
  hostEl = document.getElementById("mori-versions-host");
  if (!hostEl) return;
  void refresh();
  if (timer) window.clearInterval(timer);
  timer = window.setInterval(async () => {
    if (!hostEl?.isConnected) return;
    const pane = hostEl.closest<HTMLElement>(".mori-set-page-pane");
    if (pane?.hidden) return;
    await refresh();
  }, 900);
}

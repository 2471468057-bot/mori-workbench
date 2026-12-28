/**
 * builtin-components.ts — 设置页「内置组件」面板
 *
 * 换机器 clone 仓库后：
 *   · public/comfyui、public/photocraft 前端已随仓库提供
 *   · 但 ComfyUI 运行时（便携版）、网关部署、PhotoCraft wasm 需要补下载
 * 这里列出三项并给「下载安装」按钮，进度实时显示。
 */

import { invoke } from "@tauri-apps/api/core";
import "./builtin-components.css";

interface ComponentInfo {
  id: string;
  name: string;
  installed: boolean;
  detail: string;
}

interface Status {
  projectRoot: string;
  installBase: string;
  running: boolean;
  components: ComponentInfo[];
  progress: { component?: string; state?: string; percent?: number; message?: string };
}

let timer = 0;
let hostEl: HTMLElement | null = null;

function render(status: Status): void {
  if (!hostEl) return;
  const p = status.progress || {};
  const running = status.running || p.state === "running";
  hostEl.textContent = "";

  const path = document.createElement("div");
  path.className = "mori-builtin-path";
  path.innerHTML = `<b>安装位置</b><span>${escapeHtml(status.installBase || "")}</span>`;
  hostEl.appendChild(path);

  for (const c of status.components) {
    const row = document.createElement("div");
    row.className = "mori-builtin-row" + (c.installed ? " is-installed" : "");
    row.innerHTML = `
      <div class="mori-builtin-info">
        <b>${escapeHtml(c.name)}</b>
        <small>${escapeHtml(c.detail)}</small>
      </div>
      <span class="mori-builtin-badge${c.installed ? " is-ok" : ""}">${c.installed ? "已安装" : "未安装"}</span>
    `;
    if (!c.installed) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "mori-builtin-btn";
      btn.textContent = running && p.component === c.id ? "安装中…" : "下载安装";
      btn.disabled = running;
      btn.addEventListener("click", () => void install(c.id));
      row.appendChild(btn);
    }
    hostEl.appendChild(row);
  }

  if (running) {
    const bar = document.createElement("div");
    bar.className = "mori-builtin-progress";
    const pct = typeof p.percent === "number" ? p.percent : 0;
    bar.innerHTML = `
      <div class="mori-builtin-progress-track"><i style="width:${Math.max(0, Math.min(100, pct)).toFixed(1)}%"></i></div>
      <div class="mori-builtin-progress-text">${escapeHtml(p.message || "安装中…")}</div>
    `;
    hostEl.appendChild(bar);
  } else if (p.state === "error") {
    const err = document.createElement("div");
    err.className = "mori-builtin-error";
    err.textContent = String(p.message || "安装失败");
    hostEl.appendChild(err);
  }
}

async function refresh(): Promise<Status | null> {
  try {
    const s = await invoke<Status>("builtin_components_status");
    render(s);
    return s;
  } catch (err) {
    if (hostEl) {
      hostEl.innerHTML = `<div class="mori-builtin-error">读取内置组件状态失败：${escapeHtml(String(err))}</div>`;
    }
    return null;
  }
}

async function install(id: string): Promise<void> {
  try {
    await invoke("builtin_install_component", { component: id });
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

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function initBuiltinComponents(): void {
  hostEl = document.getElementById("mori-builtin-host");
  if (!hostEl) return;
  void refresh();
  if (timer) window.clearInterval(timer);
  timer = window.setInterval(async () => {
    if (!hostEl || !hostEl.isConnected) return;
    // 仅当面板可见时轮询
    const pane = hostEl.closest<HTMLElement>(".mori-set-page-pane");
    if (pane?.hidden) return;
    await refresh();
  }, 900);
}

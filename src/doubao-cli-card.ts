/**
 * doubao-cli-card.ts — 豆包 CLI 多账号登录卡片（独立组件）
 *
 * · 官方豆包头像 /icons/doubao-icon.png
 * · 支持多个账号：账号列表可切换、新增账号、删除账号
 * · 每个账号独立 LOCALAPPDATA 隔离登录态，互不干扰
 * · 点「登录」弹出二维码窗口，扫码成功后直接在二维码上显示「登录成功」
 * · 已登录账号展示能力清单：图片生成 / 视频生成 / 高清生图 可用
 */

import { invoke } from "@tauri-apps/api/core";
import "./doubao-cli-card.css";

interface Account {
  id: string;
  loggedIn: boolean;
  userId: string;
  message: string;
}

/** 当前选中的账号（供画布生成使用） */
let activeAccountId = "default";
const ACTIVE_KEY = "mori:doubao-active-account";
try {
  activeAccountId = localStorage.getItem(ACTIVE_KEY) || "default";
} catch { /* ignore */ }

export function getActiveDoubaoAccount(): string {
  return activeAccountId;
}

function setActiveAccount(id: string): void {
  activeAccountId = id;
  try { localStorage.setItem(ACTIVE_KEY, id); } catch { /* ignore */ }
}

const CHECK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>`;
const AVATAR = `<img src="/icons/doubao-icon.png" alt="豆包" draggable="false" />`;

let modal: HTMLElement | null = null;
let pollTimer = 0;
let closeTimer = 0;

function clearTimers(): void {
  if (pollTimer) { window.clearInterval(pollTimer); pollTimer = 0; }
  if (closeTimer) { window.clearTimeout(closeTimer); closeTimer = 0; }
}

function closeModal(): void {
  clearTimers();
  if (modal) {
    modal.classList.add("is-closing");
    const m = modal;
    modal = null;
    window.setTimeout(() => m.remove(), 180);
  }
}

function openQrModal(accountId: string, onDone: () => void): void {
  closeModal();
  const wrap = document.createElement("div");
  wrap.className = "mori-doubao-qr-modal";
  wrap.innerHTML = `
    <div class="mori-doubao-qr-dialog" role="dialog" aria-modal="true" aria-label="豆包登录">
      <button type="button" class="mori-doubao-qr-close" aria-label="关闭">×</button>
      <div class="mori-doubao-qr-brand">${AVATAR}<span>豆包登录 · ${accountId === "default" ? "默认账号" : accountId}</span></div>
      <div class="mori-doubao-qr-stage">
        <img class="mori-doubao-qr-img" alt="豆包登录二维码" />
        <div class="mori-doubao-qr-overlay" hidden>
          <div class="mori-doubao-qr-check">${CHECK}</div>
          <div class="mori-doubao-qr-success-text">登录成功</div>
        </div>
      </div>
      <div class="mori-doubao-qr-hint" data-role="hint">正在获取二维码…</div>
    </div>
  `;
  document.getElementById("mori-window")?.appendChild(wrap) ?? document.body.appendChild(wrap);
  modal = wrap;
  const img = wrap.querySelector<HTMLImageElement>(".mori-doubao-qr-img")!;
  const overlay = wrap.querySelector<HTMLElement>(".mori-doubao-qr-overlay")!;
  const hint = wrap.querySelector<HTMLElement>('[data-role="hint"]')!;

  wrap.querySelector(".mori-doubao-qr-close")?.addEventListener("click", closeModal);
  wrap.addEventListener("click", (e) => { if (e.target === wrap) closeModal(); });

  const markSuccess = (): void => {
    clearTimers();
    overlay.hidden = false;
    hint.textContent = "已登录，正在返回…";
    onDone();
    closeTimer = window.setTimeout(closeModal, 1200);
  };

  void (async () => {
    try {
      const dataUrl = await invoke<string>("doubao_cli_login", { profileId: accountId });
      if (dataUrl === "__ALREADY_LOGGED_IN__") { markSuccess(); return; }
      img.src = dataUrl;
      hint.textContent = "请用手机豆包扫码并在手机上确认";
      pollTimer = window.setInterval(async () => {
        try {
          const s = await invoke<Account>("doubao_cli_status", { profileId: accountId });
          if (s.loggedIn) markSuccess();
        } catch { /* ignore */ }
      }, 2000);
    } catch (err) {
      hint.textContent = `获取二维码失败：${String(err)}`;
    }
  })();
}

export function makeDoubaoCliCard(): HTMLElement {
  const card = document.createElement("div");
  card.className = "mori-doubao-card";
  card.innerHTML = `
    <div class="mori-doubao-card-top">
      <div class="mori-doubao-avatar">${AVATAR}</div>
      <div class="mori-doubao-meta">
        <div class="mori-doubao-name">豆包</div>
        <div class="mori-doubao-sub" data-role="sub">正在检测账号…</div>
      </div>
      <span class="mori-doubao-state" data-role="state">检查中</span>
    </div>
    <div class="mori-doubao-caps" data-role="caps" hidden>
      <div class="mori-doubao-cap"><i class="is-ok"></i><span>图片生成</span><b>可用</b></div>
      <div class="mori-doubao-cap"><i class="is-ok"></i><span>视频生成</span><b>可用</b></div>
      <div class="mori-doubao-cap"><i class="is-ok"></i><span>高清生图</span><b>可用</b></div>
    </div>
    <div class="mori-doubao-accounts" data-role="accounts"></div>
    <div class="mori-doubao-actions">
      <button type="button" class="mori-doubao-btn is-primary" data-role="login">登录</button>
      <button type="button" class="mori-doubao-btn" data-role="add">+ 添加账号</button>
      <button type="button" class="mori-doubao-btn is-danger" data-role="logout" hidden>退出登录</button>
    </div>
  `;
  const subEl = card.querySelector<HTMLElement>('[data-role="sub"]')!;
  const stateEl = card.querySelector<HTMLElement>('[data-role="state"]')!;
  const capsEl = card.querySelector<HTMLElement>('[data-role="caps"]')!;
  const accountsEl = card.querySelector<HTMLElement>('[data-role="accounts"]')!;
  const loginBtn = card.querySelector<HTMLButtonElement>('[data-role="login"]')!;
  const addBtn = card.querySelector<HTMLButtonElement>('[data-role="add"]')!;
  const logoutBtn = card.querySelector<HTMLButtonElement>('[data-role="logout"]')!;
  let timer = 0;
  let allAccounts: Account[] = [];

  const render = (): void => {
    const cur = allAccounts.find((a) => a.id === activeAccountId) ?? allAccounts[0];
    if (!cur) return;
    card.classList.toggle("is-logged-in", cur.loggedIn);
    stateEl.textContent = cur.loggedIn ? "已登录" : "未登录";
    subEl.textContent = cur.loggedIn
      ? `豆包 CLI · ${cur.userId || cur.id}`
      : `账号「${cur.id === "default" ? "默认" : cur.id}」未登录`;
    capsEl.hidden = !cur.loggedIn;
    loginBtn.hidden = cur.loggedIn;
    logoutBtn.hidden = !cur.loggedIn;
    addBtn.hidden = allAccounts.length >= 6;

    accountsEl.textContent = "";
    for (const a of allAccounts) {
      const row = document.createElement("div");
      row.className = "mori-doubao-account" + (a.id === cur.id ? " is-active" : "");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "mori-doubao-account-pick";
      btn.innerHTML = `<i class="${a.loggedIn ? "is-on" : ""}"></i><span>${a.id === "default" ? "默认账号" : a.id}</span>`;
      btn.addEventListener("click", () => {
        setActiveAccount(a.id);
        render();
      });
      row.appendChild(btn);
      if (a.loggedIn) {
        const del = document.createElement("button");
        del.type = "button";
        del.className = "mori-doubao-account-del";
        del.title = "删除账号";
        del.textContent = "×";
        del.addEventListener("click", async () => {
          try {
            await invoke<string>("doubao_cli_remove_account", { profileId: a.id });
            await refresh();
          } catch { /* ignore */ }
        });
        row.appendChild(del);
      }
      accountsEl.appendChild(row);
    }
  };

  const refresh = async (): Promise<void> => {
    try {
      allAccounts = await invoke<Account[]>("doubao_cli_accounts");
      if (!allAccounts.some((a) => a.id === activeAccountId)) {
        setActiveAccount(allAccounts[0]?.id ?? "default");
      }
      render();
    } catch (err) {
      subEl.textContent = String(err);
      stateEl.textContent = "未安装";
    }
  };

  void refresh();
  timer = window.setInterval(async () => {
    if (!card.isConnected) { window.clearInterval(timer); return; }
    await refresh();
  }, 3000);

  loginBtn.addEventListener("click", () => {
    openQrModal(activeAccountId, () => void refresh());
  });
  addBtn.addEventListener("click", async () => {
    const name = window.prompt("新账号名称（英文/数字，例如 work）：", `account-${allAccounts.length}`);
    if (!name) return;
    const id = name.trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24);
    if (!id || id === "default") return;
    setActiveAccount(id);
    await refresh();
    openQrModal(id, () => void refresh());
  });
  logoutBtn.addEventListener("click", async () => {
    logoutBtn.disabled = true;
    try {
      await invoke<string>("doubao_cli_logout", { profileId: activeAccountId });
    } finally {
      logoutBtn.disabled = false;
      await refresh();
    }
  });
  return card;
}

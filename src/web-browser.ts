/**
 * web-browser.ts — MORI 软件内嵌多标签浏览器（从零重写）
 *
 * 不再启动任何外置 Electron 窗口：浏览器直接作为主区内的一个页面（#mori-web-browser），
 * 与 ComfyUI / PhotoCraft 严格互斥。默认打开豆包网页版（走网页每日免费额度）。
 *
 * 能力：
 *   · 多标签页（新建 / 关闭 / 切换）
 *   · 地址栏、后退、前进、刷新、豆包首页
 *   · iframe 加载外部网页（同源策略不影响页面显示；豆包确实允许被 iframe 嵌入）
 *   · 出现/消失动画与 ComfyUI / PhotoCraft 一致
 */

import "./web-browser.css";

const DOUBAO_URL = "https://www.doubao.com/chat/";
const SLIDE_MS = 420;
const SLIDE_EASE = "ease-out";
const PANEL_BLUR = "18px";

interface Tab {
  id: number;
  url: string;
  title: string;
  frame: HTMLIFrameElement;
  el: HTMLElement;
}

let root: HTMLElement | null = null;
let tabsEl: HTMLElement | null = null;
let viewsEl: HTMLElement | null = null;
let urlEl: HTMLInputElement | null = null;
let tabs: Tab[] = [];
let activeId = 0;
let seq = 0;

function ensureRoot(): HTMLElement {
  if (root && root.isConnected) return root;
  const main = document.getElementById("mori-main");
  const el = document.createElement("div");
  el.id = "mori-web-browser";
  el.className = "mori-web-browser";
  el.hidden = true;
  el.innerHTML = `
    <div class="mori-wb-tabs" data-role="tabs"></div>
    <div class="mori-wb-bar">
      <button type="button" class="mori-wb-btn" data-act="back" title="后退">‹</button>
      <button type="button" class="mori-wb-btn" data-act="fwd" title="前进">›</button>
      <button type="button" class="mori-wb-btn" data-act="reload" title="刷新">↻</button>
      <input type="text" class="mori-wb-url" data-role="url" placeholder="输入网址" spellcheck="false" />
      <button type="button" class="mori-wb-btn" data-act="doubao" title="豆包首页">豆包</button>
      <button type="button" class="mori-wb-btn" data-act="new" title="新建标签">＋</button>
      <button type="button" class="mori-wb-btn" data-act="close" title="关闭浏览器">×</button>
    </div>
    <div class="mori-wb-views" data-role="views"></div>
  `;
  (main ?? document.body).appendChild(el);
  root = el;
  tabsEl = el.querySelector('[data-role="tabs"]');
  viewsEl = el.querySelector('[data-role="views"]');
  urlEl = el.querySelector('[data-role="url"]');

  el.querySelectorAll<HTMLButtonElement>("[data-act]").forEach((b) => {
    b.addEventListener("click", () => {
      switch (b.dataset.act) {
        case "back": {
          const t = active();
          try { t?.frame.contentWindow?.history.back(); } catch { /* ignore */ }
          break;
        }
        case "fwd": {
          const t = active();
          try { t?.frame.contentWindow?.history.forward(); } catch { /* ignore */ }
          break;
        }
        case "reload": {
          const t = active();
          if (t) t.frame.src = t.url + (t.url.includes("?") ? "&" : "?") + "_r=" + Date.now();
          break;
        }
        case "doubao": navigate(DOUBAO_URL); break;
        case "new": addTab(); break;
        case "close": hideWebBrowser(); break;
      }
    });
  });
  urlEl?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") navigate(urlEl!.value);
  });
  return el;
}

function active(): Tab | null {
  return tabs.find((t) => t.id === activeId) ?? null;
}

function renderTabs(): void {
  if (!tabsEl) return;
  tabsEl.textContent = "";
  for (const t of tabs) {
    const item = document.createElement("div");
    item.className = "mori-wb-tab" + (t.id === activeId ? " is-active" : "");
    const title = document.createElement("span");
    title.textContent = t.title;
    const close = document.createElement("b");
    close.textContent = "×";
    item.appendChild(title);
    item.appendChild(close);
    item.addEventListener("click", () => activate(t.id));
    close.addEventListener("click", (e) => { e.stopPropagation(); closeTab(t.id); });
    tabsEl.appendChild(item);
  }
}

function activate(id: number): void {
  activeId = id;
  for (const t of tabs) {
    const on = t.id === id;
    t.el.classList.toggle("is-active", on);
    if (on && urlEl) urlEl.value = t.url;
  }
  renderTabs();
}

function addTab(url = DOUBAO_URL): Tab {
  const el = ensureRoot();
  if (!viewsEl) throw new Error("浏览器视图容器缺失");
  const id = ++seq;
  const frame = document.createElement("iframe");
  frame.className = "mori-wb-frame";
  frame.src = url;
  frame.referrerPolicy = "no-referrer";
  frame.title = "网页";
  viewsEl.appendChild(frame);
  const tab: Tab = { id, url, title: "豆包", frame, el: frame };
  tabs.push(tab);
  frame.addEventListener("load", () => {
    try {
      const doc = frame.contentDocument;
      if (doc?.title) {
        tab.title = doc.title.slice(0, 24);
        renderTabs();
      }
    } catch { /* 跨源正常，保留默认标题 */ }
  });
  activate(id);
  return tab;
}

function closeTab(id: number): void {
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx < 0) return;
  tabs[idx].frame.remove();
  tabs.splice(idx, 1);
  if (activeId === id) {
    const next = tabs[Math.max(0, idx - 1)];
    activeId = 0;
    if (next) activate(next.id);
    else addTab();
  } else {
    renderTabs();
  }
}

function navigate(url: string): void {
  const t = active();
  if (!t) return;
  let u = url.trim();
  if (!u) return;
  if (!/^https?:\/\//i.test(u)) u = "https://" + u;
  t.url = u;
  t.title = u.replace(/^https?:\/\//i, "").split("/")[0];
  t.frame.src = u;
  if (urlEl) urlEl.value = u;
  renderTabs();
}

export function isWebBrowserOpen(): boolean {
  return Boolean(root && !root.hidden);
}

export function showWebBrowser(): void {
  const el = ensureRoot();
  // 与所有全屏软件严格互斥
  window.dispatchEvent(new Event("mori:close-photocraft"));
  window.dispatchEvent(new CustomEvent("mori:settings-api-back"));
  document.body.classList.remove(
    "is-comfy-open", "photocraft-tool-rail-open", "left-subpage-open", "mori-api-nav-mode",
  );
  document.querySelectorAll<HTMLElement>(".mori-cui-page, .pc-panel").forEach((p) => { p.hidden = true; });
  window.dispatchEvent(new Event("mori:close-projects"));

  el.getAnimations().forEach((a) => a.cancel());
  el.hidden = false;
  document.body.classList.add("is-web-browser-open");
  if (!tabs.length) addTab();
  void el.offsetWidth;
  el.animate(
    [
      { transform: "translateX(100%)", filter: `blur(${PANEL_BLUR})` },
      { transform: "translateX(0)", filter: "blur(0px)" },
    ],
    { duration: SLIDE_MS, easing: SLIDE_EASE },
  );
}

export function hideWebBrowser(): void {
  const el = root;
  if (!el || el.hidden) return;
  document.body.classList.remove("is-web-browser-open");
  const anim = el.animate(
    [
      { transform: "translateX(0)", filter: "blur(0px)" },
      { transform: "translateX(100%)", filter: `blur(${PANEL_BLUR})` },
    ],
    { duration: SLIDE_MS, easing: SLIDE_EASE, fill: "both" },
  );
  const done = (): void => {
    el.hidden = true;
    anim.cancel();
  };
  anim.finished.then(done).catch(done);
}

export function initWebBrowser(): void {
  const btn = document.getElementById("mori-sidebar-browser");
  btn?.addEventListener("click", () => {
    if (isWebBrowserOpen()) hideWebBrowser();
    else showWebBrowser();
  });
  window.addEventListener("mori:close-web-browser", hideWebBrowser);
  // 点其它导航按钮时关闭
  document.addEventListener("click", (e) => {
    if (!isWebBrowserOpen()) return;
    const t = e.target as HTMLElement | null;
    const nav = t?.closest("#mori-sidebar .mori-nav-btn, #mori-sidebar [data-home-nav]");
    if (!nav || nav.id === "mori-sidebar-browser") return;
    hideWebBrowser();
  }, true);
}

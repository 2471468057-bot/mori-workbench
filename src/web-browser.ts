/**
 * web-browser.ts — MORI 软件内嵌多标签浏览器（从零重写）
 *
 * 不再启动任何外置 Electron 窗口：浏览器直接作为主区内的一个页面（#mori-web-browser），
 * 与 ComfyUI / PhotoCraft 严格互斥。默认新标签页显示居中网址输入框与豆包快捷入口。
 *
 * 能力：
 *   · 多标签页（新建 / 关闭 / 切换）
 *   · 地址栏、后退、前进、刷新
 *   · iframe 加载外部网页（由用户在地址栏自行输入）
 *   · 出现/消失动画与 ComfyUI / PhotoCraft 一致
 */

import "./web-browser.css";
import { listen } from "@tauri-apps/api/event";

const BLANK_URL = "about:blank";
const DOUBAO_URL = "https://www.doubao.com/chat/";
/** 搜索时使用的引擎（支持 iframe 内嵌，实测无 X-Frame-Options 限制） */
const SEARCH_URL = "https://www.bing.com/search?q=";
const SLIDE_MS = 420;
const SLIDE_EASE = "ease-out";
const PANEL_BLUR = "18px";

/**
 * 判断输入的是网址还是搜索词。
 *   网址：带协议、以 www. 开头、或含点号且顶级域合法（如 example.com/a）
 *   其余（如 blbl、中文句子、多词短语）→ 当作搜索词走搜索引擎
 */
function looksLikeUrl(raw: string): boolean {
  const s = raw.trim();
  if (!s || /\s/.test(s)) return false;
  if (/^https?:\/\//i.test(s)) return true;
  if (/^localhost(:\d+)?(\/.*)?$/i.test(s)) return true;
  if (/^(\d{1,3}\.){3}\d{1,3}(:\d+)?(\/.*)?$/.test(s)) return true;
  if (/^www\./i.test(s)) return true;
  const m = s.match(/^([a-z0-9][a-z0-9-]*(\.[a-z0-9-]+)+)(:\d+)?([/?#].*)?$/i);
  if (!m) return false;
  const tld = m[1].split(".").pop()!.toLowerCase();
  // 常见顶级域；纯小写词（如 blbl）不含点号也不匹配
  return /^(com|cn|net|org|io|dev|app|ai|co|me|tv|xyz|top|site|info|biz|edu|gov|cc|jp|kr|us|uk|de|fr|ru|hk|tw|sg|ws|vip|pro|club|shop|online|cloud|tech|art|design|media|store|link|live|fun|icu|cyou|vip)$/.test(tld);
}

/** 把用户输入解析成最终要加载的 URL：网址直连，其余走搜索 */
export function resolveAddress(input: string): string {
  const s = input.trim();
  if (!s) return BLANK_URL;
  if (looksLikeUrl(s)) {
    return /^https?:\/\//i.test(s) ? s : `https://${s}`;
  }
  return SEARCH_URL + encodeURIComponent(s);
}

interface Tab {
  id: number;
  url: string;
  title: string;
  frame: HTMLIFrameElement;
  home: HTMLElement;
  el: HTMLElement;
  loaded: boolean;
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
          if (t?.loaded) t.frame.src = t.url + (t.url.includes("?") ? "&" : "?") + "_r=" + Date.now();
          break;
        }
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
    t.home.hidden = !on || t.loaded;
    t.frame.classList.toggle("is-active", on && t.loaded);
    if (on && urlEl) urlEl.value = t.loaded ? t.url : "";
  }
  renderTabs();
}

function addTab(url = BLANK_URL): Tab {
  const el = ensureRoot();
  if (!viewsEl) throw new Error("浏览器视图容器缺失");
  const id = ++seq;
  const wrap = document.createElement("div");
  wrap.className = "mori-wb-view";
  viewsEl.appendChild(wrap);

  const home = document.createElement("div");
  home.className = "mori-wb-home";
  home.innerHTML = `
    <div class="mori-wb-home-inner">
      <div class="mori-wb-home-title">输入网址，或选择快捷入口</div>
      <div class="mori-wb-home-search">
        <input type="text" class="mori-wb-home-input" placeholder="搜索或输入网址" spellcheck="false" />
        <button type="button" class="mori-wb-home-go">打开</button>
      </div>
      <div class="mori-wb-home-shortcuts">
        <button type="button" class="mori-wb-shortcut" data-url="${DOUBAO_URL}">
          <img src="/icons/doubao-icon.png" alt="" draggable="false" />
          <span>豆包</span>
        </button>
      </div>
    </div>
  `;
  wrap.appendChild(home);

  const frame = document.createElement("iframe");
  frame.className = "mori-wb-frame";
  frame.referrerPolicy = "no-referrer";
  frame.title = "网页";
  wrap.appendChild(frame);
  const tab: Tab = { id, url, title: "新标签页", frame, home, el: wrap, loaded: false };
  tabs.push(tab);

  const homeInput = home.querySelector<HTMLInputElement>(".mori-wb-home-input")!;
  const go = (): void => {
    if (homeInput.value.trim()) navigate(homeInput.value);
  };
  home.querySelector(".mori-wb-home-go")?.addEventListener("click", go);
  homeInput.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
  home.querySelectorAll<HTMLButtonElement>(".mori-wb-shortcut").forEach((b) => {
    b.addEventListener("click", () => navigate(b.dataset.url || ""));
  });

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
  tabs[idx].el.remove();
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
  const u = resolveAddress(url);
  if (!u || u === BLANK_URL) return;
  t.url = u;
  t.loaded = true;
  t.title = /bing\.com\/search/.test(u) ? `搜索：${decodeURIComponent(u.split("q=")[1] || "")}`.slice(0, 24) : u.replace(/^https?:\/\//i, "").split("/")[0];
  t.home.hidden = true;
  t.frame.classList.add("is-active");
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

/** 打开内嵌浏览器并导航到指定网址（供主页搜索模式调用） */
export function navigateWebBrowser(url: string): void {
  const el = ensureRoot();
  if (el.hidden) showWebBrowser();
  if (!tabs.length) addTab();
  navigate(url);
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
  // 主窗口里任何 target="_blank" 的新窗口请求（如 Bing 搜索结果链接）
  // 由 Rust 侧 on_new_window 拦截后转发为 mori:open-url 事件，这里在内嵌浏览器里新开标签页。
  void listen<string>("mori:open-url", (event) => {
    const url = String(event.payload || "").trim();
    if (!url || !/^https?:\/\//i.test(url)) return;
    if (!isWebBrowserOpen()) showWebBrowser();
    addTab();
    // 直接对刚创建的活动标签执行导航
    const target = tabs[tabs.length - 1];
    if (target) {
      activeId = target.id;
      activate(target.id);
      navigate(url);
    }
  }).catch(() => { /* 非 Tauri 环境忽略 */ });
  // 点其它导航按钮时关闭
  document.addEventListener("click", (e) => {
    if (!isWebBrowserOpen()) return;
    const t = e.target as HTMLElement | null;
    const nav = t?.closest("#mori-sidebar .mori-nav-btn, #mori-sidebar [data-home-nav]");
    if (!nav || nav.id === "mori-sidebar-browser") return;
    hideWebBrowser();
  }, true);
}

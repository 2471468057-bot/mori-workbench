/**
 * web-browser.ts — MORI 软件内嵌多标签浏览器
 *
 * 浏览器直接作为主区内的一个页面（#mori-web-browser），与 ComfyUI / PhotoCraft 严格互斥。
 * 网页层使用 Tauri 原生子 Webview（见 src-tauri/src/web_browser.rs）：
 *   · 可注入样式：细滚动条 + 左右宽度自适应（不出现横向滚动）
 *   · 可接管 target="_blank / window.open 新窗口请求
 * 多标签、地址栏、后退/前进/刷新、主页快捷入口仍由本模块（前端 UI）负责。
 */

import "./web-browser.css";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

const BLANK_URL = "about:blank";
const DOUBAO_URL = "https://www.doubao.com/chat/";
/** 搜索时使用的引擎（支持内嵌，实测无 X-Frame-Options 限制） */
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
  return /^(com|cn|net|org|io|dev|app|ai|co|me|tv|xyz|top|site|info|biz|edu|gov|cc|jp|kr|us|uk|de|fr|ru|hk|tw|sg|ws|vip|pro|club|shop|online|cloud|tech|art|design|media|store|link|live|fun|icu|cyou)$/.test(tld);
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
  /** 原生子 Webview 的 label */
  label: string;
  url: string;
  title: string;
  home: HTMLElement;
  el: HTMLElement;
  /** 是否已经为该标签创建过原生 Webview */
  created: boolean;
}

let root: HTMLElement | null = null;
let tabsEl: HTMLElement | null = null;
let viewsEl: HTMLElement | null = null;
let urlEl: HTMLInputElement | null = null;
let tabs: Tab[] = [];
let activeId = 0;
let seq = 0;
let resizeObserver: ResizeObserver | null = null;
/** 推开/收起动画期间为 true：此时不显示原生网页层，等动画到位再显示 */
let sliding = false;

/**
 * 计算网页层应占用的物理像素区域（相对窗口客户区）。
 * 本机 WebView 的 devicePixelRatio（约 1.17）与 Tauri 的 scale_factor（1）不一致，
 * getBoundingClientRect() 是 CSS 逻辑像素，必须乘 devicePixelRatio 才是真实物理像素，
 * 否则原生网页层只会盖住内容区左上角约 85%。
 */
function viewBounds(): { x: number; y: number; width: number; height: number; radius: number } {
  const target = viewsEl ?? root;
  if (!target) return { x: 0, y: 0, width: 0, height: 0, radius: 0 };
  const r = target.getBoundingClientRect();
  // 元素自身若被 CSS transform / zoom 缩放，rect 已是变换后尺寸，再乘 dpr 即可。
  const dpr = window.devicePixelRatio || 1;
  // 面板底部圆角：与 .mori-web-browser 的 border-radius 一致（取 CSS 变量）
  const cssRadius = parseFloat(
    getComputedStyle(root ?? target).borderBottomLeftRadius
      || getComputedStyle(document.documentElement).getPropertyValue("--mori-panel-radius")
      || "26",
  );
  return {
    x: Math.round(r.left * dpr),
    y: Math.round(r.top * dpr),
    width: Math.max(0, Math.round(r.width * dpr)),
    height: Math.max(0, Math.round(r.height * dpr)),
    radius: Math.round((Number.isFinite(cssRadius) ? cssRadius : 26) * dpr),
  };
}

/** 让原生网页层的显隐与当前活动标签、浏览器开关状态保持同步 */
async function syncNativeViews(): Promise<void> {
  try {
    if (!isWebBrowserOpen() || sliding) {
      await invoke("wb_hide_all");
      return;
    }
    const t = active();
    await invoke("wb_hide_all");
    if (t && t.created) {
      const b = viewBounds();
      await invoke("wb_set_bounds", { label: t.label, ...b });
      await invoke("wb_show", { label: t.label });
    }
  } catch {
    /* 非 Tauri 环境忽略 */
  }
}

async function syncActiveBounds(): Promise<void> {
  try {
    const t = active();
    if (!t || !t.created || !isWebBrowserOpen() || sliding) return;
    const b = viewBounds();
    await invoke("wb_set_bounds", { label: t.label, ...b });
  } catch {
    /* ignore */
  }
}

function ensureRoot(): HTMLElement {
  if (root && root.isConnected) return root;
  const main = document.getElementById("mori-main");
  const el = document.createElement("div");
  el.id = "mori-web-browser";
  el.className = "mori-web-browser";
  el.hidden = true;
  el.innerHTML = `
    <div class="mori-wb-head">
      <div class="mori-wb-row">
        <div class="mori-wb-tabs" data-role="tabs"></div>
      </div>
      <div class="mori-wb-row mori-wb-bar">
        <button type="button" class="mori-wb-btn" data-act="back" title="后退" aria-label="后退">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>
        </button>
        <button type="button" class="mori-wb-btn" data-act="fwd" title="前进" aria-label="前进">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5l7 7-7 7"/></svg>
        </button>
        <button type="button" class="mori-wb-btn" data-act="reload" title="刷新" aria-label="刷新">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 1 1-2.34-5.66"/><path d="M20 4v5h-5"/></svg>
        </button>
        <input type="text" class="mori-wb-url" data-role="url" placeholder="输入网址或搜索词" spellcheck="false" />
        <button type="button" class="mori-wb-btn is-new" data-act="new" title="新建标签" aria-label="新建标签">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
        </button>
        <button type="button" class="mori-wb-btn is-close" data-act="close" title="关闭浏览器" aria-label="关闭浏览器">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>
        </button>
      </div>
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
      const t = active();
      switch (b.dataset.act) {
        case "back":
          if (t?.created) void invoke("wb_back", { label: t.label }).catch(() => {});
          break;
        case "fwd":
          if (t?.created) void invoke("wb_forward", { label: t.label }).catch(() => {});
          break;
        case "reload":
          if (t?.created) void invoke("wb_reload", { label: t.label }).catch(() => {});
          break;
        case "new": addTab(); break;
        case "close": hideWebBrowser(); break;
      }
    });
  });
  urlEl?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") navigate(urlEl!.value);
  });

  // 窗口或面板尺寸变化时，跟随更新原生网页层区域（左右自适应）
  if (viewsEl && "ResizeObserver" in window) {
    resizeObserver?.disconnect();
    resizeObserver = new ResizeObserver(() => { void syncActiveBounds(); });
    resizeObserver.observe(viewsEl);
  }
  window.addEventListener("resize", () => { void syncActiveBounds(); });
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
    t.home.hidden = !on || t.created;
    if (on && urlEl) urlEl.value = t.created ? t.url : "";
  }
  renderTabs();
  void syncNativeViews();
}

function addTab(url = BLANK_URL): Tab {
  const el = ensureRoot();
  if (!viewsEl) throw new Error("浏览器视图容器缺失");
  void el;
  const id = ++seq;
  const label = `moriwb${id}`;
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

  const tab: Tab = { id, label, url, title: "新标签页", home, el: wrap, created: false };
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

  activate(id);
  return tab;
}

function closeTab(id: number): void {
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx < 0) return;
  const closing = tabs[idx];
  if (closing.created) void invoke("wb_close", { label: closing.label }).catch(() => {});
  closing.el.remove();
  tabs.splice(idx, 1);
  if (activeId === id) {
    const next = tabs[Math.max(0, idx - 1)];
    activeId = 0;
    if (next) activate(next.id);
    else addTab();
  } else {
    renderTabs();
    void syncNativeViews();
  }
}

function titleFor(url: string): string {
  if (/bing\.com\/search/.test(url)) {
    const q = url.split("q=")[1] || "";
    try { return `搜索：${decodeURIComponent(q)}`.slice(0, 24); } catch { return "搜索"; }
  }
  return url.replace(/^https?:\/\//i, "").split("/")[0];
}

function navigate(url: string): void {
  const t = active();
  if (!t) return;
  const u = resolveAddress(url);
  if (!u || u === BLANK_URL) return;
  t.url = u;
  t.title = titleFor(u);
  t.created = true;
  t.home.hidden = true;
  if (urlEl) urlEl.value = u;
  renderTabs();
  const b = viewBounds();
  void invoke("wb_open", { label: t.label, url: u, ...b })
    .then(() => syncNativeViews())
    .catch((err) => {
      t.title = "打开失败";
      renderTabs();
      window.alert(`打开页面失败：${String(err)}`);
    });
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

  // 推屏动画期间先隐藏原生网页层，动画到位后再显示，避免原生层跟着移动/盖住动画
  sliding = true;
  void invoke("wb_hide_all").catch(() => {});
  el.getAnimations().forEach((a) => a.cancel());
  el.hidden = false;
  document.body.classList.add("is-web-browser-open");
  if (!tabs.length) addTab();
  void el.offsetWidth;
  const anim = el.animate(
    [
      { transform: "translateX(100%)", filter: `blur(${PANEL_BLUR})` },
      { transform: "translateX(0)", filter: "blur(0px)" },
    ],
    { duration: SLIDE_MS, easing: SLIDE_EASE },
  );
  const reveal = (): void => {
    if (anim.playState === "finished") {
      sliding = false;
      if (isWebBrowserOpen()) void syncNativeViews();
    }
  };
  anim.finished.then(reveal).catch(reveal);
}

/** 打开内嵌浏览器并导航到指定网址（供主页搜索模式调用） */
export function navigateWebBrowser(url: string): void {
  const el = ensureRoot();
  if (el.hidden) showWebBrowser();
  if (!tabs.length) addTab();
  navigate(url);
}

export function hideWebBrowser(): void {
  // 原生网页层必须立即隐藏，不等 DOM 面板动画
  sliding = true;
  void invoke("wb_hide_all").catch(() => {});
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
    sliding = false;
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

  // 主窗口或子 Webview 里任何 target="_blank" / window.open 请求
  // 由 Rust 侧 on_new_window 拦截后转发为 mori:open-url 事件，这里在内嵌浏览器里新开标签页。
  void listen<string>("mori:open-url", (event) => {
    const url = String(event.payload || "").trim();
    if (!url || !/^https?:\/\//i.test(url)) return;
    if (!isWebBrowserOpen()) showWebBrowser();
    const target = addTab();
    activeId = target.id;
    activate(target.id);
    navigate(url);
  }).catch(() => { /* 非 Tauri 环境忽略 */ });

  // 子 Webview 页面跳转（含页内点击）后同步地址栏与标题
  void listen<{ label: string; url: string }>("mori:wb-url", (event) => {
    const { label, url } = event.payload || { label: "", url: "" };
    const t = tabs.find((x) => x.label === label);
    if (!t || !url) return;
    t.url = url;
    t.title = titleFor(url);
    if (t.id === activeId && urlEl) urlEl.value = url;
    renderTabs();
  }).catch(() => {});

  void listen<{ label: string; title: string }>("mori:wb-title", (event) => {
    const { label, title } = event.payload || { label: "", title: "" };
    const t = tabs.find((x) => x.label === label);
    if (!t || !title) return;
    t.title = title.slice(0, 28);
    renderTabs();
  }).catch(() => {});

  // 点其它导航按钮时关闭
  document.addEventListener("click", (e) => {
    if (!isWebBrowserOpen()) return;
    const t = e.target as HTMLElement | null;
    const nav = t?.closest("#mori-sidebar .mori-nav-btn, #mori-sidebar [data-home-nav]");
    if (!nav || nav.id === "mori-sidebar-browser") return;
    hideWebBrowser();
  }, true);
}

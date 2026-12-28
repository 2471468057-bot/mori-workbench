import { invoke } from "@tauri-apps/api/core";
import "./api-settings.css";
import { makeDoubaoCliCard } from "./doubao-cli-card";
import "./vendor-cards.css";
import { refreshModelDirLabel, bindModelDirButton } from "./model-dir-picker";
import {
  loadVendors,
  saveVendors,
  canonicalName,
  normalizeBaseUrl,
  classifyModel,
  type CustomVendorConfig,
} from "./model-registry";

/**
 * api-settings.ts — 设置页的「配置」分类
 *
 * 左侧：只有内置厂商（本地 llama.cpp / 本地 ComfyUI）+ 一个「API 配置」入口。
 * 右侧：
 *   · 选中内置厂商  → 该厂商的模型列表
 *   · 点「API 配置」 → API 厂商卡片列表（名称 / URL / 密钥）
 *
 * 厂商卡片保存后自动拉取模型，并弹出一个分类模型窗口：
 * 文本 / 图像 / 视频 / 音频 / 向量，可在里面勾选黑白名单。
 */

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;

interface ApiModel {
  id: string;
  name: string;
  hint?: string;
  available?: boolean;
  tags?: string[];
}
interface ApiGroup {
  title: string;
  models: ApiModel[];
}
interface ApiVendor {
  id: string;
  name: string;
  desc: string;
  ready?: boolean;
  groups: ApiGroup[];
}

const VENDORS: ApiVendor[] = [
  {
    id: "local-llama",
    name: "本地 llama.cpp",
    desc: "本机 GGUF 模型，离线运行",
    ready: true,
    groups: [
      {
        title: "文本模型",
        models: [
          { id: "minicpm5-15b-a2-5b-q4-k-m", name: "MiniCPM5-15B-A2.5B", hint: "Q4_K_M · 8.5 GB", available: true, tags: ["本地", "Agent"] },
          { id: "ternary-bonsai-2-27b-ptq1-0", name: "Bonsai 2 27B", hint: "三元量化 · 5.5 GB", available: true, tags: ["本地", "三值"] },
          { id: "ternary-bonsai-2-9b-pq2-0-mtp-q8-0", name: "Bonsai 2 9B MTP", hint: "三元量化 + 投机解码 · 2.5 GB", available: true, tags: ["本地", "三值", "MTP"] },
        ],
      },
    ],
  },
  {
    id: "local-comfy",
    name: "本地 ComfyUI",
    desc: "画布出图后端，走 comfyui-gateway",
    ready: true,
    groups: [
      {
        title: "图像生成",
        models: [
          { id: "image-moss-sft-int8-8step", name: "MOSS", hint: "8 步快速出图", available: true, tags: ["本地"] },
          { id: "image-krea2-turbo", name: "Krea2", hint: "风格化", available: true, tags: ["本地"] },
          { id: "image-z-image-turbo", name: "Z-Image", hint: "结构准确", available: true, tags: ["本地"] },
          { id: "image-qwen21", name: "Qwen Image", hint: "中文友好", available: true, tags: ["本地"] },
        ],
      },
      {
        title: "视频生成",
        models: [
          { id: "image-wan22-14b", name: "Wan 2.2 14B", hint: "文生视频", available: true, tags: ["本地"] },
        ],
      },
      {
        title: "3D 生成",
        models: [
          { id: "image-pixal3d", name: "Pixal3D 精细", hint: "图生 3D · 约 19 分钟", available: true, tags: ["本地", "3D"] },
        ],
      },
    ],
  },
];

const API_CONFIG_ID = "__api_config__";
let currentVendor = VENDORS[0]?.id ?? "";
let view: "cards" | "models" = "models";
let mounted = false;
let renderToken = 0;
let navMode = false;

/* ==================== 模式切换 ==================== */

export function setApiNavMode(on: boolean): void {
  navMode = on;
  const vendorBox = $("mori-api-nav-vendors");
  if (vendorBox) vendorBox.hidden = !on;
  const backBtn = $("mori-api-back");
  if (backBtn) backBtn.hidden = !on;
  document.querySelectorAll<HTMLElement>(".mori-set-page-nav-item").forEach((b) => {
    b.setAttribute("data-nav-hidden", on ? "1" : "0");
  });
  document.body.classList.toggle("mori-api-nav-mode", on);
  if (on) {
    renderNavVendors();
    void renderModels();
    void refreshModelDirLabel();
    bindModelDirButton();
    syncDirBar();
  }
}

function goBackFromApi(): void {
  window.dispatchEvent(new CustomEvent("mori:settings-api-back"));
}

function syncDirBar(): void {
  const bar = $("mori-api-dirbar");
  if (!bar) return;
  bar.hidden = currentVendor !== "local-llama";
}

/** 重放右侧窗口动画 */
function replayEnter(el: HTMLElement): void {
  const content = document.querySelector<HTMLElement>(".mori-set-page-content");
  if (content) {
    content.classList.remove("is-switching");
    void content.offsetWidth;
    content.classList.add("is-switching");
  }
  el.classList.remove("is-entering");
  void el.offsetWidth;
  el.classList.add("is-entering");
}

/* ==================== 左侧：内置厂商 + API 配置 ==================== */

function renderNavVendors(): void {
  const box = $("mori-api-nav-vendors");
  if (!box) return;
  box.textContent = "";

  /*
   * 侧栏厂商列表：按用户要求改成**纯图标**，和侧栏其它图标按钮同款
   * （48×48 幽灵方块 + hover 高亮 + 选中态），文字用 title/tooltip 呈现。
   */
  /*
   * 图标：llama.cpp / ComfyUI 用各自**官方原版 logo**，
   * API 配置用云形图标（自建，避免和官方图标混淆）。
   * llama 官方 logo 是黑色剪影，深色侧栏里靠 CSS filter 反白。
   */
  const ICONS: Record<string, string> = {
    "local-llama": `<img src="/icons/llama-cpp-icon.png" alt="" draggable="false" />`,
    "local-comfy": `<img src="/icons/comfyui-icon.png" alt="" draggable="false" />`,
    [API_CONFIG_ID]: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M7.5 18a4.5 4.5 0 0 1-.5-8.97 6 6 0 0 1 11.6 1.2A3.8 3.8 0 0 1 18 18z"/><path d="M10 13.5l2-2 2 2M12 11.5v4"/></svg>`,
  };

  const makeBtn = (
    id: string,
    name: string,
    desc: string,
    active: boolean,
    ready: boolean,
    onClick: () => void,
  ): HTMLElement => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mori-api-nav-vendor" + (active ? " is-active" : "");
    btn.dataset.vendorId = id;
    btn.setAttribute("aria-label", name);
    btn.title = `${name} — ${desc}`;
    btn.innerHTML =
      `<span class="mori-api-nav-vendor-icon">${ICONS[id] ?? ICONS[API_CONFIG_ID]}</span>` +
      `<span class="mori-api-nav-dot${ready ? " is-ready" : ""}" aria-hidden="true"></span>`;
    btn.addEventListener("click", onClick);
    return btn;
  };

  // 只列内置厂商——自定义 API 统一收进「API 配置」
  for (const v of VENDORS) {
    box.appendChild(
      makeBtn(
        v.id,
        v.name,
        v.desc,
        v.id === currentVendor && view === "models",
        !!v.ready,
        () => {
          currentVendor = v.id;
          view = "models";
          setActiveNav(v.id);
          void renderModels();
          syncDirBar();
        },
      ),
    );
  }

  // API 配置入口
  box.appendChild(
    makeBtn(
      API_CONFIG_ID,
      "API 配置",
      "管理所有 API 厂商",
      view === "cards",
      loadVendors().length > 0,
      () => {
        view = "cards";
        setActiveNav(API_CONFIG_ID);
        void renderModels();
      },
    ),
  );
}

/** 只切高亮，不重建左侧 DOM */
function setActiveNav(id: string): void {
  document.querySelectorAll<HTMLElement>(".mori-api-nav-vendor").forEach((b) => {
    b.classList.toggle("is-active", b.dataset.vendorId === id);
  });
}

/* ==================== 内置厂商模型列表 ==================== */

async function loadLocalModels(): Promise<ApiModel[]> {
  try {
    const raw = await invoke<Array<{ label: string; path: string; sizeGb: number }>>("llama_models");
    return raw.map((m) => {
      const gb = m.sizeGb?.toFixed ? m.sizeGb.toFixed(1) : "?";
      const tags: string[] = ["本地"];
      const low = m.label.toLowerCase();
      if (low.includes("mtp")) tags.push("MTP");
      if (low.includes("mmproj") || low.includes("vision")) tags.push("视觉");
      if (low.includes("bonsai") || low.includes("ternary")) tags.push("三值");
      return {
        id: m.label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "local-model",
        name: m.label,
        hint: `${gb} GB`,
        available: true,
        tags,
      } satisfies ApiModel;
    });
  } catch {
    return [];
  }
}

async function renderModels(): Promise<void> {
  const groupsBox = $("mori-api-groups");
  const titleEl = $("mori-api-title");
  const countEl = $("mori-api-count");

  // API 配置 → 卡片视图
  if (view === "cards") {
    const apiWrap = document.querySelector<HTMLElement>(".mori-api");
    if (apiWrap) apiWrap.hidden = true;
    renderVendorCards();
    const host = $("mori-api-form-host");
    if (host) replayEnter(host);
    return;
  }

  const apiWrap = document.querySelector<HTMLElement>(".mori-api");
  if (apiWrap) {
    apiWrap.hidden = false;
    replayEnter(apiWrap);
  }
  const host = $("mori-api-form-host");
  if (host) host.hidden = true;
  if (!groupsBox) return;

  const token = ++renderToken;
  const vendor = VENDORS.find((v) => v.id === currentVendor);
  groupsBox.textContent = "";
  if (!vendor) {
    if (titleEl) titleEl.textContent = "模型";
    if (countEl) countEl.textContent = "";
    return;
  }

  let groups = vendor.groups;
  if (vendor.id === "local-llama") {
    const real = await loadLocalModels();
    if (token !== renderToken) return;
    groups = [{ title: "文本模型", models: real }];
  }
  if (token !== renderToken) return;

  const total = groups.reduce((n, g) => n + g.models.length, 0);
  if (titleEl) titleEl.textContent = vendor.name;
  if (countEl) countEl.textContent = total ? `${total} 个模型` : "";

  if (!total) {
    const empty = document.createElement("div");
    empty.className = "mori-api-empty";
    empty.textContent = "这个目录里没有可用的 .gguf 模型，换一个目录或把模型放进去。";
    groupsBox.appendChild(empty);
    return;
  }

  for (const group of groups) {
    const sec = document.createElement("section");
    sec.className = "mori-api-group";
    const head = document.createElement("div");
    head.className = "mori-api-group-head";
    head.innerHTML =
      `<span class="mori-api-group-title">${group.title}</span>` +
      `<span class="mori-api-group-count">${group.models.length}</span>`;
    sec.appendChild(head);

    const list = document.createElement("div");
    list.className = "mori-api-model-list";
    for (const m of group.models) {
      const row = document.createElement("div");
      row.className = "mori-api-model" + (m.available === false ? " is-off" : "");
      const tags = (m.tags ?? []).map((t) => `<span class="mori-api-tag">${t}</span>`).join("");
      row.innerHTML =
        `<div class="mori-api-model-main">` +
        `<div class="mori-api-model-name">${m.name}${tags}</div>` +
        `<div class="mori-api-model-id">${m.id}</div>` +
        (m.hint ? `<div class="mori-api-model-hint">${m.hint}</div>` : "") +
        `</div>` +
        `<span class="mori-api-model-state${m.available === false ? " is-off" : ""}">` +
        `${m.available === false ? "未部署" : "可用"}</span>`;
      list.appendChild(row);
    }
    sec.appendChild(list);
    groupsBox.appendChild(sec);
  }
}

/* ==================== API 配置：厂商卡片 ==================== */

function renderVendorCards(): void {
  const host = $("mori-api-form-host");
  if (!host) return;
  host.hidden = false;
  host.textContent = "";

  const head = document.createElement("div");
  head.className = "mori-api-panel-head";
  head.innerHTML =
    '<div class="mori-api-panel-title">API 配置</div>' +
    '<div class="mori-api-panel-sub">添加厂商后会自动拉取模型，再按文本 / 图像 / 视频 / 音频分类设置黑白名单。</div>';
  host.appendChild(head);

  // 豆包 CLI 登录卡片（内置，始终置顶）
  host.appendChild(makeDoubaoCliCard());

  for (const v of loadVendors()) {
    host.appendChild(makeVendorCard(v));
  }
  // 空白卡：添加新厂商
  host.appendChild(makeVendorCard(null));
}

/** 一张厂商卡片；null = 新增卡。只有 名称 / URL / 密钥 三项 */
function makeVendorCard(v: CustomVendorConfig | null): HTMLElement {
  const card = document.createElement("div");
  card.className = "mori-vendor-card";
  const isNew = !v;
  const id = v?.id ?? "";

  const head = document.createElement("div");
  head.className = "mori-vendor-card-head";
  head.innerHTML =
    `<span class="mori-vendor-card-title">${isNew ? "添加 API" : escapeHtml(v!.name)}</span>` +
    `<span class="mori-vendor-card-count">${isNew ? "" : `${new Set([...v!.models, ...v!.manual].map((m) => canonicalName(m))).size} 个模型`}</span>`;
  card.appendChild(head);

  const fields = document.createElement("div");
  fields.className = "mori-vendor-fields";
  const mkField = (label: string, key: "name" | "url" | "apiKey", ph: string, type: string) => {
    const wrap = document.createElement("div");
    wrap.className = "mori-vendor-field";
    const lb = document.createElement("label");
    lb.textContent = label;
    const inp = document.createElement("input");
    inp.type = type;
    inp.placeholder = ph;
    inp.value = v ? String(v[key] ?? "") : "";
    inp.dataset.key = key;
    wrap.appendChild(lb);
    wrap.appendChild(inp);
    return wrap;
  };
  fields.appendChild(mkField("名称", "name", "例如 65535 / OpenAI", "text"));
  fields.appendChild(mkField("URL", "url", "https://api.example.com/v1", "text"));
  fields.appendChild(mkField("密钥", "apiKey", "sk-...", "password"));
  card.appendChild(fields);

  const status = document.createElement("div");
  status.className = "mori-vendor-status";
  card.appendChild(status);


  const actions = document.createElement("div");
  actions.className = "mori-vendor-actions";
  const save = document.createElement("button");
  save.type = "button";
  save.className = "mori-vendor-btn is-primary";
  save.textContent = isNew ? "添加并拉取模型" : "保存并重新拉取";
  actions.appendChild(save);

  if (!isNew) {
    // 「模型名单」按钮：打开分类弹窗设置黑白名单
    const cfg = document.createElement("button");
    cfg.type = "button";
    cfg.className = "mori-vendor-btn";
    cfg.textContent = "模型名单";
    cfg.addEventListener("click", () => openModelDialog(v!));
    actions.appendChild(cfg);

    const del = document.createElement("button");
    del.type = "button";
    del.className = "mori-vendor-btn is-danger";
    del.textContent = "删除";
    del.addEventListener("click", () => {
      if (!window.confirm(`删除厂商「${v!.name}」？`)) return;
      saveVendors(loadVendors().filter((x) => x.id !== id));
      renderVendorCards();
    });
    actions.appendChild(del);
  }
  card.appendChild(actions);

  const read = (key: string) =>
    card.querySelector<HTMLInputElement>(`input[data-key="${key}"]`)?.value.trim() ?? "";

  save.addEventListener("click", async () => {
    const name = read("name");
    let url = read("url");
    const apiKey = read("apiKey");
    if (!name) { status.textContent = "请填名称"; return; }
    if (!url) { status.textContent = "请填接口地址"; return; }
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    // 统一补成 /v1 结尾：有的厂商地址带 /v1，有的不带，不统一会拼错路径
    url = normalizeBaseUrl(url);

    save.disabled = true;
    status.textContent = "正在拉取模型列表…";
    const models = await fetchModelList(url, apiKey);
    save.disabled = false;

    const next: CustomVendorConfig = v
      ? { ...v, name, url, apiKey, models: models.length ? models : v.models, listMode: v.listMode ?? "whitelist" }
      : {
          id: `custom-${Date.now().toString(36)}`,
          name, url, apiKey, models,
          hidden: [], manual: [], allowed: [], listMode: "whitelist",
        };
    saveVendors(v ? loadVendors().map((x) => (x.id === id ? next : x)) : [...loadVendors(), next]);
    status.textContent = models.length ? `已拉取 ${models.length} 个模型` : "未拉到模型（检查地址与密钥）";
    renderVendorCards();
    if (models.length) openModelDialog(next); // 保存后自动弹出分类窗口
  });

  return card;
}

/* ==================== 分类模型窗口（黑白名单） ==================== */

const KIND_TITLE: Record<string, string> = {
  text: "文本模型",
  image: "图形模型",
  video: "视频模型",
  audio: "音频模型",
  embed: "向量模型",
  other: "其他模型",
};
const KIND_ORDER = ["text", "image", "video", "audio", "embed", "other"];

/**
 * 保存后弹出的分类模型窗口：
 * 顶部一排分类快捷按钮（全部 / 文本 / 图形 / 视频 / 音频 / 向量），点按钮只显示该类；
 * 每组可勾选，并可切换「白名单 / 黑名单」模式。
 */
function openModelDialog(v: CustomVendorConfig): void {
  // 每次打开都重建，保证是最新拉取结果
  document.getElementById("mori-model-dialog")?.remove();

  const dlg = document.createElement("div");
  dlg.id = "mori-model-dialog";
  dlg.className = "mori-model-dlg";
  dlg.innerHTML = [
    '<div class="mori-model-dlg-panel">',
    '  <div class="mori-model-dlg-head">',
    `    <span class="mori-model-dlg-title"></span>`,
    '    <button type="button" class="mori-model-dlg-close" id="mrd-close" title="关闭">×</button>',
    '  </div>',
    '  <div class="mori-model-dlg-search"><input id="mrd-search" type="text" placeholder="搜索模型名称…" autocomplete="off" spellcheck="false" /></div>',
    '  <div class="mori-model-dlg-tabs" id="mrd-tabs"></div>',
    '  <div class="mori-model-dlg-toolbar" id="mrd-toolbar"></div>',
    '  <div class="mori-model-dlg-body" id="mrd-body"></div>',
    '  <div class="mori-model-dlg-foot">',
    '    <span class="mori-model-dlg-tip"></span>',
    '    <button type="button" class="mori-vendor-btn is-primary" id="mrd-done">完成</button>',
    '  </div>',
    '</div>',
  ].join("\n");
  /*
   * 挂到 #mori-window 内（不是 body），这样遮罩会继承窗口的
   * clip-path: round 36px 圆角裁剪，四角不会露出黑色方角。
   */
  (document.getElementById("mori-window") ?? document.body).appendChild(dlg);
  dlg.querySelector<HTMLElement>(".mori-model-dlg-title")!.textContent = `${v.name} · 模型名单`;

  const close = () => {
    dlg.classList.remove("is-open");
    setTimeout(() => dlg.remove(), 200);
  };
  dlg.querySelector("#mrd-close")?.addEventListener("click", close);
  dlg.querySelector("#mrd-done")?.addEventListener("click", close);
  dlg.addEventListener("click", (e) => { if (e.target === dlg) close(); });
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") { close(); window.removeEventListener("keydown", onKey); }
  };
  window.addEventListener("keydown", onKey);

  const tabs = dlg.querySelector<HTMLElement>("#mrd-tabs")!;
  const toolbar = dlg.querySelector<HTMLElement>("#mrd-toolbar")!;
  const body = dlg.querySelector<HTMLElement>("#mrd-body")!;
  const tip = dlg.querySelector<HTMLElement>(".mori-model-dlg-tip")!;
  const searchInput = dlg.querySelector<HTMLInputElement>("#mrd-search")!;

  /** 当前选中的分类 tab：all 或某个 kind */
  let activeTab = "all";
  /** 搜索关键词（小写） */
  let keyword = "";

  // 搜索输入：实时过滤，输入即重渲染
  searchInput.addEventListener("input", () => {
    keyword = searchInput.value.trim().toLowerCase();
    render();
  });

  const render = () => {
    const cur = loadVendors().find((x) => x.id === v.id) ?? v;
    const picked = new Set(cur.allowed ?? []);
    const all = [...cur.models, ...cur.manual].filter((m, i, a) => a.indexOf(m) === i);

    // 先按搜索词过滤，再按用途分组
    const matched = keyword ? all.filter((m) => m.toLowerCase().includes(keyword)) : all;
    const groups = new Map<string, string[]>();
    for (const m of matched) {
      const k = classifyModel(m);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k)!.push(m);
    }

    /* 分类快捷按钮：全部 / 文本 / 图形 / 视频 / 音频 / 向量 / 其他 */
    tabs.textContent = "";
    const addTab = (k: string, label: string, count: number) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "mrd-tab" + (activeTab === k ? " is-active" : "");
      b.innerHTML = `<span>${label}</span><span class="mrd-tab-count">${count}</span>`;
      b.addEventListener("click", () => { activeTab = k; render(); });
      tabs.appendChild(b);
    };
    addTab("all", "全部", matched.length);
    for (const k of KIND_ORDER) {
      const items = groups.get(k);
      if (items?.length) addTab(k, KIND_TITLE[k] ?? "其他", items.length);
    }

    /*
     * 单一「全选 / 取消全选」切换按钮，作用于当前搜索结果（matched）。
     *
     * 用 noneSelected 显式记录「主动全取消」：否则 allowed 空数组既是
     * 「全部可用」又是「一个都不用」，点取消全选后会又变回全勾，
     * 表现为按钮没反应。
     */
    toolbar.textContent = "";
    const inMatch = new Set(matched);
    const allSelected = !cur.noneSelected && matched.length > 0 &&
      (picked.size === 0 || matched.every((m) => picked.has(m)));

    const toggleAll = document.createElement("button");
    toggleAll.type = "button";
    toggleAll.className = "mrd-mode-btn" + (allSelected ? " is-active" : "");
    toggleAll.textContent = allSelected ? "取消全选" : "全选";
    toggleAll.addEventListener("click", () => {
      const target = loadVendors().find((x) => x.id === v.id) ?? v;
      const curPicked = new Set(target.allowed ?? []);
      if (allSelected) {
        // 取消全选：把当前显示的移出名单；清空后置 noneSelected，
        // 保证渲染时不会因为「空 = 全部可用」又变回全勾
        if (!curPicked.size) {
          // 原本是「全部可用」，先补上搜索范围外的，再标记全取消
          target.allowed = all.filter((m) => !inMatch.has(m));
          target.noneSelected = target.allowed.length === 0;
        } else {
          target.allowed = [...curPicked].filter((id) => !inMatch.has(id));
          target.noneSelected = target.allowed.length === 0;
        }
      } else {
        // 全选：加入当前显示的，并清除「全取消」标记
        target.allowed = [...new Set([...curPicked, ...matched])];
        target.noneSelected = false;
      }
      saveVendors(loadVendors().map((x) => (x.id === target.id ? target : x)));
      render();
    });
    toolbar.appendChild(toggleAll);

    // 只渲染当前 tab 的分类
    body.textContent = "";
    const showKinds = activeTab === "all"
      ? KIND_ORDER.filter((k) => groups.get(k)?.length)
      : [activeTab];
    for (const k of showKinds) {
      const items = groups.get(k);
      if (!items?.length) continue;
      const sec = document.createElement("section");
      sec.className = "mrd-group";
      const hd = document.createElement("div");
      hd.className = "mrd-group-head";
      hd.innerHTML =
        `<span>${KIND_TITLE[k] ?? "其他模型"}</span>` +
        `<span class="mrd-group-count">${items.length}</span>`;
      sec.appendChild(hd);
      const grid = document.createElement("div");
      grid.className = "mrd-grid";
      for (const m of items) {
        const row = document.createElement("label");
        row.className = "mrd-item";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = !cur.noneSelected && (picked.has(m) || picked.size === 0);
        cb.addEventListener("change", () => {
          const set = new Set(picked);
          if (cb.checked) set.add(m); else set.delete(m);
          cur.allowed = [...set];
          // 手动勾选/取消后，就不再是「主动全取消」状态
          cur.noneSelected = false;
          saveVendors(loadVendors().map((x) => (x.id === cur.id ? cur : x)));
        });
        const name = document.createElement("span");
        name.className = "mrd-item-name";
        name.textContent = m;
        row.appendChild(cb);
        row.appendChild(name);
        if (isExpensive(m)) {
          const tag = document.createElement("span");
          tag.className = "mrd-item-tag";
          tag.textContent = "偏贵";
          row.appendChild(tag);
        }
        grid.appendChild(row);
      }
      sec.appendChild(grid);
      body.appendChild(sec);
    }
    tip.textContent = cur.noneSelected
      ? `已全部取消，没有模型可用 · 共 ${all.length} 个`
      : picked.size === 0
        ? `未勾选时全部可用 · 共 ${all.length} 个`
        : `只使用勾选的 ${picked.size} 个 · 共 ${all.length} 个`;
  };
  render();
  requestAnimationFrame(() => dlg.classList.add("is-open"));
}

function isExpensive(id: string): boolean {
  return /(pro|ultra|premium|max|opus|sonnet|gpt-4|gpt-5|o1|o3|dall-e-3)/i.test(id);
}

async function fetchModelList(url: string, apiKey: string): Promise<string[]> {
  try {
    return await invoke<string[]>("api_fetch_models", { baseUrl: url, apiKey });
  } catch {
    return [];
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
  );
}

window.addEventListener("mori:model-dir-change", () => {
  if (currentVendor === "local-llama") void renderModels();
});

/** 首次挂载 */
export function initApiSettings(): void {
  if (mounted) return;
  mounted = true;
  renderNavVendors();
  void renderModels();
  $("mori-api-back")?.addEventListener("click", goBackFromApi);
}

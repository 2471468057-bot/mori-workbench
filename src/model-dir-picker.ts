import { invoke } from "@tauri-apps/api/core";

/**
 * model-dir-picker.ts — 模型目录选择器
 *
 * 复用 fs_read_dir / fs_quick_places 的目录浏览能力，弹一个轻量面板：
 * 左侧快捷位置，右侧子目录列表，底部确认当前所在目录。
 * 选完写回 llama_set_model_dir，llama.cpp 下次扫描就用这个目录。
 */

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;

interface DirEntry {
  name: string;
  path: string;
  isDir: boolean;
}

interface QuickPlace {
  label: string;
  path: string;
  kind: string;
}

let curPath = "";
let modal: HTMLElement | null = null;
let listBox: HTMLElement | null = null;
let crumbBox: HTMLElement | null = null;
let sideBox: HTMLElement | null = null;

/** 上一级 */
function parentOf(path: string): string {
  const p = path.replace(/[\\/]+$/, "");
  const i = Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/"));
  if (i <= 0) return p;
  return p.slice(0, i);
}

/** 面包屑 */
function renderCrumbs(): void {
  if (!crumbBox) return;
  crumbBox.textContent = "";
  const parts = curPath.split(/[\\/]/).filter(Boolean);
  let acc = "";
  // 盘符要带上反斜杠
  const isDrive = /^[A-Za-z]:$/.test(parts[0] ?? "");

  const rootBtn = document.createElement("button");
  rootBtn.type = "button";
  rootBtn.className = "mori-md-crumb";
  rootBtn.textContent = isDrive ? parts[0] : "此电脑";
  rootBtn.addEventListener("click", () => {
    void navigate(isDrive ? `${parts[0]}\\` : curPath);
  });
  crumbBox.appendChild(rootBtn);

  for (let i = 1; i < parts.length; i++) {
    acc = parts.slice(0, i + 1).join("\\");
    const target = i === parts.length - 1 ? curPath : acc;
    const sep = document.createElement("span");
    sep.className = "mori-md-sep";
    sep.textContent = "›";
    crumbBox.appendChild(sep);

    const b = document.createElement("button");
    b.type = "button";
    b.className = "mori-md-crumb";
    b.textContent = parts[i];
    b.addEventListener("click", () => void navigate(target));
    crumbBox.appendChild(b);
  }
}

/** 列出当前目录的子目录 */
async function renderList(): Promise<void> {
  if (!listBox) return;
  listBox.textContent = "";

  let entries: DirEntry[] = [];
  try {
    const raw = await invoke<DirEntry[]>("fs_read_dir", { path: curPath });
    entries = raw.filter((e) => e.isDir);
  } catch {
    entries = [];
  }

  if (!entries.length) {
    const empty = document.createElement("div");
    empty.className = "mori-md-empty";
    empty.textContent = "这个文件夹下没有子文件夹";
    listBox.appendChild(empty);
    return;
  }

  for (const e of entries) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "mori-md-item";
    row.innerHTML =
      '<svg class="mori-md-folder" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/></svg>' +
      `<span class="mori-md-name">${e.name}</span>`;
    row.addEventListener("click", () => {
      // 单击进入；选它本身用底部的「就用这个文件夹」
      void navigate(e.path);
    });
    listBox.appendChild(row);
  }
}

/** 快捷位置 */
async function renderQuick(): Promise<void> {
  if (!sideBox) return;
  sideBox.textContent = "";

  let places: QuickPlace[] = [];
  try {
    places = await invoke<QuickPlace[]>("fs_quick_places");
  } catch {
    places = [];
  }

  for (const p of places) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "mori-md-place";
    b.textContent = p.label;
    b.title = p.path;
    b.addEventListener("click", () => void navigate(p.path));
    sideBox.appendChild(b);
  }
}

async function navigate(path: string): Promise<void> {
  curPath = path;
  renderCrumbs();
  await renderList();
  updateConfirmLabel();
}

function updateConfirmLabel(): void {
  const el = $("mori-md-current");
  if (el) el.textContent = curPath || "—";
}

/** 关闭面板 */
function closePicker(): void {
  modal?.classList.add("is-hidden");
}

/** 确认：把当前所在目录设为模型目录 */
async function confirmPick(): Promise<void> {
  if (!curPath) return;
  try {
    const applied = await invoke<string>("llama_set_model_dir", { path: curPath });
    const pathEl = $("mori-api-dirpath");
    if (pathEl) pathEl.textContent = applied;
    closePicker();
    // 通知外部刷新模型列表
    window.dispatchEvent(new CustomEvent("mori:model-dir-change", { detail: { path: applied } }));
  } catch (e) {
    const el = $("mori-md-current");
    if (el) el.textContent = `设置失败：${e instanceof Error ? e.message : String(e)}`;
  }
}

/** 构建面板（首次创建后复用） */
function ensureModal(): void {
  if (modal) return;
  modal = document.createElement("div");
  modal.id = "mori-model-dir-modal";
  modal.className = "mori-md-modal is-hidden";
  modal.innerHTML = [
    '<div class="mori-md-panel">',
    '  <div class="mori-md-head">',
    '    <span class="mori-md-title">选择模型目录</span>',
    '    <button type="button" class="mori-md-close" id="mori-md-close" aria-label="关闭">×</button>',
    '  </div>',
    '  <div class="mori-md-toolbar">',
    '    <button type="button" class="mori-md-up" id="mori-md-up" title="上一级">↑</button>',
    '    <div class="mori-md-crumbs" id="mori-md-crumbs"></div>',
    '  </div>',
    '  <div class="mori-md-body">',
    '    <nav class="mori-md-side" id="mori-md-side"></nav>',
    '    <div class="mori-md-list" id="mori-md-list"></div>',
    '  </div>',
    '  <div class="mori-md-foot">',
    '    <div class="mori-md-current-wrap"><span>当前：</span><code id="mori-md-current"></code></div>',
    '    <div class="mori-md-actions">',
    '      <button type="button" class="mori-md-btn" id="mori-md-cancel">取消</button>',
    '      <button type="button" class="mori-md-btn is-primary" id="mori-md-ok">就用这个文件夹</button>',
    '    </div>',
    '  </div>',
    '</div>',
  ].join("\n");
  document.body.appendChild(modal);

  listBox = modal.querySelector<HTMLElement>("#mori-md-list");
  crumbBox = modal.querySelector<HTMLElement>("#mori-md-crumbs");
  sideBox = modal.querySelector<HTMLElement>("#mori-md-side");

  modal.querySelector("#mori-md-close")?.addEventListener("click", closePicker);
  modal.querySelector("#mori-md-cancel")?.addEventListener("click", closePicker);
  modal.querySelector("#mori-md-ok")?.addEventListener("click", () => void confirmPick());
  modal.querySelector("#mori-md-up")?.addEventListener("click", () => void navigate(parentOf(curPath)));
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closePicker();
  });
}

/**
 * 打开目录选择器。
 * @param startAt 从哪个目录开始（默认当前模型目录）
 */
export async function openModelDirPicker(startAt?: string): Promise<void> {
  ensureModal();
  if (!modal) return;
  modal.classList.remove("is-hidden");

  let start = startAt ?? "";
  if (!start) {
    try {
      start = await invoke<string>("llama_model_dir");
    } catch {
      start = "";
    }
  }
  await navigate(start || "C:\\");
  await renderQuick();
}

/** 读出当前模型目录，填到 API 页的地址行 */
export async function refreshModelDirLabel(): Promise<void> {
  const bar = $("mori-api-dirbar");
  const pathEl = $("mori-api-dirpath");
  if (!bar) return;
  try {
    const dir = await invoke<string>("llama_model_dir");
    bar.hidden = false;
    if (pathEl) pathEl.textContent = dir || "—";
  } catch {
    bar.hidden = true;
  }
}

/** 绑定「更换」按钮 */
export function bindModelDirButton(): void {
  const btn = $("mori-api-dirpick");
  if (!btn) return;
  btn.addEventListener("click", () => void openModelDirPicker());
}

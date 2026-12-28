/**
 * sidebar-tooltip.ts — 左侧栏图标的液态玻璃文字提示
 *
 * 侧栏图标在 7% 宽度下只有图标，看不出是什么。
 * hover 时在图标**右侧**浮出一块液态玻璃卡片，显示名称 + 一句描述，
 * 带淡入 + 右滑 + 轻微缩放动画。
 *
 * 事件委托绑在 #mori-sidebar 上；tooltip 挂 body（position:fixed），
 * 不受侧栏 overflow:hidden 裁剪。
 */

import "./sidebar-tooltip.css";

interface TipInfo {
  name: string;
  desc: string;
}

/** 名称 + 描述（按 data-home-nav / id 取值） */
const LABELS: Record<string, TipInfo> = {
  home: { name: "主页", desc: "返回创作首页" },
  library: { name: "项目库", desc: "浏览已生成的项目" },
  space: { name: "画布空间", desc: "进入无限画布" },
  "mori-sidebar-back": { name: "设置", desc: "打开偏好与配置" },
  "mori-sidebar-up": { name: "返回上一层", desc: "回退到上一个界面" },
    "mori-sidebar-home": { name: "主页", desc: "回到创作首页" },
    "mori-sidebar-browser": { name: "豆包网页版", desc: "内置多标签浏览器 · 右键图片导入画布" },
  "mori-sidebar-photocraft": { name: "PhotoCraft", desc: "开源图像编辑器" },
  "mori-sidebar-agent": { name: "Agent", desc: "对话操控画布" },
  "mori-sidebar-workspace": { name: "工作区", desc: "浏览本地文件" },
  "mori-api-back": { name: "返回", desc: "回到上一页" },
};

function infoOf(btn: HTMLElement): TipInfo | null {
  const nav = btn.getAttribute("data-home-nav");
  if (nav && LABELS[nav]) return LABELS[nav];
  if (btn.id && LABELS[btn.id]) return LABELS[btn.id];
  // title 已被 initSidebarTooltip 摘掉（防原生提示），改读备份
  const title = btn.dataset.tooltipTitle ?? btn.getAttribute("title");
  if (title) return { name: title, desc: "" };
  const aria = btn.getAttribute("aria-label");
  if (aria) return { name: aria, desc: "" };
  return null;
}

function isTarget(el: EventTarget | null): HTMLElement | null {
  if (!(el instanceof Element)) return null;
  /*
   * 必须覆盖侧栏里**所有**可 hover 的按钮：
   *   [data-home-nav]      → 项目库 / 画布空间
   *   .mori-nav-btn        → 返回 / PhotoCraft / 主页 / 设置
   *   .mori-ca-launch-btn  → Agent / 工作区（画布页）
   * 之前漏了 ca-launch-btn，那两个按钮没有自定义提示，
   * 只能弹出浏览器原生的小黄框 title，样式和别处不一致。
   */
  const btn = el.closest<HTMLElement>(
    "#mori-sidebar [data-home-nav], #mori-sidebar .mori-nav-btn, #mori-sidebar .mori-ca-launch-btn",
  );
  return btn && infoOf(btn) ? btn : null;
}

export function initSidebarTooltip(): void {
  const sidebar = document.getElementById("mori-sidebar");
  if (!sidebar) return;
  if (document.getElementById("mori-sidebar-tooltip")) return;

  /*
   * 摘掉原生 title，避免和自定义卡片同时弹两个提示。
   * 原值备份到 dataset，infoOf 仍能作为兜底文案使用。
   */
  sidebar
    .querySelectorAll<HTMLElement>(
      "[data-home-nav], .mori-nav-btn, .mori-ca-launch-btn",
    )
    .forEach((btn) => {
      const t = btn.getAttribute("title");
      if (t) {
        btn.dataset.tooltipTitle = t;
        btn.removeAttribute("title");
      }
    });

  const tip = document.createElement("div");
  tip.id = "mori-sidebar-tooltip";
  tip.className = "sidebar-tip";
  tip.innerHTML =
    '<span class="sidebar-tip-name"></span><span class="sidebar-tip-desc"></span>';
  tip.hidden = true;
  document.body.appendChild(tip);

  const nameEl = tip.querySelector<HTMLElement>(".sidebar-tip-name")!;
  const descEl = tip.querySelector<HTMLElement>(".sidebar-tip-desc")!;

  let current: HTMLElement | null = null;
  const show = (btn: HTMLElement) => {
    if (current === btn && !tip.hidden) return;
    current = btn;
    const info = infoOf(btn);
    if (!info) return;
    nameEl.textContent = info.name;
    descEl.textContent = info.desc;
    descEl.hidden = !info.desc;
    tip.hidden = false;
    // 重启动画（快速划过多个图标时每次都重新滑入）
    tip.classList.remove("is-visible");
    void tip.offsetWidth;
    const r = btn.getBoundingClientRect();
    tip.style.left = `${r.right + 12}px`;
    tip.style.top = `${r.top + r.height / 2}px`;
    tip.classList.add("is-visible");
  };
  const hide = () => {
    if (tip.hidden) return;
    tip.classList.remove("is-visible");
    current = null;
  };

  sidebar.addEventListener(
    "pointerover",
    (e) => {
      const btn = isTarget(e.target);
      if (btn) show(btn);
    },
    { passive: true },
  );
  sidebar.addEventListener(
    "pointerout",
    (e) => {
      const btn = isTarget(e.target);
      const related = e.relatedTarget;
      if (btn && related instanceof Node && btn.contains(related)) return;
      hide();
    },
    { passive: true },
  );
  sidebar.addEventListener("pointerleave", hide, { passive: true });
  window.addEventListener("scroll", hide, { passive: true, capture: true });
  window.addEventListener("resize", hide, { passive: true });
}

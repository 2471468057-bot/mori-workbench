/**
 * 画布右键菜单
 *
 * 在画布空白处右键 → 在光标位置弹出菜单，提供三类新建入口：
 * 文本 / 绘画 / 视频。
 *
 * 菜单挂在 host（#mori-canvas-mount）下，不受相机 transform 影响，
 * 始终固定在屏幕位置。
 */

import "./context-menu.css";
import type { NodeKind } from "./types";

const ICON = {
  text: `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5 6h14M5 12h14M5 18h9"/></svg>`,
  draw: `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20l4-1 10-10a2.1 2.1 0 0 0-3-3L5 16z"/><path d="M14 6l3 3"/></svg>`,
  video: `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="12" height="12" rx="2.5"/><path d="M15 11l6-3v8l-6-3z"/></svg>`,
  compare: `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="7.5" height="16" rx="1.6"/><rect x="13.5" y="4" width="7.5" height="16" rx="1.6"/><path d="M12 3v18"/></svg>`,
};

interface MenuItem {
  kind: NodeKind;
  label: string;
  icon: string;
}

const ITEMS: MenuItem[] = [
  { kind: "text", label: "文本", icon: ICON.text },
  { kind: "draw", label: "绘画", icon: ICON.draw },
  { kind: "video", label: "视频", icon: ICON.video },
  { kind: "compare", label: "图像对比", icon: ICON.compare },
    { kind: "model3d", label: "3D 模型", icon: ICON.draw },
    { kind: "sharp3d", label: "3D 高斯", icon: ICON.draw },
    { kind: "lora", label: "LoRA", icon: ICON.draw },
  { kind: "area", label: "区域构图", icon: ICON.draw },
  { kind: "pano", label: "360 全景", icon: ICON.draw },
];

export class ContextMenu {
  private el: HTMLDivElement;
  private visible = false;
  private onPick: (kind: NodeKind) => void;
  private outsideHandler: ((e: MouseEvent) => void) | null = null;

  constructor(host: HTMLElement, onPick: (kind: NodeKind) => void) {
    this.onPick = onPick;
    this.el = document.createElement("div");
    this.el.className = "cmenu";
    this.el.setAttribute("role", "menu");
    this.el.innerHTML = ITEMS.map(
      (it) => `
      <button type="button" class="cmenu-item" role="menuitem" data-kind="${it.kind}">
        <span class="cmenu-icon">${it.icon}</span>
        <span class="cmenu-label">${it.label}</span>
      </button>`,
    ).join("");
    host.appendChild(this.el);

    // 点击菜单项
    this.el.querySelectorAll<HTMLButtonElement>(".cmenu-item").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const kind = btn.dataset.kind as NodeKind | undefined;
        this.hide();
        if (kind) this.onPick(kind);
      });
    });

    // 菜单内部交互不应触发画布的平移/框选
    for (const type of ["pointerdown", "wheel", "dblclick"] as const) {
      this.el.addEventListener(
        type,
        (ev) => ev.stopPropagation(),
        type === "wheel" ? { passive: true } : undefined,
      );
    }
  }

  /** 在指定屏幕位置显示菜单 */
  show(clientX: number, clientY: number): void {
    const host = this.el.parentElement;
    if (!host) return;
    // 关键：先标记可见，避免 hide() 的守卫把刚显示的菜单又关掉
    this.visible = true;
    this.el.classList.remove("is-leaving");
    this.el.classList.add("is-visible");
    this.el.style.visibility = "hidden";
    this.el.style.left = "0px";
    this.el.style.top = "0px";

    // 先量尺寸，再按视口边界调整，避免超出屏幕
    const rect = this.el.getBoundingClientRect();
    const hostRect = host.getBoundingClientRect();
    let left = clientX - hostRect.left;
    let top = clientY - hostRect.top;
    if (left + rect.width > hostRect.width - 8) left = hostRect.width - rect.width - 8;
    if (top + rect.height > hostRect.height - 8) top = hostRect.height - rect.height - 8;
    left = Math.max(8, left);
    top = Math.max(8, top);

    this.el.style.left = `${left}px`;
    this.el.style.top = `${top}px`;
    this.el.style.visibility = "";

    // 出现动画：淡入 + 轻微放大 + 上浮（放慢到 280ms，让变化看得见）
    this.el.animate(
      [
        { opacity: 0, transform: "scale(0.86) translateY(-8px)" },
        { opacity: 1, transform: "scale(1) translateY(0)" },
      ],
      { duration: 280, easing: "cubic-bezier(0.22, 1.2, 0.36, 1)", fill: "both" },
    );

    // 菜单项逐个浮现：错开 40ms，缩放 + 右滑入场
    const items = Array.from(this.el.querySelectorAll<HTMLElement>(".cmenu-item"));
    items.forEach((item, i) => {
      item.animate(
        [
          { opacity: 0, transform: "translateX(-10px)" },
          { opacity: 1, transform: "translateX(0)" },
        ],
        {
          duration: 240,
          delay: 60 + i * 40,
          easing: "cubic-bezier(0.22, 1.2, 0.36, 1)",
          fill: "both",
        },
      );
    });

    // 点其它位置关闭
    this.outsideHandler = (e: MouseEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (this.el.contains(t)) return;
      this.hide();
    };
    document.addEventListener("pointerdown", this.outsideHandler, true);
    document.addEventListener("contextmenu", this.outsideHandler, true);
  }

  hide(): void {
    if (!this.visible && !this.el.classList.contains("is-visible")) return;
    this.visible = false;
    this.el.classList.add("is-leaving");
    const anim = this.el.animate(
      [
        { opacity: 1, transform: "scale(1)" },
        { opacity: 0, transform: "scale(0.96)" },
      ],
      { duration: 120, easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "both" },
    );
    anim.finished
      .then(() => {
        // 期间若又被显示，就不要撤掉 is-visible
        if (this.visible) return;
        this.el.classList.remove("is-visible");
        this.el.classList.remove("is-leaving");
      })
      .catch(() => {
        if (this.visible) return;
        this.el.classList.remove("is-visible");
      });
    if (this.outsideHandler) {
      document.removeEventListener("pointerdown", this.outsideHandler, true);
      document.removeEventListener("contextmenu", this.outsideHandler, true);
      this.outsideHandler = null;
    }
  }

  isVisible(): boolean {
    return this.el.classList.contains("is-visible");
  }

  destroy(): void {
    this.hide();
    this.el.remove();
  }
}

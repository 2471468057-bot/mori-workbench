/**
 * 卡片（节点）右键菜单：发送到图片编辑器 / 下载 / 删除。
 *
 * 与空白处的「新建卡片」ContextMenu 分开用一套 DOM 结构（复用 .cmenu 样式），
 * 挂在 host（#mori-canvas-mount）下，屏幕坐标定位，不受相机变换影响。
 */

import "./context-menu.css";

export type NodeMenuAction = "edit" | "download" | "compress219" | "delete";

const ICON_EDIT = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.6"/><path d="M21 15l-5-5L5 21"/></svg>`;
const ICON_DOWNLOAD = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v10"/><path d="M8 11l4 4 4-4"/><path d="M5 19h14"/></svg>`;
const ICON_DELETE = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16"/><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/><path d="M6 7l1 13h10l1-13"/><path d="M10 11v6M14 11v6"/></svg>`;
const ICON_COMPRESS = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8h16M4 16h16"/><path d="M9 8l-3 4 3 4M15 8l3 4-3 4"/></svg>`;

export class NodeMenu {
  private el: HTMLDivElement;
  private visible = false;
  private nodeId = "";
  private onAction: (action: NodeMenuAction, nodeId: string) => void;
  private outsideHandler: ((e: MouseEvent) => void) | null = null;

  constructor(host: HTMLElement, onAction: (action: NodeMenuAction, nodeId: string) => void) {
    this.onAction = onAction;
    this.el = document.createElement("div");
    this.el.className = "cmenu node-menu";
    this.el.setAttribute("role", "menu");
    this.el.innerHTML = `
      <button type="button" class="cmenu-item" role="menuitem" data-act="edit">
        <span class="cmenu-icon">${ICON_EDIT}</span>
        <span class="cmenu-label">用图片编辑器打开</span>
      </button>
      <button type="button" class="cmenu-item" role="menuitem" data-act="download">
        <span class="cmenu-icon">${ICON_DOWNLOAD}</span>
        <span class="cmenu-label">下载</span>
      </button>
      <button type="button" class="cmenu-item" role="menuitem" data-act="compress219">
        <span class="cmenu-icon">${ICON_COMPRESS}</span>
        <span class="cmenu-label">压缩比例到 21:9</span>
      </button>
      <button type="button" class="cmenu-item is-danger" role="menuitem" data-act="delete">
        <span class="cmenu-icon">${ICON_DELETE}</span>
        <span class="cmenu-label">删除</span>
      </button>`;
    host.appendChild(this.el);

    this.el.querySelectorAll<HTMLButtonElement>(".cmenu-item").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const act = btn.dataset.act as NodeMenuAction | undefined;
        const id = this.nodeId;
        this.hide();
        if (act) this.onAction(act, id);
      });
    });

    for (const type of ["pointerdown", "wheel", "dblclick"] as const) {
      this.el.addEventListener(type, (ev) => ev.stopPropagation());
    }
  }

  /**
   * @param canEdit 该节点是否可送进图片编辑器（只有带图片的卡片才行）
   */
  show(x: number, y: number, nodeId: string, canEdit = false): void {
    const host = this.el.parentElement;
    if (!host) return;
    this.nodeId = nodeId;
    // 非图片卡片：隐藏「用图片编辑器打开」，避免点了没反应
    const editBtn = this.el.querySelector<HTMLElement>('[data-act="edit"]');
    if (editBtn) editBtn.hidden = !canEdit;
    // 压缩比例只对图片卡显示
    const compressBtn = this.el.querySelector<HTMLElement>('[data-act="compress219"]');
    if (compressBtn) compressBtn.hidden = !canEdit;
    this.visible = true;
    this.el.classList.add("is-visible");
    this.el.style.left = "0px";
    this.el.style.top = "0px";
    const rect = this.el.getBoundingClientRect();
    const hostRect = host.getBoundingClientRect();
    let left = x - hostRect.left;
    let top = y - hostRect.top;
    if (left + rect.width > hostRect.width - 8) left = hostRect.width - rect.width - 8;
    if (top + rect.height > hostRect.height - 8) top = hostRect.height - rect.height - 8;
    this.el.style.left = `${Math.max(8, left)}px`;
    this.el.style.top = `${Math.max(8, top)}px`;
    this.outsideHandler = (e: MouseEvent) => {
      const t = e.target as Node | null;
      if (t && this.el.contains(t)) return;
      this.hide();
    };
    document.addEventListener("pointerdown", this.outsideHandler, true);
  }

  hide(): void {
    if (!this.visible) return;
    this.visible = false;
    this.el.classList.remove("is-visible");
    if (this.outsideHandler) {
      document.removeEventListener("pointerdown", this.outsideHandler, true);
      this.outsideHandler = null;
    }
  }

  destroy(): void {
    this.hide();
    this.el.remove();
  }
}

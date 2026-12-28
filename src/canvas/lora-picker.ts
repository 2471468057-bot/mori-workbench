/**
 * LoRA 选择窗口
 *
 * 只有一个简洁浮层：按模型分组直接列出 LoRA，
 * 点一行即选中/取消，选中后显示强度数字并可拖动调整。
 * 右上角一个 × 关闭，没有搜索框、没有大标题栏、没有底部栏。
 *
 * 对外接口保持不变（CanvasEngine 依赖）：
 *   new LoraPicker(host, { onChange })
 *   open(nodeId, groups, selected)
 *   close() / destroy() / isOpen
 */

import "./lora-picker.css";
import type { LoraEntry } from "./types";
import type { LoraGroupInfo } from "./generation-api";

/** 去掉目录与后缀，只留好看的短名 */
export function loraShortName(name: string): string {
  return name.split("\\").pop()!.replace(/\.safetensors$/i, "");
}

export interface LoraPickerOptions {
  /** 勾选/调整后回调最新列表 */
  onChange: (list: LoraEntry[]) => void;
}

export class LoraPicker {
  private host: HTMLElement;
  private el: HTMLElement;
  private opts: LoraPickerOptions;
  private groups: LoraGroupInfo[] = [];
  private draft: LoraEntry[] = [];
  private nodeId = "";
  private openFlag = false;

  constructor(host: HTMLElement, opts: LoraPickerOptions) {
    this.host = host;
    this.opts = opts;
    this.el = document.createElement("div");
    this.el.className = "lp-root";
    this.el.hidden = true;
    this.el.innerHTML = `
      <div class="lp-backdrop" data-lp-close></div>
      <div class="lp-box" role="dialog" aria-label="LoRA">
        <button type="button" class="lp-x" data-lp-close title="关闭">×</button>
        <div class="lp-list" data-lp-list></div>
      </div>
    `;
    host.appendChild(this.el);
    this.bind();
  }

  private bind(): void {
    this.el.querySelectorAll("[data-lp-close]").forEach((b) =>
      b.addEventListener("click", () => this.close()),
    );
    // 浮层内部事件不冒泡到画布（避免拖拽/缩放）
    this.el.addEventListener("pointerdown", (e) => e.stopPropagation());
    this.el.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });
  }

  get isOpen(): boolean {
    return this.openFlag;
  }

  open(nodeId: string, groups: LoraGroupInfo[], selected: LoraEntry[]): void {
    this.nodeId = nodeId;
    this.groups = groups;
    this.draft = selected.map((x) => ({ ...x }));
    this.el.hidden = false;
    this.openFlag = true;
    this.paint();
    requestAnimationFrame(() => this.el.classList.add("is-open"));
  }

  close(): void {
    if (!this.openFlag) return;
    this.openFlag = false;
    this.el.classList.remove("is-open");
    this.el.hidden = true;
  }

  destroy(): void {
    this.el.remove();
  }

  private isSelected(name: string): boolean {
    return this.draft.some((x) => x.name === name);
  }

  private emit(): void {
    this.opts.onChange(this.draft.map((x) => ({ ...x })));
  }

  private toggle(name: string, group: string): void {
    if (this.isSelected(name)) {
      this.draft = this.draft.filter((x) => x.name !== name);
    } else {
      this.draft.push({ name, group, strength: 1 });
    }
    this.emit();
    this.paint();
  }

  private setStrength(name: string, v: number): void {
    const it = this.draft.find((x) => x.name === name);
    if (!it) return;
    it.strength = v;
    const row = this.el.querySelector<HTMLElement>(`[data-lp-row="${cssEsc(name)}"]`);
    const val = row?.querySelector<HTMLElement>(".lp-val");
    if (val) val.textContent = v.toFixed(2);
    this.emit();
  }

  private paint(): void {
    const box = this.el.querySelector<HTMLElement>("[data-lp-list]");
    if (!box) return;

    const selectedNames = new Set(this.draft.map((x) => x.name));
    const html = this.groups
      .map((g) => {
        const rows = g.loras
          .map((name) => {
            const on = selectedNames.has(name);
            const strength = this.draft.find((x) => x.name === name)?.strength ?? 1;
            return `
              <div class="lp-row${on ? " is-on" : ""}" data-lp-row="${escapeAttr(name)}" data-lp-group="${escapeAttr(g.id)}">
                <button type="button" class="lp-name" data-lp-toggle="${escapeAttr(name)}" title="${escapeAttr(name)}">
                  <span class="lp-dot"></span>
                  <span class="lp-text">${escapeHtml(loraShortName(name))}</span>
                </button>
                ${
                  on
                    ? `<input class="lp-range" type="range" min="0" max="2" step="0.05" value="${strength}" data-lp-range="${escapeAttr(name)}" />
                       <b class="lp-val">${strength.toFixed(2)}</b>`
                    : ""
                }
              </div>`;
          })
          .join("");
        return `
          <section class="lp-group">
            <h4 class="lp-group-title">${escapeHtml(g.label)}</h4>
            <div class="lp-rows">${rows}</div>
          </section>`;
      })
      .join("");

    box.innerHTML = html || `<p class="lp-empty">暂无 LoRA</p>`;

    // 事件委托
    box.querySelectorAll<HTMLElement>("[data-lp-toggle]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const name = btn.dataset.lpToggle!;
        const row = btn.closest<HTMLElement>("[data-lp-row]");
        this.toggle(name, row?.dataset.lpGroup || "");
      });
    });
    box.querySelectorAll<HTMLInputElement>("[data-lp-range]").forEach((input) => {
      input.addEventListener("input", () =>
        this.setStrength(input.dataset.lpRange!, Number(input.value)),
      );
    });
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;",
  );
}
function escapeAttr(s: string): string {
  return escapeHtml(s);
}
function cssEsc(s: string): string {
  return s.replace(/(["\\])/g, "\\$1");
}

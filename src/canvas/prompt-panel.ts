/**
 * 提示词面板（Prompt Panel）
 * 点击卡片后，在卡片下方出现的大面板。按参考截图复刻：
 *   · 深色圆角大面板
 *   · 左上：魔法按钮 + 加号按钮
 *   · 中部：大块占位文字区（输入提示词）
 *   · 底部：模型 / 画质·比例 / …（张数·图层·种子）  …… 优化提示词、白色圆形发送
 *
 * 面板本身不持有业务状态：所有控件读写外部传入的 GenerationParams，
 * 通过 onChange 回调写回画布节点。
 *
 * 动效：面板等卡片居中动画结束后，从下方淡入 + 上滑（带轻微回弹）。
 */

import "./prompt-panel.css";
import { uiScale } from "../ui-scale";
import { MetalSendButton } from "./metal-send-button";
import { loadMediaDataUrl } from "./production-card";
import { mountGlassTabs, type GlassTabsHandle } from "./qyin-tabs";
import type { GenerationParams, Quality, Ratio, NodeKind, Model3DQuality, AreaRegion } from "./types";
import {
  MODEL3D_QUALITIES,
  setLastUsedModel,
  getLastUsedModel,
  setLastUsedRatio,
  getLastUsedRatio,
  setLastUsedQuality,
  getLastUsedQuality,
} from "./types";

const ICON = {
  sparkle: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M18 15l.7 1.8L20.5 17.5l-1.8.7L18 20l-.7-1.8L15.5 17.5l1.8-.7z"/></svg>`,
  warn: `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l9 16H3z"/><path d="M12 9v4M12 16h.01"/></svg>`,
  arrowUp: `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="M5 12l7-7 7 7"/></svg>`,
  /** 透明图层：堆叠层 */
  layers: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/></svg>`,
  /** 固定种子：骰子 */
  dice: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="4"/><circle cx="8.5" cy="8.5" r="1.3" fill="currentColor" stroke="none"/><circle cx="15.5" cy="15.5" r="1.3" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none"/></svg>`,
  /** 加号 */
  plus: `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>`,
};

export interface PromptPanelOptions {
  /** 参数变化回调（写回画布节点） */
  onChange?: (patch: Partial<GenerationParams>) => void;
  /** 点击发送 */
  onSend?: (params: GenerationParams) => void;
  /** 3D 节点切换质量档位 */
  onQualityChange?: (quality: Model3DQuality) => void;
  /** 区域构图：新增小窗口 */
  onAreaAdd?: () => void;
  /** 区域构图：删除某个小窗口 */
  onAreaDelete?: (areaId: string) => void;
  /** 区域构图：隐藏/显示卡片内的小窗口 */
  onAreaToggleRegions?: () => void;
  /** 输入框获得焦点（精准修改用：切到「主窗口缩小、输入框放大」的专注模式） */
  onFocusInput?: () => void;
}

/** 可被 @ 引用的参考图（来自连入本节点的图片卡片） */
export interface ReferenceImage {
  /** 节点 id */
  id: string;
  /** 本地文件路径（用于读取 data URL） */
  srcPath: string;
  /** 显示名（文件名或节点标题） */
  name: string;
}

export class PromptPanel {
  private el: HTMLDivElement;
  private visible = false;
  private opts: PromptPanelOptions;
  /** 当前绑定的节点类型（决定显示哪些控件） */
  private kind: NodeKind = "draw";
  /** 3D 节点的质量档位 */
  private quality: Model3DQuality = "fast";
  /** 3D 档位滑杆的青音组件句柄（切节点类型时要销毁） */
  private q3Handle: GlassTabsHandle | null = null;

  /** 当前绑定的参数（面板显示某个节点时同步） */
  private params: GenerationParams = {
    prompt: "",
    model: "",
    quality: "1K",
    ratio: "1:1",
    count: 1,
    seed: null,
    useSeed: false,
    transparent: false,
  };

  private pop: HTMLElement | null = null;
  private ratioChip: HTMLElement | null = null;
  private outsideHandler: ((e: PointerEvent) => void) | null = null;
  /** 「更多」展开时用于点击外部收起 */
  private moreOutsideHandler: ((e: PointerEvent) => void) | null = null;
  /** 关闭动画结束后真正隐藏所用的定时器 */
  private hideTimer = 0;
  /**
   * 隐藏动画的句柄。
   *
   * hide() 的动画结束后会移除 is-visible —— 若这期间又调了 show()，
   * 那个延迟回调会把刚显示的面板又藏起来（精准修改框选后"输入框没了"的一个原因）。
   * show() 里先 cancel 掉它。
   */
  private hideAnim: Animation | null = null;
  /** 金属质感发送按钮（WebGL 渲染） */
  private metalSend: MetalSendButton | null = null;
  /** 当前可用的参考图（连入本节点的图片） */
  private refs: ReferenceImage[] = [];
  /** 区域构图卡的区域（可 @引用，@区域1…） */
  private areaRefs: Array<{ id: string; name: string; index: number; prompt: string }> = [];
  /** 区域构图：是否隐藏卡片内的小窗口 */
  private regionsHidden = false;
  /**
   * 精准修改（inpaint）的选区：可 @ 引用（@选区1…）。
   * 每项带一张**裁剪出的缩略图**，用户点缩略图插入 @ 引用。
   */
  /**
   * 精准修改的选区：可 @ 引用（@选区1…）。
   * 每项带**原图 URL + 选区矩形**，缩略图用 CSS 裁剪出来（不走 canvas，见 renderInpaintRefs）。
   */
  private inpaintRefs: Array<{
    id: string;
    name: string;
    index: number;
    src: string;
    region: { x: number; y: number; w: number; h: number };
  }> = [];
  /** 已引用的参考图（内联缩略图，不写进提示词文本） */
  private usedRefs: ReferenceImage[] = [];
  /** 输入框根元素（contenteditable） */
  private inputEl: HTMLElement | null = null;
  /** @ 提及弹窗 */
  private mentionEl: HTMLDivElement | null = null;
  /** 提及弹窗当前高亮索引 */
  private mentionIndex = 0;
  /** 输入法/键盘：记录 @ 触发的起始位置 */
  private mentionStart = -1;

  constructor(host: HTMLElement, opts: PromptPanelOptions = {}) {
    this.opts = opts;
    this.el = document.createElement("div");
    this.el.className = "ppanel";
    this.el.innerHTML = `
      <!-- 参考图缩略图：来自连入本节点的图片卡片 -->
      <!-- 参考图与区域条：同一排，一起换行 -->
    <div class="ppanel-chips">
      <div class="ppanel-refs" hidden></div>
      <div class="ppanel-inpaints" hidden></div>
      <div class="ppanel-areas" hidden></div>
    </div>
      <div class="ppanel-body">
        <!-- 用 contenteditable 而不是 textarea：缩略图要能内联在文字中间 -->
        <div
          class="ppanel-input"
          contenteditable="true"
          spellcheck="false"
          data-placeholder="输入提示词...（输入 @ 引用参考图）"
        ></div>
      </div>
      <div class="ppanel-bar">
        <button type="button" class="ppanel-chip" id="ppanel-model-chip" title="选择模型">${ICON.warn}<span class="ppanel-model-label">Flux Kontext</span></button>
        <span class="ppanel-sep"></span>
        <button type="button" class="ppanel-chip" id="ppanel-ratio-chip" title="画质与比例"><span class="ppanel-ratio-label">1:1 · 1K</span></button>
        <span class="ppanel-sep"></span>
        <!-- 「…」按钮：点击后被右侧的「更多」控件组整体替换（原位消失） -->
        <button type="button" class="ppanel-more" id="ppanel-more-chip" title="更多">
          <span class="ppanel-more-dots">…</span>
        </button>
        <!-- 更多控件组：占据「…」的位置，紧凑排布 -->
        <div class="ppanel-inline" id="ppanel-inline" aria-hidden="true">
          <button type="button" class="pin-item" data-extra="count">
            <b class="pe-value">1x</b>
          </button>
          <!-- 图层：开关样式（纯图标） -->
          <button type="button" class="pin-switch" data-extra="layer" title="透明图层">
            <span class="pin-track"><span class="pin-knob"></span></span>
          </button>
          <!-- 种子：纯图标 -->
          <button type="button" class="pin-icon-btn" data-extra="seed" title="固定种子">
            ${ICON.dice}
          </button>
        </div>
        <span class="ppanel-spacer"></span>
        <!-- 添加小窗口：仅区域构图卡显示（纯图标） -->
        <button type="button" class="ppanel-addwin" id="ppanel-addwin-chip" title="添加小窗口" hidden>
          ${ICON.plus}
        </button>
        <!-- 优化提示词（纯图标，位于发送按钮左侧） -->
        <button type="button" class="ppanel-polish" id="ppanel-polish-chip" title="优化提示词">
          ${ICON.sparkle}
        </button>
        <button type="button" class="ppanel-send" title="发送">
          <span class="ppanel-send-icon">${ICON.arrowUp}</span>
        </button>
      </div>
      <!-- 模型选择弹窗（在 chip 正上方） -->
      <div class="ppanel-pop ppanel-model-pop" hidden>
        <div class="pm-list">
          <p class="pm-empty">暂无模型，稍后可在此添加</p>
        </div>
      </div>
      <!-- 画质 + 比例 弹窗（在 chip 正上方） -->
      <div class="ppanel-pop" hidden>
        <section class="ppanel-pop-sec">
          <h4>画质</h4>
          <div class="ppanel-quality">
            <button type="button" class="pq-opt" data-q="auto">自适应</button>
            <button type="button" class="pq-opt is-active" data-q="1K">1K</button>
            <button type="button" class="pq-opt" data-q="2K">2K</button>
            <button type="button" class="pq-opt" data-q="4K">4K</button>
            <button type="button" class="pq-opt pq-banana3-only" data-q="8K">8K</button>
          </div>
        </section>
        <section class="ppanel-pop-sec">
          <h4>比例</h4>
          <div class="ppanel-ratios">
            <button type="button" class="pr-opt" data-r="auto">
              <span class="pr-icon pr-icon-auto"></span><span class="pr-label">自适应</span>
            </button>
            <button type="button" class="pr-opt is-active" data-r="1:1">
              <span class="pr-icon pr-icon-1-1"></span><span class="pr-label">1:1</span>
            </button>
            <button type="button" class="pr-opt" data-r="16:9">
              <span class="pr-icon pr-icon-16-9"></span><span class="pr-label">16:9</span>
            </button>
            <button type="button" class="pr-opt" data-r="9:16">
              <span class="pr-icon pr-icon-9-16"></span><span class="pr-label">9:16</span>
            </button>
            <button type="button" class="pr-opt" data-r="4:3">
              <span class="pr-icon pr-icon-4-3"></span><span class="pr-label">4:3</span>
            </button>
            <button type="button" class="pr-opt" data-r="3:4">
              <span class="pr-icon pr-icon-3-4"></span><span class="pr-label">3:4</span>
            </button>
            <button type="button" class="pr-opt" data-r="21:9">
              <span class="pr-icon pr-icon-21-9"></span><span class="pr-label">21:9</span>
            </button>
            <button type="button" class="pr-opt" data-r="3:2">
              <span class="pr-icon pr-icon-3-2"></span><span class="pr-label">3:2</span>
            </button>
            <button type="button" class="pr-opt" data-r="2:3">
              <span class="pr-icon pr-icon-2-3"></span><span class="pr-label">2:3</span>
            </button>
            <button type="button" class="pr-opt pr-banana3-only" data-r="1:4">
              <span class="pr-icon pr-icon-1-4"></span><span class="pr-label">1:4</span>
            </button>
            <button type="button" class="pr-opt pr-banana3-only" data-r="4:1">
              <span class="pr-icon pr-icon-4-1"></span><span class="pr-label">4:1</span>
            </button>
            <button type="button" class="pr-opt pr-banana3-only" data-r="1:8">
              <span class="pr-icon pr-icon-1-8"></span><span class="pr-label">1:8</span>
            </button>
            <button type="button" class="pr-opt pr-banana3-only" data-r="8:1">
              <span class="pr-icon pr-icon-8-1"></span><span class="pr-label">8:1</span>
            </button>
            <button type="button" class="pr-opt pr-banana3-only" data-r="4:5">
              <span class="pr-icon pr-icon-4-5"></span><span class="pr-label">4:5</span>
            </button>
            <button type="button" class="pr-opt pr-banana3-only" data-r="5:4">
              <span class="pr-icon pr-icon-5-4"></span><span class="pr-label">5:4</span>
            </button>
            <button type="button" class="pr-opt" data-r="2:1">
              <span class="pr-icon pr-icon-2-1"></span><span class="pr-label">2:1 全景</span>
            </button>
          </div>
        </section>
      </div>
    `;
    host.appendChild(this.el);

    // 面板内交互不应触发画布的平移/框选/框选清除
    for (const type of ["pointerdown", "wheel", "dblclick"] as const) {
      this.el.addEventListener(
        type,
        (ev) => ev.stopPropagation(),
        type === "wheel" ? { passive: true } : undefined,
      );
    }

    this.initPop();
    this.initModelPop();
    this.initMore();
    this.initPolish();
    this.initInput();
  }

  /** 绑定提示词输入与发送 */
  private initInput(): void {
    const input = this.el.querySelector<HTMLElement>(".ppanel-input");
    const send = this.el.querySelector<HTMLButtonElement>(".ppanel-send");
    if (!input) return;
    this.inputEl = input;

    /*
     * 输入框获得焦点 → 通知引擎。
     * 精准修改时引擎会切到专注模式（主窗口缩小、输入框放大）。
     */
    input.addEventListener("focus", () => {
      this.opts.onFocusInput?.();
    });

    // 金属质感发送按钮：canvas 作为背景层，箭头图标叠在上面
    if (send) {
      this.metalSend = new MetalSendButton(send);
    }

    // 粘贴只取纯文本，避免富文本/图片粘贴进来搞乱 DOM
    input.addEventListener("paste", (e) => {
      e.preventDefault();
      const text = e.clipboardData?.getData("text/plain") ?? "";
      document.execCommand("insertText", false, text);
    });

    input.addEventListener("input", () => {
      const prompt = this.readPromptText();
      this.params.prompt = prompt;
      this.opts.onChange?.({ prompt });
      this.syncSendReady();
      this.syncPlaceholder();
    });

    send?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (!this.params.prompt.trim() && !this.inputRefCount()) return;
      this.opts.onSend?.({ ...this.params });
    });

    this.initMention(input);
    this.bindAddWindowButton();
    this.syncPlaceholder();
  }

  /**
   * 同步发送按钮的「就绪」状态：
   * 有文字（或已插入参考图）就高亮可点，否则置灰禁用。
   */
  private syncSendReady(): void {
    const send = this.el.querySelector<HTMLButtonElement>(".ppanel-send");
    if (!send) return;
    const ready = this.params.prompt.trim().length > 0 || this.inputRefCount() > 0;
    send.classList.toggle("is-ready", ready);
    send.disabled = !ready;
    this.metalSend?.setPaused(!ready);
  }

  /** 读取输入框的纯文本（内联缩略图节点不计入文字） */
  private readPromptText(): string {
    const input = this.inputEl;
    if (!input) return "";
    let out = "";
    const walk = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        out += node.textContent ?? "";
        return;
      }
      const el = node as HTMLElement;
      /*
       * 区域缩略图：面板上只显示序号徽标，但文本流里要还原成 @区域N，
       * 这样 parseAreaPrompts 仍能按 @区域N 切分各区域内容。
       */
      if (el.dataset && el.dataset.areaChip !== undefined) {
        out += `@区域${Number(el.dataset.areaChip) + 1}\u00A0`;
        return;
      }
      /*
       * 精准修改的选区 chip：还原成 @选区N，
       * 这样发送时能把提示词按选区切开、分别应用。
       */
      if (el.dataset && el.dataset.inpaintChip !== undefined) {
        out += `@选区${Number(el.dataset.inpaintChip) + 1}\u00A0`;
        return;
      }
      // 内联缩略图：跳过，不当作文字
      if (el.dataset && el.dataset.inlineRef) return;
      if (el.tagName === "BR") {
        out += "\n";
        return;
      }
      // 块级元素之间补换行
      const isBlock = /^(DIV|P)$/.test(el.tagName);
      el.childNodes.forEach(walk);
      if (isBlock && out && !out.endsWith("\n")) out += "\n";
    };
    input.childNodes.forEach(walk);
    return out.replace(/\n+$/, "");
  }

  /** 输入框里内联缩略图数量 */
  private inputRefCount(): number {
    // 参考图缩略图 + 区域缩略图 + 选区缩略图都算「已插入内容」
    return (
      this.inputEl?.querySelectorAll(
        "[data-inline-ref], [data-area-chip], [data-inpaint-chip]",
      ).length ?? 0
    );
  }

  /** contenteditable 没有原生 placeholder，用伪元素 + data 属性模拟 */
  private syncPlaceholder(): void {
    const input = this.inputEl;
    if (!input) return;
    const empty = !input.textContent?.trim() && !this.inputRefCount();
    input.classList.toggle("is-empty", empty);
  }

  /**
   * 绑定参考图列表（连入本节点的图片卡片）。
   * 渲染成缩略图条，并作为 @ 提及的候选。
   */
  bindReferences(refs: ReferenceImage[]): void {
    this.refs = refs;
    // 切换节点时清空内联引用，避免把上一张卡片的引用带过来
    this.usedRefs = [];
    this.renderRefs();
  }

  /**
   * 绑定精准修改（inpaint）的选区：每个选区一个缩略图，可 @ 引用（@选区1…）。
   *
   * @param regions 选区列表（带原图 URL + 归一化矩形，缩略图由 CSS 裁剪）
   */
  bindInpaintRegions(
    regions: Array<{
      id: string;
      name: string;
      src: string;
      region: { x: number; y: number; w: number; h: number };
    }>,
  ): void {
    this.inpaintRefs = regions.map((r, i) => ({
      id: r.id,
      name: r.name || `选区${i + 1}`,
      index: i,
      src: r.src,
      region: r.region,
    }));
    this.renderInpaintRefs();
  }

  /**
   * 用 CSS 把原图裁出选区那一块，作为缩略图背景。
   *
   * 为什么不用 canvas：canvas 画 asset:// 图片属于跨域污染，
   * toDataURL 会抛 SecurityError，结果缩略图全是黑块（用户反馈）。
   * background-size / background-position 的百分比本身就按「容器尺寸」缩放，
   * 正好能表达「只显示 region 那一块」：
   *   · size  = 100 / region 比例  → 把该块放大到铺满容器
   *   · pos   = x / (1 - w)        → 让该块的左上角对齐容器左上角
   */
  private cropBgStyle(
    src: string,
    region: { x: number; y: number; w: number; h: number },
  ): string {
    if (!src) return "";
    const w = Math.max(0.001, Math.min(1, region.w));
    const h = Math.max(0.001, Math.min(1, region.h));
    const size = `${(100 / w).toFixed(2)}% ${(100 / h).toFixed(2)}%`;
    const px = w >= 1 ? 0 : (region.x / (1 - w)) * 100;
    const py = h >= 1 ? 0 : (region.y / (1 - h)) * 100;
    return (
      `background-image:url('${escapeHtml(src)}');` +
      `background-size:${size};` +
      `background-position:${Math.max(0, Math.min(100, px)).toFixed(2)}% ${Math.max(0, Math.min(100, py)).toFixed(2)}%;` +
      `background-repeat:no-repeat;`
    );
  }

  /** 渲染输入框上方的选区缩略图条 */
  private renderInpaintRefs(): void {
    const box = this.el.querySelector<HTMLElement>(".ppanel-inpaints");
    if (!box) return;
    if (!this.inpaintRefs.length) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    box.hidden = false;
    box.innerHTML = this.inpaintRefs
      .map(
        (r) => `
        <button type="button" class="ppanel-inpaint" data-inpaint-hit="${r.index}" title="${escapeHtml(r.name)}（点击插入 @${escapeHtml(r.name)}）">
          <span class="ppanel-inpaint-thumb" style="${this.cropBgStyle(r.src, r.region)}"></span>
          <span class="ppanel-inpaint-num">${r.index + 1}</span>
        </button>`,
      )
      .join("");

    // 点缩略图 → 插入 @选区N
    box.querySelectorAll<HTMLButtonElement>("[data-inpaint-hit]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const r = this.inpaintRefs[Number(btn.dataset.inpaintHit)];
        if (r) this.insertInpaintMention(r);
      });
    });
  }

  /** 插入 @选区N 的内联 chip（和区域引用同一套写法） */
  private insertInpaintMention(sel: { id: string; name: string; index: number }): void {
    const input = this.inputEl;
    if (!input) return;
    // 先删掉用户打出的 @关键词
    const node = this.mentionNode;
    if (node && this.mentionStart >= 0) {
      const text = node.textContent ?? "";
      const head = text.slice(0, this.mentionStart);
      const tail = text.slice(this.mentionStart + 1 + this.mentionKeyword.length);
      node.textContent = head + tail;
      const sel0 = window.getSelection();
      if (sel0) {
        const r = document.createRange();
        r.setStart(node, head.length);
        r.collapse(true);
        sel0.removeAllRanges();
        sel0.addRange(r);
      }
    }
    const chip = document.createElement("span");
    chip.className = "ppanel-inline-area is-inpaint";
    chip.contentEditable = "false";
    chip.dataset.inpaintChip = String(sel.index);
    chip.title = sel.name;
    /*
     * chip 里显示**裁剪缩略图 + 序号**，而不是只有一个数字 ——
     * 用户要能看出这条 @ 指的是哪块区域（之前全是黑块/纯数字，难以分辨）。
     * readPromptText 见到 data-inpaint-chip 就直接输出 @选区N，
     * 所以这里放什么都不影响最终提示词文本。
     */
    const thumb = this.inpaintRefs[sel.index];
    chip.innerHTML =
      `<span class="ppanel-inline-area-thumb" style="${thumb ? this.cropBgStyle(thumb.src, thumb.region) : ""}"></span>` +
      `<span class="ppanel-inline-area-num">${sel.index + 1}</span>`;
    this.insertNodeAtCaret(chip);
    this.insertNodeAtCaret(document.createTextNode("\u00A0"));
    if (this.mentionEl) this.mentionEl.hidden = true;
    this.mentionStart = -1;
    this.inputEl?.dispatchEvent(new Event("input", { bubbles: true }));
  }

  /**
   * 绑定区域构图卡的区域列表：每个区域都能被 @ 引用（@区域1、@区域2…）。
   * 区域不是图片，所以单独维护 mention 候选，与参考图缩略图区分开。
   */
  bindAreas(areas: AreaRegion[]): void {
    this.areaRefs = areas.map((a, i) => ({
      id: a.id,
      name: `区域${i + 1}`,
      index: i,
      prompt: a.prompt ?? "",
    }));
    this.renderAreas();
    this.syncAddWindowButton();
  }

  /**
   * 渲染输入框上方的区域条：
   *   · 每个区域一个缩略图（显示序号 + 内容摘要），点缩略图插入 @区域N
   *   · 缩略图右上角的 × 直接删除该区域
   *   · 末尾一个「+ 添加小窗口」按钮
   */
  /** 设置「是否隐藏卡片内小窗口」，并刷新区域条上的眼睛状态 */
  setRegionsHidden(hide: boolean): void {
    this.regionsHidden = hide;
    this.renderAreas();
  }

  private renderAreas(): void {
    const box = this.el.querySelector<HTMLElement>(".ppanel-areas");
    if (!box) return;
    if (!this.areaRefs.length) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    box.hidden = false;
    box.innerHTML = this.areaRefs
      .map(
        (a, i) => {
          // 文字过长时缩小字号，避免撑爆胶囊
          const long = a.prompt.trim().length > 14 ? " is-long" : "";
          return `
        <div class="ppanel-area" data-area-id="${escapeHtml(a.id)}">
          <button type="button" class="ppanel-area-hit" data-area-hit="${i}" title="${escapeHtml(a.name)}">
            <span class="ppanel-area-num">${a.index + 1}</span>
            ${
              a.prompt.trim()
                ? `<span class="ppanel-area-text${long}">${escapeHtml(a.prompt)}</span>`
                : ""
            }
          </button>
          <button type="button" class="ppanel-area-x" data-area-del="${i}" title="删除"><svg viewBox="0 0 24 24" width="9" height="9" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
        </div>`;
        },
      )
      .join("") + `
        <button type="button" class="ppanel-area-eye${this.regionsHidden ? " is-off" : ""}" data-area-eye title="${this.regionsHidden ? "显示小窗口" : "隐藏小窗口"}">
          ${
            this.regionsHidden
              ? `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 3l18 18M10.6 10.6a2 2 0 002.8 2.8"/><path d="M9.9 5.2A9.7 9.7 0 0112 5c5 0 9 4.5 9 7 0 .8-.5 1.9-1.4 3"/><path d="M6.2 6.2C3.9 7.8 3 9.9 3 12c0 2.5 4 7 9 7 1.4 0 2.7-.3 3.8-.9"/></svg>`
              : `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="2.6"/></svg>`
          }
        </button>
        <button type="button" class="ppanel-area-add" data-area-add title="添加小窗口">+</button>`;

    // 点缩略图 → 插入 @区域N
    box.querySelectorAll<HTMLButtonElement>("[data-area-hit]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const a = this.areaRefs[Number(btn.dataset.areaHit)];
        if (a) this.insertAreaMention(a);
      });
    });
    // 点 × → 删除该区域
    box.querySelectorAll<HTMLButtonElement>("[data-area-del]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const i = Number(btn.dataset.areaDel);
        const a = this.areaRefs[i];
        if (a) this.opts.onAreaDelete?.(a.id);
      });
    });
    // 「+ 小窗口」→ 通知外部新增区域
    box.querySelector<HTMLButtonElement>("[data-area-add]")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.opts.onAreaAdd?.();
    });
    // 眼睛 → 隐藏/显示卡片内的小窗口
    box.querySelector<HTMLButtonElement>("[data-area-eye]")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.opts.onAreaToggleRegions?.();
    });
  }

  /**
   * 输入框底栏的「+ 窗口」按钮：仅区域构图卡显示。
   * 点了就新增一个小窗口。
   */
  private bindAddWindowButton(): void {
    const btn = this.el.querySelector<HTMLButtonElement>("#ppanel-addwin-chip");
    if (!btn) return;
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.opts.onAreaAdd?.();
    });
  }

  /** 区域构图卡：显示/隐藏底栏的「+ 窗口」按钮 */
  private syncAddWindowButton(): void {
    const btn = this.el.querySelector<HTMLButtonElement>("#ppanel-addwin-chip");
    if (!btn) return;
    btn.hidden = this.kind !== "area";
  }

  /**
   * 解析输入框里的「@区域N 内容」写法，得到每个区域的内容。
   *
   * 例如输入：
   *   @区域1 一只发光的机械猫
   *   @区域2 紫红色黄昏天空
   * → { 区域1: "一只发光的机械猫", 区域2: "紫红色黄昏天空" }
   *
   * 规则：
   *   · 每个 @区域N 后面到下一个 @区域N（或行尾）之间的文字，就是该区域内容；
   *   · 没有 @ 的文字视为整图描述（scenePrompt）。
   */
  parseAreaPrompts(text: string): {
    areas: Array<{ index: number; prompt: string }>;
    scenePrompt: string;
  } {
    const src = text ?? "";
    const re = /@区域\s*(\d+)\s*/g;
    const found: Array<{ index: number; prompt: string }> = [];
    const sceneParts: string[] = [];
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
      // @ 之前的内容属于整图描述
      const before = src.slice(last, m.index).trim();
      if (before) sceneParts.push(before);
      const idx = Number(m[1]) - 1;
      // 内容到下一个 @区域N 为止
      const nextIdx = src.indexOf("@区域", m.index + m[0].length);
      const end = nextIdx < 0 ? src.length : nextIdx;
      const body = src.slice(m.index + m[0].length, end).trim();
      found.push({ index: idx, prompt: body });
      last = end;
    }
    if (last < src.length) {
      const tail = src.slice(last).trim();
      if (tail) sceneParts.push(tail);
    }
    return { areas: found, scenePrompt: sceneParts.join(" ").trim() };
  }

  /**
   * 解析输入框里的「@选区N 内容」写法，得到每个选区的内容。
   *
   * 与 parseAreaPrompts 同构，只是关键字不同（@选区N）。
   *   · 每个 @选区N 后面到下一个 @选区N（或行尾）之间的文字，就是该选区的内容；
   *   · 没有 @ 的文字视为整图描述（scenePrompt）—— 作用于所有选区。
   */
  parseInpaintPrompts(text: string): {
    selections: Array<{ index: number; prompt: string }>;
    scenePrompt: string;
  } {
    const src = text ?? "";
    const re = /@选区\s*(\d+)\s*/g;
    const found: Array<{ index: number; prompt: string }> = [];
    const sceneParts: string[] = [];
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
      const before = src.slice(last, m.index).trim();
      if (before) sceneParts.push(before);
      const idx = Number(m[1]) - 1;
      const nextIdx = src.indexOf("@选区", m.index + m[0].length);
      const end = nextIdx < 0 ? src.length : nextIdx;
      const body = src.slice(m.index + m[0].length, end).trim();
      found.push({ index: idx, prompt: body });
      last = end;
    }
    if (last < src.length) {
      const tail = src.slice(last).trim();
      if (tail) sceneParts.push(tail);
    }
    return { selections: found, scenePrompt: sceneParts.join(" ").trim() };
  }

  /** 在输入框里插入区域缩略图（只显示序号徽标，文字不落到面板上） */
  private insertAreaMention(area: { id: string; name: string }): void {
    const input = this.inputEl;
    if (!input) return;
    // 先删掉用户打出的 @关键词
    const node = this.mentionNode;
    if (node && this.mentionStart >= 0) {
      const text = node.textContent ?? "";
      const head = text.slice(0, this.mentionStart);
      const tail = text.slice(this.mentionStart + 1 + this.mentionKeyword.length);
      node.textContent = head + tail;
      const sel0 = window.getSelection();
      if (sel0) {
        const r = document.createRange();
        r.setStart(node, head.length);
        r.collapse(true);
        sel0.removeAllRanges();
        sel0.addRange(r);
      }
    }
    const idx = this.areaRefs.findIndex((a) => a.id === area.id);
    const chip = document.createElement("span");
    chip.className = "ppanel-inline-area";
    chip.contentEditable = "false";
    chip.dataset.areaChip = String(idx >= 0 ? idx : 0);
    chip.title = area.name;
    chip.textContent = String((idx >= 0 ? idx : 0) + 1);
    this.insertNodeAtCaret(chip);
    this.insertNodeAtCaret(document.createTextNode("\u00A0"));
    if (this.mentionEl) this.mentionEl.hidden = true;
    this.mentionStart = -1;
    this.inputEl?.dispatchEvent(new Event("input", { bubbles: true }));
  }

  /** 渲染参考图缩略图条 */
  private renderRefs(): void {
    const box = this.el.querySelector<HTMLElement>(".ppanel-refs");
    if (!box) return;
    if (!this.refs.length) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    box.hidden = false;
    /*
     * 标签里只显示名称的**前一小段**（完整名字放 title，hover 可看）。
     * 参考图名多是「1797152892099-392b233ecdf9b5f9...png」这类长串，
     * 全显示会把标签撑得很长、挤占输入区（用户反馈"太大了"）。
     */
    const shortRefName = (name: string): string => {
      const base = name.replace(/\.[a-z0-9]+$/i, ""); // 去掉扩展名
      return base.length > 12 ? `${base.slice(0, 12)}…` : base;
    };
    box.innerHTML = this.refs
      .map(
        (r) => `
        <button type="button" class="ppanel-ref" data-ref-id="${r.id}" title="${escapeHtml(r.name)}">
          <span class="ppanel-ref-thumb" data-src="${escapeHtml(r.srcPath)}"></span>
          <span class="ppanel-ref-name">${escapeHtml(shortRefName(r.name))}</span>
        </button>`,
      )
      .join("");

    // 异步填充缩略图（复用卡片缓存）
    box.querySelectorAll<HTMLElement>(".ppanel-ref-thumb").forEach((thumb) => {
      const src = thumb.dataset.src;
      if (!src) return;
      void loadMediaDataUrl(src)
        .then((url) => {
          thumb.style.backgroundImage = `url("${url}")`;
          thumb.classList.add("is-loaded");
        })
        .catch(() => {
          /* 读取失败时保留占位 */
        });
    });

    // 点缩略图 → 直接插入到提示词
    box.querySelectorAll<HTMLButtonElement>(".ppanel-ref").forEach((btn, i) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.insertMention(this.refs[i]);
      });
    });
  }

  /** @ 提及弹窗与键盘交互（contenteditable 版本） */
  private initMention(input: HTMLElement): void {
    this.mentionEl = document.createElement("div");
    this.mentionEl.className = "ppanel-mention";
    this.mentionEl.hidden = true;
    // 挂在面板的父层（host），而不是面板内部：
    // .ppanel 有 overflow-y: auto，挂里面会被裁切或撑出滚动条。
    (this.el.parentElement ?? document.body).appendChild(this.mentionEl);

    const close = () => {
      if (this.mentionEl) this.mentionEl.hidden = true;
      this.mentionStart = -1;
      this.mentionKeyword = "";
    };

    input.addEventListener("input", () => {
      const kw = this.currentMentionKeyword();
      if (kw === null) {
        close();
        return;
      }
      const q = kw.toLowerCase();
      // 候选 = 参考图 + 区域（区域构图卡用 @区域1… 指定每块内容）+ 选区（精准修改用 @选区1…）
      const cands: Array<
        | { kind: "img"; idx: number; name: string; srcPath: string }
        | { kind: "area"; idx: number; name: string }
        | { kind: "inpaint"; idx: number; name: string }
      > = [];
      this.refs.forEach((r, i) => {
        if (r.name.toLowerCase().includes(q)) {
          cands.push({ kind: "img", idx: i, name: r.name, srcPath: r.srcPath });
        }
      });
      this.areaRefs.forEach((a, i) => {
        if (a.name.toLowerCase().includes(q)) {
          cands.push({ kind: "area", idx: i, name: a.name });
        }
      });
      this.inpaintRefs.forEach((s, i) => {
        if (s.name.toLowerCase().includes(q)) {
          cands.push({ kind: "inpaint", idx: i, name: s.name });
        }
      });
      if (!cands.length) {
        close();
        return;
      }
      this.mentionKeyword = kw;
      this.mentionIndex = 0;
      this.renderMention(cands);
    });

    input.addEventListener("keydown", (e) => {
      if (!this.mentionEl || this.mentionEl.hidden) return;
      const items = Array.from(
        this.mentionEl.querySelectorAll<HTMLElement>(".ppanel-mention-item"),
      );
      if (e.key === "ArrowDown") {
        e.preventDefault();
        this.mentionIndex = (this.mentionIndex + 1) % items.length;
        this.highlightMention(items);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        this.mentionIndex = (this.mentionIndex - 1 + items.length) % items.length;
        this.highlightMention(items);
      } else if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const btn = items[this.mentionIndex];
        // 同鼠标点击：用 data-real（本类数组的真实下标），不是扁平列表位置
        const real = Number(btn?.dataset.real ?? -1);
        if (btn?.dataset.kind === "area") {
          const area = this.areaRefs[real];
          if (area) this.insertAreaMention(area);
        } else if (btn?.dataset.kind === "inpaint") {
          const sel = this.inpaintRefs[real];
          if (sel) this.insertInpaintMention(sel);
        } else {
          const ref = this.refs[real];
          if (ref) this.insertMention(ref);
        }
        close();
      } else if (e.key === "Escape") {
        close();
      }
    });

    input.addEventListener("blur", () => {
      window.setTimeout(close, 120);
    });
  }

  /**
   * 探测光标前是否有未结束的 `@关键词`。
   * 返回关键词（可为空串），没有则返回 null。
   */
  private currentMentionKeyword(): string | null {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || !this.inputEl) return null;
    const range = sel.getRangeAt(0);
    if (!this.inputEl.contains(range.startContainer)) return null;
    const node = range.startContainer;

    /*
     * 兜底：光标落在**元素节点**上（不是在文本节点里）时也要能识别 @。
     *
     * 输入框里插入过缩略图 chip 之后，光标很容易停在 chip 前后的元素位置，
     * startContainer 就变成 DIV / SPAN 而不是 TEXT_NODE —— 之前直接 return null，
     * 表现就是「输入 @ 后弹窗不出来」（用户反馈）。
     * 这里退一步：用光标前的整个文本内容判断。
     */
    if (node.nodeType !== Node.TEXT_NODE) {
      const before = range.cloneRange();
      before.selectNodeContents(this.inputEl);
      before.setEnd(range.startContainer, range.startOffset);
      const frag = before.cloneContents();
      const tmp = document.createElement("div");
      tmp.appendChild(frag);
      const text = tmp.textContent ?? "";
      const at = text.lastIndexOf("@");
      if (at < 0) return null;
      const after = text.slice(at + 1);
      if (/\s/.test(after)) return null;
      // 元素节点上没有可直接编辑的文本，插入时会走 insertNodeAtCaret，故 node 留空
      this.mentionStart = at;
      this.mentionNode = null;
      return after;
    }

    const text = node.textContent ?? "";
    const head = text.slice(0, range.startOffset);
    const at = head.lastIndexOf("@");
    if (at < 0) return null;
    const after = head.slice(at + 1);
    if (/\s/.test(after)) return null;
    this.mentionStart = at;
    this.mentionNode = node as Text;
    return after;
  }

  /** 渲染 @ 提及候选列表（参考图 + 区域 + 选区） */
  private renderMention(
    cands: Array<
      | { kind: "img"; idx: number; name: string; srcPath: string }
      | { kind: "area"; idx: number; name: string }
      | { kind: "inpaint"; idx: number; name: string }
    >,
  ): void {
    if (!this.mentionEl) return;
    this.mentionEl.hidden = false;
    this.mentionEl.innerHTML = cands
      .map((c, i) => {
        const thumb =
          c.kind === "img"
            ? `<span class="ppanel-mention-thumb" data-src="${escapeHtml(c.srcPath)}"></span>`
            : c.kind === "inpaint"
              ? `<span class="ppanel-mention-thumb is-sel" style="${(() => {
                  const r = this.inpaintRefs[c.idx];
                  return r ? this.cropBgStyle(r.src, r.region) : "";
                })()}"></span>`
              : `<span class="ppanel-mention-num">${c.idx + 1}</span>`;
        return `
        <button type="button" class="ppanel-mention-item${i === this.mentionIndex ? " is-active" : ""}" data-idx="${i}" data-kind="${c.kind}" data-real="${c.idx}">
          ${thumb}
          <span class="ppanel-mention-name">${escapeHtml(c.name)}</span>
        </button>`;
      })
      .join("");

    // 缩略图异步填充
    this.mentionEl.querySelectorAll<HTMLElement>(".ppanel-mention-thumb").forEach((thumb) => {
      const src = thumb.dataset.src;
      if (!src) return;
      void loadMediaDataUrl(src)
        .then((url) => {
          thumb.style.backgroundImage = `url("${url}")`;
        })
        .catch(() => {});
    });

    // 点击选择
    this.mentionEl.querySelectorAll<HTMLButtonElement>(".ppanel-mention-item").forEach((btn) => {
      btn.addEventListener("mousedown", (ev) => {
        // mousedown 阻止 blur，避免弹窗先消失
        ev.preventDefault();
        /*
         * 两个索引必须分清（这是「@ 里点选区缩略图没反应」的根因）：
         *   · data-idx  = 候选在**扁平列表**里的位置（用于高亮/键盘上下）
         *   · data-real = 该候选在**自己那一类数组**里的真实下标
         * 之前点击时拿 data-idx 去查 inpaintRefs/refs/areaRefs，
         * 列表里混了两类候选时下标就对不上 → 取到 undefined → 点了没反应。
         */
        const real = Number(btn.dataset.real ?? -1);
        const kind = btn.dataset.kind;
        if (kind === "area") {
          const area = this.areaRefs[real];
          if (area) this.insertAreaMention(area);
        } else if (kind === "inpaint") {
          const sel = this.inpaintRefs[real];
          if (sel) this.insertInpaintMention(sel);
        } else {
          const ref = this.refs[real];
          if (ref) this.insertMention(ref);
        }
        if (this.mentionEl) this.mentionEl.hidden = true;
        this.mentionStart = -1;
      });
    });

    this.positionMention();
  }

  /**
   * 把 @ 弹窗摆到「@ 字符」正下方。
   *
   * 弹窗挂在 host 层（与面板同级），所以坐标按 host 的定位上下文换算。
   */
  private positionMention(): void {
    const el = this.mentionEl;
    const input = this.inputEl;
    if (!el || !input) return;

    const host = el.offsetParent as HTMLElement | null;
    const hostRect = (host ?? document.body).getBoundingClientRect();

    let anchorLeft = 0;
    let anchorBottom = 0;

    const node = this.mentionNode;
    const at = this.mentionStart;
    if (node && at >= 0) {
      // 量 @ 字符本身的位置（比整个输入框精确得多）
      const r = document.createRange();
      r.setStart(node, at);
      r.setEnd(node, Math.min(at + 1, node.textContent?.length ?? at + 1));
      const rect = r.getBoundingClientRect();
      if (rect && (rect.width || rect.height)) {
        anchorLeft = rect.left;
        anchorBottom = rect.bottom;
      }
    }

    // 兜底：量不到字符矩形时用输入框左上
    if (!anchorLeft && !anchorBottom) {
      const ir = input.getBoundingClientRect();
      anchorLeft = ir.left + 8;
      anchorBottom = ir.top + 22;
    }

    // 先归零再量尺寸，避免上一次残留位置影响
    el.style.left = "0px";
    el.style.top = "0px";
    const mw = el.offsetWidth || 200;
    const mh = el.offsetHeight || 120;

    const hostW = hostRect.width;
    const hostH = hostRect.height;

    // 水平：左边缘对齐 @ 字符，贴右边界时回退
    let left = anchorLeft - hostRect.left;
    if (left + mw > hostW - 6) left = Math.max(6, hostW - mw - 6);
    if (left < 6) left = 6;

    // 垂直：优先显示在 @ 下方；放不下就翻到上方
    let top = anchorBottom - hostRect.top + 4;
    if (top + mh > hostH - 6) {
      const above = anchorBottom - hostRect.top - mh - 26;
      top = above > 6 ? above : Math.max(6, hostH - mh - 6);
    }

    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  }

  /** 高亮当前候选 */
  private highlightMention(items: HTMLElement[]): void {
    items.forEach((it, i) => it.classList.toggle("is-active", i === this.mentionIndex));
    items[this.mentionIndex]?.scrollIntoView({ block: "nearest" });
  }

  /** @ 起始位置（在 mentionNode 内的下标） */
  private mentionNode: Text | null = null;
  private mentionKeyword = "";

  /**
   * 引用一张参考图：在光标处内联插入一枚缩略图。
   *
   * 缩略图是 contenteditable 里的一个不可编辑行内元素，
   * 与文字处于同一层、同一行；读取提示词时会被跳过。
   */
  private insertMention(ref: ReferenceImage): void {
    const input = this.inputEl;
    if (!input) return;

    // 1) 先删掉用户打出的 @关键词
    const node = this.mentionNode;
    if (node && this.mentionStart >= 0) {
      const text = node.textContent ?? "";
      const head = text.slice(0, this.mentionStart);
      const tail = text.slice(this.mentionStart + 1 + this.mentionKeyword.length);
      node.textContent = head + tail;
      // 光标回到删除处
      const sel = window.getSelection();
      if (sel) {
        const r = document.createRange();
        r.setStart(node, head.length);
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
      }
    }

    // 2) 在光标处插入缩略图 + 一个尾随空格
    const chip = this.createInlineRef(ref);
    this.insertNodeAtCaret(chip);
    this.insertNodeAtCaret(document.createTextNode("\u00A0"));

    if (!this.usedRefs.some((r) => r.id === ref.id)) {
      this.usedRefs.push(ref);
    }
    if (this.mentionEl) this.mentionEl.hidden = true;
    this.mentionStart = -1;
    this.mentionNode = null;
    this.mentionKeyword = "";

    // 3) 同步状态
    input.focus();
    const prompt = this.readPromptText();
    this.params.prompt = prompt;
    this.opts.onChange?.({ prompt });
    const ready = prompt.trim().length > 0 || this.inputRefCount() > 0;
    const send = this.el.querySelector<HTMLButtonElement>(".ppanel-send");
    send?.classList.toggle("is-ready", ready);
    if (send) send.disabled = !ready;
    this.metalSend?.setPaused(!ready);
    this.syncPlaceholder();
  }

  /** 创建一枚内联缩略图（不可编辑、删除键可整体删除） */
  private createInlineRef(ref: ReferenceImage): HTMLElement {
    const span = document.createElement("span");
    span.className = "ppanel-inline-ref";
    span.contentEditable = "false";
    span.dataset.inlineRef = ref.id;
    span.title = ref.name;
    void loadMediaDataUrl(ref.srcPath)
      .then((url) => {
        span.style.backgroundImage = `url("${url}")`;
        span.classList.add("is-loaded");
      })
      .catch(() => {});
    return span;
  }

  /** 在当前光标位置插入一个节点 */
  private insertNodeAtCaret(node: Node): void {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) {
      this.inputEl?.appendChild(node);
      return;
    }
    const range = sel.getRangeAt(0);
    range.deleteContents();
    range.insertNode(node);
    // 光标移到插入内容之后
    range.setStartAfter(node);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  /**
   * 优化提示词：把输入框内容交给**本地 LLM**（NInfer / llama-server）改写，
   * 补充主体细节、场景、光线、镜头与画质关键词。
   * 本地模型不可用时退回「关键词补全」，不阻断使用。
   */
  private initPolish(): void {
    const btn = this.el.querySelector<HTMLElement>("#ppanel-polish-chip");
    if (!btn) return;

    btn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      if (btn.classList.contains("is-busy")) return;

      const raw = this.readPromptText().trim();
      if (!raw) {
        this.syncPlaceholder();
        return;
      }

      btn.classList.add("is-busy");

      // 兜底：本地 LLM 不可用时的简单整理
      const fallback = () => {
        const cleaned = raw.replace(/\s+/g, " ").replace(/[,，]{2,}/g, "，").trim();
        const enhanced = `${cleaned}${/[。.!！?？]$/.test(cleaned) ? "" : "。"}高清细节，构图完整，光线自然。`;
        this.applyPolished(enhanced);
      };

      try {
        const { ensureNinfer } = await import("../ninfer-config");
        const ready = await ensureNinfer();
        if (!ready) {
          fallback();
          return;
        }
        const out = await this.askLocalLlm(raw);
        if (out) {
          this.applyPolished(out);
        } else {
          fallback();
        }
      } catch (err) {
        console.warn("[canvas] 本地 LLM 优化失败，改用兜底:", err);
        fallback();
      } finally {
        btn.classList.remove("is-busy");
        btn.classList.add("is-done");
        window.setTimeout(() => btn.classList.remove("is-done"), 1200);
      }
    });
  }

  /** 把优化结果写回输入框与节点参数 */
  private applyPolished(text: string): void {
    this.setPromptText(text);
    this.params.prompt = text;
    this.opts.onChange?.({ prompt: text });
  }

  /** 调本地 llama-server（OpenAI 兼容）改写提示词 */
  private async askLocalLlm(raw: string): Promise<string> {
    const sys =
      "你是专业的 AI 绘画提示词工程师。把用户给的画面描述改写成更具体、更有画面感的提示词：" +
      "补全主体外观、场景细节、光线氛围、镜头视角、材质与画质关键词。" +
      "保持用户原本的意图与语言（中文输入用中文输出）。" +
      "只输出改写后的提示词本身，不要解释、不要加引号、不要换行、不要列点。";
    const res = await fetch("http://127.0.0.1:8081/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "local",
        messages: [
          { role: "system", content: sys },
          { role: "user", content: raw },
        ],
        temperature: 0.7,
        max_tokens: 400,
        stream: false,
      }),
      signal: AbortSignal.timeout(180_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = (json.choices?.[0]?.message?.content ?? "")
      .trim()
      .replace(/^["'“”「」]+|["'“”「」]+$/g, "")
      .replace(/\s*\n+\s*/g, " ");
    return text;
  }

  /** 设置输入框文字（保留已内联的缩略图节点） */
  private setPromptText(text: string): void {
    const input = this.inputEl;
    if (!input) return;
    /*
     * 彻底重建输入框内容：清掉所有节点（含区域/参考图缩略图）。
     * 之前只删文本节点、保留 chip，切换卡片时上一个卡片的 @区域N 会残留，
     * 导致「只在一个输入框里打字，别的卡片也出现了同样的提示词」。
     */
    input.innerHTML = "";
    const frag = document.createDocumentFragment();
    const re = /@区域(\d+)/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) {
        frag.appendChild(document.createTextNode(text.slice(last, m.index)));
      }
      const idx = Number(m[1]) - 1;
      const chip = document.createElement("span");
      chip.className = "ppanel-inline-area";
      chip.contentEditable = "false";
      chip.dataset.areaChip = String(idx);
      chip.textContent = String(idx + 1);
      frag.appendChild(chip);
      last = m.index + m[0].length;
      // 跳过紧跟的不换行空格
      if (text[last] === "\u00A0" || text[last] === " ") last += 1;
    }
    if (last < text.length) {
      frag.appendChild(document.createTextNode(text.slice(last)));
    }
    input.appendChild(frag);
    this.syncPlaceholder();
  }

  /** 初始化「…」：点击后被「更多」控件组整体替换（原位不留「…」） */
  private initMore(): void {
    const btn = this.el.querySelector<HTMLElement>("#ppanel-more-chip");
    const inline = this.el.querySelector<HTMLElement>("#ppanel-inline");
    if (!btn || !inline) return;

    /** 收起：控件组消失，「…」重新出现 */
    const collapse = () => {
      inline.classList.remove("is-open");
      inline.setAttribute("aria-hidden", "true");
      btn.classList.remove("is-gone");
      if (this.moreOutsideHandler) {
        document.removeEventListener("pointerdown", this.moreOutsideHandler, true);
        this.moreOutsideHandler = null;
      }
    };

    /** 展开：控件组占据「…」的位置，「…」完全消失 */
    const expand = () => {
      this.closePop();
      inline.classList.add("is-open");
      inline.setAttribute("aria-hidden", "false");
      btn.classList.add("is-gone");

      this.moreOutsideHandler = (e: PointerEvent) => {
        const t = e.target as Node | null;
        if (!t) return;
        if (inline.contains(t) || btn.contains(t)) return;
        collapse();
      };
      document.addEventListener("pointerdown", this.moreOutsideHandler, true);
    };

    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (inline.classList.contains("is-open")) collapse();
      else expand();
    });

    // 交互：张数循环、图层开关、种子开关（全部写回参数）
    inline.querySelectorAll<HTMLButtonElement>("[data-extra]").forEach((item) => {
      item.addEventListener("click", () => {
        const kind = item.dataset.extra;
        if (kind === "count") {
          const next = this.params.count >= 4 ? 1 : this.params.count + 1;
          this.patch({ count: next });
        } else if (kind === "layer") {
          this.patch({ transparent: !this.params.transparent });
        } else if (kind === "seed") {
          const useSeed = !this.params.useSeed;
          // 开启固定种子时给一个随机种子
          this.patch({ useSeed, seed: useSeed ? Math.floor(Math.random() * 1e9) : null });
        }
      });
    });
  }

  /** 初始化「画质 / 比例」弹窗的开关与选择逻辑 */
  private initPop(): void {
    this.pop = this.el.querySelector<HTMLElement>(".ppanel-pop:not(.ppanel-model-pop)");
    this.ratioChip = this.el.querySelector<HTMLElement>("#ppanel-ratio-chip");
    const pop = this.pop;
    const chip = this.ratioChip;
    if (!pop || !chip) return;

    // 点 chip 开关弹窗
    chip.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (pop.hidden) this.openPop();
      else this.closePop();
    });

    // 画质选择
    pop.querySelectorAll<HTMLButtonElement>(".pq-opt").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.patch({ quality: (btn.dataset.q as Quality) ?? "1K" });
        pop.querySelectorAll(".pq-opt").forEach((b) =>
          b.classList.toggle("is-active", b === btn),
        );
      });
    });

    // 比例选择
    pop.querySelectorAll<HTMLButtonElement>(".pr-opt").forEach((btn) => {
      btn.addEventListener("click", () => {
        // 360 全景的比例锁死 2:1，点其它比例无效
        if (this.kind === "pano" && btn.dataset.r !== "2:1") return;
        this.patch({ ratio: (btn.dataset.r as Ratio) ?? "1:1" });
        pop.querySelectorAll(".pr-opt").forEach((b) =>
          b.classList.toggle("is-active", b === btn),
        );
        this.closePop();
      });
    });
  }

  /** 更新 chip 上的「比例 · 画质」文案 */
  private syncRatioLabel(): void {
    const label = this.el.querySelector<HTMLElement>(".ppanel-ratio-label");
    if (!label) return;
    // 360 全景：比例固定 2:1，只显示画质
    if (this.kind === "pano") {
      label.textContent = `2:1 ERP · ${this.params.quality}`;
      return;
    }
    label.textContent = `${this.params.ratio} · ${this.params.quality}`;
  }

  /** 初始化「模型选择」弹窗（当前无模型，仅保留面板骨架与渠道展示） */
  private initModelPop(): void {
    const pop = this.el.querySelector<HTMLElement>(".ppanel-model-pop");
    const chip = this.el.querySelector<HTMLElement>("#ppanel-model-chip");
    if (!pop || !chip) return;

    chip.addEventListener("click", (ev) => {
      ev.stopPropagation();
      // 3D 节点：弹出 3D 模型列表（Pixal3D），而不是生图模型
      if (this.kind === "model3d") {
        this.open3DModelPop(chip);
        return;
      }
      if (pop.hidden) this.openPopAt(pop, chip);
      else this.closePopAt(pop);
    });
  }

  /** 当前可用模型（由引擎拉取网关 /v1/models 后注入） */
  private models: { id: string; label: string; available: boolean }[] = [];

  /**
   * 绑定可用模型列表。
   * 若当前还没有选中模型，自动选第一个可用项并写回参数。
   */
  setModels(models: { id: string; label: string; available: boolean }[]): void {
    /*
     * 区域构图卡：不提供 MOSS。
     * MOSS 走 Region Genie 的布局提示词时是「逐框渲染」，
     * 多个区域会拼成几张独立画面 + 白缝，融不到一起（实测三种参数都无效）。
     * 这里直接从可选列表里剔除，避免用户选中后得不到想要的效果。
     */
    const usable =
      this.kind === "area" ? models.filter((m) => !/moss/i.test(m.id)) : models;
    this.models = usable;
    const list = this.el.querySelector<HTMLElement>(".pm-list");
    const label = this.el.querySelector<HTMLElement>(".ppanel-model-label");
    if (!list) return;

    // 3D 节点的模型是固定的 Pixal3D，不参与生图模型列表，也不改写 chip
    if (this.kind === "model3d") {
      if (label) label.textContent = this.qualityModelLabel();
      return;
    }

    if (!usable.length) {
      list.innerHTML = `<p class="pm-empty">未连接生成服务<br/>请先运行 scripts\\start-comfy.bat</p>`;
      return;
    }

    /*
     * 默认模型：永远选第一个（列表已按家族排好，第一个是 MOSS int8 8步 = 最快）。
     * 若卡片里存着已下线的旧变体 id（如 image-moss-sft-8step），
     * 也要归一到家族代表，否则下拉里没有高亮项、生成还用旧工作流。
     */
    const known = usable.find((m) => m.id === this.params.model);
    if (!known) {
      const first = usable.find((m) => m.available) ?? usable[0];
      if (first) {
        this.params.model = first.id;
        if (label) label.textContent = first.label || first.id;
        this.opts.onChange?.({ model: first.id });
      }
    } else if (label) {
      label.textContent = known.label || known.id;
    }

    list.innerHTML = usable
      .map(
        (m) => `
        <button type="button" class="pm-item${m.id === this.params.model ? " is-active" : ""}${m.available ? "" : " is-disabled"}" data-model="${escapeHtml(m.id)}">
          <span class="pm-name">${escapeHtml(m.label || m.id)}</span>
          ${m.available ? "" : `<span class="pm-badge">不可用</span>`}
        </button>`,
      )
      .join("");

    list.querySelectorAll<HTMLButtonElement>(".pm-item").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const id = btn.dataset.model ?? "";
        const m = this.models.find((x) => x.id === id);
        if (!m || !m.available) return;
        // 用 pointerdown/click 都可能被外部关闭逻辑抢先，这里直接同步 UI 状态
        if (label) label.textContent = m.label || m.id;
        list
          .querySelectorAll<HTMLElement>(".pm-item")
          .forEach((it) => it.classList.toggle("is-active", it.dataset.model === id));
        this.patch({ model: id });
        // 记住这个选择：新建卡片默认用它，重开软件/面板不会再跳回别的模型
        setLastUsedModel(id);
        // 关掉「模型」弹窗本身（closePop 关的是画质弹窗，之前关错了）
        const modelPop = this.el.querySelector<HTMLElement>(".ppanel-model-pop");
        if (modelPop) this.closePopAt(modelPop);
      });
    });
  }

  /** 生成中状态：只禁用发送按钮，不再往输入框写任何提示 */
  private busyState = false;

  setBusy(busy: boolean, _hint = "正在生成中…"): void {
    /*
     * 用户要求：生成进度只在卡片上显示，输入框保持原样
     * （不再写「正在生成中…」占位符，也不再插入进度条）。
     * 只在状态真正翻转时写 DOM，避免每 3 秒刷新造成重排。
     */
    const changed = busy !== this.busyState;
    if (!changed) return;
    this.busyState = busy;

    this.el.classList.toggle("is-generating", busy);
    const send = this.el.querySelector<HTMLButtonElement>(".ppanel-send");
    if (send) send.disabled = busy;
    if (busy) this.metalSend?.setPaused(true);
  }

  /** 在指定 chip 正上方打开指定弹窗（与其它弹窗互斥） */
  /**
   * 3D 节点的模型弹窗：列出当前可用的 3D 生成模型（Pixal3D）。
   * 只有一个条目时也能点开，让用户看到"用的是什么模型"。
   */
  private open3DModelPop(chip: HTMLElement): void {
    let pop = this.el.querySelector<HTMLElement>(".ppanel-3d-pop");
    if (!pop) {
      pop = document.createElement("div");
      pop.className = "ppanel-pop ppanel-3d-pop";
      pop.hidden = true;
      this.el.appendChild(pop);
    }
    // 已有其它弹窗 → 先关
    const modelPop = this.el.querySelector<HTMLElement>(".ppanel-model-pop");
    if (modelPop) this.closePopAt(modelPop);

    if (!pop.hidden) {
      this.closePopAt(pop);
      return;
    }

    pop.innerHTML = `
      <div class="pm-list">
        <button type="button" class="pm-item is-active" data-3d="pixal3d">
          <span class="pm-name">Pixal3D</span>
          <span class="pm-badge">图生 3D</span>
        </button>
      </div>
    `;
    this.openPopAt(pop, chip);
  }

  private openPopAt(pop: HTMLElement, chip: HTMLElement): void {
    // 先关掉另一个弹窗，保证同时只有一个
    if (this.pop && this.pop !== pop) this.closePop();
    const modelPop = this.el.querySelector<HTMLElement>(".ppanel-model-pop");
    if (modelPop && modelPop !== pop) this.closePopAt(modelPop);

    if (this.hideTimer) {
      window.clearTimeout(this.hideTimer);
      this.hideTimer = 0;
    }
    pop.hidden = false;

    /*
     * 强制浏览器先渲染一帧"关闭态"（opacity:0 / scale:0.94），
     * 否则同一帧里 hidden=false + 加 is-open 会被合并，过渡动画不跑。
     * 读取 offsetWidth 触发同步 reflow，是让 CSS 过渡生效的标准手法。
     */
    void pop.offsetWidth;

    const popW = pop.offsetWidth;
    const popH = pop.offsetHeight;

    /**
     * 精确定位：弹窗水平居中对准触发按钮，垂直位于按钮正上方。
     *
     * 关键点：
     * 1) 允许 left 为负 —— 按钮靠左时，按钮中心减去半个弹窗宽度必然是负数，
     *    之前用 Math.max(8, ...) 钳制，导致弹窗被强行右移而没有居中在按钮上。
     * 2) 用 offsetLeft/offsetTop（同一 offsetParent 的布局坐标），
     *    不受父级 translate 影响，避免坐标系混用。
     */
    const chipLeft = chip.offsetLeft;
    const chipTop = chip.offsetTop;
    const chipW = chip.offsetWidth;

    const left = chipLeft + chipW / 2 - popW / 2;
    const top = chipTop - popH - 8;
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;

    // 双 rAF：保证"关闭态"那一帧已提交后再加 is-open，过渡才稳定触发
    requestAnimationFrame(() =>
      requestAnimationFrame(() => pop.classList.add("is-open")),
    );

    this.outsideHandler = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (pop.contains(t) || chip.contains(t)) return;
      this.closePopAt(pop);
    };
    document.addEventListener("pointerdown", this.outsideHandler, true);
  }

  /** 关闭指定弹窗（带动画） */
  private closePopAt(pop: HTMLElement): void {
    pop.classList.remove("is-open");
    if (this.hideTimer) window.clearTimeout(this.hideTimer);
    this.hideTimer = window.setTimeout(() => {
      this.hideTimer = 0;
      if (!pop.classList.contains("is-open")) pop.hidden = true;
    }, 300);
    if (this.outsideHandler) {
      document.removeEventListener("pointerdown", this.outsideHandler, true);
      this.outsideHandler = null;
    }
  }

  /** 打开「画质 / 比例」弹窗 */
  private openPop(): void {
    if (!this.pop || !this.ratioChip) return;
    // 打开时同步一次显隐：8K / banana 专属比例只在选中 banana-3 时可见
    this.syncControls();
    this.openPopAt(this.pop, this.ratioChip);
  }

  private closePop(): void {
    if (this.pop) this.closePopAt(this.pop);
  }

  /** 面板固定宽度（CSS 像素）：与卡片缩放无关，避免切换比例时面板突然变窄 */
  static readonly PANEL_WIDTH = 720;

  /** 合并式更新参数，并同步界面 + 通知外部 */
  private patch(p: Partial<GenerationParams>): void {
    this.params = { ...this.params, ...p };
    /*
     * 记住用户的选择：模型 / 比例 / 清晰度。
     * 统一在 patch 里持久化（用户不管从哪条 UI 路径改，都会落盘），
     * 下次新建卡片 / 重开软件都沿用上次的值。
     */
    if (p.model) setLastUsedModel(p.model);
    if (p.ratio) setLastUsedRatio(p.ratio);
    if (p.quality) setLastUsedQuality(p.quality);
    this.syncControls();
    this.opts.onChange?.(p);
  }

  /** 绑定某个节点的参数（面板显示该节点时调用），并刷新界面 */
  bindParams(params: GenerationParams): void {
    this.params = { ...params };
    /*
     * 旧存档 / 老卡片的 model 可能是空串（那时还没记住选择）。
     * 空串会让 syncControls 找不到匹配项、显示成列表第一个（非 GPT），
     * 用户就看到「明明选了 GPT，重开又变成别的」。用上次选的模型补上。
     */
    if (!this.params.model) {
      const last = getLastUsedModel();
      if (last) this.params.model = last;
    }
    // 老存档里的 banana-2.1 已是旧的固定模型，迁移到 banana-3
    if (/banana-?2/i.test(this.params.model)) {
      this.params.model = "banana-3";
    }
    /*
     * 比例 / 清晰度同理：老卡片可能没有这两个字段（或空串），
     * 用上次选择补上，避免一打开就显示成 1:1 / 1K。
     */
    if (!this.params.ratio) {
      const lastRatio = getLastUsedRatio();
      if (lastRatio) this.params.ratio = lastRatio;
    }
    if (!this.params.quality) {
      const lastQuality = getLastUsedQuality();
      if (lastQuality) this.params.quality = lastQuality;
    }
    this.syncControls();
  }

  /**
   * 按节点类型切换面板控件（图片 / 视频 / 绘画 / 3D 模型各不一样）。
   *
   * · image  图片：模型、画质+比例、张数、透明、种子
   * · video  视频：模型、画质+比例
   * · draw   绘画：模型、画质+比例、张数、透明、种子
   * · model3d 3D：只保留「模型」+「档位拉杆」，其余全部隐藏
   */
  bindKind(kind: NodeKind): void {
    this.kind = kind;
    this.el.dataset.kind = kind;

    const show = (sel: string, on: boolean) => {
      const el = this.el.querySelector<HTMLElement>(sel);
      if (el) el.hidden = !on;
    };

    const is3d = kind === "model3d";
    // 360 全景固定 2:1 ERP，比例与张数不可选
    const isPano = kind === "pano";

    // 模型 chip：四种节点都有（3D 显示具体 3D 模型）；
    // 360 全景固定走 Krea2 全景工作流，没得选 → 不显示
    show("#ppanel-model-chip", !isPano);
    // 画质·比例：3D 不需要；360 全景保留（比例锁 2:1，清晰度可选）
    show("#ppanel-ratio-chip", !is3d);
    // 「…」（张数 / 透明 / 种子）：3D 不需要，视频也不需要；360 全景固定单张
    show("#ppanel-more-chip", (kind === "image" || kind === "draw") && !isPano);
    const extra = this.el.querySelector<HTMLElement>("#ppanel-inline");
    if (extra) {
      extra.classList.remove("is-open");
      extra.setAttribute("aria-hidden", "true");
    }

    // 3D：换成档位拉杆
    this.syncQualitySlider(is3d);
    // 区域构图卡：底栏显示「+ 窗口」按钮
    this.syncAddWindowButton();

    // 3D 模式下把模型 chip 的文案换成 3D 模型名
    if (is3d) {
      const label = this.el.querySelector<HTMLElement>(".ppanel-model-label");
      if (label) label.textContent = this.qualityModelLabel();
    }
  }

  /** 3D 模型显示名（固定 Pixal3D，不带档位后缀） */
  private qualityModelLabel(): string {
    return "Pixal3D";
  }

  /**
   * 3D 节点专用：一体式分段滑块。
   *
   * 一个胶囊里并排三档文字，液态玻璃高亮块直接叠在**当前档位文字下方/上方**，
   * 随切换在文字之间滑动。没有独立的轨道，文字就是刻度。
   */
  private syncQualitySlider(visible: boolean): void {
    let wrap = this.el.querySelector<HTMLElement>(".ppanel-q3");
    if (!visible) {
      this.q3Handle?.destroy();
      this.q3Handle = null;
      wrap?.remove();
      return;
    }

    if (!wrap) {
      wrap = document.createElement("div");
      wrap.className = "ppanel-q3";
      wrap.setAttribute("role", "tablist");
      wrap.innerHTML = MODEL3D_QUALITIES.map(
        (q) =>
          `<button type="button" class="q3-seg" data-qg-tab data-q3="${q.key}" aria-selected="${
            q.key === this.quality ? "true" : "false"
          }">${q.label}</button>`,
      ).join("");
      // 插到「…」按钮原来的位置（模型 chip 之后）
      const moreChip = this.el.querySelector("#ppanel-more-chip");
      moreChip?.parentElement?.insertBefore(wrap, moreChip);

      /*
       * 玻璃本体交给本地适配版（青音材质 + offsetLeft 相对定位，
       * 不依赖屏幕测量，画布缩放不会错位）。
       */
      this.q3Handle = mountGlassTabs(wrap, {
        itemSelector: "[data-q3]",
        onSelect: (index: number) => {
          const key = MODEL3D_QUALITIES[index]?.key;
          if (!key || key === this.quality) return;
          this.applyQuality(key);
        },
      });
    }

    this.paintQ3();
  }

  /** 切档位：更新玻璃块 + 通知引擎 */
  private applyQuality(key: Model3DQuality): void {
    this.quality = key;
    this.paintQ3();
    this.opts.onQualityChange?.(key);
  }

  /** 只改 aria-selected：青音组件用观察器把药丸弹到新档位 */
  private paintQ3(): void {
    const wrap = this.el.querySelector<HTMLElement>(".ppanel-q3");
    if (!wrap) return;
    wrap.querySelectorAll<HTMLElement>(".q3-seg").forEach((el) => {
      el.setAttribute("aria-selected", el.dataset.q3 === this.quality ? "true" : "false");
    });
  }

  /** 外部设置当前 3D 档位（打开面板时回填） */
  setQuality(q: Model3DQuality): void {
    this.quality = q;
    if (this.kind === "model3d") {
      this.syncQualitySlider(true);
      const label = this.el.querySelector<HTMLElement>(".ppanel-model-label");
      if (label) label.textContent = this.qualityModelLabel();
    }
  }

  /** 把当前参数反映到各个控件上 */
  private syncControls(): void {
    // 输入框是 contenteditable：只在文字确实不同时才改写，避免打断光标
    const input = this.inputEl;
    if (input && this.readPromptText() !== this.params.prompt) {
      this.setPromptText(this.params.prompt);
    }

    // 模型名：显示友好名，不要把内部 id 直接写到 chip 上
    // 3D 模式下 chip 显示的是 3D 模型名，不能被生图模型覆盖
    const modelLabel = this.el.querySelector<HTMLElement>(".ppanel-model-label");
    if (modelLabel) {
      if (this.kind === "model3d") {
        modelLabel.textContent = this.qualityModelLabel();
      } else if (this.params.model) {
        const cur = this.models.find((m) => m.id === this.params.model);
        modelLabel.textContent = cur?.label || this.params.model;
      }
    }

    // 打开面板时若已有提示词，发送按钮应立刻高亮
    this.syncSendReady();

    this.syncRatioLabel();

    // 张数
    const countEl = this.el.querySelector<HTMLElement>(".pe-value");
    if (countEl) countEl.textContent = `${this.params.count}x`;

    // 图层开关
    const layerBtn = this.el.querySelector<HTMLElement>('[data-extra="layer"]');
    layerBtn?.classList.toggle("is-on", this.params.transparent);

    // 种子开关
    const seedBtn = this.el.querySelector<HTMLElement>('[data-extra="seed"]');
    seedBtn?.classList.toggle("is-on", this.params.useSeed);
    if (seedBtn) {
      seedBtn.title = this.params.useSeed
        ? `固定种子 ${this.params.seed ?? ""}`
        : "固定种子";
    }

    /*
     * Banana 3 专属画质（8K）/ 比例（1:4/4:1/1:8/8:1/4:5/5:4）只在选中 banana-3 时显示。
     * 其它模型（MOSS / Krea2 / GPT 等）不显示，避免选了服务端不支持的值报错。
     */
    const isBanana3 = /banana-?3/i.test(this.params.model ?? "");

    // 画质 / 比例的选中态
    this.el.querySelectorAll<HTMLElement>(".pq-opt").forEach((b) => {
      const is8k = b.dataset.q === "8K";
      b.classList.toggle("is-hidden", is8k && !isBanana3);
      b.classList.toggle("is-active", b.dataset.q === this.params.quality);
      // 从 banana3 切走时，8K 是它独占的，自动退回 4K
      if (is8k && !isBanana3 && this.params.quality === "8K") {
        this.params.quality = "4K";
        b.classList.remove("is-active");
      }
    });
    /*
     * 360 全景：比例锁死 2:1（ERP 必须 2:1）。
     * 不能选的比例项直接隐藏，只留 2:1 —— 置灰反而碍眼。
     */
    /*
     * 比例项的显隐：
     *   · 360 全景卡 → 只留「2:1」，其它比例隐藏
     *   · 其它卡（绘画 / 区域构图 / 图片…）→ 不显示「2:1 全景」，那是全景专用
     */
    const isPanoKind = this.kind === "pano";
    this.el.querySelectorAll<HTMLElement>(".pr-opt").forEach((b) => {
      const r = b.dataset.r ?? "";
      const is21 = r === "2:1";
      const bananaOnly = b.classList.contains("pr-banana3-only");
      // 隐藏条件：全景卡只留 2:1；普通卡隐藏 2:1；banana 专属比例只在 banana3 显示
      let hidden = isPanoKind ? !is21 : is21;
      if (bananaOnly && !isBanana3) hidden = true;
      // 如果当前比例是 banana3 专属但模型换成了别的，自动回到 1:1
      if (!isBanana3 && !isPanoKind && this.params.ratio === r && bananaOnly) {
        this.params.ratio = "1:1";
      }
      b.classList.toggle("is-hidden", hidden);
      b.classList.toggle(
        "is-active",
        isPanoKind ? is21 : r === this.params.ratio,
      );
    });

    // 发送按钮：提示词为空时禁用
    const send = this.el.querySelector<HTMLButtonElement>(".ppanel-send");
    if (send) {
      const ready = this.params.prompt.trim().length > 0;
      send.disabled = !ready;
      send.classList.toggle("is-ready", ready);
      this.metalSend?.setPaused(!ready);
    }
  }

  /** 按宽度限制算出实际面板宽度（面板宽度固定，不随卡片缩放变化） */
  private widthFor(_cardWidth: number, hostW: number): number {
    /*
     * 面板宽度跟随窗口缩放（基准 720px @1729 宽窗口）。
     * 用户把窗口拉大后，固定 720px 会显得很小，按 uiScale 放大。
     */
    return Math.min(Math.round(PromptPanel.PANEL_WIDTH * uiScale()), hostW - 32);
  }

  /**
   * 量出面板在给定宽度下的真实高度（不依赖位置）。
   * 用于"卡片+面板整体居中"的预计算。
   */
  measureHeightForWidth(cardWidth: number): number {
    const host = this.el.parentElement;
    const hostW = host ? host.getBoundingClientRect().width : window.innerWidth;
    const width = this.widthFor(cardWidth, hostW);
    const hadVisible = this.el.classList.contains("is-visible");
    this.el.classList.add("is-visible");
    this.el.style.width = `${width}px`;
    // 强制 reflow 后读取真实高度
    const h = this.el.offsetHeight;
    if (!hadVisible) this.el.classList.remove("is-visible");
    return h;
  }

  /**
   * 显示面板：从下方淡入 + 上滑（带回弹），等卡片居中动画结束后调用。
   * @param cardScreenRect 卡片在当前视口中的屏幕矩形；给了就贴在卡片下方，避免重叠。
   */
  show(
    cardScreenRect?: { left: number; top: number; width: number; height: number },
    gap = 20,
  ): void {
    /*
     * 取消正在进行的隐藏动画：
     * 否则它结束时会移除 is-visible，把这次 show 显示出来的面板又藏掉
     * （精准修改框选后"输入框没了"的根因之一）。
     */
    if (this.hideAnim) {
      this.hideAnim.cancel();
      this.hideAnim = null;
    }
    // 已经显示着：只重新定位（比例变化导致卡片移动），不重播出现动画
    if (this.visible) {
      if (cardScreenRect) this.placeBelow(cardScreenRect, gap);
      return;
    }
    this.visible = true;
    this.el.classList.remove("is-leaving");
    this.el.classList.add("is-visible");

    if (cardScreenRect) {
      this.placeBelow(cardScreenRect, gap);
    }

    // 只动 translate/scale 独立属性，不碰 transform（否则会覆盖 CSS 的水平居中）
    /*
     * 注意：这里**不能**用 animate() 的 scale 属性做缩放 ——
     * WAAPI 的 scale 会覆盖 CSS 的 transform，而且 fill:"both" 会让
     * scale:1 永久生效，把 body.inpaint-input .ppanel 的 transform:scale(1.22) 压掉
     * （表现就是输入框缩回原样 / 看起来"没了"）。
     * 面板的缩放交给 CSS 的 --ppanel-scale 变量控制，两者互不干扰。
     */
    this.el.animate(
      [
        { opacity: 0, translate: "0 14px" },
        { opacity: 1, translate: "0 0" },
      ],
      { duration: 200, easing: "cubic-bezier(0.34, 1.5, 0.64, 1)", fill: "both" },
    );
  }

  /**
   * 把面板摆到卡片正下方并水平居中于卡片。
   * gap：面板与卡片之间的间距。
   * 返回面板顶边相对 host 的 Y 与面板高度（供"整体居中"换算）。
   */
  private placeBelow(
    rect: { left: number; top: number; width: number; height: number },
    gap = 20,
  ): { panelTop: number; panelHeight: number } {
    const host = this.el.parentElement;
    if (!host) return { panelTop: 0, panelHeight: 0 };
    const hostRect = host.getBoundingClientRect();
    const hostW = hostRect.width;

    // 面板宽度：以卡片宽度为准，限制在合理区间（与 measureHeightForWidth 保持一致）
    const width = this.widthFor(rect.width, hostW);
    this.el.style.width = `${width}px`;

    /**
     * 水平：让面板中心对齐卡片中心。
     * left 表示面板「左边缘」，所以要减去半个面板宽度；
     * 这里不能再叠加 translate: -50%（会重复减半，导致整体偏移半个面板宽）。
     */
    // rect.left 已经是相对 host 的坐标（CanvasEngine 传入时已减过 hostRect.left），
    // 这里不能再减一次，否则中心会偏移 hostRect.left（约 12~24px）
    const cardCenterX = rect.left + rect.width / 2;
    this.el.style.left = `${cardCenterX - width / 2}px`;
    this.el.style.translate = "0 0";

    // 垂直：严格贴在卡片下沿 + gap。
    // 不做 maxTop 上移保护——那会破坏「卡片+面板」的整体居中。
    // rect.top 同样是相对 host 的坐标，不再减 hostRect.top
    const panelTop = rect.top + rect.height + gap;
    this.el.style.bottom = "";
    this.el.style.top = `${panelTop}px`;

    return { panelTop, panelHeight: this.el.offsetHeight };
  }

  /**
   * 无动画地摆放面板（供画布尺寸过渡期间逐帧跟随调用）。
   *
   * @param width      面板宽度（CSS 像素）
   * @param cardCenterX 卡片中心相对 host 的 X
   * @param panelTop   面板顶边相对 host 的 Y
   */
  placeAt(width: number, cardCenterX: number, panelTop: number): void {
    const host = this.el.parentElement;
    if (!host) return;
    const hostRect = host.getBoundingClientRect();
    const w = Math.min(width, hostRect.width - 32);
    this.el.style.width = `${w}px`;
    this.el.style.left = `${cardCenterX - w / 2}px`;
    this.el.style.top = `${panelTop}px`;
    this.el.style.translate = "0 0";
    this.el.style.bottom = "";
  }

  /** 面板当前占用的高度（用于整体居中计算） */
  measure(): { width: number; height: number } {
    return { width: this.el.offsetWidth, height: this.el.offsetHeight };
  }

  /** 隐藏面板：向下淡出 */
  hide(): void {
    if (!this.visible) return;
    this.visible = false;
    // 面板收起时，挂在 host 上的 @ 弹窗也要一起收起
    if (this.mentionEl) this.mentionEl.hidden = true;
    this.el.classList.add("is-leaving");
    /*
     * 同 show()：不要用 animate() 的 scale ——
     * WAAPI 的 scale 会覆盖 CSS 的 `scale` 属性（输入态的 1.22 放大），
     * 且 fill:"both" 会让它永久生效。这里只做位移 + 透明度。
     */
    const anim = this.el.animate(
      [
        { opacity: 1, translate: "0 0" },
        { opacity: 0, translate: "0 12px" },
      ],
      { duration: 200, easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "both" },
    );
    this.hideAnim = anim;
    anim.finished.then(() => {
      // 已被 show() 取消/接管 → 不要再移除 is-visible
      if (this.hideAnim !== anim) return;
      this.hideAnim = null;
      this.el.classList.remove("is-visible");
      this.el.classList.remove("is-leaving");
    }).catch(() => {
      this.el.classList.remove("is-visible");
    });
  }

  isVisible(): boolean {
    return this.visible;
  }

  destroy(): void {
    this.closePop();
    this.metalSend?.destroy();
    this.metalSend = null;
    this.mentionEl?.remove();
    this.mentionEl = null;
    if (this.moreOutsideHandler) {
      document.removeEventListener("pointerdown", this.moreOutsideHandler, true);
      this.moreOutsideHandler = null;
    }
    this.el.remove();
  }
}

/** 转义文本，避免文件名里的特殊字符破坏 HTML */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * 青音液态玻璃 · 本地适配版 分段切换栏
 *
 * 只保留青音的材质与手感（透镜底、玻璃药丸、反光描边、按压回弹、滑动弹簧），
 * 几何全部用 offsetLeft / offsetWidth（未缩放的布局像素），
 * 由浏览器随画布 transform: scale() 一起缩放，不会像原版那样把
 * 「屏幕测量值」写回 CSS 导致错位。
 *
 * 用法：
 *   const h = mountGlassTabs(hostEl, { itemSelector: "[data-hd-preset]", onSelect(index) {...} });
 *   // 宿主改了 aria-selected 后组件用 MutationObserver 自动跟随；也可手动 h.refresh()
 */

import "./qyin-glass-local.css";

export interface GlassTabsHandle {
  /** 重新量一次各分段位置并摆药丸 */
  refresh(): void;
  /** 销毁：移除玻璃层和事件监听 */
  destroy(): void;
}

export interface GlassTabsOptions {
  /** 分段选择器，默认 [data-qg-tab],[role="tab"] */
  itemSelector?: string;
  /** 点选/拖动到某分段时回调（索引按 DOM 顺序） */
  onSelect?: (index: number, item: HTMLElement) => void;
}

export function mountGlassTabs(host: HTMLElement, opts: GlassTabsOptions = {}): GlassTabsHandle {
  const selector = opts.itemSelector ?? '[data-qg-tab],[role="tab"]';
  let disposed = false;
  let lastNotified = -1;

  host.classList.add("qlg-tabs");

  // ---- 玻璃层：静态透镜底 + 会滑动的药丸 ----
  const base = document.createElement("span");
  base.className = "qlg-base";
  base.setAttribute("aria-hidden", "true");
  const pill = document.createElement("span");
  pill.className = "qlg-pill";
  pill.setAttribute("aria-hidden", "true");
  host.prepend(pill);
  host.prepend(base);

  const items = (): HTMLElement[] =>
    Array.from(host.querySelectorAll<HTMLElement>(selector)).filter(
      (n) => !n.closest(".qlg-base,.qlg-pill"),
    );

  const selectedIndex = (list: HTMLElement[]): number => {
    const i = list.findIndex(
      (n) =>
        n.getAttribute("aria-selected") === "true" ||
        (n.hasAttribute("aria-current") && n.getAttribute("aria-current") !== "false"),
    );
    return i >= 0 ? i : 0;
  };

  /** 把药丸摆到第 index 段（用 offset 值，天然随 transform 缩放） */
  const place = (index: number, instant = false): void => {
    const list = items();
    const cur = list[index] ?? list[0];
    if (!cur) {
      pill.style.opacity = "0";
      return;
    }
    pill.style.opacity = "1";
    pill.style.width = `${Math.max(1, cur.offsetWidth)}px`;
    pill.style.transform = `translate3d(${cur.offsetLeft}px, 0, 0)`;
    if (instant) {
      const prev = pill.style.transition;
      pill.style.transition = "none";
      void pill.offsetWidth; // 强制回流，让无过渡位置立即生效
      requestAnimationFrame(() => {
        pill.style.transition = prev;
      });
    }
  };

  const refresh = (): void => {
    if (disposed) return;
    const list = items();
    const idx = selectedIndex(list);
    // 外部改了选中项（宿主 store 更新）后，同步去重基线，保证还能再点回来
    lastNotified = idx;
    place(idx);
  };

  // 首次摆放：不要「从 0 宽长出来」的动画
  const initList = items();
  lastNotified = selectedIndex(initList);
  place(selectedIndex(initList), true);

  // ---- 观察 DOM 状态：aria-selected 改变 / 宽度变化都重新摆 ----
  const mo = new MutationObserver(() => refresh());
  mo.observe(host, {
    subtree: true,
    attributes: true,
    attributeFilter: ["aria-selected", "aria-current", "disabled", "aria-disabled", "hidden", "class"],
    childList: true,
  });

  let ro: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(() => refresh());
    ro.observe(host);
  }

  // ---- 指针交互：按下即高亮最近段，拖动可折返，松手收尾 ----
  let pressing = false;
  let dragStartIndex = -1;

  /** 通过屏幕坐标命中分段（rect 是缩放后的，用于判定落在谁身上没问题） */
  const indexAtClientX = (clientX: number): number => {
    const list = items();
    if (!list.length) return -1;
    // 先找真正包含的
    for (let i = 0; i < list.length; i++) {
      const r = list[i].getBoundingClientRect();
      if (clientX >= r.left && clientX <= r.right) return i;
    }
    // 两侧空白 → 最近端
    const first = list[0].getBoundingClientRect();
    const last = list[list.length - 1].getBoundingClientRect();
    return clientX < first.left ? 0 : list.length - 1;
  };

  const commit = (index: number): void => {
    if (index < 0) return;
    if (index === lastNotified) return;
    lastNotified = index;
    // 立即把药丸滑过去（即使宿主因为某些原因没更新 aria-selected）
    place(index);
    const list = items();
    const target = list[index];
    if (target) opts.onSelect?.(index, target);
  };

  const onPointerDown = (ev: PointerEvent): void => {
    if (ev.button !== 0) return;
    // 只响应主指针
    if (ev.isPrimary === false) return;
    pressing = true;
    dragStartIndex = indexAtClientX(ev.clientX);
    host.classList.add("is-pressing");
    if (dragStartIndex >= 0) {
      place(dragStartIndex);
      commit(dragStartIndex);
    }
    // 阻止卡片拖拽 / 文字选择
    ev.preventDefault();
    ev.stopPropagation();
    try {
      host.setPointerCapture(ev.pointerId);
    } catch {
      /* 忽略 */
    }
  };

  const onPointerMove = (ev: PointerEvent): void => {
    if (!pressing) return;
    host.classList.add("is-sliding");
    const idx = indexAtClientX(ev.clientX);
    if (idx >= 0) {
      place(idx);
      commit(idx);
    }
    ev.preventDefault();
    ev.stopPropagation();
  };

  const endPress = (ev: PointerEvent): void => {
    if (!pressing) return;
    pressing = false;
    host.classList.remove("is-pressing");
    host.classList.remove("is-sliding");
    try {
      if (host.hasPointerCapture(ev.pointerId)) host.releasePointerCapture(ev.pointerId);
    } catch {
      /* 忽略 */
    }
    // 松手后以实际 aria-selected 为准再摆一次
    refresh();
  };

  const onKeyDown = (ev: KeyboardEvent): void => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(ev.key)) return;
    const list = items();
    if (!list.length) return;
    const cur = selectedIndex(list);
    const next =
      ev.key === "Home"
        ? 0
        : ev.key === "End"
          ? list.length - 1
          : (cur + (ev.key === "ArrowLeft" ? -1 : 1) + list.length) % list.length;
    ev.preventDefault();
    list[next]?.focus();
    commit(next);
  };

  host.addEventListener("pointerdown", onPointerDown);
  host.addEventListener("pointermove", onPointerMove);
  host.addEventListener("pointerup", endPress);
  host.addEventListener("pointercancel", endPress);
  host.addEventListener("keydown", onKeyDown);

  return {
    refresh,
    destroy(): void {
      if (disposed) return;
      disposed = true;
      mo.disconnect();
      ro?.disconnect();
      host.removeEventListener("pointerdown", onPointerDown);
      host.removeEventListener("pointermove", onPointerMove);
      host.removeEventListener("pointerup", endPress);
      host.removeEventListener("pointercancel", endPress);
      host.removeEventListener("keydown", onKeyDown);
      host.classList.remove("qlg-tabs", "is-pressing", "is-sliding");
      pill.remove();
      base.remove();
    },
  };
}

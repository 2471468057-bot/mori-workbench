/**
 * ComfyUI 侧栏镜像
 *
 * 把 ComfyUI iframe 里的 `nav[data-testid="side-toolbar"]` 按钮镜像到 MORI 左侧栏：
 *   · 打开 ComfyUI 时，在左栏追加一组按钮（用原按钮的图标 + tooltip）
 *   · 点镜像按钮 → 代理点击 iframe 里的原按钮
 *   · 关闭 ComfyUI 时移掉镜像按钮
 *
 * 这样侧栏工具栏"看起来在左边"，而实际功能仍由 ComfyUI 自己处理。
 */

import { toggleLeftSubpage } from "./left-subpage";

/** ComfyUI 侧栏按钮镜像容器 id */
const MIRROR_ID = "mori-comfy-sidebar-mirror";

let mirrored = false;

/** 在 MORI 侧栏里插入镜像按钮 */
function ensureMirrorHost(): HTMLElement | null {
  const sidebar = document.getElementById("mori-sidebar");
  if (!sidebar) return null;
  let host = document.getElementById(MIRROR_ID);
  if (!host) {
    host = document.createElement("div");
    host.id = MIRROR_ID;
    host.className = "mori-comfy-sidebar-mirror";
    // 插到主导航后面、工作区前面
    const nav = document.getElementById("mori-sidebar-nav");
    if (nav) nav.after(host);
    else sidebar.appendChild(host);
  }
  return host;
}

/**
 * 从 iframe 里读取侧栏按钮并镜像。
 * 必须在 iframe 加载完成后调用（DOM 已渲染）。
 */
export function mirrorComfySidebar(frame: HTMLIFrameElement): void {
  const doc = frame.contentDocument;
  if (!doc) return;
  const toolbar = doc.querySelector<HTMLElement>('nav[data-testid="side-toolbar"]');
  if (!toolbar) {
    console.warn("[comfy-mirror] 未找到 nav[data-testid=side-toolbar]");
    return;
  }

  /*
   * 关键：先确认按钮真的渲染出来了再往下走。
   * ComfyUI 的侧栏按钮是运行时注册的，工具栏 DOM 可能先出现、按钮后渲染。
   * 原来在按钮检查之前就把 mirrored 设为 true，导致第一次抓到空工具栏后
   * 后续所有重试都被挡住 → 侧栏永远看不到按钮（用户截图的情况）。
   */
  const buttons = toolbar.querySelectorAll<HTMLElement>("button");
  if (!buttons.length) {
    console.warn("[comfy-mirror] side-toolbar 内暂无 button，等待下次重试");
    return;
  }

  const host = ensureMirrorHost();
  if (!host) return;
  host.replaceChildren();

  // 标题
  const title = document.createElement("div");
  title.className = "mori-comfy-mirror-title";
  title.textContent = "ComfyUI";
  host.append(title);

  // 可滚动的按钮列表容器
  const list = document.createElement("div");
  list.className = "mori-comfy-mirror-list";
  host.append(list);

  /*
   * 底部「回主页」按钮：代理点击侧栏原有的 #mori-sidebar-home，
   * 它会关闭 ComfyUI 并回到首页（shell.ts 里已绑定）。
   * 用事件派发而不是直接 click，避免原按钮被 CSS 隐藏后点击失效。
   */
  const homeBtn = document.createElement("button");
  homeBtn.type = "button";
  homeBtn.className = "mori-comfy-mirror-home";
  homeBtn.title = "回到主页";
  homeBtn.setAttribute("aria-label", "回到主页");
  homeBtn.innerHTML = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M3.5 10.5 12 3.8l8.5 6.7"/><path d="M5.8 9.4V20.2h12.4V9.4"/><path d="M9.8 20.2v-5.6h4.4v5.6"/>
    </svg>
  `;
  homeBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    document.getElementById("mori-sidebar-home")?.click();
  });
  // 放在 list 之后（滚动区外，固定在底部）
  host.append(homeBtn);

  /*
   * 顶部第一个按钮：直接用 ComfyUI 的 logo（项目自带的 comfyui-icon.png）。
   * 点击它 = 打开 ComfyUI 自己的「关于 / 首页」菜单（如果有这类按钮就代理它）。
   */
  const logoBtn = document.createElement("button");
  logoBtn.type = "button";
  logoBtn.className = "mori-comfy-mirror-logo";
  logoBtn.title = "ComfyUI";
  logoBtn.setAttribute("aria-label", "ComfyUI");
  const logo = document.createElement("img");
  logo.src = "/icons/comfyui-icon.png";
  logo.alt = "";
  logo.draggable = false;
  logoBtn.appendChild(logo);
  logoBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    // 如果原工具栏里有「关于/首页」按钮就代理它，否则静默
    const about = Array.from(buttons).find((b) =>
      /about|home|logo|comfy/i.test(
        `${b.getAttribute("aria-label")} ${b.getAttribute("title")} ${b.className}`,
      ),
    );
    try {
      about?.click();
    } catch {
      /* 忽略 */
    }
  });
  list.appendChild(logoBtn);

  // 复制每个按钮
  buttons.forEach((btn) => {
    const label = btn.getAttribute("aria-label") || btn.getAttribute("title") || "";
    /*
     * ComfyUI 给每个侧栏按钮加了 data-testid="${id}-tab-button"（Vue 透传到按钮上）。
     * 从里面取出 id（assets / workflows / models / node-library …），
     * 子页面打开时就能精确点同一个面板。
     */
    const testid = btn.getAttribute("data-testid") || "";
    const tabId = testid.endsWith("-tab-button") ? testid.slice(0, -"-tab-button".length) : "";
    const icon = btn.querySelector("i,svg");
    const mirror = document.createElement("button");
    mirror.type = "button";
    mirror.className = "mori-comfy-mirror-btn";
    mirror.title = label;
    mirror.setAttribute("aria-label", label);

    if (icon) {
      /*
       * 直接 clone 图标节点还不够：ComfyUI 的图标是 `icon-[lucide--xxx]` 类，
       * 靠 iframe 内的 CSS（mask-image）渲染。clone 到父窗口后那些 CSS 不存在，
       * 图标就空了。所以把 iframe 里计算后的关键样式复制成 inline style。
       */
      const clone = document.adoptNode(icon.cloneNode(true)) as HTMLElement;
      const cs = doc.defaultView?.getComputedStyle(icon);
      if (cs) {
        const copy = (prop: string): void => {
          const val = cs.getPropertyValue(prop);
          if (val) clone.style.setProperty(prop, val);
        };
        // UnoCSS preset-icons 用 mask + background-color 画图标
        copy("mask");
        copy("-webkit-mask");
        copy("mask-image");
        copy("-webkit-mask-image");
        copy("mask-size");
        copy("-webkit-mask-size");
        copy("mask-repeat");
        copy("-webkit-mask-repeat");
        copy("mask-position");
        copy("-webkit-mask-position");
        copy("background-color");
        copy("display");
        copy("width");
        copy("height");
        copy("flex-shrink");
      }
      mirror.appendChild(clone);
    } else {
      mirror.textContent = label.slice(0, 2) || "•";
    }

    mirror.addEventListener("click", (e) => {
      e.stopPropagation();
      /*
       * 点左侧按钮：左窗进入子页面并向右扩展到 1.8:8.2，
       * 子页面内嵌的 ComfyUI 会打开对应的面板（资产 / 工作流 / 模型…）。
       */
      toggleLeftSubpage(label, tabId || "assets");
    });
    list.appendChild(mirror);
  });

  // 成功镜像后再置位，避免"抓到空工具栏却永久锁死"
  mirrored = true;
}

/** 关闭 ComfyUI 时移除镜像按钮 */
export function clearComfySidebarMirror(): void {
  document.getElementById(MIRROR_ID)?.remove();
  document.getElementById("mori-photocraft-sidebar-mirror")?.remove();
  mirrored = false;
  // 清掉 frame.isConnected 检查之外的残留：关闭后不再往已隐藏的栏里塞按钮
}

/**
 * 二次打开 ComfyUI 时强制重建一次图标：
 * 清空 mirrored 锁并直接尝试镜像，避免重试定时器已结束后无图标。
 */
export function resetComfySidebarMirror(): void {
  mirrored = false;
  const frame = document.getElementById("mori-cui-frame") as HTMLIFrameElement | null;
  if (frame) mirrorComfySidebar(frame);
}

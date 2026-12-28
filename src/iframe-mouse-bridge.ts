/**
 * iframe 鼠标转发桥
 *
 * 问题：iframe 是独立的浏览上下文，鼠标在 iframe 内移动时，
 * 父窗口的 `window.mousemove` 完全收不到 —— 于是侧栏的触边唤起/收起
 * 在 ComfyUI / 图像编辑器里全部失效。
 *
 * 方案：iframe 加载完成后，往它的 document 上挂一个 mousemove，
 * 把 clientX 换算到父窗口坐标系后交给父窗口的侧栏判定函数。
 * 两个 iframe 都是同源（/comfyui/index.html、/photocraft/index.html），
 * 可以直接访问 contentDocument，不需要 postMessage。
 */

/** 父窗口注入的回调（由 shell.ts 绑定侧栏判定） */
type ParentMouseHook = (x: number) => void;

/** 镜像重试定时器（每次打开重置） */
let mirrorTimer = 0;

function parentHook(): ParentMouseHook | null {
  const w = window as unknown as { __moriIframeMouse?: ParentMouseHook };
  return typeof w.__moriIframeMouse === "function" ? w.__moriIframeMouse : null;
}

/** 触发 ComfyUI 侧栏镜像（可重复调用；每次打开都调一次） */
function triggerComfyMirror(frame: HTMLIFrameElement): void {
  window.clearTimeout(mirrorTimer);
  void import("./comfy-sidebar-mirror").then(({ mirrorComfySidebar }) => {
    let tries = 0;
    const tryMirror = (): void => {
      if (!frame.isConnected) return;
      // 每次重试都确保隐藏样式还在（ComfyUI 可能重建 head / 晚渲染工具栏）
      ensureComfyHideStyle(frame);
      forceComfySidebarLeft(frame);
      mirrorComfySidebar(frame);
      if (++tries < 15) mirrorTimer = window.setTimeout(tryMirror, 500);
    };
    tryMirror();
  });
}

/**
 * 把 ComfyUI 的侧栏面板强制放回左边（默认就是 left）。
 * 用户可能在别处改成了 right，导致面板在右半区弹出。
 * 这里通过同源 iframe 的 fetchApi 写设置，只做一次。
 */
function forceComfySidebarLeft(frame: HTMLIFrameElement): void {
  try {
    const win = frame.contentWindow as unknown as {
      __moriSidebarLeft?: boolean;
      fetchApi?: (route: string, options?: RequestInit) => Promise<Response>;
    } | null;
    if (!win || win.__moriSidebarLeft) return;
    if (typeof win.fetchApi !== "function") return; // 前端 API 还没就绪，下次重试
    win.__moriSidebarLeft = true;
    void win
      /*
       * ComfyUI 的 fetchApi 会给不以 /api 开头的路径自动加 /api 前缀，
       * 这里直接写 /api/settings/... 避免双重前缀；
       * Vite 的 /api 代理转发到 ComfyUI 8188。
       */
      .fetchApi("/api/settings/Comfy.Sidebar.Location", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // storeSetting 的 body 直接就是值（字符串），不是 {id,value} 对象
        body: JSON.stringify("left"),
      })
      .catch(() => {
        win.__moriSidebarLeft = false; // 失败下次重试
      });
  } catch {
    /* 忽略 */
  }
}

/**
 * 确保 ComfyUI 里的隐藏样式存在：
 *  · 右上角登录/用户按钮
 *  · 它自己的左侧工具栏（已镜像到 MORI 侧栏）
 * 每次重试都调用，避免样式被清掉或注入过早失效。
 */
function ensureComfyHideStyle(frame: HTMLIFrameElement): void {
  try {
    const doc = frame.contentDocument;
    if (!doc?.head) return;
    const style = doc.createElement("style");
    style.setAttribute("data-mori-hide-login", "1");
    style.textContent = `
      [data-testid="login-button"],
      [data-testid="current-user-popover"],
      [data-testid="login-button-popover"] { display: none !important; }
      nav[data-testid="side-toolbar"],
      .side-toolbar-container,
      .side-tool-bar-container { display: none !important; }

      /*
       * 侧栏面板贴紧 iframe 左边缘：去掉 gutter / 圆角 / 间距，
       * 让它看起来是 MORI 左侧栏向右扩出来的子页面，而不是飘在主区里。
       */
      .side-bar-panel,
      #first-side-panel {
        border-radius: 0 !important;
        box-shadow: none !important;
      }
      /* 去掉工具栏隐藏后留下的左侧空白，面板直接顶到 iframe 左边界 */
      .side-tool-bar-container,
      [data-testid="side-toolbar"] {
        width: 0 !important;
        min-width: 0 !important;
        padding: 0 !important;
        margin: 0 !important;
      }
    `;
    // 先移除旧的再注入，确保样式是最新的
    doc.head.querySelector('style[data-mori-hide-login]')?.remove();
    doc.head.appendChild(style);
  } catch {
    /* 忽略 */
  }
}

/**
 * 给 iframe 挂上鼠标转发。
 * 可重复调用（load 事件会触发多次），内部用标记防重复注入。
 */
export function bridgeIframeMouse(frame: HTMLIFrameElement): void {
  const attach = (): void => {
    try {
      const doc = frame.contentDocument;
      const win = frame.contentWindow as unknown as { __moriMouseBridged?: boolean } | null;
      if (!doc || !win || win.__moriMouseBridged) return;
      win.__moriMouseBridged = true;

      doc.addEventListener(
        "mousemove",
        (e: MouseEvent) => {
          const hook = parentHook();
          if (!hook) return;
          // iframe 的 clientX 相对 iframe 视口 → 加上 iframe 在父窗口的偏移
          const rect = frame.getBoundingClientRect();
          hook(e.clientX + rect.left);
        },
        { passive: true },
      );

      /*
       * 隐藏 ComfyUI 右上角的用户/登录按钮（data-testid=login-button），
       * 同时隐藏它自己的左侧工具栏（已镜像到 MORI 侧栏）。
       */
      if (frame.src.includes("/comfyui/")) {
        ensureComfyHideStyle(frame);
        triggerComfyMirror(frame);
      }
    } catch {
      /* 跨源等异常直接忽略，侧栏最多是无法触边唤起，不影响 iframe 本身 */
    }
  };

  /*
   * 二次打开：iframe 没重新 load，__moriMouseBridged 还在，
   * 但关闭时镜像按钮已被清掉 —— 必须主动重触发镜像，否则侧栏空白。
   */
  const win = frame.contentWindow as unknown as { __moriMouseBridged?: boolean } | null;
  if (frame.src.includes("/comfyui/") && win?.__moriMouseBridged) {
    triggerComfyMirror(frame);
    return;
  }

  // 已加载就直接挂；否则等 load
  if (frame.contentDocument?.readyState === "complete") {
    attach();
  } else {
    frame.addEventListener("load", attach, { once: true });
  }
}

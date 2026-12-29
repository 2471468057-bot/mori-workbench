/**
 * home.ts — 默认页（首页）逻辑
 *
 * 独立模块：不改动 shell.ts 的侧栏/窗口逻辑。
 * 职责：
 *   1) 点阵曲线波背景（单 rAF 持续渲染；失焦只降帧不暂停；不重建画布；低频待机）
 *   2) 输入框 / 发送按钮状态
 *   3) 项目列表（localStorage 持久化）
 *   4) 首页 ↔ 画布切换：点项目 → 隐藏首页；侧栏返回 → 显示首页
 */

/* ---------------- 点阵背景（弹簧物理） ---------------- */

// 实现在 dotgrid-spring.ts：单 Canvas + 单 rAF，鼠标经过时
// 邻近点被推开/牵引，靠弹簧阻尼回弹。全部可调参数在那个文件顶部。
import { initDotGrid } from "./dotgrid-spring";
import { initDotText } from "./dot-text";
import { openChat, initChatPage } from "./chat-page";
import { initCanvasAgent } from "./canvas-agent";
import { initMeteorShower } from "./meteor-shower";
import { initTypingPlaceholder } from "./typing-placeholder";
import { initSubStripMenu } from "./sub-strip-menu";
import { initInputTools } from "./input-tools";
import { initWorkspace } from "./workspace";
import { initSkillPicker } from "./skill-picker";
import {
  initDsh,
  sendDshPrompt,
  respondDshApproval,
} from "./dsh-client";
import { showCanvasView, showHomeView } from "./canvas/app";
import { showWebBrowser, navigateWebBrowser } from "./web-browser";
import { showProjectsPage, hideProjectsPage, createProject as createProjectInMenu, setOnOpenProject, type Project } from "./infinite-menu";


/* ---------------- 首页 UI ---------------- */

function showCanvas(_projectId: string | null): void {
  // 画布已改为软件内的原生视图（不再用 iframe）。
  hideProjectsPage();
  showCanvasView();
}

function showHome(): void {
  const home = document.getElementById("mori-home");
  if (home) home.classList.remove("is-hidden");
}

function createProject(prompt: string): void {
  createProjectInMenu(prompt);
  showProjectsPage();
}

/* 项目库 = InfiniteMenu 工程页面（见 infinite-menu.ts） */

/* ---------------- DSH 接入 UI ---------------- */

let dshReady = false;
let dshBusy = false;

function dshEls() {
  return {
    panel: document.getElementById("mori-dsh-panel") as HTMLElement | null,
    body: document.getElementById("mori-dsh-body") as HTMLElement | null,
    status: document.getElementById("mori-dsh-status") as HTMLElement | null,
    dot: document.getElementById("mori-dsh-dot") as HTMLElement | null,
    close: document.getElementById("mori-dsh-close") as HTMLElement | null,
  };
}

function dshSetStatus(text: string, busy: boolean) {
  const els = dshEls();
  if (els.status) els.status.textContent = text;
  if (els.dot) els.dot.classList.toggle("is-busy", busy);
}

function dshAppend(text: string) {
  const els = dshEls();
  if (!els.body) return;
  let block = els.body.querySelector<HTMLElement>(".mori-dsh-block");
  if (!block) {
    block = document.createElement("div");
    block.className = "mori-dsh-block";
    els.body.appendChild(block);
  }
  block.textContent = text;
  els.body.scrollTop = els.body.scrollHeight;
}

/** 初始化 DSH（幂等，只走一次） */
async function ensureDsh(): Promise<void> {
  if (dshReady) return;
  // 注意：不显示面板。回复展示后续由专门的窗口负责，
  // 这里只负责把 DSH 运行时拉起来并接住事件流。
  dshSetStatus("正在启动 DSH 运行时...", true);

  try {
    const status = await initDsh({
      callbacks: {
        onText: (_delta, full) => dshAppend(full),
        onStatus: (status) => dshSetStatus(status, true),
        onDone: (status) => {
          dshSetStatus(status === "error" ? "失败" : "完成", false);
          dshBusy = false;
          syncSendState();
        },
        onApproval: (id) => {
          // 默认允许，避免对话卡住
          void respondDshApproval(id, true);
        },
        onQuestion: (id) => {
          void respondDshApproval(id, false);
        },
        onToolCall: (name, args) => {
          // DSH 通过 ask_user_question 工具向用户提问
          if (name !== "ask_user_question") return;
          const payload = args as
            | { questions?: { id?: string; question?: string; options?: { label?: string }[] }[] }
            | undefined;
          const questions = payload?.questions ?? [];
          for (const q of questions) {
            const lines = [q.question ?? ""];
            for (const opt of q.options ?? []) {
              lines.push(`  - ${opt.label ?? ""}`);
            }
            dshAppend(lines.join("\n"));
          }
        },
      },
    });
    dshReady = true;
    dshSetStatus(status.runtimeDir ? "已连接" : "已连接", false);
  } catch (err) {
    dshSetStatus(`启动失败: ${String(err)}`, false);
    dshBusy = false;
  }
}

/** 发送当前输入箱内容到 DSH */
async function submitToDsh(text: string): Promise<void> {
  if (dshBusy) return;
  dshBusy = true;
  syncSendState();
  // 不显示面板：回复由后续专门的窗口展示，这里只把内容送进 DSH
  dshAppend("");
  dshSetStatus("生成中...", true);

  await ensureDsh();
  if (!dshReady) {
    dshBusy = false;
    syncSendState();
    return;
  }
  try {
    await sendDshPrompt(text);
  } catch (err) {
    dshSetStatus(`发送失败: ${String(err)}`, false);
    dshBusy = false;
    syncSendState();
  }
}

/** 同步发送按钮的可用状态 */
function syncSendState() {
  const input = document.getElementById("mori-prompt") as HTMLTextAreaElement | null;
  const send = document.getElementById("mori-send") as HTMLButtonElement | null;
  if (!input || !send) return;
  const ready = input.value.trim().length > 0;
  send.classList.toggle("is-ready", ready && !dshBusy);
  send.disabled = !ready || dshBusy;
}

function initHome(): void {
  initModeSwitch();
  const gridCanvas = document.getElementById("mori-dotgrid") as HTMLCanvasElement | null;
  if (gridCanvas) initDotGrid(gridCanvas);

  // 背景流星：偶发斜向划过，纯点缀
  const meteorCanvas = document.getElementById("mori-meteors") as HTMLCanvasElement | null;
  if (meteorCanvas) initMeteorShower(meteorCanvas);


  // 标题点阵文字：字由小圆点拼成，鼠标靠近时点被推开、离开后聚拢
  const dotTextCanvas = document.getElementById("mori-dot-text") as HTMLCanvasElement | null;
  if (dotTextCanvas) initDotText(dotTextCanvas);

  // 输入框打字占位：空且未聚焦时随机打字，聚焦/按键/有内容后立即停止
  const promptInput = document.getElementById("mori-prompt") as HTMLTextAreaElement | null;
  const typingLayer = document.getElementById("mori-typing-placeholder");
  const promptWrap = document.querySelector<HTMLElement>(".mori-prompt-wrap");
  if (promptInput && typingLayer) {
    initTypingPlaceholder(promptInput, typingLayer, promptWrap);
  initSubStripMenu();
  initInputTools();
  initWorkspace();
  initSkillPicker();
  }

  const input = document.getElementById("mori-prompt") as HTMLTextAreaElement | null;
  const send = document.getElementById("mori-send");
  if (input && send) {
    const sync = () => {
      const ready = input.value.trim().length > 0;
      send.classList.toggle("is-ready", ready);
      (send as HTMLButtonElement).disabled = !ready;
    };
    input.addEventListener("input", sync);
    // 回车与发送按钮统一由 initModeSwitch 的 submit 处理（对话 / 搜索分流）
  }

  /* ---- PillNav：当前项圆点滑动 + 激活态 ---- */

  const pillNav = document.querySelector<HTMLElement>(".pill-nav");
  const pillDot = pillNav?.querySelector<HTMLElement>(".pill-nav-dot") ?? null;

  /** 把圆点移到指定条目的底部居中 */
  const moveNavDot = (item: HTMLElement | null) => {
    if (!pillNav || !pillDot) return;
    if (!item) {
      pillNav.classList.remove("has-dot");
      return;
    }
    const navRect = pillNav.getBoundingClientRect();
    const itemRect = item.getBoundingClientRect();
    // 水平：条目中心；垂直：条目下沿往上 5px（落在药丸内侧）
    const x = itemRect.left - navRect.left + itemRect.width / 2;
    const y = itemRect.bottom - navRect.top - 5;
    // 圆点尺寸 5px，translate 定位的是左上角，减去一半让它真正居中
    pillDot.style.transform = `translate(${x - 2.5}px, ${y - 2.5}px)`;
    pillNav.classList.add("has-dot");
  };

  const navButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>("[data-home-nav]")
  );

  const activeNavButton = () =>
    navButtons.find((b) => b.classList.contains("is-active")) ?? navButtons[0] ?? null;

  /*
   * 用**事件委托**绑在 document 上，而不是给每个按钮单独 addEventListener。
   *
   * 原因：这排按钮已经从首页顶部搬到了侧栏（不在 initHome 的初始化范围内），
   * 且 HMR 重载模块时旧的直接绑定会失效。委托方式只要 DOM 里有
   * [data-home-nav] 就能响应，不依赖初始化时机和 DOM 位置。
   */
  document.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    const btn = target?.closest<HTMLButtonElement>("[data-home-nav]");
    if (!btn) return;
    const kind = btn.getAttribute("data-home-nav");

    const all = Array.from(document.querySelectorAll<HTMLElement>("[data-home-nav]"));
    all.forEach((b) => b.classList.toggle("is-active", b === btn));
    moveNavDot(btn);

    /*
     * 这排按钮原来只在首页显示，所以「主页」只收起项目库就够了。
     * 现在搬到侧栏且「主页」独立成常驻按钮（见 shell.ts），
     * 这里只处理项目库 / 画布空间。
     */
    if (kind === "library") {
      showHomeView();
      showProjectsPage();
    } else if (kind === "space") {
      showCanvas(null);
    }
  });

  // 首帧定位（等字体/布局稳定后再量，避免圆点偏位）
  requestAnimationFrame(() => moveNavDot(activeNavButton()));

  // 容器尺寸变化时重新定位：圆点用的是像素坐标，必须跟着重算
  if (pillNav) {
    let navResizeRaf = 0;
    const navObserver = new ResizeObserver(() => {
      if (navResizeRaf) return;
      navResizeRaf = requestAnimationFrame(() => {
        navResizeRaf = 0;
        moveNavDot(activeNavButton());
      });
    });
    navObserver.observe(pillNav);
  }

  setOnOpenProject((p) => showCanvas(p.id));
  initChatPage();
  initCanvasAgent();
}

/** 对话 / 搜索 模式切换（搜索模式复用主页输入卡片，提交时打开内嵌浏览器） */
function initModeSwitch(): void {
  const card = document.querySelector<HTMLElement>(".mori-input-card");
  const input = document.getElementById("mori-prompt") as HTMLTextAreaElement | null;
  const send = document.getElementById("mori-send") as HTMLButtonElement | null;
  const shortcuts = document.querySelector<HTMLElement>(".mori-search-shortcuts");
  const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>(".mori-mode-btn"));
  if (!card || !input) return;
  let mode: "chat" | "search" = "chat";
  let switching = false;

  // 粒子画布：切换时先散开、再聚合（与点阵标题同风格）
  const canvas = document.createElement("canvas");
  canvas.id = "mori-mode-particles";
  card.appendChild(canvas);
  const pctx = canvas.getContext("2d");
  interface Particle { x: number; y: number; vx: number; vy: number; a: number; r: number; }
  let particles: Particle[] = [];
  let pRaf = 0;

  /** 柔和的光点流：点击切换按钮后，一串小光点从按钮处沿水平方向轻轻飘过并淡出 */
  const playParticles = (onMid: () => void): void => {
    if (!pctx) { onMid(); return; }
    if (pRaf) cancelAnimationFrame(pRaf);
    const rect = card.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    pctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // 以被点击的切换按钮为原点
    const activeBtn = buttons.find((x) => x.classList.contains("is-active")) ?? null;
    const br = activeBtn ? activeBtn.getBoundingClientRect() : null;
    const originX = br ? br.left - rect.left + br.width / 2 : rect.width * 0.14;
    const originY = br ? br.top - rect.top + br.height / 2 : rect.height - 26;
    interface Spark { x0: number; y0: number; x: number; y: number; vx: number; vy: number; r: number; delay: number; life: number; hue: number; }
    const count = 26;
    const sparks: Spark[] = Array.from({ length: count }, (_, i) => {
      const delay = (i / count) * 0.22 + Math.random() * 0.05;
      const angle = -0.16 + Math.random() * 0.32;
      return {
        x0: originX + (Math.random() - 0.5) * 34,
        y0: originY + (Math.random() - 0.5) * 6,
        x: 0, y: 0,
        vx: 0.9 + Math.random() * 1.1,
        vy: Math.sin(angle) * 0.55,
        r: 0.9 + Math.random() * 1.3,
        delay,
        life: 0.42 + Math.random() * 0.2,
        hue: 212 + Math.random() * 26,
      };
    });
    for (const s of sparks) { s.x = s.x0; s.y = s.y0; }
    const start = performance.now();
    let switched = false;
    const total = 720;
    const tick = (now: number): void => {
      const t = (now - start) / 1000;
      const gt = now - start;
      pctx.clearRect(0, 0, rect.width, rect.height);
      if (!switched && t >= 0.2) { switched = true; onMid(); }
      for (const s of sparks) {
        const lt = t - s.delay;
        if (lt <= 0 || lt >= s.life) continue;
        const k = lt / s.life;
        // 缓出：起步快，随后轻轻减速；轨迹微微向上扬起
        const ease = 1 - Math.pow(1 - k, 2.2);
        s.x = s.x0 + s.vx * 95 * ease;
        s.y = s.y0 + s.vy * 46 * ease - Math.sin(k * Math.PI) * 5;
        const alpha = Math.sin(Math.min(1, k * 4) * Math.PI * 0.5) * Math.pow(1 - k, 1.5);
        const radius = s.r * (1 - 0.55 * k);
        const grad = pctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, radius * 4.5);
        grad.addColorStop(0, `hsla(${s.hue}, 100%, 78%, ${alpha * 0.9})`);
        grad.addColorStop(0.35, `hsla(${s.hue}, 90%, 66%, ${alpha * 0.35})`);
        grad.addColorStop(1, `hsla(${s.hue}, 90%, 60%, 0)`);
        pctx.fillStyle = grad;
        pctx.beginPath();
        pctx.arc(s.x, s.y, radius * 4.5, 0, Math.PI * 2);
        pctx.fill();
      }
      if (gt < total) { pRaf = requestAnimationFrame(tick); }
      else { pctx.clearRect(0, 0, rect.width, rect.height); pRaf = 0; switching = false; }
    };
    pRaf = requestAnimationFrame(tick);
  };

  const setMode = (next: "chat" | "search"): void => {
    if (next === mode || switching) return;
    switching = true;
    card.classList.add("is-switching");
    playParticles(() => {
      mode = next;
      buttons.forEach((b) => b.classList.toggle("is-active", b.dataset.mode === next));
      card.classList.toggle("is-search", next === "search");
      document.body.classList.toggle("is-home-search-mode", next === "search");
      if (shortcuts) shortcuts.hidden = next !== "search";
      window.dispatchEvent(new CustomEvent("mori:home-mode-change", { detail: { mode: next } }));
      if (next === "search") {
        input.placeholder = "输入网址或搜索词，回车打开";
        input.focus();
      } else {
        input.placeholder = "";
      }
      card.classList.remove("is-switching");
    });
  };
  buttons.forEach((b) => b.addEventListener("click", () => setMode(b.dataset.mode === "search" ? "search" : "chat")));

  // 搜索模式下回车/发送 → 打开内嵌浏览器
  const submit = (): void => {
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    input.dispatchEvent(new Event("input"));
    if (mode === "search") {
      showWebBrowser();
      navigateWebBrowser(text);
    } else {
      void openChat(text);
    }
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  });
  send?.addEventListener("click", submit);

  // 快捷入口
  document.querySelectorAll<HTMLButtonElement>(".mori-search-shortcut").forEach((b) => {
    b.addEventListener("click", () => {
      const url = b.dataset.url;
      if (url) {
        showWebBrowser();
        navigateWebBrowser(url);
      } else if (b.dataset.custom) {
        showWebBrowser();
        document.querySelector<HTMLInputElement>(".mori-wb-url")?.focus();
      }
    });
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initHome);
} else {
  initHome();
}

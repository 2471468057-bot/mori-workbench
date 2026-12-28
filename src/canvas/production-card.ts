/**
 * 生产卡片（Production Card）
 *
 * 结构：
 *   · 左上方（卡片边框外）：类型图标 + 标题 + 参数信息（比例·画质 / 张数 / 种子 / 透明）
 *   · 右上角（卡片边框外）：删除按钮
 *   · 卡片内部：干净的预览区（类型大图标居中）
 *
 * 连线加号由 CanvasEngine 在 world 层单独管理（默认隐藏、靠近出现、跟踪鼠标）。
 */

import type { CanvasNode, NodeKind } from "./types";
import type { LoraGroupInfo } from "./generation-api";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { mountFaultyTerminal, type FaultyHandle } from "./faulty-terminal-official";
import { disposeViewer, mountModelViewer } from "./model3d-viewer";
import { disposeSharpViewer, mountSharpViewer } from "./sharp-viewer";
import { mountGlassTabs, type GlassTabsHandle } from "./qyin-tabs";
import { assembleImage, markAssembled } from "./pixel-assemble";
import "./production-card.css";

const ICON_TITLE = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M4 17l5-5 4 4 3-3 4 4"/></svg>`;
const ICON_PLACEHOLDER = `<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M4 17l5-5 4 4 3-3 4 4"/></svg>`;
const ICON_DRAW = `<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20l4-1 10-10a2.1 2.1 0 0 0-3-3L5 16z"/><path d="M14 6l3 3"/></svg>`;
const ICON_VIDEO = `<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="12" height="12" rx="2.5"/><path d="M15 11l6-3v8l-6-3z"/></svg>`;
const ICON_AUDIO = `<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V6l10-2v12"/><circle cx="6" cy="18" r="3"/><circle cx="16" cy="16" r="3"/></svg>`;
const ICON_TEXT = `<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 6h14M5 12h14M5 18h9"/></svg>`;
const ICON_CLOSE = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6l12 12M18 6L6 18"/></svg>`;
const ICON_CUBE = `<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l9 5v10l-9 5-9-5V7z"/><path d="M3 7l9 5 9-5M12 12v10"/></svg>`;

/**
 * 媒体卡片上方的操作条图标：切换角度 / 扩图。
 */
const TB = {
  cube: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l9 5v10l-9 5-9-5V7z"/><path d="M3 7l9 5 9-5M12 12v10"/></svg>`,
  outpaint: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="7" y="7" width="10" height="10" rx="1.5"/><path d="M3 8V4h4M21 8V4h-4M3 16v4h4M21 16v4h-4"/></svg>`,
  hd: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6v12M4 12h6M10 6v12M15 6h3a3 3 0 0 1 0 6h-3zM15 12v6"/></svg>`,
  // 深度图：远近层叠的山形（表示景深）
  depth: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 18l5-7 4 4 3-3 6 6"/><circle cx="8" cy="7" r="2"/><path d="M3 21h18"/></svg>`,
  // 精准修改：虚线选区框 + 笔
  inpaint: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/><path d="M9.5 14.5l1-2.5 4-4a1.4 1.4 0 0 1 2 2l-4 4z"/></svg>`,
  // 选取静帧：胶片格
  frame: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 5v14M17 5v14"/><path d="M3 9h4M3 15h4M17 9h4M17 15h4"/></svg>`,
  // 压缩比例到 21:9：左右向内的箭头（横向压扁）
  compress: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8h16M4 16h16"/><path d="M9 8l-3 4 3 4M15 8l3 4-3 4"/></svg>`,
};

/**
 * 生成中动画（官方 Faulty Terminal · WebGL2）。
 * 用 React Bits 官方 shader 渲染 CRT 字符终端：
 * 磷光字符矩阵 + 扫描线 + 故障条带 + 色差 + 桶形畸变。
 * 生成停止时 canvas 随卡片重建被移除，正好贴在卡片底部。
 */
function genFxHtml(since: number): string {
  return `
    <div class="pcard-genfx">
      <div class="pcard-term-host">
        <canvas class="pcard-term" aria-hidden="true"></canvas>
      </div>
      <div class="pcard-gensec" data-since="${since}">0s</div>
    </div>`;
}

/** 已挂载的官方终端实例（随卡片 DOM 失效自动销毁） */
const termHandles = new WeakMap<HTMLCanvasElement, FaultyHandle>();

/**
 * 给生成中的卡片挂上官方 Faulty Terminal。
 * 参数按赛博朋克风格调过：青绿磷光、强故障、明显辉光。
 */
function startGenTerminal(el: HTMLElement): void {
  const canvas = el.querySelector<HTMLCanvasElement>(".pcard-term");
  const host = el.querySelector<HTMLElement>(".pcard-term-host");
  if (!canvas || !host || termHandles.has(canvas)) return;
  const handle = mountFaultyTerminal(host, canvas, {
    scale: 1,
    gridMul: [2.2, 1.1],
    digitSize: 1.5,
    timeScale: 0.34,
    scanlineIntensity: 0.38,
    glitchAmount: 1.35,
    flickerAmount: 1.1,
    noiseAmp: 1.15,
    chromaticAberration: 0.0012,
    dither: 0,
    curvature: 0.12,
    tint: "#7dffc4",
    mouseReact: false,
    pageLoadAnimation: true,
    brightness: 1.15,
    glyphs: "characters",
    glow: 0.85,
    persistence: 0.55,
    scramble: 0.6,
    vignette: 0.35,
    clickEffect: "glitch",
  });
  if (handle) termHandles.set(canvas, handle);
}


/**
 * 媒体卡片上方操作条（从零实现的独立组件 · 液态玻璃）。
 * @param isVideo 视频卡片额外显示「选取静帧」
 */
function mediaToolbar(isVideo = false, compressActive = false): string {
  return `
    <div class="pcard-toolbar pcard-no-drag" data-toolbar>
      <button type="button" class="ptb-btn ptb-main" data-tool="model" title="切换角度">${TB.cube}</button>
      <button type="button" class="ptb-btn ptb-main" data-tool="outpaint" title="扩图">${TB.outpaint}</button>
      <button type="button" class="ptb-btn ptb-main" data-tool="inpaint" title="精准修改（框选区域重绘）">${TB.inpaint}</button>
      <button type="button" class="ptb-btn ptb-main" data-tool="depth" title="生成深度图">${TB.depth}</button>
      <button type="button" class="ptb-btn ptb-main" data-tool="hd" title="HD 高清处理">${TB.hd}</button>
      <button type="button" class="ptb-btn ptb-main${compressActive ? " is-active" : ""}" data-tool="compress219" title="21:9 压缩开关（仅宽于 21:9 的图可用）">${TB.compress}</button>
      ${
        isVideo
          ? `<button type="button" class="ptb-btn ptb-main" data-tool="frame" title="选取静帧（从视频截一帧存成图片）">${TB.frame}</button>`
          : ""
      }
    </div>`;
}

/** 各类型的标题与占位图标 */
const KIND_VIEW: Record<NodeKind, { title: string; icon: string }> = {
  image: { title: "图片", icon: ICON_PLACEHOLDER },
  text: { title: "文本", icon: ICON_TEXT },
  draw: { title: "绘画", icon: ICON_DRAW },
  video: { title: "视频", icon: ICON_VIDEO },
  compare: { title: "图像对比", icon: ICON_PLACEHOLDER },
  model3d: { title: "3D 模型", icon: ICON_CUBE },
  sharp3d: { title: "3D 高斯", icon: ICON_CUBE },
  hd: { title: "高清处理", icon: ICON_PLACEHOLDER },
  lora: { title: "LoRA", icon: ICON_PLACEHOLDER },
  area: { title: "区域构图", icon: ICON_PLACEHOLDER },
  pano: { title: "360 全景", icon: ICON_DRAW },
  audio: { title: "音频", icon: ICON_AUDIO },
};

/**
 * 媒体缓存：同一路径只读一次盘。
 * 同时记住「显示用（压缩后）的 URL」和「原始像素尺寸」——
 * 压缩只是为了渲染省内存，分辨率信息依然要用原始值。
 */
interface MediaEntry {
  /** 用于 <img>/<video> 的 data URL（图片已被压缩） */
  url: string;
  /** 原始像素宽（探测于压缩之前；视频为 videoWidth） */
  origW: number;
  origH: number;
}
const mediaCache = new Map<string, MediaEntry>();
/** 正在读取中的路径 → 其 Promise（多张卡片共享同一次读取） */
const mediaPending = new Map<string, Promise<MediaEntry>>();

/**
 * 缩略图缓存：路径 → 缩略图 data URL。
 *
 * 卡片内预览默认走缩略图（Rust 侧生成，最长边 512px JPEG，带磁盘缓存），
 * 体积小、解码快，画质够看 —— 符合「画质越小越好」的默认策略。
 * 只有 node.fullQuality 的节点才直接读原图。
 */
const thumbCache = new Map<string, string>();
const thumbPending = new Map<string, Promise<string>>();

/** 取缩略图（异步，失败返回空串让调用方退回原图） */
async function loadThumb(path: string): Promise<string> {
  const hit = thumbCache.get(path);
  if (hit) return hit;
  const running = thumbPending.get(path);
  if (running) return running;
  const job = invoke<string>("fs_make_thumbnail", { path, maxEdge: 740 })
    .then((url) => {
      if (url) thumbCache.set(path, url);
      return url;
    })
    .catch(() => "")
    .finally(() => {
      thumbPending.delete(path);
    });
  thumbPending.set(path, job);
  return job;
}

/** 回调：由 CanvasEngine 注入，媒体尺寸探测完成后自适应卡片大小 */
let onMediaSize: ((id: string, w: number, h: number) => void) | null = null;

/** 回调：图片解码失败、缓存已丢弃时，请求引擎重绘该卡片 */
let onMediaReload: ((id: string) => void) | null = null;

/** 注册"图片需要重读"的回调 */
export function setMediaReloadHandler(fn: (id: string) => void): void {
  onMediaReload = fn;
}

/** 注册"媒体尺寸已知"的回调 */
export function setMediaSizeHandler(fn: (id: string, w: number, h: number) => void): void {
  onMediaSize = fn;
}

/**
 * 导入图片的最大宽度：超过就等比压缩。
 * 原始 4K 图直接塞进 data URL 会非常大（几 MB），
 * 卡片里根本显示不到那么清晰，压到 740 宽体积能降一个数量级。
 */
const IMPORT_MAX_WIDTH = 740;

/** 根据扩展名判断 MIME */
function mimeOf(path: string): string {
  const lower = path.toLowerCase();
  if (/\.(jpe?g)$/.test(lower)) return "image/jpeg";
  if (/\.png$/.test(lower)) return "image/png";
  if (/\.gif$/.test(lower)) return "image/gif";
  if (/\.webp$/.test(lower)) return "image/webp";
  if (/\.bmp$/.test(lower)) return "image/bmp";
  if (/\.svg$/.test(lower)) return "image/svg+xml";
  if (/\.(mp4|webm|mov|m4v|mkv|avi)$/.test(lower)) return "video/mp4";
  return "";
}

/** 解码一张图片 */
function decodeImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("decode failed"));
    img.src = src;
  });
}

/**
 * 把解码后的图片转成「显示用 URL」：
 *   · 宽度 > 740 → canvas 等比压缩，输出 Blob URL
 *   · 否则原样返回
 *
 * 为什么用 Blob URL 而不是 data URL：
 * data URL 是一段超长字符串塞在 DOM 属性里，几 MB 的 base64 会让
 * WebView 在内存吃紧时丢弃解码结果，卡片就变成黑块；
 * Blob URL 走浏览器的 blob 存储，可被正常缓存/重新解码，内存占用也低得多。
 */
async function toDisplayUrl(
  img: HTMLImageElement,
  mime: string,
  w: number,
  h: number,
): Promise<string> {
  if (!w || !h || w <= IMPORT_MAX_WIDTH) return img.src;

  const tw = IMPORT_MAX_WIDTH;
  const th = Math.max(1, Math.round((h * IMPORT_MAX_WIDTH) / w));
  const canvas = document.createElement("canvas");
  canvas.width = tw;
  canvas.height = th;
  const ctx = canvas.getContext("2d");
  if (!ctx) return img.src;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, tw, th);

  // PNG 保留透明通道，其余转 JPEG 体积更小
  const outMime = mime === "image/png" ? "image/png" : "image/jpeg";
  const blob = await new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob((b) => resolve(b), outMime, 0.9);
    } catch {
      resolve(null);
    }
  });
  return blob ? URL.createObjectURL(blob) : img.src;
}

/**
 * 读取并缓存一个媒体条目。
 *
 * 关键：**先按原始数据解码拿到真实分辨率，再压缩用于显示**。
 * 否则压缩后探测到的是 740×xxx，卡片上显示的分辨率就错了。
 */
async function loadMediaEntry(path: string): Promise<MediaEntry> {
  const cached = mediaCache.get(path);
  if (cached) return cached;
  // 同一路径并发请求合并成一次读盘
  const inflight = mediaPending.get(path);
  if (inflight) return inflight;

  const job = (async (): Promise<MediaEntry> => {
    const raw = await invoke<string>("fs_read_media_data_url", { path });
    const mime = mimeOf(path);

    // SVG/GIF 不压缩（矢量/动画），但依然探测原始尺寸
    if (!mime.startsWith("image/") || mime === "image/svg+xml" || mime === "image/gif") {
      let origW = 0;
      let origH = 0;
      if (mime.startsWith("image/")) {
        try {
          const img = await decodeImage(raw);
          origW = img.naturalWidth;
          origH = img.naturalHeight;
        } catch {
          /* 探测失败不影响显示 */
        }
      }
      const entry: MediaEntry = { url: raw, origW, origH };
      mediaCache.set(path, entry);
      return entry;
    }

    try {
      const img = await decodeImage(raw);
      const origW = img.naturalWidth;
      const origH = img.naturalHeight;
      const entry: MediaEntry = {
        url: await toDisplayUrl(img, mime, origW, origH),
        origW,
        origH,
      };
      mediaCache.set(path, entry);
      return entry;
    } catch {
      // 解码失败：退回原始数据，避免破图
      const entry: MediaEntry = { url: raw, origW: 0, origH: 0 };
      mediaCache.set(path, entry);
      return entry;
    }
  })();

  mediaPending.set(path, job);
  try {
    return await job;
  } finally {
    mediaPending.delete(path);
  }
}

/**
 * 读取媒体文件的显示用 data URL（共用缓存）。
 * 提示词面板里的参考缩略图也走这里，避免重复 IPC 读盘。
 */
export function loadMediaDataUrl(srcPath: string): Promise<string> {
  return loadMediaEntry(srcPath).then((e) => e.url);
}

/**
 * 把本地媒体读成 **data URI**（`data:image/png;base64,...`）给外部 API 用。
 *
 * loadMediaDataUrl 返回的是「显示用 URL」（可能是 blob: / asset:），
 * 外部 API（尤其 65535 的 input.image）只认公网 URL 或 data URI，
 * blob:/asset: 传过去对方根本取不到图 —— 所以这里走 IPC 读原始字节转 data URI。
 */
export async function loadMediaAsDataUri(srcPath: string): Promise<string> {
  const url = await invoke<string>("fs_read_media_data_url", { path: srcPath });
  return url ?? "";
}

/**
 * 异步把本地文件读成 data URL 并回填到卡片。
 * 走 IPC 而不是 asset:// 协议：后者需要精确的 capabilities scope 授权，
 * 在当前配置下容易出现「URL 有了但加载失败（破图）」。
 *
 * 关键点：
 *   · 同一路径只发一个 Promise，多个持有者共享（不会互相抢着读盘）；
 *   · 回填前检查 holder 仍挂在文档上 —— render() 会重建卡片内容，
 *     旧 holder 已脱离文档，往它里面写图片就会「卡片一直黑着」；
 *   · 若 holder 已失效，等下一次渲染时它自己会重新 hydrate（缓存已就绪）。
 */
function hydrateMedia(node: CanvasNode, holder: HTMLElement): void {
  /*
   * 临时预览（blob URL）：一直用它显示，落盘后也不换源。
   *
   * 之前落盘完成会清掉 tempUrl、改走 srcPath，导致卡片签名变化 →
   * 整卡 innerHTML 重建 → <img> 换成新元素、src 从空开始加载 → 闪一下。
   * blob 预览和落盘后的文件是同一张图，没必要换；留着 blob 显示，
   * 配合 cardSignature 里「tempUrl 优先」的归一化，签名恒定、DOM 不重建。
   * tempUrl 会在 loadSnapshot 时清掉（blob URL 刷新后失效）。
   */
  const temp = node.tempUrl;
  if (temp) {
    holder.innerHTML = mediaTag(node.mediaType ?? "image", temp);
    // 临时预览首次出现也播像素拼合（拖入图片首先走这里）
    const m = holder.querySelector<HTMLImageElement>("img");
    if (m) {
      const cardEl = holder.closest<HTMLElement>(".pcard");
      if ((node.mediaType ?? "image") !== "image" || !m.complete || !m.naturalWidth) {
        m.addEventListener(
          "load",
          () => {
            if (cardEl && node.mediaType !== "video" && node.mediaType !== "audio" && markAssembled(cardEl, temp)) {
              assembleImage(cardEl, m);
            } else {
              m.style.opacity = "1";
            }
          },
          { once: true },
        );
        if (node.mediaType !== "video" && node.mediaType !== "audio") m.style.opacity = "0";
      } else if (cardEl && markAssembled(cardEl, temp)) {
        assembleImage(cardEl, m);
      }
    }
    return;
  }
  if (!node.srcPath || !node.mediaType) return;
  const path = node.srcPath;
  const isVideo = node.mediaType === "video";
  const isAudio = node.mediaType === "audio";

  /*
   * 画质策略（用户要求）：
   *   · 默认：加载缩略图（最长边 740px JPEG，Rust 侧带磁盘缓存），
   *     体积小、解码快，画布上几十张卡也不卡；
   *   · node.fullQuality === true 的特定节点：直接读原图（asset 协议）。
   *
   * 图片出现不再有任何动画：解码完成即直接显示。
   */
  const wantFull = node.fullQuality === true || isVideo;

  /** asset 协议不可用 → 退回 IPC 读文件（blob URL） */
  const fallback = () => {
    void loadMediaEntry(path)
      .then((entry) => {
        if (!holder.isConnected) return;
        holder.innerHTML = mediaTag(node.mediaType!, entry.url);
        applyMediaSize(node, entry);
        attachRetry(holder, node);
        const m2 = holder.querySelector("img, video, audio");
        if (m2 && !(node.mediaType === "video" || node.mediaType === "audio")) {
          const cardEl = holder.closest<HTMLElement>(".pcard");
          if (cardEl && markAssembled(cardEl, path)) {
            assembleImage(cardEl, m2 as HTMLImageElement);
          } else {
            (m2 as HTMLImageElement).style.opacity = "1";
          }
        }
      })
      .catch((err) => {
        console.warn("[canvas] 读取媒体失败:", path, err);
        holder.innerHTML = `<span class="pcard-media-error">读取失败</span>`;
      });
  };

  /**
   * 插入媒体元素并绑定加载/失败处理。
   * @param src 图片用缩略图或原图 URL；视频/音频用 asset URL
   * @param useThumb 是否为缩略图（是则不探测尺寸，避免把 512px 当成原图尺寸）
   */
  const mountMedia = (src: string, useThumb = false): void => {
    if (!holder.isConnected) return;
    holder.innerHTML = mediaTag(node.mediaType!, src);
    const media = holder.querySelector<HTMLImageElement | HTMLVideoElement | HTMLAudioElement>(
      "img, video, audio",
    );
    if (!media) return;
    // 无出现动画：图片直接可见
    if (!isVideo && !isAudio) (media as HTMLImageElement).style.opacity = "1";
    /*
     * 21:9 压缩开关：只改显示（CSS 横向压扁），不改源文件。
     * 卡片框已由 store.toggleCompress219 切成 21:9，图片用 object-fit:fill 塞满。
     */
    if (!isVideo && !isAudio && node.compress219) {
      media.classList.add("is-219");
    }

    /** 从已显示的元素上读取真实像素尺寸 */
    const readDims = () => {
      if (isAudio) return;
      /*
       * 缩略图模式**不探测尺寸**：512px 缩略图的 naturalWidth 不是原图尺寸，
       * 上报会把角标写成 512×341 这种错值。
       * 真实尺寸在建卡时就通过 `natural` 参数带进来了（见 addNode），
       * 这里直接跳过。
       */
      if (useThumb) return;
      const w = isVideo
        ? (media as HTMLVideoElement).videoWidth
        : (media as HTMLImageElement).naturalWidth;
      const h = isVideo
        ? (media as HTMLVideoElement).videoHeight
        : (media as HTMLImageElement).naturalHeight;
      if (w && h) applyMediaSize(node, { url: media.src, origW: w, origH: h });
    };

    media.addEventListener(
      isVideo || isAudio ? "loadedmetadata" : "load",
      () => {
        readDims();
        /*
         * 图片首次出现：播「像素拼合」动画（图片自身像素一块块拼出画面）。
         * 同一张图重绘不重播（用 data-assembled 记录来源 key）。
         */
        if (!isVideo && !isAudio) {
          const cardEl = holder.closest<HTMLElement>(".pcard");
          if (cardEl && markAssembled(cardEl, src)) {
            assembleImage(cardEl, media as HTMLImageElement);
          } else {
            (media as HTMLImageElement).style.opacity = "1";
          }
        } else {
          (media as HTMLVideoElement).style.opacity = "1";
        }
      },
      { once: true },
    );
    /*
     * 缩略图是 data URL，可能同步解码完成、错过上面的 load 监听。
     * 这里补一次 complete 检查，保证动画一定会播。
     */
    if (
      !isVideo &&
      !isAudio &&
      (media as HTMLImageElement).complete &&
      (media as HTMLImageElement).naturalWidth
    ) {
      media.dispatchEvent(new Event("load"));
    }
    media.addEventListener("error", fallback, { once: true });
  };

  /*
   * 画质策略（按用户要求）：
   *   · 默认一切图片都用缩略图（最长边 512px JPEG，Rust 侧带磁盘缓存）——
   *     画质够看、体积小、解码快；
   *   · node.fullQuality === true 的特定节点才读原图。
   * 视频/音频不走缩略图，直接用 asset 协议。
   */
  if (!isVideo && !isAudio && !wantFull) {
    void loadThumb(path)
      .then((thumb) => {
        if (!holder.isConnected) return;
        // 缩略图成功 → 标记为缩略图模式（不探测尺寸）
        mountMedia(thumb || assetUrlOf(path), Boolean(thumb));
      })
      .catch(() => {
        if (holder.isConnected) mountMedia(assetUrlOf(path));
      });
    return;
  }

  mountMedia(assetUrlOf(path));
  /*
   * 视频/音频：把播放/静音状态同步到自绘控件的图标上。
   * 必须在挂载后取元素。图片走上面的分支已 return，这里只处理音视频。
   */
  if (isVideo) {
    const v = holder.querySelector<HTMLVideoElement>("video");
    if (!v) return;
    const cardEl = holder.closest<HTMLElement>(".pcard");
    /** 把秒数格式化成 m:ss */
    const fmt = (s: number): string => {
      if (!Number.isFinite(s) || s < 0) s = 0;
      const m = Math.floor(s / 60);
      const sec = Math.floor(s % 60);
      return `${m}:${String(sec).padStart(2, "0")}`;
    };
    const sync = () => {
      const box = cardEl?.querySelector<HTMLElement>("[data-vctl]");
      if (!box) return;
      const playBtn = box.querySelector<HTMLElement>('[data-v="play"]');
      const muteBtn = box.querySelector<HTMLElement>('[data-v="mute"]');
      const icoPlay = playBtn?.querySelector<HTMLElement>(".pvc-ico-play");
      const icoPause = playBtn?.querySelector<HTMLElement>(".pvc-ico-pause");
      const icoVol = muteBtn?.querySelector<HTMLElement>(".pvc-ico-vol");
      const icoMuted = muteBtn?.querySelector<HTMLElement>(".pvc-ico-muted");
      if (icoPlay) icoPlay.hidden = !v.paused;
      if (icoPause) icoPause.hidden = v.paused;
      if (icoVol) icoVol.hidden = v.muted;
      if (icoMuted) icoMuted.hidden = !v.muted;

      // 进度条与时间
      const dur = Number.isFinite(v.duration) ? v.duration : 0;
      const pct = dur > 0 ? Math.min(1, v.currentTime / dur) : 0;
      const fill = box.querySelector<HTMLElement>("[data-pvc-fill]");
      const knob = box.querySelector<HTMLElement>("[data-pvc-knob]");
      const timeEl = box.querySelector<HTMLElement>("[data-pvc-time]");
      if (fill) fill.style.width = `${(pct * 100).toFixed(2)}%`;
      if (knob) knob.style.left = `${(pct * 100).toFixed(2)}%`;
      if (timeEl) timeEl.textContent = fmt(v.currentTime);
    };
    v.addEventListener("play", sync);
    v.addEventListener("pause", sync);
    v.addEventListener("volumechange", sync);
    v.addEventListener("timeupdate", sync);
    v.addEventListener("loadedmetadata", sync);

    /*
     * 进度条拖动：按下即定位，按住移动持续跟随，松手结束。
     * 必须在卡片内自己处理并阻止冒泡，否则画布会把拖动当成平移/移动卡片。
     */
    const track = cardEl?.querySelector<HTMLElement>('[data-v="seek"]');
    if (track) {
      let seeking = false;
      const seekTo = (clientX: number) => {
        const dur = Number.isFinite(v.duration) ? v.duration : 0;
        if (dur <= 0) return;
        const r = track.getBoundingClientRect();
        if (!r.width) return;
        const t = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
        v.currentTime = t * dur;
        sync();
      };
      track.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        seeking = true;
        track.setPointerCapture(e.pointerId);
        seekTo(e.clientX);
      });
      track.addEventListener("pointermove", (e) => {
        if (!seeking) return;
        e.preventDefault();
        e.stopPropagation();
        seekTo(e.clientX);
      });
      const endSeek = (e: PointerEvent) => {
        if (!seeking) return;
        seeking = false;
        try {
          track.releasePointerCapture(e.pointerId);
        } catch {
          /* 已释放 */
        }
      };
      track.addEventListener("pointerup", endSeek);
      track.addEventListener("pointercancel", endSeek);
    }

    sync();
  }

}

/** 把文件路径转成 asset 协议 URL（非 Tauri 环境返回空串） */
export function assetUrlOf(path: string): string {
  try {
    return convertFileSrc(path);
  } catch {
    return "";
  }
}

/** 已读过的路径 → 重试次数（避免解码失败时无限循环） */
const mediaRetry = new Map<string, number>();

/** 给 IPC 回退出来的图片挂「解码失败 → 丢弃缓存重读」的兜底 */
function attachRetry(holder: HTMLElement, node: CanvasNode): void {
  const img = holder.querySelector("img");
  if (!img || !node.srcPath) return;
  const path = node.srcPath;
  // 成功解码 → 重置重试计数
  img.addEventListener("load", () => mediaRetry.delete(path));
  img.addEventListener("error", () => {
    const tries = mediaRetry.get(path) ?? 0;
    if (tries >= 1) {
      console.warn("[canvas] 图片重复解码失败，放弃重试:", path);
      return;
    }
    mediaRetry.set(path, tries + 1);
    console.warn("[canvas] 图片解码失败，丢弃缓存并重读:", path);
    mediaCache.delete(path);
    onMediaReload?.(node.id);
  });
}

/**
 * 把媒体的**原始**尺寸同步给引擎，用于统一卡片大小。
 * 图片直接用探测到的值；视频在拿到 data URL 后再用 <video> 量。
 *
 * 不检查 node.mediaNatural：旧存档里可能是历史版本记录的压缩后尺寸，
 * 交给 store 判断「与本次是否相同」来避免重复提交。
 */
function applyMediaSize(node: CanvasNode, entry: MediaEntry): void {
  if (!onMediaSize) return;
  if (entry.origW && entry.origH) {
    onMediaSize(node.id, entry.origW, entry.origH);
  }
}

/** 生成媒体标签 */
function mediaTag(mediaType: "image" | "video" | "audio", dataUrl: string): string {
  if (mediaType === "video") {
    /*
     * 视频不用浏览器原生 controls：那套控件太大、还带菜单/全屏/下载，
     * 在卡片里很挤。改成自绘控件：
     *   底部一条进度条（可拖动定位）+ 播放 / 音量 / 截图 三个按钮。
     */
    return `
      <video class="pcard-media" src="${dataUrl}" playsinline preload="metadata"></video>
      <div class="pcard-vctl pcard-no-drag" data-vctl>
        <button type="button" class="pvc-btn" data-v="play" title="播放/暂停">
          <svg class="pvc-ico-play" viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
          <svg class="pvc-ico-pause" viewBox="0 0 24 24" width="14" height="14" fill="currentColor" hidden><rect x="7" y="5" width="3.5" height="14" rx="1"/><rect x="13.5" y="5" width="3.5" height="14" rx="1"/></svg>
        </button>
        <div class="pvc-track" data-v="seek" role="slider" aria-label="播放进度">
          <span class="pvc-fill" data-pvc-fill></span>
          <span class="pvc-knob" data-pvc-knob></span>
        </div>
        <span class="pvc-time" data-pvc-time>0:00</span>
        <button type="button" class="pvc-btn" data-v="mute" title="静音/取消静音">
          <svg class="pvc-ico-vol" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9v6h4l5 4V5L8 9z" fill="currentColor" stroke="none"/><path d="M16.5 8.5a5 5 0 0 1 0 7"/><path d="M19 6a8.5 8.5 0 0 1 0 12"/></svg>
          <svg class="pvc-ico-muted" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" hidden><path d="M4 9v6h4l5 4V5L8 9z" fill="currentColor" stroke="none"/><path d="M16.5 9.5l5 5M21.5 9.5l-5 5"/></svg>
        </button>
        <button type="button" class="pvc-btn" data-v="frame" title="截图（当前帧存成图片）">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="18" height="13" rx="2.5"/><circle cx="12" cy="12.5" r="3.2"/><path d="M8 6l1.4-2h5.2L16 6"/></svg>
        </button>
      </div>`;
  }
  if (mediaType === "audio") {
    return `<audio class="pcard-media pcard-audio" src="${dataUrl}" controls></audio>`;
  }
  return `<img class="pcard-media" src="${dataUrl}" alt="" />`;
}

/**
 * 给"刚创建"的节点加上入场动画 class。
 *
 * 用 CSS class 而不是 el.animate()：render() 会整体重建节点 DOM，
 * Web Animations 挂在旧元素上会被一起丢弃，CSS class 则能作用到新元素。
 *
 * node.entered 由 store 维护：动画播完后置 true，
 * 这样后续重绘不会反复重播，也不会丢失正在播放的动画。
 */
function playEnterAnimation(el: HTMLElement, node: CanvasNode): void {
  if (!node.bornAt || node.entered) return;
  // 只对很新创建的节点播放（避免加载存档时全部卡片一起动）
  if (Date.now() - node.bornAt > 1200) return;
  el.classList.add("is-entering");
  window.setTimeout(() => {
    el.classList.remove("is-entering");
    markEntered(node.id);
  }, 460);
}

/** 回调：由 CanvasEngine 注入，标记节点入场动画已播放 */
let markEntered: (id: string) => void = () => {};

/** 注册"标记入场完成"的回调 */
export function setEnteredMarker(fn: (id: string) => void): void {
  markEntered = fn;
}

/**
 * 生成一个「生产卡片」根元素。
 * @param deferContent 视野外创建的卡片传 true：只建空壳，不渲染内容、
 *                     不加载图片/视频（进入视野后再由 updateProductionCard 填充）
 */
export function createProductionCard(node: CanvasNode, deferContent = false): HTMLElement {
  const el = document.createElement("div");
  el.className = "pcard";
  // 360 全景卡：额外类名用于角标与样式
  if (node.kind === "pano") el.classList.add("is-pano");
  el.dataset.nodeId = node.id;
  Object.assign(el.style, {
    left: `${node.x}px`,
    top: `${node.y}px`,
    width: `${node.width}px`,
    height: `${node.height}px`,
  });

  // 延迟填充时不写 dataset.sig，进入视野后签名必然「变化」→ 触发一次正常渲染
  if (!deferContent) fillCardContent(el, node);
  playEnterAnimation(el, node);
  return el;
}

/**
 * 卡片内容的「签名」：内容真正变化时才重建 innerHTML。
 * 拖拽/缩放只改位置尺寸，签名不变 → 不重建，避免每帧重新解码图片。
 */
function cardSignature(node: CanvasNode): string {
  const p = node.params;
  /*
   * 图片来源：有 tempUrl（blob 预览）时以 blob URL 为准，
   * 忽略 srcPath —— 这样「blob 预览 → 落盘拿到 srcPath」这一下
   * 签名不变，卡片 DOM 不重建，<img> 不换源，避免闪一下。
   */
  const mediaKey = node.tempUrl || node.srcPath || "";
  return [
    node.kind,
    node.groupId ?? "",
    node.fileName ?? "",
    mediaKey,
    node.mediaType ?? "",
    node.mediaNatural ? `${node.mediaNatural.width}x${node.mediaNatural.height}` : "",
    /*
     * 注意：**不要把 ratio / quality 放进签名。**
     * 卡片上并不显示这两个值（右下角显示的是按真实像素算的比例），
     * 但把 ratio 放进来会导致：切换比例时签名变化 → 整张卡 innerHTML 重建
     * → 图片重新加载、尺寸重算，配合 CSS 过渡就表现为「位置先抖一下才开始变形」
     * （用户反馈的 bug）。尺寸插值由 store.animateSize 负责，不需要重建卡片。
     */
    p?.count ?? "",
    p?.useSeed ? "1" : "0",
    p?.transparent ? "1" : "0",
    // 3D 模型：版本/档位变化才重建
    node.model3d
      ? `m3d${node.model3d.version}:${node.model3d.quality ?? ""}:${node.model3d.previewPath ?? ""}:${node.model3d.sourceImage ?? ""}`
      : "",
    // 高清设置：模型/预设变化才重建
    /*
     * 高清卡的模型/预设**不进签名**：
     * 进签名会导致每次切档整卡 innerHTML 重建 —— 滑杆的玻璃块被重新创建，
     * 过渡动画直接失效（还会闪一下）。改为原地同步（见 syncHDCard）。
     */
    // 对比卡片：路径变化才重建（split 不进签名，拖动时不能重建）
    node.compare ? `cmp:${node.compare.beforePath}:${node.compare.afterPath}` : "",
    // 3D 高斯卡：PLY 换文件才重建（重建会重挂 WebGL 查看器，不能每帧做）
    node.sharp3d ? `sh3d${node.sharp3d.version}:${node.sharp3d.plyPath}` : "",
    // 生成失败提示
    node.genError ?? "",
    // LoRA 卡片：选中集合与强度变化才重建
    node.loras?.length
      ? `lora:${node.loras.map((x) => `${x.name}@${x.strength}`).join("|")}`
      : "",
    // 区域构图：区域数量与内容变化才重建
    node.kind === "area"
      ? `area:${node.srcPath ?? ""}:${node.hideRegions ? "h" : "s"}:${(node.areas ?? []).map((a) => `${a.x},${a.y},${a.w},${a.h},${a.prompt}`).join("|")}`
      : "",
    // 3D 卡片的名称来自提示词，所以只有 3D 节点把 prompt 放进签名
    // （其它类型卡片不显示提示词，放进去会导致打字时整卡重建、闪烁）
    node.kind === "model3d" ? (p?.prompt ?? "").slice(0, 20) : "",
    // body 也不渲染在卡片上，同理不放进签名，避免编辑文本时重建卡片
    node.generating ? "gen" : "",
    // 21:9 压缩开关：切换时重建卡片以应用 .is-219 样式
    node.compress219 ? "219" : "",
  ].join("\u0000");
}

/**
 * 增量更新一张已存在的卡片：
 *   · 位置/尺寸：直接改 style（最快，不触发重建）
 *   · 内容：签名变化了才重建 innerHTML
 */
export function updateProductionCard(
  el: HTMLElement,
  node: CanvasNode,
  selected: boolean,
): void {
  // 几何：只在真的变了才写，减少样式重算
  const w = `${node.width}px`;
  const h = `${node.height}px`;
  const l = `${node.x}px`;
  const t = `${node.y}px`;
  if (el.style.width !== w) el.style.width = w;
  if (el.style.height !== h) el.style.height = h;
  if (el.style.left !== l) el.style.left = l;
  if (el.style.top !== t) el.style.top = t;

  el.classList.toggle("is-selected", selected);

  // 内容：签名变了才重建
  const sig = cardSignature(node);
  if (el.dataset.sig !== sig) {
    el.dataset.sig = sig;
    fillCardContent(el, node);
  }
  /*
   * 高清卡的「生成」用**委托**绑在卡片根元素上（只绑一次）。
   * 模板里的按钮会被 innerHTML 反复替换，逐次绑容易漏；委托永远有效。
   */
  ensureHDGenDelegate(el);
  // 高清卡：模型/预设不进签名，靠原地同步更新控件状态（保住滑杆过渡动画）
  syncHDCard(el, node);
}

/** 已挂过生成按钮委托的卡片（避免重复添加监听） */
const hdGenDelegated = new WeakSet<HTMLElement>();

function ensureHDGenDelegate(cardEl: HTMLElement): void {
  if (hdGenDelegated.has(cardEl)) return;
  hdGenDelegated.add(cardEl);
  cardEl.addEventListener("click", (ev) => {
    const btn = (ev.target as HTMLElement | null)?.closest<HTMLElement>("[data-hd-gen]");
    if (!btn) return;
    const nodeId = cardEl.dataset.nodeId;
    if (!nodeId) return;
    ev.stopPropagation();
    ev.preventDefault();
    cardEl.dispatchEvent(new CustomEvent("mori:hd-gen", { bubbles: true, detail: { nodeId } }));
  });
}

/**
 * 丢弃某路径的媒体缓存，强制下次重新读盘。
 * 供引擎在发现「img 已渲染但解码失败」时调用。
 */
export function dropMediaCache(srcPath: string): void {
  mediaCache.delete(srcPath);
  mediaRetry.delete(srcPath);
}

/**
 * 强制重新填充一张卡片的媒体内容（忽略内容签名）。
 *
 * 用途：从首页切回画布时，WebView 可能把不可见区域的图片丢弃，
 * 导致卡片显示为黑块；重新灌一次 innerHTML 会重新解码/重绘。
 */
export function refreshCardMedia(el: HTMLElement, node: CanvasNode): void {
  el.dataset.sig = "";
  fillCardContent(el, node);
}

/** 填充卡片内部结构（创建与内容更新共用） */
/**
 * 卡片内容渲染入口（包装层）：
 * 无论具体走哪条 fill 分支，渲染完成后统一启动 CRT 终端动画。
 * 这样生成中的海浪替换成 Faulty Terminal 后，所有卡片类型都能显示。
 */
function fillCardContent(el: HTMLElement, node: CanvasNode): void {
  fillCardContentInner(el, node);
  // 生成中：启动 CRT 终端动画（canvas 移除后循环自检停止）
  if (node.generating) startGenTerminal(el);
}

function fillCardContentInner(el: HTMLElement, node: CanvasNode): void {
  // 3D 模型卡片走独立路径
  if (node.kind === "model3d") {
    fillModel3DCard(el, node);
    return;
  }
  // 3D 高斯（SHARP）卡片走独立路径
  if (node.kind === "sharp3d") {
    fillSharp3DCard(el, node);
    return;
  }
  // 高清设置卡片走独立路径
  if (node.kind === "hd") {
    fillHDCard(el, node);
    return;
  }
  // LoRA 卡片走独立路径
  if (node.kind === "lora") {
    fillLoraCard(el, node);
    return;
  }
  // 区域构图卡片走独立路径
  if (node.kind === "area") {
    fillAreaCard(el, node);
    return;
  }
  // 高清结果卡片：左右拖动对比原图 / 高清图
  if (node.compare) {
    fillCompareCard(el, node);
    return;
  }
  const p = node.params;
  const view = KIND_VIEW[node.kind] ?? KIND_VIEW.image;

  // 有图片的节点：图片直接铺满预览区
  // （tempUrl 也算：外部大文件拖入时先出卡预览，落盘后再切正式 srcPath）
  const hasImage = Boolean((node.srcPath || node.tempUrl) && node.mediaType);
  // 「纯媒体卡片」（拖入/生成的图片、视频）：标题条用文件名，且去掉卡片底色
  const isPlainMedia = hasImage && (node.kind === "image" || node.kind === "video" || node.kind === "audio");
  /*
   * 上方操作条（切换角度 / 扩图 / HD）：
   * 只要有图就显示，不再只限图片/视频卡——绘画卡出图后同样需要这套操作。
   * 样式与事件绑定都是通用的（按 .pcard 的 data-node-id 找节点），不区分 kind。
   */
  /*
   * 视频卡不显示上方工具条（切换角度/扩图/精准修改/深度图/HD 对视频都没意义），
   * 它需要的是卡片内那三个控件：播放 / 声音 / 截图。
   */
  const showToolbar =
    hasImage &&
    !node.generating &&
    node.kind !== "video" &&
    (node.kind === "image" || node.kind === "draw");
  el.classList.toggle("is-media", isPlainMedia);
  el.classList.toggle("is-generating", Boolean(node.generating));

  // 参数信息（比例 / 画质 / 张数 / 种子 / 透明）
  const meta: string[] = [];
  if (p) {
    if (node.kind === "pano") {
      // 360 全景固定 2:1 ERP，比例/画质不可选
      meta.push("360° ERP");
      meta.push("2:1");
      if (p.useSeed) meta.push("种子");
    } else {
      meta.push(`${p.ratio} · ${p.quality}`);
      if (p.count > 1) meta.push(`${p.count}x`);
      if (p.useSeed) meta.push("种子");
      if (p.transparent) meta.push("透明");
    }
  }

  /**
 * 把像素宽高化成最简整数比（如 1536×656 → 21:9）。
 * 化不出来（比例太怪）就返回空串，让调用方退回原样。
 */
function simplifiedRatio(w: number, h: number): string {
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return "";
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const g = gcd(Math.round(w), Math.round(h));
  if (!g) return "";
  const rw = Math.round(w / g);
  const rh = Math.round(h / g);
  // 比例数字太大（如 512:307）说明不是常见比例，显示成小数形式更直观
  if (rw > 64 || rh > 64) {
    return `${(w / h).toFixed(2)}:1`;
  }
  return `${rw}:${rh}`;
}

// 右下角信息：分辨率 + 比例
const mediaInfo: string[] = [];
  if (hasImage) {
    if (node.mediaNatural) {
      const { width: iw, height: ih } = node.mediaNatural;
      mediaInfo.push(`${iw}×${ih}`);
      /*
       * 比例必须用**图片真实像素**算，不能用 p.ratio ——
       * 生成结果卡（fileName "生成-xxx"）的 p.ratio 还是发起生成时的旧值（如 1:1），
       * 但服务端实际返回的图可能是别的比例（实测 1536×656 = 21:9），
       * 用旧值就显示成「1536×656 · 1:1」这种自相矛盾的错误信息。
       */
      const ratio = simplifiedRatio(iw, ih);
      if (ratio) mediaInfo.push(ratio);
    } else if (p?.ratio) {
      // 还没有真实像素（图片未加载完）时才退回请求参数
      mediaInfo.push(p.ratio);
    }
  }

  // 左上角标题：纯媒体卡片用文件名，其它（含已出图的绘画卡）用类型名
  const headTitle = isPlainMedia ? (node.fileName || view.title) : view.title;
  // 副信息：纯媒体卡片不重复；绘画卡保留比例·画质
  const headMeta = isPlainMedia ? "" : meta.join("  ·  ");

  // 生成中的动画层（海浪 + 进度条 + 每秒计时）
  const genFx = node.generating ? genFxHtml(node.genStartedAt ?? Date.now()) : "";

  el.innerHTML = `
    <!-- 左上角：删除按钮（贴在卡片左上边缘，与卡片融为一体） -->
    <button type="button" class="pcard-close" data-delete="${node.id}" title="删除">${ICON_CLOSE}</button>

    ${showToolbar ? mediaToolbar(node.mediaType === "video", !!node.compress219) : ""}

    <!-- 左上方（边框外）：标题 + 参数信息 -->
    <div class="pcard-meta-bar">
      <span class="pcard-meta-left">
        <span class="pcard-meta-icon">${ICON_TITLE}</span>
        <span class="pcard-meta-title" title="${escapeHtml(headTitle)}">${escapeHtml(headTitle)}</span>
        ${headMeta ? `<span class="pcard-meta-dot"></span><span class="pcard-meta-text">${escapeHtml(headMeta)}</span>` : ""}
      </span>
    </div>

    <!-- 卡片内部：预览区 -->
    <div class="pcard-inner">
      <span class="pcard-media-holder">${
        node.kind === "pano" && !hasImage && !node.generating
          ? `<div class="pa-empty pa-empty-pano">
               <span class="pa-empty-plus">360°</span>
               <span class="pa-empty-text">写描述，生成环绕全景</span>
             </div>`
          : `<span class="pcard-preview-icon">${view.icon}</span>`
      }</span>
      ${
        mediaInfo.length
          ? `<div class="pcard-media-info" title="${escapeHtml(mediaInfo.join(" · "))}">${escapeHtml(mediaInfo.join("  ·  "))}</div>`
          : ""
      }
      ${genFx}
      ${
        !node.generating && node.genError
          ? `<div class="pcard-error" title="${escapeHtml(node.genError)}">${escapeHtml(node.genError)}</div>`
          : ""
      }
    </div>
  `;

  // 本地图片/视频：异步读文件并回填到预览区（走缓存，不会重复读盘）
  const holder = el.querySelector<HTMLElement>(".pcard-media-holder");
  if (holder && hasImage) hydrateMedia(node, holder);

  el.dataset.sig = cardSignature(node);
}

/**
 * 对比卡片：左（原图）/ 右（对比图）叠放，中间一条可左右拖动的分割线。
 *
 * 两种用途共用这一套渲染：
 *   · 高清处理结果：自动填入原图 / 高清图；
 *   · 独立「图像对比」节点：两格初始为空，显示占位提示，
 *     可以直接把图片拖进左/右格，或把画布上已有的图片卡拖上去。
 *
 * 两张图都直接用 asset 协议读原始文件（不经 canvas 压缩），
 * 因为一旦压缩，所谓「高清」对比就失去意义了。
 */
function fillCompareCard(el: HTMLElement, node: CanvasNode): void {
  const cmp = node.compare!;
  const split = Math.max(0, Math.min(1, cmp.split ?? 0.5));
  el.classList.remove("is-media");
  el.classList.toggle("is-generating", Boolean(node.generating));

  const isEmptyMode = node.kind === "compare";
  const hasBefore = Boolean(cmp.beforePath);
  const hasAfter = Boolean(cmp.afterPath);
  const title = node.fileName || (isEmptyMode ? "图像对比" : "高清对比");
  const info = node.mediaNatural
    ? `${node.mediaNatural.width}×${node.mediaNatural.height}`
    : "";

  el.innerHTML = `
    <button type="button" class="pcard-close" data-delete="${node.id}" title="删除">${ICON_CLOSE}</button>
    <div class="pcard-meta-bar">
      <span class="pcard-meta-left">
        <span class="pcard-meta-icon">${ICON_TITLE}</span>
        <span class="pcard-meta-title" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
        ${info ? `<span class="pcard-meta-dot"></span><span class="pcard-meta-text">${escapeHtml(info)}</span>` : ""}
      </span>
    </div>
    ${
      hasBefore && hasAfter
        ? /* 两格都有图 → 叠放 + 分割线拖动对比（clip-path 相对整卡，才切得准） */
          `<div class="pcard-inner pcard-compare" data-compare="${node.id}">
             <img class="pcard-cmp-img pcard-cmp-before" alt="左" draggable="false" />
             <img class="pcard-cmp-img pcard-cmp-after" alt="右" draggable="false" />
             <div class="pcard-cmp-handle" style="left:${(split * 100).toFixed(2)}%">
               <span class="pcard-cmp-grip"></span>
             </div>
             <span class="pcard-cmp-tag pcard-cmp-tag-before">${isEmptyMode ? "左" : "原图"}</span>
             <span class="pcard-cmp-tag pcard-cmp-tag-after">${isEmptyMode ? "右" : "高清"}</span>
           </div>`
        : /* 还缺图 → 左右两个虚线槽位，等着拖入 */
          `<div class="pcard-inner pcard-compare is-empty-mode" data-compare="${node.id}">
             <div class="pcard-cmp-slot pcard-cmp-slot-before" data-side="before">
               ${
                 hasBefore
                   ? `<img class="pcard-cmp-img" alt="左" draggable="false" src="${assetUrlOf(cmp.beforePath)}" />`
                   : `<span class="pcard-cmp-hint">拖入图片<br><b>左侧</b></span>`
               }
             </div>
             <div class="pcard-cmp-slot pcard-cmp-slot-after" data-side="after">
               ${
                 hasAfter
                   ? `<img class="pcard-cmp-img" alt="右" draggable="false" src="${assetUrlOf(cmp.afterPath)}" />`
                   : `<span class="pcard-cmp-hint">拖入图片<br><b>右侧</b></span>`
               }
             </div>
           </div>`
    }
  `;

  const before = el.querySelector<HTMLImageElement>(".pcard-cmp-before");
  const after = el.querySelector<HTMLImageElement>(".pcard-cmp-after");
  const inner = el.querySelector<HTMLElement>(".pcard-compare");
  const handle = el.querySelector<HTMLElement>(".pcard-cmp-handle");

  // 关键：直接用 asset 原始文件，不做任何缩放/压缩
  if (before && cmp.beforePath) before.src = assetUrlOf(cmp.beforePath);
  if (after && cmp.afterPath) after.src = assetUrlOf(cmp.afterPath);

  /*
   * 全精度：图片解码完成后把**原始像素尺寸**上报给引擎，
   * 由 store.setCompareNaturalSize 把卡片撑到原图大小，1:1 呈现。
   * 只报一次（用左图尺寸为准；只有右图时报右图）。
   */
  const target = before ?? after;
  if (target && !node.mediaNatural) {
    const report = () => {
      const w = target.naturalWidth;
      const h = target.naturalHeight;
      if (!w || !h) return;
      el.dispatchEvent(
        new CustomEvent("mori:compare-natural-size", {
          bubbles: true,
          detail: { nodeId: node.id, width: w, height: h },
        }),
      );
    };
    if (target.complete && target.naturalWidth) report();
    else target.addEventListener("load", report, { once: true });
  }

  // 独立的图像对比节点：两格都能接收拖入的图片
  if (isEmptyMode && inner) {
    inner.querySelectorAll<HTMLElement>(".pcard-cmp-slot").forEach((slot) => {
      slot.addEventListener("dragover", (e) => {
        e.preventDefault();
        e.stopPropagation();
        slot.classList.add("is-drop-target");
      });
      slot.addEventListener("dragleave", () => {
        slot.classList.remove("is-drop-target");
      });
      slot.addEventListener("drop", (e) => {
        e.preventDefault();
        e.stopPropagation();
        slot.classList.remove("is-drop-target");
        const dt = e.dataTransfer;
        if (!dt) return;
        const side = (slot.dataset.side as "before" | "after") || "before";
        const path = dt.getData("application/x-mori-file").split(/\r?\n/)[0]?.trim();
        if (path) {
          el.dispatchEvent(
            new CustomEvent("mori:compare-drop", {
              bubbles: true,
              detail: { nodeId: node.id, side, path },
            }),
          );
        }
      });
    });
  }

  // 用 clip-path 只露出分割线右侧的高清图
  const paint = (t: number) => {
    const pct = `${(t * 100).toFixed(2)}%`;
    if (after) after.style.clipPath = `inset(0 0 0 ${pct})`;
    if (handle) handle.style.left = pct;
  };
  paint(split);

  /*
   * 分割线拖动：**只在分割线热区**上响应，不是整张卡。
   *
   * 之前 inner 整块监听 pointerdown 并阻止冒泡，导致对比卡片完全拖不动
   * （用户反馈「无法拖动对比卡片的位置」）。
   * 现在点分割线附近才调对比，点卡片其它地方照常拖动整张卡。
   */
  if (inner && handle && hasBefore && hasAfter) {
    let dragging = false;
    const setFrom = (clientX: number) => {
      const r = inner.getBoundingClientRect();
      if (!r.width) return;
      const t = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
      paint(t);
      inner.dataset.split = String(t);
    };
    handle.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      e.preventDefault();
      dragging = true;
      handle.setPointerCapture(e.pointerId);
      setFrom(e.clientX);
    });
    handle.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      e.stopPropagation();
      setFrom(e.clientX);
    });
    const end = (e: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
      try {
        handle.releasePointerCapture(e.pointerId);
      } catch {
        /* 已释放 */
      }
      // 松手才落盘分割线位置（拖动过程中不触发重绘）
      const t = Number(inner.dataset.split);
      if (Number.isFinite(t)) node.compare!.split = Math.max(0, Math.min(1, t));
    };
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  }

  el.dataset.sig = cardSignature(node);
}

/** LoRA 短名（去掉目录与后缀） */
function loraLabel(name: string): string {
  return name.split("\\").pop()!.replace(/\.safetensors$/i, "");
}

/**
 * LoRA 卡片（扁长横条）：
 *   标题走统一的 .pcard-meta-bar（和其它卡片一致），
 *   卡内只有一排 LoRA 按钮（上名称 / 下数值）与末尾「+」添加按钮。
 */
/**
 * 区域构图卡片：区域直接画在卡片里，可拖动/缩放/编辑/删除。
 * 不弹层，所有操作都在卡片内完成。
 */
function fillAreaCard(el: HTMLElement, node: CanvasNode): void {
  const areas = node.areas ?? [];
  el.classList.remove("is-media");
  el.classList.toggle("is-generating", Boolean(node.generating));

  const genFx = node.generating ? genFxHtml(node.genStartedAt ?? Date.now()) : "";

  const regions = areas
    .filter(() => !node.hideRegions)
    .map(
      (a, i) => `
      <div class="pa-region" data-pa-region="${a.id}" data-pa-drag="${a.id}"
           style="left:${(a.x * 100).toFixed(2)}%;top:${(a.y * 100).toFixed(2)}%;width:${(a.w * 100).toFixed(2)}%;height:${(a.h * 100).toFixed(2)}%">
        <span class="pa-num">${i + 1}</span>
        <div class="pa-text">${a.prompt.trim() ? escapeHtml(a.prompt) : ""}</div>
        <span class="pa-grip" data-pa-grip="${a.id}"></span>
      </div>`,
    )
    .join("");

  /*
   * 卡片上不放操作按钮（+ / 生成 / 区域删除都在下方输入框的区域条里），
   * 但保留和 360 卡一致的标题条，方便识别卡类型与区域数量。
   */
  el.innerHTML = `
    <button type="button" class="pcard-close" data-delete="${node.id}" title="删除">${ICON_CLOSE}</button>
    <div class="pcard-meta-bar">
      <span class="pcard-meta-left">
        <span class="pcard-meta-icon">${ICON_TITLE}</span>
        <span class="pcard-meta-title" title="${escapeHtml(node.title || "区域构图")}">${escapeHtml(node.title || "区域构图")}</span>
        ${(() => {
        const pr = node.params;
        const bits: string[] = [];
        if (pr) bits.push(`${pr.ratio} · ${pr.quality}`);
        if (areas.length) bits.push(`${areas.length} 区`);
        return bits.length
          ? `<span class="pcard-meta-dot"></span><span class="pcard-meta-text">${escapeHtml(bits.join("  ·  "))}</span>`
          : "";
      })()}
      </span>
    </div>
    <div class="pcard-inner pcard-areacv" data-pa-canvas="${node.id}">
      ${node.srcPath ? `<img class="pa-img" alt="" />` : ""}
      ${node.srcPath ? "" : `<div class="pa-grid"></div>`}
      ${regions}
      ${
        areas.length === 0 && !node.generating && !node.srcPath
          ? `<div class="pa-empty">
               <span class="pa-empty-plus">+</span>
               <span class="pa-empty-text">点击添加区域</span>
             </div>`
          : ""
      }
      ${genFx}
    </div>
  `;

  const img = el.querySelector<HTMLImageElement>(".pa-img");
  if (img && node.srcPath) {
    img.src = assetUrlOf(node.srcPath);
    // 无出现动画：图片直接可见
    img.style.opacity = "1";
    img.onerror = () => {
      void loadMediaDataUrl(node.srcPath!)
        .then((url) => {
          img.src = url;
        })
        .catch(() => {
          img.style.display = "none";
        });
    };
  }

  el.dataset.sig = cardSignature(node);
}

function fillLoraCard(el: HTMLElement, node: CanvasNode): void {
  const picked = node.loras ?? [];
  el.classList.remove("is-media");
  el.classList.toggle("is-generating", Boolean(node.generating));

  const title = node.title || "LoRA";
  const buttons = picked
    .map(
      (x, i) => `
      <button type="button" class="pl-tile" data-plora-open="${node.id}" data-plora-index="${i}" title="${escapeHtml(x.name)}">
        <span class="pl-tile-name">${escapeHtml(loraLabel(x.name))}</span>
        <span class="pl-tile-val">${x.strength.toFixed(2)}</span>
      </button>`,
    )
    .join("");

  el.innerHTML = `
    <button type="button" class="pcard-close" data-delete="${node.id}" title="删除">${ICON_CLOSE}</button>
    <div class="pcard-meta-bar">
      <span class="pcard-meta-left">
        <span class="pcard-meta-icon">${ICON_TITLE}</span>
        <span class="pcard-meta-title" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
        ${picked.length ? `<span class="pcard-meta-dot"></span><span class="pcard-meta-text">${picked.length} 个</span>` : ""}
      </span>
    </div>
    <div class="pcard-lora2">
      <div class="pl-grid">
        ${buttons}
        <button type="button" class="pl-tile pl-tile-add" data-plora-open="${node.id}" data-plora-add="1" title="添加 LoRA">
          <span class="pl-add-plus">+</span>
        </button>
      </div>
    </div>
  `;

  el.dataset.sig = cardSignature(node);
}
/** LoRA 目录缓存（引擎刷新后写入，选择窗口直接读） */
export let loraCatalogCache: LoraGroupInfo[] = [];
export function setLoraCatalog(list: LoraGroupInfo[]): void {
  loraCatalogCache = list;
}
/**
 * 高清可用的超分模型（原生 <select> 已删除，改自绘下拉）。
 *
 * 原来的 `image-esrgan-upscale` 已不在网关注册表里（请求会 404 model_not_found），
 * 现在网关里带 `category: upscale` 且可用的只有 `image-seedvr2-upscale`。
 */
const HD_MODELS = [{ value: "image-seedvr2-upscale", label: "SeedVR2 高清放大" }] as const;
/** 输出预设档位 */
const HD_PRESETS = ["1K", "2K", "4K"] as const;

/*
 * 液态玻璃组件句柄：卡片重建时旧 DOM 会被 innerHTML 换掉，
 * 必须先把上一份组件销毁，否则青音的 lens/RAF/观察器会残留。
 * 以卡片元素为键（和高斯查看器同一套约定）。
 */
const qyinHandles = new WeakMap<HTMLElement, GlassTabsHandle>();

function disposeQyinHandles(cardEl: HTMLElement): void {
  const h = qyinHandles.get(cardEl);
  if (!h) return;
  try {
    h.destroy();
  } catch {
    /* 忽略销毁异常 */
  }
  qyinHandles.delete(cardEl);
}

/**
 * 让某张卡的液态玻璃组件重新测量。
 *
 * 本地适配版用 offsetLeft/offsetWidth 的布局像素，画布缩放的 transform
 * 会被浏览器自动带上，所以这里其实无需在每次缩放后调用；
 * 保留导出给「卡片尺寸变化」等场景用。
 */
export function refreshQyinGlass(cardEl: HTMLElement): void {
  const h = qyinHandles.get(cardEl);
  if (!h) return;
  try {
    h.refresh();
  } catch {
    /* 忽略 */
  }
}

/**
 * 挂载高清卡的液态玻璃切换栏（本地适配版）。
 *
 * 不像原版青音组件那样依赖屏幕测量，所以卡片在视野外（display:none）
 * 也可以挂载；只是药丸在 0 宽时摆不出位置，等有尺寸时 refresh 即可。
 */
function mountHDTabs(cardEl: HTMLElement, tabsEl: HTMLElement, node: CanvasNode): void {
  if (qyinHandles.has(cardEl)) return;
  try {
    const handle = mountGlassTabs(tabsEl, {
      itemSelector: "[data-hd-preset]",
      onSelect: (index: number) => {
        const next = HD_PRESETS[index];
        if (!next) return;
        const current = node.hd?.preset ?? "2K";
        if (next === current) return;
        cardEl.dispatchEvent(
          new CustomEvent("mori:hd-preset", {
            bubbles: true,
            detail: { nodeId: node.id, preset: next },
          }),
        );
      },
    });
    qyinHandles.set(cardEl, handle);
  } catch (err) {
    console.error("[qyin] 切换栏挂载失败:", err);
  }
}

/**
 * 高清设置卡片：模型下拉 + 输出预设滑杆 + 生成按钮。
 *
 * 刻意不用原生 <select>：它的弹出层由系统绘制，深色卡片里会闪出一块
 * 浅灰系统菜单（用户反馈），而且样式完全没法控制。这里自绘按钮 + 弹层，
 * 外观与卡片同一套语言。
 */
function fillHDCard(el: HTMLElement, node: CanvasNode): void {
  const hd = node.hd;
  // 重建 innerHTML 前先销毁上一份液态玻璃组件
  disposeQyinHandles(el);
  el.classList.remove("is-media");
  el.classList.toggle("is-generating", Boolean(node.generating));

  const model = hd?.model ?? "image-seedvr2-upscale";
  const preset = hd?.preset ?? "2K";
  const modelLabel = HD_MODELS.find((m) => m.value === model)?.label ?? HD_MODELS[0].label;
  const presetIdx = Math.max(0, HD_PRESETS.indexOf(preset as (typeof HD_PRESETS)[number]));

  const options = HD_MODELS.map(
    (m) =>
      `<button type="button" class="hd-opt${m.value === model ? " is-active" : ""}" data-hd-opt="${m.value}">${m.label}</button>`,
  ).join("");
  const segs = HD_PRESETS.map(
    (p) =>
      `<button type="button" class="hd-tab" data-qg-tab data-hd-preset="${p}" aria-selected="${p === preset ? "true" : "false"}">${p}</button>`,
  ).join("");

  el.innerHTML = `
    <button type="button" class="pcard-close" data-delete="${node.id}" title="删除">${ICON_CLOSE}</button>
    <div class="pcard-meta-bar">
      <span class="pcard-meta-left">
        <span class="pcard-meta-icon">${ICON_TITLE}</span>
        <span class="pcard-meta-title">HD · 高清处理</span>
        <span class="pcard-meta-dot"></span>
        <span class="pcard-meta-text">${preset}</span>
      </span>
    </div>
    <div class="pcard-hd">
      <div class="hd-row">
        <span class="hd-label">高清模型</span>
        <div class="hd-select">
          <button type="button" class="hd-select-btn" data-hd-select-btn aria-haspopup="listbox" aria-expanded="false">
            <span class="hd-select-text">${modelLabel}</span>
            <span class="hd-caret" aria-hidden="true"></span>
          </button>
          <div class="hd-select-pop" role="listbox" hidden>${options}</div>
        </div>
      </div>

      <div class="hd-row">
        <span class="hd-label">输出预设</span>
        <div class="hd-tabs" data-hd-tabs role="tablist">${segs}</div>
      </div>

      <button type="button" class="hd-gen" data-hd-gen="${node.id}">生成</button>
    </div>
    ${!node.generating && node.genError
      ? `<div class="pcard-error" title="${escapeHtml(node.genError)}">${escapeHtml(node.genError)}</div>`
      : ""}
  `;

  /* ---- 自绘下拉 ---- */
  const btn = el.querySelector<HTMLElement>("[data-hd-select-btn]");
  const pop = el.querySelector<HTMLElement>(".hd-select-pop");
  const togglePop = (open: boolean) => {
    if (!pop || !btn) return;
    pop.hidden = !open;
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    btn.classList.toggle("is-open", open);
  };
  btn?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    togglePop(Boolean(pop?.hidden));
  });
  el.querySelectorAll<HTMLElement>("[data-hd-opt]").forEach((opt) => {
    opt.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const value = opt.dataset.hdOpt;
      togglePop(false);
      // 当前值从 DOM 读（闭包里的 model 在原地同步后会过期）
      const current = el.querySelector<HTMLElement>("[data-hd-opt].is-active")?.dataset.hdOpt;
      if (!value || value === current) return;
      el.dispatchEvent(
        new CustomEvent("mori:hd-model", { bubbles: true, detail: { nodeId: node.id, model: value } }),
      );
    });
  });
  // 点卡片其他地方 / 滚动画布都要收起弹层
  const closeOnOutside = (ev: PointerEvent) => {
    const t = ev.target as HTMLElement | null;
    if (t && t.closest(".hd-select")) return;
    togglePop(false);
    document.removeEventListener("pointerdown", closeOnOutside, true);
  };
  btn?.addEventListener("click", () => {
    if (!pop?.hidden) return;
    // 下一帧再挂，避免这次点击立刻把自己关掉
    requestAnimationFrame(() => document.addEventListener("pointerdown", closeOnOutside, true));
  });

  /* ---- 输出预设：青音液态玻璃「连续切换栏」 ---- */
  const tabsEl = el.querySelector<HTMLElement>("[data-hd-tabs]");
  if (tabsEl) mountHDTabs(el, tabsEl, node);

  // 首次创建也会走到这里（createProductionCard 直接调 fillCardContent，
  // 不经过 updateProductionCard）——所以生成按钮的委托必须在这里也挂一次，
  // 否则新卡第一次点「生成」没有任何反应。
  ensureHDGenDelegate(el);

  el.dataset.sig = cardSignature(node);
}

/**
 * 高清卡的原地状态同步。
 *
 * 卡片不在签名里包含模型/预设 → 切换时不会重建 innerHTML，
 * 这里只改「该变的那几处」：高亮段、玻璃块位置、标题文案、下拉文案。
 * 因为 .hd-glass 元素一直存在，CSS transition 能正常播放滑动动画。
 */
function syncHDCard(el: HTMLElement, node: CanvasNode): void {
  if (node.kind !== "hd") return;
  const tabsEl = el.querySelector<HTMLElement>("[data-hd-tabs]");
  if (!tabsEl) return;
  // 卡片可能是从视野外回来的：有尺寸了就补挂（每次 render 都有机会）
  mountHDTabs(el, tabsEl, node);

  const preset = node.hd?.preset ?? "2K";
  const model = node.hd?.model ?? "image-seedvr2-upscale";
  const idx = Math.max(0, HD_PRESETS.indexOf(preset as (typeof HD_PRESETS)[number]));

  /*
   * 只改 aria-selected：青音的 tabs 用 MutationObserver 观察这个属性，
   * 会自动把玻璃药丸弹到新位置（弹簧过渡），不需要我们摆像素。
   */
  tabsEl.querySelectorAll<HTMLElement>("[data-hd-preset]").forEach((seg, i) => {
    seg.setAttribute("aria-selected", i === idx ? "true" : "false");
  });

  // 标题右侧的档位文案
  const meta = el.querySelector<HTMLElement>(".pcard-meta-bar .pcard-meta-text");
  if (meta) meta.textContent = preset;

  // 下拉文案 + 选中项
  const label = HD_MODELS.find((m) => m.value === model)?.label;
  const text = el.querySelector<HTMLElement>(".hd-select-text");
  if (text && label) text.textContent = label;
  el.querySelectorAll<HTMLElement>("[data-hd-opt]").forEach((opt) => {
    opt.classList.toggle("is-active", opt.dataset.hdOpt === model);
  });
}

/** 3D 模型卡片：预览图 + 模型信息 */
function fillModel3DCard(el: HTMLElement, node: CanvasNode): void {
  const m = node.model3d;
  // 重建 innerHTML 之前先销毁旧查看器（以卡片元素为键，否则旧容器已被换掉 → 泄漏）
  disposeViewer(el);
  el.classList.remove("is-media");
  el.classList.toggle("is-generating", Boolean(node.generating));

  // 卡片名称：优先提示词摘要（最能说明这是什么），其次用户改过的标题
  const promptText = node.params?.prompt?.trim() ?? "";
  const name =
    promptText.slice(0, 20) ||
    (node.title && node.title !== "3D 模型" ? node.title : "") ||
    "3D 模型";

  const genFx = node.generating ? genFxHtml(node.genStartedAt ?? Date.now()) : "";

  el.innerHTML = `
    <button type="button" class="pcard-close" data-delete="${node.id}" title="删除">${ICON_CLOSE}</button>
    <div class="pcard-meta-bar">
      <span class="pcard-meta-left">
        <span class="pcard-meta-icon">${ICON_TITLE}</span>
        <span class="pcard-meta-title" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
        ${m?.stats ? `<span class="pcard-meta-dot"></span><span class="pcard-meta-text">${escapeHtml(m.stats)}</span>` : ""}
      </span>
    </div>
    <div class="pcard-inner pcard-3d">
      ${m ? "" : `<div class="pcard-3d-empty">输入提示词或连一张图片<br/>生成 3D 模型</div>`}
      ${genFx}
    </div>
  `;

  /*
   * 真正的可交互 3D 查看器：three.js 渲染 GLB，支持拖拽旋转 / 滚轮缩放。
   * 旧查看器已在上面 disposeViewer(el) 销毁。
   */
  const inner = el.querySelector<HTMLElement>(".pcard-inner.pcard-3d");
  if (m?.glbPath && inner) {
    mountModelViewer(inner, m.glbPath, el);
  }

  el.dataset.sig = cardSignature(node);
}

/**
 * 3D 高斯（Apple SHARP）卡片。
 * 结构与 3D 模型卡一致：标题条 + 1:1 方形视口；有结果后挂载高斯泼溅查看器。
 */
function fillSharp3DCard(el: HTMLElement, node: CanvasNode): void {
  const s = node.sharp3d;
  // 重建 innerHTML 之前先销毁旧查看器
  disposeSharpViewer(el);
  el.classList.remove("is-media");
  el.classList.toggle("is-generating", Boolean(node.generating));

  const promptText = node.params?.prompt?.trim() ?? "";
  const name =
    promptText.slice(0, 20) ||
    (node.title && node.title !== "3D 高斯" ? node.title : "") ||
    "3D 高斯";

  const genFx = node.generating ? genFxHtml(node.genStartedAt ?? Date.now()) : "";

  el.innerHTML = `
    <button type="button" class="pcard-close" data-delete="${node.id}" title="删除">${ICON_CLOSE}</button>
    <div class="pcard-meta-bar">
      <span class="pcard-meta-left">
        <span class="pcard-meta-icon">${ICON_TITLE}</span>
        <span class="pcard-meta-title" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
        ${s?.stats ? `<span class="pcard-meta-dot"></span><span class="pcard-meta-text">${escapeHtml(s.stats)}</span>` : ""}
      </span>
    </div>
    <div class="pcard-inner pcard-3d">
      ${s ? "" : `<div class="pcard-3d-empty">连一张图片后<br/>点击卡片生成 3D 高斯</div>`}
      ${genFx}
    </div>
  `;

  const inner = el.querySelector<HTMLElement>(".pcard-inner.pcard-3d");
  if (s?.plyPath && inner) {
    mountSharpViewer(inner, s.plyPath, el);
  }

  el.dataset.sig = cardSignature(node);
}


/** 转义文本，避免提示词里的特殊字符破坏 HTML */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

import "./pixel-assemble.css";

/**
 * pixel-assemble.ts — 图片「像素拼合」出现动画
 *
 * 效果：图片解码后，先把 <img> 藏起来；在一张覆盖卡片的 canvas 上，
 * 把图片切成网格小块，按「从中心向外 + 轻微随机」的顺序，
 * 逐块把**图片本身的像素**画上去，像一块块拼起来一样逐渐拼出完整画面。
 * 拼完后显示真正的 <img> 并移除 canvas。
 *
 * 关键（之前踩过的坑）：
 *   1. canvas 挂 document.body 的 fixed 浮层，每帧跟踪卡片 rect ——
 *      不挂在卡片 DOM 里，避免被 innerHTML 重建冲掉。
 *   2. drawImage 用已解码的 <img> 元素作源，不依赖 src 协议读取，
 *      blob / asset 都能画；只读图像数据不读像素，污染无影响。
 *   3. 时长温和自适应：加载快就短，加载慢略长，控制在 400~900ms。
 */

/** 网格列数：块越小拼合越细腻 */
const COLS = 22;
const MIN_MS = 420;
const MAX_MS = 900;
const CELL_FADE = 0.14;

/** 正在拼合的卡片 → 取消函数 */
const active = new WeakMap<HTMLElement, () => void>();

export function isAssembling(cardEl: HTMLElement): boolean {
  return active.has(cardEl);
}

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

/** 该图片是否已拼合过（同一路径不重复播） */
export function markAssembled(cardEl: HTMLElement, key: string): boolean {
  if (cardEl.dataset.assembled === key) return false;
  cardEl.dataset.assembled = key;
  return true;
}

/**
 * 播放像素拼合动画。
 *
 * @param cardEl   卡片根元素（浮层跟踪它的位置与尺寸）
 * @param imgEl    已解码的图片元素（complete && naturalWidth > 0）
 * @param startedAt 加载起点时间戳，用于温和自适应时长
 */
export function assembleImage(
  cardEl: HTMLElement,
  imgEl: HTMLImageElement,
  startedAt?: number,
): void {
  /*
   * 关键：卡片可能还没 appendChild 到画布 ——
   * 缩略图是 data URL 会同步解码完成，hydrateMedia 在建卡阶段（el 尚未插入 DOM）
   * 就会触发 load。此时绝不能「直接显示图片」跳过动画，
   * 否则用户看到的就是完全没有加载动画。
   * 这里改为等卡片挂载后再播（轮询 isConnected，带超时兜底）。
   */
  if (!cardEl.isConnected) {
    imgEl.style.opacity = "0";
    let waited = 0;
    const waitMount = () => {
      if (cardEl.isConnected) {
        assembleImage(cardEl, imgEl, startedAt);
        return;
      }
      if (++waited > 90) {
        imgEl.style.opacity = "1"; // 极端情况兜底，不让图片永久隐藏
        return;
      }
      requestAnimationFrame(waitMount);
    };
    requestAnimationFrame(waitMount);
    return;
  }
  if (!imgEl.complete || !imgEl.naturalWidth) {
    // 还没解码：等 load 后再试一次
    imgEl.addEventListener(
      "load",
      () => {
        assembleImage(cardEl, imgEl, startedAt);
      },
      { once: true },
    );
    imgEl.style.opacity = "0";
    return;
  }

  // 取消同卡片上一轮动画
  active.get(cardEl)?.();

  const canvas = document.createElement("canvas");
  canvas.className = "pxa-canvas";
  canvas.setAttribute("aria-hidden", "true");
  document.body.appendChild(canvas);

  const ctx = canvas.getContext("2d");
  if (!ctx) {
    canvas.remove();
    imgEl.style.opacity = "1";
    return;
  }

  const loadMs = typeof startedAt === "number" ? performance.now() - startedAt : 0;
  const duration = clamp(MIN_MS + loadMs * 0.4, MIN_MS, MAX_MS);

  /*
   * 预缩小：大图（如 2880×2880 / 13MB）若每帧直接从原图 drawImage 几百个小块，
   * 会把主线程拖垮（用户反馈"用这张图就卡住，别的不卡"）。
   * 这里先把图片一次性画到一张最高 1024px 的离屏 canvas，
   * 后续每帧从这张小图取块，开销骤降；只画一次，不是每帧。
   */
  const SRC_MAX = 1024;
  let srcCanvas: HTMLCanvasElement | null = null;
  const iw0 = imgEl.naturalWidth;
  const ih0 = imgEl.naturalHeight;
  const srcScale = Math.min(1, SRC_MAX / Math.max(iw0, ih0));
  try {
    const sc = document.createElement("canvas");
    sc.width = Math.max(1, Math.round(iw0 * srcScale));
    sc.height = Math.max(1, Math.round(ih0 * srcScale));
    const sctx = sc.getContext("2d");
    if (sctx) {
      sctx.imageSmoothingEnabled = true;
      sctx.imageSmoothingQuality = "low";
      sctx.drawImage(imgEl, 0, 0, sc.width, sc.height);
      srcCanvas = sc;
    }
  } catch {
    srcCanvas = null;
  }
  // 取块用的源：优先离屏小图；失败则退回原图
  const drawSource: CanvasImageSource = srcCanvas ?? imgEl;
  const srcW = srcCanvas ? srcCanvas.width : iw0;
  const srcH = srcCanvas ? srcCanvas.height : ih0;

  imgEl.style.opacity = "0";
  let alive = true;
  let raf = 0;
  let W = 0;
  let H = 0;
  let cols = COLS;
  let rows = 1;
  let cw = 0;
  let ch = 0;
  let delays: number[] = [];

  /**
   * 让浮层贴合卡片，并（重）算网格。
   * @returns "gone"=卡片脱离文档；"pending"=还没尺寸（等下一帧）；"ok"=就绪
   */
  const sync = (): "gone" | "pending" | "ok" => {
    if (!cardEl.isConnected) return "gone";
    const r = cardEl.getBoundingClientRect();
    // 卡片刚挂载第一帧可能还没有尺寸 → 等下一帧再算网格，别用空网格跑动画
    if (r.width < 1 || r.height < 1) return "pending";
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(r.width * dpr));
    const h = Math.max(1, Math.round(r.height * dpr));
    canvas.style.left = `${r.left}px`;
    canvas.style.top = `${r.top}px`;
    canvas.style.width = `${r.width}px`;
    canvas.style.height = `${r.height}px`;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      W = r.width;
      H = r.height;
      cols = COLS;
      cw = W / cols;
      rows = Math.ceil(H / cw);
      ch = H / rows;
      // 每块的拼合延迟：纯随机 —— 像素块随机出现，逐步拼出完整画面
      delays = [];
      for (let row = 0; row < rows; row++) {
        for (let col = 0; col < cols; col++) {
          delays.push(Math.random() * (1 - CELL_FADE));
        }
      }
    }
    return "ok";
  };

  const finish = () => {
    if (!alive) return;
    alive = false;
    cancelAnimationFrame(raf);
    window.clearTimeout(fallback);
    ctx.clearRect(0, 0, W, H);
    canvas.remove();
    imgEl.style.opacity = "1";
    if (active.get(cardEl) === cancel) active.delete(cardEl);
  };
  const cancel = () => finish();

  let startAt = performance.now();
  const frame = (now: number) => {
    if (!alive) return;
    const syncResult = sync();
    if (syncResult === "gone") {
      finish();
      return;
    }
    if (syncResult === "pending") {
      // 卡片还没尺寸：保持图片隐藏，等下一帧再试（不消耗动画进度）
      startAt = performance.now();
      raf = requestAnimationFrame(frame);
      return;
    }
    const p = clamp((now - startAt) / duration, 0, 1);
    ctx.clearRect(0, 0, W, H);

    const iw = srcW;
    const ih = srcH;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const idx = row * cols + col;
        const d = delays[idx] ?? 0;
        if (p <= d) continue;
        const t = Math.min(1, (p - d) / CELL_FADE);
        if (t <= 0) continue;
        /*
         * 源块取图片对应区域，目标块按卡片网格位置；
         * 块从 0 放大到满格（t 控制），形成"拼上去"的观感。
         */
        const sx = (col / cols) * iw;
        const sy = (row / rows) * ih;
        const sw = iw / cols;
        const sh = ih / rows;
        const sizeW = cw * t;
        const sizeH = ch * t;
        const dx = col * cw + (cw - sizeW) / 2;
        const dy = row * ch + (ch - sizeH) / 2;
        ctx.drawImage(drawSource, sx, sy, sw, sh, dx, dy, sizeW, sizeH);
      }
    }

    if (p < 1) raf = requestAnimationFrame(frame);
    else finish();
  };

  // 兜底：极端情况下 rAF 没跑完也要显形，绝不让图片永久隐藏
  const fallback = window.setTimeout(finish, duration + 600);

  active.set(cardEl, cancel);
  sync();
  raf = requestAnimationFrame(frame);
}

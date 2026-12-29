/**
 * dot-text.ts — 点阵文字
 *
 * 把标题渲染成一个个小圆点拼成的字：
 *   1) 先用离屏 canvas 把文字画出来，逐像素采样，alpha 够高的位置记为一个点；
 *   2) 这些点组成字的形状，画在主 canvas 上；
 *   3) 鼠标靠近时，附近的点被推开（带惯性与弹簧阻尼），
 *      移开后回弹聚拢，字重新成形。
 *
 * 与背景点阵的区别：这里是「字」由点构成，不是背景网格。
 *
 * 性能：
 *   · 静止时所有点预渲染进 staticLayer，每帧只 drawImage 一次；
 *   · 只有被推动的点逐帧重画（先擦原位、再画新位）；
 *   · 单 rAF；无活动时降帧。
 */

/* ==================== 可调常量 ==================== */

/** 采样步长（px）。越小点越密、字越清晰，但点数按平方增长。 */
const SAMPLE_STEP = 2.6;
/** 每个点的半径（px）。 */
const DOT_RADIUS = 0.78;
/** 采样时判定「这里属于文字」的 alpha 阈值（0~255）。 */
const ALPHA_THRESHOLD = 96;

/** 点的颜色。浅色，在深色底上形成字。 */
const DOT_COLOR = "rgba(242, 242, 244, 0.92)";
/** 点被推开时的颜色（略偏蓝，与背景点阵呼应）。 */
const DOT_COLOR_ACTIVE = "rgba(198, 214, 255, 0.95)";

/** 鼠标影响半径（px）。 */
const INFLUENCE_RADIUS = 88;
/** 最大位移（px）。 */
const MAX_DISPLACEMENT = 30;
/** 基础推力。 */
const BASE_PUSH = 1.7;
/** 速度增量推力。 */
const FORCE_GAIN = 5.5;
/** 速度归一尺度（px/事件）。 */
const VELOCITY_SCALE = 10;
/** 鼠标停止后多久内仍算「正在移动」（毫秒）。 */
const MOVE_GRACE_MS = 160;

/** 弹簧刚度：越大回弹越快。 */
const SPRING_K = 0.022;
/** 阻尼：越接近 1 晃动越久。 */
const DAMPING = 0.945;
/** 单帧速度上限。 */
const MAX_SPEED = 13;

/** 活动帧率 / 待机帧率。 */
const ACTIVE_FPS = 30;
const IDLE_FPS = 20;
/** 判定点已静止的位移/速度阈值。 */
const REST_OFFSET = 0.12;
const REST_SPEED = 0.04;

/** 画布四周留出的余量（px），避免点被推出边界时被裁掉。 */
const PADDING = 22;

/** 文字样式：字号与字重需与原 h1 一致。 */
const FONT_SIZE = 27;
const FONT_WEIGHT = 400;
const FONT_FAMILY =
  '"Inter", "Microsoft YaHei", system-ui, "Segoe UI", sans-serif';
/** 行高倍数（与原 h1 的 line-height: 1.25 对齐）。 */
const LINE_HEIGHT = 1.25;

/* ---------- 自动散开重组 ---------- */

/** 轮播的文案。每隔一段时间点阵会散开并重组成下一句。 */
const PHRASES = [
  "开始创作，工作区会自动准备好",
  "把常用流程写成一个专属 Skill",
  "读取工作区内容，找到关键信息",
  "把零散的想法整理成一条线",
];

/** 搜索模式下的点阵标语 */
const SEARCH_PHRASES = [
  "搜索任何网页，灵感即刻抵达",
  "输入网址，开启浏览",
  "一键直达豆包，探索更多可能",
];

/** 一句文案保持不动的时长范围（毫秒）。 */
const HOLD_MIN_MS = 3600;
const HOLD_MAX_MS = 5200;

/** 散开时给每个点的初速上限（px/帧）。 */
const BURST_SPEED = 14;
/** 散开时的向外扩散半径基数（px）。 */
const BURST_RADIUS = 90;
/** 重组时飞向新位置的弹簧强度。 */
const REGROUP_K = 0.085;
/** 重组时的阻尼。 */
const REGROUP_DAMP = 0.86;

/** 散开后到开始重组的停留时长（毫秒）。 */
const SCATTER_LINGER_MS = 900;

/** 随机取一个「保持不动」的时长。 */
const randHold = () => HOLD_MIN_MS + Math.random() * (HOLD_MAX_MS - HOLD_MIN_MS);

/* ==================== 实现 ==================== */

interface Dot {
  /** 原位 */
  bx: number;
  by: number;
  /** 相对原位的位移 */
  dx: number;
  dy: number;
  /** 速度 */
  vx: number;
  vy: number;
}

export function initDotText(canvas: HTMLCanvasElement): void {
  /** 当前文案索引。初始用 canvas 上的 data-dot-text，之后按数组轮播。 */
  let phraseIndex = 0;
  let text = canvas.dataset.dotText ?? PHRASES[0] ?? "";
  if (!text.trim()) return;

  // 搜索模式切换时换一套标语
  let searchMode = false;
  window.addEventListener("mori:home-mode-change", (e) => {
    const isSearch = Boolean((e as CustomEvent<{ mode: string }>).detail?.mode === "search");
    if (isSearch === searchMode) return;
    searchMode = isSearch;
    const list = searchMode ? SEARCH_PHRASES : PHRASES;
    // 选一条与当前画布宽度最接近的标语，避免切换时主页上下跳动
    const curW = canvas.getBoundingClientRect().width;
    const probe = document.createElement("canvas").getContext("2d");
    let best = list[0];
    let bestDiff = Infinity;
    if (probe) {
      probe.font = `${FONT_WEIGHT} ${FONT_SIZE}px ${FONT_FAMILY}`;
      for (const p of list) {
        const diff = Math.abs(probe.measureText(p).width + PADDING * 2 - curW);
        if (diff < bestDiff) { bestDiff = diff; best = p; }
      }
    }
    text = best;
    build(true);
    burst();
    start();
  });

  /** 自动展示状态：idle（字形完整）/ scattered（已散开） */
  let autoPhase: "idle" | "scattered" = "idle";
  /** 下一次状态切换的时间戳 */
  let nextBurstAt = 0;

  const ctx = canvas.getContext("2d", { alpha: true, desynchronized: true });
  if (!ctx) return;

  /** 逻辑尺寸（CSS 像素） */
  let W = 0;
  let H = 0;

  let dots: Dot[] = [];

  let raf = 0;
  let running = false;
  let last = 0;
  let frameInterval = 1000 / ACTIVE_FPS;

  const pointer = {
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    inside: false,
    seen: false,
    lastMove: 0,
  };

  /* ---------- 采样：把文字变成点 ---------- */

  /**
   * 重建点阵。
   * @param keepPositions true 时保留现有点的位置与速度，
   *        新字形下多出来的点从屏幕外飞入，少的点向外飞走。
   */
  const build = (keepPositions = false) => {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const font = `${FONT_WEIGHT} ${FONT_SIZE}px ${FONT_FAMILY}`;
    const lineHeight = Math.round(FONT_SIZE * LINE_HEIGHT);

    // 1) 离屏测量文字宽度
    const probe = document.createElement("canvas");
    const pctx = probe.getContext("2d");
    if (!pctx) return;
    pctx.font = font;
    const textWidth = Math.ceil(pctx.measureText(text).width);

    // 逻辑尺寸 = 文字尺寸 + 四周余量
    W = textWidth + PADDING * 2;
    H = lineHeight + PADDING * 2;

    canvas.width = Math.max(1, Math.round(W * dpr));
    canvas.height = Math.max(1, Math.round(H * dpr));
    canvas.style.width = `${W}px`;
    canvas.style.height = `${H}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // 2) 在离屏画布上以 1:1 逻辑像素绘制文字，再逐像素读取
    probe.width = W;
    probe.height = H;
    const mctx = probe.getContext("2d");
    if (!mctx) return;
    mctx.clearRect(0, 0, W, H);
    mctx.font = font;
    mctx.textBaseline = "middle";
    mctx.fillStyle = "#ffffff";
    mctx.fillText(text, PADDING, H / 2);

    const img = mctx.getImageData(0, 0, W, H).data;

    // 旧点快照（keepPositions 时用来继承位置）
    const prevDots = keepPositions ? dots.slice() : [];

    // 3) 按 SAMPLE_STEP 网格采样
    dots = [];
    for (let y = PADDING; y < H - PADDING; y += SAMPLE_STEP) {
      for (let x = PADDING; x < W - PADDING; x += SAMPLE_STEP) {
        const px = Math.round(x);
        const py = Math.round(y);
        if (px < 0 || px >= W || py < 0 || py >= H) continue;
        const alpha = img[(py * W + px) * 4 + 3];
        if (alpha >= ALPHA_THRESHOLD) {
          if (keepPositions && prevDots.length) {
            // 从旧点里取一个作为出发位置（按索引循环取，
            // 这样新点会从原来那些点的位置飞过来，形成连续感）
            const src = prevDots[dots.length % prevDots.length];
            const dx = src.bx + src.dx - x;
            const dy = src.by + src.dy - y;
            dots.push({
              bx: x,
              by: y,
              dx,
              dy,
              vx: src.vx * 0.4,
              vy: src.vy * 0.4,
            });
          } else {
            dots.push({ bx: x, by: y, dx: 0, dy: 0, vx: 0, vy: 0 });
          }
        }
      }
    }

    draw();
  };

  /* ---------- 指针 → 画布坐标 ---------- */

  const syncPointer = (e: MouseEvent) => {
    const rect = canvas.getBoundingClientRect();
    const nx = e.clientX - rect.left;
    const ny = e.clientY - rect.top;
    // 允许指针在画布外一点也能影响（PADDING 区域）
    if (nx < -80 || ny < -80 || nx > rect.width + 80 || ny > rect.height + 80) {
      pointer.inside = false;
      return;
    }
    if (!pointer.seen) {
      pointer.seen = true;
      pointer.x = nx;
      pointer.y = ny;
      pointer.inside = true;
      return;
    }
    pointer.vx = nx - pointer.x;
    pointer.vy = ny - pointer.y;
    pointer.x = nx;
    pointer.y = ny;
    pointer.inside = true;
    pointer.lastMove = performance.now();
  };

  /* ---------- 物理 ---------- */

  const decayPointer = (dt: number) => {
    const f = Math.pow(0.84, dt / 16.67);
    pointer.vx *= f;
    pointer.vy *= f;
    if (Math.abs(pointer.vx) < 0.02) pointer.vx = 0;
    if (Math.abs(pointer.vy) < 0.02) pointer.vy = 0;
  };

  /* ---------- 自动散开 / 重组 ---------- */

  /**
   * 散开：给每个点一个向外的初速，
   * 方向 = 从字形中心指向该点，再加一点随机抖动。
   */
  const burst = () => {
    if (!dots.length) return;
    // 字形中心
    let cx = 0;
    let cy = 0;
    for (const d of dots) {
      cx += d.bx;
      cy += d.by;
    }
    cx /= dots.length;
    cy /= dots.length;

    for (const d of dots) {
      const ox = d.bx - cx;
      const oy = d.by - cy;
      const dist = Math.hypot(ox, oy) || 1;
      // 径向分量 + 随机偏离，让散开形状不那么规则
      const nx = ox / dist + (Math.random() - 0.5) * 0.9;
      const ny = oy / dist + (Math.random() - 0.5) * 0.9;
      const len = Math.hypot(nx, ny) || 1;
      const power = 0.45 + Math.random() * 0.55;
      d.vx += (nx / len) * BURST_SPEED * power;
      d.vy += (ny / len) * BURST_SPEED * power;
      // 给一个初始位移让它立刻看得出被吹散
      d.dx += (nx / len) * BURST_RADIUS * 0.18 * power;
      d.dy += (ny / len) * BURST_RADIUS * 0.18 * power;
    }
  };

  /**
   * 重组：切换到下一句，重建字形，
   * 并让现有点保持当前位置飞向新位置。
   */
  const regroup = () => {
    /*
     * 不再轮换文案：不同句子宽度不同，重建 canvas 会改变它的宽高，
     * 进而把整个 .mori-home-inner 撑动，主页会上下“跳一下”。
     * 只做原位重组，文案保持不变。
     */
    build(true);
  };

  const step = (dt: number): boolean => {
    const dtScale = Math.min(2, dt / 16.67);
    let alive = false;
    const now = performance.now();
    const speed = Math.hypot(pointer.vx, pointer.vy);
    const pushing = pointer.inside && now - pointer.lastMove < MOVE_GRACE_MS;

    /*
     * 自动散开 / 重组已关闭：标题只响应鼠标，不再自律轮播文案。
     * 相关状态变量保留但不再推进，避免改动过多既有结构。
     */
    void autoPhase;
    void nextBurstAt;

    // --- 推力 ---
    if (pushing) {
      const R2 = INFLUENCE_RADIUS * INFLUENCE_RADIUS;
      const speedNorm = Math.min(1, speed / VELOCITY_SCALE);
      const force = (BASE_PUSH + speedNorm * FORCE_GAIN) * dtScale;
      const mdx = speed > 0.001 ? pointer.vx / speed : 0;
      const mdy = speed > 0.001 ? pointer.vy / speed : 0;

      for (const d of dots) {
        const ox = d.bx + d.dx - pointer.x;
        const oy = d.by + d.dy - pointer.y;
        const dist2 = ox * ox + oy * oy;
        if (dist2 > R2) continue;

        const dist = Math.sqrt(dist2) || 0.001;
        const falloff = 1 - dist / INFLUENCE_RADIUS;
        const strength = falloff * falloff * force;

        // 80% 径向推开 + 20% 顺向牵引
        const nx = ox / dist;
        const ny = oy / dist;
        d.vx += (nx * 0.8 + mdx * 0.2) * strength;
        d.vy += (ny * 0.8 + mdy * 0.2) * strength;
      }
    }

    // --- 弹簧回弹 + 阻尼 ---
    const k = SPRING_K * dtScale;
    const damp = Math.pow(DAMPING, dtScale);

    for (const d of dots) {
      if (d.vx === 0 && d.vy === 0 && d.dx === 0 && d.dy === 0) continue;

      d.vx -= k * d.dx;
      d.vy -= k * d.dy;
      d.vx *= damp;
      d.vy *= damp;

      if (d.vx > MAX_SPEED) d.vx = MAX_SPEED;
      else if (d.vx < -MAX_SPEED) d.vx = -MAX_SPEED;
      if (d.vy > MAX_SPEED) d.vy = MAX_SPEED;
      else if (d.vy < -MAX_SPEED) d.vy = -MAX_SPEED;

      d.dx += d.vx;
      d.dy += d.vy;

      const off = Math.hypot(d.dx, d.dy);
      if (off > MAX_DISPLACEMENT) {
        const s = MAX_DISPLACEMENT / off;
        d.dx *= s;
        d.dy *= s;
        d.vx *= 0.4;
        d.vy *= 0.4;
      }

      if (
        Math.abs(d.vx) < REST_SPEED &&
        Math.abs(d.vy) < REST_SPEED &&
        Math.abs(d.dx) < REST_OFFSET &&
        Math.abs(d.dy) < REST_OFFSET
      ) {
        d.dx = 0;
        d.dy = 0;
        d.vx = 0;
        d.vy = 0;
      } else {
        alive = true;
      }
    }

    decayPointer(dt);
    return alive || pushing;
  };

  /* ---------- 绘制 ---------- */

  /*
   * 绘制：每帧重建，但只在有点被推开时才走这条路。
   *
   * 为什么不用「静态层 + 局部擦除」：
   * 点被推开后原位需要留白，用 clearRect 挖洞会把静态层破坏，
   * 补回的组合逻辑容易出 bug。直接重建最简单且开销可控（点数不多）。
   */
  const draw = () => {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    let hasActive = false;
    for (const d of dots) {
      if (d.dx !== 0 || d.dy !== 0) {
        hasActive = true;
        break;
      }
    }

    // 先画所有静止点
    ctx.fillStyle = DOT_COLOR;
    for (const d of dots) {
      if (hasActive && (d.dx !== 0 || d.dy !== 0)) continue; // 有位移的点稍后画
      ctx.beginPath();
      ctx.arc(d.bx, d.by, DOT_RADIUS, 0, Math.PI * 2);
      ctx.fill();
    }

    // 再画被推开的点（新位置 + 浅蓝色）
    if (hasActive) {
      ctx.fillStyle = DOT_COLOR_ACTIVE;
      for (const d of dots) {
        if (d.dx === 0 && d.dy === 0) continue;
        ctx.beginPath();
        ctx.arc(d.bx + d.dx, d.by + d.dy, DOT_RADIUS, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  };

  /* ---------- 主循环 ---------- */

  const frame = (now: number) => {
    // 被 pause / 停帧后立即退出，不再重排（否则切页会漏循环、rAF 越积越多）
    if (!running) return;
    if (!last) last = now;
    const elapsed = now - last;

    let continueLoop = true;
    if (elapsed >= frameInterval) {
      const dt = Math.min(50, elapsed);
      last = now;
      const alive = step(dt);
      /*
       * 静止即停帧：与 dotgrid 同理。标题点阵只响应鼠标，不动时没有任何
       * 物理活动，却仍以 IDLE_FPS 一直 requestAnimationFrame 空转。
       * 静态字形已在 build() 里画好，画完最后一眼就停，等 mousemove 再恢复。
       */
      draw();
      if (alive) {
        frameInterval = 1000 / ACTIVE_FPS;
      } else {
        continueLoop = false;
      }
    }

    if (continueLoop) {
      raf = requestAnimationFrame(frame);
    } else {
      running = false;
      raf = 0;
    }
  };

  const start = () => {
    if (running) return;
    running = true;
    last = 0;
    raf = requestAnimationFrame(frame);
  };

  /* ---------- 事件 ---------- */

  const onMove = (e: MouseEvent) => {
    syncPointer(e);
    start();
  };
  const onLeave = () => {
    pointer.inside = false;
  };

  let resizeRaf = 0;
  /**
   * 尺寸变化重建。
   *
   * build() 会改 canvas.style.height，而 observer 观察的正是同一个 canvas；
   * 若不比较尺寸就重建，会形成“重建→改高度→再触发”的抖动循环。
   * 这里记下上次的宽度，只有宽度真变化才重建（高度由文字决定，不需要处理）。
   */
  let lastObservedWidth = 0;
  const observer = new ResizeObserver((entries) => {
    const w = entries[0]?.contentRect.width ?? 0;
    /*
     * 隐藏时宽度会变 0：直接跳过，且不记录 0。
     * 这样重新显示回到原宽度时尺寸没变，不会多重建一次。
     */
    if (w < 1) return;
    if (Math.abs(w - lastObservedWidth) < 0.5) return;
    lastObservedWidth = w;
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      build();
      start();
    });
  });

  /* ---------- 启动 ---------- */

  const boot = () => {
    build();
    start();
  };

  // 等字体就绪再采样，避免 fallback 字体导致点的形状不对
  if (document.fonts && document.fonts.status !== "loaded") {
    document.fonts.ready.then(boot).catch(boot);
  } else {
    boot();
  }

  window.addEventListener("mousemove", onMove, { passive: true });
  window.addEventListener("blur", onLeave);
  // 同 dotgrid：观察宿主元素，窗口尺寸变化时才能触发重建
  observer.observe(canvas.parentElement ?? canvas);

  /* ---------- 清理 ---------- */

  /* 暂停/恢复：切到画布后标题不可见，停止空转的 rAF */
  (canvas as HTMLCanvasElement & { __pause?: () => void; __resume?: () => void }).__pause = () => {
    running = false;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  };
  (canvas as HTMLCanvasElement & { __pause?: () => void; __resume?: () => void }).__resume = () => {
    if (!running) start();
  };

  (canvas as HTMLCanvasElement & { __dispose?: () => void }).__dispose = () => {
    running = false;
    if (raf) cancelAnimationFrame(raf);
    if (resizeRaf) cancelAnimationFrame(resizeRaf);
    raf = 0;
    resizeRaf = 0;
    observer.disconnect();
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("blur", onLeave);
  };
}

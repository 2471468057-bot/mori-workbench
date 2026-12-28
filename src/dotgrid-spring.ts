/**
 * dotgrid-spring.ts — 弹簧果冻点阵背景
 *
 * 参考 React Bits DotGrid 的物理手感：鼠标划过时，影响半径内的点被推开 / 牵引，
 * 每个点带独立速度与位移，靠弹簧刚度 + 阻尼回弹，松手后平滑归位。
 *
 * 手感的关键在"量级"：点间距只有 10px，所以推力必须能让位移达到 4~9px
 * 才看得见。之前版本位移不到 1px，等于没有效果。
 *
 * 渲染方式：
 *   静止的全部点预渲染进 staticLayer，每帧 drawImage 一次；
 *   只有被推动的点需要逐帧处理 —— 先 clearRect 擦掉它在原位的像，
 *   再画到位移后的位置，否则会出现"原位+新位"的双重影。
 */

/* ==================== 可调常量 ==================== */

/** 点阵间距（px）。加大后点阵不密，也能大幅减少点数。 */
const DOT_GAP = 23;
/** 点的基准半径（px）。 */
const DOT_R = 1.5;
/** 静止点颜色：白色低透明度叠在近黑底上，呈现深蓝灰。 */
const DOT_COLOR = "rgba(255, 255, 255, 0.10)";

/**
 * 跟随鼠标的点用海浪那版的调色板：
 * 浅天蓝 / 中蓝 / 青蓝 / 紫蓝 / 近白。
 * 只有被推动的点才取色，静止点保持 DOT_COLOR。
 */
const PALETTE: [number, number, number][] = [
  [120, 190, 255],
  [86, 160, 255],
  [86, 226, 226],
  [150, 128, 255],
  [232, 240, 255],
];
/** 位移接近 0 时的不透明度。 */
const MIN_ACTIVE_ALPHA = 0.22;
/** 位移最大时的不透明度。 */
const ACTIVE_ALPHA = 0.92;
/** 点被推开时的最小缩放（1 = 不缩放）。 */
const SCALE_MIN = 0.82;

/** 鼠标影响半径（px）。 */
const INFLUENCE_RADIUS = 72;
/** 最大位移（px）。约等于一个点间距，保证看得见但不夸张。 */
const MAX_DISPLACEMENT = 9;

/** 基础推力：只要鼠标在半径内移动过，按距离产生这个量级的推开力。 */
const BASE_PUSH = 1.35;
/** 速度增量推力：鼠标越快推得越狠。 */
const FORCE_GAIN = 7.5;
/** 鼠标速度归一尺度（px/事件）。越小越敏感。 */
const VELOCITY_SCALE = 9;
/** 推力方向：1 = 纯径向推开，0 = 纯顺向牵引。 */
const RADIAL_WEIGHT = 0.72;
/** 鼠标停止后多久内仍算"正在移动"（毫秒）。超过就只剩回弹。 */
const MOVE_GRACE_MS = 110;

/** 弹簧刚度：越大回弹越快。0.02 ~ 0.06 比较柔和。 */
const SPRING_K = 0.035;
/** 阻尼：越接近 1 晃动越久。0.86 ~ 0.93。 */
const DAMPING = 0.9;
/** 单帧速度上限（px），防止数值爆炸。 */
const MAX_SPEED = 8;

/** 活动帧率 / 待机帧率。 */
const ACTIVE_FPS = 60;
const IDLE_FPS = 20;
/** 判定点已静止的位移阈值（px）。 */
const REST_OFFSET = 0.05;
/** 判定点已静止的速度阈值（px/帧）。 */
const REST_SPEED = 0.02;

/* ==================== 实现 ==================== */

interface Dot {
  bx: number;
  by: number;
  dx: number;
  dy: number;
  vx: number;
  vy: number;
}

/* ==================== 点击涟漪（可选，画布页启用） ==================== */

/** 涟漪最大半径（px） */
const RIPPLE_MAX_R = 130;
/** 涟漪扩散速度（px / 帧，按 16.67ms 归一） */
const RIPPLE_SPEED = 5;
/** 涟漪波带宽度（px）：只有离波前这个范围内的点被推动 */
const RIPPLE_BAND = 18;
/** 涟漪对点的推力强度 */
const RIPPLE_FORCE = 12;
/** 涟漪一圈最多存在时间（ms），超时销毁 */
const RIPPLE_TTL = 620;

interface Ripple {
  x: number;
  y: number;
  r: number;
  born: number;
}

export function initDotGrid(
  canvas: HTMLCanvasElement,
  options: {
    ripple?: boolean;
    idleFps?: number;
    /**
     * 画布视图传入：点阵当作「世界网格」，随相机缩放/平移。
     * 主页不传，保持固定的屏幕点阵。
     */
    worldCamera?: () => { x: number; y: number; scale: number };
  } = {},
): void {
  const ctx = canvas.getContext("2d", { alpha: true, desynchronized: true });
  if (!ctx) return;
  const rippleEnabled = options.ripple === true;
  /*
   * 画布视图里的背景点阵不需要和首页一样活跃：
   * 那里用户注意力在卡片上，20fps → 更低可显著省 CPU。
   * 首页不传这个选项，保持原样。
   */
  const idleFps = Math.max(5, options.idleFps ?? IDLE_FPS);
  const ripples: Ripple[] = [];

  let W = 0;
  let H = 0;
  /** 设备像素比：缓冲区按它放大，绘制坐标仍用 CSS 像素 */
  let dpr = 1;
  let cols = 0;
  let rows = 0;
  let dots: Dot[] = [];
  /*
   * 点阵的实际网格参数（画布模式下随相机缩放/平移变化）。
   *
   * 关键：step() 里把鼠标坐标换算成点索引时**必须**用这三个值，
   * 不能用常量 DOT_GAP —— 画布缩放后真实间距是 DOT_GAP*scale，
   * 用 DOT_GAP 算索引会错位，越往右偏得越多（右侧动画错乱的根因）。
   */
  let gapPx = DOT_GAP;
  let offX = DOT_GAP / 2;
  let offY = DOT_GAP / 2;
  /** 静止点阵预渲染层 */
  let staticLayer: HTMLCanvasElement | null = null;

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

  /* ---------- 绘制（必须在 build 之前定义，build 末尾会调用它） ---------- */

  const draw = () => {
    ctx.clearRect(0, 0, W, H);
    // 静态层与画布缓冲区同为 dpr 尺寸，但绘制上下文已 scale(dpr)，
    // 所以要按 CSS 像素尺寸绘制，避免放大一倍
    if (staticLayer) ctx.drawImage(staticLayer, 0, 0, W, H);

    for (let i = 0; i < dots.length; i++) {
      const d = dots[i];
      if (d.dx === 0 && d.dy === 0) continue;

      // 先擦掉原位那个点（否则静态层留下的原位点 + 新位点 = 双重影）
      ctx.clearRect(d.bx - 2, d.by - 2, 4, 4);

      // t = 推开程度，0 到 1
      const t = Math.min(1, Math.hypot(d.dx, d.dy) / MAX_DISPLACEMENT);
      const radius = DOT_R * (1 - (1 - SCALE_MIN) * t);

      /*
       * 取色：与海浪版同一个思路 —— 位置驱动，但在画布内循环多轮，
       * 并叠加「到鼠标的径向距离」，这样鼠标周围那一小片区域里就能看到
       * 完整的 蓝 → 青 → 紫 → 白 过渡，而不是整片同一个色。
       */
      const nx2 = d.bx / W;
      const px2 = d.by / H;
      let radial = 0;
      if (pointer.inside) {
        const rdx = d.bx - pointer.x;
        const rdy = d.by - pointer.y;
        radial = Math.min(1.4, Math.hypot(rdx, rdy) / INFLUENCE_RADIUS);
      }
      const hueT = (nx2 * 2.6 + px2 * 1.4 + radial * 1.8 + t * 0.4) % 1;
      const pal = Math.min(
        PALETTE.length - 1,
        Math.max(0, Math.floor(hueT * PALETTE.length))
      );
      const col = PALETTE[pal];
      const alpha = MIN_ACTIVE_ALPHA + (ACTIVE_ALPHA - MIN_ACTIVE_ALPHA) * t;
      ctx.fillStyle = `rgba(${col[0]}, ${col[1]}, ${col[2]}, ${alpha.toFixed(2)})`;

      ctx.beginPath();
      ctx.arc(d.bx + d.dx, d.by + d.dy, radius, 0, Math.PI * 2);
      ctx.fill();
    }

    // 涟漪光圈：随波前扩散的一圈淡蓝描边，越外圈越淡
    if (rippleEnabled) {
      for (const rp of ripples) {
        const t = rp.r / RIPPLE_MAX_R;
        // 起始最亮，随扩散衰减
        const alpha = Math.max(0, 0.75 * (1 - t) * (1 - t) + 0.12);
        if (alpha <= 0.01) continue;
        // 双层描边：内层亮白，外层蓝紫扩散
        ctx.strokeStyle = `rgba(220, 240, 255, ${alpha.toFixed(3)})`;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(rp.x, rp.y, rp.r, 0, Math.PI * 2);
        ctx.stroke();

        ctx.strokeStyle = `rgba(120, 170, 255, ${(alpha * 0.55).toFixed(3)})`;
        ctx.lineWidth = 6;
        ctx.beginPath();
        ctx.arc(rp.x, rp.y, rp.r, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
  };

  /* ---------- 构建 ---------- */

  const build = (force = false) => {
    const host = canvas.parentElement || document.getElementById("mori-home") || canvas;
    /*
     * 尺寸以**父容器的布局尺寸**为准（clientWidth/Height 不含滚动条、不受 transform 影响），
     * getBoundingClientRect 在 transform 缩放下会返回缩放后的值 ——
     * 画布 viewport 在相机动画/侧栏展开时可能带过渡变换，用 rect 会量出偏小的尺寸，
     * 于是 canvas 被钉在小尺寸、看起来"背景只铺了一小块"（用户截图的现象）。
     * 两者取较大值兜底，确保铺满。
     */
    const rect = host.getBoundingClientRect();
    const w = Math.max(host.clientWidth || 0, rect.width || 0);
    const h = Math.max(host.clientHeight || 0, rect.height || 0);
    /*
     * 隐藏时（display:none 或宽高为 0）直接跳过：
     * 否则会被 Math.max(1, 0) 压成 1x1，把点阵清空；
     * 重新显示时再从 1x1 重建到实际尺寸，就是“闪一下”。
     */
    if (w < 1 || h < 1) return;
    const nw = Math.max(1, Math.floor(w));
    const nh = Math.max(1, Math.floor(h));
    if (!force && nw === W && nh === H && dots.length) return;
    W = nw;
    H = nh;

    /*
     * 缓冲区按 devicePixelRatio 放大，并显式锁定 CSS 显示尺寸。
     *
     * 关键：绘制坐标一律用 CSS 像素（通过 ctx.scale(dpr,dpr)），
     * 鼠标坐标也用 CSS 像素（getBoundingClientRect），
     * 二者单位一致 → 点击位置与涟漪位置严格对应。
     *
     * 之前的问题：缓冲区宽度与 CSS 显示宽度不一致（例如 1229 vs 1410），
     * canvas 被拉伸显示，导致鼠标位置与绘制位置差一个比例系数。
     */
    dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    /*
     * CSS 尺寸交给样式表（.canvas-bg-dotgrid { width:100%; height:100% }），
     * **不写 inline px**：一旦某次量到偏小的值写成内联，canvas 就被钉死在小尺寸，
     * ResizeObserver 只看父元素尺寸变化、不会因为 canvas 自身被钉住而重新触发，
     * 结果背景永远只铺一块（用户反馈的 bug）。
     * 清掉可能残留的内联尺寸，让 layout 自己拉满。
     */
    if (canvas.style.width) canvas.style.width = "";
    if (canvas.style.height) canvas.style.height = "";
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    /*
     * 点阵间距与偏移：
     *   · 主页（不传 worldCamera）：固定屏幕网格，gap = DOT_GAP，点落在半格处。
     *   · 画布（传 worldCamera）：按相机缩放 gap = DOT_GAP*scale，并按相机平移取模做偏移，
     *     缩放/拖动时点阵会跟着动；缩放很小时 gap 自动放大，把点数封顶防止爆炸。
     */
    const cam = options.worldCamera?.();
    gapPx = DOT_GAP;
    offX = DOT_GAP / 2;
    offY = DOT_GAP / 2;
    if (cam) {
      const target = DOT_GAP * cam.scale;
      const MAX_DOTS = 12000;
      const minGap = Math.sqrt((W * H) / MAX_DOTS);
      gapPx = Math.max(target, minGap);
      offX = ((cam.x % gapPx) + gapPx) % gapPx;
      offY = ((cam.y % gapPx) + gapPx) % gapPx;
    }
    cols = Math.ceil((W - offX) / gapPx) + 1;
    rows = Math.ceil((H - offY) / gapPx) + 1;
    dots = new Array(cols * rows);
    let i = 0;
    for (let r = 0; r < rows; r++) {
      const by = offY + r * gapPx;
      for (let c = 0; c < cols; c++) {
        dots[i++] = { bx: offX + c * gapPx, by, dx: 0, dy: 0, vx: 0, vy: 0 };
      }
    }

    const layer = document.createElement("canvas");
    layer.width = canvas.width;
    layer.height = canvas.height;
    const lctx = layer.getContext("2d");
    if (lctx) {
      lctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      lctx.fillStyle = DOT_COLOR;
      for (let k = 0; k < dots.length; k++) {
        const d = dots[k];
        lctx.beginPath();
        lctx.arc(d.bx, d.by, DOT_R, 0, Math.PI * 2);
        lctx.fill();
      }
      staticLayer = layer;
    }

    // 立即画出静态点阵，否则主循环在无物理活动时不会调用 draw()
    draw();
  };

  /* ---------- 物理 ---------- */

  const decayPointer = (dt: number) => {
    const f = Math.pow(0.82, dt / 16.67);
    pointer.vx *= f;
    pointer.vy *= f;
    if (Math.abs(pointer.vx) < 0.02) pointer.vx = 0;
    if (Math.abs(pointer.vy) < 0.02) pointer.vy = 0;
  };

  const step = (dt: number): boolean => {
    const dtScale = Math.min(2, dt / 16.67);
    let alive = false;
    const now = performance.now();
    const speed = Math.hypot(pointer.vx, pointer.vy);
    /** 鼠标刚移动过才算"正在拨动"，停了就只剩回弹 */
    const pushing = pointer.inside && now - pointer.lastMove < MOVE_GRACE_MS;

    if (pushing) {
      const R2 = INFLUENCE_RADIUS * INFLUENCE_RADIUS;
      // 关键：用实际网格参数换算索引，而不是 DOT_GAP（画布缩放后会错位）
      const c0 = Math.max(0, Math.floor((pointer.x - INFLUENCE_RADIUS - offX) / gapPx));
      const c1 = Math.min(cols - 1, Math.ceil((pointer.x + INFLUENCE_RADIUS - offX) / gapPx));
      const r0 = Math.max(0, Math.floor((pointer.y - INFLUENCE_RADIUS - offY) / gapPx));
      const r1 = Math.min(rows - 1, Math.ceil((pointer.y + INFLUENCE_RADIUS - offY) / gapPx));

      const speedNorm = Math.min(1, speed / VELOCITY_SCALE);
      // 基础推力（按距离）+ 速度增量
      const force = BASE_PUSH + speedNorm * FORCE_GAIN;

      // 运动方向（顺向牵引用）
      const mdx = speed > 0.001 ? pointer.vx / speed : 0;
      const mdy = speed > 0.001 ? pointer.vy / speed : 0;

      for (let r = r0; r <= r1; r++) {
        const rowBase = r * cols;
        for (let c = c0; c <= c1; c++) {
          const d = dots[rowBase + c];
          const ox = d.bx + d.dx - pointer.x;
          const oy = d.by + d.dy - pointer.y;
          const dist2 = ox * ox + oy * oy;
          if (dist2 > R2) continue;

          const dist = Math.sqrt(dist2) || 0.001;
          const falloff = 1 - dist / INFLUENCE_RADIUS;
          const strength = falloff * falloff * force * dtScale;

          const nx = ox / dist;
          const ny = oy / dist;

          d.vx += (nx * RADIAL_WEIGHT + mdx * (1 - RADIAL_WEIGHT)) * strength;
          d.vy += (ny * RADIAL_WEIGHT + mdy * (1 - RADIAL_WEIGHT)) * strength;
        }
      }
    }

    // 弹簧回弹 + 阻尼
    const k = SPRING_K * dtScale;
    const damp = Math.pow(DAMPING, dtScale);

    for (let i = 0; i < dots.length; i++) {
      const d = dots[i];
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

    // 点击涟漪：每圈冲击波经过的点被向外推开，并随波前扩散
    if (rippleEnabled && ripples.length) {
      for (let ri = ripples.length - 1; ri >= 0; ri--) {
        const rp = ripples[ri];
        rp.r += RIPPLE_SPEED * dtScale;
        if (rp.r > RIPPLE_MAX_R || now - rp.born > RIPPLE_TTL) {
          ripples.splice(ri, 1);
          continue;
        }
        const inner = rp.r - RIPPLE_BAND;
        const outer = rp.r + RIPPLE_BAND;
        if (outer < 0) continue;
        const c0 = Math.max(0, Math.floor((rp.x - outer - offX) / gapPx));
        const c1 = Math.min(cols - 1, Math.ceil((rp.x + outer - offX) / gapPx));
        const r0 = Math.max(0, Math.floor((rp.y - outer - offY) / gapPx));
        const r1 = Math.min(rows - 1, Math.ceil((rp.y + outer - offY) / gapPx));
        for (let r = r0; r <= r1; r++) {
          const rowBase = r * cols;
          for (let c = c0; c <= c1; c++) {
            const d = dots[rowBase + c];
            const ox = d.bx - rp.x;
            const oy = d.by - rp.y;
            const dist = Math.hypot(ox, oy) || 0.001;
            if (dist < inner || dist > outer) continue;
            // 波带中心最强，边缘渐弱
            const band = 1 - Math.abs(dist - rp.r) / RIPPLE_BAND;
            const strength = band * RIPPLE_FORCE * dtScale;
            d.vx += (ox / dist) * strength;
            d.vy += (oy / dist) * strength;
          }
        }
        alive = true;
      }
    }

    decayPointer(dt);
    return alive || pushing || (rippleEnabled && ripples.length > 0);
  };

  /* ---------- 主循环 ---------- */

  const frame = (now: number) => {
    // 被 pause 后立即退出（切页/隐藏时不再空转）
    if (!running) return;
    if (!last) last = now;
    const elapsed = now - last;

    if (elapsed >= frameInterval) {
      const dt = Math.min(50, elapsed);
      last = now;
      const alive = step(dt);
      // 有物理活动才重绘；静止时静态层已经画好，不重绘省 GPU
      if (alive) draw();
      frameInterval = 1000 / (alive ? ACTIVE_FPS : idleFps);
    }

    /*
     * 持续运行（不再静止停帧）。
     * 之前静止后停帧，鼠标移进来要等下一次唤醒才动，表现为「有时不触发、顿一下」。
     * 现在一直挂着 rAF：静止时 step 只是快速空转（不重绘），开销很低；点数已由
     * GAP=23 大幅减少，整体依然轻。鼠标一移动当帧就能推开。
     */
    raf = requestAnimationFrame(frame);
  };

  const start = () => {
    if (running) return;
    running = true;
    last = 0;
    raf = requestAnimationFrame(frame);
  };

  /* ---------- 交互：只有 mousemove ---------- */

  const onMove = (event: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    const nx = event.clientX - rect.left;
    const ny = event.clientY - rect.top;
    if (nx < 0 || ny < 0 || nx > rect.width || ny > rect.height) {
      pointer.inside = false;
      return;
    }

    if (!pointer.seen) {
      pointer.seen = true;
      pointer.x = nx;
      pointer.y = ny;
      pointer.inside = true;
      pointer.lastMove = performance.now();
      frameInterval = 0; // 下一帧立即 step
      start();
      return;
    }

    pointer.vx = nx - pointer.x;
    pointer.vy = ny - pointer.y;
    pointer.x = nx;
    pointer.y = ny;
    pointer.inside = true;
    pointer.lastMove = performance.now();

    // 鼠标一动就立刻满帧 step，避免闲置低帧率下「移动了却要等一阵才动」
    frameInterval = 0;
    start();
  };

  const onLeave = () => {
    pointer.inside = false;
  };

  /** 点击生成一圈涟漪冲击波 */
  const onClick = (event: MouseEvent) => {
    if (!rippleEnabled || ripples.length >= 4) return;
    const rect = canvas.getBoundingClientRect();
    const nx = event.clientX - rect.left;
    const ny = event.clientY - rect.top;
    if (nx < 0 || ny < 0 || nx > rect.width || ny > rect.height) return;
    ripples.push({ x: nx, y: ny, r: 5, born: performance.now() });
    start();
  };

  /* ---------- 尺寸变化 ---------- */

  let resizeRaf = 0;
  const observer = new ResizeObserver(() => {
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      /*
       * 用**父容器**尺寸判断（canvas 现在是 CSS 100%，自身 rect 受 layout 影响），
       * 隐藏时（display:none）跳过，避免刚被隐藏就重建出 1x1。
       * 尺寸变了就 force 重建（跳过"尺寸没变"的短路）。
       */
      const host = canvas.parentElement ?? canvas;
      const r = host.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return;
      build(true);
      start();
    });
  });

  /* ---------- 启动 ---------- */

  build();
  start();
  /*
   * 首次可能量不到尺寸：initDotGrid 在画布刚挂载、布局还没完成时就被调用，
   * host 宽高还是 0 → build() 在 rect.width<1 处 return，canvas 完全没建，
   * 表现就是「背景不铺满，必须缩放一下才正常」（用户反复反馈）。
   *
   * ResizeObserver 只在**尺寸发生变化**时回调，如果初始化那一刻尺寸就已经是
   * 目标值（只是 canvas 没建），它不会补触发。所以这里补两次强制重建：
   *   · 下一帧（等布局完成）
   *   · 300ms 后（等过场动画/容器展开结束）
   */
  requestAnimationFrame(() => build(true));
  window.setTimeout(() => build(true), 300);

  window.addEventListener("pointermove", onMove, { passive: true });
  window.addEventListener("blur", onLeave);
  canvas.addEventListener("pointerdown", onClick);
  // 观察宿主元素而不是 canvas 自身：canvas 的像素尺寸是 build() 里显式写死的 px，
  // 窗口变大时 canvas 自身尺寸不会变，observe(canvas) 就不会触发重建（主页点阵因此露边）。
  observer.observe(canvas.parentElement ?? canvas);

  /* ---------- 清理 ---------- */

  /*
   * 暂停/恢复：画布视图下 canvas 已 display:none，
   * 继续跑 rAF 只是空算弹簧物理，白白吃 CPU。切回来再恢复。
   */
  (canvas as HTMLCanvasElement & { __pause?: () => void; __resume?: () => void }).__pause = () => {
    running = false;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  };
  (canvas as HTMLCanvasElement & { __pause?: () => void; __resume?: () => void }).__resume = () => {
    /*
     * 恢复时先 build() 再 start()：
     * 默认打开时本视图可能还是隐藏的（host 宽高为 0），初始化那次 build() 在
     * rect.width<1 处直接 return，点阵是空的。切回画布时这里只 start() 不 build()，
     * 于是点阵一直空着，直到用户缩放触发 __refresh 才出现（用户反馈"默认打开不铺满，缩放后就好了"）。
     * 现在恢复时 host 已可见、有真实尺寸，build() 会正确铺满。
     */
    build(true);
    if (!running) start();
  };

  /*
   * 相机变化（缩放/平移）时重建点阵网格：画布视图点阵是世界网格，
   * gap/偏移都依赖相机，所以必须 rebuild。用 80ms 节流，避免缩放动画
   * 每帧都重建（点数有上限，rebuild 有成本）。
   */
  /*
   * 用 -Infinity 而不是 0：页面刚加载时 performance.now() 可能还不到 80ms，
   * 若 lastRefresh=0，首次（相机从存档恢复后的）refresh 会被 80ms 节流吞掉，
   * 而之后相机不变 updateBgGrid 就一直 skip —— 点阵停留在默认相机的布局，
   * 表现为「默认打开背景没铺满，缩放一下才正常」。
   */
  let lastRefresh = -Infinity;
  (canvas as HTMLCanvasElement & { __refresh?: () => void }).__refresh = () => {
    const now = performance.now();
    if (now - lastRefresh < 80) return;
    lastRefresh = now;
    /*
     * 不再因为 !running 就直接 return：
     * 视图刚切回来时可能还没 start()，此时缩放触发的 refresh 被丢掉，
     * 点阵网格停留在旧相机参数（只画了一小块），要再缩放一次才刷新。
     * build() 本身对隐藏/0 尺寸有保护，这里安全。
     */
    build(true);
    start();
  };

  (canvas as HTMLCanvasElement & { __dispose?: () => void }).__dispose = () => {
    running = false;
    if (raf) cancelAnimationFrame(raf);
    if (resizeRaf) cancelAnimationFrame(resizeRaf);
    raf = 0;
    resizeRaf = 0;
    observer.disconnect();
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("blur", onLeave);
    canvas.removeEventListener("pointerdown", onClick);
  };
}


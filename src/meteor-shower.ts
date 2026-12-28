/**
 * meteor-shower.ts — 背景流星
 *
 * 在首页背景层上随机划过流星：
 *   · 从画布上方随机位置斜向右下飞行；
 *   · 带一条渐隐拖尾；
 *   · 数量少、频率低，纯粹点缀，不抢内容。
 *
 * 与点阵背景共存：两者各自一块 canvas，互不干扰。
 *
 * 性能：
 *   · 单 rAF；无流星在飞时降帧到极低；
 *   · 只在有流星时清屏重绘，空闲时完全不绘制；
 *   · 流星数量上限固定，不会无限增长。
 */

/* ==================== 可调常量 ==================== */

/** 同时存在的最大流星数。 */
const MAX_METEORS = 6;
/** 新流星出现的平均间隔（毫秒）。 */
const SPAWN_INTERVAL_MS = 1600;
/** 间隔随机抖动范围（毫秒）。 */
const SPAWN_JITTER_MS = 900;

/** 流星飞行速度（px/秒）。 */
const SPEED_MIN = 380;
const SPEED_MAX = 720;
/** 飞行方向（弧度）。约 25° 向下，与水平成角。 */
const ANGLE_MIN = Math.PI * 0.12;
const ANGLE_MAX = Math.PI * 0.22;

/** 拖尾长度（px）。 */
const TRAIL_MIN = 90;
const TRAIL_MAX = 200;
/** 流星头部半径（px）。 */
const HEAD_RADIUS = 1.5;
/** 线条宽度（px）。 */
const LINE_WIDTH = 1.4;

/** 流星颜色（头部偏白，尾部渐隐）。 */
const HEAD_COLOR = [236, 242, 255] as const;
const TAIL_COLOR = [150, 180, 255] as const;

/** 活动帧率 / 空闲帧率。 */
const ACTIVE_FPS = 24;
/** 空闲时几乎不跑（只是偶尔检查是否该生成）。 */
const IDLE_FPS = 8;

/* ==================== 实现 ==================== */

interface Meteor {
  /** 头部位置 */
  x: number;
  y: number;
  /** 速度分量 */
  vx: number;
  vy: number;
  /** 拖尾长度 */
  trail: number;
  /** 已飞行距离（用于透明度淡出） */
  travelled: number;
  /** 生命上限（飞行多远后消失） */
  life: number;
}

const rand = (min: number, max: number) => min + Math.random() * (max - min);

export function initMeteorShower(canvas: HTMLCanvasElement): void {
  const ctx = canvas.getContext("2d", { alpha: true, desynchronized: true });
  if (!ctx) return;

  let W = 0;
  let H = 0;
  let dpr = 1;

  const meteors: Meteor[] = [];
  let raf = 0;
  let running = false;
  let last = 0;
  let frameInterval = 1000 / IDLE_FPS;
  /** 下一次生成流星的时间 */
  let nextSpawnAt = 0;
  /** 停帧后到点为流星雨"叫醒"的定时器 */
  let wakeTimer = 0;

  const build = () => {
    const host = canvas.parentElement || document.getElementById("mori-home") || canvas;
    const rect = host.getBoundingClientRect();
    // 隐藏时不重建，避免恢复显示时整图重绘带来的闪烁
    if (rect.width < 1 || rect.height < 1) return;
    const nw = Math.max(1, Math.floor(rect.width));
    const nh = Math.max(1, Math.floor(rect.height));
    // 尺寸没变就不重建
    if (nw === W && nh === H) return;
    dpr = Math.min(2, window.devicePixelRatio || 1);
    W = nw;
    H = nh;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.width = `${W}px`;
    canvas.style.height = `${H}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };

  /** 生成一颗流星。起点在画布上方的横向随机位置。 */
  const spawn = () => {
    if (meteors.length >= MAX_METEORS) return;
    const angle = rand(ANGLE_MIN, ANGLE_MAX);
    const speed = rand(SPEED_MIN, SPEED_MAX);
    // 从顶部偏左或偏右进入，保证斜向右下飞过画面
    const x = rand(-W * 0.15, W * 0.92);
    const y = rand(-H * 0.25, H * 0.18);

    meteors.push({
      x,
      y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      trail: rand(TRAIL_MIN, TRAIL_MAX),
      travelled: 0,
      life: W * 1.25 + H * 0.6,
    });
  };

  const draw = () => {
    ctx.clearRect(0, 0, W, H);

    for (const m of meteors) {
      // 整体淡入淡出：刚出现和快消失时更淡
      const fadeIn = Math.min(1, m.travelled / 90);
      const fadeOut = Math.min(1, (m.life - m.travelled) / 240);
      const alpha = Math.max(0, Math.min(1, fadeIn * fadeOut));
      if (alpha <= 0.01) continue;

      const len = Math.hypot(m.vx, m.vy) || 1;
      const ux = m.vx / len;
      const uy = m.vy / len;
      // 拖尾末端
      const tx = m.x - ux * m.trail;
      const ty = m.y - uy * m.trail;

      const grad = ctx.createLinearGradient(tx, ty, m.x, m.y);
      grad.addColorStop(0, `rgba(${TAIL_COLOR[0]}, ${TAIL_COLOR[1]}, ${TAIL_COLOR[2]}, 0)`);
      grad.addColorStop(
        1,
        `rgba(${HEAD_COLOR[0]}, ${HEAD_COLOR[1]}, ${HEAD_COLOR[2]}, ${(alpha * 0.9).toFixed(3)})`
      );

      ctx.strokeStyle = grad;
      ctx.lineWidth = LINE_WIDTH;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.lineTo(m.x, m.y);
      ctx.stroke();

      // 头部小亮点
      ctx.fillStyle = `rgba(${HEAD_COLOR[0]}, ${HEAD_COLOR[1]}, ${HEAD_COLOR[2]}, ${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(m.x, m.y, HEAD_RADIUS, 0, Math.PI * 2);
      ctx.fill();
    }
  };

  const step = (dtMs: number, now: number): boolean => {
    const dt = dtMs / 1000;

    // 生成调度
    if (nextSpawnAt === 0) {
      nextSpawnAt = now + rand(SPAWN_INTERVAL_MS * 0.5, SPAWN_INTERVAL_MS);
    } else if (now >= nextSpawnAt) {
      spawn();
      nextSpawnAt = now + rand(SPAWN_INTERVAL_MS, SPAWN_INTERVAL_MS + SPAWN_JITTER_MS);
    }

    // 推进
    for (let i = meteors.length - 1; i >= 0; i--) {
      const m = meteors[i];
      const dx = m.vx * dt;
      const dy = m.vy * dt;
      m.x += dx;
      m.y += dy;
      m.travelled += Math.hypot(dx, dy);

      // 飞出画布或超出生命 → 移除
      if (m.x - m.trail > W + 40 || m.y - m.trail > H + 40 || m.travelled > m.life) {
        meteors.splice(i, 1);
      }
    }

    return meteors.length > 0;
  };

  const frame = (now: number) => {
    /*
     * 关键：被 pause / 停帧后立即退出，绝不再自己排下一帧。
     * 以前这里不检查 running，__pause() 通过 cancelAnimationFrame 取消时
     * 若正好卡在两次回调之间，取消的是已消费的 id → frame 仍会重新排队，
     * 每切一次页面就漏一个循环。多个循环叠加后 rAF 冲到 288fps，软件卡死。
     */
    if (!running) return;
    if (!last) last = now;
    const elapsed = now - last;

    let continueLoop = true;
    if (elapsed >= frameInterval) {
      const dt = Math.min(80, elapsed);
      last = now;
      const active = step(dt, now);
      draw();
      if (active) {
        frameInterval = 1000 / ACTIVE_FPS;
      } else {
        continueLoop = false;
      }
    }

    if (continueLoop) {
      raf = requestAnimationFrame(frame);
    } else {
      /* 场上没有流星：停帧省 CPU，到下一次生成时间自动唤醒 */
      running = false;
      raf = 0;
      const target = nextSpawnAt || performance.now() + SPAWN_INTERVAL_MS;
      const wait = Math.max(60, target - performance.now());
      wakeTimer = window.setTimeout(() => {
        wakeTimer = 0;
        start();
      }, wait);
    }
  };

  const start = () => {
    if (wakeTimer) {
      window.clearTimeout(wakeTimer);
      wakeTimer = 0;
    }
    if (running) return;
    running = true;
    last = 0;
    raf = requestAnimationFrame(frame);
  };

  /* ---- 尺寸变化 ---- */

  let resizeRaf = 0;
  const observer = new ResizeObserver(() => {
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      /* 隐藏时不要 start()，否则 pause 掉的循环会被 resize 重新拉起 */
      const r = canvas.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return;
      build();
      start();
    });
  });

  /* ---- 启动 ---- */

  build();
  start();

  window.addEventListener("blur", () => {
    // 失焦不停止：流星很轻，继续跑也不会卡；只降帧由 frame 内的 active 控制
  });

  observer.observe(canvas);

  /* ---- 清理 ---- */

  /* 暂停/恢复：切到画布后画布已不可见，停止空转的 rAF */
  (canvas as HTMLCanvasElement & { __pause?: () => void; __resume?: () => void }).__pause = () => {
    running = false;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    if (wakeTimer) {
      window.clearTimeout(wakeTimer);
      wakeTimer = 0;
    }
  };
  (canvas as HTMLCanvasElement & { __pause?: () => void; __resume?: () => void }).__resume = () => {
    if (!running) start();
  };

  (canvas as HTMLCanvasElement & { __dispose?: () => void }).__dispose = () => {
    running = false;
    if (raf) cancelAnimationFrame(raf);
    if (resizeRaf) cancelAnimationFrame(resizeRaf);
    if (wakeTimer) window.clearTimeout(wakeTimer);
    raf = 0;
    resizeRaf = 0;
    wakeTimer = 0;
    observer.disconnect();
  };
}

/**
 * typing-placeholder.ts — 输入框的随机打字占位效果
 *
 * 行为：
 *   · textarea 为空、未聚焦时，在它上方叠一层透明占位文字；
 *   · 随机选一句 → 逐字打出 → 停顿 → 逐字删除 → 换下一句，无限循环；
 *   · 末尾 "_" 以 500ms 节奏闪烁，跟随最新字符位置；
 *   · 用户 focus / 按键 / 输入内容时立即停止并隐藏，恢复原生空占位；
 *   · 失焦且仍为空时重新开始。
 *
 * 关键约束：
 *   · 只改占位层文本，绝不写入 textarea.value，也不触发 input 事件；
 *   · 单一 setTimeout 链，任何时刻最多一个待执行任务；
 *   · 启停都先清理旧任务，杜绝多实例叠加；
 *   · 不动 textarea 布局，占位层绝对定位覆盖其上。
 */

/* ==================== 可调常量 ==================== */

/** 候选文案。随机抽取，不固定顺序。末尾不加下划线，由光标负责。 */
const PHRASES = [
  "把常用流程写成一个专属 Skill",
  "把这几个文件整理成一份周报",
  "帮我看看这段代码哪里有问题",
  "从这些截图里提取要点做个总结",
  "起一个系列命名，要有一点科幻感",
  "把昨天的会议记录整理成待办清单",
];

/** 打字速度范围（毫秒/字），每个字随机取区间内的值。 */
const TYPE_MIN_MS = 35;
const TYPE_MAX_MS = 70;

/** 删除速度范围（毫秒/字）。 */
const ERASE_MIN_MS = 15;
const ERASE_MAX_MS = 30;

/** 一句打完后的停顿时长范围（毫秒）。 */
const HOLD_MIN_MS = 1200;
const HOLD_MAX_MS = 1800;

/** 删除完毕后、换下一句前的短暂空白（毫秒）。 */
const GAP_MS = 260;

/** 光标闪烁周期（毫秒，单次开关间隔）。 */
const CURSOR_BLINK_MS = 500;

/** 光标字符。 */
const CURSOR_CHAR = "_";

/* ==================== 实现 ==================== */

type Phase = "idle" | "typing" | "holding" | "erasing";

interface TypingController {
  dispose: () => void;
}

const rand = (min: number, max: number) => min + Math.random() * (max - min);

export function initTypingPlaceholder(
  textarea: HTMLTextAreaElement,
  layer: HTMLElement,
  /** \u5305\u88f9\u5c42\uff0c\u7528\u4e8e\u5207\u6362 is-typing\uff08\u9690\u85cf\u539f\u751f placeholder\uff09 */
  wrap?: HTMLElement | null
): TypingController {
  /* ---- 状态 ---- */

  let phase: Phase = "idle";
  /** 当前待执行的定时器。任何时刻最多一个。 */
  let timer: number | null = null;
  /** 光标闪烁定时器，独立于打字链。 */
  let blinkTimer: number | null = null;
  /** 失焦后的延迟重启任务（与打字链分开，stop 时一并清理） */
  let restartTimer: number | null = null;
  /** 当前句子与已显示字符数 */
  let phrase = "";
  let shown = 0;
  /** 是否正在运行（false 时所有任务都不再排期） */
  let active = false;
  /** 光标可见状态 */
  let cursorOn = true;

  /* ---- 工具 ---- */

  const clearTimer = () => {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  };

  const clearBlink = () => {
    if (blinkTimer !== null) {
      window.clearInterval(blinkTimer);
      blinkTimer = null;
    }
  };

  /** 渲染占位文字 + 光标 */
  const render = () => {
    const text = phrase.slice(0, shown);
    if (!text) {
      layer.textContent = "";
      layer.style.opacity = "0";
      wrap?.classList.remove("is-typing");
      return;
    }
    layer.style.opacity = "1";
    // 打字层显示时隐藏原生 placeholder，避免两层文字重叠
    wrap?.classList.add("is-typing");
    // 文字与光标分两个节点，便于只让光标闪烁
    layer.textContent = text;
    const cursor = document.createElement("span");
    cursor.className = "mori-typing-cursor";
    cursor.textContent = CURSOR_CHAR;
    cursor.style.opacity = cursorOn ? "1" : "0";
    layer.appendChild(cursor);
  };

  /** 光标闪烁：只改光标 span 的 opacity，不重排 */
  const startBlink = () => {
    clearBlink();
    cursorOn = true;
    blinkTimer = window.setInterval(() => {
      cursorOn = !cursorOn;
      const cursor = layer.querySelector<HTMLElement>(".mori-typing-cursor");
      if (cursor) cursor.style.opacity = cursorOn ? "1" : "0";
    }, CURSOR_BLINK_MS);
  };

  /* ---- 状态机 ---- */

  const pickPhrase = () => {
    // 随机选一条，尽量避免和上一句重复
    if (PHRASES.length <= 1) return PHRASES[0] ?? "";
    let next = phrase;
    for (let i = 0; i < 8 && next === phrase; i++) {
      next = PHRASES[Math.floor(Math.random() * PHRASES.length)];
    }
    return next;
  };

  const schedule = (delay: number, fn: () => void) => {
    clearTimer();
    if (!active) return;
    timer = window.setTimeout(() => {
      timer = null;
      if (!active) return;
      fn();
    }, delay);
  };

  /** 打字阶段：每帧推进一个字 */
  const stepTyping = () => {
    if (shown < phrase.length) {
      shown++;
      render();
      schedule(rand(TYPE_MIN_MS, TYPE_MAX_MS), stepTyping);
    } else {
      // 打完，进入停顿
      phase = "holding";
      schedule(rand(HOLD_MIN_MS, HOLD_MAX_MS), stepErasing);
    }
  };

  /** 删除阶段 */
  const stepErasing = () => {
    phase = "erasing";
    if (shown > 0) {
      shown--;
      render();
      schedule(rand(ERASE_MIN_MS, ERASE_MAX_MS), stepErasing);
    } else {
      // 删完，短暂空白后换下一句
      layer.textContent = "";
      layer.style.opacity = "0";
      wrap?.classList.remove("is-typing");
      schedule(GAP_MS, () => {
        phrase = pickPhrase();
        shown = 0;
        phase = "typing";
        stepTyping();
      });
    }
  };

  /* ---- 启停 ---- */

  const shouldRun = (): boolean => {
    // 有内容 / 已聚焦 时不跑
    if (textarea.value.length > 0) return false;
    if (document.activeElement === textarea) return false;
    return true;
  };

  const stop = () => {
    active = false;
    phase = "idle";
    clearTimer();
    clearBlink();
    // 必须一并清掉失焦重启任务，否则聚焦后又会被它重新拉起
    if (restartTimer !== null) {
      window.clearTimeout(restartTimer);
      restartTimer = null;
    }
    layer.textContent = "";
    layer.style.opacity = "0";
    wrap?.classList.remove("is-typing");
  };

  const start = () => {
    if (active) return;
    if (!shouldRun()) return;
    active = true;
    phrase = pickPhrase();
    shown = 0;
    cursorOn = true;
    phase = "typing";
    render();
    startBlink();
    schedule(rand(TYPE_MIN_MS, TYPE_MAX_MS), stepTyping);
  };

  /** 外部条件变化时统一处理：先清理，再决定是否重启 */
  const refresh = () => {
    stop();
    if (shouldRun()) start();
  };

  /* ---- 事件 ---- */

  const onFocus = () => stop();
  const onBlur = () => {
    // 失焦后如果仍为空，可以重新开始。
    // 这里不能直接用 schedule()：它在 active=false 时会拒绝排期，
    // 而 stop() 刚把 active 置为 false。所以单独记一个待重启定时器。
    if (!shouldRun()) return;
    if (restartTimer !== null) window.clearTimeout(restartTimer);
    restartTimer = window.setTimeout(() => {
      restartTimer = null;
      if (shouldRun()) start();
    }, 120);
  };
  const onInput = () => {
    if (textarea.value.length > 0) stop();
    else if (document.activeElement !== textarea) start();
  };
  /** 任意按键立即停止（用户已开始操作） */
  const onKeyDown = () => stop();

  textarea.addEventListener("focus", onFocus);
  textarea.addEventListener("blur", onBlur);
  textarea.addEventListener("input", onInput);
  textarea.addEventListener("keydown", onKeyDown);
  // 页面级别失焦（切窗口回来）时重新检查
  window.addEventListener("focus", refresh);

  /* ---- 启动 ---- */

  // 初次进入：若已为空且未聚焦则开始
  if (shouldRun()) start();

  /* ---- 清理 ---- */

  return {
    dispose: () => {
      stop();
      textarea.removeEventListener("focus", onFocus);
      textarea.removeEventListener("blur", onBlur);
      textarea.removeEventListener("input", onInput);
      textarea.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("focus", refresh);
    },
  };
}

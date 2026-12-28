/**
 * 画布音效（Web Audio 合成，不依赖任何音频文件）
 */

let sharedCtx: AudioContext | null = null;

function getCtx(): AudioContext | null {
  try {
    if (!sharedCtx) {
      const AC =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) return null;
      sharedCtx = new AC();
    }
    if (sharedCtx.state === "suspended") void sharedCtx.resume();
    return sharedCtx;
  } catch {
    return null;
  }
}

/**
 * 生成完成提示音：两个上行短音（C6 → E6），清脆不刺耳。
 * 生成是异步完成的（此时可能已无用户手势），若浏览器挂起音频上下文就试一次 resume；
 * 仍失败则静默忽略，不影响功能。
 */
export function playDoneSound(): void {
  const ctx = getCtx();
  if (!ctx) return;
  const now = ctx.currentTime;
  const tone = (freq: number, start: number, dur: number, gain: number) => {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = "sine";
    o.frequency.setValueAtTime(freq, now + start);
    g.gain.setValueAtTime(0.0001, now + start);
    g.gain.exponentialRampToValueAtTime(gain, now + start + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, now + start + dur);
    o.connect(g);
    g.connect(ctx.destination);
    o.start(now + start);
    o.stop(now + start + dur + 0.03);
  };
  try {
    tone(1046.5, 0, 0.13, 0.16); // C6
    tone(1318.5, 0.1, 0.22, 0.14); // E6
  } catch {
    /* 忽略 */
  }
}

/**
 * mori-browser.ts — MORI 内置浏览器启动器 + 右键图片导入画布
 * 点击侧栏豆包头像 → 调 Rust 启动 Electron 多标签浏览器（默认豆包网页版），
 * 浏览器里右键图片「保存到无限画布」→ 写 PNG 到导入目录 → 本模块轮询并建卡进无限画布。
 */

import { invoke } from "@tauri-apps/api/core";
import { importImageToCanvas } from "./canvas/app";

let timer = 0;

async function pollImports(): Promise<void> {
  try {
    const items = await invoke<Array<{ name: string; dataUrl: string }>>("mori_browser_take_imports");
    for (const item of items) {
      await importImageToCanvas(item.dataUrl);
    }
  } catch { /* ignore */ }
}

export function initMoriBrowser(): void {
  const btn = document.getElementById("mori-sidebar-browser");
  btn?.addEventListener("click", () => {
    void invoke<string>("mori_browser_launch").catch((err) => {
      console.warn("[mori-browser] 启动失败:", err);
      window.alert(String(err));
    });
  });
  if (timer) window.clearInterval(timer);
  timer = window.setInterval(() => void pollImports(), 1000);
}

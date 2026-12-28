/**
 * mori-browser.ts — MORI 内置开源浏览器启动器 + 右键图片导入画布
 *
 * 点侧栏豆包头像 → 调 Rust 启动 Electron 多标签浏览器（默认豆包网页版），
 * 浏览器里右键图片「保存到无限画布」→ 写文件到导入目录 → 本模块轮询并调
 * importImageToCanvas() 把图片直接收进无限画布。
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
  } catch {
    /* 忽略单次失败 */
  }
}

export function initMoriBrowser(): void {
  const btn = document.getElementById("mori-sidebar-browser");
  btn?.addEventListener("click", () => {
    void invoke<string>("mori_browser_launch").catch((err) => {
      console.warn("[mori-browser] 启动失败:", err);
    });
  });
  // 每 1s 检查浏览器导出的图片
  timer = window.setInterval(() => void pollImports(), 1000);
}

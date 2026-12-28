/**
 * 青音液态玻璃（Qyin Liquid Glass 2.0）接入层。
 *
 * 源码来自 https://github.com/Qyin24/qyin-liquid-glass（MIT，见同目录 LICENSE-MIT），
 * 按 Skill 要求「直接复用 assets/web 所需源码」，原文件内容未改动，
 * 仅把 .js 改名为 .ts 并加 @ts-nocheck 以便在 Vite + strict TS 下直接 import。
 *
 * 载入顺序有副作用依赖：glass.css → core → optics → tabs。
 */

import "./glass.css";
import "./core";
import "./optics";
import "./tabs";
import "./track";
import "./slider";
import "./switch";
import "./button";

/** 组件句柄（destroy / update 是所有组件通用的两个方法） */
export interface QyinHandle {
  destroy(): void;
  update(options?: Record<string, unknown>): void;
}

export interface QyinTabsHandle extends QyinHandle {
  /** 重新读取 DOM 状态（宿主改了 aria-selected 后调用） */
  refresh(): void;
}

export interface QyinApi {
  configure(options?: Record<string, unknown>): void;
  tabs(target: string | Element, options?: Record<string, unknown>): QyinTabsHandle;
  slider(target: string | Element, options?: Record<string, unknown>): QyinHandle;
  switch(target: string | Element, options?: Record<string, unknown>): QyinHandle;
  button(target: string | Element, options?: Record<string, unknown>): QyinHandle;
  refresh?(): void;
  get?(el: Element): QyinHandle | null;
  destroy?(): void;
}

/** 全局单例（core.ts 末尾挂到 window.QyinGlass） */
export const QyinGlass = (window as unknown as { QyinGlass: QyinApi }).QyinGlass;

/** 项目级默认：深色界面 + 柔和反光（「自然融合」搭配） */
export function configureQyin(): void {
  QyinGlass.configure({
    theme: "dark",
    reflection: "soft",
  });
}

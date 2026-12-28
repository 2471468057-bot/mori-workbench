/**
 * 构建前同步：把 canvas-store/active 作为唯一来源同步到 dist。
 *
 * 这样 prod（Tauri frontendDist=../dist）与 dev（Vite 插件从 active 读）
 * 使用完全相同的画布产物，不再依赖旧的三份手工同步。
 */
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const active = resolve(root, "canvas-store", "active", "ai-canvas");
const target = resolve(root, "dist", "official", "ai-canvas");

if (!existsSync(active)) {
  console.error("[canvas-sync] active 不存在：" + active);
  process.exit(1);
}

mkdirSync(resolve(target, ".."), { recursive: true });
if (existsSync(target)) rmSync(target, { recursive: true, force: true });
cpSync(active, target, { recursive: true });
console.log("[canvas-sync] active -> dist/official/ai-canvas 完成");

/**
 * canvas backup — 固定基底 + 单份轮换备份。
 *
 * 规则：
 *   1) base/       固定基底，只读，永不写入、永不覆盖；
 *   2) active/     唯一运行来源，dev/prod/iframe 全部只读这一份；
 *   3) backup/     唯一备份槽，永远只存在一份，新备份覆盖旧的。
 *
 * 轮换：默认每 7 天执行一次（--rotate）；未到期则跳过。
 *       手动触发 --backup 会忽略周期，同样只覆盖这一份。
 *
 * 备份目录命名：组件名_用途简述_YYYY-MM-DD
 *   例：ai-canvas_画布引擎完整快照_2026-11-23
 *
 * manifest.json 记录：
 *   时间戳 / 组件 / 中文用途 / 版本来源哈希 / 所属任务或分支 / 备份原因
 *
 * 失败安全：先备份 active 到临时目录，成功后再删除旧备份、替换新目录、写 manifest；
 *           任何一步失败都不触碰 base 与 active。
 *
 * 用法：
 *   node scripts/canvas-backup.mjs --rotate   # 到期才备份（7 天周期）
 *   node scripts/canvas-backup.mjs --backup   # 手动立即备份（覆盖）
 *   node scripts/canvas-backup.mjs --info     # 查看当前备份说明
 *   node scripts/canvas-backup.mjs --restore  # 从备份恢复到 active（会二次确认）
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

const ROOT = resolve(import.meta.dirname, "..");
const STORE = join(ROOT, "canvas-store");
const BASE = join(STORE, "base");
const ACTIVE = join(STORE, "active");
const BACKUP = join(STORE, "backup");
const INTERVAL_DAYS = 7;
const LAST_FILE = join(BACKUP, ".last-backup");
const MANIFEST = "manifest.json";

/** 目录内容哈希（相对路径 + 文件大小），用于识别版本。 */
function dirHash(dir) {
  const files = [];
  const walk = (d, prefix = "") => {
    for (const name of readdirSafe(d)) {
      const full = join(d, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      if (statSync(full).isDirectory()) walk(full, rel);
      else files.push([rel, statSync(full).size]);
    }
  };
  walk(dir);
  files.sort((a, b) => a[0].localeCompare(b[0]));
  const h = createHash("sha256");
  for (const [rel, size] of files) h.update(`${rel}:${size}\n`);
  return { hash: h.digest("hex").slice(0, 16), count: files.length };
}

function readdirSafe(dir) {
  // 避免顶层 import 目录项类型问题，同时过滤隐藏文件
  const { readdirSync } = requireFs();
  return readdirSync(dir).filter((n) => !n.startsWith("."));
}

function requireFs() {
  // node:fs 的具名导入已覆盖大部分；这里只需要 readdirSync
  return { readdirSync: fsReaddirSync };
}

// 单独引入 readdirSync
import { readdirSync as fsReaddirSync } from "node:fs";

function nowStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function dirName() {
  return `ai-canvas_画布引擎完整快照_${nowStamp().slice(0, 10)}`;
}

function currentTask() {
  try {
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return branch || "unknown";
  } catch {
    return "no-git";
  }
}

function isDue() {
  if (!existsSync(LAST_FILE)) return true;
  const last = Number(readFileSync(LAST_FILE, "utf8").trim());
  if (!Number.isFinite(last)) return true;
  const days = (Date.now() - last) / 86400000;
  return days >= INTERVAL_DAYS;
}

function writeManifest(dirPath, reason, source) {
  const manifest = {
    timestamp: nowStamp(),
    component: "ai-canvas",
    purpose: "无限画布前端：React Flow 画布引擎、节点/连线渲染、生成面板与交互逻辑的完整构建产物",
    sourceHash: source.hash,
    fileCount: source.count,
    task: currentTask(),
    reason,
    note: "基底 base/ 永不改动；本备份仅保存 active 的一份快照，新备份会覆盖旧备份。",
  };
  writeFileSync(join(dirPath, MANIFEST), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return manifest;
}

function doBackup(reason) {
  if (!existsSync(ACTIVE)) throw new Error("active 不存在：" + ACTIVE);
  const source = dirHash(ACTIVE);
  const name = dirName();
  const staging = join(BACKUP, `.staging-${Date.now()}`);
  const finalPath = join(BACKUP, name);

  // 1) 先复制到暂存目录（不动 base / active）
  mkdirSync(BACKUP, { recursive: true });
  cpSync(ACTIVE, staging, { recursive: true });

  // 2) 写 manifest
  const manifest = writeManifest(staging, reason, source);

  // 3) 删除旧备份（唯一槽），暂存转正
  for (const entry of readdirSafe(BACKUP)) {
    if (entry.startsWith(".staging-")) continue;
    const p = join(BACKUP, entry);
    if (statSync(p).isDirectory()) rmSync(p, { recursive: true, force: true });
    else rmSync(p, { force: true });
  }
  renameSync(staging, finalPath);
  writeFileSync(LAST_FILE, String(Date.now()), "utf8");

  console.log(`[backup] 完成：${name}`);
  console.log(`[backup] 时间：${manifest.timestamp}  哈希：${manifest.sourceHash}  文件：${manifest.fileCount}`);
}

function showInfo() {
  const manifestPath = join(BACKUP, MANIFEST);
  // manifest 在备份子目录里
  let found = null;
  if (existsSync(BACKUP)) {
    for (const entry of readdirSafe(BACKUP)) {
      const p = join(BACKUP, entry, MANIFEST);
      if (existsSync(p)) {
        found = { dir: entry, data: JSON.parse(readFileSync(p, "utf8")) };
        break;
      }
    }
  }
  if (!found) return console.log("[info] 尚无备份");
  console.log(`[info] 备份目录：${found.dir}`);
  console.log(JSON.stringify(found.data, null, 2));
}

async function doRestore() {
  let found = null;
  if (existsSync(BACKUP)) {
    for (const entry of readdirSafe(BACKUP)) {
      const p = join(BACKUP, entry, MANIFEST);
      if (existsSync(p)) {
        found = { dir: join(BACKUP, entry), data: JSON.parse(readFileSync(p, "utf8")) };
        break;
      }
    }
  }
  if (!found) throw new Error("没有可恢复的备份");

  console.log(`[restore] 来源：${found.dir}`);
  console.log(`[restore] 备份时间：${found.data.timestamp}  哈希：${found.data.sourceHash}`);
  console.log("[restore] 此操作会覆盖 active。基底 base 不受影响。");
  const rl = createInterface({ input, output });
  const answer = await rl.question("确认恢复？输入 yes 继续：");
  rl.close();
  if (answer.trim().toLowerCase() !== "yes") {
    console.log("[restore] 已取消");
    return;
  }

  const staging = join(STORE, ".restore-staging");
  if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
  cpSync(found.dir, staging, { recursive: true });
  rmSync(join(staging, MANIFEST), { force: true });
  if (existsSync(ACTIVE)) {
    const old = join(STORE, ".active-old");
    if (existsSync(old)) rmSync(old, { recursive: true, force: true });
    renameSync(ACTIVE, old);
  }
  renameSync(staging, ACTIVE);
  console.log("[restore] 已恢复到 active（旧 active 暂存在 .active-old，确认无误后可删除）");
}

const args = new Set(process.argv.slice(2));
try {
  if (args.has("--info")) showInfo();
  else if (args.has("--restore")) await doRestore();
  else if (args.has("--backup")) doBackup("手动触发");
  else if (args.has("--rotate")) {
    if (!isDue()) {
      const days = Math.floor((Date.now() - Number(readFileSync(LAST_FILE, "utf8"))) / 86400000);
      console.log(`[rotate] 未到期（已过 ${days} 天，周期 ${INTERVAL_DAYS} 天），跳过`);
    } else {
      doBackup(`7 天周期自动轮换`);
    }
  } else {
    console.log("用法：--rotate | --backup | --info | --restore");
  }
} catch (err) {
  console.error("[error]", err.message);
  process.exit(1);
}

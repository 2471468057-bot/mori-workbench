/**
 * canvas-bridge.ts — 让 Agent 通过文件操控无限画布
 *
 * 协议文件（都在 <工作区>/.mori/）： 
 *   canvas.jsonl         Agent 追加命令（一行一个 JSON）
 *   canvas-state.json    前端回写的画布快照
 *   canvas-results.jsonl 前端执行结果
 *
 * 本模块负责：
 *   1. 定时读取命令队列 → 解析 → 调 CanvasStore 执行
 *   2. 定时把画布快照写回，供 Agent 读取当前状态
 *   3. 把每条命令的执行结果追加到结果文件
 */

import { invoke } from "@tauri-apps/api/core";
import type { CanvasStore } from "./canvas/store";
import type { Quality, Ratio, NodeKind } from "./canvas/types";
import { loadWorkspace } from "./workspace-store";
import { capabilityCatalog } from "./canvas/capabilities";

/* ==================== 命令类型 ==================== */

/** 给区域构图卡设置区域列表 */
interface SetAreasCmd extends CanvasCommand {
  op: "set_areas";
  id: string;
  areas?: Array<{ id?: string; x?: number; y?: number; w?: number; h?: number; prompt?: string }>;
}

/** 查询模型 / LoRA 的能力清单（Agent 据此自动选型） */
interface QueryCapabilitiesCmd extends CanvasCommand {
  op: "query_capabilities";
  /** 可选关键词：按场景筛选，如 "巨构" / "风景" / "漫画" */
  query?: string;
  /** 只看某类：models / loras / all（默认 all） */
  kind?: "models" | "loras" | "all";
}

interface CanvasCommand {
  op: string;
  [key: string]: unknown;
}

interface AddNodeCmd extends CanvasCommand {
  op: "add_node";
  /** draw = 生图卡、lora = 风格 LoRA 设置卡、area = 区域构图卡、pano = 360 全景卡 */
  kind?: "image" | "text" | "draw" | "compare" | "lora" | "area" | "pano" | "video" | "model3d" | "hd";
  x?: number;
  y?: number;
  title?: string;
  body?: string;
}

interface MoveNodeCmd extends CanvasCommand {
  op: "move_node";
  id: string;
  x: number;
  y: number;
}

interface UpdateNodeCmd extends CanvasCommand {
  op: "update_node";
  id: string;
  patch: Record<string, unknown>;
}

interface UpdateParamsCmd extends CanvasCommand {
  op: "update_params";
  id: string;
  patch: Record<string, unknown>;
}

interface ConnectCmd extends CanvasCommand {
  op: "connect";
  from: string;
  to: string;
}

interface RemoveNodeCmd extends CanvasCommand {
  op: "remove_node";
  id: string;
}

interface CameraCmd extends CanvasCommand {
  op: "camera";
  x?: number;
  y?: number;
  scale?: number;
}

/** 给 LoRA 卡片设置风格 LoRA（支持一次多个） */
interface SetLoraCmd extends CanvasCommand {
  op: "set_lora";
  id: string;
  /** 单个写法：相对名，如 "风格\\Krea2_科幻巨构繁筑器.safetensors" */
  name?: string;
  strength?: number;
  group?: string;
  /** 多个写法：叠加生效 */
  loras?: Array<{ name: string; strength?: number; group?: string }>;
}

/** 触发生成（真正调 ComfyUI 出图） */
interface GenerateCmd extends CanvasCommand {
  op: "generate";
  /** 目标节点；省略时用当前选中的节点 */
  id?: string;
  prompt: string;
  model?: string;
  quality?: Quality;
  ratio?: Ratio;
  count?: number;
}

/** 引擎侧的生成回调（由 CanvasEngine 提供） */
export type CanvasGenerate = (
  nodeId: string | undefined,
  prompt: string,
  opts?: { model?: string; quality?: Quality; ratio?: Ratio; count?: number },
) => Promise<{ ok: boolean; nodeId?: string; error?: string }>;

/** 引擎侧的聚焦回调（把相机对准节点） */
export type CanvasFocus = (nodeId: string) => boolean;

/* ==================== 执行 ==================== */

const num = (v: unknown, fallback = 0): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;

/**
 * 解析一行命令，容忍小模型常见的 JSON 走样。
 *
 * 本地 15B 模型写长提示词时经常出这几种毛病（实测）：
 *   1. 提示词里的双引号没转义 → JSON 提前截断
 *      `"prompt":"他说"别过来""` 这种
 *   2. 提示词里有裸换行 → 不允许的控制字符
 *   3. 直接写占位符 id `node-id-xxx` 而不是真实 id
 *
 * 前两种在这里修，第三种交给 runCommand 的按标题兜底。
 */
function parseCommand(line: string): CanvasCommand {
  try {
    return JSON.parse(line) as CanvasCommand;
  } catch {
    /* 落到下面的修复流程 */
  }

  // 修复 1：把字符串值内部未转义的 " 转义掉，裸换行换成 \n
  // 做法：逐字符扫描，跟踪是否在字符串内、是否已转义
  let out = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (esc) {
      out += ch;
      esc = false;
      continue;
    }
    if (ch === "\\") {
      out += ch;
      esc = true;
      continue;
    }
    if (ch === '"') {
      if (!inStr) {
        inStr = true;
        out += ch;
        continue;
      }
      // 在字符串内遇到引号：看后面是不是合法的结构字符
      let j = i + 1;
      while (j < line.length && /\s/.test(line[j])) j++;
      const next = line[j];
      const isEnd = next === undefined || next === ":" || next === "," || next === "}" || next === "]";
      if (isEnd) {
        inStr = false;
        out += ch;
      } else {
        // 是内容里的引号，转义掉
        out += '\\"';
      }
      continue;
    }
    if (inStr && (ch === "\n" || ch === "\r" || ch === "\t")) {
      out += ch === "\n" ? "\\n" : ch === "\r" ? "\\r" : "\\t";
      continue;
    }
    out += ch;
  }

  try {
    return JSON.parse(out) as CanvasCommand;
  } catch {
    /* 修复后仍失败，抛原始错误 */
  }
  return JSON.parse(line) as CanvasCommand;
}

/** 执行一条命令，返回给 Agent 的结果对象 */
async function runCommand(
  store: CanvasStore,
  cmd: CanvasCommand,
  generate?: CanvasGenerate,
  focus?: CanvasFocus,
): Promise<Record<string, unknown>> {
  const op = String(cmd.op ?? "");

  /*
   * 按 id 找节点，找不到就按标题匹配。
   *
   * Agent 经常把卡片标题当 id 用（它建了 title="P1" 的节点，然后发
   * {"op":"update_params","id":"P1"}），真实 id 却是 node-mxbu0igg-2。
   * 只认 id 会导致「ok:true 但什么都没改」，后面 generate 才报找不到节点。
   */
  const findNode = (key: string | undefined) => {
    if (!key) return undefined;
    const byId = store.nodes.find((n) => n.id === key);
    if (byId) return byId;
    const byTitle = store.nodes.find((n) => n.title === key);
    if (byTitle) return byTitle;

    /*
     * 小模型会偷懒写占位符而不是真实 id（实测出现 "node-id-xxx"、
     * "<节点id>"、"P1" 这类）。识别出来就退回「最近创建的节点」——
     * 正在推进任务时那个通常就是要操作的目标，比直接报错有用。
     */
    const looksPlaceholder =
      /[<>{}\s]/.test(key) ||
      /x{2,}/i.test(key) ||
      /^(node-?id|id|节点id|node)$/i.test(key);
    if (looksPlaceholder) {
      const newest = [...store.nodes].reverse().find((n) => true);
      return newest;
    }
    return undefined;
  };

  switch (op) {
    case "add_node": {
      const c = cmd as AddNodeCmd;
      /* 白名单：认不出的一律回落成图片卡，避免拼错 kind 时静默建错类型 */
      const ALLOWED: NodeKind[] = ["image", "text", "draw", "compare", "lora", "area", "pano", "video", "model3d", "hd"];
      const kind: NodeKind = ALLOWED.includes(c.kind as NodeKind)
        ? (c.kind as NodeKind)
        : "image";
      /*
       * 新卡片的位置：不采纳 Agent 自编的坐标（容易离谱），统一放在
       * 「已有节点中心」；一个节点都没有时用画布原点。这样 Agent 加的卡片
       * 一定出现在用户看得见的地方。
       */
      const nodes = store.nodes;
      /*
       * 摆位：接在「主体集群」右侧，而不是所有节点的最右边。
       *
       * 之前用 Math.max(所有右边)，只要有一张离群的卡（实测出现过坐标 21 万的），
       * 新卡就会被推到极远处，越加越远，画布彻底失控。
       * 现在用中位数当作集群中心，且新位置最多离中心 CLUSTER_SPAN 远。
       */
      let cx = 0;
      let cy = 0;
      if (nodes.length > 0) {
        const mid = (arr: number[]) => {
          const s = [...arr].sort((a, b) => a - b);
          return s[Math.floor(s.length / 2)];
        };
        const cxMid = mid(nodes.map((n) => n.x + n.width / 2));
        const cyMid = mid(nodes.map((n) => n.y + n.height / 2));
        const CLUSTER_SPAN = 900;
        const rights = nodes
          .map((n) => n.x + n.width)
          // 只参考集群附近的卡，离群的忽略
          .filter((r) => Math.abs(r - cxMid) <= CLUSTER_SPAN);
        const right = rights.length ? Math.max(...rights) : cxMid + 200;
        cx = Math.min(right + 80, cxMid + CLUSTER_SPAN);
        // 纵向在集群中心附近错开，避免和已有卡重叠
        cy = cyMid + ((nodes.length % 3) - 1) * 110;
      }
      const id = store.addNode(kind, { x: cx, y: cy });
      if (c.title || c.body) {
        store.updateNode(id, {
          ...(c.title ? { title: c.title } : {}),
          ...(c.body ? { body: c.body } : {}),
        });
      }
      // 加完卡片把视角带过去，用户才能看到 Agent 做了什么
      focus?.(id);
      /*
       * 智能兜底：Agent 有时把画面描述写在 body 里就直接收工了。
       * body 够长（像提示词）就当作提示词出图，避免留一张空卡片。
       */
      const bodyText = typeof c.body === "string" ? c.body.trim() : "";
      if ((kind === "image" || kind === "draw") && generate && bodyText.length >= 12) {
        void generate(id, bodyText, {});
        return { op, ok: true, id, autoGenerate: true };
      }
      return { op, ok: true, id };
    }

    /*
     * set_lora：给 LoRA 卡片设置风格 LoRA，可一次设置多个（叠加生效）。
     *   单个：{ op:"set_lora", id, name, strength }
     *   多个：{ op:"set_lora", id, loras:[{name,strength},...] }
     * 之后把这张卡片连线到生图卡（connect），生成时会全部带上。
     */
    case "set_lora": {
      const c = cmd as SetLoraCmd;
      if (!c.id) return { op, ok: false, error: "缺少 id" };
      const node = findNode(c.id);
      if (!node) return { op, ok: false, error: `找不到节点 ${c.id}` };
      if (node.kind !== "lora") return { op, ok: false, error: `${node.id} 不是 LoRA 卡片` };

      const groupOf = (n: string) => (n.includes("\\") ? n.split("\\")[0] : "custom");
      const raw = Array.isArray(c.loras)
        ? c.loras
        : c.name
          ? [{ name: c.name, strength: c.strength }]
          : [];
      const list = raw
        .map((x) => {
          const name = String(x?.name || "").trim();
          const s = typeof x?.strength === "number" ? x.strength : 1;
          return { name, strength: s, group: String(x?.group || "").trim() || groupOf(name) };
        })
        .filter((x) => x.name);
      if (!list.length) return { op, ok: false, error: "缺少 lora 名称" };

      store.setLoras(node.id, list);
      return { op, ok: true, id: node.id, loras: list.map((x) => x.name), count: list.length };
    }

    /*
     * query_capabilities：返回模型 / LoRA 的适用场景清单。
     * Agent 在生成前调用它，按用户意图匹配合适的模型与风格 LoRA。
     */
    /*
     * set_areas：给区域构图卡设置区域列表（整组替换）。
     * 坐标是归一化 0~1，相对卡片画面。
     */
    case "set_areas": {
      const c = cmd as SetAreasCmd;
      if (!c.id) return { op, ok: false, error: "缺少 id" };
      const node = findNode(c.id);
      if (!node) return { op, ok: false, error: `找不到节点 ${c.id}` };
      if (node.kind !== "area") return { op, ok: false, error: `${node.id} 不是区域构图卡` };
      const raw = Array.isArray(c.areas) ? c.areas : [];
      const list = raw
        .map((a, i) => ({
          id: String(a?.id || `ar-${Date.now().toString(36)}-${i}`),
          x: num(a?.x, 0.1),
          y: num(a?.y, 0.1),
          w: num(a?.w, 0.3),
          h: num(a?.h, 0.3),
          prompt: String(a?.prompt || ""),
        }))
        .map((a) => ({
          ...a,
          x: Math.max(0, Math.min(1 - a.w, a.x)),
          y: Math.max(0, Math.min(1 - a.h, a.y)),
          w: Math.max(0.05, Math.min(1, a.w)),
          h: Math.max(0.05, Math.min(1, a.h)),
        }));
      store.setAreas(node.id, list);
      return { op, ok: true, id: node.id, count: list.length };
    }

    case "query_capabilities": {
      const c = cmd as QueryCapabilitiesCmd;
      const cat = capabilityCatalog();
      const q = String(c.query || "").trim().toLowerCase();
      const kind = c.kind || "all";
      const hit = (item: { goodAt: string[]; id: string; label: string }) =>
        !q ||
        item.goodAt.some((g) => g.toLowerCase().includes(q)) ||
        item.id.toLowerCase().includes(q) ||
        item.label.toLowerCase().includes(q);
      const models = kind === "loras" ? [] : cat.models.filter(hit);
      const loras = kind === "models" ? [] : cat.loras.filter(hit);
      return { op, ok: true, models, loras, rules: cat.rules };
    }

    case "move_node": {
      const c = cmd as MoveNodeCmd;
      if (!c.id) return { op, ok: false, error: "缺少 id" };
      const node = findNode(c.id);
      if (!node) return { op, ok: false, error: `找不到节点 ${c.id}` };
      store.moveNode(node.id, num(c.x), num(c.y));
      return { op, ok: true, id: node.id };
    }

    case "update_node": {
      const c = cmd as UpdateNodeCmd;
      if (!c.id) return { op, ok: false, error: "缺少 id" };
      const node = findNode(c.id);
      if (!node) return { op, ok: false, error: `找不到节点 ${c.id}` };
      store.updateNode(node.id, c.patch ?? {});
      return { op, ok: true, id: node.id };
    }

    case "update_params": {
      const c = cmd as UpdateParamsCmd;
      if (!c.id) return { op, ok: false, error: "缺少 id" };
      const node = findNode(c.id);
      if (!node) return { op, ok: false, error: `找不到节点 ${c.id}` };
      const patch = c.patch ?? {};
      store.updateParams(node.id, patch);
      /*
       * 智能兜底：Agent 常把提示词设进 params 就以为完事了，不会补一条 generate，
       * 结果卡片一直是空的。这里看到 prompt 就直接触发出图，Agent 漏发也能出。
       */
      const promptText = typeof patch.prompt === "string" ? patch.prompt.trim() : "";
      if (promptText && generate && !node.srcPath) {
        void generate(node.id, promptText, {
          ...(typeof patch.quality === "string" ? { quality: patch.quality as Quality } : {}),
          ...(typeof patch.ratio === "string" ? { ratio: patch.ratio as Ratio } : {}),
        });
        return { op, ok: true, id: node.id, autoGenerate: true };
      }
      return { op, ok: true, id: node.id };
    }

    case "connect": {
      const c = cmd as ConnectCmd;
      if (!c.from || !c.to) return { op, ok: false, error: "缺少 from/to" };
      // 同时支持 id 与标题（Agent 常用标题引用）
      const from = findNode(c.from)?.id ?? c.from;
      const to = findNode(c.to)?.id ?? c.to;
      store.connect(from, to);
      return { op, ok: true, from, to };
    }

    case "remove_node": {
      const c = cmd as RemoveNodeCmd;
      if (!c.id) return { op, ok: false, error: "缺少 id" };
      const node = findNode(c.id);
      if (!node) return { op, ok: false, error: `找不到节点 ${c.id}` };
      // Store 只有「删除选中」，先选中再删
      store.setSelection([node.id]);
      store.removeSelected();
      return { op, ok: true, id: node.id };
    }

    case "select": {
      const c = cmd as { id?: string; ids?: string[] };
      if (Array.isArray(c.ids)) {
        const ids = c.ids.map((k) => findNode(k)?.id).filter((v): v is string => Boolean(v));
        store.setSelection(ids);
        return { op, ok: true, ids };
      }
      if (c.id) {
        const node = findNode(c.id);
        if (!node) return { op, ok: false, error: `找不到节点 ${c.id}` };
        store.setSelection([node.id]);
        return { op, ok: true, ids: [node.id] };
      }
      store.clearSelection();
      return { op, ok: true, ids: [] };
    }

    case "camera": {
      const c = cmd as CameraCmd;
      const cur = store.camera;
      // 相机坐标要夹在合理范围：Agent 偶尔会把无关数字当坐标传进来，
      // 一旦跑偏到 1e17 量级，所有节点都会在视野外。
      const CLAMP = 1_000_000;
      const clamp = (v: number) => Math.max(-CLAMP, Math.min(CLAMP, v));
      store.setCamera({
        x: c.x === undefined ? cur.x : clamp(num(c.x)),
        y: c.y === undefined ? cur.y : clamp(num(c.y)),
        scale: c.scale === undefined ? cur.scale : clamp(num(c.scale, cur.scale)),
      });
      return { op, ok: true, camera: store.camera };
    }

    case "focus": {
      // 把视角对准某个节点（Agent 加完卡片后用这个让用户看到它）
      const c = cmd as { id?: string };
      if (!c.id) return { op, ok: false, error: "缺少 id" };
      if (!focus) return { op, ok: false, error: "画布引擎未就绪" };
      const node = findNode(c.id);
      if (!node) return { op, ok: false, error: `找不到节点 ${c.id}` };
      const ok = focus(node.id);
      return { op, ok, id: node.id, error: ok ? undefined : `找不到节点 ${c.id}` };
    }

    case "generate": {
      const c = cmd as GenerateCmd;
      if (!c.prompt) return { op, ok: false, error: "缺少 prompt" };
      if (!generate) {
        return { op, ok: false, error: "画布引擎未就绪" };
      }
      // 出图是异步的，这里同步等结果，Agent 才能看到成功/失败
      // 没给 id 时退回最近创建的图片/生图节点（Agent 常省略 id）
      let node = c.id ? findNode(c.id) : undefined;
      if (!node) {
        const pool = store.nodes.filter((n) => n.kind === "image" || n.kind === "draw");
        node = pool.reduce<typeof pool[number] | undefined>(
          (best, n) => (!best || (n.bornAt ?? 0) > (best.bornAt ?? 0) ? n : best),
          undefined,
        );
      }
      if (!node) return { op, ok: false, error: `找不到节点 ${c.id ?? "（未指定）"}` };
      const result = await generate(node.id, c.prompt, {
        model: c.model,
        quality: c.quality,
        ratio: c.ratio,
        count: c.count,
      });
      return { op, ...result };
    }

    default:
      return { op, ok: false, error: `未知命令：${op}` };
  }
}

/* ==================== 循环 ==================== */

interface BridgeOptions {
  /** 读命令间隔 */
  commandMs?: number;
  /** 写状态间隔 */
  stateMs?: number;
  /** 出图回调（CanvasEngine 提供）；没有它时 generate 命令不可用 */
  generate?: CanvasGenerate;
  /** 聚焦回调（CanvasEngine 提供）；没有它时 focus 命令不可用 */
  focus?: CanvasFocus;
}

/**
 * 启动桥接。返回停止函数。
 *
 * 只在 Tauri 环境下工作；浏览器里 invoke 会失败，此时静默跳过。
 */
export function startCanvasBridge(
  store: CanvasStore,
  options: BridgeOptions = {},
): () => void {
  const commandMs = options.commandMs ?? 700;
  const stateMs = options.stateMs ?? 1500;

  let stopped = false;
  let cmdTimer = 0;
  let stateTimer = 0;

  const workspace = () => loadWorkspace().current;

  /* ---- 写状态快照 ---- */
  const pushState = async (): Promise<void> => {
    if (stopped) return;
    const ws = workspace();
    if (!ws) return;
    try {
      const snap = store.snapshot();
      await invoke("canvas_write_state", {
        workspace: ws,
        state: JSON.stringify(
          {
            updatedAt: new Date().toISOString(),
            camera: snap.camera,
            nodes: snap.nodes.map((n) => ({
              id: n.id,
              kind: n.kind,
              x: Math.round(n.x),
              y: Math.round(n.y),
              width: Math.round(n.width),
              height: Math.round(n.height),
              title: n.title,
              body: n.body,
              // 让 Agent（和面板状态区）能看出画布是否正在出图
              generating: n.generating === true,
              hasImage: !!n.srcPath,
              // 有图就把路径写出来，外部脚本/Agent 才能确认成品
              srcPath: n.srcPath ?? "",
              // 媒体类型（image / video）：外部据此判断能否当参考图
              mediaType: n.mediaType ?? (n.srcPath ? "image" : ""),
              params: n.params,
              // 区域构图卡：把区域列表也写出去，Agent 才能读到/核对
              ...(n.kind === "area" ? { areas: n.areas ?? [] } : {}),
            })),
edges: snap.edges,
            selection: store.selection,
            // 模型 / LoRA 选型能力清单：Agent 读状态时即可据此自动挑选
            capabilities: capabilityCatalog(),
          },
          null,
          2,
        ),
      });
    } catch {
      /* 运行时不支持就算了，不要刷屏 */
    }
  };

  /* ---- 取命令并执行 ---- */
  const pullCommands = async (): Promise<void> => {
    if (stopped) return;
    const ws = workspace();
    if (!ws) return;

    let lines: string[] = [];
    try {
      lines = await invoke<string[]>("canvas_take_commands", { workspace: ws });
    } catch {
      return;
    }
    if (!lines.length) return;

    const results: Record<string, unknown>[] = [];
    for (const line of lines) {
      try {
        const cmd = parseCommand(line);
        results.push(await runCommand(store, cmd, options.generate, options.focus));
      } catch (e) {
        results.push({
          ok: false,
          error: e instanceof Error ? e.message : "解析失败",
          raw: line.slice(0, 1200),
        });
      }
    }

    // 每条结果单独一行，方便 Agent 读
    for (const r of results) {
      try {
        await invoke("canvas_append_result", {
          workspace: ws,
          line: JSON.stringify({ at: new Date().toISOString(), ...r }),
        });
      } catch {
        /* 忽略 */
      }
    }

    // 执行完立即回写一次状态，Agent 下一轮就能读到
    await pushState();
  };

  /* ---- 启动 ---- */
  pushState();
  pullCommands();
  cmdTimer = window.setInterval(() => void pullCommands(), commandMs);
  stateTimer = window.setInterval(() => void pushState(), stateMs);

  return () => {
    stopped = true;
    window.clearInterval(cmdTimer);
    window.clearInterval(stateTimer);
  };
}

import { defineConfig } from "vite";
import { readFileSync, existsSync } from "node:fs";
import { resolve, extname } from "node:path";

/**
 * 启动器 × 无限画布 —— 融合式开发服务
 *
 * 一、根路径 "/" 返回官方启动器前端（public/official，原版 1.6.0.1601 产物），
 *    css/js/html 实时读磁盘，配合 live-debug.js 自动刷新。
 *
 * 二、同源融合：把无限画布服务（:3000 = 静态页面 + /v1 API 聚合口）的
 *    所有根路径，经本 dev server（:1420）透明转发。
 *    iframe 加载 /canvas/ 后，其内部引用的 /assets /icons /v1 /plugins …
 *    全部落在同一 origin —— 启动器与画布真正共享同源：
 *      · localStorage / cookie 互通（登录态可共享）
 *      · iframe.contentWindow 可直接互访（postMessage 之外的桥接通道）
 *    bypass 规则：launcher 本地 public/ 里存在的文件优先本地，
 *    其余透传给画布 —— 两边同名资源（assets 哈希名 vs 本地 KV 图）互不干扰。
 *
 * 三、/igw → 网关 :8190：launcher 侧轮询任务进度用（画布起不来时的兜底探测）。
 */

const CANVAS = "http://127.0.0.1:3000";
const GATEWAY = "http://127.0.0.1:8190";
/** 画布热更新 dev server（_ref/ai-canvas-tauri）。始终注册代理：
 *  dev server 未启动时代理报 502，不影响加载构建产物的正常模式。 */
const CANVAS_DEV = "http://127.0.0.1:1421";

  /** 本地命中则不代理：返回原 url 让 Vite 静态中间件处理 */
  function localFirst(req: { url?: string }): string | undefined {
  const u = decodeURIComponent((req.url || "/").split("?")[0]);
  const rel = u.replace(/^\/canvas\/?/, "").replace(/^\/+/, "");
  if (!rel) return undefined; // /canvas/ 本身：走代理
  // ai-canvas 一律从 canvas-store/active 判断，保证 active 是唯一运行来源
  const local = rel.startsWith("official/ai-canvas/")
    ? resolve(process.cwd(), "canvas-store", "active", rel)
    : resolve(process.cwd(), "public", rel);
  if (existsSync(local)) return u;
    return undefined;
  }

  /**
   * ComfyUI 前端的静态文件优先本地命中。
   *
   * `/comfyui/` 下既可能有「复制进项目的前端资源」（public/comfyui），
   * 也可能是它要调用的后端接口（/api、/view、/ws…）。
   * 规则：public/comfyui 里存在的文件由 Vite 直接服务，
   * 其余才转发给 8188 —— 这样一个前缀同时承载「前端代码 + 后端接口」，
   * iframe 加载 /comfyui/ 时完全同源。
   */
  function comfyLocalFirst(req: { url?: string }): string | undefined {
    const u = decodeURIComponent((req.url || "/").split("?")[0]);
    // 入口（/comfyui 或 /comfyui/）：本地有 index.html 就交给 Vite 静态服务
    if (u === "/comfyui" || u === "/comfyui/") {
      const entry = resolve(process.cwd(), "public", "comfyui", "index.html");
      return existsSync(entry) ? u : undefined;
    }
    const rel = u.replace(/^\/comfyui\/?/, "");
    if (!rel) return undefined;
    const local = resolve(process.cwd(), "public", "comfyui", rel);
    return existsSync(local) ? u : undefined;
  }

export default defineConfig({
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: [
        "**/src-tauri/**",
        // 编辑器/工具写入时的临时目录，监视它会触发 EBUSY 把 dev server 直接崩掉
        "**/*.tmpdir/**",
        "**/.*.tmpdir/**",
        // PhotoCraft 的前端产物（含 100MB+ wasm），由构建写入，不参与热更新；
        // 监视它会在写入时触发 EBUSY 让 dev server 崩掉。
        "**/public/photocraft/app/**",
        "**/public/photocraft/**/*.wasm",
      ],
    },
    fs: { allow: [".", "public"] },
    proxy: {
      // ── 热更新通道（始终注册）──
      // 画布 dev server 的 base 就是 /__canvas_dev/，这里原样转发（不重写路径），
      // 因此 HTTP 资源与 HMR WebSocket 都走同源，iframe 与外层保持同源。
      // dev server 未启动时该路径返回 502，不影响 /official/ai-canvas/ 正常模式。
      "/__canvas_dev": {
        target: CANVAS_DEV,
        changeOrigin: true,
        ws: true,
      },
      // 画布聚合口（页面 + /v1 API）
      "/canvas": {
        target: CANVAS,
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/canvas\/?/, "/"),
        bypass: localFirst,
      },
      "/v1": { target: CANVAS, changeOrigin: true, bypass: localFirst },
      "/assets": { target: CANVAS, changeOrigin: true, bypass: localFirst },
      "/icons": { target: CANVAS, changeOrigin: true, bypass: localFirst },
      "/plugins": { target: CANVAS, changeOrigin: true, bypass: localFirst },
      "/skins": { target: CANVAS, changeOrigin: true, bypass: localFirst },
      "/donate": { target: CANVAS, changeOrigin: true, bypass: localFirst },
      "/logo.svg": { target: CANVAS, changeOrigin: true },
        /*
         * ComfyUI：**前端代码已复制到 public/comfyui**（同源、一个端口）。
         * 这里同时承担两件事：
         *   · public/comfyui 里存在的文件 → 本地静态（bypass）
         *   · 其余（/api、/view、/ws…）→ 转发给 8188 后端
         * 于是 iframe 加载 /comfyui/ 时，页面与其接口完全同源。
         */
        "/comfyui": {
          target: "http://127.0.0.1:8188",
          changeOrigin: true,
          ws: true,
          rewrite: (p) => p.replace(/^\/comfyui/, ""),
          bypass: comfyLocalFirst,
        },
        // ComfyUI 前端可能用绝对路径调用后端（不属于 /comfyui 前缀）
        "/api": { target: "http://127.0.0.1:8188", changeOrigin: true },
        "/view": { target: "http://127.0.0.1:8188", changeOrigin: true },
        "/upload": { target: "http://127.0.0.1:8188", changeOrigin: true },
        "/prompt": { target: "http://127.0.0.1:8188", changeOrigin: true },
        "/history": { target: "http://127.0.0.1:8188", changeOrigin: true },
        "/queue": { target: "http://127.0.0.1:8188", changeOrigin: true },
        "/interrupt": { target: "http://127.0.0.1:8188", changeOrigin: true },
        "/settings": { target: "http://127.0.0.1:8188", changeOrigin: true },
        "/object_info": { target: "http://127.0.0.1:8188", changeOrigin: true },
        "/system_stats": { target: "http://127.0.0.1:8188", changeOrigin: true },
        "/embeddings": { target: "http://127.0.0.1:8188", changeOrigin: true },
        "/extensions": { target: "http://127.0.0.1:8188", changeOrigin: true },
        "/customnode": { target: "http://127.0.0.1:8188", changeOrigin: true },
        "/internal": { target: "http://127.0.0.1:8188", changeOrigin: true },
        "/ws": { target: "ws://127.0.0.1:8188", ws: true, changeOrigin: true },
      "/config.js": { target: CANVAS, changeOrigin: true },
      // 网关直连口：launcher 进度轮询（画布未起也能探服务状态）
      "/igw": {
        target: GATEWAY,
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/igw/, ""),
      },
    },
  },
  publicDir: "public",
  plugins: [
    {
      name: "serve-official-live",
      configureServer(server) {
        const MIME: Record<string, string> = {
          ".html": "text/html; charset=utf-8",
          ".css": "text/css; charset=utf-8",
          ".js": "text/javascript; charset=utf-8",
          ".json": "application/json; charset=utf-8",
          ".png": "image/png",
          ".jpg": "image/jpeg",
          ".jpeg": "image/jpeg",
          ".webp": "image/webp",
          ".svg": "image/svg+xml",
        };

        server.middlewares.use((req, res, next) => {
          const raw = req.url || "/";
          const url = raw.split("?")[0];

          // 根路径交给 Vite 默认处理（项目根 index.html + src/shell.ts 由构建流程接管）
          const isRoot = url === "/" || url === "/index.html";
          const isOfficialText =
            url.startsWith("/official/") &&
            /\.(html|css|js|json)$/.test(url);

          if (isRoot) {
            // 交给 Vite 的 index.html 处理（不做自定义读取）
            next();
            return;
          }
          if (!isOfficialText) {
            next();
            return;
          }

          try {
            const rel = url.slice(1);
            // ai-canvas 统一从 canvas-store/active 读取（唯一运行来源）
            // URL 是 /official/ai-canvas/xxx，active 目录本身就叫 ai-canvas，
            // 因此去掉前面的 official/ 一层。
            const file = rel.startsWith("official/ai-canvas/")
              ? resolve(process.cwd(), "canvas-store", "active", rel.slice("official/".length))
              : resolve(process.cwd(), "public", rel);
            let body = readFileSync(file, "utf-8");

            // 官方 html 里的 ./xxx 需要指向 /official/xxx
            if (rel.endsWith(".html")) {
              body = body.replace(/(href|src)="\.\//g, '$1="/official/');
            }

            const ext = extname(file);
            res.setHeader("Content-Type", MIME[ext] || "application/octet-stream");
            // 关键：禁用缓存，保证每次都拿到磁盘最新内容
            res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
            res.setHeader("Pragma", "no-cache");
            res.end(body);
          } catch (err) {
            res.statusCode = 404;
            res.end(`not found: ${err}`);
          }
        });
      },
    },
  ],
});

# MORI 工作台（mori-workbench）

基于 Tauri 2 + 纯 TypeScript 手写 DOM 的本地 AI 创作工作台。

## 功能概览

- **无限画布**：原生画布引擎，节点卡片自由拖动、缩放、连线
- **内置 ComfyUI 页面**：同源 iframe 加载本地 ComfyUI，左侧栏镜像其工具入口
- **PhotoCraft 图像编辑器**：本地 Rust/egui → WebAssembly 构建，简体中文界面
- **豆包 CLI 多账号**：接入 `@bytedance/doubao-cli`，支持多账号隔离登录（扫码二维码内嵌显示）
- **豆包 Seedream 生图**：`Seedream 5.5` / `Seedream 4.5` / `Seedream 5.0 Flash`
- **内置开源浏览器**：Electron 44 多标签浏览器（`browser-app/`），默认打开豆包网页版，右键图片可直接导入无限画布
- **工程页面**：React Bits InfiniteMenu 风格的 WebGL 球面轮播项目库
- **DSH / 本地模型**：集成 DeepSeek Harness 与本地 llama.cpp / NInfer

## 目录结构

```
├── index.html               # 主窗口外壳
├── src/                     # 前端 TypeScript / CSS（纯手写 DOM）
│   ├── canvas/              # 无限画布引擎（CanvasEngine、store、generation-api…）
│   ├── shell.ts             # 外壳逻辑（侧栏、窗口按钮、页面切换）
│   ├── browser-app/          # （实为 ../browser-app）Electron 多标签浏览器
│   ├── doubao-cli-card.ts   # 豆包 CLI 多账号登录卡片
│   ├── infinite-menu.ts     # 工程页面（InfiniteMenu 移植）
│   └── ...
├── browser-app/             # 内置开源浏览器（Electron 44）
│   ├── main.cjs / renderer.cjs / preload.cjs / style.css
├── src-tauri/               # Tauri 2 Rust 后端
│   └── src/
│       ├── main.rs          # 窗口、命令注册
│       ├── doubao_cli.rs    # 豆包 CLI 多账号桥接
│       ├── canvas_bridge.rs # 画布状态桥接
│       └── ...
├── scripts/                 # 启动脚本（start-comfy.bat 等）
└── public/                  # 静态资源（图标、配置）
```

## 环境要求

- Node.js 20+
- Rust（stable，含 `wasm32-unknown-unknown` 可选）
- Tauri 2 依赖（WebView2）
- 本地 ComfyUI（可选，生成图片）
- 豆包 CLI：`npm install -g @bytedance/doubao-cli`
- Electron 运行时（内置浏览器需要，放在 `G:\xbaos-runtime\electron\dist\electron.exe`）

## 启动

```powershell
npm install
npx vite --port 1420
# 另开终端
cd src-tauri
cargo build
# 运行 G:\cargo-target2\debug\hypergryph-launcher.exe
```

## 内置组件（设置 → 通用 → 内置组件）

仓库自带 ComfyUI 前端（public/comfyui）与 PhotoCraft 前端+wasm（public/photocraft，wasm 走 Git LFS）。
换机器 clone 后，打开「设置 → 通用 → 内置组件」，点各项的「下载安装」即可补齐：

| 组件 | 说明 |
|---|---|
| PhotoCraft 图像编辑器 | 若 wasm 为 LFS 指针则从 GitHub LFS 媒体地址下载真实 wasm（约 118MB） |
| ComfyUI 画布生成后端 | 下载 ComfyUI 便携版 7z（约 1.9GB）并解压到项目上一级目录 |
| ComfyUI 生成网关 | 从仓库 gateway/ 复制到上一级目录 comfyui-gateway 并 
pm install |

模型权重、部分大资产仍不上传（见 .gitignore），需自行准备。

## 敏感配置

- 商汤 SenseNova API Key 不写死在源码：
  - 前端读取 `localStorage["mori:sensenova-key"]` 或构建期环境变量 `VITE_SENSENOVA_KEY`
  - Rust 生成 DSH profile 时读取环境变量 `SENSENOVA_API_KEY`
- 豆包登录态由本地 CLI 管理，不入库

## 缺失的运行时资产（体积过大，需自行准备）

以下目录已加入 `.gitignore`，克隆后需自行下载或生成：

- `src-tauri/llama-runtime/`、`src-tauri/ninfer/`、`src-tauri/kvmem/`、`src-tauri/llama-runtime-prism/` — 本地推理运行时
- `public/photocraft/app/`、`vendor/` — PhotoCraft wasm 产物
- `public/comfyui/`、`public/official/` — 内置软件前端静态产物
- `models/`、`*.gguf`、`*.safetensors` — 模型权重

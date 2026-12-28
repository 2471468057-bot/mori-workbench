@echo off
chcp 65001 >nul
cd /d "G:\_ref-mori-legacy\comfyui-gateway"
set CORS_ORIGINS=http://localhost:1420,http://127.0.0.1:1420,http://tauri.localhost
set COMFY_URL=http://127.0.0.1:8188
set COMFY_WORKFLOWS_DIR=G:\_ref-mori-legacy\comfyui-gateway\workflows
set COMFY_DIR=G:\_ref-mori-legacy\ComfyUI_windows_portable\ComfyUI
node src/server.js
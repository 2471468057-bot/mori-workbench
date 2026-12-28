# -*- coding: utf-8 -*-
"""把 Pixal3D 输出的 GLB 转成 DaVinci Resolve / Fusion 可导入的格式。
导出：
  1) OBJ + MTL + 贴图（Fusion 最通用）
  2) glTF 分离版（.gltf + .bin + 贴图）
"""
import os, shutil
import trimesh

SRC = r"G:\_ref-mori-legacy\hypergryph-launcher\stage-scene-model.glb"
OUT_DIR = r"G:\_ref-mori-legacy\hypergryph-launcher\stage-scene-for-davinci"
OBJ = os.path.join(OUT_DIR, "stage-scene.obj")
GLTF = os.path.join(OUT_DIR, "stage-scene.gltf")

os.makedirs(OUT_DIR, exist_ok=True)

print("加载 GLB...", flush=True)
scene = trimesh.load(SRC, force="scene")
print(f"  几何: {len(scene.geometry)} 个 mesh", flush=True)
for name, g in scene.geometry.items():
    print(f"    {name}: {len(g.vertices)} 顶点 / {len(g.faces)} 面", flush=True)

# 1) OBJ（trimesh 导出 OBJ 会同时生成 MTL 与贴图）
print("导出 OBJ + MTL + 贴图...", flush=True)
scene.export(OBJ)
print(f"  OBJ: {OBJ}", flush=True)

# 2) glTF 分离版
print("导出 glTF 分离版...", flush=True)
scene.export(GLTF)
print(f"  glTF: {GLTF}", flush=True)

print("\n输出目录内容:", flush=True)
for f in sorted(os.listdir(OUT_DIR)):
    p = os.path.join(OUT_DIR, f)
    if os.path.isfile(p):
        print(f"  {f}  {os.path.getsize(p)/1024:.0f} KB", flush=True)

# -*- coding: utf-8 -*-
"""用本地 ComfyUI 网关：文生图生成舞台场景底图，再图生 3D（Pixal3D）。"""
import base64, json, os, sys, time, urllib.request

GW = "http://127.0.0.1:8190"
TMP = os.environ.get("TEMP", "")

PROMPT = (
    "舞台 LED 大屏场景，正面平视视角。深色剧场舞台，三面由多块竖直 LED 屏组成："
    "左右两侧各有约五块向内折的侧屏，正后方约五块并排的主屏。"
    "屏上显示淡彩水墨风格的老街建筑场景，中间主屏有白色书法字与年份标注。"
    "舞台地面为深色木地板，前方有观众席台阶。单个完整场景，正面视角，"
    "干净背景，无人物，适合作 3D 重建，主体轮廓清晰。"
)


def post_json(path, payload, timeout=600):
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        GW + path, data=data, headers={"Content-Type": "application/json"}
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def step1_text_to_image():
    print("[1/2] 文生图（image-krea2-turbo）…", flush=True)
    t0 = time.time()
    res = post_json("/v1/images/generations", {
        "model": "image-krea2-turbo",
        "prompt": PROMPT,
        "size": "1024x1024",
        "n": 1,
        "quality": "1K",
        "response_format": "b64_json",
    })
    b64 = (res.get("data") or [{}])[0].get("b64_json", "")
    if not b64:
        raise RuntimeError("文生图没有返回图片")
    out = os.path.join(TMP, "mori-generated", "stage-scene-base.png")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, "wb") as f:
        f.write(base64.b64decode(b64))
    print(f"[1/2] 底图已保存: {out}  ({time.time()-t0:.0f}s)", flush=True)
    return out


def step2_image_to_3d(image_path):
    print("[2/2] 图生 3D（image-pixal3d-fast，约 5 分钟）…", flush=True)
    t0 = time.time()
    boundary = "----MoriBoundary12345"
    with open(image_path, "rb") as f:
        img = f.read()
    parts = []
    def field(name, value):
        parts.append(
            ("--" + boundary + "\r\n"
             f'Content-Disposition: form-data; name="{name}"\r\n\r\n'
             f"{value}\r\n").encode("utf-8")
        )
    field("model", "image-pixal3d-fast")
    field("fov", "49.13")
    field("response_format", "b64_json")
    parts.append(
        ("--" + boundary + "\r\n"
         'Content-Disposition: form-data; name="image"; filename="input.png"\r\n'
         "Content-Type: image/png\r\n\r\n").encode("utf-8")
    )
    parts.append(img)
    parts.append(("\r\n--" + boundary + "--\r\n").encode("utf-8"))
    body = b"".join(parts)
    req = urllib.request.Request(
        GW + "/v1/3d/generations", data=body,
        headers={"Content-Type": "multipart/form-data; boundary=" + boundary},
    )
    with urllib.request.urlopen(req, timeout=7200) as r:
        res = json.loads(r.read().decode("utf-8"))
    d = (res.get("data") or [{}])[0]
    glb = d.get("glb_base64") or d.get("b64_json") or ""
    if not glb:
        raise RuntimeError("3D 接口没有返回 GLB")
    out = os.path.join(TMP, "mori-generated", "stage-scene-model.glb")
    with open(out, "wb") as f:
        f.write(base64.b64decode(glb))
    print(f"[2/2] 模型已保存: {out}  ({len(glb)} b64 chars, {time.time()-t0:.0f}s)", flush=True)
    preview = d.get("preview_b64_json")
    if preview:
        pout = os.path.join(TMP, "mori-generated", "stage-scene-model-preview.png")
        with open(pout, "wb") as f:
            f.write(base64.b64decode(preview))
        print(f"[2/2] 预览图: {pout}", flush=True)
    print(f"STATS: {d.get('stats','')}", flush=True)
    return out


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "all"
    if mode in ("all", "image"):
        p = step1_text_to_image()
    else:
        p = os.path.join(TMP, "mori-generated", "stage-scene-base.png")
    if mode in ("all", "3d"):
        step2_image_to_3d(p)

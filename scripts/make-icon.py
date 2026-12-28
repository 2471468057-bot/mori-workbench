"""
生成 MORI 工作台的图标（软件本身的 logo）。

设计：深色圆角方块 + 青紫渐变的「无限」符号（∞）+ 外发光，
呼应「无限画布」这个主题，和画布的赛博朋克霓虹风格一致。

注意：图像编辑器（PhotoCraft）按钮用的是**它自己项目的原版图标**，
在 public/icons/photocraft-icon.svg，与本文件无关。

输出：
  src-tauri/icons/icon.ico        （多尺寸，Windows 用）
  src-tauri/icons/32x32.png
  src-tauri/icons/64x64.png
  src-tauri/icons/128x128.png
  src-tauri/icons/128x128@2x.png
  src-tauri/icons/icon.png        （256 源图）

用法： python scripts/make-icon.py
"""

import math
import os

from PIL import Image, ImageDraw, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ICON_DIR = os.path.join(ROOT, "src-tauri", "icons")

SS = 4
SIZE = 256
S = SIZE * SS

BG_TOP = (14, 17, 24)
BG_BOTTOM = (30, 38, 54)
CYAN = (64, 224, 255)
VIOLET = (168, 108, 255)


def rounded_mask(size: int, radius: int) -> Image.Image:
    m = Image.new("L", (size, size), 0)
    ImageDraw.Draw(m).rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=255)
    return m


def vertical_gradient(size: int, top, bottom) -> Image.Image:
    g = Image.new("RGB", (1, size))
    for y in range(size):
        t = y / max(1, size - 1)
        g.putpixel(
            (0, y),
            (
                round(top[0] + (bottom[0] - top[0]) * t),
                round(top[1] + (bottom[1] - top[1]) * t),
                round(top[2] + (bottom[2] - top[2]) * t),
            ),
        )
    return g.resize((size, size), Image.NEAREST)


def lemniscate_points(size: int, samples: int = 720):
    """伯努利双纽线（∞ 形），中心在画布正中。"""
    a = size * 0.315
    pts = []
    for i in range(samples + 1):
        t = i * 2 * math.pi / samples
        denom = 1 + math.sin(t) ** 2
        x = a * math.cos(t) / denom
        y = a * math.sin(t) * math.cos(t) / denom
        pts.append((size / 2 + x, size / 2 + y * 1.05))
    return pts


def gradient_stroke_mask(size: int, pts, width: int) -> Image.Image:
    m = Image.new("L", (size, size), 0)
    d = ImageDraw.Draw(m)
    d.line(pts, fill=255, width=width, joint="curve")
    r = width / 2
    for p in (pts[0], pts[-1]):
        d.ellipse([p[0] - r, p[1] - r, p[0] + r, p[1] + r], fill=255)
    return m


def horizontal_gradient(size: int, left, right) -> Image.Image:
    g = Image.new("RGB", (size, 1))
    for x in range(size):
        t = x / max(1, size - 1)
        g.putpixel(
            (x, 0),
            (
                round(left[0] + (right[0] - left[0]) * t),
                round(left[1] + (right[1] - left[1]) * t),
                round(left[2] + (right[2] - left[2]) * t),
            ),
        )
    return g.resize((size, size), Image.NEAREST)


def build(size: int) -> Image.Image:
    base = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    mask = rounded_mask(size, radius=round(size * 0.225))
    base.paste(vertical_gradient(size, BG_TOP, BG_BOTTOM), (0, 0), mask)

    hi = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ImageDraw.Draw(hi).ellipse(
        [-size * 0.35, -size * 0.62, size * 1.35, size * 0.42],
        fill=(90, 140, 220, 46),
    )
    hi = hi.filter(ImageFilter.GaussianBlur(size * 0.05))
    base = Image.alpha_composite(
        base, Image.composite(hi, Image.new("RGBA", (size, size), (0, 0, 0, 0)), mask)
    )

    pts = lemniscate_points(size)
    stroke_w = round(size * 0.062)
    stroke_mask = gradient_stroke_mask(size, pts, stroke_w)
    grad = horizontal_gradient(size, CYAN, VIOLET)

    glow_mask = stroke_mask.filter(ImageFilter.GaussianBlur(size * 0.035))
    glow = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    glow.paste(grad, (0, 0), glow_mask)
    glow.putalpha(glow_mask.point(lambda v: int(v * 0.85)))
    base = Image.alpha_composite(base, glow)

    body = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    body.paste(grad, (0, 0), stroke_mask)
    body.putalpha(stroke_mask)
    base = Image.alpha_composite(base, body)

    core_mask = stroke_mask.filter(ImageFilter.MinFilter(3))
    core = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    core.paste(Image.new("RGBA", (size, size), (235, 250, 255, 255)), (0, 0), core_mask)
    core.putalpha(core_mask.point(lambda v: int(v * 0.55)))
    base = Image.alpha_composite(base, core)

    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    out.paste(base, (0, 0), mask)
    return out


def main() -> None:
    os.makedirs(ICON_DIR, exist_ok=True)
    big = build(S)
    master = big.resize((SIZE, SIZE), Image.LANCZOS)

    sizes = [16, 24, 32, 48, 64, 128, 256]
    master.save(
        os.path.join(ICON_DIR, "icon.ico"),
        format="ICO",
        sizes=[(s, s) for s in sizes],
    )
    master.save(os.path.join(ICON_DIR, "icon.png"))
    for name, s in (
        ("32x32.png", 32),
        ("64x64.png", 64),
        ("128x128.png", 128),
        ("128x128@2x.png", 256),
    ):
        master.resize((s, s), Image.LANCZOS).save(os.path.join(ICON_DIR, name))

    print("icons written to", ICON_DIR)


if __name__ == "__main__":
    main()

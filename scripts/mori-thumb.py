#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
mori-thumb.py — 生成工作区文件的缩略图（Pillow）

用法: python mori-thumb.py <输入文件> <输出文件> <最大边长>

为什么需要它：
  工作区面板要显示很多文件的缩略图。直接把原图读成 base64 传给前端，
  一张 5MB 的图会变成 6.7MB 字符串，几百个文件就把内存撑爆、界面卡死。
  先在这里缩到 160px 再编码，体积能降到几十 KB。

视频不做抽帧（Pillow 不支持），由前端用 <video> 显示第一帧。
"""

import sys
import os

def main() -> int:
    if len(sys.argv) < 4:
        sys.stderr.write("usage: mori-thumb.py <in> <out> <max>\n")
        return 2
    src, dst, max_edge = sys.argv[1], sys.argv[2], int(sys.argv[3])
    if not os.path.isfile(src):
        return 1
    try:
        from PIL import Image
    except Exception as e:
        sys.stderr.write("no PIL: %s\n" % e)
        return 3
    try:
        # 只处理静态图的第一帧（gif 之类）
        with Image.open(src) as im:
            im.seek(0)
            # 透明 PNG 转 RGB 再存 JPEG，省体积
            if im.mode in ("RGBA", "LA", "P"):
                im = im.convert("RGBA")
                bg = Image.new("RGB", im.size, (16, 16, 20))
                bg.paste(im, mask=im.split()[-1])
                im = bg
            else:
                im = im.convert("RGB")
            im.thumbnail((max_edge, max_edge), Image.LANCZOS)
            os.makedirs(os.path.dirname(dst) or ".", exist_ok=True)
            im.save(dst, "JPEG", quality=78, optimize=True)
        return 0
    except Exception as e:
        sys.stderr.write("thumb failed: %s\n" % e)
        return 4

if __name__ == "__main__":
    sys.exit(main())

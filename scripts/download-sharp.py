# -*- coding: utf-8 -*-
"""分块并行下载 SHARP 模型，支持断点续传与大小校验。"""
import os, sys, urllib.request, threading, time

URL = "https://hf-mirror.com/apple/Sharp/resolve/main/sharp_2572gikvuh.pt"
DEST = r"G:\_ref-mori-legacy\ComfyUI_windows_portable\ComfyUI\models\sharp\sharp_2572gikvuh.pt"
TOTAL = 2809738232
CHUNK = 8 * 1024 * 1024  # 8MB 每块
PARTS = 8

os.makedirs(os.path.dirname(DEST), exist_ok=True)

def get_size():
    req = urllib.request.Request(URL, method="HEAD")
    with urllib.request.urlopen(req, timeout=30) as r:
        return int(r.headers.get("Content-Length", 0))

def worker(idx, parts_dir):
    start = idx * TOTAL // PARTS
    end = (idx + 1) * TOTAL // PARTS if idx < PARTS - 1 else TOTAL
    part = os.path.join(parts_dir, f"part{idx}")
    have = os.path.getsize(part) if os.path.exists(part) else 0
    if have >= end - start:
        print(f"part{idx}: already done", flush=True)
        return
    while True:
        try:
            req = urllib.request.Request(URL, headers={"Range": f"bytes={start + have}-{end - 1}"})
            with urllib.request.urlopen(req, timeout=60) as r, open(part, "ab") as f:
                while True:
                    buf = r.read(256 * 1024)
                    if not buf:
                        break
                    f.write(buf)
                    have += len(buf)
            if os.path.getsize(part) == end - start:
                print(f"part{idx}: done", flush=True)
                return
            have = os.path.getsize(part)
        except Exception as e:
            print(f"part{idx}: retry at {have} ({e})", flush=True)
            have = os.path.getsize(part) if os.path.exists(part) else 0
            time.sleep(2)

if __name__ == "__main__":
    # hf-mirror 不支持 HEAD（502），直接用已知大小
    print("using known size", TOTAL, flush=True)
    parts_dir = DEST + ".parts"
    os.makedirs(parts_dir, exist_ok=True)
    threads = [threading.Thread(target=worker, args=(i, parts_dir), daemon=True) for i in range(PARTS)]
    for t in threads: t.start()
    for t in threads: t.join()

    # 合并
    total_have = sum(os.path.getsize(os.path.join(parts_dir, f"part{i}")) for i in range(PARTS))
    print("total downloaded", total_have, "expect", TOTAL, flush=True)
    if total_have != TOTAL:
        print("INCOMPLETE", flush=True)
        sys.exit(1)
    with open(DEST, "wb") as out:
        for i in range(PARTS):
            with open(os.path.join(parts_dir, f"part{i}"), "rb") as f:
                while True:
                    buf = f.read(4 * 1024 * 1024)
                    if not buf: break
                    out.write(buf)
    print("MERGED", os.path.getsize(DEST), flush=True)

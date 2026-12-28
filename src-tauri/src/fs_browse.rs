//! fs_browse.rs — 供前端「工作区选择器」浏览目录
//!
//! 只读：列出指定目录下的子目录（不返回文件，减少噪音）。
//! 路径不存在 / 无权限时返回空数组并附带错误信息，前端降级为手动输入。

use serde::Serialize;
use std::path::Path;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    /// 相对根目录的路径（递归列出时才有，用于分组显示子目录）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rel_path: Option<String>,
    /// 层级深度（0 = 根目录下的内容，1 = 子目录…），前端按它缩进
    #[serde(skip_serializing_if = "Option::is_none")]
    pub depth: Option<u32>,
}

/// 列出目录下的子目录。
///
/// 只保留目录项：工作区选择器只需选择文件夹。
/// 排序：按名称不区分大小写升序，保证界面稳定。
#[tauri::command]
pub fn fs_read_dir(path: String) -> Result<Vec<DirEntry>, String> {
    let root = Path::new(&path);
    if !root.exists() {
        return Err(format!("目录不存在: {}", path));
    }
    if !root.is_dir() {
        return Err(format!("不是目录: {}", path));
    }

    let read = std::fs::read_dir(root).map_err(|e| format!("读取失败: {}", e))?;
    let mut out: Vec<DirEntry> = Vec::new();

    for entry in read.flatten() {
        let p = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        // 跳过隐藏/系统项噪音（. 开头）
        if name.starts_with('.') {
            continue;
        }
        // 目录判定要兼容三种情况：
        //   1) 普通目录          -> file_type().is_dir()
        //   2) symlink/junction 指向目录 -> file_type().is_symlink() 且 metadata() 跟随后为 dir
        //   3) metadata() 失败（权限） -> 退回名字/路径猜测，不能直接当文件
        let ft = entry.file_type().ok();
        let is_dir = match ft {
            Some(t) if t.is_dir() => true,
            Some(t) if t.is_symlink() => std::fs::metadata(&p).map(|m| m.is_dir()).unwrap_or(true),
            _ => std::fs::metadata(&p).map(|m| m.is_dir()).unwrap_or(false),
        };
        // 只保留媒体文件（图片/视频/音频/设计稿），纯文本（word/txt/代码）不列。
        // 目录一律保留（里面可能有媒体）。
        if !is_dir && !is_media_file(&name) {
            continue;
        }
        out.push(DirEntry {
            name,
            path: p.to_string_lossy().to_string(),
            is_dir,
            rel_path: None,
            depth: None,
        });
    }

    // 目录优先，同类按名称不区分大小写排序
    out.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(out)
}

/// 探测图片的像素尺寸（只返回宽高，不返回内容）。
///
/// 用途：拖入文件建卡时先拿到真实比例，卡片一建出来就是对的尺寸，
/// 不会出现「先 1:1 加载完再变成真实比例」的跳动。
#[tauri::command]
pub fn fs_probe_image_size(path: String) -> Result<(u32, u32), String> {
    let p = Path::new(&path);
    if !p.is_file() {
        return Err(format!("文件不存在: {}", path));
    }
    /*
     * 纯 Rust 解析图片头（PNG/JPEG/GIF/WebP/BMP），**不启动 Python**。
     *
     * 之前用 Pillow 起一个 python 进程来量尺寸，光是进程启动就要几百毫秒
     * 到好几秒 —— 拖入图片后卡片迟迟不出现就是这个原因（用户反馈"拖入好久才出现"）。
     * 读图片头是微秒级的，拖入瞬间就能建卡。
     */
    parse_image_size(p).ok_or_else(|| "无法读取图片尺寸".to_string())
}

/// 读图片文件头，返回 (宽, 高)。只读文件开头一小段，不加载整张图。
fn parse_image_size(p: &Path) -> Option<(u32, u32)> {
    use std::io::Read;
    let mut f = std::fs::File::open(p).ok()?;
    // 512KB 足够覆盖大多数图片的头部区域（JPEG 的 SOF 可能稍靠后）
    let mut buf = vec![0u8; 512 * 1024];
    let n = f.read(&mut buf).ok()?;
    buf.truncate(n);
    if buf.len() < 16 {
        return None;
    }

    // ---- PNG: 8 字节签名 + IHDR（宽高在偏移 16/20，大端）----
    if buf.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) && buf.len() >= 24 {
        let w = u32::from_be_bytes([buf[16], buf[17], buf[18], buf[19]]);
        let h = u32::from_be_bytes([buf[20], buf[21], buf[22], buf[23]]);
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }

    // ---- GIF: "GIF87a"/"GIF89a"，宽高在偏移 6/8（小端 u16）----
    if (buf.starts_with(b"GIF87a") || buf.starts_with(b"GIF89a")) && buf.len() >= 10 {
        let w = u16::from_le_bytes([buf[6], buf[7]]) as u32;
        let h = u16::from_le_bytes([buf[8], buf[9]]) as u32;
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }

    // ---- BMP: "BM"，宽高在偏移 18/22（小端 i32，高可能为负表示自上而下）----
    if buf.starts_with(b"BM") && buf.len() >= 26 {
        let w = i32::from_le_bytes([buf[18], buf[19], buf[20], buf[21]]);
        let h = i32::from_le_bytes([buf[22], buf[23], buf[24], buf[25]]);
        if w > 0 && h != 0 {
            return Some((w as u32, h.unsigned_abs()));
        }
    }

    // ---- WebP: "RIFF"...."WEBP" ----
    if buf.len() >= 30 && buf.starts_with(b"RIFF") && &buf[8..12] == b"WEBP" {
        match &buf[12..16] {
            // 有损 VP8：宽高在 VP8 帧头
            b"VP8 " => {
                // 找到 0x9d 0x01 0x2a 起始码后读宽高
                if let Some(pos) = find_sub(&buf[20..], &[0x9d, 0x01, 0x2a]) {
                    let base = 20 + pos + 3;
                    if base + 4 <= buf.len() {
                        let w = u16::from_le_bytes([buf[base], buf[base + 1]]) & 0x3fff;
                        let h = u16::from_le_bytes([buf[base + 2], buf[base + 3]]) & 0x3fff;
                        if w > 0 && h > 0 {
                            return Some((w as u32, h as u32));
                        }
                    }
                }
            }
            // 无损 VP8L：1 字节签名 0x2f 后 14 位宽高
            b"VP8L" => {
                if buf.len() >= 25 && buf[20] == 0x2f {
                    let b = &buf[21..25];
                    let bits = u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
                    let w = (bits & 0x3fff) + 1;
                    let h = ((bits >> 14) & 0x3fff) + 1;
                    return Some((w, h));
                }
            }
            // 扩展 VP8X：24 位宽高（减 1）
            b"VP8X" => {
                if buf.len() >= 30 {
                    let w = 1 + ((buf[24] as u32) | ((buf[25] as u32) << 8) | ((buf[26] as u32) << 16));
                    let h = 1 + ((buf[27] as u32) | ((buf[28] as u32) << 8) | ((buf[29] as u32) << 16));
                    return Some((w, h));
                }
            }
            _ => {}
        }
    }

    // ---- JPEG: 扫描 SOF0..SOF15 段取宽高 ----
    if buf.starts_with(&[0xFF, 0xD8]) {
        let mut i = 2usize;
        while i + 9 < buf.len() {
            if buf[i] != 0xFF {
                i += 1;
                continue;
            }
            let marker = buf[i + 1];
            // 跳过填充 0xFF
            if marker == 0xFF {
                i += 1;
                continue;
            }
            // 无长度字段的标记
            if (0xD0..=0xD9).contains(&marker) || marker == 0x01 {
                i += 2;
                continue;
            }
            let len = u16::from_be_bytes([buf[i + 2], buf[i + 3]]) as usize;
            // SOF0..SOF15（排除 0xC4 DHT / 0xC8 / 0xCC DAC）
            if (0xC0..=0xCF).contains(&marker) && marker != 0xC4 && marker != 0xC8 && marker != 0xCC {
                if i + 9 < buf.len() {
                    let h = u16::from_be_bytes([buf[i + 5], buf[i + 6]]) as u32;
                    let w = u16::from_be_bytes([buf[i + 7], buf[i + 8]]) as u32;
                    if w > 0 && h > 0 {
                        return Some((w, h));
                    }
                }
            }
            i += 2 + len;
        }
    }

    None
}

/// 在 haystack 里找 needle 第一次出现的位置
fn find_sub(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// 取目录指纹：用于检测目录内容有没有变化（工作区自动刷新用）。
///
/// 指纹 = 该目录下所有「媒体文件 + 子目录」的「名字 + 大小 + 修改时间」的汇总哈希。
/// 只 stat 不读文件内容，很快；内容没变就返回同样的值，前端就不用重绘。
#[tauri::command]
pub fn fs_dir_fingerprint(path: String) -> Result<String, String> {
    let root = Path::new(&path);
    if !root.is_dir() {
        return Err(format!("不是目录: {}", path));
    }
    fn walk(dir: &Path, acc: &mut Vec<(String, u64, u64)>) {
        let Ok(read) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in read.flatten() {
            let p = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            let Ok(meta) = std::fs::metadata(&p) else {
                continue;
            };
            if meta.is_dir() {
                acc.push((format!("D:{}", name), 0, 0));
                walk(&p, acc);
            } else if is_media_file(&name) {
                let mtime = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                acc.push((format!("F:{}", name), meta.len(), mtime));
            }
        }
    }
    let mut items: Vec<(String, u64, u64)> = Vec::new();
    walk(root, &mut items);
    items.sort();

    // 把 (名字, 大小, 时间) 混成一个 u64 指纹
    let mut h: u64 = 0xcbf29ce484222325;
    let mut mix = |v: u64| {
        h ^= v;
        h = h.wrapping_mul(0x100000001b3);
    };
    for (name, size, mtime) in &items {
        for b in name.as_bytes() {
            mix(*b as u64);
        }
        mix(*size);
        mix(*mtime);
    }
    Ok(format!("{:016x}-{}", h, items.len()))
}

/// 工作区面板只关心这些类型：图片 / 视频 / 音频 / 设计稿。
/// 其它（word、txt、代码…）不列出来，界面更干净。
pub fn is_media_file(name: &str) -> bool {
    const EXT: &[&str] = &[
        "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif", "ico", "tif", "tiff", "psd",
        "ai",
        "mp4", "webm", "mov", "m4v", "avi", "mkv", "wmv", "flv",
        "mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "aiff",
    ];
    let lower = name.to_ascii_lowercase();
    match lower.rsplit('.').next() {
        Some(ext) if !ext.is_empty() && ext != lower => EXT.contains(&ext),
        _ => false,
    }
}

/// 递归列出目录树（含子目录节点，保留层级），供工作区面板像资源管理器那样展示。
///
/// 之前是「把所有文件平铺成一个列表」，子目录结构丢了，看起来很乱。
/// 现在每个条目带 depth（层级深度）和 is_dir（是不是目录），
/// 前端按 depth 缩进就能还原出文件夹树。
///
/// 只返回「媒体 + 常用文档」类型，其余（.doc/.txt 等纯文本）直接跳过 ——
/// 工作区面板是给创作用的，不需要列出所有文件。
#[tauri::command]
pub fn fs_read_tree(path: String, max_nodes: Option<usize>) -> Result<Vec<DirEntry>, String> {
    let root = Path::new(&path);
    if !root.exists() {
        return Err(format!("目录不存在: {}", path));
    }
    if !root.is_dir() {
        return Err(format!("不是目录: {}", path));
    }
    let limit = max_nodes.unwrap_or(800);

    /// 工作区面板只关心媒体类型，其余不列出来（见 is_media_file）
    fn wanted(name: &str) -> bool {
        is_media_file(name)
    }

    fn walk(dir: &Path, depth: usize, out: &mut Vec<DirEntry>, limit: usize) {
        if out.len() >= limit {
            return;
        }
        let Ok(read) = std::fs::read_dir(dir) else {
            return;
        };
        let mut items: Vec<_> = read.flatten().collect();
        // 目录优先、名称不区分大小写排序（和资源管理器一致）
        items.sort_by_key(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
            (std::cmp::Reverse(is_dir), name.to_lowercase())
        });

        // 先看看这个目录里有没有「想显示」的东西；没有就不显示这个目录本身
        let mut kept_children: Vec<(std::path::PathBuf, String, bool)> = Vec::new();
        for entry in &items {
            let p = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            let ft = entry.file_type().ok();
            let is_dir = match ft {
                Some(t) if t.is_dir() => true,
                Some(t) if t.is_symlink() => {
                    std::fs::metadata(&p).map(|m| m.is_dir()).unwrap_or(false)
                }
                _ => std::fs::metadata(&p).map(|m| m.is_dir()).unwrap_or(false),
            };
            if is_dir {
                kept_children.push((p, name, true));
            } else if wanted(&name) {
                kept_children.push((p, name, false));
            }
        }
        if kept_children.is_empty() {
            return;
        }
        // 这个目录有内容 → 目录本身作为一条记录（根目录不记录）
        if depth > 0 {
            let dir_name = dir
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
            out.push(DirEntry {
                name: dir_name,
                path: dir.to_string_lossy().to_string(),
                is_dir: true,
                rel_path: None,
                depth: Some(depth as u32),
            });
        }

        for (p, name, is_dir) in kept_children {
            if out.len() >= limit {
                return;
            }
            if is_dir {
                walk(&p, depth + 1, out, limit);
            } else {
                out.push(DirEntry {
                    name,
                    path: p.to_string_lossy().to_string(),
                    is_dir: false,
                    rel_path: None,
                    depth: Some((depth + 1) as u32),
                });
            }
        }
    }

    let mut out = Vec::new();
    walk(root, 0, &mut out, limit);
    Ok(out)
}

/// 判断路径是否存在且是目录（供「选择此文件夹」校验）。
#[tauri::command]
pub fn fs_is_dir(path: String) -> bool {
    Path::new(&path).is_dir()
}

/// 常用位置：桌面 + 所有可用的磁盘根目录。
#[derive(Serialize)]
pub struct QuickPlace {
    /// 显示名，如「桌面」「本地磁盘 (C:)」
    pub label: String,
    /// 实际路径，如 C:\ 、D:\
    pub path: String,
    /// 图标类型：desktop / drive
    pub kind: String,
}

/// 返回左侧「常用」区需要的位置：桌面与所有硬盘根目录。
///
/// 桌面路径优先取 %USERPROFILE%\Desktop；不存在则回退 %USERPROFILE%。
/// 磁盘枚举不依赖第三方 crate：用 GetLogicalDrives 的等价做法，
/// 即遍历 A..Z，检查 "<盘符>:\" 是否为目录。
#[tauri::command]
pub fn fs_quick_places() -> Vec<QuickPlace> {
    let mut out: Vec<QuickPlace> = Vec::new();

    // 桌面
    if let Ok(profile) = std::env::var("USERPROFILE") {
        let desktop = Path::new(&profile).join("Desktop");
        if desktop.is_dir() {
            out.push(QuickPlace {
                label: "桌面".to_string(),
                path: desktop.to_string_lossy().to_string(),
                kind: "desktop".to_string(),
            });
        }
    }

    // 所有磁盘
    for letter in b'A'..=b'Z' {
        let root = format!("{}:\\", letter as char);
        let p = Path::new(&root);
        if p.is_dir() {
            // 尝试读取卷标做显示名，失败则给通用名
            out.push(QuickPlace {
                label: format!("本地磁盘 ({})", letter as char),
                path: root,
                kind: "drive".to_string(),
            });
        }
    }

    out
}

/// 读取本地图片/视频文件，返回可直接放进 <img src> / <video src> 的 data URL。
///
/// 为什么不用 asset 协议（convertFileSrc）：
/// Tauri 2 的 asset:// 需要在 capabilities 里精确授权路径 scope，
/// 且 CSP 与自定义协议在不同 WebView2 版本下行为不一致，
/// 容易出现「URL 生成了但加载失败」（破图）。走 IPC 读文件更可控。
///
/// 只接受常见的图片/视频扩展名，避免被当成任意文件读取通道。
#[tauri::command]
pub fn fs_read_media_data_url(path: String) -> Result<String, String> {
    let p = std::path::Path::new(&path);
    if !p.is_file() {
        return Err(format!("文件不存在: {}", path));
    }
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();

    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "m4v" => "video/x-m4v",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        // 3D 高斯泼溅 PLY：给查看器读原始字节（走 blob URL，绕开 asset 协议的 CORS）
        "ply" => "application/octet-stream",
        _ => return Err(format!("不支持的文件类型: .{}", ext)),
    };

    let bytes = std::fs::read(p).map_err(|e| format!("读取失败: {}", e))?;
    // 单文件上限 512 MB，避免误读巨大文件把内存撑爆
    if bytes.len() > 512 * 1024 * 1024 {
        return Err("文件过大（>512MB）".to_string());
    }
    let b64 = base64_encode(&bytes);
    Ok(format!("data:{};base64,{}", mime, b64))
}

/// 直接返回文件原始字节（Raw IPC）。
///
/// 为什么要单独一条命令：高斯 PLY 动辄几十 MB，走 `fs_read_media_data_url`
/// 会先 base64（体积 +33%）再在前端 `atob` 逐字符解码，刷新页面时明显卡顿。
/// 返回 `ipc::Response` 时 Tauri 直接以 ArrayBuffer 交给 JS，没有编码开销。
#[tauri::command]
pub fn fs_read_bytes(path: String) -> Result<tauri::ipc::Response, String> {
    let p = std::path::Path::new(&path);
    if !p.is_file() {
        return Err(format!("文件不存在: {}", path));
    }
    let bytes = std::fs::read(p).map_err(|e| format!("读取失败: {}", e))?;
    // 单文件上限 512 MB，避免误读巨大文件把内存撑爆
    if bytes.len() > 512 * 1024 * 1024 {
        return Err("文件过大（>512MB）".to_string());
    }
    Ok(tauri::ipc::Response::new(bytes))
}

/// 标准 base64 编码（不引入额外 crate，自己实现）。
fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((input.len() + 2) / 3 * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 63) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// 标准 base64 解码（忽略空白，支持 padding）。
fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    fn val(c: u8) -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some((c - b'A') as u32),
            b'a'..=b'z' => Some((c - b'a') as u32 + 26),
            b'0'..=b'9' => Some((c - b'0') as u32 + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let mut out = Vec::with_capacity(input.len() / 4 * 3);
    let mut buf: u32 = 0;
    let mut bits = 0;
    for &c in input.as_bytes() {
        if c == b'=' || c.is_ascii_whitespace() {
            continue;
        }
        let v = val(c).ok_or_else(|| format!("非法 base64 字符: {}", c as char))? as u32;
        buf = (buf << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    Ok(out)
}

/// 把前端生成的图片（base64）写到临时目录，返回绝对路径。
///
/// 画布卡片通过 asset 协议加载本地文件，所以生成结果先落盘而不是直接塞 data URL：
/// 避免几 MB 的 base64 进入 DOM 后被 WebView 丢弃解码结果（黑图）。
#[tauri::command]
pub fn fs_save_generated_image(base64_data: String, ext: Option<String>) -> Result<String, String> {
    // 允许传入完整的 data URL（data:image/png;base64,xxx）
    let raw = if let Some(idx) = base64_data.find(";base64,") {
        &base64_data[idx + 8..]
    } else {
        &base64_data
    };
    let bytes = base64_decode(raw)?;

    let ext = ext
        .map(|e| e.trim_start_matches('.').to_ascii_lowercase())
        .filter(|e| matches!(e.as_str(), "png" | "jpg" | "jpeg" | "webp"))
        .unwrap_or_else(|| "png".to_string());

    let dir = std::env::temp_dir().join("mori-generated");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建目录失败: {}", e))?;

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = dir.join(format!("gen-{}.{}", stamp, ext));
    std::fs::write(&path, &bytes).map_err(|e| format!("写入失败: {}", e))?;
    Ok(path.to_string_lossy().to_string())
}

/// 把外部拖入文件的字节存成临时文件，返回路径。
///
/// 背景：tauri.conf.json 里 `dragDropEnabled: false`（为了页内 HTML5 拖放能用），
/// 外部文件拖进来时 `File` 对象**拿不到磁盘路径**（Tauri 2.12 没有 getPathForFile）。
/// 所以前端把文件字节发过来，这里落成临时文件，后续照常按路径建卡。
///
/// 性能要点（重要）：
///   · **必须走 Raw IPC body** —— Tauri 的 `invoke(cmd, { data: Uint8Array })`
///     会在前端把 Uint8Array 用 `Array.from` 转成**数字数组**再 `JSON.stringify`，
///     一张 5MB 的图要生成几百万字符的 JSON 字符串，主线程直接卡死几百毫秒到数秒。
///     改成 `invoke(cmd, bytes)`（顶层直接传 Uint8Array）：Tauri 会以
///     `application/octet-stream` 把原始字节直接作为 fetch body，零序列化开销。
///   · 文件名放在 URL query 里（`?name=xxx`），Rust 端从请求路径解析。
///   · `async + spawn_blocking` —— 写盘是阻塞 IO，不能占主线程。
#[tauri::command]
pub async fn fs_import_bytes(request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let file_name = request
        .headers()
        .get("x-mori-file-name")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| percent_decode(s))
        .unwrap_or_else(|| "imported.bin".to_string());
    let data = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        _ => return Err("期望原始二进制请求体".to_string()),
    };
    tauri::async_runtime::spawn_blocking(move || fs_import_bytes_blocking(data, file_name))
        .await
        .map_err(|e| format!("导入文件失败: {e}"))?
}

/// 极简 percent-decode（文件名经 encodeURIComponent 编码后放进 header）。
fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = &input[i + 1..i + 3];
            if let Ok(v) = u8::from_str_radix(hex, 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).ok()
}

/// 真正的落盘逻辑（在后台线程跑）。
pub fn fs_import_bytes_blocking(data: Vec<u8>, file_name: String) -> Result<String, String> {
    if data.is_empty() {
        return Err("文件内容为空".to_string());
    }

    // 保留原扩展名（小写），没有就按 bin
    let ext = std::path::Path::new(&file_name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .filter(|e| !e.is_empty() && e.len() <= 8)
        .unwrap_or_else(|| "bin".to_string());

    let dir = std::env::temp_dir().join("mori-imported");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建目录失败: {}", e))?;

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    // 文件名里带上原始主名，方便识别（去掉路径分隔符和非法字符）
    let stem: String = std::path::Path::new(&file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("file")
        .chars()
        .filter(|c| !matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .take(40)
        .collect();
    let path = dir.join(format!("{}-{}.{}", stamp, stem, ext));
    std::fs::write(&path, &data).map_err(|e| format!("写入失败: {}", e))?;
    Ok(path.to_string_lossy().to_string())
}

/// 把外部拖入文件的字节存成临时文件，返回路径（base64 版本，保留兼容）。
#[tauri::command]
pub async fn fs_import_file(base64_data: String, file_name: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let raw = if let Some(idx) = base64_data.find(";base64,") {
            &base64_data[idx + 8..]
        } else {
            &base64_data
        };
        let bytes = base64_decode(raw)?;
        fs_import_bytes_blocking(bytes, file_name)
    })
    .await
    .map_err(|e| format!("导入文件失败: {e}"))?
}

/// 保存摄像机录制的 WebM 视频（接收 base64）。
#[tauri::command]
pub fn fs_save_video(base64_data: String) -> Result<String, String> {
    let raw = if let Some(idx) = base64_data.find(";base64,") {
        &base64_data[idx + 8..]
    } else {
        &base64_data
    };
    let bytes = base64_decode(raw)?;
    let dir = std::env::temp_dir().join("mori-generated");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建目录失败: {}", e))?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = dir.join(format!("city-shot-{}.webm", stamp));
    std::fs::write(&path, &bytes).map_err(|e| format!("写入失败: {}", e))?;
    Ok(path.to_string_lossy().to_string())
}

/// 另存为：弹系统保存对话框，把源文件复制到用户选定的位置。
/// 返回 Ok(Some(目标路径)) 或 Ok(None)（用户取消）。
#[tauri::command]
pub fn fs_export_file(src_path: String, suggested_name: String) -> Result<Option<String>, String> {
    let src = Path::new(&src_path);
    if !src.exists() {
        return Err(format!("源文件不存在: {}", src_path));
    }
    let mut dlg = rfd::FileDialog::new();
    let name = Path::new(&suggested_name)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "download".to_string());
    dlg = dlg.set_file_name(&name);
    if let Some(parent) = src.parent() {
        dlg = dlg.set_directory(parent);
    }
    match dlg.save_file() {
        Some(dest) => {
            if dest != src {
                std::fs::copy(src, &dest).map_err(|e| format!("保存失败: {}", e))?;
            }
            Ok(Some(dest.to_string_lossy().to_string()))
        }
        None => Ok(None),
    }
}

/// 选择文件夹（供「工作区」路径选择用）。
#[tauri::command]
pub fn fs_pick_folder() -> Result<Option<String>, String> {
    match rfd::FileDialog::new().pick_folder() {
        Some(p) => Ok(Some(p.to_string_lossy().to_string())),
        None => Ok(None),
    }
}

/// 用系统默认程序打开文件（工作区里点非媒体文件时用）。
/// 静默启动，不弹控制台窗口。
#[tauri::command]
pub fn fs_open_with_default(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    if !p.is_file() {
        return Err(format!("文件不存在: {}", path));
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("cmd")
            .args(["/C", "start", "", &p.to_string_lossy()])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("打开失败: {}", e))?;
    }
    #[cfg(not(windows))]
    {
        std::process::Command::new("open")
            .arg(p)
            .spawn()
            .map_err(|e| format!("打开失败: {}", e))?;
    }
    Ok(())
}

/// 生成缩略图并返回 dataURL（工作区面板用）。
///
/// 为什么不用原图：直接读原图 base64，一张 5MB 图会变成 6.7MB 字符串，
/// 几百个文件就把前端内存撑爆、界面卡死。这里先缩到 160px 再编码，
/// 体积能降到几十 KB。缩略图按「源文件 mtime + 尺寸」缓存到临时目录，
/// 同一文件再次显示直接命中缓存。
#[tauri::command]
pub async fn fs_make_thumbnail(path: String, max_edge: Option<u32>) -> Result<String, String> {
    /*
     * 必须 async + spawn_blocking：
     *   解码/缩放/写盘都是阻塞操作，同步命令会在主线程执行 →
     *   拖入图片时整个窗口卡住（用户反馈"首次导入就很卡"）。
     * 改成后台线程执行后 UI 完全不受影响。
     */
    tauri::async_runtime::spawn_blocking(move || fs_make_thumbnail_blocking(path, max_edge))
        .await
        .map_err(|e| format!("缩略图任务失败: {e}"))?
}

/// 生成缩略图的真实实现（纯 Rust，不启动 Python，可在后台线程运行）。
fn fs_make_thumbnail_blocking(path: String, max_edge: Option<u32>) -> Result<String, String> {
    let p = Path::new(&path);
    if !p.is_file() {
        return Err(format!("文件不存在: {}", path));
    }
    let max_edge = max_edge.unwrap_or(160).clamp(32, 740);

    // 缓存键：源路径 + 修改时间 + 尺寸（与旧版一致，已有缓存继续有效）
    let meta = std::fs::metadata(p).map_err(|e| format!("读取失败: {}", e))?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let key = format!(
        "{:x}_{:x}_{}",
        fnv1a(path.as_bytes()),
        mtime,
        max_edge
    );
    let cache_dir = std::env::temp_dir().join("mori-thumbs");
    let cache_path = cache_dir.join(format!("{}.jpg", key));

    // 命中缓存：直接读（微秒级）
    if let Ok(bytes) = std::fs::read(&cache_path) {
        if !bytes.is_empty() {
            return Ok(format!(
                "data:image/jpeg;base64,{}",
                base64_encode(&bytes)
            ));
        }
    }

    let _ = std::fs::create_dir_all(&cache_dir);

    /*
     * 纯 Rust 解码 + 缩放 + 编码：
     *   · image crate 原生解码 jpeg/png/bmp，微秒~毫秒级；
     *   · 太小的图不用缩放（resize 会更糊）；
     *   · 编码统一用 JPEG 质量 82（体积远小于 PNG，视觉足够）。
     * 完全不依赖 Python，首次导入也不再卡。
     */
    let img = image::open(p).map_err(|e| format!("解码图片失败: {e}"))?;
    let (w, h) = (img.width(), img.height());
    let scaled = if w > max_edge || h > max_edge {
        img.thumbnail(max_edge, max_edge)
    } else {
        img
    };
    let rgb = scaled.to_rgb8();
    let mut out = Vec::new();
    let mut cursor = std::io::Cursor::new(&mut out);
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut cursor, 82);
    encoder
        .encode(
            rgb.as_raw(),
            rgb.width(),
            rgb.height(),
            image::ExtendedColorType::Rgb8,
        )
        .map_err(|e| format!("编码缩略图失败: {e}"))?;
    drop(cursor);

    let _ = std::fs::write(&cache_path, &out);
    Ok(format!("data:image/jpeg;base64,{}", base64_encode(&out)))
}

/// FNV-1a 哈希（用来做缓存文件名）
fn fnv1a(data: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in data {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

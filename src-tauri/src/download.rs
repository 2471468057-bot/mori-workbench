//! 模型文件下载 / 目录操作。
//!
//! 原属已移除的推理桥接模块；这几个命令与推理后端无关，独立成模块供前端
//! 下载弹窗继续使用（后续切换 NInfer 时仍复用）。

use std::path::PathBuf;
use std::process::{Command, Stdio};

/// 返回文件当前大小（字节）；文件不存在返回 0。前端据此轮询下载进度。
#[tauri::command]
pub fn download_size(path: String) -> u64 {
    std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0)
}

/// 用系统 curl.exe 下载文件到指定目录。
///
/// 下载在后台进行，前端用 download_size 轮询进度。
#[tauri::command]
pub fn download_start(url: String, dir: String, filename: String) -> Result<String, String> {
    // dir 为空时用默认目录：<用户文档>/MORI/models
    let dir_path = if dir.trim().is_empty() {
        let home = std::env::var("USERPROFILE").unwrap_or_else(|_| ".".to_string());
        PathBuf::from(home).join("Documents").join("MORI").join("models")
    } else {
        PathBuf::from(dir.trim())
    };
    std::fs::create_dir_all(&dir_path).map_err(|e| format!("创建目录失败: {e}"))?;
    let target = dir_path.join(&filename);

    let mut cmd = Command::new("curl.exe");
    cmd.arg("-L")
        .arg("--fail")
        .arg("-C")
        .arg("-")
        .arg("--retry")
        .arg("3")
        .arg("-o")
        .arg(&target)
        .arg(&url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.spawn().map_err(|e| format!("启动下载失败: {e}"))?;
    Ok(target.to_string_lossy().to_string())
}

/// 在资源管理器中打开下载目录。
#[tauri::command]
pub fn reveal_path(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    let target = if p.is_file() {
        p.parent().map(|d| d.to_path_buf()).unwrap_or(p.clone())
    } else {
        p
    };
    if !target.exists() {
        return Err("路径不存在".to_string());
    }
    Command::new("explorer.exe")
        .arg(target)
        .spawn()
        .map_err(|e| format!("打开文件夹失败: {e}"))?;
    Ok(())
}

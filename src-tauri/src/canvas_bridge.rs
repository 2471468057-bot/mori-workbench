//! canvas_bridge.rs — Agent 操控无限画布的文件桥
//!
//! 协议（都在 <workspace>/.mori/ 下，纯文件，不依赖网络或 IPC）：
//!
//!   canvas.jsonl          Agent 追加命令，一行一个 JSON
//!   canvas-state.json     前端定期回写的画布快照（节点/连线/相机）
//!   canvas-results.jsonl  前端执行结果，一行一个 JSON
//!
//! 为什么用文件：DSH 运行时是独立进程，只有 fs/pwsh 工具，
//! 用文件交换是最简单、可审计、能跨进程的方式。

use serde::Serialize;
use std::io::Write;
use std::path::{Path, PathBuf};

#[derive(Serialize)]
pub struct CanvasDirs {
    pub dir: String,
    pub commands: String,
    pub state: String,
    pub results: String,
}

fn mori_dir(workspace: &str) -> PathBuf {
    Path::new(workspace).join(".mori")
}

fn ensure_dir(workspace: &str) -> Result<PathBuf, String> {
    let dir = mori_dir(workspace);
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建工作区 .mori 目录失败: {e}"))?;
    Ok(dir)
}

/// 返回三个协议文件的绝对路径，供前端/说明文本使用。
#[tauri::command]
pub fn canvas_paths(workspace: String) -> Result<CanvasDirs, String> {
    let dir = ensure_dir(&workspace)?;
    Ok(CanvasDirs {
        dir: dir.display().to_string(),
        commands: dir.join("canvas.jsonl").display().to_string(),
        state: dir.join("canvas-state.json").display().to_string(),
        results: dir.join("canvas-results.jsonl").display().to_string(),
    })
}

/// 读取并清空命令队列。
///
/// 返回非空的行；读完后把文件清空（等价于消费）。
/// 空文件返回空数组。
#[tauri::command]
pub fn canvas_take_commands(workspace: String) -> Result<Vec<String>, String> {
    let dir = ensure_dir(&workspace)?;
    let file = dir.join("canvas.jsonl");
    if !file.is_file() {
        return Ok(Vec::new());
    }

    let text = std::fs::read_to_string(&file).map_err(|e| format!("读取画布命令失败: {e}"))?;
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }

    let lines: Vec<String> = text
        .lines()
        // PowerShell 的 Add-Content -Encoding UTF8 会写 BOM，
        // 直接 JSON.parse 会报 "Unexpected token '\u{feff}'"，这里剥掉
        .map(|l| l.trim().trim_start_matches('\u{feff}').trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();

    // 消费后清空，避免重复执行
    std::fs::write(&file, b"").map_err(|e| format!("清空画布命令失败: {e}"))?;
    Ok(lines)
}

/// 前端回写画布状态快照（覆盖写）。
#[tauri::command]
pub fn canvas_write_state(workspace: String, state: String) -> Result<(), String> {
    let dir = ensure_dir(&workspace)?;
    std::fs::write(dir.join("canvas-state.json"), state.as_bytes())
        .map_err(|e| format!("写入画布状态失败: {e}"))
}

/// 追加一条执行结果，供 Agent 读取。
#[tauri::command]
pub fn canvas_append_result(workspace: String, line: String) -> Result<(), String> {
    let dir = ensure_dir(&workspace)?;
    let file = dir.join("canvas-results.jsonl");
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file)
        .map_err(|e| format!("打开结果文件失败: {e}"))?;
    writeln!(f, "{line}").map_err(|e| format!("写入结果失败: {e}"))
}

/// 清空结果文件（Agent 处理完后可调用）。
#[tauri::command]
pub fn canvas_clear_results(workspace: String) -> Result<(), String> {
    let dir = ensure_dir(&workspace)?;
    std::fs::write(dir.join("canvas-results.jsonl"), b"")
        .map_err(|e| format!("清空结果失败: {e}"))
}
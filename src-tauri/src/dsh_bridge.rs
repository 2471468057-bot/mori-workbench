//! DSH 内核桥（dsh_bridge）
//!
//! 目标：把 DeepSeek Harness 的 agent 内核内置进 MORI 工作台，不依赖 MCP、不依赖
//! 外部服务，全部在软件进程内完成，并保留软件内的会话窗口。
//!
//! 结构：
//! - 画布 iframe 与外壳同源，前端直接 invoke 本模块命令；
//! - 本模块用内置 node/node.exe 启动 `@deepseek-ai/dsh --profile sdk`，
//!   该 profile 通过 stdio 提供换行分帧的 JSON-RPC 2.0；
//! - 运行时输出不推事件，而是进入有界队列，由前端 `dsh_poll` 按游标拉取。
//!   这样避免了跨 iframe 的 Tauri 事件回调注册，协议面最小。
//!
//! 关键边界：
//! - stdout 只承载 JSON-RPC 帧；stderr 单独收集末尾若干行供诊断。
//! - 单实例：同一时刻只跑一个运行时进程，重复启动复用已有进程。
//! - 请求 id 由后端统一分配，前端按返回的 id 关联响应。

use base64::Engine as _;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{Manager, State};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 队列上限：只保留最近若干帧，防止前端不读时无限增长。
const QUEUE_LIMIT: usize = 4096;
/// stderr 末尾保留行数。
const STDERR_LIMIT: usize = 40;

/// 运行时进程与读写句柄。
struct Runtime {
    child: Child,
    stdin: ChildStdin,
    next_id: AtomicU64,
}

/// 桥接状态。
#[derive(Default)]
pub struct BridgeState {
    runtime: Mutex<Option<Arc<Mutex<Runtime>>>>,
    /// 待前端拉取的 JSON-RPC 帧。
    queue: Arc<Mutex<VecDeque<Value>>>,
    /// 已入队帧总数，前端据此判断是否有新数据。
    cursor: Arc<AtomicU64>,
    stderr_tail: Arc<Mutex<Vec<String>>>,
    runtime_dir: Mutex<Option<PathBuf>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatus {
    running: bool,
    pid: Option<u32>,
    runtime_dir: Option<String>,
    cursor: u64,
    stderr_tail: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PollResult {
    /// 本批帧；为空表示暂无新数据。
    frames: Vec<Value>,
    /// 下次调用应传入的游标。
    cursor: u64,
}

/// 候选运行时目录：打包资源、可执行文件邻域、工作区根。
fn runtime_candidates(app_dir: Option<PathBuf>) -> Vec<PathBuf> {
    let mut list = Vec::new();
    if let Some(dir) = app_dir {
        list.push(dir.join("agent-runtime"));
        list.push(dir.join("resources").join("agent-runtime"));
        let mut cursor = Some(dir.as_path());
        while let Some(current) = cursor {
            list.push(current.join("agent-runtime"));
            cursor = current.parent();
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        list.push(cwd.join("agent-runtime"));
        let mut cursor = Some(cwd.as_path());
        while let Some(current) = cursor {
            list.push(current.join("agent-runtime"));
            cursor = current.parent();
        }
    }
    list
}

fn is_runtime_dir(dir: &Path) -> bool {
    dir.join("node_modules")
        .join("@deepseek-ai")
        .join("dsh")
        .join("package.json")
        .is_file()
}

/// 运行时目录必须自带 profile 配置（含 .dsh-home/profiles/sdk）。
///
/// 只看 node_modules 会误命中构建目录下的同名副本（如 cargo-target/debug/agent-runtime），
/// 而那里没有我们配好的 profile，会导致 provider 路由不生效。
fn has_sdk_profile(dir: &Path) -> bool {
    dir.join(".dsh-home")
        .join("profiles")
        .join("sdk")
        .join("package.json")
        .is_file()
}

/// 去掉 Windows 的 `\\?\` 扩展长度前缀。
///
/// Tauri 的 `resource_dir()` 会返回扩展长度路径。Node 在解析入口时会对该路径做
/// realpath，遇到 `\\?\G:\...` 会以 `EISDIR: lstat 'G:'` 崩溃退出。传给 node 的
/// 可执行文件路径、脚本路径与工作目录都必须先规范化。
fn normalize_path(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    let trimmed = if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        return path;
    };
    PathBuf::from(trimmed)
}

fn resolve_runtime_dir(app_dir: Option<PathBuf>) -> Result<PathBuf, String> {
    let candidates = runtime_candidates(app_dir);
    // 优先：已配好 sdk profile 的目录
    for candidate in &candidates {
        if is_runtime_dir(candidate) && has_sdk_profile(candidate) {
            return Ok(normalize_path(candidate.clone()));
        }
    }
    // 兼容：只有 node_modules 的目录
    for candidate in &candidates {
        if is_runtime_dir(candidate) {
            return Ok(normalize_path(candidate.clone()));
        }
    }
    Err("未找到 agent-runtime 运行时目录".to_string())
}

/// 内置 Node 可执行文件；找不到时退回 PATH 里的 node。
fn resolve_node(runtime_dir: &Path) -> PathBuf {
    let bundled = runtime_dir
        .parent()
        .map(|p| p.join("node").join("node.exe"))
        .filter(|p| p.is_file());
    bundled.map(normalize_path).unwrap_or_else(|| PathBuf::from("node"))
}

/// 给别的模块复用 node.exe 定位逻辑（llama 代理需要 node）
pub fn resolve_node_public(dir: &Path) -> Option<PathBuf> {
    let p = resolve_node(dir);
    if p.is_file() {
        Some(p)
    } else {
        None
    }
}

fn push_frame(queue: &Arc<Mutex<VecDeque<Value>>>, cursor: &Arc<AtomicU64>, frame: Value) {
    if let Ok(mut buffer) = queue.lock() {
        buffer.push_back(frame);
        while buffer.len() > QUEUE_LIMIT {
            buffer.pop_front();
        }
    }
    cursor.fetch_add(1, Ordering::SeqCst);
}

/// 启动运行时。已启动则直接返回当前状态。
#[tauri::command]
pub fn dsh_start(
    app: tauri::AppHandle,
    state: State<'_, BridgeState>,
    workspace: Option<String>,
    permission: Option<String>,
) -> Result<RuntimeStatus, String> {
    let app_dir = app.path().resource_dir().ok().or_else(|| {
        std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(Path::to_path_buf))
    });

    let mut guard = state.runtime.lock().map_err(|_| "运行时锁不可用".to_string())?;
    if let Some(existing) = guard.as_ref() {
        let rt = existing.lock().map_err(|_| "运行时锁不可用".to_string())?;
        return Ok(RuntimeStatus {
            running: true,
            pid: Some(rt.child.id()),
            runtime_dir: state
                .runtime_dir
                .lock()
                .ok()
                .and_then(|v| v.as_ref().map(|p| p.display().to_string())),
            cursor: state.cursor.load(Ordering::SeqCst),
            stderr_tail: state.stderr_tail.lock().map(|v| v.clone()).unwrap_or_default(),
        });
    }

    let runtime_dir = resolve_runtime_dir(app_dir)?;
    let node = resolve_node(&runtime_dir);
    let bin = runtime_dir
        .join("node_modules")
        .join("@deepseek-ai")
        .join("dsh")
        .join("lib")
        .join("bin.js");
    if !bin.is_file() {
        return Err(format!("缺少 DSH 入口：{}", bin.display()));
    }

    let home = runtime_dir.join(".dsh-home");
    std::fs::create_dir_all(&home).map_err(|e| format!("创建运行目录失败：{e}"))?;

    /*
     * 按实际模型文件重写 DSH 的 llama provider 声明。
     * pi-ai 只暴露 profile 里声明过的 model id，用户往模型目录放新文件后
     * 这里自动补上，菜单里才选得到。
     */
    if let Err(e) = crate::llama::sync_profile_models(&home) {
        eprintln!("[dsh] 同步模型清单到 profile 失败: {e}");
    }

    /*
     * 沙箱根 = DSH 进程的工作目录（base 里 workspaceRoot 取 process.cwd()）。
     * 把 cwd 指向用户选的工作区，fs/pwsh 工具才能读写该目录。
     */
    let work_dir = workspace
        .as_deref()
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or_else(|| runtime_dir.clone());

    /*
     * 权限模式：界面上的「请求批准 / 完全放行」对应 DSH_PERMISSION_MODE。
     * never -> danger-full-access（不再弹批准，可写任意目录）
     */
    let perm_mode = match permission.as_deref() {
        Some("never") => "danger-full-access",
        _ => "workspace-write",
    };

    let mut cmd = Command::new(&node);
    cmd.arg(&bin)
        .arg("--profile")
        .arg("sdk")
        .current_dir(&work_dir)
        .env("DSH_HOME", &home)
        .env("DSH_PROFILE", "sdk")
        .env("DSH_PERMISSION_MODE", perm_mode)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    // 推理后端已换成本机 NInfer（127.0.0.1:8080），不需要任何远程 API 凭据。
    // 这里不再注入任何远程 API 凭据 —— 一旦注入，profile 里配的远程网关就又能用了。

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().map_err(|e| format!("启动 DSH 运行时失败：{e}"))?;

    let stdin = child.stdin.take().ok_or("无法获取运行时 stdin")?;
    let stdout = child.stdout.take().ok_or("无法获取运行时 stdout")?;
    let stderr = child.stderr.take().ok_or("无法获取运行时 stderr")?;
    let pid = child.id();

    // stdout：逐行读取 JSON-RPC 帧并入队。
    {
        let queue = state.queue.clone();
        let cursor = state.cursor.clone();
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines() {
                let Ok(text) = line else { break };
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let frame: Value = serde_json::from_str(trimmed)
                    .unwrap_or_else(|_| json!({ "__raw": trimmed }));
                push_frame(&queue, &cursor, frame);
            }
        });
    }

    // stderr：只保留末尾若干行。
    {
        let tail = state.stderr_tail.clone();
        std::thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines() {
                let Ok(text) = line else { break };
                if let Ok(mut buffer) = tail.lock() {
                    buffer.push(text);
                    let overflow = buffer.len().saturating_sub(STDERR_LIMIT);
                    if overflow > 0 {
                        buffer.drain(0..overflow);
                    }
                }
            }
        });
    }

    if let Ok(mut slot) = state.runtime_dir.lock() {
        *slot = Some(runtime_dir.clone());
    }

    *guard = Some(Arc::new(Mutex::new(Runtime {
        child,
        stdin,
        next_id: AtomicU64::new(1),
    })));

    Ok(RuntimeStatus {
        running: true,
        pid: Some(pid),
        runtime_dir: Some(runtime_dir.display().to_string()),
        cursor: state.cursor.load(Ordering::SeqCst),
        stderr_tail: Vec::new(),
    })
}

/// 取一批待处理帧。前端传入上次返回的 cursor，首次传 0。
#[tauri::command]
pub fn dsh_poll(state: State<'_, BridgeState>, cursor: Option<u64>) -> PollResult {
    let total = state.cursor.load(Ordering::SeqCst);
    let since = cursor.unwrap_or(0);
    let frames = if let Ok(buffer) = state.queue.lock() {
        let available = buffer.len() as u64;
        let consumed = total.saturating_sub(available);
        let skip = since.saturating_sub(consumed) as usize;
        buffer.iter().skip(skip).cloned().collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    PollResult {
        frames,
        cursor: total,
    }
}

/// 发送一个 JSON-RPC 请求，返回后端分配的 id；响应经 dsh_poll 取得。
#[tauri::command]
pub fn dsh_request(
    state: State<'_, BridgeState>,
    method: String,
    params: Option<Value>,
) -> Result<u64, String> {
    let guard = state.runtime.lock().map_err(|_| "运行时锁不可用".to_string())?;
    let runtime = guard.as_ref().ok_or("DSH 运行时尚未启动")?;
    let mut rt = runtime.lock().map_err(|_| "运行时锁不可用".to_string())?;
    let id = rt.next_id.fetch_add(1, Ordering::SeqCst);
    write_frame(
        &mut rt,
        json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params.unwrap_or(Value::Null) }),
    )?;
    Ok(id)
}

/// 发送一条 JSON-RPC 通知（无 id、无响应）。
#[tauri::command]
pub fn dsh_notify(
    state: State<'_, BridgeState>,
    method: String,
    params: Option<Value>,
) -> Result<(), String> {
    let guard = state.runtime.lock().map_err(|_| "运行时锁不可用".to_string())?;
    let runtime = guard.as_ref().ok_or("DSH 运行时尚未启动")?;
    let mut rt = runtime.lock().map_err(|_| "运行时锁不可用".to_string())?;
    write_frame(
        &mut rt,
        json!({ "jsonrpc": "2.0", "method": method, "params": params.unwrap_or(Value::Null) }),
    )
}

/// 发送一条消息。
///
/// 文本在前端先编成 base64（Tauri IPC 会把非 ASCII 字符按 ANSI 转换，
/// 中文会变成 "?"），这里解码回 UTF-8 再发给运行时。
#[tauri::command]
pub fn dsh_prompt(
    state: State<'_, BridgeState>,
    session_id: String,
    text_b64: String,
) -> Result<u64, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(text_b64.as_bytes())
        .map_err(|e| format!("文本解码失败：{e}"))?;
    let text =
        String::from_utf8(bytes).map_err(|e| format!("文本不是合法 UTF-8：{e}"))?;

    let guard = state
        .runtime
        .lock()
        .map_err(|_| "运行时锁已毒汽".to_string())?;
    let runtime = guard.as_ref().ok_or("DSH 运行时未启动")?;
    let mut rt = runtime
        .lock()
        .map_err(|_| "运行时锁已毒汽".to_string())?;
    let id = rt.next_id.fetch_add(1, Ordering::SeqCst);
    write_frame(
        &mut rt,
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "session/prompt",
            "params": {
                "sessionId": session_id,
                "contentBlocks": [{ "type": "text", "text": text }],
            },
        }),
    )?;
    Ok(id)
}

/// 应答运行时发起的服务端请求（approval/request、user-question/ask）。
#[tauri::command]
pub fn dsh_respond(

    state: State<'_, BridgeState>,
    id: Value,
    result: Value,
    error: Option<Value>,
) -> Result<(), String> {
    let guard = state.runtime.lock().map_err(|_| "运行时锁不可用".to_string())?;
    let runtime = guard.as_ref().ok_or("DSH 运行时尚未启动")?;
    let mut rt = runtime.lock().map_err(|_| "运行时锁不可用".to_string())?;
    let mut frame = json!({ "jsonrpc": "2.0", "id": id });
    match error {
        Some(err) => frame["error"] = err,
        None => frame["result"] = result,
    }
    write_frame(&mut rt, frame)
}

fn write_frame(rt: &mut Runtime, frame: Value) -> Result<(), String> {
    let mut line = serde_json::to_string(&frame).map_err(|e| format!("序列化失败：{e}"))?;
    line.push('\n');
    rt.stdin
        .write_all(line.as_bytes())
        .and_then(|_| rt.stdin.flush())
        .map_err(|e| format!("写入运行时失败：{e}"))
}

/// 查询运行时状态。
#[tauri::command]
pub fn dsh_status(state: State<'_, BridgeState>) -> RuntimeStatus {
    let pid = state
        .runtime
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().and_then(|rt| rt.lock().ok().map(|r| r.child.id())));
    RuntimeStatus {
        running: pid.is_some(),
        pid,
        runtime_dir: state
            .runtime_dir
            .lock()
            .ok()
            .and_then(|v| v.as_ref().map(|p| p.display().to_string())),
        cursor: state.cursor.load(Ordering::SeqCst),
        stderr_tail: state.stderr_tail.lock().map(|v| v.clone()).unwrap_or_default(),
    }
}

/// 关闭运行时。
#[tauri::command]
pub fn dsh_stop(state: State<'_, BridgeState>) -> Result<(), String> {
    let mut guard = state.runtime.lock().map_err(|_| "运行时锁不可用".to_string())?;
    if let Some(runtime) = guard.take() {
        if let Ok(mut rt) = runtime.lock() {
            let _ = write_frame(&mut rt, json!({ "jsonrpc": "2.0", "id": 0, "method": "shutdown", "params": {} }));
            std::thread::sleep(std::time::Duration::from_millis(300));
            let _ = rt.child.kill();
            let _ = rt.child.wait();
        }
    }
    Ok(())
}

/// 供 main.rs 在退出时调用。
pub fn shutdown(state: &BridgeState) {
    if let Ok(mut guard) = state.runtime.lock() {
        if let Some(runtime) = guard.take() {
            if let Ok(mut rt) = runtime.lock() {
                let _ = rt.child.kill();
                let _ = rt.child.wait();
            }
        }
    }
}

/// 诊断信息：解析到的运行时路径、node、stderr 末尾。
#[tauri::command]
pub fn dsh_diagnostics(app: tauri::AppHandle, state: State<'_, BridgeState>) -> Value {
    let app_dir = app.path().resource_dir().ok();
    let resolved = resolve_runtime_dir(app_dir.clone()).ok();
    json!({
        "runtimeDir": resolved.as_ref().map(|p| p.display().to_string()),
        "node": resolved.as_ref().map(|dir| resolve_node(dir).display().to_string()),
        "candidates": runtime_candidates(app_dir).iter().map(|p| p.display().to_string()).collect::<Vec<_>>(),
        "stderrTail": state.stderr_tail.lock().map(|v| v.clone()).unwrap_or_default(),
        "cursor": state.cursor.load(Ordering::SeqCst),
    })
}

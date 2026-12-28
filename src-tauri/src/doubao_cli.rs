//! doubao_cli.rs — 豆包 CLI（@bytedance/doubao-cli）多账号原生桥接
//!
//! 多账号隔离原理：
//!   · CLI 运行时在 %LOCALAPPDATA%\doubao_cli\app
//!   · 登录态在 %LOCALAPPDATA%\doubao_cli\doubao-cli-pc-login
//!   为每个账号建独立目录 ~/.mori/doubao-profiles/<id>/localappdata，
//!   并把里面的 doubao_cli\app 做目录 junction 指向主运行时，
//!   再给原生 doubao.exe 设置 LOCALAPPDATA=该目录 —— 账号互不干扰。
//!
//! 所有命令均 CREATE_NO_WINDOW，中文经 UTF-8 临时文件传入，输出经 .bat 捕获
//! （避免 Rust Command 对含空格的 cmd /C 引号二次转义）。

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};
#[cfg(windows)]
use std::os::windows::process::CommandExt;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn home_dir() -> PathBuf {
    std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("C:\\Temp"))
}

fn output_dir() -> PathBuf {
    let dir = home_dir().join(".mori").join("doubao-generations");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn profiles_root() -> PathBuf {
    let dir = home_dir().join(".mori").join("doubao-profiles");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn profile_localappdata(id: &str) -> PathBuf {
    profiles_root().join(id).join("localappdata")
}

/// 默认账号直接复用主 CLI 登录态（%LOCALAPPDATA%），不隔离；
/// 只有新增账号才用独立 LOCALAPPDATA，避免「界面登录了但生成时未登录」。
fn profile_env_localappdata(id: &str) -> Result<PathBuf, String> {
    if id == "default" {
        return std::env::var("LOCALAPPDATA")
            .map(PathBuf::from)
            .map_err(|_| "无法确定 LOCALAPPDATA".to_string());
    }
    ensure_profile(id)
}

/// 原生 doubao.exe 路径（从主安装目录解析）
#[cfg(windows)]
fn native_exe() -> Result<PathBuf, String> {
    let main_local = std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .map_err(|_| "无法确定 LOCALAPPDATA".to_string())?;
    let exe = main_local
        .join("doubao_cli")
        .join("app")
        .join("current")
        .join("doubao.exe");
    if exe.is_file() {
        Ok(exe)
    } else {
        Err("未找到豆包 CLI 运行时，请先安装 @bytedance/doubao-cli".to_string())
    }
}

#[cfg(not(windows))]
fn native_exe() -> Result<PathBuf, String> {
    Err("当前平台暂不支持多账号隔离".to_string())
}

/// 确保 profile 的 LOCALAPPDATA 存在，并 junction 主运行时 app 目录
#[cfg(windows)]
fn ensure_profile(id: &str) -> Result<PathBuf, String> {
    let main_local = std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .map_err(|_| "无法确定 LOCALAPPDATA".to_string())?;
    let main_app = main_local.join("doubao_cli").join("app");
    if !main_app.is_dir() {
        return Err("未找到豆包 CLI 主运行时".to_string());
    }
    let local = profile_localappdata(id);
    let cli_dir = local.join("doubao_cli");
    std::fs::create_dir_all(&cli_dir).map_err(|e| format!("创建账号目录失败：{e}"))?;
    let link = cli_dir.join("app");
    if !link.exists() {
        let mut c = Command::new("cmd");
        c.args([
            "/C",
            "mklink",
            "/J",
            &link.to_string_lossy(),
            &main_app.to_string_lossy(),
        ]);
        c.creation_flags(CREATE_NO_WINDOW);
        let _ = c.output();
    }
    Ok(local)
}

#[cfg(not(windows))]
fn ensure_profile(_id: &str) -> Result<PathBuf, String> {
    Err("当前平台暂不支持多账号隔离".to_string())
}

/// 在指定 profile 环境里执行原生 doubao.exe
#[cfg(windows)]
fn run_in_profile(
    id: &str,
    args: &[&str],
    capture: bool,
) -> Result<std::process::Output, String> {
    let local = profile_env_localappdata(id)?;
    let exe = native_exe()?;
    let mut c = Command::new(&exe);
    c.args(args);
    c.env("LOCALAPPDATA", &local);
    c.creation_flags(CREATE_NO_WINDOW);
    if capture {
        c.stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        c.output().map_err(|e| format!("执行豆包 CLI 失败：{e}"))
    } else {
        c.stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        c.spawn()
            .map(|_| std::process::Output {
                status: std::process::ExitStatus::default(),
                stdout: Vec::new(),
                stderr: Vec::new(),
            })
            .map_err(|e| format!("启动豆包 CLI 失败：{e}"))
    }
}

#[cfg(not(windows))]
fn run_in_profile(_id: &str, _args: &[&str], _capture: bool) -> Result<std::process::Output, String> {
    Err("当前平台暂不支持".to_string())
}

fn status_of(id: &str) -> Result<serde_json::Value, String> {
    let out = run_in_profile(id, &["auth", "status", "--verify"], true)?;
    let text = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    )
    .trim()
    .to_string();
    let negative = text.contains("login_required")
        || text.contains("conflict")
        || text.contains("auth_unavailable")
        || text.contains("未登录")
        || text.contains("请运行");
    let logged_in = out.status.success() && !negative;
    // 解析用户 ID
    let user_id = text
        .lines()
        .find_map(|l| {
            let s = l.trim();
            let rest = s.strip_prefix("用户 ID：").or_else(|| s.strip_prefix("用户 ID:"))?;
            Some(rest.trim().to_string())
        })
        .unwrap_or_default();
    Ok(serde_json::json!({
        "id": id,
        "loggedIn": logged_in,
        "userId": user_id,
        "message": text,
    }))
}

/// 列出所有账号（至少有一个默认账号 "default"）
#[tauri::command]
pub async fn doubao_cli_accounts() -> Result<Vec<serde_json::Value>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut ids = vec!["default".to_string()];
        if let Ok(rd) = std::fs::read_dir(profiles_root()) {
            for e in rd.flatten() {
                let name = e.file_name().to_string_lossy().to_string();
                if name != "default"
                    && e.path().join("localappdata").join("doubao_cli").join("doubao-cli-pc-login").exists()
                {
                    ids.push(name);
                }
            }
        }
        ids.sort();
        let mut list = Vec::new();
        for id in ids {
            match status_of(&id) {
                Ok(s) => list.push(s),
                Err(_) => list.push(serde_json::json!({"id": id, "loggedIn": false, "userId": "", "message": ""})),
            }
        }
        Ok(list)
    })
    .await
    .map_err(|e| format!("任务执行失败：{e}"))?
}

/// 查询指定账号状态
#[tauri::command]
pub async fn doubao_cli_status(profile_id: Option<String>) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || status_of(profile_id.as_deref().unwrap_or("default")))
        .await
        .map_err(|e| format!("任务执行失败：{e}"))?
}

/// 为指定账号启动扫码登录，捕获二维码 PNG 转 data URL 返回
#[tauri::command]
pub async fn doubao_cli_login(profile_id: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let id = profile_id.unwrap_or_else(|| "default".to_string());
        let local = profile_env_localappdata(&id)?;
        let exe = native_exe()?;
        // 已登录则先退出，保证生成二维码
        let _ = run_in_profile(&id, &["logout"], true);
        for _ in 0..5 {
            if !status_of(&id).map(|s| s["loggedIn"].as_bool().unwrap_or(false)).unwrap_or(false) {
                break;
            }
            std::thread::sleep(Duration::from_millis(300));
        }

        let stamp = Instant::now().elapsed().as_nanos();
        let log = output_dir().join(format!("login-{id}-{stamp}.log"));
        let bat = output_dir().join(format!("login-{id}-{stamp}.bat"));
        let _ = std::fs::remove_file(&log);
        let content = format!(
            "@echo off\r\nchcp 65001 >nul\r\nset \"LOCALAPPDATA={}\"\r\n\"{}\" login --qr=png > \"{}\" 2>&1\r\n",
            local.display(),
            exe.display(),
            log.display()
        );
        std::fs::write(&bat, content.as_bytes()).map_err(|e| format!("写入登录脚本失败：{e}"))?;
        let mut c = Command::new("cmd");
        c.arg("/C").arg(&bat);
        c.creation_flags(CREATE_NO_WINDOW);
        let _ = c.spawn().map_err(|e| format!("启动登录失败：{e}"))?;

        let deadline = Instant::now() + Duration::from_secs(20);
        let wait_handle = log.clone();
        loop {
            if let Ok(text) = std::fs::read_to_string(&wait_handle) {
                if let Some(pos) = text.find("QR_IMAGE=") {
                    let path = text[pos + "QR_IMAGE=".len()..]
                        .lines()
                        .next()
                        .unwrap_or("")
                        .trim()
                        .trim_matches('"')
                        .to_string();
                    let bytes = std::fs::read(&path)
                        .map_err(|e| format!("读取二维码失败：{e}"))?;
                    use base64::Engine;
                    let url = format!(
                        "data:image/png;base64,{}",
                        base64::engine::general_purpose::STANDARD.encode(bytes)
                    );
                    let _ = std::fs::remove_file(&log);
                    return Ok(url);
                }
                if text.contains("登录成功") || text.contains("已通过验证") {
                    let _ = std::fs::remove_file(&log);
                    return Ok("__ALREADY_LOGGED_IN__".to_string());
                }
            }
            if Instant::now() > deadline {
                return Err("等待二维码超时（20 秒）".to_string());
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    })
    .await
    .map_err(|e| format!("任务执行失败：{e}"))?
}

/// 退出指定账号
#[tauri::command]
pub async fn doubao_cli_logout(profile_id: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let id = profile_id.unwrap_or_else(|| "default".to_string());
        let _ = run_in_profile(&id, &["logout"], true);
        Ok("已退出登录".to_string())
    })
    .await
    .map_err(|e| format!("任务执行失败：{e}"))?
}

/// 删除一个账号（默认账号不可删）
#[tauri::command]
pub async fn doubao_cli_remove_account(profile_id: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if profile_id == "default" || profile_id.contains('/') || profile_id.contains('\\') {
            return Err("默认账号不可删除".to_string());
        }
        let _ = run_in_profile(&profile_id, &["logout"], true);
        let dir = profiles_root().join(&profile_id);
        if dir.exists() {
            std::fs::remove_dir_all(&dir).map_err(|e| format!("删除账号失败：{e}"))?;
        }
        Ok("已删除账号".to_string())
    })
    .await
    .map_err(|e| format!("任务执行失败：{e}"))?
}

fn is_media(path: &Path, video: bool) -> bool {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if video {
        matches!(ext.as_str(), "mp4" | "mov" | "webm" | "mkv")
    } else {
        matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif")
    }
}

fn snapshot_recursive(dir: &Path, video: bool) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(rd) = std::fs::read_dir(dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                out.extend(snapshot_recursive(&p, video));
            } else if p.is_file() && is_media(&p, video) {
                out.push(p);
            }
        }
    }
    out
}

/// 通过指定账号生成图片 / 视频
fn run_generation(
    profile_id: &str,
    prompt: &str,
    model: &str,
    video: bool,
    timeout_secs: u64,
) -> Result<Vec<String>, String> {
    let exe = native_exe()?;
    let local = profile_env_localappdata(profile_id)?;
    let dir = output_dir();
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let work = dir.join(format!("job-{stamp}"));
    std::fs::create_dir_all(&work).map_err(|e| format!("创建输出目录失败：{e}"))?;
    let before = snapshot_recursive(&work, video);

    let skill = if video {
        if model.contains("seedance") { "$seedance-25" } else { "$doubao-creative-video" }
    } else {
        "$doubao-creative-design"
    };
    let ratio = if video { "16:9" } else { "1:1" };
    let full_prompt = format!(
        "请使用 {skill} 生成{}，把成品文件直接保存到当前工作目录 {} 中（不要只给链接）。\n要求：{}\n模型：{model}\n画幅：{ratio}。只输出生成结果，不要解释。",
        if video { "视频" } else { "图片" },
        work.display(),
        prompt.trim(),
    );
    let prompt_file = dir.join(format!("prompt-{stamp}.txt"));
    std::fs::write(&prompt_file, full_prompt.as_bytes())
        .map_err(|e| format!("写入提示词失败：{e}"))?;

    let ps_script = format!(
        // 不能用 $ErrorActionPreference='Stop'：doubao.exe 的普通输出
        // （例如 {"type":"session",...}）会被 PowerShell 5.1 当成 NativeCommandError 直接中断。
        "$env:LOCALAPPDATA='{}'; $p=Get-Content -Raw -Encoding UTF8 -LiteralPath '{}'; & '{}' -p $p -C '{}' 2>$null",
        local.to_string_lossy().replace('\'', "''"),
        prompt_file.to_string_lossy().replace('\'', "''"),
        exe.to_string_lossy().replace('\'', "''"),
        work.to_string_lossy().replace('\'', "''"),
    );

    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-Command", "-"]);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| format!("启动豆包 CLI 失败：{e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        use std::io::Write;
        let _ = stdin.write_all(ps_script.as_bytes());
    }
    let started = Instant::now();
    // 必须在等待期间持续取走 stdout/stderr，否则 CLI 输出填满管道会死锁；
    // 同时把输出留下来，失败时直接展示真实原因（如 login_required）。
    let output = loop {
        match child.try_wait() {
            Ok(Some(_)) => break child.wait_with_output().ok(),
            Ok(None) => {
                if started.elapsed() > Duration::from_secs(timeout_secs) {
                    let _ = child.kill();
                    return Err(format!("豆包 CLI 生成超时（{} 秒）", timeout_secs));
                }
                std::thread::sleep(Duration::from_millis(500));
            }
            Err(e) => return Err(format!("等待豆包 CLI 失败：{e}")),
        }
    };
    let status = output.as_ref().map(|o| o.status.code().unwrap_or(-1)).unwrap_or(-1);
    let _ = std::fs::remove_file(&prompt_file);

    let after = snapshot_recursive(&work, video);
    let before_set: std::collections::HashSet<PathBuf> = before.into_iter().collect();
    let mut fresh: Vec<PathBuf> = after.into_iter().filter(|p| !before_set.contains(p)).collect();
    fresh.sort_by_key(|p| {
        std::fs::metadata(p)
            .and_then(|m| m.modified())
            .unwrap_or(std::time::SystemTime::UNIX_EPOCH)
    });
    fresh.reverse();

    if fresh.is_empty() {
        let detail = output
            .map(|o| {
                // 优先看 stdout：CLI 的额度/错误信息都在这里；stderr 常是 session JSON 噪声
                let a = String::from_utf8_lossy(&o.stdout);
                let b = String::from_utf8_lossy(&o.stderr);
                let clean: String = b
                    .lines()
                    .filter(|l| !l.trim().starts_with("{\"type\":\"session\""))
                    .collect::<Vec<_>>()
                    .join("\n");
                format!("{a}\n{clean}").trim().to_string()
            })
            .unwrap_or_default();
        let tail: String = detail.chars().take(600).collect();
        return Err(format!(
            "豆包 CLI 未返回可识别的{}文件（exit={}）{}",
            if video { "视频" } else { "图片" },
            status,
            if tail.is_empty() { String::new() } else { format!("：{tail}") }
        ));
    }
    if video {
        Ok(fresh.into_iter().map(|p| p.to_string_lossy().to_string()).collect())
    } else {
        let mut results = Vec::new();
        for p in fresh {
            if let Ok(bytes) = std::fs::read(&p) {
                let mime = match p.extension().and_then(|s| s.to_str()).unwrap_or("png") {
                    "jpg" | "jpeg" => "image/jpeg",
                    "webp" => "image/webp",
                    "gif" => "image/gif",
                    _ => "image/png",
                };
                use base64::Engine;
                results.push(format!(
                    "data:{mime};base64,{}",
                    base64::engine::general_purpose::STANDARD.encode(bytes)
                ));
            }
        }
        Ok(results)
    }
}

#[tauri::command]
pub async fn doubao_cli_generate_image(
    prompt: String,
    model: String,
    profile_id: Option<String>,
    timeout_secs: Option<u64>,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        run_generation(
            profile_id.as_deref().unwrap_or("default"),
            &prompt,
            &model,
            false,
            timeout_secs.unwrap_or(360),
        )
    })
    .await
    .map_err(|e| format!("任务执行失败：{e}"))?
}

#[tauri::command]
pub async fn doubao_cli_generate_video(
    prompt: String,
    model: String,
    profile_id: Option<String>,
    timeout_secs: Option<u64>,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        run_generation(
            profile_id.as_deref().unwrap_or("default"),
            &prompt,
            &model,
            true,
            timeout_secs.unwrap_or(1200),
        )
    })
    .await
    .map_err(|e| format!("任务执行失败：{e}"))?
}

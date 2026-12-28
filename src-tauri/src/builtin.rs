//! builtin.rs — 内置组件检测 + 下载安装（ComfyUI 运行时 / comfyui-gateway / PhotoCraft wasm）
//!
//! 仓库里已经上传了两个内置软件的前端（public/comfyui、public/photocraft）。
//! 换机器 clone 之后还缺的运行资产由这里补：
//!   · ComfyUI 运行时（便携版 7z，约 1.9GB，解压到项目上一级目录）
//!   · comfyui-gateway（来自仓库 gateway/，npm install 到上一级目录）
//!   · PhotoCraft wasm（git-lfs 指针/缺失时从 GitHub LFS 媒体地址下载）
//!
//! 所有下载在后台线程进行，进度写入 ~/.mori/component-install.json 供前端轮询。

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const COMFY_ZIP_URL: &str =
    "https://github.com/Comfy-Org/ComfyUI/releases/download/v0.50.0/ComfyUI_windows_portable_nvidia.7z";
const SEVEN_ZIP_URL: &str = "https://www.7-zip.org/a/7zr.exe";
const PHOTOCRAFT_WASM_URL: &str = "https://media.githubusercontent.com/media/2471468057-bot/mori-workbench/main/public/photocraft/app/photocraft-web_bg.wasm";
const REPO_TAR_URL: &str = "https://codeload.github.com/2471468057-bot/mori-workbench/tar.gz/refs/heads/main";
const APP_VERSION: &str = "0.1.0";

static RUNNING: AtomicBool = AtomicBool::new(false);
static STATE: Mutex<String> = Mutex::new(String::new());

#[cfg(windows)]
fn no_window(c: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    c.creation_flags(CREATE_NO_WINDOW);
}
#[cfg(not(windows))]
fn no_window(_c: &mut Command) {}

fn home_dir() -> PathBuf {
    std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."))
}

/// 项目根目录：环境变量 → 当前目录及祖先 → exe 所在目录及祖先
pub fn project_root() -> Option<PathBuf> {
    fn is_root(p: &Path) -> bool {
        p.join("index.html").is_file() && p.join("src-tauri").is_dir() && p.join("public").is_dir()
    }
    if let Ok(r) = std::env::var("MORI_PROJECT_ROOT") {
        let p = PathBuf::from(r);
        if is_root(&p) {
            return Some(p);
        }
    }
    let mut starts: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        starts.push(cwd);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(d) = exe.parent() {
            starts.push(d.to_path_buf());
        }
    }
    for start in starts {
        let mut cur = Some(start);
        for _ in 0..8 {
            let Some(d) = cur else { break };
            if is_root(&d) {
                return Some(d);
            }
            cur = d.parent().map(|p| p.to_path_buf());
        }
    }
    None
}

/// 安装根 = 项目上一级目录（与 start-comfy.bat 的查找约定一致）
fn install_base(root: &Path) -> PathBuf {
    root.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| root.to_path_buf())
}

/// ComfyUI 便携版目录（父目录下匹配 ComfyUI* 且内含 run_nvidia_gpu.bat）
fn find_comfy_portable(root: &Path) -> Option<PathBuf> {
    let base = install_base(root);
    let rd = std::fs::read_dir(&base).ok()?;
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() && p.join("run_nvidia_gpu.bat").is_file() && p.join("ComfyUI").join("main.py").is_file() {
            return Some(p);
        }
    }
    None
}

fn find_gateway(root: &Path) -> Option<PathBuf> {
    let base = install_base(root);
    let p = base.join("comfyui-gateway");
    if p.join("src").join("server.js").is_file() {
        Some(p)
    } else {
        None
    }
}

fn wasm_is_real(path: &Path) -> bool {
    match std::fs::File::open(path) {
        Ok(mut f) => {
            use std::io::Read;
            let mut head = [0u8; 8];
            match f.read_exact(&mut head) {
                Ok(_) => &head == b"\0asm\x01\0\0\0",
                Err(_) => false,
            }
        }
        Err(_) => false,
    }
}

fn progress_file() -> PathBuf {
    let dir = home_dir().join(".mori");
    let _ = std::fs::create_dir_all(&dir);
    dir.join("component-install.json")
}

fn write_progress(component: &str, state: &str, percent: f32, message: &str) {
    let json = serde_json::json!({
        "component": component,
        "state": state,
        "percent": (percent * 10.0).round() / 10.0,
        "message": message,
    });
    let _ = std::fs::write(progress_file(), json.to_string());
    if let Ok(mut g) = STATE.lock() {
        *g = json.to_string();
    }
}

/// 用 curl.exe 下载，带进度回调（按目标文件大小估算）
fn curl_download(url: &str, dest: &Path, component: &str, label: &str, expected: u64) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    let mut c = Command::new("curl.exe");
    c.args(["-L", "--fail", "--retry", "3", "-C", "-", "-o"]).arg(dest).arg(url);
    c.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    no_window(&mut c);
    let mut child = c.spawn().map_err(|e| format!("启动 curl 失败：{e}"))?;

    // 轮询文件大小写进度
    let started = Instant::now();
    let mut last_pct = -1.0f32;
    let mut last_report = Instant::now() - Duration::from_secs(10);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return Err(format!("下载 {label} 失败（curl exit={:?}）", status.code()));
                }
                return Ok(());
            }
            Ok(None) => {
                if started.elapsed() > Duration::from_secs(7200) {
                    let _ = child.kill();
                    return Err(format!("下载 {label} 超时"));
                }
                let size = std::fs::metadata(dest).map(|m| m.len()).unwrap_or(0);
                let pct = if expected > 0 { (size as f64 / expected as f64 * 100.0).min(100.0) as f32 } else { 0.0 };
                if (pct - last_pct).abs() >= 1.0 || last_report.elapsed() > Duration::from_secs(2) {
                    last_pct = pct;
                    last_report = Instant::now();
                    let msg = format!("正在下载 {label}：{:.0} / {:.0} MB（{:.0}%）", size as f64 / 1048576.0, expected as f64 / 1048576.0, pct);
                    write_progress(component, "running", pct, &msg);
                }
                std::thread::sleep(Duration::from_millis(400));
            }
            Err(e) => return Err(format!("等待 curl 失败：{e}")),
        }
    }
}

/// 查询三个内置组件是否就绪
#[tauri::command]
pub fn builtin_components_status() -> Result<serde_json::Value, String> {
    let root = project_root().ok_or_else(|| "找不到项目根目录".to_string())?;
    let comfy = find_comfy_portable(&root);
    let gateway = find_gateway(&root);
    let wasm = root.join("public").join("photocraft").join("app").join("photocraft-web_bg.wasm");
    let frontend_ok = root.join("public").join("comfyui").join("index.html").is_file();
    let pc_ok = wasm_is_real(&wasm);
    let running = RUNNING.load(Ordering::SeqCst);
    Ok(serde_json::json!({
        "projectRoot": root.to_string_lossy(),
        "installBase": install_base(&root).to_string_lossy(),
        "running": running,
        "components": [
            {
                "id": "photocraft",
                "name": "PhotoCraft 图像编辑器",
                "installed": pc_ok,
                "detail": if pc_ok { "运行文件就绪".to_string() } else if wasm.is_file() { "检测到 git-lfs 指针（未下载真实 wasm）".to_string() } else { "缺少运行文件 photocraft-web_bg.wasm".to_string() },
            },
            {
                "id": "comfyui",
                "name": "ComfyUI 画布生成后端",
                "installed": comfy.is_some() && frontend_ok,
                "detail": match (&comfy, frontend_ok) {
                    (Some(_), true) => "运行时与前端均已就绪".to_string(),
                    (Some(_), false) => "运行时已就绪，缺少前端 public/comfyui".to_string(),
                    (None, _) => "缺少 ComfyUI 便携版（约 1.9GB，含 Python 与 ComfyUI）".to_string(),
                },
            },
            {
                "id": "gateway",
                "name": "ComfyUI 生成网关",
                "installed": gateway.is_some(),
                "detail": if gateway.is_some() { "网关源码与依赖就绪".to_string() } else { "缺少 comfyui-gateway（将自动从仓库 gateway/ 部署并安装依赖）".to_string() },
            },
        ],
        "progress": progress_snapshot(),
    }))
}

fn progress_snapshot() -> serde_json::Value {
    let text = STATE.lock().map(|g| g.clone()).unwrap_or_default();
    if text.is_empty() {
        std::fs::read_to_string(progress_file()).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_else(|| serde_json::json!({}))
    } else {
        serde_json::from_str(&text).unwrap_or_else(|_| serde_json::json!({}))
    }
}

/// 读取当前安装进度（前端每 800ms 轮询）
#[tauri::command]
pub fn builtin_install_progress() -> serde_json::Value {
    progress_snapshot()
}

fn spawn_install<F>(component: &str, job: F) -> Result<(), String>
where
    F: FnOnce() -> Result<(), String> + Send + 'static,
{
    if RUNNING.swap(true, Ordering::SeqCst) {
        return Err("已有安装任务在进行中".to_string());
    }
    write_progress(component, "running", 0.0, "准备开始…");
    let comp = component.to_string();
    std::thread::spawn(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(job));
        match result {
            Ok(Ok(())) => {
                RUNNING.store(false, Ordering::SeqCst);
                write_progress(&comp, "done", 100.0, "安装完成");
            }
            Ok(Err(err)) => {
                RUNNING.store(false, Ordering::SeqCst);
                write_progress(&comp, "error", 0.0, &err);
            }
            Err(_) => {
                RUNNING.store(false, Ordering::SeqCst);
                write_progress(&comp, "error", 0.0, "安装过程发生异常");
            }
        }
    });
    Ok(())
}

/// 下载安装内置组件：photocraft / comfyui / gateway
#[tauri::command]
pub fn builtin_install_component(component: String) -> Result<(), String> {
    let root = project_root().ok_or_else(|| "找不到项目根目录".to_string())?;
    match component.as_str() {
        "photocraft" => {
            let comp = component.clone();
            spawn_install(&component, move || {
                let wasm = root.join("public").join("photocraft").join("app").join("photocraft-web_bg.wasm");
                if wasm_is_real(&wasm) {
                    return Ok(());
                }
                if let Some(parent) = wasm.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                curl_download(PHOTOCRAFT_WASM_URL, &wasm, &comp, "PhotoCraft wasm（约 118MB）", 123_884_465)?;
                if !wasm_is_real(&wasm) {
                    return Err("下载完成但不是有效的 wasm 文件".to_string());
                }
                Ok(())
            })
        }
        "comfyui" => {
            let comp = component.clone();
            spawn_install(&component, move || {
                if find_comfy_portable(&root).is_some() {
                    return Ok(());
                }
                let base = install_base(&root);
                let tools = home_dir().join(".mori").join("tools");
                std::fs::create_dir_all(&tools).map_err(|e| format!("创建工具目录失败：{e}"))?;
                let seven = tools.join("7zr.exe");
                if !seven.is_file() {
                    write_progress(&comp, "running", 0.0, "正在下载 7z 解压工具…");
                    curl_download(SEVEN_ZIP_URL, &seven, &comp, "7zr.exe", 602_624)?;
                }
                let archive = base.join("ComfyUI_windows_portable_nvidia.7z");
                if std::fs::metadata(&archive).map(|m| m.len()).unwrap_or(0) < 1_000_000_000 {
                    curl_download(COMFY_ZIP_URL, &archive, &comp, "ComfyUI 便携版", 1_879_000_000)?;
                }
                write_progress(&comp, "running", 100.0, "正在解压 ComfyUI（可能数分钟）…");
                let mut c = Command::new(&seven);
                c.arg("x").arg(&archive).arg(format!("-o{}", base.display())).arg("-y");
                c.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
                no_window(&mut c);
                let status = c.status().map_err(|e| format!("启动解压失败：{e}"))?;
                if !status.success() {
                    return Err(format!("解压失败（exit={:?}）", status.code()));
                }
                if find_comfy_portable(&root).is_none() {
                    return Err("解压完成但未找到 ComfyUI 便携版目录".to_string());
                }
                Ok(())
            })
        }
        "gateway" => {
            let comp = component.clone();
            spawn_install(&component, move || {
                let base = install_base(&root);
                let dst = base.join("comfyui-gateway");
                let src = root.join("gateway");
                if !dst.join("src").join("server.js").is_file() {
                    if !src.is_dir() {
                        return Err("仓库中缺少 gateway/ 目录".to_string());
                    }
                    copy_dir(&src, &dst)?;
                }
                // 创建运行时所需目录
                let _ = std::fs::create_dir_all(dst.join("resources"));
                let _ = std::fs::create_dir_all(dst.join("data").join("outputs"));
                if !dst.join("node_modules").is_dir() {
                    write_progress(&comp, "running", 30.0, "正在安装网关依赖（npm install）…");
                    #[cfg(windows)]
                    let mut c = {
                        let mut c = Command::new("cmd");
                        c.args(["/C", "npm", "install", "--legacy-peer-deps"]);
                        c
                    };
                    #[cfg(not(windows))]
                    let mut c = {
                        let mut c = Command::new("npm");
                        c.args(["install", "--legacy-peer-deps"]);
                        c
                    };
                    c.current_dir(&dst);
                    c.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
                    no_window(&mut c);
                    let status = c.status().map_err(|e| format!("启动 npm 失败：{e}"))?;
                    if !status.success() {
                        return Err(format!("npm install 失败（exit={:?}）", status.code()));
                    }
                }
                Ok(())
            })
        }
        _ => Err(format!("未知组件：{component}")),
    }
}

fn copy_dir(src: &Path, dst: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dst).map_err(|e| format!("创建目录失败：{e}"))?;
    let rd = std::fs::read_dir(src).map_err(|e| format!("读取目录失败：{e}"))?;
    for e in rd.flatten() {
        let from = e.path();
        let to = dst.join(e.file_name());
        if from.is_dir() {
            if from.file_name().and_then(|s| s.to_str()) == Some("node_modules") {
                continue;
            }
            copy_dir(&from, &to)?;
        } else if from.is_file() {
            let _ = std::fs::copy(&from, &to);
        }
    }
    Ok(())
}

/// 版本与更新信息：软件版本、MORI 前端版本、ComfyUI/PhotoCraft 内置前端版本
#[tauri::command]
pub fn mori_version_info() -> Result<serde_json::Value, String> {
    let root = project_root().ok_or_else(|| "找不到项目根目录".to_string())?;
    let comfy_index = root.join("public").join("comfyui").join("index.html");
    let pc_index = root.join("public").join("photocraft").join("index.html");
    let pc_wasm = root.join("public").join("photocraft").join("app").join("photocraft-web_bg.wasm");
    let pc_html = std::fs::read_to_string(&pc_index).unwrap_or_default();
    let pc_rev = pc_html
        .find("photocraft-web_bg.wasm?v=")
        .and_then(|i| pc_html[i + "photocraft-web_bg.wasm?v=".len()..].split(|c: char| !c.is_ascii_digit()).next())
        .unwrap_or("0")
        .to_string();
    let comfy_assets = root.join("public").join("comfyui").join("assets");
    let comfy_files = std::fs::read_dir(&comfy_assets).map(|d| d.count()).unwrap_or(0);
    Ok(serde_json::json!({
        "appVersion": APP_VERSION,
        "frontendVersion": APP_VERSION,
        "comfyui": {
            "installed": comfy_index.is_file(),
            "version": if comfy_index.is_file() { "内置定制前端（随 MORI 仓库）" } else { "未安装" },
            "detail": format!("{} 个前端资源文件", comfy_files),
        },
        "photocraft": {
            "installed": pc_index.is_file() && wasm_is_real(&pc_wasm),
            "version": format!("MORI 中文定制版 · rev {}", pc_rev),
            "detail": if wasm_is_real(&pc_wasm) {
                format!("{} MB · 简体中文界面", pc_wasm.metadata().map(|m| m.len() / 1048576).unwrap_or(0))
            } else {
                "wasm 未下载（可在「下载更新」里拉取）".to_string()
            },
        },
        "updateSource": "https://github.com/2471468057-bot/mori-workbench",
    }))
}

/// 从我们自己的 GitHub 仓库下载更新当前 MORI 前端 UI（public/comfyui、public/photocraft、index.html、src）。
/// 只更新 MORI 定制前端，不替换成官方 ComfyUI / PhotoCraft 版本。
#[tauri::command]
pub fn mori_update_frontend(component: String) -> Result<(), String> {
    let root = project_root().ok_or_else(|| "找不到项目根目录".to_string())?;
    let comp = component.clone();
    spawn_install(&component, move || {
        let home = home_dir();
        let cache = home.join(".mori").join("updates");
        let tgz = cache.join(format!("mori-workbench-{}.tar.gz", comp));
        let expect = 40_000_000u64;
        write_progress(&comp, "running", 0.0, "正在获取 MORI 仓库前端…");
        curl_download(REPO_TAR_URL, &tgz, &comp, "MORI 前端源码包", expect)?;

        let unpack = cache.join(format!("unpack-{}", comp));
        if unpack.exists() {
            let _ = std::fs::remove_dir_all(&unpack);
        }
        std::fs::create_dir_all(&unpack).map_err(|e| format!("创建解压目录失败：{e}"))?;
        write_progress(&comp, "running", 60.0, "正在解压…");
        let mut c = Command::new("tar.exe");
        c.args(["-xzf"]).arg(&tgz).arg("-C").arg(&unpack);
        c.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        no_window(&mut c);
        let status = c.status().map_err(|e| format!("启动 tar 失败：{e}"))?;
        if !status.success() {
            return Err(format!("解压失败（exit={:?}）", status.code()));
        }
        let src_root = unpack.join("mori-workbench-main");
        if !src_root.is_dir() {
            return Err("压缩包结构异常：缺少 mori-workbench-main".to_string());
        }

        let targets: Vec<&str> = match comp.as_str() {
            "comfyui" => vec!["public/comfyui"],
            "photocraft" => vec!["public/photocraft"],
            _ => vec!["index.html", "src", "public/comfyui", "public/photocraft"],
        };
        write_progress(&comp, "running", 80.0, "正在替换前端文件…");
        for rel in targets {
            let from = src_root.join(rel);
            let to = root.join(rel);
            if !from.exists() {
                continue;
            }
            if from.is_dir() {
                let _ = std::fs::remove_dir_all(&to);
                copy_dir(&from, &to)?;
            } else {
                let _ = std::fs::copy(&from, &to);
            }
        }
        let _ = std::fs::remove_dir_all(&unpack);
        Ok(())
    })
}

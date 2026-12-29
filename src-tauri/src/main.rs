// 任何构建（含 debug）都不弹控制台窗口 ——
// 之前是 cfg_attr(not(debug_assertions), ...)，只在 release 生效，
// 而交付脚本用的是 tauri build --debug，所以双击总会弹出黑窗口。
#![windows_subsystem = "windows"]

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use tauri::Manager;

mod window_state;
mod dsh_bridge;
mod fs_browse;
mod canvas_bridge;
mod download;
mod llama;
mod api_tasks;
mod builtin;
mod doubao_cli;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// CREATE_NO_WINDOW：抑制 cmd / powershell 子进程的黑框
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

// 配置编译期内嵌，前端无法篡改启动路径
const CONFIG_JSON: &str = include_str!("../launcher.config.json");

#[derive(Debug, Clone, Deserialize)]
struct LaunchEntry {
    /// 目标：.exe / .bat / .cmd / .ps1 / .sh 的绝对路径
    program: String,
    #[serde(default)]
    args: Vec<String>,
    /// 工作目录，缺省取 program 所在目录
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    detail_url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct LauncherConfig {
    projects: HashMap<String, LaunchEntry>,
}

static CONFIG: OnceLock<LauncherConfig> = OnceLock::new();

fn config() -> &'static LauncherConfig {
    CONFIG.get_or_init(|| {
        serde_json::from_str(CONFIG_JSON).expect("launcher.config.json 解析失败")
    })
}

#[derive(Serialize)]
struct LaunchResult {
    pid: u32,
    program: String,
}

/// 启动项目对应程序。前端只传 project_id，路径由后端配置决定。
#[tauri::command]
fn launch(project_id: String) -> Result<LaunchResult, String> {
    let entry = config()
        .projects
        .get(&project_id)
        .ok_or_else(|| format!("项目未注册：{project_id}"))?;

    let program = PathBuf::from(&entry.program);
    if !program.is_file() {
        return Err(format!("找不到可执行文件：{}", program.display()));
    }

    let mut cmd = build_command(&program, &entry.args);

    let cwd = entry
        .cwd
        .as_ref()
        .map(PathBuf::from)
        .or_else(|| program.parent().map(Path::to_path_buf));
    if let Some(dir) = cwd {
        if dir.is_dir() {
            cmd.current_dir(dir);
        }
    }

    let child = cmd
        .spawn()
        .map_err(|e| format!("启动 {} 失败：{e}", program.display()))?;

    Ok(LaunchResult {
        pid: child.id(),
        program: program.display().to_string(),
    })
}

/// 用系统默认浏览器打开项目详情页
#[tauri::command]
fn open_detail(project_id: String) -> Result<(), String> {
    let url = config()
        .projects
        .get(&project_id)
        .and_then(|e| e.detail_url.clone())
        .ok_or_else(|| format!("项目 {project_id} 未配置详情地址"))?;

    open_url(&url)
}

/// 按扩展名选择启动方式
fn build_command(program: &Path, args: &[String]) -> Command {
    let ext = program
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();

    let mut cmd = match ext.as_str() {
        "bat" | "cmd" => {
            let mut c = Command::new("cmd");
            c.arg("/C").arg(program);
            c
        }
        "ps1" => {
            let mut c = Command::new("powershell");
            c.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
                .arg(program);
            c
        }
        "sh" | "bash" => {
            let mut c = Command::new("bash");
            c.arg(program);
            c
        }
        _ => Command::new(program),
    };

    cmd.args(args);
    hide_console(&mut cmd);
    cmd
}

fn hide_console(cmd: &mut Command) {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

/// 启动画布生成后端（ComfyUI + comfyui-gateway）。
///
/// 按「环境变量 → 从 exe 目录向上找 → 从工作目录向上找」的顺序定位
/// `scripts\start-comfy.bat`，所以换设备/换盘符都不用改代码。
#[tauri::command]
fn comfy_launch_backend() -> Result<String, String> {
    fn push_ancestors(mut dir: Option<std::path::PathBuf>, roots: &mut Vec<std::path::PathBuf>) {
        for _ in 0..8 {
            match dir {
                Some(d) => {
                    roots.push(d.clone());
                    dir = d.parent().map(|p| p.to_path_buf());
                }
                None => break,
            }
        }
    }

    let mut roots: Vec<std::path::PathBuf> = Vec::new();
    // 1) 显式指定优先
    if let Ok(p) = std::env::var("MORI_COMFY_BAT") {
        let pb = std::path::PathBuf::from(&p);
        if pb.is_file() {
            roots.insert(0, pb);
        }
    }
    push_ancestors(std::env::current_exe().ok().and_then(|e| e.parent().map(|p| p.to_path_buf())), &mut roots);
    push_ancestors(std::env::current_dir().ok(), &mut roots);

    let mut bat: Option<std::path::PathBuf> = None;
    for r in &roots {
        if r.is_file() && r.extension().and_then(|s| s.to_str()) == Some("bat") {
            bat = Some(r.clone());
            break;
        }
        for cand in ["scripts\\start-comfy.bat", "hypergryph-launcher\\scripts\\start-comfy.bat"] {
            let p = r.join(cand);
            if p.is_file() {
                bat = Some(p);
                break;
            }
        }
        if bat.is_some() {
            break;
        }
    }

    let bat = bat.ok_or_else(|| "找不到 scripts\\start-comfy.bat".to_string())?;
    let work = bat
        .parent()
        .and_then(|p| p.parent())
        .map(|p| p.to_path_buf())
        .unwrap_or_default();

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        // 直接 cmd /C <bat>（不经过 start），配合 CREATE_NO_WINDOW：
        // 全程没有可见控制台窗口。bat 内部再以 start /B 拉起 ComfyUI，也不弹窗。
        // 之前用 start 会新开一个黑框，bat 里的报错全显示在里面。
        Command::new("cmd")
            .args(["/C", &bat.to_string_lossy()])
            .current_dir(work)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("启动后端失败：{e}"))?;
    }
    #[cfg(not(windows))]
    {
        let _ = work;
        return Err("当前平台暂不支持自动启动".to_string());
    }

    Ok(bat.to_string_lossy().to_string())
}

/// 探测 ComfyUI 的 8188 是否在监听。
///
/// 必须放在 Rust 侧：前端 fetch 会被 ComfyUI 的 CORS 挡掉
/// （它不返回 Access-Control-Allow-Origin），于是无论服务是否在跑，
/// fetch 都抛错，页面永远显示「未响应」。这里走纯 TCP，不涉及跨域策略。
#[tauri::command]
async fn comfy_probe() -> bool {
    tauri::async_runtime::spawn_blocking(|| {
        use std::net::{TcpStream, ToSocketAddrs};
        use std::time::Duration;
        let addrs = match "127.0.0.1:8188".to_socket_addrs() {
            Ok(a) => a,
            Err(_) => return false,
        };
        for addr in addrs {
            if TcpStream::connect_timeout(&addr, Duration::from_millis(1200)).is_ok() {
                return true;
            }
        }
        false
    })
    .await
    .unwrap_or(false)
}

fn open_url(url: &str) -> Result<(), String> {    #[cfg(windows)]
    {
        // 空字符串 "" 是 start 的窗口标题占位，避免 URL 被当成标题
        Command::new("cmd")
            .args(["/C", "start", ""])
            .arg(url)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("打开浏览器失败：{e}"))
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(url)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("打开浏览器失败：{e}"))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(url)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("打开浏览器失败：{e}"))
    }
}

/// Windows 原生层二次清除窗口阴影。
///
/// `tauri.conf.json` 的 `shadow: false` 只在窗口创建时生效，Windows 在窗口 show
/// 之后仍会自行补一层 DWM 阴影，表现为圆角窗口外缘的灰边／白边。
/// 因此必须在 setup 里再关一次，并且从 `#[cfg(target_os = "windows")]` 调用，
/// 避免非 Windows 平台编译时出现未使用函数告警。
#[cfg(target_os = "windows")]
fn force_clear_shadow(win: &tauri::WebviewWindow) {
    let _ = win.set_shadow(false);
}

/// 窗口状态的节流保存器。
#[derive(Default)]
pub struct WindowSaver {
    inner: window_state::ThrottledSaver,
}

impl WindowSaver {
    fn save_now(&self, app: &tauri::AppHandle, state: &window_state::WindowState) {
        self.inner.save_now(app, state);
    }
    fn force_save(&self, app: &tauri::AppHandle, state: &window_state::WindowState) {
        self.inner.force_save(app, state);
    }
}

/// 采集当前窗口状态。
///
/// 尺寸一律用物理像素：Windows 的 DPI 缩放在 WebView 与 Tauri 的
/// scale_factor 不一致（本机 devicePixelRatio=1.17 但 scale_factor=1），
/// 做逻辑/物理换算会把尺寸放错。存物理、恢复物理才不会偏。
fn capture_state(window: &tauri::Window) -> window_state::WindowState {
    let mut state = window_state::WindowState::default();
    // 存逻辑像素：Tauri 的 minWidth/minHeight 与 set_size(LogicalSize) 都以逻辑像素计量，
    // 保存与恢复必须用同一单位，否则会被最小尺寸截断。
    let scale = window.scale_factor().unwrap_or(1.0);
    if let Ok(size) = window.inner_size() {
        state.width = ((size.width as f64) / scale).round() as u32;
        state.height = ((size.height as f64) / scale).round() as u32;
    }
    if let Ok(pos) = window.outer_position() {
        state.x = pos.x;
        state.y = pos.y;
    }
    state.maximized = window.is_maximized().unwrap_or(false);
    state
}

/// 启动 MORI 内置开源浏览器（Electron 44，多标签 + 右键图片导入画布）。
/// 导入目录由 MORI 前端轮询，新图片自动收进无限画布。
#[tauri::command]
fn mori_browser_launch() -> Result<String, String> {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map(std::path::PathBuf::from)
        .map_err(|_| "无法确定用户目录".to_string())?;
    let app_dir = home.join(".mori").join("browser-imports");
    std::fs::create_dir_all(&app_dir).map_err(|e| format!("创建导入目录失败：{e}"))?;

    let exe = std::path::PathBuf::from("G:\\xbaos-runtime\\electron\\dist\\electron.exe");
    if !exe.is_file() {
        return Err("未找到 Electron 运行时：G:\\xbaos-runtime\\electron\\dist\\electron.exe".to_string());
    }
    // 从 current_exe 向上找项目根（含 browser-app）
    let mut root = std::env::current_exe().ok().and_then(|e| e.parent().map(|p| p.to_path_buf()));
    // 也检查当前工作目录及 builtin::project_root（exe 在 cargo-target 时靠它们定位）
    if let Some(r) = builtin::project_root() {
        root = Some(r);
    }
    let mut app_dir_path = None;
    for _ in 0..8 {
        if let Some(ref r) = root {
            let cand = r.join("browser-app");
            if cand.join("main.cjs").is_file() && cand.join("package.json").is_file() {
                app_dir_path = Some(cand);
                break;
            }
            root = r.parent().map(|p| p.to_path_buf());
        } else { break; }
    }
    if app_dir_path.is_none() {
        if let Ok(cwd) = std::env::current_dir() {
            let cand = cwd.join("browser-app");
            if cand.join("main.cjs").is_file() { app_dir_path = Some(cand); }
        }
    }
    let app_dir_path = app_dir_path.ok_or_else(|| "找不到 browser-app 目录".to_string())?;

    #[cfg(windows)]
    {
        let mut c = Command::new(&exe);
        // 传目录而非 main.cjs：Electron 按 package.json 的 main 启动。
        // 不用 CREATE_NO_WINDOW：Electron 是 GUI 程序，不弹黑框，抑制标志反而可能影响窗口创建。
        // 关键：DSH 环境注入了 ELECTRON_RUN_AS_NODE=1，会让 electron.exe 退化为纯 Node
        // 导致 require('electron') 报 MODULE_NOT_FOUND；启动 GUI 必须清除它。
        c.env_remove("ELECTRON_RUN_AS_NODE");
        c.arg(&app_dir_path)
            .arg("--mori-import-dir")
            .arg(&app_dir);
        c.spawn().map_err(|e| format!("启动浏览器失败：{e}"))?;
    }
    #[cfg(not(windows))]
    {
        Command::new(&exe)
            .env_remove("ELECTRON_RUN_AS_NODE")
            .arg(&app_dir_path)
            .arg("--mori-import-dir")
            .arg(&app_dir)
            .spawn()
            .map_err(|e| format!("启动浏览器失败：{e}"))?;
    }
    Ok(app_dir.to_string_lossy().to_string())
}

/// 读取浏览器导出的图片文件（base64），供前端导入画布后清理
#[tauri::command]
fn mori_browser_take_imports() -> Result<Vec<serde_json::Value>, String> {
    let dir = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map(std::path::PathBuf::from)
        .map_err(|_| "无法确定用户目录".to_string())?
        .join(".mori")
        .join("browser-imports");
    if !dir.is_dir() { return Ok(Vec::new()); }
    use base64::Engine;
    let mut out = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            let p = e.path();
            if !p.is_file() { continue; }
            let ext = p.extension().and_then(|s| s.to_str()).unwrap_or("").to_ascii_lowercase();
            if !matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif") { continue; }
            let bytes = match std::fs::read(&p) { Ok(b) => b, Err(_) => continue };
            let mime = match ext.as_str() {
                "jpg" | "jpeg" => "image/jpeg",
                "webp" => "image/webp",
                "gif" => "image/gif",
                _ => "image/png",
            };
            let data_url = format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes));
            let _ = std::fs::remove_file(&p);
            out.push(serde_json::json!({
                "name": p.file_name().and_then(|s| s.to_str()).unwrap_or("image.png"),
                "dataUrl": data_url,
            }));
        }
    }
    Ok(out)
}

fn main() {
    // Force WebView2 to use the real NVIDIA GPU (ANGLE Direct3D11).
    // The machine also has a 'GameViewer Virtual Display Adapter'; without this
    // hint the GPU process can fall back to software compositing, which burns
    // ~50% CPU and makes window switching stutter.
    // Existing args (e.g. --remote-debugging-port) are appended.
    #[cfg(target_os = "windows")]
    unsafe {
        let existing = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").unwrap_or_default();
        let base = "--use-angle=d3d11 --enable-gpu-rasterization --disable-gpu-driver-bug-workarounds";
        let combined = if existing.is_empty() {
            base.to_string()
        } else {
            format!("{} {}", base, existing)
        };
        std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", combined);
    }

    tauri::Builder::default()
        .manage(dsh_bridge::BridgeState::default())
            .manage(llama::LlamaState::default())
        .manage(WindowSaver::default())
        .setup(|app| {
            // ── 固定窗口尺寸 + 贴右边缘 ──
            // 每次都强制成 1729×894（逻辑像素），避免 Windows/Tauri 恢复上次关闭时的尺寸，
            // 保证「打开就是固定大小」。用 LogicalSize 是因为 1729 是 CSS 逻辑像素基准，
            // 在高 DPI（如 1.17 缩放）下 PhysicalSize 会把它当成物理像素而缩小。
            if let Some(window) = app.get_webview_window("main") {
                /* 恢复上次关闭时的尺寸与位置。
                   用户拖动缩放后的大小应跨会话保留。
                   位置必须落在当前已连接的显示器上，
                   否则回落到鼠标所在显示器。 */
                // 选择目标显示器：
                // 优先用鼠标所在的已激活显示器，否则用主屏。
                // 不再硬绑 DISPLAY2——该显示器可能未激活，
                // 窗口落在未激活显示器上会走软件合成，
                // GPU 进程空转到 40~60% CPU，切窗口时明显卡顿。
                let cursor = window.cursor_position().ok();
                let monitors = app.available_monitors().ok().unwrap_or_default();
                let hit = cursor.and_then(|c| {
                    let cx = c.x as i32;
                    let cy = c.y as i32;
                    monitors.iter().find(|m| {
                        let p = m.position();
                        let s = m.size();
                        cx >= p.x
                            && cy >= p.y
                            && cx < p.x + s.width as i32
                            && cy < p.y + s.height as i32
                    })
                });
                // 兑底：取名称含 DISPLAY1 的主屏（未命中则用第一个）
                let primary = monitors
                    .iter()
                    .find(|m| m.name().map(|n| n.contains("DISPLAY1")).unwrap_or(false))
                    .or_else(|| monitors.first());
                // 已保存的状态：只有当位置仍在某个已连接显示器的
                // 可见区域内时才恢复，否则会恢复到已断开的屏幕上。
                let saved = window_state::load(app.handle());
                let saved_visible = saved.as_ref().and_then(|st| {
                    monitors.iter().find(|m| {
                        let p = m.position();
                        let s = m.size();
                        let wa = m.work_area();
                        st.x >= wa.position.x - 40
                            && st.y >= wa.position.y - 40
                            && st.x < p.x + s.width as i32
                            && st.y < p.y + s.height as i32
                    })
                });
                if let Some(st) = saved.as_ref() {
                    // 尺寸总是恢复上次的（即使位置需要重置）
                    let _ = window.set_size(tauri::LogicalSize::new(st.width as f64, st.height as f64));
                    if saved_visible.is_some() {
                        // 位置仍在已连接显示器上，原样恢复
                        let _ = window.set_position(tauri::PhysicalPosition::new(st.x, st.y));
                    } else if let Some(monitor) = hit.or(primary) {
                        // 位置已失效（显示器已断开）：只重置位置，保留尺寸
                        let area = monitor.work_area();
                        let _ = window.set_position(tauri::PhysicalPosition::new(
                            area.position.x + 12,
                            area.position.y + 48,
                        ));
                    }
                    if st.maximized {
                        let _ = window.maximize();
                    }
                } else if let Some(monitor) = hit.or(primary) {
                    let area = monitor.work_area();
                    let scale = monitor.scale_factor();
                    let logical_w = ((area.size.width as f64) / scale).min(1729.0) - 24.0;
                    let logical_h = ((area.size.height as f64) / scale).min(894.0) - 96.0;
                    let _ = window.set_size(tauri::LogicalSize::new(logical_w, logical_h));
                    let _ = window.set_position(tauri::PhysicalPosition::new(
                        area.position.x + 12,
                        area.position.y + 48,
                    ));
                } else {
                    let _ = window.set_size(tauri::LogicalSize::new(1729.0f64, 894.0f64));
                }

                // ── 透明窗口关键修复 ──
                // WebView2 默认给页面铺一层不透明白底，导致 CSS 的圆角外露出白色直角。
                // 这里把 webview 自身背景设为全透明，让页面 html/body 的透明真正生效。
                let _ = window.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));

                // ── Windows 原生层二次清阴影 ──
                // tauri.conf.json 的 shadow:false 只作用于创建瞬间；
                // Windows 在窗口 show 之后仍会自己补 DWM 阴影，表现为圆角外的灰边。
                // 必须在运行时再关一次。
                #[cfg(target_os = "windows")]
                {
                    let _ = window.set_shadow(false);
                    force_clear_shadow(&window);
                }
            }

            /*
             * ── 打开软件就静默拉起 ComfyUI 后端 ──
             *
             * 之前是「首次生成时才懒启动」，用户要先等一次冷启动（约 30–60s），
             * 而且那时界面已经在转圈了。改成开机即拉起：
             *   · 放后台线程 —— 窗口照常秒开，不阻塞界面；
             *   · 全程静默 —— start-comfy.bat 内部用 start /B + CREATE_NO_WINDOW，
             *     不会弹任何控制台窗口；
             *   · 幂等 —— bat 会先探测 8188/8190，已在跑就直接跳过，
             *     所以反复开关软件不会重复启动、也不会杀掉正在跑的实例；
             *   · 可用 MORI_AUTO_COMFY=0 关掉（调试或临时省显存时用）。
             */
            if std::env::var("MORI_AUTO_COMFY").ok().as_deref() != Some("0") {
                std::thread::spawn(|| match comfy_launch_backend() {
                    Ok(bat) => eprintln!("[comfy] 已静默启动生成后端：{bat}"),
                    Err(err) => eprintln!("[comfy] 自动启动失败：{err}"),
                });
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            // 切回窗口时 DWM 需重建透明窗口的合成表面，
            // 会有一帧的空白/卡顿。这里在获得焦点时提醒 WebView 重绘，
            // 让缓存的一帧直接用上，避免看到中间帧。
            #[cfg(target_os = "windows")]
            if let tauri::WindowEvent::Focused(true) = event {
                let _ = window.set_focus();
            }

            // 保存窗口尺寸/位置，使下次启动恢复
            let app = window.app_handle().clone();
            match event {
                tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Moved(_) => {
                    let saver = app.state::<WindowSaver>();
                    let state = capture_state(&window);
                    saver.save_now(&app, &state);
                }
                tauri::WindowEvent::CloseRequested { .. } => {
                    let saver = app.state::<WindowSaver>();
                    let state = capture_state(&window);
                    saver.force_save(&app, &state);
                }
                _ => {}
            }
        })
        
.invoke_handler(tauri::generate_handler![
            launch,
            open_detail,
            comfy_launch_backend,
            comfy_probe,
            mori_browser_launch,
            mori_browser_take_imports,
            builtin::builtin_components_status,
            builtin::builtin_install_component,
            builtin::builtin_install_progress,
            builtin::mori_version_info,
            builtin::mori_update_frontend,
            dsh_bridge::dsh_start,
            dsh_bridge::dsh_poll,
            dsh_bridge::dsh_request,
            dsh_bridge::dsh_prompt,
            dsh_bridge::dsh_notify,
            dsh_bridge::dsh_respond,
            dsh_bridge::dsh_status,
            dsh_bridge::dsh_stop,
            dsh_bridge::dsh_diagnostics,
            fs_browse::fs_read_dir,
            fs_browse::fs_read_tree,
            fs_browse::fs_dir_fingerprint,
            fs_browse::fs_probe_image_size,
            api_tasks::api_create_image_task,
            fs_browse::fs_is_dir,
            fs_browse::fs_quick_places,
    fs_browse::fs_read_media_data_url,
    fs_browse::fs_read_bytes,
            fs_browse::fs_save_generated_image,
            fs_browse::fs_save_video,
            fs_browse::fs_export_file,
            fs_browse::fs_pick_folder,
            fs_browse::fs_open_with_default,
            fs_browse::fs_make_thumbnail,
            fs_browse::fs_import_file,
            fs_browse::fs_import_bytes,
            canvas_bridge::canvas_paths,
            canvas_bridge::canvas_take_commands,
            canvas_bridge::canvas_write_state,
            canvas_bridge::canvas_append_result,
            canvas_bridge::canvas_clear_results,
            download::download_start,
            download::download_size,
            download::reveal_path,
            llama::llama_start,
            llama::llama_status,
            llama::llama_stop,
            llama::llama_models,
            llama::llama_model_dir,
            llama::llama_set_model_dir,
            llama::api_fetch_models,
            llama::api_generate_image
            , doubao_cli::doubao_cli_status
            , doubao_cli::doubao_cli_accounts
            , doubao_cli::doubao_cli_remove_account
            , doubao_cli::doubao_cli_login
            , doubao_cli::doubao_cli_logout
            , doubao_cli::doubao_cli_generate_image
            , doubao_cli::doubao_cli_generate_video
        ])
        .build(tauri::generate_context!())
        .expect("Tauri 应用启动失败")
        .run(|app_handle, event| {
            // 退出前收掉 DSH 运行时，避免留下孤儿 node 进程。
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<dsh_bridge::BridgeState>() {
                    dsh_bridge::shutdown(&state);
                }
                if let Some(state) = app_handle.try_state::<llama::LlamaState>() {
                    llama::shutdown(&state);
                }
            }
        });
}

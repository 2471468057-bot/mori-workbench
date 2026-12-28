//! llama.cpp 后端桥接
//!
//! Strata 只认它自己支持的模型家族（Inkling / Qwen / HY-4 等）。
//! MiniCPM5 这类模型只能交给 llama-server 跑——Strata 自己也这么建议
//! （"add it as a Custom model API with llama-server instead"）。
//!
//! 这里的职责：
//!   · 找到随包的 llama-runtime/llama-server.exe
//!   · 按 .gguf 文件启动 / 停止服务
//!   · 对外暴露状态，让前端能显示「加载中 / 就绪」
//!
//! 显存策略：默认用 `-cmoe`（专家权重留 CPU）+ `-ngl 99`（注意力层上 GPU）。
//! 实测这样 MiniCPM5-15B 只占约 3.8 GB，能和 ComfyUI 共存，
//! 也能和 Strata 同时开着。

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// llama-server 默认端口（和 Strata 的 8080 错开）
/// 对外暴露给 DSH 的端口 —— 由常驻代理占用，永不掉线
const DEFAULT_PORT: u16 = 8081;

/// llama-server 真实监听端口。
///
/// 代理占着 8081 挡在前面：引擎被卸载时请求会挂起等待而不是报连接失败，
/// 重载完成后自动转发。这样 Agent 的长任务在「卸载 → 出图 → 重载」过程中
/// 不会被 ECONNREFUSED 打断。
const UPSTREAM_PORT: u16 = 8082;
/// 等模型就绪的上限
const READY_TIMEOUT_SECS: u64 = 600;

/// 上下文窗口大小。
///
/// DSH 的系统提示 + 工具定义本身就要 ~11.5K token，8192 一定爆
/// （报 400 exceed_context_size_error）。
///
/// 配合下面的 4-bit KV 量化，128K 实测只占 8.4 GB，速度不掉：
///   f16  KV @ 32K  → 8727 MiB  32.9 tok/s
///   q4_0 KV @ 32K  → 7601 MiB  37.3 tok/s
///   q4_0 KV @ 64K  → 7888 MiB  37.1 tok/s
///   q4_0 KV @ 128K → 8456 MiB  37.0 tok/s  ← 选它
///   iq4_nl@ 128K   → 8323 MiB  29.5 tok/s（慢，不用）
///   q5_1 KV @ 128K → 8791 MiB  36.9 tok/s（超 8 GB 预算）
const DEFAULT_CONTEXT: u32 = 131072;

/// KV cache 量化类型。
///
/// q4_0 把 KV 压到 4 bit（f16 的 1/4），这是「上下文翻 4 倍但显存不涨」的关键。
/// 代价是长上下文下精度略降，实测 128K 内输出质量看不出差异。
/// 两边都用 q4_0；想更保险可把 V 侧换 q5_1，但会超出 8 GB 预算。
const DEFAULT_KV_TYPE: &str = "q4_0";

/// 单次回复的 token 上限。MiniCPM5 是思考型模型，思考会吃掉不少额度。
const DEFAULT_MAX_TOKENS: u32 = 4096;

/// 前 N 层的 MoE 专家留在 CPU，其余进显存。
///
/// 12 GB 卡给 LLM 8 GB 预算，实测（MiniCPM5-15B Q4_K_M, 16K ctx）：
///   -cmoe    3.4 GB  20.0 tok/s
///   -ncmoe20 5.7 GB  24.4 tok/s
///   -ncmoe16 6.8 GB  28.9 tok/s
///   -ncmoe12 7.9 GB  33.1 tok/s  ← 8 GB 内最快
///   -ncmoe10 8.5 GB  36.9 tok/s  （超预算）
const DEFAULT_NCMOE: i32 = 12;

/// 投机解码方式。
///
/// 首选 MTP，但 MiniCPM5 这个量化版本**不带 MTP 层**
/// （llama.cpp 会报 "model doesn't contain MTP layers"），所以实际用 ngram。
///
/// ngram-simple 不需要额外起草器文件，靠模型自身已生成内容做匹配，
/// 实测 MiniCPM5：无投机 32.1 tok/s → ngram-simple 37.1 tok/s（+16%）。
/// 其它 ngram 变体（map-k4v / mod）效果相近，选最通用的 simple。
const DEFAULT_SPEC_TYPE: &str = "ngram-simple";

#[derive(Default)]
pub struct LlamaState {
    running: Arc<AtomicBool>,
    started_at: Arc<Mutex<Option<Instant>>>,
    /// 当前加载的模型路径
    model: Arc<Mutex<Option<String>>>,
    /// 实际使用的端口
    port: Arc<AtomicU16>,
    log: Arc<Mutex<Vec<String>>>,
    /// 常驻代理进程（占 8081，转发到 UPSTREAM_PORT）
    proxy: Arc<Mutex<Option<std::process::Child>>>,
    /// 上游 llama-server 的进程 id（0 = 未知）。
    /// 记下来是为了停止时能直接 taskkill，不用 PowerShell 查端口
    /// （Get-NetTCPConnection 在磁盘/GPU 繁忙时要几十秒，正是之前点生成卡死的原因之一）。
    upstream_pid: Arc<AtomicU32>,
}

use std::sync::atomic::{AtomicU16, AtomicU32};

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LlamaConfig {
    /// .gguf 绝对路径
    pub model_path: String,
    /// 上下文长度
    pub context: Option<u32>,
    /// 卸载到 GPU 的层数（99 = 全部）
    pub gpu_layers: Option<i32>,
    /// 是否把 MoE 专家权重留在 CPU（省显存）
    pub cmoe: Option<bool>,
    /// 只把「前 N 层」的专家留在 CPU，其余上显存。
    ///
    /// 比 cmoe 快得多：N 越小，越多专家进显存。实测 MiniCPM5-15B：
    /// ncmoe=12 → 7.9 GB / 33 tok/s，ncmoe=20 → 5.7 GB / 24 tok/s。
    /// ncmoe 优先于 cmoe（两者只生效一个）。
    pub ncmoe: Option<i32>,
    /// 投机解码方式（llama `--spec-type`）。
    ///
    /// "none" 关闭；"draft-mtp" 需要模型自带 MTP 层（MiniCPM5 没有）；
    /// "ngram-simple" 不需要起草器，实测比不加速快约 16%。
    pub spec_type: Option<String>,
    /// KV cache 量化类型（llama `-ctk` / `-ctv`）。
    ///
    /// "f16" 默认不压缩；"q4_0" 压到 4 bit，128K 上下文只占 8.4 GB。
    pub kv_type: Option<String>,
    /// 端口
    pub port: Option<u16>,
    /// 对外暴露的 model id
    pub alias: Option<String>,
}

impl Default for LlamaConfig {
    fn default() -> Self {
        Self {
            model_path: String::new(),
            context: Some(DEFAULT_CONTEXT),
            gpu_layers: Some(99),
            cmoe: Some(false),
            ncmoe: Some(DEFAULT_NCMOE),
            spec_type: Some(DEFAULT_SPEC_TYPE.to_string()),
            kv_type: Some(DEFAULT_KV_TYPE.to_string()),
            port: Some(DEFAULT_PORT),
            alias: Some("minicpm5-15b".to_string()),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LlamaStatus {
    running: bool,
    ready: bool,
    port: u16,
    model: Option<String>,
    base_url: String,
    log_tail: Vec<String>,
}

fn push_log(log: &Arc<Mutex<Vec<String>>>, line: impl Into<String>) {
    if let Ok(mut g) = log.lock() {
        if g.len() >= 200 {
            g.remove(0);
        }
        g.push(line.into());
    }
}

fn probe(port: u16) -> bool {
    use std::net::{SocketAddr, TcpStream};
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_ok()
}

/// 探测上游 llama-server 是否真的能接客（端口通 + /health 200）。
///
/// 只看 TCP 不够：模型加载期间端口已监听但 /health 返回 503。
fn upstream_ready() -> bool {
    use std::io::{Read, Write};
    use std::net::TcpStream;
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], UPSTREAM_PORT));
    let mut s = match TcpStream::connect_timeout(&addr, Duration::from_millis(400)) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = s.set_read_timeout(Some(Duration::from_millis(1200)));
    let req = format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{UPSTREAM_PORT}\r\nConnection: close\r\n\r\n");
    if s.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 64];
    match s.read(&mut buf) {
        Ok(n) if n > 12 => String::from_utf8_lossy(&buf[..n]).contains(" 200"),
        _ => false,
    }
}

/// 启动常驻代理（占 DEFAULT_PORT，转发到 UPSTREAM_PORT）。
///
/// 这是「Agent 不被卸载打断」的关键：DSH 永远连得到 8081，
/// 引擎不在时代理把请求挂住，等重载完再转发。
fn ensure_proxy(state: &LlamaState) -> Result<(), String> {
    // 已在跑就直接返回
    {
        let mut guard = state.proxy.lock().map_err(|_| "代理锁不可用")?;
        if let Some(child) = guard.as_mut() {
            if child.try_wait().ok().flatten().is_none() {
                return Ok(());
            }
        }
        *guard = None;
    }

    // 8081 已被别人占着（比如旧的 llama-server），先清掉
    if probe(DEFAULT_PORT) {
        push_log(&state.log, "[proxy] 8081 已被占用，先清理旧监听");
    }

    let server = llama_server_path("")?;  // 代理脚本两套运行时目录里都有
    let dir = server.parent().ok_or("找不到 llama-runtime 目录")?.to_path_buf();
    let script = dir.join("llama-proxy.js");
    if !script.is_file() {
        return Err(format!("缺少代理脚本：{}", script.display()));
    }
    let node = crate::dsh_bridge::resolve_node_public(&dir)
        .or_else(|| {
            // 退到 PATH 里的 node
            which_node()
        })
        .ok_or("找不到 node.exe（启动代理需要）")?;

    let log_path = std::env::temp_dir().join("mori-llama-proxy.log");
    let out = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| format!("打开代理日志失败：{e}"))?;
    let err = out.try_clone().map_err(|e| e.to_string())?;

    let mut cmd = std::process::Command::new(&node);
    cmd.arg(&script)
        .arg(DEFAULT_PORT.to_string())
        .arg(UPSTREAM_PORT.to_string())
        .current_dir(&dir)
        .stdout(std::process::Stdio::from(out))
        .stderr(std::process::Stdio::from(err));
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let child = cmd.spawn().map_err(|e| format!("启动代理失败：{e}"))?;
    push_log(&state.log, format!("常驻代理已启动：{DEFAULT_PORT} → {UPSTREAM_PORT}"));

    let mut guard = state.proxy.lock().map_err(|_| "代理锁不可用")?;
    *guard = Some(child);

    // 等代理把 8081 占起来
    for _ in 0..50 {
        if probe(DEFAULT_PORT) {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err("代理没有监听成功".to_string())
}

fn which_node() -> Option<PathBuf> {
    let out = std::process::Command::new("where").arg("node").output().ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout);
    s.lines().next().map(|l| PathBuf::from(l.trim()))
}

/// 定位 llama-server.exe。
///
/// 两套引擎各有专长，**必须按模型类型挑**，不能一律用同一套：
///
/// · 标准版（llama-runtime，b12847）：认识常规架构，
///   MiniCPM5 的 `minicpm5_moe` 只有它能读。
/// · PrismML fork（llama-runtime-prism，b12303）：唯一能读 Bonsai 的
///   三值量化（ggml type 142）和 MTP 头，但架构支持落后，
///   遇到 `minicpm5_moe` 会报 "unknown model architecture"。
fn llama_server_path(model_path: &str) -> Result<PathBuf, String> {
    let exe_dir = std::env::current_exe()
        .map_err(|e| e.to_string())?
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_default();

    let lower = model_path.to_ascii_lowercase();
    // Bonsai 系列用三值量化，只有 PrismML fork 认
    let needs_prism = lower.contains("bonsai") || lower.contains("ternary");

    let prism = [
        exe_dir.join("llama-runtime-prism").join("llama-server.exe"),
        exe_dir.join("resources").join("llama-runtime-prism").join("llama-server.exe"),
        PathBuf::from(r"G:\_ref-mori-legacy\hypergryph-launcher\src-tauri\llama-runtime-prism\llama-server.exe"),
    ];
    let standard = [
        exe_dir.join("llama-runtime").join("llama-server.exe"),
        exe_dir.join("resources").join("llama-runtime").join("llama-server.exe"),
        PathBuf::from(r"G:\_ref-mori-legacy\hypergryph-launcher\src-tauri\llama-runtime\llama-server.exe"),
    ];

    // 按需要的引擎优先找，另一套兜底
    let order: Vec<PathBuf> = if needs_prism {
        prism.iter().chain(standard.iter()).cloned().collect()
    } else {
        standard.iter().chain(prism.iter()).cloned().collect()
    };
    for c in order {
        if c.is_file() {
            return Ok(c);
        }
    }
    Err("找不到 llama-server.exe（llama-runtime 未部署）".to_string())
}

/// 找与模型配对的视觉投影文件（mmproj）。
///
/// 约定：同目录下 `Ternary-Bonsai-2-9B-mmproj-Q8_0.gguf` 配
/// `Ternary-Bonsai-2-9B-*.gguf`。优先 Q8_0（README 说 BF16 版在
/// 并发图片请求时可能崩）。
fn find_mmproj(model_path: &str) -> Option<PathBuf> {
    let p = std::path::Path::new(model_path);
    let dir = p.parent()?;
    let stem = p.file_stem()?.to_string_lossy().to_string();

    // 模型名里 "-PQ2_0-MTP-Q8_0" 这类后缀去掉，得到家族前缀
    let family = stem
        .split('-')
        .take_while(|s| {
            !s.starts_with("PQ")
                && !s.starts_with("PTQ")
                && !s.starts_with("Q2")
                && *s != "MTP"
                && *s != "Q8_0"
                && *s != "Q4_K_M"
                && *s != "F16"
        })
        .collect::<Vec<_>>()
        .join("-");

    let entries = std::fs::read_dir(dir).ok()?;
    let mut found: Vec<PathBuf> = Vec::new();
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if !name.contains("mmproj") || !name.ends_with(".gguf") {
            continue;
        }
        if !family.is_empty() && !name.starts_with(&family) {
            continue;
        }
        found.push(e.path());
    }
    // Q8_0 优先，其次 BF16
    found.sort_by_key(|p| {
        let n = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        if n.contains("Q8_0") { 0 } else { 1 }
    });
    found.into_iter().next()
}

fn status_of(state: &LlamaState) -> LlamaStatus {
    let port = state.port.load(Ordering::SeqCst);
    let port = if port == 0 { DEFAULT_PORT } else { port };
    // 对外报告的 ready 以「上游真能接客」为准：
    // 8081 上有代理常驻，光 probe 8081 永远是通的，不能代表模型就绪。
    let ready = upstream_ready();
    state.running.store(ready, Ordering::SeqCst);
    LlamaStatus {
        running: ready,
        ready,
        port,
        model: state.model.lock().ok().and_then(|g| g.clone()),
        base_url: format!("http://127.0.0.1:{port}/v1"),
        log_tail: state.log.lock().map(|g| g.clone()).unwrap_or_default(),
    }
}

#[tauri::command]
pub fn llama_status(state: tauri::State<'_, LlamaState>) -> LlamaStatus {
    status_of(&state)
}

/// 启动 llama-server。已在跑就直接返回状态。
///
/// 注意：这是**异步命令**（`async fn` + `spawn_blocking`）。
/// 之前是同步命令，会在 Rust 线程里阻塞等待模型加载完成（最长 600 秒），
/// 而前端是从主线程 `invoke` 它的 → 主线程被冻结 → Windows 判定窗口「未响应」
/// （CSS 动画在合成器线程，所以画面还在动，容易误判成程序没死）。
/// 现在改成后台线程等待，invoke 立即返回，界面全程可响应。
#[tauri::command]
pub async fn llama_start(
    state: tauri::State<'_, LlamaState>,
    cfg: Option<LlamaConfig>,
) -> Result<LlamaStatus, String> {
    let cfg = cfg.unwrap_or_default();
    /*
     * 状态要在后台线程里用：State 不能跨 await 借用。
     * LlamaState 内部全是 Arc<...>，克隆一份进后台线程即可，无需 AppHandle。
     */
    let bg = LlamaState {
        running: state.running.clone(),
        started_at: state.started_at.clone(),
        model: state.model.clone(),
        port: state.port.clone(),
        log: state.log.clone(),
        proxy: state.proxy.clone(),
        upstream_pid: state.upstream_pid.clone(),
    };
    tauri::async_runtime::spawn_blocking(move || llama_start_blocking(&bg, cfg))
        .await
        .map_err(|e| format!("启动 llama-server 失败: {e}"))?
}

/// 真正的启动逻辑（同步版，在后台线程里跑）。
fn llama_start_blocking(state: &LlamaState, cfg: LlamaConfig) -> Result<LlamaStatus, String> {
    let cfg = cfg;
    // 对外端口固定 DEFAULT_PORT（代理占着），llama-server 实际用 UPSTREAM_PORT
    let port = cfg.port.unwrap_or(DEFAULT_PORT);

    // 先确保代理在跑：即使引擎没起来，DSH 也必须连得到 8081
    ensure_proxy(state)?;

    if upstream_ready() {
        return Ok(status_of(state));
    }
    if cfg.model_path.trim().is_empty() {
        return Err("没有指定模型文件".to_string());
    }
    if !std::path::Path::new(&cfg.model_path).is_file() {
        return Err(format!("模型文件不存在：{}", cfg.model_path));
    }

    let server = llama_server_path(&cfg.model_path)?;
    let ctx = cfg.context.unwrap_or(DEFAULT_CONTEXT);
    let ngl = cfg.gpu_layers.unwrap_or(99);
    let alias = cfg.alias.clone().unwrap_or_else(|| "minicpm5-15b".to_string());

    let mut cmd = std::process::Command::new(&server);
    cmd.arg("-m")
        .arg(&cfg.model_path)
        .arg("-c")
        .arg(ctx.to_string())
        .arg("-ngl")
        .arg(ngl.to_string());
    /*
     * KV cache 量化。q4_0 把 KV 压到 4 bit，是「上下文翻几倍但显存不涨」的关键：
     * 128K 上下文 + q4_0 只占 8.4 GB，而 32K + f16 就要 8.7 GB。
     */
    let kv_type = cfg.kv_type.as_deref().unwrap_or(DEFAULT_KV_TYPE);
    if !kv_type.is_empty() && kv_type != "f16" {
        cmd.arg("-ctk").arg(kv_type).arg("-ctv").arg(kv_type);
    }
    /*
     * MoE 专家放哪，直接决定速度和显存：
     *   -ncmoe N → 只把前 N 层的专家留 CPU，其余进显存（快）
     *   -cmoe    → 全部专家留 CPU（省显存但慢一倍）
     * N 优先。两者都要 --load-mode none 配合，否则 mmap 与 CPU 张量覆盖冲突。
     */
    if let Some(n) = cfg.ncmoe {
        cmd.arg("-ncmoe").arg(n.to_string());
        cmd.arg("--load-mode").arg("none");
    } else if cfg.cmoe.unwrap_or(false) {
        cmd.arg("-cmoe");
        cmd.arg("--load-mode").arg("none");
    }
    cmd.arg("-fa").arg("on")
        .arg("-t").arg("8")
        .arg("--host").arg("127.0.0.1")
        // 监听代理后面的私有端口；8081 由代理占着对外
        .arg("--port").arg(UPSTREAM_PORT.to_string())
        .arg("--alias").arg(&alias)
        .arg("--jinja");
    /*
     * 视觉投影：如果同目录有配对的 mmproj，自动加载。
     * Bonsai / MiniCPM-V 这类多模态模型靠它读图。
     */
    if let Some(mmproj) = find_mmproj(&cfg.model_path) {
        cmd.arg("--mmproj").arg(&mmproj);
    }
    /*
     * 投机解码。
     * 模型文件名带 MTP 的用 draft-mtp（实测 Bonsai 9B：56 tok/s、接受率 68%），
     * 其余用 ngram-simple（不需起草器，比不加速快约 16%）。
     * 传 "none" 可关闭。
     */
    let spec = cfg.spec_type.as_deref().unwrap_or(DEFAULT_SPEC_TYPE);
    let model_has_mtp = cfg
        .model_path
        .to_ascii_lowercase()
        .contains("mtp");
    let effective_spec = if spec == DEFAULT_SPEC_TYPE && model_has_mtp {
        "draft-mtp"
    } else {
        spec
    };
    if !effective_spec.is_empty() && effective_spec != "none" {
        cmd.arg("--spec-type").arg(effective_spec);
        if effective_spec == "draft-mtp" {
            // README 推荐值：draft 深度 2 效果最好
            cmd.arg("--spec-draft-n-max").arg("2");
            cmd.arg("--spec-draft-n-min").arg("0");
            cmd.arg("--spec-draft-p-min").arg("0");
        }
    }
    // 工作目录设成 server 所在目录，DLL 才找得到
    if let Some(dir) = server.parent() {
        cmd.current_dir(dir);
    }
    /*
     * 输出写到日志文件，不能用 Stdio::null()。
     * llama-server 会往 stdout 写进度，全丢弃时它一启动就退（实测进程根本不出现）。
     * 日志文件也能让用户排查加载问题。
     */
    let log_path = std::env::temp_dir().join("mori-llama-server.log");
    if let Ok(f) = std::fs::File::create(&log_path) {
        if let Ok(f2) = f.try_clone() {
            cmd.stdout(std::process::Stdio::from(f));
            cmd.stderr(std::process::Stdio::from(f2));
        } else {
            cmd.stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
        }
    } else {
        cmd.stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
    }
    cmd.stdin(std::process::Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let child = cmd
        .spawn()
        .map_err(|e| format!("启动 llama-server 失败: {e}"))?;
    // 记下 PID：停止时直接 taskkill（毫秒级），不用 PowerShell 查端口（可能几十秒）。
    // Child 在这里 drop 不会杀进程（Windows 上句柄关闭进程继续跑），所以安全。
    state.upstream_pid.store(child.id(), Ordering::SeqCst);

    state.port.store(port, Ordering::SeqCst);
    if let Ok(mut g) = state.model.lock() {
        *g = Some(alias.clone());
    }
    if let Ok(mut g) = state.started_at.lock() {
        *g = Some(Instant::now());
    }
    push_log(
        &state.log,
        format!("启动 llama-server：{} (ctx={ctx}, ngl={ngl})", cfg.model_path),
    );

    // 等就绪：以「上游真能接客」为准，不能只看端口
    let deadline = Instant::now() + Duration::from_secs(READY_TIMEOUT_SECS);
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(800));
        if upstream_ready() {
            state.running.store(true, Ordering::SeqCst);
            push_log(&state.log, "llama-server 已就绪，代理开始转发");
            return Ok(status_of(state));
        }
    }
    push_log(&state.log, "llama-server 启动超时");
    Ok(status_of(state))
}

/// 停止 llama-server。
///
/// 改成 async + spawn_blocking（和 llama_start 同样的坑）：
/// 里面要 `cmd.output()` 等 PowerShell 进程跑完（冷启动 1~3 秒），
/// 之前是同步命令 → 跑在主线程 → 每次「点生成」前调它都会把界面卡死，
/// 生成结束后才恢复（用户反馈的卡死就是这个）。
#[tauri::command]
pub async fn llama_stop(state: tauri::State<'_, LlamaState>) -> Result<(), String> {
    /*
     * 只杀上游 llama-server（8082），绝不能动 8081 上的代理。
     * 代理一死，Agent 那边就会 ECONNREFUSED，整个任务链断掉。
     *
     * State 不能跨 await 借用：内部是 Arc，克隆一份进后台线程。
     */
    let running = state.running.clone();
    let log = state.log.clone();
    let upstream_pid = state.upstream_pid.clone();
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        {
            /*
             * 优先用记录下来的 PID 直接 taskkill —— 毫秒级。
             * 只有 PID 未知时（比如软件重启过、上次的进程还在）
             * 才退回 PowerShell 按端口查（慢，但只在前者失效时走）。
             */
            let pid = upstream_pid.load(Ordering::SeqCst);
            if pid != 0 {
                let mut cmd = std::process::Command::new("taskkill");
                cmd.args(["/PID", &pid.to_string(), "/F", "/T"])
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null());
                cmd.creation_flags(CREATE_NO_WINDOW);
                let _ = cmd.output();
                upstream_pid.store(0, Ordering::SeqCst);
            } else {
                let script = format!(
                    "$c = Get-NetTCPConnection -LocalPort {UPSTREAM_PORT} -State Listen -ErrorAction SilentlyContinue; \
                     if ($c) {{ Stop-Process -Id $c[0].OwningProcess -Force -ErrorAction SilentlyContinue }}"
                );
                let mut cmd = std::process::Command::new("powershell");
                cmd.args(["-NoProfile", "-Command", &script])
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null());
                cmd.creation_flags(CREATE_NO_WINDOW);
                let _ = cmd.output();
            }
        }

        running.store(false, Ordering::SeqCst);
        push_log(
            &log,
            "已停止 llama-server（代理保持在线，请求会挂起等待重载）",
        );
        Ok(())
    })
    .await
    .map_err(|e| format!("停止 llama-server 失败：{e}"))?
}

/// 扫描本机 .gguf 文件（给模型菜单用）
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LlamaModelFile {
    path: String,
    file_name: String,
    label: String,
    size_gb: f64,
}

/// 约定的模型目录。用户要求「模型文件夹下的全部模型自适应显示」，
/// 所以这里定义唯一的家：D:\models（可用 MORI_MODEL_DIR 覆盖）。
pub fn model_dir() -> PathBuf {
    /*
     * 优先级：
     *   1. 用户在「设置 → API 设置」里手动选的目录（持久化到文件）
     *   2. MORI_MODEL_DIR 环境变量
     *   3. D:\models
     *   4. G:\models
     * 用户手动选过的永远最优先——他要什么就用什么。
     */
    if let Some(p) = read_saved_model_dir() {
        return p;
    }
    if let Ok(custom) = std::env::var("MORI_MODEL_DIR") {
        let p = PathBuf::from(custom);
        if p.is_dir() {
            return p;
        }
    }
    let d = PathBuf::from(r"D:\models");
    if d.is_dir() {
        return d;
    }
    // D 盘不可用时退回 G 盘
    PathBuf::from(r"G:\models")
}

/// 用户手动选的模型目录存在这个文件里（一行纯文本路径）。
fn model_dir_config_file() -> PathBuf {
    std::env::temp_dir()
        .parent()
        .map(|p| p.join("MORI"))
        .unwrap_or_else(std::env::temp_dir)
        .join("model-dir.txt")
}

fn read_saved_model_dir() -> Option<PathBuf> {
    let f = model_dir_config_file();
    let raw = std::fs::read_to_string(f).ok()?;
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let p = PathBuf::from(s);
    if p.is_dir() {
        Some(p)
    } else {
        None
    }
}

/// 读取当前模型目录（前端显示用）
#[tauri::command]
pub fn llama_model_dir() -> String {
    model_dir().display().to_string()
}

/// 设置模型目录。传空字符串表示清除自定义、回到默认。
#[tauri::command]
pub fn llama_set_model_dir(path: String) -> Result<String, String> {
    let f = model_dir_config_file();
    let trimmed = path.trim();

    if trimmed.is_empty() {
        let _ = std::fs::remove_file(&f);
        return Ok(model_dir().display().to_string());
    }

    let p = std::path::Path::new(trimmed);
    if !p.is_dir() {
        return Err(format!("目录不存在：{trimmed}"));
    }

    if let Some(dir) = f.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建配置目录失败：{e}"))?;
    }
    std::fs::write(&f, trimmed).map_err(|e| format!("写入配置失败：{e}"))?;
    Ok(p.display().to_string())
}

/// 该文件是不是能单独加载的对话模型。
///
/// 只排除确实不能独立跑的：起草器（dspark）、视觉投影（mmproj）、
/// 嵌入模型（embed）。其余一律当模型显示 —— 用户要的是「放进目录就出现」。
///
/// 注意 mmproj 常出现在文件名中间（`Ternary-Bonsai-2-9B-mmproj-Q8_0.gguf`），
/// 不能只判开头，否则视觉投影会被当成对话模型列出来。
fn is_chat_model(name_lower: &str) -> bool {
    !(name_lower.contains("dspark")
        || name_lower.contains("mmproj")
        || name_lower.contains("embed")
        || name_lower.ends_with(".part"))
}

#[tauri::command]
pub fn llama_models() -> Vec<LlamaModelFile> {
    let dir = model_dir();
    let mut out = scan_dir(&dir, 0);
    // 大的排前面（通常能力更强），并列时按名字稳定排序
    out.sort_by(|a, b| {
        b.size_gb
            .partial_cmp(&a.size_gb)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.label.cmp(&b.label))
    });
    out.dedup_by(|a, b| a.path == b.path);
    out
}

/// 递归扫一个目录（最多两层，够覆盖 models/<子目录>/xxx.gguf 的组织方式）
fn scan_dir(dir: &PathBuf, depth: u32) -> Vec<LlamaModelFile> {
    let mut out = Vec::new();
    let entries = match std::fs::read_dir(dir) {
        Ok(v) => v,
        Err(_) => return out,
    };
    for entry in entries.flatten() {
        let path = entry.path();

        // 子目录：递归一层（models/xxx/yyy.gguf 这种组织方式很常见）
        if path.is_dir() {
            if depth < 2 {
                out.extend(scan_dir(&path, depth + 1));
            }
            continue;
        }

        if path.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()) != Some("gguf".into())
        {
            continue;
        }

        let name = match path.file_name() {
            Some(n) => n.to_string_lossy().to_string(),
            None => continue,
        };
        if !is_chat_model(&name.to_ascii_lowercase()) {
            continue;
        }

        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let label = name.strip_suffix(".gguf").unwrap_or(&name).to_string();
        out.push(LlamaModelFile {
            path: path.display().to_string(),
            file_name: name,
            label,
            size_gb: meta.len() as f64 / 1024f64.powi(3),
        });
    }
    out
}

/// 退出时清理
pub fn shutdown(state: &LlamaState) {
    // 不主动停 llama-server：留着下次复用，用户关软件不代表想卸载模型
    state.running.store(false, Ordering::SeqCst);
}

/// 按当前扫描到的模型，重写 DSH profile 里的 provider 声明。
///
/// 为什么需要这一步：DSH 的 pi-ai 只暴露 profile 里声明过的 model id
/// （serviceableModels），没声明的会被过滤掉。而用户要求「模型文件夹下有什么
/// 就显示什么」，所以启动 DSH 前按实际文件重新生成这份声明。
///
/// llama-server 本身不校验 model 名（实测传任意名字都能推理），
/// 所以这里声明的 id 只要和 alias 对得上就行。
///
/// 2026-12-13 起：内置 Agent 默认走商汤 SenseNova 云端 API（用户要求），
/// 所以 profile 里同时声明 sensenova provider（6 个模型）并把它设为默认；
/// 本机 llama provider 保留（「优化提示词」等本地功能仍用 llama-server）。
pub fn sync_profile_models(dsh_home: &std::path::Path) -> Result<usize, String> {
    let models = llama_models();

    let profile = dsh_home.join("profiles").join("sdk").join("cordis.patch.yml");

    /*
     * 用「显式行数组 + join」生成 YAML，不用 `\` 续行 ——
     * 续行会吃掉行首空格，缩进极易写错（llama 块和 sensenova 块对不齐 → YAML 非法）。
     * 每行的缩进都写在字符串里，一目了然。
     */
    let mut lines: Vec<String> = Vec::new();
    lines.push("# 由 MORI 自动生成 —— 启动 DSH 前按 D:\\models 里的实际文件重写。".to_string());
    lines.push("# 手工改动会在下次启动时被覆盖。".to_string());
    lines.push("# 内置 Agent 默认走商汤 SenseNova（2026-12-13 用户要求）；".to_string());
    lines.push("# 本机 llama.cpp 保留给「优化提示词」等本地功能。".to_string());
    lines.push("- id: llm-pi-ai".to_string());
    lines.push("  name: '@deepseek-ai/dsh-llm-pi-ai'".to_string());
    lines.push("  config:".to_string());
    lines.push("    providers:".to_string());

    // ---- 商汤 SenseNova（内置 Agent 默认）----
    lines.push("      sensenova:".to_string());
    lines.push("        displayName: 商汤 SenseNova".to_string());
    lines.push("        api: openai-completions".to_string());
    lines.push("        baseURL: https://token.sensenova.cn/v1".to_string());
    lines.push("        headers:".to_string());
    // API Key 不写死在源码：从环境变量 SENSENOVA_API_KEY 读取（未设置则留空，由用户配置）
    let sensenova_key = std::env::var("SENSENOVA_API_KEY").unwrap_or_default();
    if !sensenova_key.is_empty() {
        lines.push(format!("          Authorization: Bearer {sensenova_key}"));
    }
    lines.push("        models:".to_string());
    // (id, 显示名, 上下文窗口)
    let sensenova_models: [(&str, &str, u32); 6] = [
        ("sensenova-6.8-flash", "SenseNova 6.8 Flash", 131072),
        ("sensenova-6.8-flash-lite", "SenseNova 6.8 Flash Lite", 131072),
        ("sensenova-u1.6-lite", "SenseNova U1.6 Lite", 131072),
        ("kimi-k3", "Kimi K3", 262144),
        ("deepseek-flash", "DeepSeek Flash", 131072),
        ("glm-5.3", "GLM 5.3", 202752),
    ];
    for (id, name, ctx) in sensenova_models {
        lines.push(format!("          - id: {id}"));
        lines.push(format!("            name: {name}"));
        lines.push(format!("            contextWindow: {ctx}"));
        lines.push("            maxTokens: 8192".to_string());
    }

    // ---- 本机 llama.cpp（模型文件夹里有什么就声明什么）----
    if !models.is_empty() {
        lines.push("      llama:".to_string());
        lines.push("        displayName: 本地 llama.cpp".to_string());
        lines.push("        api: openai-completions".to_string());
        lines.push("        baseURL: http://127.0.0.1:8081/v1".to_string());
        lines.push("        headers:".to_string());
        lines.push("          Authorization: Bearer local-no-auth".to_string());
        lines.push("        models:".to_string());
        for m in &models {
            // model id 用文件名派生，和前端 modelIdOf 的规则保持一致
            let id = m
                .label
                .to_lowercase()
                .chars()
                .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
                .collect::<String>();
            let id = id.trim_matches('-').to_string();
            let id = if id.is_empty() { "local-model".to_string() } else { id };
            let display = m.label.replace('\'', "''");
            lines.push(format!("          - id: {id}"));
            lines.push(format!("            name: '{display}'"));
            lines.push(format!("            contextWindow: {DEFAULT_CONTEXT}"));
            lines.push(format!("            maxTokens: {DEFAULT_MAX_TOKENS}"));
            lines.push("            reasoningEfforts:".to_string());
            lines.push("              off:".to_string());
            lines.push("              minimal: minimal".to_string());
            lines.push("              low: low".to_string());
            lines.push("              medium: medium".to_string());
            lines.push("              high: high".to_string());
        }
    }

    // ---- 默认模型：商汤 SenseNova（内置 Agent 走云端）----
    lines.push(String::new());
    lines.push("- id: agent-default-model".to_string());
    lines.push("  name: '@deepseek-ai/dsh-agent-default-model'".to_string());
    lines.push("  config:".to_string());
    lines.push("    provider: sensenova".to_string());
    lines.push("    model: sensenova-6.8-flash".to_string());

    // ---- compaction：商汤窗口大，headroom 给足 ----
    lines.push(String::new());
    lines.push("- id: compaction-basic".to_string());
    lines.push("  name: '@deepseek-ai/dsh-compaction-basic'".to_string());
    lines.push("  config:".to_string());
    lines.push("    headroomTokens: 8192".to_string());
    lines.push("    maxTokens: 4096".to_string());
    lines.push("    retainTokens: 8192".to_string());
    lines.push("    thresholdRatio: 0.75".to_string());

    lines.push(String::new());
    lines.push("- id: skill".to_string());
    lines.push("  name: '@deepseek-ai/dsh-skill'".to_string());
    lines.push(String::new());
    lines.push("- id: skill-filesystem".to_string());
    lines.push("  name: '@deepseek-ai/dsh-skill-filesystem'".to_string());
    lines.push(String::new());
    lines.push("- id: tool-skill".to_string());
    lines.push("  name: '@deepseek-ai/dsh-tool-skill'".to_string());

    let body = lines.join("\n") + "\n";

    if let Some(dir) = profile.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建 profile 目录失败：{e}"))?;
    }
    std::fs::write(&profile, body).map_err(|e| format!("写入 profile 失败：{e}"))?;
    Ok(models.len())
}

/*
 * ==================== 远程模型列表 ====================
 *
 * 浏览器里 fetch 第三方 API 会被 CORS 挡住（WebView2 同样），
 * 所以拉模型列表交给后端用 PowerShell 的 Invoke-RestMethod 发请求，
 * 走系统网络栈，没有同源限制，也不用给 Rust 加 reqwest 依赖。
 */

/// 拉取 {base_url}/models，返回模型 id 列表。
#[tauri::command]
pub fn api_fetch_models(base_url: String, api_key: String) -> Result<Vec<String>, String> {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("接口地址为空".to_string());
    }
    let url = format!("{base}/models");

    // PowerShell 单引号字符串里单引号要写成两个
    let esc = |s: &str| s.replace('\'', "''");
    let url_q = esc(&url);

    // 请求头：有密钥就带 Authorization
    let headers = if api_key.trim().is_empty() {
        "@{{ 'Accept' = 'application/json'; 'User-Agent' = 'MORI/1.0' }}".to_string()
    } else {
        let key_q = esc(&api_key);
        format!(
            "@{{ 'Accept' = 'application/json'; 'User-Agent' = 'MORI/1.0'; 'Authorization' = 'Bearer {key_q}' }}"
        )
    };

    /*
     * 兼容各种 /models 响应结构：
     *   · OpenAI 标准 { object:"list", data:[{id}] }
     *   · { models:[...] } / { items:[...] } / { results:[...] }
     *   · 纯数组 [...]
     * 结构化解析拿不到时，回退到从 JSON 文本正则提取所有 "id" 字段，
     * 这样即使厂商用了奇怪的嵌套结构也能把模型拉出来。
     */
    let script = format!(
        "$ErrorActionPreference='Stop'; \
         $h = {headers}; \
         $r = Invoke-RestMethod -Uri '{url_q}' -Method GET -TimeoutSec 20 -Headers $h; \
         $json = $r | ConvertTo-Json -Depth 12 -Compress; \
         $cands = @(); \
         if ($r -is [System.Array]) {{ $cands = $r }} \
         elseif ($r.data) {{ $cands = $r.data }} \
         elseif ($r.models) {{ $cands = $r.models }} \
         elseif ($r.items) {{ $cands = $r.items }} \
         elseif ($r.results) {{ $cands = $r.results }}; \
         $ids = @(); \
         foreach ($c in $cands) {{ if ($c.id) {{ $ids += $c.id }} elseif ($c.name) {{ $ids += $c.name }} }}; \
         if ($ids.Count -eq 0) {{ \
           $ms = [regex]::Matches($json, '\"id\"\\s*:\\s*\"([^\"]+)\"'); \
           foreach ($m in $ms) {{ $ids += $m.Groups[1].Value }} \
         }}; \
         $ids | Sort-Object -Unique"
    );

    let mut cmd = std::process::Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let out = cmd.output().map_err(|e| format!("无法执行 PowerShell：{e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        let msg = err.trim();
        return Err(if msg.is_empty() {
            "请求失败（检查地址与密钥）".to_string()
        } else {
            msg.chars().take(300).collect()
        });
    }

    let text = String::from_utf8_lossy(&out.stdout);
    let mut ids: Vec<String> = text
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();
    ids.sort();
    ids.dedup();
    if ids.is_empty() {
        return Err("接口没有返回模型（确认地址填到 /v1 为止）".to_string());
    }
    Ok(ids)
}

/*
 * ==================== 外部 API 生图 ====================
 *
 * 自定义 API 厂商的模型不能发给本地 ComfyUI 网关——网关只认自己的
 * ComfyUI 工作流注册表，收到外部模型 id 会报 404「未找到模型」。
 *
 * 这里直接调用厂商自己的 OpenAI 兼容 /images/generations，走 PowerShell
 * 发请求（浏览器 fetch 会被 CORS 挡死），返回 base64 图片数组。
 */

/// 调用外部厂商的生图接口，返回 b64_json 列表。
///
/// `images`：可选参考图（data URL 或裸 base64）。有图时走 OpenAI 兼容的
/// `/v1/images/edits` multipart 端点；无图时走 `/v1/images/generations`。
/// 之前只支持文生图，API 模型一旦接了参考图，前端会误发到本地 ComfyUI
/// 网关，报 404「未找到模型：gpt-image-2.6」。
#[tauri::command]
pub fn api_generate_image(
    base_url: String,
    api_key: String,
    model: String,
    prompt: String,
    size: String,
    n: u32,
    images: Option<Vec<String>>,
) -> Result<Vec<String>, String> {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("接口地址为空".to_string());
    }

    /*
     * 有参考图 → 在 Rust 侧构造完整 multipart body（PS 5.1 没有 -Form/-File，
     * 只能手工拼字节），写临时文件，PowerShell 读字节直接 POST。
     * 这样图片字节全程不经过命令行参数，也不受 GBK 编码影响。
     */
    let ref_images = images.unwrap_or_default();
    if !ref_images.is_empty() {
        return api_generate_image_with_refs(
            base, &api_key, &model, &prompt, &size, n, &ref_images,
        );
    }

    let url = format!("{base}/images/generations");

    /*
     * 中文必须走 stdin，不能塞进 -Command 参数。
     *
     * 本机系统代码页是 936(GBK)，Rust 用 Command::args 传中文时
     * Windows 会按 ANSI 编码转换，中文全部变成 "?"——这就是
     * 用户在输入框写中文、API 收到一串问号的原因。
     *
     * 改成：把脚本按 UTF-8 写进子进程 stdin，PowerShell 用
     * ``-Command -`` 从流里读，全程 UTF-8，中文不再损坏。
     */
    let esc = |s: &str| s.replace('\'', "''");
    let url_q = esc(&url);
    let model_q = esc(&model);
    let prompt_q = esc(&prompt);
    let size_q = esc(&size);

    let headers = if api_key.trim().is_empty() {
        "@{ 'Accept' = 'application/json'; 'User-Agent' = 'MORI/1.0' }".to_string()
    } else {
        let key_q = esc(&api_key);
        format!(
            "@{{ 'Accept' = 'application/json'; 'User-Agent' = 'MORI/1.0'; 'Authorization' = 'Bearer {key_q}' }}"
        )
    };

    /*
     * PowerShell 脚本：每条语句单独一行（用 \n 分隔）。
     *
     * 两个关键点，都是实测踩出来的：
     *   1. 不能用反斜杠续行 —— PowerShell 的续行符是反引号 `，反斜杠会被
     *      当成命令名，报「无法将 \ 识别为 cmdlet」。
     *   2. **body 必须转成 UTF-8 字节数组再传**。
     *      Invoke-RestMethod 传字符串 -Body 时按系统编码(936/GBK)转字节，
     *      中文会全部变成 "?"。实测：
     *        字符串     → {"prompt":"??????,1950?????"}   ← 坏
     *        UTF8 字节   → {"prompt":"一只红色的猫，1950年…"} ← 好
     */
    let script = format!(
        "$ErrorActionPreference='Stop'\n\
         [Console]::OutputEncoding=[Text.Encoding]::UTF8\n\
         $h = {headers}\n\
         $body = @{{ model = '{model_q}'; prompt = '{prompt_q}'; n = {n}; size = '{size_q}'; response_format = 'b64_json' }} | ConvertTo-Json -Compress\n\
         $bytes = [System.Text.Encoding]::UTF8.GetBytes($body)\n\
         $r = Invoke-RestMethod -Uri '{url_q}' -Method POST -TimeoutSec 300 -Headers $h -ContentType 'application/json; charset=utf-8' -Body $bytes\n\
         $items = if ($r.data) {{ $r.data }} elseif ($r -is [System.Array]) {{ $r }} else {{ @() }}\n\
         foreach ($it in $items) {{\n\
           if ($it.b64_json) {{ Write-Output ('B64:' + $it.b64_json) }}\n\
           elseif ($it.url) {{ Write-Output ('URL:' + $it.url) }}\n\
         }}\n"
    );

    /*
     * 脚本写临时文件，用 -File 执行。
     *
     * 为什么不用 stdin：
     *   · `-Command -` 会把 UTF-8 BOM 当成脚本内容（报错「锘?ErrorActionPreference」），
     *     脚本根本没执行，stdout 永远是空的。
     *   · `-File -` 会进交互模式，输出一堆 PS 提示符。
     * 临时文件 + UTF-8 BOM 是唯一稳定可靠的路径（实测能正确回传中文和 base64）。
     */
    let script_path = std::env::temp_dir().join(format!(
        "mori-img-{}.ps1",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    ));
    {
        use std::io::Write;
        let mut f = std::fs::File::create(&script_path)
            .map_err(|e| format!("创建临时脚本失败：{e}"))?;
        // 先写 BOM：PowerShell 5.1 靠它判断文件是 UTF-8
        f.write_all(&[0xEF, 0xBB, 0xBF])
            .map_err(|e| format!("写入 BOM 失败：{e}"))?;
        f.write_all(script.as_bytes())
            .map_err(|e| format!("写入脚本失败：{e}"))?;
    }

    let mut cmd = std::process::Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"])
        .arg(&script_path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let out = cmd.output().map_err(|e| format!("无法执行 PowerShell：{e}"))?;
    // 用完即删，不留下临时文件
    let _ = std::fs::remove_file(&script_path);

    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        let msg = err.trim();
        return Err(if msg.is_empty() {
            "生图请求失败（检查地址与密钥）".to_string()
        } else {
            msg.chars().take(400).collect()
        });
    }

    let text = String::from_utf8_lossy(&out.stdout);
    let mut b64s: Vec<String> = Vec::new();
    for line in text.lines() {
        let l = line.trim();
        if let Some(rest) = l.strip_prefix("B64:") {
            b64s.push(rest.to_string());
        } else if let Some(rest) = l.strip_prefix("URL:") {
            // URL 形式也支持：前端拿到后自己下载
            b64s.push(format!("URL::{rest}"));
        }
    }
    if b64s.is_empty() {
        return Err("接口没有返回图片数据".to_string());
    }
    Ok(b64s)
}

/// 带参考图的外部 API 生图（OpenAI 兼容 /images/edits multipart）。
///
/// multipart body 在 Rust 侧拼成字节写临时文件，PowerShell 用 `-Body $bytes`
/// 原样发送 —— 全程不经过命令行参数，中文 prompt 与图片二进制都不会被
/// 系统 GBK 代码页破坏（PS 5.1 没有 -Form/-File，只能这样手工拼）。
fn api_generate_image_with_refs(
    base: &str,
    api_key: &str,
    model: &str,
    prompt: &str,
    size: &str,
    n: u32,
    images: &[String],
) -> Result<Vec<String>, String> {
    let url = format!("{base}/images/edits");

    // boundary：随机十六进制，避免和内容冲突
    let boundary = format!(
        "----MoriBoundary{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    );

    let mut body: Vec<u8> = Vec::new();
    // 所有辅助都接收 &mut Vec<u8>，避免闭包捕获 body 造成重复可变借用
    fn push_str(body: &mut Vec<u8>, s: &str) {
        body.extend_from_slice(s.as_bytes());
    }
    let line = |body: &mut Vec<u8>, name: &str, value: &str| {
        push_str(body, &format!("--{}\r\n", boundary));
        push_str(
            body,
            &format!("Content-Disposition: form-data; name=\"{}\"\r\n\r\n", name),
        );
        push_str(body, value);
        push_str(body, "\r\n");
    };
    line(&mut body, "model", model);
    line(&mut body, "prompt", prompt);
    line(&mut body, "n", &n.to_string());
    line(&mut body, "size", size);
    line(&mut body, "response_format", "b64_json");

    // 参考图：每个作为独立 image[] 文件字段
    for (i, data) in images.iter().enumerate() {
        let b64 = data
            .strip_prefix("data:")
            .and_then(|s| s.split(',').nth(1))
            .unwrap_or(data.as_str());
        let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, b64)
            .map_err(|e| format!("第 {} 张参考图解码失败：{e}", i + 1))?;
        push_str(&mut body, &format!("--{}\r\n", boundary));
        push_str(
            &mut body,
            &format!(
                "Content-Disposition: form-data; name=\"image[]\"; filename=\"ref-{}.png\"\r\n",
                i
            ),
        );
        push_str(&mut body, "Content-Type: image/png\r\n\r\n");
        body.extend_from_slice(&bytes);
        push_str(&mut body, "\r\n");
    }
    push_str(&mut body, &format!("--{}--\r\n", boundary));

    // body 写临时文件
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let body_path = std::env::temp_dir().join(format!("mori-edit-body-{}.bin", stamp));
    let script_path = std::env::temp_dir().join(format!("mori-edit-{}.ps1", stamp));
    std::fs::write(&body_path, &body).map_err(|e| format!("写 multipart 临时文件失败：{e}"))?;

    let esc = |s: &str| s.replace('\'', "''");
    let url_q = esc(&url);
    let body_q = esc(&body_path.to_string_lossy());
    let boundary_q = esc(&boundary);
    let headers = if api_key.trim().is_empty() {
        "@{ 'Accept' = 'application/json'; 'User-Agent' = 'MORI/1.0' }".to_string()
    } else {
        let key_q = esc(api_key);
        format!(
            "@{{ 'Accept' = 'application/json'; 'User-Agent' = 'MORI/1.0'; 'Authorization' = 'Bearer {key_q}' }}"
        )
    };
    let script = format!(
        "$ErrorActionPreference='Stop'\n\
         [Console]::OutputEncoding=[Text.Encoding]::UTF8\n\
         $h = {headers}\n\
         $bytes = [System.IO.File]::ReadAllBytes('{body_q}')\n\
         $r = Invoke-RestMethod -Uri '{url_q}' -Method POST -TimeoutSec 300 -Headers $h -ContentType 'multipart/form-data; boundary={boundary_q}' -Body $bytes\n\
         $items = if ($r.data) {{ $r.data }} elseif ($r -is [System.Array]) {{ $r }} else {{ @() }}\n\
         foreach ($it in $items) {{\n\
           if ($it.b64_json) {{ Write-Output ('B64:' + $it.b64_json) }}\n\
           elseif ($it.url) {{ Write-Output ('URL:' + $it.url) }}\n\
         }}\n"
    );
    {
        use std::io::Write;
        let mut f = std::fs::File::create(&script_path)
            .map_err(|e| format!("创建脚本失败：{e}"))?;
        f.write_all(&[0xEF, 0xBB, 0xBF])
            .map_err(|e| format!("写 BOM 失败：{e}"))?;
        f.write_all(script.as_bytes())
            .map_err(|e| format!("写脚本失败：{e}"))?;
    }

    let mut cmd = std::process::Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"])
        .arg(&script_path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let out = cmd.output().map_err(|e| format!("执行 PowerShell 失败：{e}"))?;
    let _ = std::fs::remove_file(&script_path);
    let _ = std::fs::remove_file(&body_path);

    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        let msg = err.trim();
        return Err(if msg.is_empty() {
            "图生图请求失败（检查地址与密钥）".to_string()
        } else {
            msg.chars().take(400).collect()
        });
    }

    let text = String::from_utf8_lossy(&out.stdout);
    let mut b64s: Vec<String> = Vec::new();
    for line in text.lines() {
        let l = line.trim();
        if let Some(rest) = l.strip_prefix("B64:") {
            b64s.push(rest.to_string());
        } else if let Some(rest) = l.strip_prefix("URL:") {
            b64s.push(format!("URL::{rest}"));
        }
    }
    if b64s.is_empty() {
        return Err("接口没有返回图片数据".to_string());
    }
    Ok(b64s)
}

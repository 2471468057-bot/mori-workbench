//! api_tasks.rs — 65535 原生异步任务接口（POST /v1/tasks）
//!
//! 与 OpenAI 兼容的 `/v1/images/generations` 不同，65535 的原生接口是**异步任务**：
//!
//!   1. POST /v1/tasks            → 202 + { id, status_url }
//!   2. GET  /v1/tasks/{id}       → { status: pending|running|done|failed, result_urls: [...] }
//!
//! 参考图通过 `input.image` / `input.image_urls` 传，值可以是公网 URL 或
//! **data URI**（`data:image/png;base64,...`）。本地图片没有公网 URL，
//! 所以这里统一转成 data URI 传过去。
//!
//! 全部走 PowerShell 脚本（和 api_generate_image 一致）：
//!   · 中文 prompt 不被 GBK 代码页破坏（body 转 UTF-8 字节 + BOM 脚本文件）
//!   · 脚本临时文件用完即删

/// 把 base64 / data URI 转成 data URI（补上 MIME 前缀）。
/// 已经是 data URI 或 http URL 的原样返回。
fn to_data_uri(raw: &str) -> String {
    let s = raw.trim();
    if s.starts_with("data:") || s.starts_with("http://") || s.starts_with("https://") {
        return s.to_string();
    }
    // 裸 base64 → 按常见图片类型补 MIME（服务端建议始终带 MIME）
    let mime = if s.starts_with("/9j/") {
        "image/jpeg"
    } else if s.starts_with("R0lGOD") {
        "image/gif"
    } else if s.starts_with("UklGR") {
        "image/webp"
    } else {
        "image/png"
    };
    format!("data:{};base64,{}", mime, s)
}

/// 提交图片任务并轮询到完成，返回图片（base64 或 "URL::xxx"）。
///
/// **必须是 async 命令**：Tauri 里非 async 的命令跑在**主线程**上，
/// 而这里要轮询最长 10 分钟 —— 同步实现会把整个界面冻住（表现为"未响应"）。
/// 用 spawn_blocking 丢到后台线程，UI 全程可交互。
#[tauri::command]
pub async fn api_create_image_task(
    base_url: String,
    api_key: String,
    model: String,
    prompt: String,
    size: String,
    n: Option<u32>,
    images: Option<Vec<String>>,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        create_image_task_blocking(base_url, api_key, model, prompt, size, n, images)
    })
    .await
    .map_err(|e| format!("任务执行失败：{e}"))?
}

/// 实际干活的部分（跑在阻塞线程上）。
fn create_image_task_blocking(
    base_url: String,
    api_key: String,
    model: String,
    prompt: String,
    size: String,
    n: Option<u32>,
    images: Option<Vec<String>>,
) -> Result<Vec<String>, String> {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("接口地址为空".to_string());
    }
    /*
     * 规范化到 /v1 结尾。
     * 用户填的地址有时带 /v1、有时不带（api-cn.65536.space vs .../v1）。
     * 之前无脑拼 `/v1/tasks`，地址本来就带 /v1 时变成 `/v1/v1/tasks`，
     * 直接 404 —— 这就是「外部 API 失败 .../v1/v1/tasks」的来源。
     */
    let api_base = if base.ends_with("/v1") {
        base.to_string()
    } else {
        format!("{base}/v1")
    };
    if prompt.trim().is_empty() {
        return Err("提示词不能为空".to_string());
    }
    let refs: Vec<String> = images
        .unwrap_or_default()
        .iter()
        .take(16)
        .map(|s| to_data_uri(s))
        .collect();

    let url_q = api_base.replace('\'', "''");
    let model_q = model.replace('\'', "''");
    let prompt_q = prompt.replace('\'', "''");
    let size_q = size.replace('\'', "''");
    let key_q = api_key.replace('\'', "''");

    /*
     * PowerShell 脚本：
     *   1. 构造请求体（含参考图 data URI）→ UTF-8 字节 POST /v1/tasks
     *   2. 拿 id → 每 2 秒 GET /v1/tasks/{id} 轮询
     *   3. status=done → 输出 result_urls；status=failed → 输出 ERR: 错误信息
     *
     * 注意：base64 里的 '+' '/' '=' 在 PowerShell 单引号字符串里是安全的，
     * 但用 ConvertTo-Json 生成（而不是拼字符串）更稳妥。
     */
    /*
     * 参考图字段。
     *
     * 注意分隔符必须是**分号**：PowerShell 哈希表字面量 @{ a = 1; b = 2 } 用分号分隔条目，
     * 这里之前用了逗号（", image_urls = @(...)"），拼出来是
     *   @{ ...; response_format = 'url' , image_urls = @(...) }
     * 逗号先构成数组、后面再跟 `name = value`，直接是语法错误（脚本根本没开始跑）。
     */
    let images_ps = if refs.is_empty() {
        String::new()
    } else {
        let arr = refs
            .iter()
            .map(|s| format!("'{}'", s.replace('\'', "''")))
            .collect::<Vec<_>>()
            .join(",");
        format!("; image_urls = @({})", arr)
    };

    /*
     * 轮询脚本。
     *
     * 这里的解析必须**宽容**，不能只认死 'done' / 'result_urls'：
     * 各家的任务接口字段并不统一，实测有
     *   status: done / succeeded / completed / success / finished
     *   status: failed / error / canceled / cancelled
     * 结果字段也不一定叫 result_urls，可能是
     *   result_urls / result.urls / results / images / data[].url / output[].url
     * 之前只判断 'done' + 只读 result_urls，字段对不上就一直空转到 10 分钟超时，
     * 表现正是「接口能收到请求、但永远不返回图片」（用户反馈）。
     */
    let script = format!(
        "$ErrorActionPreference='Stop'\n\
         [Console]::OutputEncoding=[Text.Encoding]::UTF8\n\
         try {{\n\
         $h = @{{ 'Accept' = 'application/json'; 'User-Agent' = 'MORI/1.0'; 'Authorization' = 'Bearer {key_q}' }}\n\
         $inp = @{{ prompt = '{prompt_q}'; size = '{size_q}'; n = {n}; response_format = 'url' {images_ps} }}\n\
         $payload = @{{ kind = 'image'; model = '{model_q}'; input = $inp }} | ConvertTo-Json -Compress -Depth 6\n\
         $bytes = [System.Text.Encoding]::UTF8.GetBytes($payload)\n\
         $task = Invoke-RestMethod -Uri '{url_q}/tasks' -Method POST -TimeoutSec 120 -Headers $h -ContentType 'application/json; charset=utf-8' -Body $bytes\n\
         # 任务 id 字段名各家不同，逐个试，避免字段不匹配就误报创建失败\n\
         $id = '' + $task.id\n\
         if (-not $id) {{ $id = '' + $task.task_id }}\n\
         if (-not $id) {{ $id = '' + $task.taskId }}\n\
         if (-not $id -and $task.task) {{ $id = '' + $task.task.id }}\n\
         if (-not $id -and $task.data) {{ $id = '' + $task.data.id }}\n\
         if (-not $id) {{ Write-Output ('ERR:创建任务失败 ' + ($task | ConvertTo-Json -Compress -Depth 4)); exit 1 }}\n\
         $doneSet = @('done','succeeded','success','completed','complete','finished','ready')\n\
         $failSet = @('failed','failure','error','canceled','cancelled','rejected')\n\
         for ($i = 0; $i -lt 300; $i++) {{\n\
         \x20   Start-Sleep -Seconds 2\n\
         \x20   $raw = Invoke-RestMethod -Uri ('{url_q}/tasks/' + $id) -Method GET -TimeoutSec 60 -Headers $h\n\
         \x20   $st = '' + $raw.status\n\
         \x20   $st = $st.ToLower()\n\
         \x20   if ($failSet -contains $st) {{\n\
         \x20     $msg = '' + $raw.error_message\n\
         \x20     if (-not $msg) {{ $msg = '' + $raw.error_code }}\n\
         \x20     if (-not $msg) {{ $msg = ($raw | ConvertTo-Json -Compress -Depth 4) }}\n\
         \x20     Write-Output ('ERR:' + $msg)\n\
         \x20     exit 1\n\
         \x20   }}\n\
         \x20   $urls = @()\n\
         \x20   foreach ($cand in @($raw.result_urls, $raw.results, $raw.images, $raw.urls, $raw.output, $raw.data, $raw.result)) {{\n\
         \x20     if ($null -eq $cand) {{ continue }}\n\
         \x20     foreach ($it in @($cand)) {{\n\
         \x20       if ($null -eq $it) {{ continue }}\n\
         \x20       if ($it -is [string]) {{ $urls += $it; continue }}\n\
         \x20       foreach ($p in @('url','image_url','result_url','b64_json','base64','image')) {{\n\
         \x20         $v = $it.$p\n\
         \x20         if ($v -is [string] -and $v.Length -gt 0) {{ $urls += $v }}\n\
         \x20       }}\n\
         \x20     }}\n\
         \x20   }}\n\
         \x20   if ($urls.Count -gt 0) {{\n\
         \x20     foreach ($u in $urls) {{\n\
         \x20       if ($u.StartsWith('data:')) {{\n\
         \x20         $c = $u.IndexOf(',')\n\
         \x20         if ($c -gt 0) {{ Write-Output ('B64:' + $u.Substring($c + 1)) }}\n\
         \x20       }} elseif ($u.StartsWith('http')) {{\n\
         \x20         Write-Output ('URL:' + $u)\n\
         \x20       }} elseif ($u.Length -gt 200) {{\n\
         \x20         Write-Output ('B64:' + $u)\n\
         \x20       }}\n\
         \x20     }}\n\
         \x20     exit 0\n\
         \x20   }}\n\
         \x20   if ($doneSet -contains $st) {{\n\
         \x20     Write-Output ('ERR:任务标记完成但没有图片：' + ($raw | ConvertTo-Json -Compress -Depth 4))\n\
         \x20     exit 1\n\
         \x20   }}\n\
         }}\n\
         Write-Output 'ERR:任务超时（10 分钟未完成）'\n\
         exit 1\n\
         }} catch {{\n\
         Write-Output ('ERR:' + $_.Exception.Message)\n\
         exit 1\n\
         }}\n",
        n = n.unwrap_or(1).max(1),
    );

    let stdout = run_powershell_script(&script)?;
    let imgs = parse_task_output(&stdout);
    if imgs.is_empty() {
        return Err("任务完成但没有返回图片".to_string());
    }
    Ok(imgs)
}

/// 执行 PowerShell 脚本（UTF-8 BOM 临时文件），返回 stdout。
fn run_powershell_script(script: &str) -> Result<String, String> {
    let script_path = std::env::temp_dir().join(format!(
        "mori-task-{}.ps1",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    ));
    {
        use std::io::Write;
        let mut f = std::fs::File::create(&script_path)
            .map_err(|e| format!("创建临时脚本失败：{e}"))?;
        // BOM：PowerShell 5.1 靠它判断文件是 UTF-8（否则中文全坏）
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
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let out = cmd.output().map_err(|e| format!("无法执行 PowerShell：{e}"))?;
    let _ = std::fs::remove_file(&script_path);

    let stdout = String::from_utf8_lossy(&out.stdout);

    // 脚本用 ERR: 前缀报告业务错误
    for line in stdout.lines() {
        let l = line.trim();
        if let Some(msg) = l.strip_prefix("ERR:") {
            return Err(if msg.is_empty() {
                "任务失败".to_string()
            } else {
                msg.chars().take(400).collect()
            });
        }
    }
    if !out.status.success() {
        let raw = String::from_utf8_lossy(&out.stderr);
        let msg = raw.trim();
        /*
         * PowerShell 5.1 把 stderr 按系统代码页（本机 936/GBK）写出来，
         * 用 UTF-8 解会得到一堆 U+FFFD 替换符（乱码）。
         * 这种情况不把乱码抛给用户，给一句可读的兜底。
         */
        let has_garbage = msg.contains('\u{FFFD}');
        return Err(if msg.is_empty() || has_garbage {
            "PowerShell 脚本执行失败（脚本语法或环境问题）".to_string()
        } else {
            msg.chars().take(400).collect()
        });
    }
    Ok(stdout.to_string())
}

/// 解析脚本输出里的 URL:/B64: 行 → 图片数组
pub fn parse_task_output(stdout: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in stdout.lines() {
        let l = line.trim();
        if let Some(rest) = l.strip_prefix("B64:") {
            out.push(rest.to_string());
        } else if let Some(rest) = l.strip_prefix("URL:") {
            out.push(format!("URL::{rest}"));
        }
    }
    out
}

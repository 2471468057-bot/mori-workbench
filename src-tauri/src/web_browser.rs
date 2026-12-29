//! web_browser.rs — MORI 内嵌多标签浏览器的原生网页层（Tauri 2 子 Webview）
//!
//! 为什么不用 iframe：
//!   跨域 iframe 里目标站点的滚动条、横向溢出、宽度布局都改不了，B 站这类
//!   固定宽度的站点会在面板里出现粗大的系统滚动条和横向滚动。
//!   子 Webview 由 Rust 创建，可以在文档创建时注入 CSS/JS：
//!     · 全局细滚动条（6px、圆角、半透明滑块、透明轨道）
//!     · 隐藏横向溢出；内容比视口宽时按比例整体缩放（zoom-to-fit）实现左右自适应
//!     · 接管 target=_blank / window.open → 转发给前端新开标签页
//!
//! 前端通过命令控制：wb_open / wb_navigate / wb_set_bounds / wb_show / wb_hide /
//! wb_close / wb_back / wb_forward / wb_reload / wb_hide_all。

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::json;
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Position, Rect, Size, State,
    Webview, WebviewUrl,
};

#[derive(Default)]
pub struct BrowserState {
    views: Mutex<HashMap<String, Webview>>,
}

/*
 * 注意：本机 WebView 的 devicePixelRatio（约 1.17）与 Tauri 的 scale_factor（1）不一致。
 * 前端 getBoundingClientRect() 得到的是 CSS 逻辑像素；若按 Logical 传给 wry，
 * 它再乘 scale_factor=1 后得到的物理像素会偏小，原生网页层只盖住主区左上角约 85%。
 * 因此这里统一用 Physical 传入：前端按 devicePixelRatio 把逻辑像素换算成物理像素。
 */
fn physical_rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
    Rect {
        position: Position::Physical(PhysicalPosition::new(x.round() as i32, y.round() as i32)),
        size: Size::Physical(PhysicalSize::new(
            width.max(0.0).round() as u32,
            height.max(0.0).round() as u32,
        )),
    }
}

/// 给原生子 Webview 窗口裁剪出底部两个圆角（顶部与顶栏相接，保持直角）。
/// 原生子窗口绘制在网页 DOM 之上，DOM 的 border-radius 裁不到它，所以用 Win32 窗口区域实现。
#[cfg(windows)]
fn clip_rounded_bottom(hwnd_raw: *mut std::ffi::c_void, width: u32, height: u32, radius: u32) {
    use windows_sys::Win32::Graphics::Gdi::{
        CombineRgn, CreateRectRgn, CreateRoundRectRgn, DeleteObject, SetWindowRgn, RGN_OR,
    };
    if hwnd_raw.is_null() || width <= 1 || height <= 1 {
        return;
    }
    let hwnd = hwnd_raw as windows_sys::Win32::Foundation::HWND;
    let w = width as i32;
    let h = height as i32;
    // 半径不能超过高度的一半，否则上下圆角会互相咬合
    let r = radius.min(height / 2) as i32;
    unsafe {
        if r <= 0 {
            // 清除裁剪区域
            let _ = SetWindowRgn(hwnd, std::ptr::null_mut(), 1);
            return;
        }
        // 四角圆角区域
        let round = CreateRoundRectRgn(0, 0, w + 1, h + 1, r * 2 + 1, r * 2 + 1);
        // 顶部直角补块（盖住上方的两个圆角缺口）
        let top = CreateRectRgn(0, 0, w, r + 1);
        let combined = CreateRectRgn(0, 0, 0, 0);
        if round.is_null() || top.is_null() || combined.is_null() {
            if !round.is_null() { let _ = DeleteObject(round as _); }
            if !top.is_null() { let _ = DeleteObject(top as _); }
            if !combined.is_null() { let _ = DeleteObject(combined as _); }
            return;
        }
        let _ = CombineRgn(combined, round, top, RGN_OR);
        let _ = DeleteObject(round as _);
        let _ = DeleteObject(top as _);
        // 成功后区域归窗口所有，由系统释放；失败则自己释放
        if SetWindowRgn(hwnd, combined, 1) == 0 {
            let _ = DeleteObject(combined as _);
        }
    }
}

/// 把底部圆角裁剪应用到某个原生子 Webview 上（坐标/尺寸用物理像素）。
#[cfg(windows)]
fn apply_round_clip(wv: &Webview, width: f64, height: f64, radius: Option<f64>) {
    let w = width.max(0.0).round() as u32;
    let h = height.max(0.0).round() as u32;
    let r = radius.unwrap_or(0.0).max(0.0).round() as u32;
    let _ = wv.with_webview(move |pw| {
        let controller = pw.controller();
        let mut hwnd = windows::Win32::Foundation::HWND(std::ptr::null_mut());
        if unsafe { controller.ParentWindow(&mut hwnd) }.is_ok() {
            clip_rounded_bottom(hwnd.0, w, h, r);
        }
    });
}

#[cfg(not(windows))]
fn apply_round_clip(_wv: &Webview, _width: f64, _height: f64, _radius: Option<f64>) {}

/// 文档创建时注入到网页（含子帧）的样式与自适应脚本。
const WB_INIT_SCRIPT: &str = r#"(function(){
  try { if (window.top !== window) return; } catch (e) { return; }

  var CSS = [
    /* 细滚动条：6px 圆角滑块 + 透明轨道 */
    '*::-webkit-scrollbar { width: 6px !important; height: 6px !important; }',
    '*::-webkit-scrollbar-track { background: transparent !important; }',
    '*::-webkit-scrollbar-thumb { background: rgba(140, 152, 176, 0.42) !important; border-radius: 999px !important; }',
    '*::-webkit-scrollbar-thumb:hover { background: rgba(160, 172, 198, 0.68) !important; }',
    '*::-webkit-scrollbar-corner { background: transparent !important; }',
    /* 横向自适应：页面始终以面板宽度为视口，去掉横向滚动条 */
    'html { overflow-x: hidden !important; overflow-y: auto !important; }',
    'body { overflow-x: hidden !important; min-width: 0 !important; max-width: 100vw !important; }'
  ].join('\n');

  function apply() {
    try {
      var root = document.documentElement;
      if (!root) return;
      if (!document.getElementById('mori-wb-style')) {
        var style = document.createElement('style');
        style.id = 'mori-wb-style';
        style.textContent = CSS;
        (document.head || root).appendChild(style);
      }
    } catch (e) { /* 忽略 */ }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', apply, { once: true });
  } else {
    apply();
  }
})();"#;

/// 创建（或复用）一个标签页对应的原生 Webview，并导航到 url。
/// 不在创建时自动显示，由前端在面板动画到位后调用 wb_show 显示。
#[tauri::command]
pub async fn wb_open(
    app: AppHandle,
    state: State<'_, BrowserState>,
    label: String,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    radius: Option<f64>,
) -> Result<(), String> {
    let parsed: tauri::Url = url.parse().map_err(|e| format!("网址无效：{e}"))?;

    let existing = state
        .views
        .lock()
        .map_err(|_| "浏览器状态锁失败".to_string())?
        .get(&label)
        .cloned();
    if let Some(wv) = existing {
        wv.set_bounds(physical_rect(x, y, width, height))
            .map_err(|e| format!("设置浏览器区域失败：{e}"))?;
        apply_round_clip(&wv, width, height, radius);
        wv.navigate(parsed)
            .map_err(|e| format!("页面导航失败：{e}"))?;
        let _ = wv.hide();
        return Ok(());
    }

    let window = app
        .get_window("main")
        .ok_or_else(|| "找不到主窗口".to_string())?;

    let emit_new = app.clone();
    let title_app = app.clone();
    let title_label = label.clone();
    let load_app = app.clone();
    let load_label = label.clone();

    let builder = WebviewBuilder::new(&label, WebviewUrl::External(parsed))
        .initialization_script(WB_INIT_SCRIPT)
        .on_new_window(move |url, _features| {
            let _ = emit_new.emit("mori:open-url", url.to_string());
            NewWindowResponse::Deny
        })
        .on_document_title_changed(move |_wv, title| {
            let _ = title_app.emit(
                "mori:wb-title",
                json!({ "label": title_label, "title": title }),
            );
        })
        .on_page_load(move |_wv, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                let _ = load_app.emit(
                    "mori:wb-url",
                    json!({ "label": load_label, "url": payload.url().to_string() }),
                );
            }
        });

    let wv = window
        .add_child(
            builder,
            PhysicalPosition::new(x.round() as i32, y.round() as i32),
            PhysicalSize::new(width.max(0.0).round() as u32, height.max(0.0).round() as u32),
        )
        .map_err(|e| format!("创建浏览器视图失败：{e}"))?;

    // 先隐藏，等前端通知面板动画结束再显示，避免盖住切换动画。
    let _ = wv.hide();
    apply_round_clip(&wv, width, height, radius);

    state
        .views
        .lock()
        .map_err(|_| "浏览器状态锁失败".to_string())?
        .insert(label, wv);
    Ok(())
}

#[tauri::command]
pub fn wb_navigate(
    state: State<'_, BrowserState>,
    label: String,
    url: String,
) -> Result<(), String> {
    let parsed: tauri::Url = url.parse().map_err(|e| format!("网址无效：{e}"))?;
    let wv = {
        let guard = state
            .views
            .lock()
            .map_err(|_| "浏览器状态锁失败".to_string())?;
        guard.get(&label).cloned()
    };
    if let Some(wv) = wv {
        wv.navigate(parsed)
            .map_err(|e| format!("页面导航失败：{e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub fn wb_set_bounds(
    state: State<'_, BrowserState>,
    label: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    radius: Option<f64>,
) -> Result<(), String> {
    let wv = {
        let guard = state
            .views
            .lock()
            .map_err(|_| "浏览器状态锁失败".to_string())?;
        guard.get(&label).cloned()
    };
    if let Some(wv) = wv {
        wv.set_bounds(physical_rect(x, y, width, height))
            .map_err(|e| format!("设置浏览器区域失败：{e}"))?;
        apply_round_clip(&wv, width, height, radius);
    }
    Ok(())
}

#[tauri::command]
pub fn wb_show(state: State<'_, BrowserState>, label: String) -> Result<(), String> {
    let wv = {
        let guard = state
            .views
            .lock()
            .map_err(|_| "浏览器状态锁失败".to_string())?;
        guard.get(&label).cloned()
    };
    if let Some(wv) = wv {
        wv.show().map_err(|e| format!("显示页面失败：{e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub fn wb_hide(state: State<'_, BrowserState>, label: String) -> Result<(), String> {
    let wv = {
        let guard = state
            .views
            .lock()
            .map_err(|_| "浏览器状态锁失败".to_string())?;
        guard.get(&label).cloned()
    };
    if let Some(wv) = wv {
        let _ = wv.hide();
    }
    Ok(())
}

#[tauri::command]
pub fn wb_close(state: State<'_, BrowserState>, label: String) -> Result<(), String> {
    let wv = {
        let mut guard = state
            .views
            .lock()
            .map_err(|_| "浏览器状态锁失败".to_string())?;
        guard.remove(&label)
    };
    if let Some(wv) = wv {
        let _ = wv.close();
    }
    Ok(())
}

#[tauri::command]
pub fn wb_hide_all(state: State<'_, BrowserState>) -> Result<(), String> {
    let list: Vec<Webview> = {
        let guard = state
            .views
            .lock()
            .map_err(|_| "浏览器状态锁失败".to_string())?;
        guard.values().cloned().collect()
    };
    for wv in list {
        let _ = wv.hide();
    }
    Ok(())
}

#[tauri::command]
pub fn wb_back(state: State<'_, BrowserState>, label: String) -> Result<(), String> {
    let wv = {
        let guard = state
            .views
            .lock()
            .map_err(|_| "浏览器状态锁失败".to_string())?;
        guard.get(&label).cloned()
    };
    if let Some(wv) = wv {
        wv.eval("history.back()").map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn wb_forward(state: State<'_, BrowserState>, label: String) -> Result<(), String> {
    let wv = {
        let guard = state
            .views
            .lock()
            .map_err(|_| "浏览器状态锁失败".to_string())?;
        guard.get(&label).cloned()
    };
    if let Some(wv) = wv {
        wv.eval("history.forward()").map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn wb_reload(state: State<'_, BrowserState>, label: String) -> Result<(), String> {
    let wv = {
        let guard = state
            .views
            .lock()
            .map_err(|_| "浏览器状态锁失败".to_string())?;
        guard.get(&label).cloned()
    };
    if let Some(wv) = wv {
        wv.reload().map_err(|e| e.to_string())?;
    }
    Ok(())
}

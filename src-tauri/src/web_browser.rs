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
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Position, Rect, Size, State, Webview,
    WebviewUrl,
};

#[derive(Default)]
pub struct BrowserState {
    views: Mutex<HashMap<String, Webview>>,
}

fn logical_rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
    Rect {
        position: Position::Logical(LogicalPosition::new(x, y)),
        size: Size::Logical(LogicalSize::new(width.max(0.0), height.max(0.0))),
    }
}

/// 文档创建时注入到网页（含子帧）的样式与自适应脚本。
const WB_INIT_SCRIPT: &str = r#"(function(){
  try { if (window.top !== window) return; } catch (e) { return; }
  var CSS = [
    '*::-webkit-scrollbar { width: 6px !important; height: 6px !important; }',
    '*::-webkit-scrollbar-track { background: transparent !important; }',
    '*::-webkit-scrollbar-thumb { background: rgba(140, 152, 176, 0.42) !important; border-radius: 999px !important; }',
    '*::-webkit-scrollbar-thumb:hover { background: rgba(160, 172, 198, 0.68) !important; }',
    '*::-webkit-scrollbar-corner { background: transparent !important; }',
    'html { overflow-x: hidden !important; }',
    'body { overflow-x: hidden !important; max-width: 100vw !important; }'
  ].join('\n');

  function fit() {
    try {
      var root = document.documentElement;
      if (!root) return;
      root.style.zoom = '';
      var avail = root.clientWidth || window.innerWidth || 0;
      var need = Math.max(root.scrollWidth || 0, document.body ? (document.body.scrollWidth || 0) : 0);
      if (avail > 0 && need > avail + 1) {
        var z = Math.max(0.42, Math.min(1, avail / need));
        if (z < 0.999) root.style.zoom = String(z);
      }
      if (document.body) document.body.style.overflowX = 'hidden';
    } catch (e) { /* 忽略 */ }
  }

  var timer = 0;
  function schedule() { clearTimeout(timer); timer = setTimeout(fit, 120); }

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
      fit();
      window.addEventListener('resize', schedule);
      try {
        new ResizeObserver(schedule).observe(document.body || root);
      } catch (e) { /* 旧内核忽略 */ }
      setTimeout(fit, 500);
      setTimeout(fit, 1500);
      setTimeout(fit, 3000);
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
) -> Result<(), String> {
    let parsed: tauri::Url = url.parse().map_err(|e| format!("网址无效：{e}"))?;

    let existing = state
        .views
        .lock()
        .map_err(|_| "浏览器状态锁失败".to_string())?
        .get(&label)
        .cloned();
    if let Some(wv) = existing {
        wv.set_bounds(logical_rect(x, y, width, height))
            .map_err(|e| format!("设置浏览器区域失败：{e}"))?;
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
            LogicalPosition::new(x, y),
            LogicalSize::new(width.max(0.0), height.max(0.0)),
        )
        .map_err(|e| format!("创建浏览器视图失败：{e}"))?;

    // 先隐藏，等前端通知面板动画结束再显示，避免盖住切换动画。
    let _ = wv.hide();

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
) -> Result<(), String> {
    let wv = {
        let guard = state
            .views
            .lock()
            .map_err(|_| "浏览器状态锁失败".to_string())?;
        guard.get(&label).cloned()
    };
    if let Some(wv) = wv {
        wv.set_bounds(logical_rect(x, y, width, height))
            .map_err(|e| format!("设置浏览器区域失败：{e}"))?;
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

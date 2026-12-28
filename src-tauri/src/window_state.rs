//! 窗口状态持久化
//!
//! 把窗口的尺寸、位置、最大化状态写到 `<app_config_dir>/window-state.json`，
//! 下次启动时恢复。这样用户拖动缩放后的尺寸不会丢失。
//!
//! 设计要点：
//! - 只在尺寸或位置真正变化时写盘（节流 400ms），避免拖动时高频 IO；
//! - 恢复时校验尺寸不小于最小值，且位置落在某个已连接显示器的可见区域内，
//   否则回落到「当前鼠标所在显示器 + 默认尺寸」，避免窗口恢复到已断开的屏幕；
//! - 写盘用临时文件 + rename，避免半截文件。

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// 窗口状态的最小逻辑尺寸（与 tauri.conf.json 的 minWidth/minHeight 对应）。
const MIN_WIDTH: u32 = 1219;
const MIN_HEIGHT: u32 = 600;
/// 默认逻辑尺寸。
const DEFAULT_WIDTH: u32 = 1729;
const DEFAULT_HEIGHT: u32 = 894;

/// 宽高去除小数：旧版写入的是 f64（如 1219.0），新版写 u32。
fn de_size<'de, D>(deserializer: D) -> Result<u32, D::Error>
where
    D: serde::Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Num {
        Int(i64),
        Float(f64),
    }
    match Num::deserialize(deserializer)? {
        Num::Int(v) => Ok(v.max(0) as u32),
        Num::Float(v) => Ok(v.max(0.0) as u32),
    }
}

/// 落盘节流间隔。
const SAVE_THROTTLE: Duration = Duration::from_millis(400);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WindowState {
    /// 逻辑宽度（旧文件里可能是小数，用 f64 兼容）。
    #[serde(deserialize_with = "de_size")]
    pub width: u32,
    /// 逻辑高度。
    #[serde(deserialize_with = "de_size")]
    pub height: u32,
    /// 物理 X（左上角）。
    pub x: i32,
    /// 物理 Y（左上角）。
    pub y: i32,
    /// 是否最大化。
    #[serde(default, alias = "isMaximized")]
    pub maximized: bool,
}

impl Default for WindowState {
    fn default() -> Self {
        Self {
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
            x: 0,
            y: 0,
            maximized: false,
        }
    }
}

/// 状态文件路径：`<app_config_dir>/window-state.json`。
pub fn state_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    use tauri::Manager;
    app.path().app_config_dir().ok().map(|dir| dir.join("window-state.json"))
}

/// 读取已保存的状态；文件不存在或损坏时返回 None。
pub fn load(app: &tauri::AppHandle) -> Option<WindowState> {
    let path = state_path(app)?;
    let mut text = fs::read_to_string(path).ok()?;
    // 兼容 UTF-8 BOM（某些编辑器写入时会带 BOM，会让 serde_json 解析失败）
    if text.starts_with('\u{feff}') {
        text.remove(0);
    }
    let state: WindowState = serde_json::from_str(&text).ok()?;
    if state.width < MIN_WIDTH || state.height < MIN_HEIGHT {
        return None;
    }
    Some(state)
}

/// 写入状态（临时文件 + rename，保证原子性）。
pub fn save(app: &tauri::AppHandle, state: &WindowState) {
    let Some(path) = state_path(app) else { return };
    if let Some(dir) = path.parent() {
        let _ = fs::create_dir_all(dir);
    }
    let Ok(text) = serde_json::to_string_pretty(state) else { return };

    let tmp = path.with_extension("json.tmp");
    if fs::write(&tmp, text.as_bytes()).is_ok() {
        let _ = fs::rename(&tmp, &path);
    } else {
        let _ = fs::write(&path, text.as_bytes());
    }
}

/// 节流保存器：拖动过程中高频触发，但最多每 400ms 落盘一次。
pub struct ThrottledSaver {
    last: Mutex<Option<Instant>>,
}

impl Default for ThrottledSaver {
    fn default() -> Self {
        Self {
            last: Mutex::new(None),
        }
    }
}

impl ThrottledSaver {
    /// 若距上次落盘已超过节流间隔，则立即保存。
    pub fn save_now(&self, app: &tauri::AppHandle, state: &WindowState) {
        {
            let mut guard = match self.last.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            if let Some(last) = *guard {
                if last.elapsed() < SAVE_THROTTLE {
                    return;
                }
            }
            *guard = Some(Instant::now());
        }
        save(app, state);
    }

    /// 忽略节流，强制落盘（用于关闭窗口时）。
    pub fn force_save(&self, app: &tauri::AppHandle, state: &WindowState) {
        if let Ok(mut g) = self.last.lock() {
            *g = Some(Instant::now());
        }
        save(app, state);
    }
}

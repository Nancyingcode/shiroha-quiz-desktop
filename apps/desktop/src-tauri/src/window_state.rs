use serde::{Deserialize, Serialize};
use std::path::Path;
use tauri::utils::config::WindowConfig;
use tauri::Manager;

#[derive(Clone, Copy, Serialize, Deserialize)]
struct Bounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

impl Bounds {
    fn apply_to(self, config: &mut WindowConfig, scale_factor: f64) {
        // 保存文件使用物理像素，构造器使用目标屏幕的逻辑像素，避免 DPI 缩放重复应用。
        config.x = Some(f64::from(self.x) / scale_factor);
        config.y = Some(f64::from(self.y) / scale_factor);
        config.width = f64::from(self.width) / scale_factor;
        config.height = f64::from(self.height) / scale_factor;
        config.center = false;
    }

    fn visible_on(self, screen: Self) -> bool {
        let right = i64::from(self.x) + i64::from(self.width);
        let bottom = i64::from(self.y) + i64::from(self.height);
        self.width >= 900
            && self.height >= 640
            && self.x >= screen.x
            && self.y >= screen.y
            && right <= i64::from(screen.x) + i64::from(screen.width)
            && bottom <= i64::from(screen.y) + i64::from(screen.height)
    }
}

#[derive(Default)]
struct Registry {
    windows: std::collections::HashMap<String, Option<Bounds>>,
    exiting: bool,
}

// 原生先登记再建窗，最后一窗退出与已接受的建窗请求使用同一把短期锁。
#[derive(Default)]
pub struct Windows(std::sync::Mutex<Registry>);
impl Windows {
    pub fn labels(&self) -> crate::error::Result<Vec<String>> {
        Ok(self
            .0
            .lock()
            .map_err(|_| error())?
            .windows
            .keys()
            .cloned()
            .collect())
    }
    pub(crate) fn contains(&self, label: &str) -> bool {
        self.0
            .lock()
            .is_ok_and(|state| state.windows.contains_key(label))
    }
    fn reserve(&self, label: &str) -> crate::error::Result<()> {
        let mut state = self.0.lock().map_err(|_| error())?;
        if state.exiting {
            return Err(crate::error::Error::new("host_exiting"));
        }
        if state.windows.contains_key(label) {
            return Err(error());
        }
        state.windows.insert(label.to_owned(), None);
        Ok(())
    }
    pub fn begin_exit(&self) -> bool {
        let Ok(mut state) = self.0.lock() else {
            return true;
        };
        if !state.windows.is_empty() {
            return false;
        }
        state.exiting = true;
        true
    }
    fn forget(&self, label: &str) -> Option<Bounds> {
        let mut state = self.0.lock().ok()?;
        let bounds = state.windows.remove(label).flatten();
        if state.windows.is_empty() {
            bounds
        } else {
            None
        }
    }
}
fn error() -> crate::error::Error {
    crate::error::Error::new("window_unavailable")
}

fn bounds(window: &tauri::WebviewWindow) -> Option<Bounds> {
    if window.is_maximized().ok()? || window.is_minimized().ok()? {
        return None;
    }
    let position = window.outer_position().ok()?;
    let size = window.inner_size().ok()?;
    Some(Bounds {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
    })
}

#[cfg(windows)]
fn observe_renderer(window: &tauri::WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::{
            COREWEBVIEW2_PROCESS_FAILED_KIND,
            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
        },
        ProcessFailedEventHandler,
    };
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    let (confirmed, subscription) = std::sync::mpsc::sync_channel(1);
    window.with_webview(move |webview| {
        let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
            if let Some(args) = args {
                let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                // SAFETY: WebView2 在 STA 回调期间持有事件参数，kind 是有效的输出位置。
                unsafe {
                    args.ProcessFailedKind(&mut kind)?;
                }
                if matches!(
                    kind,
                    COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED
                        | COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
                ) {
                    crate::page_resources::retire(&app, &label);
                }
            }
            Ok(())
        }));
        let mut token = 0;
        // SAFETY: with_webview 在该控制器的 COM 线程执行；控制器持有订阅直到窗口销毁。
        let subscribed = unsafe {
            webview
                .controller()
                .CoreWebView2()
                .and_then(|view| view.add_ProcessFailed(&handler, &mut token))
        };
        let _ = confirmed.send(subscribed);
    })?;
    // 回调在界面线程执行。只有 WebView2 已接管崩溃监听，才向启动进程确认建窗成功。
    subscription.recv()??;
    Ok(())
}

fn create_window(
    app: &tauri::AppHandle,
    root: &Path,
    label: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .ok_or("missing main window configuration")?
        .clone();
    config.label = label.to_owned();
    let file = root.join("window-state.json");
    crate::paths::reject_links(&file)?;
    let anchor = if label == "main" {
        std::fs::read(&file)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Bounds>(&bytes).ok())
    } else {
        let existing = app.webview_windows();
        let anchor = existing
            .values()
            .find(|window| window.is_focused().unwrap_or(false))
            .or_else(|| existing.values().next());
        anchor.and_then(bounds)
    };
    if let Some(mut placement) = anchor {
        for monitor in app.available_monitors()? {
            let area = monitor.work_area();
            let screen = Bounds {
                x: area.position.x,
                y: area.position.y,
                width: area.size.width,
                height: area.size.height,
            };
            if placement.visible_on(screen) {
                if label != "main" {
                    // 碰到屏幕边缘时从该工作区左上重新排布，避免新窗落到不可见区域。
                    placement.x = placement.x.saturating_add(32);
                    placement.y = placement.y.saturating_add(32);
                    if !placement.visible_on(screen) {
                        placement.x = screen.x;
                        placement.y = screen.y;
                    }
                }
                placement.apply_to(&mut config, monitor.scale_factor());
                break;
            }
        }
    }
    let window = tauri::WebviewWindowBuilder::from_config(app, &config)?
        .on_page_load(|window, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                crate::page_resources::retire(window.app_handle(), window.label());
            }
        })
        .build()?;
    let observed = window.clone();
    // 只在关闭请求时记录普通窗口，避免最大化/最小化坐标污染下次启动；不保存题库数据。
    window.on_window_event(move |event| {
        let windows = observed.state::<Windows>();
        match event {
            tauri::WindowEvent::CloseRequested { .. } => {
                let current = bounds(&observed);
                if let Ok(mut state) = windows.0.lock() {
                    if let Some(slot) = state.windows.get_mut(observed.label()) {
                        *slot = current;
                    }
                }
            }
            tauri::WindowEvent::Destroyed => {
                let saved = windows.forget(observed.label());
                crate::page_resources::retire(observed.app_handle(), observed.label());
                crate::window_sync::closed(observed.app_handle(), observed.label());
                if let Some(bounds) = saved {
                    let result = (|| -> Result<(), Box<dyn std::error::Error>> {
                        crate::paths::reject_links(&file)?;
                        std::fs::write(&file, serde_json::to_vec(&bounds)?)?;
                        Ok(())
                    })();
                    if result.is_err() {
                        // 窗口偏好失败不影响题库保存；下次使用安全默认位置。
                        eprintln!("window preferences could not be saved");
                    }
                }
            }
            _ => {}
        }
    });
    #[cfg(windows)]
    if let Err(error) = observe_renderer(&window) {
        let _ = window.destroy();
        return Err(error);
    }
    if let Err(error) = window.show().and_then(|_| window.set_focus()) {
        let _ = window.destroy();
        return Err(error.into());
    }
    if !window.is_visible().unwrap_or(false) {
        let _ = window.destroy();
        return Err("business window is unavailable".into());
    }
    Ok(())
}

pub fn create(app: &tauri::AppHandle, root: &Path) -> Result<(), Box<dyn std::error::Error>> {
    app.state::<Windows>()
        .reserve("main")
        .map_err(|_| "window already registered")?;
    create_window(app, root, "main")
}

pub fn create_next(app: &tauri::AppHandle) -> crate::error::Result<()> {
    let label = format!("quiz-{}", uuid::Uuid::new_v4());
    let windows = app.state::<Windows>();
    // 恢复在取得门禁后枚举登记表。此处先登记再检查，任何一方都能观察到另一方。
    loop {
        windows.reserve(&label)?;
        match crate::window_sync::writable(app, &label) {
            Ok(()) => break,
            Err(error) if error.code == "restore_in_progress" => {}
            Err(error) => {
                windows.forget(&label);
                return Err(error);
            }
        }
        windows.forget(&label);
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    let root = &app.state::<crate::commands::LocalData>().1;
    if create_window(app, root, &label).is_err() {
        windows.forget(&label);
        // 建窗期间最后一个旧窗口可先关闭，其自动退出已被待建窗口拦住。
        if windows.begin_exit() {
            app.exit(0);
        }
        return Err(error());
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    New,
    Minimize,
    ToggleMaximize,
    IsMaximized,
    IsPageBusy,
    StartDragging,
    Close,
    Destroy,
}

#[tauri::command]
pub async fn window_action(
    window: tauri::WebviewWindow,
    page_id: String,
    action: Action,
) -> crate::error::Result<bool> {
    let page = crate::page_resources::current(&window, &page_id)?;
    match action {
        Action::New => {
            let app = window.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || create_next(&app))
                .await
                .map_err(|_| error())??;
        }
        Action::Minimize => window.minimize().map_err(|_| error())?,
        Action::ToggleMaximize if window.is_maximized().map_err(|_| error())? => {
            window.unmaximize().map_err(|_| error())?
        }
        Action::ToggleMaximize => window.maximize().map_err(|_| error())?,
        Action::IsMaximized => return window.is_maximized().map_err(|_| error()),
        Action::IsPageBusy => return crate::page_resources::busy(window.app_handle(), &page),
        Action::StartDragging => window.start_dragging().map_err(|_| error())?,
        Action::Close => window.close().map_err(|_| error())?,
        Action::Destroy => window.destroy().map_err(|_| error())?,
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::{Bounds, Windows};
    use tauri::utils::config::WindowConfig;

    #[test]
    fn first_window_closing_keeps_pending_and_live_siblings_registered() {
        let windows = Windows::default();
        windows.reserve("main").unwrap();
        windows.reserve("quiz-second").unwrap();
        windows.forget("main");
        assert!(!windows.begin_exit());
        assert!(windows.contains("quiz-second"));
        assert!(!windows.contains("main"));
        windows.forget("quiz-second");
        assert!(windows.begin_exit());
        assert_eq!(
            windows.reserve("quiz-late").unwrap_err().code,
            "host_exiting"
        );
    }

    #[test]
    fn saved_physical_bounds_become_initial_logical_geometry() {
        for scale_factor in [1.0, 1.25, 1.5, 2.0] {
            let mut config = WindowConfig {
                center: true,
                ..Default::default()
            };
            let bounds = Bounds {
                x: -1800,
                y: 150,
                width: 1500,
                height: 1000,
            };
            bounds.apply_to(&mut config, scale_factor);
            assert_eq!(config.x.unwrap() * scale_factor, f64::from(bounds.x));
            assert_eq!(config.y.unwrap() * scale_factor, f64::from(bounds.y));
            assert_eq!(config.width * scale_factor, f64::from(bounds.width));
            assert_eq!(config.height * scale_factor, f64::from(bounds.height));
            assert!(!config.center);
        }
    }

    #[test]
    fn rejects_disconnected_monitor_overflow_and_invalid_sizes() {
        let screen = Bounds {
            x: -1920,
            y: 0,
            width: 1920,
            height: 1080,
        };
        assert!(Bounds {
            x: -1800,
            y: 50,
            width: 1280,
            height: 860
        }
        .visible_on(screen));
        for bounds in [
            Bounds {
                x: 100,
                y: 50,
                width: 1280,
                height: 860,
            },
            Bounds {
                x: -1800,
                y: 50,
                width: u32::MAX,
                height: 860,
            },
            Bounds {
                x: -1800,
                y: 50,
                width: 100,
                height: 100,
            },
        ] {
            assert!(!bounds.visible_on(screen));
        }
    }
}

use crate::error::{Error, Result};
use crate::{commands, page_resources, window_state::Windows};
use serde_json::json;
use std::collections::HashSet;
use std::sync::{Condvar, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

// 窗口无响应时中止本次恢复，仍允许用户继续使用原库。
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(6);

struct Probe {
    ticket: String,
    owner: String,
    waiting: HashSet<String>,
    blocker: Option<String>,
}

impl Probe {
    fn new(owner: &str) -> Self {
        Self {
            ticket: uuid::Uuid::new_v4().to_string(),
            owner: owner.into(),
            waiting: HashSet::new(),
            blocker: None,
        }
    }

    fn reply(&mut self, label: &str, ticket: &str, ready: bool) {
        if self.ticket == ticket && self.waiting.remove(label) && !ready {
            self.blocker = Some(label.into());
        }
    }
}

// 恢复屏障由宿主持有。页面只能回答对自己的询问，退出、超时和失败均由 Guard 解除冻结。
#[derive(Default)]
pub struct Coordination {
    active: Mutex<Option<Probe>>,
    replies: Condvar,
}

fn unavailable() -> Error {
    Error::new("storage_unavailable")
}

pub fn writable(app: &AppHandle, _label: &str) -> Result<()> {
    if app
        .state::<Coordination>()
        .active
        .lock()
        .map_err(|_| unavailable())?
        .is_some()
    {
        return Err(Error::new("restore_in_progress"));
    }
    Ok(())
}

pub fn changed(window: &WebviewWindow, generation: &str, revision: i64) {
    let app = window.app_handle();
    if let Ok(labels) = app.state::<Windows>().labels() {
        for label in labels {
            if label != window.label() {
                // 通知只提示重读。窗口重载或发送失败可在取得焦点时核对版本。
                let _ = app.emit_to(
                    label.as_str(),
                    "quiz-data-changed",
                    json!({ "generation": generation, "revision": revision }),
                );
            }
        }
    }
}

pub struct Guard {
    app: AppHandle,
    ticket: String,
}

impl Drop for Guard {
    fn drop(&mut self) {
        let state = self.app.state::<Coordination>();
        if let Ok(mut active) = state.active.lock() {
            if active.as_ref().is_some_and(|p| p.ticket == self.ticket) {
                active.take();
                state.replies.notify_all();
            }
        }
        if let Ok(labels) = self.app.state::<Windows>().labels() {
            for label in labels {
                let _ = self
                    .app
                    .emit_to(label.as_str(), "quiz-restore-release", &self.ticket);
            }
        }
    }
}

pub fn closed(app: &AppHandle, label: &str) {
    let state = app.state::<Coordination>();
    if let Ok(mut active) = state.active.lock() {
        if let Some(probe) = active.as_mut() {
            probe.waiting.remove(label);
            if probe.owner == label {
                probe.blocker = Some(label.into());
            }
            state.replies.notify_all();
        }
    };
}

#[tauri::command]
pub fn window_coordination(
    window: WebviewWindow,
    page_id: String,
    ticket: String,
    ready: bool,
) -> Result<()> {
    commands::authorize(&window)?;
    let page = page_resources::current(&window, &page_id)?;
    let ready = ready && !page_resources::busy(window.app_handle(), &page)?;
    let state = window.state::<Coordination>();
    if let Some(probe) = state.active.lock().map_err(|_| unavailable())?.as_mut() {
        probe.reply(window.label(), &ticket, ready);
        state.replies.notify_all();
    }
    Ok(())
}

pub async fn begin(window: &WebviewWindow) -> Result<Guard> {
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Coordination>();
        let mut probe = Probe::new(&label);
        let guard = {
            let mut active = state.active.lock().map_err(|_| unavailable())?;
            if active.is_some() {
                return Err(Error::new("restore_in_progress"));
            }
            let labels = app.state::<Windows>().labels()?;
            probe
                .waiting
                .extend(labels.into_iter().filter(|peer| peer != &label));
            let guard = Guard {
                app: app.clone(),
                ticket: probe.ticket.clone(),
            };
            *active = Some(probe);
            guard
        };
        let owner = app.state::<page_resources::Pages>().for_window(&label)?;
        if page_resources::busy(&app, &owner)? {
            return Err(Error::new("restore_window_busy"));
        }
        let active = state.active.lock().map_err(|_| unavailable())?;
        let peers = active.as_ref().ok_or_else(unavailable)?.waiting.clone();
        drop(active);
        for peer in peers {
            app.emit_to(peer.as_str(), "quiz-restore-probe", &guard.ticket)
                .map_err(|_| unavailable())?;
        }
        let (active, _) = state
            .replies
            .wait_timeout_while(
                state.active.lock().map_err(|_| unavailable())?,
                RESPONSE_TIMEOUT,
                |active| {
                    active
                        .as_ref()
                        .is_some_and(|p| p.blocker.is_none() && !p.waiting.is_empty())
                },
            )
            .map_err(|_| unavailable())?;
        let probe = active.as_ref().ok_or_else(unavailable)?;
        let blocked = probe
            .blocker
            .clone()
            .or_else(|| probe.waiting.iter().next().cloned());
        drop(active);
        if let Some(label) = blocked {
            if let Some(window) = app.get_webview_window(&label) {
                let _ = window.set_focus();
            }
            return Err(Error::new("restore_window_busy"));
        }
        Ok(guard)
    })
    .await
    .map_err(|_| unavailable())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn waits_for_each_peer_and_rejects_an_unrelated_reply() {
        let mut probe = Probe::new("main");
        probe.waiting.extend(["a".to_owned(), "b".to_owned()]);
        let ticket = probe.ticket.clone();
        probe.reply("unknown", &ticket, true);
        probe.reply("a", "old-ticket", false);
        assert_eq!(probe.waiting.len(), 2);
        probe.reply("a", &ticket, true);
        probe.reply("a", &ticket, false);
        assert!(probe.blocker.is_none());
        probe.reply("b", &ticket, false);
        assert_eq!(probe.blocker.as_deref(), Some("b"));
    }
}

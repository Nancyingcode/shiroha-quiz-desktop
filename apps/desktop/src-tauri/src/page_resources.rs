use crate::{
    error::{Error, Result},
    files::Files,
    tasks::Tasks,
};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex, RwLock,
    },
};
use tauri::Manager;

// Rust 为每个文档分配身份。窗口刷新后，同一个窗口标签不能再领取原页面的资源。
pub struct Page {
    id: String,
    live: RwLock<bool>,
    activities: AtomicUsize,
    files: Mutex<Files>,
    credentials: Mutex<HashSet<String>>,
    harness: Mutex<(u64, HashSet<String>)>,
    pub(crate) tasks: Tasks,
}
impl Page {
    fn new() -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            live: RwLock::new(true),
            activities: AtomicUsize::new(0),
            files: Mutex::default(),
            credentials: Mutex::default(),
            harness: Mutex::default(),
            tasks: Tasks::default(),
        }
    }
    pub fn id(&self) -> &str {
        &self.id
    }
    pub fn with_live<T>(&self, action: impl FnOnce() -> Result<T>) -> Result<T> {
        let live = self.live.read().map_err(|_| Error::new("not_ready"))?;
        if !*live {
            return Err(Error::new("permission_denied"));
        }
        action()
    }
    pub(crate) fn files<T>(&self, action: impl FnOnce(&mut Files) -> Result<T>) -> Result<T> {
        self.with_live(|| {
            let mut files = self
                .files
                .lock()
                .map_err(|_| Error::new("storage_unavailable"))?;
            action(&mut files)
        })
    }
    pub(crate) fn claim_credential(&self, id: &str) -> Result<()> {
        self.credentials
            .lock()
            .map_err(|_| Error::new("credential_unavailable"))?
            .insert(id.into());
        Ok(())
    }
    pub(crate) fn require_credential(&self, id: &str) -> Result<()> {
        if self
            .credentials
            .lock()
            .map_err(|_| Error::new("credential_unavailable"))?
            .contains(id)
        {
            Ok(())
        } else {
            Err(Error::new("permission_denied"))
        }
    }
    pub(crate) fn harness_epoch(&self) -> Result<u64> {
        Ok(self
            .harness
            .lock()
            .map_err(|_| Error::new("harness_unavailable"))?
            .0)
    }
    pub(crate) fn check_harness(&self, epoch: u64, id: Option<&str>) -> Result<()> {
        self.with_live(|| {
            let mut work = self
                .harness
                .lock()
                .map_err(|_| Error::new("harness_unavailable"))?;
            if work.0 != epoch || id.is_some_and(|id| work.1.remove(id)) {
                return Err(Error::new("cancelled"));
            }
            Ok(())
        })
    }
    // 取消先于阻塞线程接到任务时，撤销意图只对本页的队列有效。
    pub(crate) fn cancel_harness(&self, id: Option<&str>) -> Result<()> {
        let mut work = self
            .harness
            .lock()
            .map_err(|_| Error::new("harness_unavailable"))?;
        if id.is_none() || work.1.len() >= 1024 {
            work.0 = work
                .0
                .checked_add(1)
                .ok_or_else(|| Error::new("harness_unavailable"))?;
            work.1.clear();
        }
        if let Some(id) = id {
            work.1.insert(id.into());
        }
        Ok(())
    }
    pub(crate) fn operation_key(&self, id: &str) -> Result<String> {
        if id.is_empty() || id.len() > 256 {
            return Err(Error::new("invalid_input"));
        }
        // 凭据日志按既有格式跨进程恢复，只有亲自暂存该凭据的页面可提交对应回执。
        if let Some(credential) = id.strip_prefix("credential-") {
            self.require_credential(credential)?;
            return Ok(id.into());
        }
        Ok(format!("{}:{:x}", self.id, Sha256::digest(id.as_bytes())))
    }
}

#[derive(Default)]
pub struct Pages(Mutex<HashMap<String, Arc<Page>>>);
impl Pages {
    pub fn for_window(&self, label: &str) -> Result<Arc<Page>> {
        let mut pages = self.0.lock().map_err(|_| Error::new("not_ready"))?;
        Ok(pages
            .entry(label.into())
            .or_insert_with(|| Arc::new(Page::new()))
            .clone())
    }
    fn current(&self, label: &str, id: &str) -> Result<Arc<Page>> {
        self.0
            .lock()
            .map_err(|_| Error::new("not_ready"))?
            .get(label)
            .filter(|page| page.id == id)
            .cloned()
            .ok_or_else(|| Error::new("permission_denied"))
    }
    fn retire(&self, label: &str) -> Result<Option<Arc<Page>>> {
        let mut pages = self.0.lock().map_err(|_| Error::new("not_ready"))?;
        let Some(page) = pages.remove(label) else {
            return Ok(None);
        };
        *page.live.write().map_err(|_| Error::new("not_ready"))? = false;
        Ok(Some(page))
    }
}

pub fn current(window: &tauri::WebviewWindow, id: &str) -> Result<Arc<Page>> {
    crate::commands::authorize(window)?;
    window.state::<Pages>().current(window.label(), id)
}

pub(crate) struct Activity(Arc<Page>);
impl Drop for Activity {
    fn drop(&mut self) {
        self.0.activities.fetch_sub(1, Ordering::AcqRel);
    }
}
pub(crate) fn activity(window: &tauri::WebviewWindow, page: &Arc<Page>) -> Result<Activity> {
    page.with_live(|| {
        page.activities.fetch_add(1, Ordering::AcqRel);
        Ok(())
    })?;
    let guard = Activity(page.clone());
    // 在检查维护锁前登记工作，确保探测能看见已经获准但尚未开始 I/O 的任务。
    crate::window_sync::writable(window.app_handle(), window.label())?;
    Ok(guard)
}
pub fn busy(app: &tauri::AppHandle, page: &Page) -> Result<bool> {
    Ok(page.activities.load(Ordering::Acquire) != 0
        || page.files(|files| files.busy())?
        || app
            .state::<Arc<crate::services::Services>>()
            .busy_for(page)?
        || app.state::<Arc<crate::harness::Harness>>().busy_for(page)?
        || app
            .state::<Arc<crate::harness_codebuddy_login::Login>>()
            .busy_for(page)?)
}

pub fn retire(app: &tauri::AppHandle, label: &str) {
    let Some(pages) = app.try_state::<Pages>() else {
        return;
    };
    let Ok(Some(page)) = pages.retire(label) else {
        return;
    };
    let app = app.clone();
    // 文件校验、组件取消和凭据 I/O 都可能阻塞，不在窗口线程或异步执行器上等待。
    tauri::async_runtime::spawn_blocking(move || {
        if let Ok(mut files) = page.files.lock() {
            let _ = files.reset();
        }
        if let Some(services) = app.try_state::<Arc<crate::services::Services>>() {
            let _ = services.retire_page(&page);
            if let Some(data) = app.try_state::<crate::commands::LocalData>() {
                let service = services.inner().clone();
                let data = data.inner().clone();
                tauri::async_runtime::spawn(async move {
                    let _ = service.reconcile(data).await;
                });
            }
        }
        if let Some(login) = app.try_state::<Arc<crate::harness_codebuddy_login::Login>>() {
            let _ = login.retire_page(&page);
        }
        if let Some(harness) = app.try_state::<Arc<crate::harness::Harness>>() {
            let _ = harness.retire_page(&page);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tokens_tasks_and_receipts_belong_to_the_live_document() {
        let pages = Pages::default();
        let a = pages.for_window("main").unwrap();
        let b = pages.for_window("second").unwrap();
        a.tasks.begin("save").unwrap();
        assert!(b.tasks.cancel("save").is_err());
        assert!(pages.current("second", a.id()).is_err());
        assert_ne!(
            a.operation_key("save").unwrap(),
            b.operation_key("save").unwrap()
        );
        a.claim_credential("staged").unwrap();
        assert!(b.operation_key("credential-staged").is_err());
        let directory = std::env::temp_dir().join(format!("shiroha-page-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let target = directory.join("output.json");
        let grant = a
            .files(|files| files.authorize(&target, crate::files::FilePurpose::Export))
            .unwrap();
        assert!(b
            .files(|files| files.append(&grant.token, 0, b"b"))
            .is_err());
        pages.retire("second").unwrap();
        a.files(|files| files.append(&grant.token, 0, b"a"))
            .unwrap();
        a.files(|files| files.finish(&grant.token, 1)).unwrap();
        pages.retire("main").unwrap();
        assert!(a.with_live(|| Ok(())).is_err());
        assert!(pages.current("main", a.id()).is_err());
        assert_ne!(pages.for_window("main").unwrap().id(), a.id());
        assert_eq!(std::fs::read(&target).unwrap(), b"a");
        std::fs::remove_file(target).unwrap();
        std::fs::remove_dir(directory).unwrap();
    }
}

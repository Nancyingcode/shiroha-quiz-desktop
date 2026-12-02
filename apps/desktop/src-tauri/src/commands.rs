use crate::files::FilePurpose;
use crate::page_resources::{self, Pages};
use crate::{
    error::{Error, Result},
    storage::Store,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tauri::Manager;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Query {
    RecoverImport {
        snapshot: Value,
    },
    RecoverySnapshots,
    Recover {
        snapshot_id: String,
    },
    Hydrate {
        value: Value,
        revision: i64,
        generation: String,
    },
    Summary,
    MigrationSnapshot,
    Version,
    Seed {
        snapshot: Value,
        generation: String,
    },
    LatestQuestions {
        bank_id: String,
        ids: Vec<String>,
    },
    Details {
        collection: String,
        bank_id: String,
        ids: Vec<String>,
        revision: i64,
        generation: String,
    },
    Page {
        collection: String,
        bank_id: String,
        cursor: Option<String>,
        limit: usize,
    },
    Snapshots,
    Restore {
        snapshot_id: String,
        operation_id: String,
        expected_revision: i64,
        expected_generation: String,
    },
}
#[derive(Clone, Copy, Default, Deserialize)]
pub enum UiLocale {
    #[default]
    #[serde(rename = "zh-CN")]
    Chinese,
    #[serde(rename = "en")]
    English,
}

impl UiLocale {
    pub(crate) fn text(self, chinese: &'static str, english: &'static str) -> &'static str {
        match self {
            Self::Chinese => chinese,
            Self::English => english,
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum FileRequest {
    ChooseImport {
        #[serde(default)]
        locale: UiLocale,
    },
    ChooseExport {
        name: String,
        #[serde(default)]
        size_bytes: Option<u64>,
        #[serde(default)]
        locale: UiLocale,
    },
    Read {
        token: String,
        offset: u64,
    },
    Append {
        token: String,
        offset: u64,
        bytes: Vec<u8>,
    },
    Finish {
        token: String,
        size: u64,
    },
    Release {
        token: String,
    },
}

// 进程拥有连接及根锁，窗口重载不释放写入所有权；I/O 在阻塞线程上串行处理。
#[derive(Clone)]
pub struct LocalData(pub Arc<Mutex<Option<Store>>>, pub PathBuf);

pub(crate) fn authorize(window: &tauri::WebviewWindow) -> Result<()> {
    use tauri::Manager;
    let url = window.url().map_err(|_| Error::new("permission_denied"))?;
    let windows = window.state::<crate::window_state::Windows>();
    authorize_source(windows.contains(window.label()), &url)
}

fn authorize_source(registered: bool, url: &url::Url) -> Result<()> {
    let packaged = url.port().is_none()
        && ((url.scheme() == "tauri" && url.host_str() == Some("localhost"))
            || (matches!(url.scheme(), "http" | "https")
                && url.host_str() == Some("tauri.localhost")));
    // CLI 开发服务使用固定端口；发行构建不能借此接受远程网页调用。
    // 兼容 CLI 实际使用的 IPv4 回环来源；取消该开发服务时同步移除此许可。
    let development = cfg!(debug_assertions)
        && url.scheme() == "http"
        && matches!(url.host_str(), Some("localhost" | "127.0.0.1"))
        && url.port() == Some(51736);
    if !registered || !(packaged || development) {
        return Err(Error::new("permission_denied"));
    }
    Ok(())
}
#[tauri::command]
pub async fn local_query(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, LocalData>,
    page_id: String,
    query: Query,
) -> Result<Value> {
    authorize(&window)?;
    let page = crate::page_resources::current(&window, &page_id)?;
    let data = state.inner().clone();
    match query {
        Query::Recover { .. } | Query::RecoverImport { .. } => {
            return crate::window_restore::recover(&window, page, data, query).await;
        }
        Query::Restore {
            snapshot_id,
            operation_id,
            expected_revision,
            expected_generation,
        } => {
            let request = crate::window_restore::Replacement {
                source: crate::window_restore::Source::Checkpoint(snapshot_id),
                generation: expected_generation,
                revision: expected_revision,
                operation: page.operation_key(&operation_id)?,
            };
            return crate::window_restore::replace(&window, page, data, request).await;
        }
        Query::RecoverySnapshots => {
            return tauri::async_runtime::spawn_blocking(move || {
                let current = data
                    .0
                    .lock()
                    .map_err(|_| Error::new("storage_unavailable"))?;
                let names = match current.as_ref() {
                    Some(store) => store.snapshots()?,
                    None => Store::recovery_snapshots(&data.1)?,
                };
                Ok(json!(names))
            })
            .await
            .map_err(|_| Error::new("storage_unavailable"))?;
        }
        _ => {}
    }
    run(data, move |store| match query {
        Query::RecoverySnapshots
        | Query::Recover { .. }
        | Query::RecoverImport { .. }
        | Query::Restore { .. } => Err(Error::new("invalid_input")),
        Query::Hydrate {
            value,
            revision,
            generation,
        } => {
            store.assert_generation(&generation)?;
            store.hydrate(value, revision)
        }
        Query::Summary => store.summary_response(),
        Query::MigrationSnapshot => Ok(json!({
            "generation":store.generation()?, "revision":store.revision()?, "snapshot":store.read()?
        })),
        Query::Version => {
            Ok(json!({"revision":store.revision()?,"generation":store.generation()?}))
        }
        Query::Seed {
            snapshot,
            generation,
        } => {
            crate::window_sync::writable(window.app_handle(), window.label())?;
            store.assert_generation(&generation)?;
            if !store.has_data()? {
                let revision = store.write("first-library", 0, &snapshot)?;
                crate::window_sync::changed(&window, &generation, revision);
            }
            store.summary_response()
        }
        Query::LatestQuestions { bank_id, ids } => {
            Ok(json!(store.latest_questions(&bank_id, &ids)?))
        }
        Query::Details {
            collection,
            bank_id,
            ids,
            revision,
            generation,
        } => {
            store.assert_generation(&generation)?;
            Ok(json!(store.details(
                &collection,
                &bank_id,
                &ids,
                revision
            )?))
        }
        Query::Page {
            collection,
            bank_id,
            cursor,
            limit,
        } => store.page(&collection, &bank_id, cursor.as_deref(), limit),
        Query::Snapshots => Ok(json!(store.snapshots()?)),
    })
    .await
}
pub(crate) async fn run<T: Send + 'static>(
    state: LocalData,
    action: impl FnOnce(&mut Store) -> Result<T> + Send + 'static,
) -> Result<T> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut store = state
            .0
            .lock()
            .map_err(|_| Error::new("storage_unavailable"))?;
        if store.is_none() {
            *store = Some(Store::open(&state.1)?);
        }
        action(store.as_mut().ok_or_else(|| Error::new("not_ready"))?)
    })
    .await
    .map_err(|_| Error::new("storage_unavailable"))?
}

#[tauri::command]
pub fn local_page(window: tauri::WebviewWindow) -> Result<String> {
    authorize(&window)?;
    Ok(window
        .state::<Pages>()
        .for_window(window.label())?
        .id()
        .into())
}

#[tauri::command]
pub async fn local_initialize(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, LocalData>,
    page_id: String,
) -> Result<Value> {
    page_resources::current(&window, &page_id)?;
    crate::window_sync::writable(window.app_handle(), window.label())?;
    run(state.inner().clone(), |store| store.summary_response()).await
}
#[tauri::command]
pub async fn local_read(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, LocalData>,
) -> Result<Option<Value>> {
    authorize(&window)?;
    run(state.inner().clone(), |store| store.read()).await
}
#[tauri::command]
pub async fn local_commit(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, LocalData>,
    page_id: String,
    operation_id: String,
    expected_revision: i64,
    expected_generation: String,
    changes: Vec<crate::changes::Change>,
) -> Result<Value> {
    let page = page_resources::current(&window, &page_id)?;
    let task_id = operation_id;
    let operation_id = page.operation_key(&task_id)?;
    let tasks = page.tasks.clone();
    let known = run(state.inner().clone(), {
        let id = operation_id.clone();
        move |store| store.operation(&id)
    })
    .await?;
    if known.is_some() {
        return run(state.inner().clone(), move |store| {
            store.assert_generation(&expected_generation)?;
            Ok(json!({"revision":store.commit(&operation_id,expected_revision,changes)?}))
        })
        .await;
    }
    // 迁移合并沿用业务增量与原有凭据，确认范围覆盖全库，需要先协调仍有草稿的窗口。
    let merge_guard = if matches!(
        changes.first(),
        Some(crate::changes::Change::MigrationMerge)
    ) {
        Some(crate::window_sync::begin(&window).await?)
    } else {
        None
    };
    page.with_live(|| tasks.begin(&task_id))?;
    let committing_task = task_id.clone();
    let progress = tasks.clone();
    let id = operation_id.clone();
    let result = run(state.inner().clone(), move |store| {
        if merge_guard.is_none() {
            crate::window_sync::writable(window.app_handle(), window.label())?;
        }
        store.assert_generation(&expected_generation)?;
        page.with_live(|| progress.committing(&committing_task))?;
        let revision = store.commit(&id, expected_revision, changes)?;
        crate::window_sync::changed(&window, &expected_generation, revision);
        Ok(json!({"revision":revision,"generation":expected_generation}))
    })
    .await;
    tasks.finish(&task_id, result.is_ok())?;
    result
}
#[tauri::command]
pub async fn local_write(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, LocalData>,
    page_id: String,
    snapshot: Value,
    operation_id: String,
    expected_revision: i64,
    expected_generation: String,
) -> Result<Value> {
    let page = page_resources::current(&window, &page_id)?;
    let task_id = operation_id;
    let operation_id = page.operation_key(&task_id)?;
    let tasks = page.tasks.clone();
    let known = run(state.inner().clone(), {
        let id = operation_id.clone();
        move |store| store.operation(&id)
    })
    .await?;
    if known.is_some() {
        return run(state.inner().clone(), move |store| {
            store.assert_generation(&expected_generation)?;
            Ok(json!({"revision":store.write(&operation_id,expected_revision,&snapshot)?}))
        })
        .await;
    }
    page.with_live(|| tasks.begin(&task_id))?;
    let committing_task = task_id.clone();
    let progress = tasks.clone();
    let id = operation_id.clone();
    let result = run(state.inner().clone(), move |store| {
        crate::window_sync::writable(window.app_handle(), window.label())?;
        store.assert_generation(&expected_generation)?;
        if store.has_data()? {
            return Err(Error::new("revision_conflict"));
        }
        page.with_live(|| progress.committing(&committing_task))?;
        let revision = store.write(&id, expected_revision, &snapshot)?;
        crate::window_sync::changed(&window, &expected_generation, revision);
        Ok(json!({"revision":revision,"generation":expected_generation}))
    })
    .await;
    tasks.finish(&task_id, result.is_ok())?;
    result
}

#[tauri::command]
pub fn local_task(
    window: tauri::WebviewWindow,
    page_id: String,
    task_id: String,
    cancel: bool,
) -> Result<Value> {
    let page = page_resources::current(&window, &page_id)?;
    if cancel {
        page.tasks.cancel(&task_id)
    } else {
        page.tasks.get(&task_id)
    }
}
#[tauri::command]
pub async fn local_operation(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, LocalData>,
    operation_id: String,
    expected_generation: String,
    page_id: String,
) -> Result<Option<Value>> {
    let page = page_resources::current(&window, &page_id)?;
    let operation_id = page.operation_key(&operation_id)?;
    run(state.inner().clone(), move |store| {
        store.assert_generation(&expected_generation)?;
        Ok(store
            .operation(&operation_id)?
            .map(|revision| json!({"revision":revision})))
    })
    .await
}
#[tauri::command]
pub async fn local_checkpoint(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, LocalData>,
) -> Result<Value> {
    authorize(&window)?;
    run(state.inner().clone(), |store| {
        Ok(json!({"snapshotId":store.checkpoint_id()?}))
    })
    .await
}

#[tauri::command]
pub async fn local_migrate(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, LocalData>,
    page_id: String,
    snapshot: Value,
) -> Result<Value> {
    use tauri::Manager;
    authorize(&window)?;
    let page = crate::page_resources::current(&window, &page_id)?;
    let caller = window.clone();
    let (generation, revision) = run(state.inner().clone(), move |store| {
        page.with_live(|| {
            crate::window_sync::writable(caller.app_handle(), caller.label())?;
            let revision = store.migrate(&snapshot)?;
            Ok((store.generation()?, revision))
        })
    })
    .await?;
    crate::window_sync::changed(&window, &generation, revision);
    Ok(json!({"revision":revision,"generation":generation,"credentials":"pending"}))
}

#[tauri::command]
pub async fn local_replace(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, LocalData>,
    page_id: String,
    snapshot: Value,
    operation_id: String,
    expected_revision: i64,
    expected_generation: String,
) -> Result<Value> {
    authorize(&window)?;
    let page = crate::page_resources::current(&window, &page_id)?;
    let request = crate::window_restore::Replacement {
        source: crate::window_restore::Source::Backup(snapshot),
        generation: expected_generation,
        revision: expected_revision,
        operation: page.operation_key(&operation_id)?,
    };
    crate::window_restore::replace(&window, page, state.inner().clone(), request).await
}

#[tauri::command]
pub async fn local_file(
    window: tauri::WebviewWindow,
    page_id: String,
    request: FileRequest,
) -> Result<Value> {
    let page = page_resources::current(&window, &page_id)?;
    let _activity = if matches!(
        request,
        FileRequest::ChooseImport { .. } | FileRequest::ChooseExport { .. }
    ) {
        Some(page_resources::activity(&window, &page)?)
    } else {
        None
    };
    tauri::async_runtime::spawn_blocking(move || {
        // 对话框等待用户时不占用文件表；返回后重新核验页面仍然存在。
        let (path, purpose) = match request {
            FileRequest::ChooseImport { locale } => (
                rfd::FileDialog::new()
                    .set_parent(&window)
                    .set_title(locale.text(
                        "选择题库、文档或备份",
                        "Open a question bank, document, or backup",
                    ))
                    .pick_file(),
                FilePurpose::Import,
            ),
            FileRequest::ChooseExport {
                name,
                size_bytes,
                locale,
            } => {
                if name.is_empty()
                    || name.len() > 180
                    || name.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])
                {
                    return Err(Error::new("invalid_input"));
                }
                let destination = rfd::FileDialog::new()
                    .set_parent(&window)
                    .set_title(locale.text("保存导出文件", "Save exported file"))
                    .set_file_name(name)
                    .save_file();
                if let (Some(path), Some(size)) = (&destination, size_bytes) {
                    crate::files::check_export_space(path, size)?;
                }
                (destination, FilePurpose::Export)
            }
            FileRequest::Read { token, offset } => {
                return page.files(|files| Ok(json!(files.read(&token, offset)?)))
            }
            FileRequest::Append {
                token,
                offset,
                bytes,
            } => {
                return page.files(|files| {
                    files.append(&token, offset, &bytes)?;
                    Ok(Value::Null)
                })
            }
            FileRequest::Finish { token, size } => {
                return page.files(|files| {
                    files.finish(&token, size)?;
                    Ok(Value::Null)
                })
            }
            FileRequest::Release { token } => {
                return page.files(|files| {
                    files.release(&token)?;
                    Ok(Value::Null)
                })
            }
        };
        page.files(|files| match path {
            Some(path) => Ok(serde_json::to_value(files.authorize(&path, purpose)?)?),
            None => Ok(Value::Null),
        })
    })
    .await
    .map_err(|_| Error::new("storage_unavailable"))?
}

#[cfg(test)]
mod authorization_tests {
    use super::*;

    fn check(label: &str, source: &str) -> Result<()> {
        let registered = matches!(label, "main" | "quiz-registered");
        authorize_source(registered, &url::Url::parse(source).unwrap())
    }

    #[test]
    fn development_origins_require_debug_build() {
        for source in [
            "http://localhost:51736/",
            "http://127.0.0.1:51736/",
            "http://127.0.0.1:51736/index.html?test=1#dashboard",
        ] {
            assert_eq!(
                check("main", source).is_ok(),
                cfg!(debug_assertions),
                "{source}"
            );
        }
    }

    #[test]
    fn packaged_origins_remain_available() {
        for source in [
            "tauri://localhost/",
            "http://tauri.localhost/",
            "https://tauri.localhost/",
        ] {
            assert!(check("main", source).is_ok(), "{source}");
            assert!(check("quiz-registered", source).is_ok(), "{source}");
        }
    }

    #[test]
    fn other_windows_cannot_call_native_commands() {
        for label in ["", "secondary", "MAIN", "quiz-unregistered"] {
            for source in [
                "tauri://localhost/",
                "http://tauri.localhost/",
                "http://localhost:51736/",
                "http://127.0.0.1:51736/",
            ] {
                assert_eq!(
                    check(label, source).unwrap_err().code,
                    "permission_denied",
                    "{label}: {source}"
                );
            }
        }
    }

    #[test]
    fn unapproved_origins_are_denied() {
        for source in [
            "http://127.0.0.1/",
            "http://localhost/",
            "http://127.0.0.1:51737/",
            "http://localhost:51737/",
            "https://127.0.0.1:51736/",
            "https://localhost:51736/",
            "http://127.0.0.2:51736/",
            "http://[::1]:51736/",
            "http://192.168.1.2:51736/",
            "http://example.com:51736/",
            "http://localhost.example.com:51736/",
            "http://127.0.0.1.example.com:51736/",
            "http://tauri.localhost:51736/",
            "tauri://localhost:51736/",
            "tauri://127.0.0.1/",
            "file:///index.html",
            "data:text/html,test",
        ] {
            assert_eq!(
                check("main", source).unwrap_err().code,
                "permission_denied",
                "{source}"
            );
        }
    }
}

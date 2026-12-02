use crate::commands::{run, LocalData, Query};
use crate::error::{Error, Result};
use crate::harness::Harness;
use crate::page_resources::Page;
use crate::services::Services;
use crate::storage::{self, Store};
use crate::window_sync;
use serde_json::{json, Value};
use std::sync::Arc;
use tauri::{Manager, WebviewWindow};

#[derive(serde::Serialize)]
pub enum Source {
    Backup(Value),
    Checkpoint(String),
}

pub struct Replacement {
    pub source: Source,
    pub generation: String,
    pub revision: i64,
    pub operation: String,
}

impl Replacement {
    fn digest(&self) -> Result<String> {
        let bytes = serde_json::to_vec(&(&self.generation, self.revision, &self.source))?;
        Ok(format!("restore:{}", crate::media::digest(&bytes)))
    }
}

fn response((generation, revision): (String, i64)) -> Value {
    json!({"generation":generation,"revision":revision})
}

enum Preparation {
    Replay((String, i64)),
    Checkpointed {
        snapshot: Value,
        operation: String,
        digest: String,
    },
}

async fn invalidate(window: &WebviewWindow) -> Result<crate::harness::RestoreGuard> {
    let harness = window.state::<Arc<Harness>>().inner().clone();
    let execution = harness.clone();
    let guard = tauri::async_runtime::spawn_blocking(move || execution.begin_restore())
        .await
        .map_err(|_| Error::new("harness_unavailable"))??;
    harness.invalidate_codebuddy_for_restore().await?;
    window.state::<Arc<Services>>().invalidate()?;
    Ok(guard)
}

pub async fn replace(
    window: &WebviewWindow,
    page: Arc<Page>,
    data: LocalData,
    request: Replacement,
) -> Result<Value> {
    let (request, digest, receipt) = run(data.clone(), move |store| {
        let digest = request.digest()?;
        let receipt = store.confirm_replacement(&request.operation, &digest)?;
        Ok((request, digest, receipt))
    })
    .await?;
    if let Some(receipt) = receipt {
        return Ok(response(receipt));
    }
    let _windows = window_sync::begin(window).await?;
    let revision = request.revision;
    let generation = request.generation;
    let operation = request.operation;
    let prepared = run(data.clone(), move |store| {
        // 等待其他窗口确认时，先发的同一请求可能刚完成。
        if let Some(receipt) = store.confirm_replacement(&operation, &digest)? {
            return Ok(Preparation::Replay(receipt));
        }
        store.assert_generation(&generation)?;
        if revision != store.revision()? {
            return Err(Error::new("revision_conflict"));
        }
        let snapshot = match request.source {
            Source::Backup(snapshot) => snapshot,
            Source::Checkpoint(id) => store.snapshot_contents(&id)?,
        };
        storage::validate(&snapshot)?;
        store.checkpoint()?;
        Ok(Preparation::Checkpointed {
            snapshot,
            operation,
            digest,
        })
    })
    .await?;
    let (snapshot, operation, digest) = match prepared {
        Preparation::Checkpointed {
            snapshot,
            operation,
            digest,
        } => (snapshot, operation, digest),
        Preparation::Replay(receipt) => return Ok(response(receipt)),
    };
    page.with_live(|| Ok(()))?;
    let _services = invalidate(window).await?;
    let receipt = run(data, move |store| {
        page.with_live(|| {
            let revision =
                store.replace_after_checkpoint(&operation, revision, &snapshot, Some(digest))?;
            Ok((store.generation()?, revision))
        })
    })
    .await?;
    window_sync::changed(window, &receipt.0, receipt.1);
    Ok(response(receipt))
}

fn is_corrupt(error: &Error) -> bool {
    matches!(error.code, "corrupt_data" | "integrity_failed")
}

pub async fn recover(
    window: &WebviewWindow,
    page: Arc<Page>,
    data: LocalData,
    query: Query,
) -> Result<Value> {
    let _windows = window_sync::begin(window).await?;
    let preparation = data.clone();
    let query = tauri::async_runtime::spawn_blocking(move || {
        let mut current = preparation
            .0
            .lock()
            .map_err(|_| Error::new("storage_unavailable"))?;
        if current.is_none() {
            match Store::open(&preparation.1) {
                Ok(store) => *current = Some(store),
                Err(error) if is_corrupt(&error) => {}
                Err(error) => return Err(error),
            }
        }
        if let Some(store) = current.as_ref() {
            match store.read() {
                Ok(_) => return Err(Error::new("invalid_transition")),
                Err(error) if is_corrupt(&error) => {}
                Err(error) => return Err(error),
            }
        }
        current.take();
        match &query {
            Query::Recover { snapshot_id } => {
                Store::recovery_contents(&preparation.1, snapshot_id)?;
            }
            Query::RecoverImport { snapshot } => storage::validate(snapshot)?,
            _ => return Err(Error::new("invalid_input")),
        }
        Ok(query)
    })
    .await
    .map_err(|_| Error::new("storage_unavailable"))??;
    page.with_live(|| Ok(()))?;
    let _services = invalidate(window).await?;
    let receipt = tauri::async_runtime::spawn_blocking(move || {
        page.with_live(|| {
            let mut current = data
                .0
                .lock()
                .map_err(|_| Error::new("storage_unavailable"))?;
            match query {
                Query::Recover { snapshot_id } => Store::recover(&data.1, &snapshot_id)?,
                Query::RecoverImport { snapshot } => Store::recover_import(&data.1, &snapshot)?,
                _ => return Err(Error::new("invalid_input")),
            }
            let store = Store::open(&data.1)?;
            let version = (store.generation()?, store.revision()?);
            *current = Some(store);
            Ok(version)
        })
    })
    .await
    .map_err(|_| Error::new("storage_unavailable"))??;
    window_sync::changed(window, &receipt.0, receipt.1);
    Ok(json!({"recovered":true,"generation":receipt.0,"revision":receipt.1}))
}

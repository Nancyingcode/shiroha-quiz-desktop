use crate::{
    credentials::{Credentials, SecretInput},
    error::{Error, Result},
    network::{DavOperation, Network, OutboundPolicy, Response},
    page_resources::{self, Page},
    service_config::{Service, ServiceConfig},
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, Mutex},
};
use tokio::sync::watch;

// 服务上下文与主进程同寿命；请求结束移除取消句柄，秘密不进入 Tasks 的可序列化状态。
pub struct Services {
    root: std::path::PathBuf,
    vault: Mutex<Result<Credentials>>,
    coordination: Mutex<()>,
    network: Network,
    running: Mutex<HashMap<(String, String), watch::Sender<bool>>>,
    pending_owners: Mutex<HashMap<String, String>>,
}
impl Services {
    pub fn open(root: &Path) -> Result<Self> {
        let prepare = || -> Result<()> {
            crate::paths::reject_links(root)?;
            std::fs::create_dir_all(root)?;
            Ok(())
        };
        #[cfg(feature = "native-test")]
        let vault = prepare().and_then(|()| {
            Credentials::open(
                root,
                Arc::new(Mutex::new(crate::credentials::FakeProvider::default())),
            )
        });
        #[cfg(not(feature = "native-test"))]
        let vault =
            prepare().and_then(|()| Credentials::open(root, crate::credentials::WindowsProvider));
        let policy = if cfg!(feature = "native-test") {
            let file = root.join("network-mock-origin");
            crate::paths::reject_links(&file)?;
            if file.exists() {
                let text = std::fs::read_to_string(file)?;
                let origin =
                    url::Url::parse(text.trim()).map_err(|_| Error::new("network_denied"))?;
                if origin.scheme() != "http"
                    || !matches!(origin.host(),Some(url::Host::Ipv4(ip)) if ip.is_loopback())
                    || origin.port().is_none()
                    || origin.path() != "/"
                    || origin.query().is_some()
                    || origin.fragment().is_some()
                    || !origin.username().is_empty()
                    || origin.password().is_some()
                {
                    return Err(Error::new("network_denied"));
                }
                OutboundPolicy::MockOrigin(origin.origin().ascii_serialization())
            } else {
                OutboundPolicy::Deny
            }
        } else {
            OutboundPolicy::Configured
        };
        Ok(Self {
            root: root.to_owned(),
            vault: Mutex::new(vault),
            coordination: Mutex::new(()),
            network: Network::new(policy)?,
            running: Mutex::new(HashMap::new()),
            pending_owners: Mutex::default(),
        })
    }
    fn with_vault<T>(&self, action: impl FnOnce(&mut Credentials) -> Result<T>) -> Result<T> {
        let mut vault = self
            .vault
            .lock()
            .map_err(|_| Error::new("credential_unavailable"))?;
        let marker = self.root.join("credentials-revoked");
        crate::paths::reject_links(&marker)?;
        if marker.exists() {
            vault
                .as_mut()
                .map_err(|_| Error::new("credential_unavailable"))?
                .invalidate()?;
            std::fs::remove_file(&marker)?;
        }
        action(
            vault
                .as_mut()
                .map_err(|_| Error::new("credential_unavailable"))?,
        )
    }
    pub fn invalidate(&self) -> Result<()> {
        let _guard = self
            .coordination
            .lock()
            .map_err(|_| Error::new("network_unavailable"))?;
        self.cancel_all()?;
        // sidecar 损坏不能阻断题库修复；先持久记录撤销，服务修复前继续拒绝凭据访问。
        let marker = self.root.join("credentials-revoked");
        crate::paths::reject_links(&marker)?;
        {
            use std::io::Write;
            let mut file = std::fs::File::create(&marker)?;
            file.write_all(b"revoked")?;
            file.sync_all()?;
        }
        match self.with_vault(|_| Ok(())) {
            Ok(()) => Ok(()),
            Err(error) if error.code == "credential_unavailable" => Ok(()),
            Err(error) => Err(error),
        }
    }
    fn cancel_all(&self) -> Result<()> {
        for sender in self
            .running
            .lock()
            .map_err(|_| Error::new("network_unavailable"))?
            .values()
        {
            let _ = sender.send(true);
        }
        Ok(())
    }
    fn cancel_page(&self, owner: &str) -> Result<()> {
        let requests = self
            .running
            .lock()
            .map_err(|_| Error::new("network_unavailable"))?;
        for ((page, _), sender) in requests.iter() {
            if page == owner {
                let _ = sender.send(true);
            }
        }
        Ok(())
    }
    fn release_credential(&self, id: &str) -> Result<()> {
        self.pending_owners
            .lock()
            .map_err(|_| Error::new("credential_unavailable"))?
            .remove(id);
        Ok(())
    }
    pub(crate) fn retire_page(&self, page: &Page) -> Result<()> {
        self.cancel_page(page.id())?;
        self.pending_owners
            .lock()
            .map_err(|_| Error::new("credential_unavailable"))?
            .retain(|_, owner| owner != page.id());
        Ok(())
    }
    // 新窗口不能回滚仍在其他窗口提交的设置。进程中无所有者的旧日志按原回执恢复。
    pub(crate) async fn reconcile(
        self: &Arc<Self>,
        data: crate::commands::LocalData,
    ) -> Result<()> {
        if self.with_vault(|vault| Ok(vault.pending()?.is_empty()))? {
            return Ok(());
        }
        let service = self.clone();
        crate::commands::run(data, move |store| {
            let _guard = service
                .coordination
                .lock()
                .map_err(|_| Error::new("network_unavailable"))?;
            let owners = service
                .pending_owners
                .lock()
                .map_err(|_| Error::new("credential_unavailable"))?;
            service.with_vault(|vault| {
                for (id, phase) in vault.pending()? {
                    if owners.contains_key(&id) {
                        continue;
                    }
                    if phase == "committed"
                        || store.operation(&format!("credential-{id}"))?.is_some()
                    {
                        vault.commit(&id)?;
                    } else {
                        vault.rollback(&id)?;
                    }
                }
                Ok(())
            })
        })
        .await
    }
    // 在同一存储锁内核实配置回执，丢失写入回包也不会撤销已经生效的凭据。
    async fn settle(
        self: &Arc<Self>,
        data: crate::commands::LocalData,
        page: Arc<Page>,
        id: String,
        commit: bool,
    ) -> Result<Value> {
        page.require_credential(&id)?;
        let services = self.clone();
        crate::commands::run(data, move |store| {
            page.with_live(|| {
                let stored = store.operation(&format!("credential-{id}"))?.is_some();
                if stored != commit {
                    return Err(Error::new(if stored {
                        "credential_committed"
                    } else {
                        "configuration_not_committed"
                    }));
                }
                services.with_vault(|vault| {
                    if commit {
                        vault.commit(&id)
                    } else {
                        vault.rollback(&id)
                    }
                })?;
                services.release_credential(&id)?;
                Ok(if commit {
                    json!({"state":"committed"})
                } else {
                    Value::Null
                })
            })
        })
        .await
    }
    pub(crate) fn busy_for(&self, page: &Page) -> Result<bool> {
        Ok(self
            .running
            .lock()
            .map_err(|_| Error::new("network_unavailable"))?
            .keys()
            .any(|(owner, _)| owner == page.id())
            || self
                .pending_owners
                .lock()
                .map_err(|_| Error::new("credential_unavailable"))?
                .values()
                .any(|owner| owner == page.id()))
    }
    pub fn busy(&self) -> bool {
        self.running
            .lock()
            .map(|requests| !requests.is_empty())
            .unwrap_or(true)
    }
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum CredentialCommand {
    Status {
        config: ServiceConfig,
    },
    Stage {
        config: ServiceConfig,
        input: SecretInput,
        remember: bool,
    },
    Migrate {
        config: ServiceConfig,
        secret: String,
        remember: bool,
    },
    Commit {
        id: String,
    },
    Rollback {
        id: String,
    },
    Invalidate,
    Reconcile,
    CancelAll,
    Cancel {
        request_id: String,
    },
}
fn name(service: Service) -> &'static str {
    match service {
        Service::Ai => "ai",
        Service::Webdav => "webdav",
    }
}

#[tauri::command]
pub async fn service_credential(
    page_id: String,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<Services>>,
    data: tauri::State<'_, crate::commands::LocalData>,
    harness: tauri::State<'_, Arc<crate::harness::Harness>>,
    request: CredentialCommand,
) -> Result<Value> {
    let page = page_resources::current(&window, &page_id)?;
    let _activity = if matches!(
        request,
        CredentialCommand::Stage { .. } | CredentialCommand::Migrate { .. }
    ) {
        Some(page_resources::activity(&window, &page)?)
    } else {
        None
    };
    if let CredentialCommand::Migrate {
        config, remember, ..
    } = &request
    {
        let submitted = config.normalize()?.binding();
        let service = config.service;
        let remember = *remember;
        crate::commands::run(data.inner().clone(), move |store| {
            if !store.has_legacy_migration()? {
                return Err(Error::new("migration_required"));
            }
            let snapshot = store
                .summary()?
                .ok_or_else(|| Error::new("migration_required"))?;
            let current = match service {
                Service::Ai => &snapshot["settings"]["aiImportV99"],
                Service::Webdav => &snapshot["serviceConfigurations"]["webdav"],
            };
            let remember_field = if service == Service::Ai {
                "rememberKey"
            } else {
                "rememberPassword"
            };
            if current[remember_field].as_bool().unwrap_or(false) != remember {
                return Err(Error::new("binding_required"));
            }
            let current = ServiceConfig {
                service,
                endpoint: current["endpoint"].as_str().unwrap_or("").into(),
                username: current["username"].as_str().unwrap_or("").into(),
                remote_dir: if service == Service::Webdav {
                    current["remoteDir"]
                        .as_str()
                        .unwrap_or("ShirohaQuiz/Web")
                        .into()
                } else {
                    String::new()
                },
            };
            if current.normalize()?.binding() != submitted {
                return Err(Error::new("binding_required"));
            }
            Ok(())
        })
        .await?;
    }
    match request {
        CredentialCommand::CancelAll => {
            state.cancel_page(page.id())?;
            Ok(Value::Null)
        }
        CredentialCommand::Reconcile => {
            state.reconcile(data.inner().clone()).await?;
            Ok(Value::Null)
        }
        CredentialCommand::Cancel { request_id } => {
            let requests = state
                .running
                .lock()
                .map_err(|_| Error::new("network_unavailable"))?;
            let accepted = requests
                .get(&(page.id().into(), request_id))
                .is_some_and(|sender| sender.send(true).is_ok());
            Ok(json!({"accepted":accepted}))
        }
        CredentialCommand::Invalidate => {
            let _coordination = crate::window_sync::begin(&window).await?;
            page.with_live(|| Ok(()))?;
            let execution = harness.inner().clone();
            let services = state.inner().clone();
            // 覆盖导入通过现有凭据失效入口撤销授权；界面在整个数据事务期间保持冻结。
            let restore = tauri::async_runtime::spawn_blocking(move || execution.begin_restore())
                .await
                .map_err(|_| Error::new("harness_unavailable"))??;
            harness.invalidate_codebuddy_for_restore().await?;
            tauri::async_runtime::spawn_blocking(move || {
                let _restore = restore;
                services.invalidate()
            })
            .await
            .map_err(|_| Error::new("harness_unavailable"))??;
            Ok(Value::Null)
        }
        CredentialCommand::Stage {
            config,
            input,
            remember,
        } => {
            let config = config.normalize()?;
            let id = page.with_live(|| {
                let _guard = state
                    .coordination
                    .lock()
                    .map_err(|_| Error::new("network_unavailable"))?;
                state.cancel_all()?;
                let id = state.with_vault(|vault| {
                    vault.stage(name(config.service), &config.binding(), input, remember)
                })?;
                state
                    .pending_owners
                    .lock()
                    .map_err(|_| Error::new("credential_unavailable"))?
                    .insert(id.clone(), page.id().into());
                page.claim_credential(&id)?;
                Ok(id)
            })?;
            Ok(json!({"id":id}))
        }
        CredentialCommand::Migrate {
            config,
            secret,
            remember,
        } => {
            let config = config.normalize()?;
            state.with_vault(|vault| {
                vault.migrate(name(config.service), &config.binding(), secret, remember)
            })?;
            Ok(json!({"allowCleanup":true}))
        }
        CredentialCommand::Status { config } => {
            let config = config.normalize()?;
            let status =
                state.with_vault(|vault| vault.status(name(config.service), &config.binding()))?;
            Ok(json!({"state":status}))
        }
        CredentialCommand::Commit { id } => {
            state.settle(data.inner().clone(), page, id, true).await
        }
        CredentialCommand::Rollback { id } => {
            state.settle(data.inner().clone(), page, id, false).await
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum NetworkCommand {
    Ai { payload: Value },
    Webdav { operation: DavOperation },
}

#[tauri::command]
pub async fn service_request(
    page_id: String,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<Services>>,
    request_id: String,
    config: ServiceConfig,
    secret: Option<String>,
    request: NetworkCommand,
) -> Result<Response> {
    let page = page_resources::current(&window, &page_id)?;
    let _activity = page_resources::activity(&window, &page)?;
    if request_id.is_empty() || request_id.len() > 128 {
        return Err(Error::new("invalid_input"));
    }
    let config = config.normalize()?;
    let request_key = (page.id().to_owned(), request_id);
    let (secret, mut cancellation) = page.with_live(|| {
        let _guard = state
            .coordination
            .lock()
            .map_err(|_| Error::new("network_unavailable"))?;
        let secret = match secret {
            Some(value) => {
                if value.len() > 2560 || value.contains(['\r', '\n', '\0']) {
                    return Err(Error::new("invalid_input"));
                }
                value
            }
            None => {
                state.with_vault(|vault| vault.secret(name(config.service), &config.binding()))?
            }
        };
        let (sender, cancellation) = watch::channel(false);
        {
            let mut requests = state
                .running
                .lock()
                .map_err(|_| Error::new("network_unavailable"))?;
            if requests.contains_key(&request_key) {
                return Err(Error::new("duplicate_operation"));
            }
            requests.insert(request_key.clone(), sender);
        }
        Ok((secret, cancellation))
    })?;
    let uploading = matches!(
        &request,
        NetworkCommand::Webdav {
            operation: DavOperation::Upload { .. }
        }
    );
    let execute = async {
        match request {
            NetworkCommand::Ai { payload } => state.network.ai(&config, &secret, payload).await,
            NetworkCommand::Webdav { operation } => {
                state.network.webdav(&config, &secret, operation).await
            }
        }
    };
    let result = tokio::select! {biased;_=cancellation.changed()=>Err(Error::new(if uploading{"result_unknown"}else{"cancelled"})),result=execute=>result};
    state
        .running
        .lock()
        .map_err(|_| Error::new("network_unavailable"))?
        .remove(&request_key);
    if *cancellation.borrow() {
        Err(Error::new(if uploading {
            "result_unknown"
        } else {
            "cancelled"
        }))
    } else {
        result
    }
}

#[cfg(test)]
mod page_tests {
    use super::*;

    #[test]
    fn cancelling_and_retiring_pages_preserves_other_network_requests_and_staged_credentials() {
        let pages = crate::page_resources::Pages::default();
        let a = pages.for_window("one").unwrap();
        let b = pages.for_window("two").unwrap();
        let root =
            std::env::temp_dir().join(format!("shiroha-network-pages-{}", uuid::Uuid::new_v4()));
        let service = Services::open(&root).unwrap();
        let (send_a, recv_a) = watch::channel(false);
        let (send_b, recv_b) = watch::channel(false);
        {
            let mut requests = service.running.lock().unwrap();
            requests.insert((a.id().into(), "same-request".into()), send_a);
            requests.insert((b.id().into(), "same-request".into()), send_b);
        }
        service
            .pending_owners
            .lock()
            .unwrap()
            .insert("staged".into(), a.id().into());
        service.retire_page(&b).unwrap();
        assert!(!*recv_a.borrow());
        assert!(*recv_b.borrow());
        assert_eq!(service.pending_owners.lock().unwrap()["staged"], a.id());
        service.retire_page(&a).unwrap();
        assert!(*recv_a.borrow());
        assert!(service.pending_owners.lock().unwrap().is_empty());
        drop(service);
        for file in std::fs::read_dir(&root).unwrap() {
            std::fs::remove_file(file.unwrap().path()).unwrap();
        }
        std::fs::remove_dir(root).unwrap();
    }
}

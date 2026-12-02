#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use shiroha_quiz_desktop::commands::{self, LocalData};
use std::sync::{Arc, Mutex};
use tauri::Manager;

fn main() {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--codebuddy-worker")) {
        #[cfg(all(windows, not(feature = "native-test")))]
        if std::env::args_os().count() == 2
            && shiroha_quiz_desktop::harness_codebuddy::run_worker().is_ok()
        {
            return;
        }
        std::process::exit(1);
    }
    tauri::Builder::default()
        .setup(|app| {
            #[cfg(feature = "native-test")]
            let root = {
                let value = std::env::var_os("SHIROHA_TEST_ROOT").ok_or("缺少隔离测试目录")?;
                shiroha_quiz_desktop::paths::test_root(
                    std::path::Path::new(&value),
                    &std::env::temp_dir(),
                )?
            };
            #[cfg(not(feature = "native-test"))]
            let root = {
                if std::env::var_os("SHIROHA_TEST_ROOT").is_some() {
                    return Err("正式构建不接受测试目录覆盖".into());
                }
                app.path()
                    .app_local_data_dir()?
                    .join(if cfg!(debug_assertions) {
                        "development"
                    } else {
                        "local-data"
                    })
            };
            #[cfg(windows)]
            let host = match tauri::async_runtime::block_on(
                shiroha_quiz_desktop::window_host::elect(&root),
            ) {
                Ok(Some(host)) => host,
                Ok(None) => std::process::exit(0),
                Err(error) => {
                    startup_error(&error.to_string());
                    std::process::exit(1);
                }
            };
            let store = match shiroha_quiz_desktop::storage::Store::open(&root) {
                Ok(store) => Some(store),
                Err(error) if error.code == "storage_in_use" => {
                    startup_error("另一个版本正在使用本地数据，请正常退出原版本后重试。");
                    std::process::exit(1);
                }
                // 完整性等错误由已有恢复界面处理，保留原件供导出或副本修复。
                Err(_) => None,
            };
            app.manage(shiroha_quiz_desktop::page_resources::Pages::default());
            app.manage(shiroha_quiz_desktop::window_state::Windows::default());
            app.manage(shiroha_quiz_desktop::window_sync::Coordination::default());
            app.manage(LocalData(Arc::new(Mutex::new(store)), root.clone()));
            app.manage(Arc::new(
                shiroha_quiz_desktop::services::Services::open(&root)
                    .map_err(|error| std::io::Error::other(error.code))?,
            ));
            let codebuddy_login =
                shiroha_quiz_desktop::harness_codebuddy_login::Login::open_cli(&root);
            app.manage(codebuddy_login.clone());
            app.manage(Arc::new(
                shiroha_quiz_desktop::harness::Harness::open_with_codebuddy(&root, codebuddy_login),
            ));
            shiroha_quiz_desktop::window_state::create(app.handle(), &root)?;
            #[cfg(windows)]
            host.start(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::local_initialize,
            commands::local_read,
            commands::local_write,
            commands::local_operation,
            commands::local_checkpoint,
            commands::local_migrate,
            commands::local_replace,
            commands::local_file,
            commands::local_task,
            commands::local_query,
            commands::local_commit,
            commands::local_page,
            shiroha_quiz_desktop::window_state::window_action,
            shiroha_quiz_desktop::window_sync::window_coordination,
            shiroha_quiz_desktop::services::service_credential,
            shiroha_quiz_desktop::services::service_request,
            shiroha_quiz_desktop::harness::harness_control,
            shiroha_quiz_desktop::harness::harness_execute,
            shiroha_quiz_desktop::harness_codebuddy_login::codebuddy_control
        ])
        .build(tauri::generate_context!())
        .expect("Unable to start Shiroha Quiz")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested {
                code: None, api, ..
            } = event
            {
                if !app
                    .state::<shiroha_quiz_desktop::window_state::Windows>()
                    .begin_exit()
                {
                    api.prevent_exit();
                }
            }
        });
}

fn startup_error(message: &str) {
    rfd::MessageDialog::new()
        .set_title("Shiroha Quiz")
        .set_description(message)
        .set_level(rfd::MessageLevel::Warning)
        .show();
}

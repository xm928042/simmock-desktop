#![forbid(unsafe_code)]

pub mod commands;
pub mod error;
pub mod host_runtime;
pub mod keyring;
pub mod load_worker;
pub mod runtime_db;
pub mod tray;
pub mod watcher;
pub mod workspace_store;

use error::DesktopHostError;
use keyring::KeyringVault;
use tauri::{Manager, WindowEvent};
use tray::TrayState;

pub fn run() {
    let tray_state = TrayState::new();

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.set_focus();
            }
        }))
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        .manage(tray_state.clone())
        .on_window_event(move |window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let tray = window.state::<TrayState>();
                if tray.should_minimize_to_tray() {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let tray = handle.state::<TrayState>().inner().clone();
            let _ = tray.build_tray(&handle);

            let data_dir = handle.path().app_data_dir().map_err(|err| {
                Box::new(DesktopHostError::io(
                    "无法解析应用私有数据目录",
                    "Failed to resolve application private data directory",
                    err,
                )) as Box<dyn std::error::Error>
            })?;
            let keyring_vault = KeyringVault::with_data_dir(data_dir);
            app.manage(keyring_vault);

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_platform_info,
            commands::set_window_theme_bg,
            commands::open_logs_dir,
            commands::set_secret,
            commands::delete_secret,
            commands::list_secret_keys,
            commands::has_secret,
            commands::pick_folder,
            commands::pick_file,
            commands::save_file,
            commands::update_tray_services,
            commands::set_close_behavior,
        ])
        .run(tauri::generate_context!())
        .expect("error while running SimMock Desktop");
}

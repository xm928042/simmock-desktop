pub mod commands;
pub mod keyring;
pub mod sidecar;
pub mod tray;

use keyring::KeyringVault;
use sidecar::SidecarManager;
use tauri::{Manager, WindowEvent};
use tray::TrayState;

pub fn run() {
    let sidecar_mgr = SidecarManager::default();
    let keyring_vault = KeyringVault::default();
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
        .manage(sidecar_mgr.clone())
        .manage(keyring_vault.clone())
        .manage(tray_state.clone())
        .on_window_event(move |window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let tray = window.state::<TrayState>();
                if tray.should_minimize_to_tray() {
                    api.prevent_close();
                    let _ = window.hide();
                } else {
                    window.state::<SidecarManager>().shutdown();
                }
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let sidecar = handle.state::<SidecarManager>().inner().clone();
            let tray = handle.state::<TrayState>().inner().clone();
            let _ = tray.build_tray(&handle);

            let data_dir = handle
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("simmock-desktop"));
            let resource_bin = handle
                .path()
                .resource_dir()
                .ok()
                .map(|dir| dir.join("binaries").join("simmock-sidecar"))
                .filter(|p| p.exists());

            tauri::async_runtime::spawn(async move {
                let _ = sidecar.start(&data_dir, resource_bin).await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_sidecar_connection,
            commands::get_platform_info,
            commands::set_window_theme_bg,
            commands::open_logs_dir,
            commands::set_secret,
            commands::delete_secret,
            commands::list_secret_keys,
            commands::pick_folder,
            commands::pick_file,
            commands::save_file,
            commands::update_tray_services,
            commands::set_close_behavior,
        ])
        .run(tauri::generate_context!())
        .expect("error while running SimMock Desktop");
}

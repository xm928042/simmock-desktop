pub mod commands;
pub mod keyring;
pub mod sidecar;
pub mod tray;

use keyring::KeyringVault;
use sidecar::SidecarManager;
use std::path::PathBuf;
use tauri::{Manager, WindowEvent};
use tray::TrayState;

pub fn sidecar_binary_filename() -> &'static str {
    if cfg!(target_os = "windows") {
        "simmock-sidecar.exe"
    } else {
        "simmock-sidecar"
    }
}

pub fn resolve_sidecar_binary(
    exe_dir: Option<PathBuf>,
    resource_dir: Option<PathBuf>,
) -> Option<PathBuf> {
    let fname = sidecar_binary_filename();
    if let Some(dir) = exe_dir {
        let adjacent = dir.join(fname);
        if adjacent.exists() {
            return Some(adjacent);
        }
    }
    if let Some(res) = resource_dir {
        let nested = res.join("binaries").join(fname);
        if nested.exists() {
            return Some(nested);
        }
    }
    None
}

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

            #[cfg(debug_assertions)]
            if let (Ok(port_str), Ok(token)) = (
                std::env::var("SIMMOCK_DEV_SIDECAR_PORT"),
                std::env::var("SIMMOCK_DEV_SIDECAR_TOKEN"),
            ) {
                if let Ok(port) = port_str.parse::<u16>() {
                    if port > 0 && !token.trim().is_empty() {
                        let dev_data_dir = std::env::var("SIMMOCK_DATA_DIR")
                            .ok()
                            .filter(|s| !s.trim().is_empty())
                            .map(PathBuf::from)
                            .unwrap_or(data_dir);
                        sidecar.attach_dev_external(port, token, dev_data_dir);
                        return Ok(());
                    }
                }
            }

            let exe_dir = std::env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(|d| d.to_path_buf()));
            let resource_bin = resolve_sidecar_binary(exe_dir, handle.path().resource_dir().ok());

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_exe_adjacent_sidecar_binary_first() {
        let tmp = std::env::temp_dir().join(format!("simmock-res-{}", std::process::id()));
        let exe_dir = tmp.join("MacOS");
        let _ = std::fs::create_dir_all(&exe_dir);
        let bin = exe_dir.join(sidecar_binary_filename());
        std::fs::write(&bin, b"stub").expect("write stub");

        let found = resolve_sidecar_binary(Some(exe_dir.clone()), Some(tmp.join("Resources")));
        assert_eq!(found, Some(bin));
        let _ = std::fs::remove_dir_all(&tmp);
    }
}

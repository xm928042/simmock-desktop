use crate::keyring::KeyringVault;
use crate::sidecar::{SidecarConnection, SidecarManager};
use crate::tray::{TrayServiceSummary, TrayState};
use serde::{Deserialize, Serialize};
use tauri::window::Color;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::{DialogExt, FilePath};
use tauri_plugin_opener::OpenerExt;

#[derive(Debug, Clone, Serialize)]
pub struct PlatformInfo {
    pub os: String,
    pub keyring_fallback_active: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FileFilterArg {
    pub name: String,
    pub extensions: Vec<String>,
}

pub fn current_os_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

pub fn theme_background_rgb(theme: &str) -> (u8, u8, u8) {
    if theme == "dark" {
        (23, 24, 27) // #17181b
    } else {
        (248, 250, 252) // #f8fafc
    }
}

#[tauri::command]
pub fn get_sidecar_connection(sidecar: State<'_, SidecarManager>) -> SidecarConnection {
    sidecar.snapshot()
}

#[tauri::command]
pub fn get_platform_info(vault: State<'_, KeyringVault>) -> PlatformInfo {
    PlatformInfo {
        os: current_os_name().to_string(),
        keyring_fallback_active: vault.is_fallback_active(),
    }
}

#[tauri::command]
pub fn set_window_theme_bg(app: AppHandle, theme: String) -> Result<(), String> {
    let (r, g, b) = theme_background_rgb(&theme);
    if let Some(win) = app.get_webview_window("main") {
        win.set_background_color(Some(Color(r, g, b, 255)))
            .map_err(|e| format!("set_background_color failed: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub fn open_logs_dir(app: AppHandle, sidecar: State<'_, SidecarManager>) -> Result<(), String> {
    let logs = sidecar.logs_dir();
    std::fs::create_dir_all(&logs).map_err(|e| format!("create logs dir failed: {e}"))?;
    let path_str = logs.to_string_lossy().to_string();
    app.opener()
        .open_path(path_str, None::<&str>)
        .map_err(|e| format!("open_path failed: {e}"))
}

#[tauri::command]
pub async fn set_secret(
    sidecar: State<'_, SidecarManager>,
    vault: State<'_, KeyringVault>,
    scope: String,
    key: String,
    value: String,
) -> Result<bool, String> {
    let stored = vault.set_secret(&scope, &key, &value);
    let conn = sidecar.snapshot();
    vault.sync_to_sidecar(conn.port, &conn.token).await;
    Ok(stored)
}

#[tauri::command]
pub async fn delete_secret(
    sidecar: State<'_, SidecarManager>,
    vault: State<'_, KeyringVault>,
    scope: String,
    key: String,
) -> Result<(), String> {
    vault.delete_secret(&scope, &key);
    let conn = sidecar.snapshot();
    vault.sync_to_sidecar(conn.port, &conn.token).await;
    Ok(())
}

#[tauri::command]
pub fn list_secret_keys(vault: State<'_, KeyringVault>, scope: String) -> Vec<String> {
    vault.list_secret_keys(&scope)
}

fn dialog_path_to_string(p: FilePath) -> String {
    let fallback = p.to_string();
    p.into_path()
        .map(|pb| pb.to_string_lossy().into_owned())
        .unwrap_or(fallback)
}

#[tauri::command]
pub async fn pick_folder(app: AppHandle) -> Result<Option<String>, String> {
    let picked = app.dialog().file().blocking_pick_folder();
    Ok(picked.map(dialog_path_to_string))
}

#[tauri::command]
pub async fn pick_file(
    app: AppHandle,
    filters: Option<Vec<FileFilterArg>>,
) -> Result<Option<String>, String> {
    let mut builder = app.dialog().file();
    if let Some(list) = filters {
        for f in list {
            let ext_refs: Vec<&str> = f.extensions.iter().map(String::as_str).collect();
            builder = builder.add_filter(f.name, &ext_refs);
        }
    }
    let picked = builder.blocking_pick_file();
    Ok(picked.map(dialog_path_to_string))
}

#[tauri::command]
pub async fn save_file(
    app: AppHandle,
    default_name: Option<String>,
) -> Result<Option<String>, String> {
    let mut builder = app.dialog().file();
    if let Some(name) = default_name {
        builder = builder.set_file_name(name);
    }
    let picked = builder.blocking_save_file();
    Ok(picked.map(dialog_path_to_string))
}

#[tauri::command]
pub fn update_tray_services(
    tray: State<'_, TrayState>,
    services: Vec<TrayServiceSummary>,
) -> Result<(), String> {
    tray.replace_services(services);
    Ok(())
}

#[tauri::command]
pub fn set_close_behavior(tray: State<'_, TrayState>, minimize_to_tray: bool) -> Result<(), String> {
    tray.set_minimize_to_tray(minimize_to_tray);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn theme_colors_match_master_spec() {
        assert_eq!(theme_background_rgb("light"), (248, 250, 252)); // #f8fafc
        assert_eq!(theme_background_rgb("dark"), (23, 24, 27)); // #17181b
    }
}

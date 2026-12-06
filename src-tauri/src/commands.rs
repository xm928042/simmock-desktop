use crate::error::DesktopHostError;
use crate::keyring::KeyringVault;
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
pub fn get_platform_info(vault: State<'_, KeyringVault>) -> Result<PlatformInfo, DesktopHostError> {
    Ok(PlatformInfo {
        os: current_os_name().to_string(),
        keyring_fallback_active: vault.is_fallback_active(),
    })
}

#[tauri::command]
pub fn set_window_theme_bg(app: AppHandle, theme: String) -> Result<(), DesktopHostError> {
    let (r, g, b) = theme_background_rgb(&theme);
    if let Some(win) = app.get_webview_window("main") {
        win.set_background_color(Some(Color(r, g, b, 255)))
            .map_err(|e| {
                DesktopHostError::internal(
                    format!("设置窗口背景色失败：{e}"),
                    format!("Failed to set window background color: {e}"),
                )
            })?;
    }
    Ok(())
}

#[tauri::command]
pub fn open_logs_dir(app: AppHandle) -> Result<(), DesktopHostError> {
    let data_dir = app.path().app_data_dir().map_err(|e| {
        DesktopHostError::io(
            "无法解析应用私有数据目录",
            "Failed to resolve application private data directory",
            e,
        )
    })?;
    let logs = data_dir.join("logs");
    std::fs::create_dir_all(&logs).map_err(|e| {
        DesktopHostError::io(
            "创建日志目录失败",
            "Failed to create logs directory",
            e,
        )
    })?;
    let path_str = logs.to_string_lossy().to_string();
    app.opener().open_path(path_str, None::<&str>).map_err(|e| {
        DesktopHostError::io("打开日志目录失败", "Failed to open logs directory", e)
    })
}

#[tauri::command]
pub async fn set_secret(
    vault: State<'_, KeyringVault>,
    scope: String,
    key: String,
    value: String,
) -> Result<bool, DesktopHostError> {
    let vault = vault.inner().clone();
    tokio::task::spawn_blocking(move || vault.set_secret(&scope, &key, &value))
        .await
        .map_err(|err| {
            DesktopHostError::internal(
                format!("保存系统凭据任务异常中断：{err}"),
                format!("Blocking credential save task failed: {err}"),
            )
        })?
}

#[tauri::command]
pub async fn delete_secret(
    vault: State<'_, KeyringVault>,
    scope: String,
    key: String,
) -> Result<(), DesktopHostError> {
    let vault = vault.inner().clone();
    tokio::task::spawn_blocking(move || vault.delete_secret(&scope, &key))
        .await
        .map_err(|err| {
            DesktopHostError::internal(
                format!("删除系统凭据任务异常中断：{err}"),
                format!("Blocking credential delete task failed: {err}"),
            )
        })?
}

#[tauri::command]
pub fn list_secret_keys(
    vault: State<'_, KeyringVault>,
    scope: String,
) -> Result<Vec<String>, DesktopHostError> {
    Ok(vault.list_secret_keys(&scope))
}

#[tauri::command]
pub fn has_secret(
    vault: State<'_, KeyringVault>,
    scope: String,
    key: String,
) -> Result<bool, DesktopHostError> {
    Ok(vault.has_secret(&scope, &key))
}

fn dialog_path_to_string(p: FilePath) -> String {
    let fallback = p.to_string();
    p.into_path()
        .map(|pb| pb.to_string_lossy().into_owned())
        .unwrap_or(fallback)
}

#[tauri::command]
pub async fn pick_folder(app: AppHandle) -> Result<Option<String>, DesktopHostError> {
    let picked = app.dialog().file().blocking_pick_folder();
    Ok(picked.map(dialog_path_to_string))
}

#[tauri::command]
pub async fn pick_file(
    app: AppHandle,
    filters: Option<Vec<FileFilterArg>>,
) -> Result<Option<String>, DesktopHostError> {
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
) -> Result<Option<String>, DesktopHostError> {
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
) -> Result<(), DesktopHostError> {
    tray.replace_services(services);
    Ok(())
}

#[tauri::command]
pub fn set_close_behavior(
    tray: State<'_, TrayState>,
    minimize_to_tray: bool,
) -> Result<(), DesktopHostError> {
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

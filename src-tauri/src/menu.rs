use serde::Serialize;
use tauri::{AppHandle, Emitter};

#[cfg(target_os = "macos")]
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};

/// Event name emitted to frontend listeners when a native desktop menu bar item is triggered.
pub const EVENT_MENU_ACTION: &str = "desktop:menu-action";

/// Payload emitted alongside [`EVENT_MENU_ACTION`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MenuActionPayload {
    /// Semantic action identifier mapped from the clicked menu item ID.
    pub action: String,
}

/// Maps a native menu item identifier (`menu:*`) to its frontend action key.
#[must_use]
pub fn map_menu_id_to_action(id: &str) -> Option<&'static str> {
    match id {
        "menu:settings" => Some("settings"),
        "menu:new_request" => Some("new_request"),
        "menu:open_folder" => Some("open_folder"),
        "menu:import_export" => Some("import_export"),
        "menu:command_palette" => Some("command_palette"),
        "menu:toggle_sidebar" => Some("toggle_sidebar"),
        "menu:toggle_traffic" => Some("toggle_traffic"),
        "menu:toggle_mock" => Some("toggle_mock"),
        _ => None,
    }
}

/// Installs the native macOS application menu bar and wires `menu:*` events to the webview.
#[cfg(target_os = "macos")]
pub fn install_app_menu(app: &AppHandle) -> Result<(), String> {
    let about_item = PredefinedMenuItem::about(app, None, None)
        .map_err(|err| format!("menu about build failed: {err}"))?;
    let settings_item = MenuItemBuilder::with_id("menu:settings", "Settings…")
        .accelerator("CmdOrCtrl+,")
        .build(app)
        .map_err(|err| format!("menu settings build failed: {err}"))?;
    let hide_item = PredefinedMenuItem::hide(app, None)
        .map_err(|err| format!("menu hide build failed: {err}"))?;
    let hide_others_item = PredefinedMenuItem::hide_others(app, None)
        .map_err(|err| format!("menu hide_others build failed: {err}"))?;
    let show_all_item = PredefinedMenuItem::show_all(app, None)
        .map_err(|err| format!("menu show_all build failed: {err}"))?;
    let quit_item = MenuItemBuilder::with_id("menu:quit", "Quit SimMock")
        .accelerator("CmdOrCtrl+Q")
        .build(app)
        .map_err(|err| format!("menu quit build failed: {err}"))?;

    let app_submenu = SubmenuBuilder::new(app, "SimMock")
        .item(&about_item)
        .separator()
        .item(&settings_item)
        .separator()
        .item(&hide_item)
        .item(&hide_others_item)
        .item(&show_all_item)
        .separator()
        .item(&quit_item)
        .build()
        .map_err(|err| format!("app submenu build failed: {err}"))?;

    let new_request_item = MenuItemBuilder::with_id("menu:new_request", "New Request")
        .accelerator("CmdOrCtrl+N")
        .build(app)
        .map_err(|err| format!("menu new_request build failed: {err}"))?;
    let open_folder_item = MenuItemBuilder::with_id("menu:open_folder", "Open Workspace Folder…")
        .accelerator("CmdOrCtrl+O")
        .build(app)
        .map_err(|err| format!("menu open_folder build failed: {err}"))?;
    let import_export_item = MenuItemBuilder::with_id("menu:import_export", "Import / Export…")
        .build(app)
        .map_err(|err| format!("menu import_export build failed: {err}"))?;

    let file_submenu = SubmenuBuilder::new(app, "File")
        .item(&new_request_item)
        .item(&open_folder_item)
        .separator()
        .item(&import_export_item)
        .build()
        .map_err(|err| format!("file submenu build failed: {err}"))?;

    let undo_item = PredefinedMenuItem::undo(app, None)
        .map_err(|err| format!("menu undo build failed: {err}"))?;
    let redo_item = PredefinedMenuItem::redo(app, None)
        .map_err(|err| format!("menu redo build failed: {err}"))?;
    let cut_item = PredefinedMenuItem::cut(app, None)
        .map_err(|err| format!("menu cut build failed: {err}"))?;
    let copy_item = PredefinedMenuItem::copy(app, None)
        .map_err(|err| format!("menu copy build failed: {err}"))?;
    let paste_item = PredefinedMenuItem::paste(app, None)
        .map_err(|err| format!("menu paste build failed: {err}"))?;
    let select_all_item = PredefinedMenuItem::select_all(app, None)
        .map_err(|err| format!("menu select_all build failed: {err}"))?;

    let edit_submenu = SubmenuBuilder::new(app, "Edit")
        .item(&undo_item)
        .item(&redo_item)
        .separator()
        .item(&cut_item)
        .item(&copy_item)
        .item(&paste_item)
        .separator()
        .item(&select_all_item)
        .build()
        .map_err(|err| format!("edit submenu build failed: {err}"))?;

    let command_palette_item =
        MenuItemBuilder::with_id("menu:command_palette", "Command Palette…")
            .accelerator("CmdOrCtrl+K")
            .build(app)
            .map_err(|err| format!("menu command_palette build failed: {err}"))?;
    let toggle_sidebar_item = MenuItemBuilder::with_id("menu:toggle_sidebar", "Toggle Sidebar")
        .accelerator("CmdOrCtrl+\\")
        .build(app)
        .map_err(|err| format!("menu toggle_sidebar build failed: {err}"))?;
    let toggle_traffic_item =
        MenuItemBuilder::with_id("menu:toggle_traffic", "Toggle Live Traffic Drawer")
            .accelerator("CmdOrCtrl+J")
            .build(app)
            .map_err(|err| format!("menu toggle_traffic build failed: {err}"))?;

    let view_submenu = SubmenuBuilder::new(app, "View")
        .item(&command_palette_item)
        .separator()
        .item(&toggle_sidebar_item)
        .item(&toggle_traffic_item)
        .build()
        .map_err(|err| format!("view submenu build failed: {err}"))?;

    let toggle_mock_item = MenuItemBuilder::with_id("menu:toggle_mock", "Start / Stop Mock Server")
        .build(app)
        .map_err(|err| format!("menu toggle_mock build failed: {err}"))?;

    let mock_submenu = SubmenuBuilder::new(app, "Mock")
        .item(&toggle_mock_item)
        .build()
        .map_err(|err| format!("mock submenu build failed: {err}"))?;

    let minimize_item = PredefinedMenuItem::minimize(app, None)
        .map_err(|err| format!("menu minimize build failed: {err}"))?;
    let maximize_item = PredefinedMenuItem::maximize(app, None)
        .map_err(|err| format!("menu maximize build failed: {err}"))?;
    let close_window_item = PredefinedMenuItem::close_window(app, None)
        .map_err(|err| format!("menu close_window build failed: {err}"))?;

    let window_submenu = SubmenuBuilder::new(app, "Window")
        .item(&minimize_item)
        .item(&maximize_item)
        .separator()
        .item(&close_window_item)
        .build()
        .map_err(|err| format!("window submenu build failed: {err}"))?;

    let menu = MenuBuilder::new(app)
        .items(&[
            &app_submenu,
            &file_submenu,
            &edit_submenu,
            &view_submenu,
            &mock_submenu,
            &window_submenu,
        ])
        .build()
        .map_err(|err| format!("app menu build failed: {err}"))?;

    app.set_menu(menu)
        .map_err(|err| format!("app set_menu failed: {err}"))?;

    app.on_menu_event(|app_handle, event| {
        let id = event.id().as_ref();
        if id == "menu:quit" {
            crate::request_graceful_exit(app_handle.clone());
            return;
        }
        if let Some(action) = map_menu_id_to_action(id) {
            let _ = app_handle.emit(
                EVENT_MENU_ACTION,
                MenuActionPayload {
                    action: action.to_string(),
                },
            );
        }
    });

    Ok(())
}

/// No-op on non-macOS platforms where the native window keeps system chrome.
#[cfg(not(target_os = "macos"))]
pub fn install_app_menu(_app: &AppHandle) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_all_known_menu_ids_and_ignores_tray_ids() {
        assert_eq!(map_menu_id_to_action("menu:settings"), Some("settings"));
        assert_eq!(
            map_menu_id_to_action("menu:new_request"),
            Some("new_request")
        );
        assert_eq!(
            map_menu_id_to_action("menu:open_folder"),
            Some("open_folder")
        );
        assert_eq!(
            map_menu_id_to_action("menu:import_export"),
            Some("import_export")
        );
        assert_eq!(
            map_menu_id_to_action("menu:command_palette"),
            Some("command_palette")
        );
        assert_eq!(
            map_menu_id_to_action("menu:toggle_sidebar"),
            Some("toggle_sidebar")
        );
        assert_eq!(
            map_menu_id_to_action("menu:toggle_traffic"),
            Some("toggle_traffic")
        );
        assert_eq!(
            map_menu_id_to_action("menu:toggle_mock"),
            Some("toggle_mock")
        );
        // Tray and unknown IDs must not emit frontend menu actions.
        assert_eq!(map_menu_id_to_action("show_main"), None);
        assert_eq!(map_menu_id_to_action("quit_app"), None);
        assert_eq!(map_menu_id_to_action("menu:quit"), None);
        assert_eq!(map_menu_id_to_action("unknown"), None);
    }
}

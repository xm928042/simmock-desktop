use serde::Serialize;
#[cfg(target_os = "macos")]
use tauri::menu::{
    AboutMetadataBuilder, CheckMenuItemBuilder, MenuBuilder, MenuItemBuilder, PredefinedMenuItem,
    SubmenuBuilder,
};
use tauri::AppHandle;
#[cfg(target_os = "macos")]
use tauri::Emitter;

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
        "menu:capture_open_module" => Some("capture_open_module"),
        "menu:capture_toggle_proxy" => Some("capture_toggle_proxy"),
        "menu:capture_toggle_system_proxy" => Some("capture_toggle_system_proxy"),
        "menu:capture_toggle_recording" => Some("capture_toggle_recording"),
        "menu:capture_toggle_breakpoints" => Some("capture_toggle_breakpoints"),
        "menu:capture_resume_all" => Some("capture_resume_all"),
        "menu:capture_clear" => Some("capture_clear"),
        "menu:capture_cert_guide" => Some("capture_cert_guide"),
        "menu:capture_settings" => Some("capture_settings"),
        _ => None,
    }
}

/// Supported desktop native UI locales for menus and system tray.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum UiLocale {
    #[default]
    ZhCn,
    EnUs,
}

impl UiLocale {
    /// Parses a BCP-47-like locale string, defaulting to Simplified Chinese.
    #[must_use]
    pub fn parse(raw: &str) -> Self {
        let normalized = raw.trim().to_ascii_lowercase();
        if normalized == "en" || normalized.starts_with("en-") || normalized.starts_with("en_") {
            Self::EnUs
        } else {
            Self::ZhCn
        }
    }
}

/// Live capture proxy summary projected into the native desktop menu bar.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct CaptureMenuState {
    pub running: bool,
    pub port: u16,
    pub system_proxy_enabled: bool,
    pub recording_paused: bool,
    pub breakpoints_enabled: bool,
    pub pending_count: usize,
}

/// Localized labels for the native desktop application menu bar.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AppMenuLabels {
    pub about: &'static str,
    pub settings: &'static str,
    pub hide: &'static str,
    pub hide_others: &'static str,
    pub show_all: &'static str,
    pub quit: &'static str,
    pub file_menu: &'static str,
    pub new_request: &'static str,
    pub open_folder: &'static str,
    pub import_export: &'static str,
    pub edit_menu: &'static str,
    pub undo: &'static str,
    pub redo: &'static str,
    pub cut: &'static str,
    pub copy: &'static str,
    pub paste: &'static str,
    pub select_all: &'static str,
    pub view_menu: &'static str,
    pub command_palette: &'static str,
    pub toggle_sidebar: &'static str,
    pub toggle_traffic: &'static str,
    pub mock_menu: &'static str,
    pub toggle_mock: &'static str,
    pub capture_menu: &'static str,
    pub capture_open_module: &'static str,
    pub capture_toggle_proxy: &'static str,
    pub capture_toggle_system_proxy: &'static str,
    pub capture_toggle_recording: &'static str,
    pub capture_toggle_breakpoints: &'static str,
    pub capture_resume_all: &'static str,
    pub capture_clear: &'static str,
    pub capture_cert_guide: &'static str,
    pub capture_settings: &'static str,
    pub window_menu: &'static str,
    pub minimize: &'static str,
    pub maximize: &'static str,
    pub maximize_window: &'static str,
    pub close_window: &'static str,
    pub help_menu: &'static str,
}

/// Returns the native desktop menu labels for the requested locale.
#[must_use]
pub const fn app_menu_labels(locale: UiLocale) -> AppMenuLabels {
    match locale {
        UiLocale::ZhCn => AppMenuLabels {
            about: "关于 SimMock",
            settings: "设置…",
            hide: "隐藏 SimMock",
            hide_others: "隐藏其他",
            show_all: "全部显示",
            quit: "退出 SimMock",
            file_menu: "文件",
            new_request: "新建请求",
            open_folder: "打开工作区目录…",
            import_export: "导入 / 导出…",
            edit_menu: "编辑",
            undo: "撤销",
            redo: "重做",
            cut: "剪切",
            copy: "拷贝",
            paste: "粘贴",
            select_all: "全选",
            view_menu: "视图",
            command_palette: "命令面板…",
            toggle_sidebar: "切换侧边栏",
            toggle_traffic: "切换实时流量抽屉",
            mock_menu: "Mock",
            toggle_mock: "启动 / 停止 Mock 服务",
            capture_menu: "抓包",
            capture_open_module: "打开接口抓包",
            capture_toggle_proxy: "启动 / 停止抓包代理",
            capture_toggle_system_proxy: "接管系统代理",
            capture_toggle_recording: "暂停录制",
            capture_toggle_breakpoints: "启用拦截断点",
            capture_resume_all: "全部放行挂起请求",
            capture_clear: "清空抓包列表",
            capture_cert_guide: "HTTPS 根证书指引…",
            capture_settings: "代理抓包设置…",
            window_menu: "窗口",
            minimize: "最小化",
            maximize: "缩放",
            maximize_window: "最大化",
            close_window: "关闭窗口",
            help_menu: "帮助",
        },
        UiLocale::EnUs => AppMenuLabels {
            about: "About SimMock",
            settings: "Settings…",
            hide: "Hide SimMock",
            hide_others: "Hide Others",
            show_all: "Show All",
            quit: "Quit SimMock",
            file_menu: "File",
            new_request: "New Request",
            open_folder: "Open Workspace Folder…",
            import_export: "Import / Export…",
            edit_menu: "Edit",
            undo: "Undo",
            redo: "Redo",
            cut: "Cut",
            copy: "Copy",
            paste: "Paste",
            select_all: "Select All",
            view_menu: "View",
            command_palette: "Command Palette…",
            toggle_sidebar: "Toggle Sidebar",
            toggle_traffic: "Toggle Live Traffic Drawer",
            mock_menu: "Mock",
            toggle_mock: "Start / Stop Mock Server",
            capture_menu: "Capture",
            capture_open_module: "Open Traffic Capture",
            capture_toggle_proxy: "Start / Stop Capture Proxy",
            capture_toggle_system_proxy: "System Proxy",
            capture_toggle_recording: "Pause Recording",
            capture_toggle_breakpoints: "Enable Breakpoints",
            capture_resume_all: "Resume All Intercepted",
            capture_clear: "Clear Captured Traffic",
            capture_cert_guide: "HTTPS Root CA Guide…",
            capture_settings: "Capture Settings…",
            window_menu: "Window",
            minimize: "Minimize",
            maximize: "Zoom",
            maximize_window: "Maximize",
            close_window: "Close Window",
            help_menu: "Help",
        },
    }
}

/// Rebuilds and applies the native desktop application menu bar with default capture state.
pub fn apply_app_menu(app: &AppHandle, locale: UiLocale) -> Result<(), String> {
    apply_app_menu_with_capture(app, locale, CaptureMenuState::default())
}

/// Rebuilds and applies the native desktop application menu bar reflecting live capture state.
///
/// Only macOS uses the native system menu bar; Windows and Linux render the integrated
/// frameless custom menu bar directly in the frontend window chrome.
#[cfg(target_os = "macos")]
pub fn apply_app_menu_with_capture(
    app: &AppHandle,
    locale: UiLocale,
    capture: CaptureMenuState,
) -> Result<(), String> {
    let labels = app_menu_labels(locale);
    let about_metadata = AboutMetadataBuilder::new()
        .name(Some("SimMock"))
        .version(Some(env!("CARGO_PKG_VERSION")))
        .build();
    let about_item = PredefinedMenuItem::about(app, Some(labels.about), Some(about_metadata))
        .map_err(|err| format!("menu about build failed: {err}"))?;
    let settings_item = MenuItemBuilder::with_id("menu:settings", labels.settings)
        .accelerator("CmdOrCtrl+,")
        .build(app)
        .map_err(|err| format!("menu settings build failed: {err}"))?;
    let quit_item = MenuItemBuilder::with_id("menu:quit", labels.quit)
        .accelerator("CmdOrCtrl+Q")
        .build(app)
        .map_err(|err| format!("menu quit build failed: {err}"))?;

    let new_request_item = MenuItemBuilder::with_id("menu:new_request", labels.new_request)
        .accelerator("CmdOrCtrl+N")
        .build(app)
        .map_err(|err| format!("menu new_request build failed: {err}"))?;
    let open_folder_item = MenuItemBuilder::with_id("menu:open_folder", labels.open_folder)
        .accelerator("CmdOrCtrl+O")
        .build(app)
        .map_err(|err| format!("menu open_folder build failed: {err}"))?;
    let import_export_item = MenuItemBuilder::with_id("menu:import_export", labels.import_export)
        .build(app)
        .map_err(|err| format!("menu import_export build failed: {err}"))?;

    let cut_item = PredefinedMenuItem::cut(app, Some(labels.cut))
        .map_err(|err| format!("menu cut build failed: {err}"))?;
    let copy_item = PredefinedMenuItem::copy(app, Some(labels.copy))
        .map_err(|err| format!("menu copy build failed: {err}"))?;
    let paste_item = PredefinedMenuItem::paste(app, Some(labels.paste))
        .map_err(|err| format!("menu paste build failed: {err}"))?;
    let select_all_item = PredefinedMenuItem::select_all(app, Some(labels.select_all))
        .map_err(|err| format!("menu select_all build failed: {err}"))?;

    let command_palette_item =
        MenuItemBuilder::with_id("menu:command_palette", labels.command_palette)
            .accelerator("CmdOrCtrl+K")
            .build(app)
            .map_err(|err| format!("menu command_palette build failed: {err}"))?;
    let toggle_sidebar_item =
        MenuItemBuilder::with_id("menu:toggle_sidebar", labels.toggle_sidebar)
            .accelerator("CmdOrCtrl+\\")
            .build(app)
            .map_err(|err| format!("menu toggle_sidebar build failed: {err}"))?;
    let toggle_traffic_item =
        MenuItemBuilder::with_id("menu:toggle_traffic", labels.toggle_traffic)
            .accelerator("CmdOrCtrl+J")
            .build(app)
            .map_err(|err| format!("menu toggle_traffic build failed: {err}"))?;

    let view_submenu = SubmenuBuilder::new(app, labels.view_menu)
        .item(&command_palette_item)
        .separator()
        .item(&toggle_sidebar_item)
        .item(&toggle_traffic_item)
        .build()
        .map_err(|err| format!("view submenu build failed: {err}"))?;

    let toggle_mock_item = MenuItemBuilder::with_id("menu:toggle_mock", labels.toggle_mock)
        .build(app)
        .map_err(|err| format!("menu toggle_mock build failed: {err}"))?;

    let mock_submenu = SubmenuBuilder::new(app, labels.mock_menu)
        .item(&toggle_mock_item)
        .build()
        .map_err(|err| format!("mock submenu build failed: {err}"))?;

    let capture_open_item =
        MenuItemBuilder::with_id("menu:capture_open_module", labels.capture_open_module)
            .accelerator("CmdOrCtrl+Shift+C")
            .build(app)
            .map_err(|err| format!("menu capture_open build failed: {err}"))?;
    let capture_toggle_proxy_item =
        CheckMenuItemBuilder::with_id("menu:capture_toggle_proxy", labels.capture_toggle_proxy)
            .checked(capture.running)
            .accelerator("CmdOrCtrl+Shift+P")
            .build(app)
            .map_err(|err| format!("menu capture_toggle_proxy build failed: {err}"))?;
    let capture_sys_proxy_item = CheckMenuItemBuilder::with_id(
        "menu:capture_toggle_system_proxy",
        labels.capture_toggle_system_proxy,
    )
    .checked(capture.system_proxy_enabled)
    .accelerator("CmdOrCtrl+Shift+Y")
    .build(app)
    .map_err(|err| format!("menu capture_sys_proxy build failed: {err}"))?;
    let capture_recording_item =
        CheckMenuItemBuilder::with_id("menu:capture_toggle_recording", labels.capture_toggle_recording)
            .checked(capture.recording_paused)
            .build(app)
            .map_err(|err| format!("menu capture_recording build failed: {err}"))?;
    let capture_bp_item = CheckMenuItemBuilder::with_id(
        "menu:capture_toggle_breakpoints",
        labels.capture_toggle_breakpoints,
    )
    .checked(capture.breakpoints_enabled)
    .accelerator("CmdOrCtrl+Shift+B")
    .build(app)
    .map_err(|err| format!("menu capture_bp build failed: {err}"))?;
    let capture_resume_item =
        MenuItemBuilder::with_id("menu:capture_resume_all", labels.capture_resume_all)
            .enabled(capture.pending_count > 0)
            .build(app)
            .map_err(|err| format!("menu capture_resume_all build failed: {err}"))?;
    let capture_clear_item = MenuItemBuilder::with_id("menu:capture_clear", labels.capture_clear)
        .build(app)
        .map_err(|err| format!("menu capture_clear build failed: {err}"))?;
    let capture_cert_item =
        MenuItemBuilder::with_id("menu:capture_cert_guide", labels.capture_cert_guide)
            .build(app)
            .map_err(|err| format!("menu capture_cert_guide build failed: {err}"))?;
    let capture_settings_item =
        MenuItemBuilder::with_id("menu:capture_settings", labels.capture_settings)
            .build(app)
            .map_err(|err| format!("menu capture_settings build failed: {err}"))?;

    let capture_submenu = SubmenuBuilder::new(app, labels.capture_menu)
        .item(&capture_open_item)
        .separator()
        .item(&capture_toggle_proxy_item)
        .item(&capture_sys_proxy_item)
        .item(&capture_recording_item)
        .separator()
        .item(&capture_bp_item)
        .item(&capture_resume_item)
        .separator()
        .item(&capture_clear_item)
        .item(&capture_cert_item)
        .item(&capture_settings_item)
        .build()
        .map_err(|err| format!("capture submenu build failed: {err}"))?;

    let menu = {
        let hide_item = PredefinedMenuItem::hide(app, Some(labels.hide))
            .map_err(|err| format!("menu hide build failed: {err}"))?;
        let hide_others_item = PredefinedMenuItem::hide_others(app, Some(labels.hide_others))
            .map_err(|err| format!("menu hide_others build failed: {err}"))?;
        let show_all_item = PredefinedMenuItem::show_all(app, Some(labels.show_all))
            .map_err(|err| format!("menu show_all build failed: {err}"))?;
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

        let file_submenu = SubmenuBuilder::new(app, labels.file_menu)
            .item(&new_request_item)
            .item(&open_folder_item)
            .separator()
            .item(&import_export_item)
            .build()
            .map_err(|err| format!("file submenu build failed: {err}"))?;

        let undo_item = PredefinedMenuItem::undo(app, Some(labels.undo))
            .map_err(|err| format!("menu undo build failed: {err}"))?;
        let redo_item = PredefinedMenuItem::redo(app, Some(labels.redo))
            .map_err(|err| format!("menu redo build failed: {err}"))?;
        let edit_submenu = SubmenuBuilder::new(app, labels.edit_menu)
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

        let minimize_item = PredefinedMenuItem::minimize(app, Some(labels.minimize))
            .map_err(|err| format!("menu minimize build failed: {err}"))?;
        let maximize_item = PredefinedMenuItem::maximize(app, Some(labels.maximize))
            .map_err(|err| format!("menu maximize build failed: {err}"))?;
        let close_window_item = PredefinedMenuItem::close_window(app, Some(labels.close_window))
            .map_err(|err| format!("menu close_window build failed: {err}"))?;
        let window_submenu = SubmenuBuilder::new(app, labels.window_menu)
            .item(&minimize_item)
            .item(&maximize_item)
            .separator()
            .item(&close_window_item)
            .build()
            .map_err(|err| format!("window submenu build failed: {err}"))?;

        MenuBuilder::new(app)
            .items(&[
                &app_submenu,
                &file_submenu,
                &edit_submenu,
                &view_submenu,
                &mock_submenu,
                &capture_submenu,
                &window_submenu,
            ])
            .build()
            .map_err(|err| format!("app menu build failed: {err}"))?
    };

    app.set_menu(menu)
        .map_err(|err| format!("app set_menu failed: {err}"))?;

    Ok(())
}

/// No-op on Windows and Linux where the integrated custom window menu bar is used.
#[cfg(not(target_os = "macos"))]
pub fn apply_app_menu_with_capture(
    _app: &AppHandle,
    _locale: UiLocale,
    _capture: CaptureMenuState,
) -> Result<(), String> {
    Ok(())
}

/// Installs the native desktop application menu bar and wires `menu:*` events to the webview.
#[cfg(target_os = "macos")]
pub fn install_app_menu(app: &AppHandle) -> Result<(), String> {
    apply_app_menu(app, UiLocale::default())?;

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

/// No-op on Windows and Linux where the integrated custom window menu bar is used.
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
        assert_eq!(
            map_menu_id_to_action("menu:capture_open_module"),
            Some("capture_open_module")
        );
        assert_eq!(
            map_menu_id_to_action("menu:capture_toggle_proxy"),
            Some("capture_toggle_proxy")
        );
        assert_eq!(
            map_menu_id_to_action("menu:capture_toggle_system_proxy"),
            Some("capture_toggle_system_proxy")
        );
        assert_eq!(
            map_menu_id_to_action("menu:capture_toggle_breakpoints"),
            Some("capture_toggle_breakpoints")
        );
        assert_eq!(
            map_menu_id_to_action("menu:capture_settings"),
            Some("capture_settings")
        );
        // Tray and unknown IDs must not emit frontend menu actions.
        assert_eq!(map_menu_id_to_action("show_main"), None);
        assert_eq!(map_menu_id_to_action("quit_app"), None);
        assert_eq!(map_menu_id_to_action("menu:quit"), None);
        assert_eq!(map_menu_id_to_action("unknown"), None);
    }

    #[test]
    fn parses_ui_locales_and_returns_localized_labels() {
        assert_eq!(UiLocale::parse("zh-CN"), UiLocale::ZhCn);
        assert_eq!(UiLocale::parse(""), UiLocale::ZhCn);
        assert_eq!(UiLocale::parse("en-US"), UiLocale::EnUs);
        assert_eq!(UiLocale::parse("en"), UiLocale::EnUs);
        assert_eq!(UiLocale::parse("EN_US"), UiLocale::EnUs);

        let zh = app_menu_labels(UiLocale::ZhCn);
        assert_eq!(zh.settings, "设置…");
        assert_eq!(zh.file_menu, "文件");
        assert_eq!(zh.edit_menu, "编辑");
        assert_eq!(zh.view_menu, "视图");
        assert_eq!(zh.window_menu, "窗口");
        assert_eq!(zh.maximize_window, "最大化");
        assert_eq!(zh.help_menu, "帮助");
        assert_eq!(zh.quit, "退出 SimMock");

        let en = app_menu_labels(UiLocale::EnUs);
        assert_eq!(en.settings, "Settings…");
        assert_eq!(en.file_menu, "File");
        assert_eq!(en.edit_menu, "Edit");
        assert_eq!(en.view_menu, "View");
        assert_eq!(en.window_menu, "Window");
        assert_eq!(en.maximize_window, "Maximize");
        assert_eq!(en.help_menu, "Help");
        assert_eq!(en.quit, "Quit SimMock");
    }
}

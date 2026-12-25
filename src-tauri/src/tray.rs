use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::menu::{CheckMenuItemBuilder, Menu, MenuBuilder, MenuItemBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager};

use crate::capture::manager::CaptureManager;
use crate::host_runtime::MockServerStatus;
use crate::menu::{MenuActionPayload, UiLocale, EVENT_MENU_ACTION};

/// Identifier used to register and update the primary desktop tray icon.
pub const MAIN_TRAY_ID: &str = "main_tray";

/// Running mock service summary synchronized into the desktop system tray.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrayServiceSummary {
    /// Owning workspace identifier (`workspace_id`).
    pub id: String,
    /// Human-readable workspace/project display name.
    pub name: String,
    /// Bound local TCP port.
    pub port: u16,
    /// Whether the mock service is currently serving traffic.
    pub running: bool,
    /// Monotonic count of handled traffic events since start.
    pub request_count: u64,
}

impl From<&MockServerStatus> for TrayServiceSummary {
    fn from(status: &MockServerStatus) -> Self {
        Self {
            id: status.workspace_id.clone(),
            name: status.name.clone(),
            port: status.port,
            running: status.running,
            request_count: status.request_count,
        }
    }
}

/// Live capture proxy summary synchronized into the desktop system tray menu and tooltip.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct TrayCaptureSummary {
    pub running: bool,
    pub port: u16,
    pub system_proxy_enabled: bool,
    pub breakpoints_enabled: bool,
    pub pending_count: usize,
    pub has_stale_proxy: bool,
}

/// Localized labels for the system tray context menu.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TrayMenuLabels {
    pub show_main: &'static str,
    pub capture_toggle_proxy: &'static str,
    pub capture_sys_proxy: &'static str,
    pub capture_restore_stale: &'static str,
    pub capture_toggle_breakpoints: &'static str,
    pub capture_resume_all: &'static str,
    pub capture_settings: &'static str,
    pub quit_app: &'static str,
}

/// Returns the system tray context menu labels for the requested locale.
#[must_use]
pub const fn tray_menu_labels(locale: UiLocale) -> TrayMenuLabels {
    match locale {
        UiLocale::ZhCn => TrayMenuLabels {
            show_main: "显示 SimMock",
            capture_toggle_proxy: "启动 / 停止抓包代理",
            capture_sys_proxy: "接管系统代理",
            capture_restore_stale: "恢复上次未还原的系统代理",
            capture_toggle_breakpoints: "启用拦截断点",
            capture_resume_all: "全部放行挂起请求",
            capture_settings: "打开抓包设置…",
            quit_app: "退出",
        },
        UiLocale::EnUs => TrayMenuLabels {
            show_main: "Show SimMock",
            capture_toggle_proxy: "Start / Stop Capture Proxy",
            capture_sys_proxy: "System Proxy",
            capture_restore_stale: "Restore Leftover System Proxy",
            capture_toggle_breakpoints: "Enable Breakpoints",
            capture_resume_all: "Resume All Intercepted",
            capture_settings: "Capture Settings…",
            quit_app: "Quit",
        },
    }
}

fn format_capture_status_line(capture: TrayCaptureSummary, locale: UiLocale) -> String {
    let port_display = if capture.port > 0 { capture.port } else { 8888 };
    match locale {
        UiLocale::ZhCn => {
            if capture.running {
                if capture.pending_count > 0 {
                    format!("抓包代理：运行中 (:{port_display}) · {} 个挂起", capture.pending_count)
                } else {
                    format!("抓包代理：运行中 (:{port_display})")
                }
            } else {
                format!("抓包代理：已停止 (:{port_display})")
            }
        }
        UiLocale::EnUs => {
            if capture.running {
                if capture.pending_count > 0 {
                    format!("Capture: Running (:{port_display}) · {} held", capture.pending_count)
                } else {
                    format!("Capture: Running (:{port_display})")
                }
            } else {
                format!("Capture: Stopped (:{port_display})")
            }
        }
    }
}

/// Formats the desktop system tray tooltip text for the specified locale.
#[must_use]
pub fn format_tray_tooltip_for_locale(services: &[TrayServiceSummary], locale: UiLocale) -> String {
    let running_count = services.iter().filter(|svc| svc.running).count();
    if running_count == 0 {
        "SimMock".to_string()
    } else {
        match locale {
            UiLocale::ZhCn => format!("SimMock — {running_count} 个 Mock 服务运行中"),
            UiLocale::EnUs => format!("SimMock — {running_count} mock service(s) running"),
        }
    }
}

/// Formats the desktop system tray tooltip text from current service summaries.
#[must_use]
pub fn format_tray_tooltip(services: &[TrayServiceSummary]) -> String {
    format_tray_tooltip_for_locale(services, UiLocale::EnUs)
}

fn build_tray_menu(
    app: &AppHandle,
    locale: UiLocale,
    capture: TrayCaptureSummary,
) -> Result<Menu<tauri::Wry>, String> {
    let labels = tray_menu_labels(locale);
    let show_item = MenuItemBuilder::with_id("show_main", labels.show_main)
        .build(app)
        .map_err(|e| format!("menu show build failed: {e}"))?;
    let status_line = MenuItemBuilder::with_id(
        "tray:capture_status",
        format_capture_status_line(capture, locale),
    )
    .enabled(false)
    .build(app)
    .map_err(|e| format!("menu capture_status build failed: {e}"))?;
    let toggle_proxy =
        CheckMenuItemBuilder::with_id("tray:capture_toggle_proxy", labels.capture_toggle_proxy)
            .checked(capture.running)
            .build(app)
            .map_err(|e| format!("menu capture_toggle_proxy build failed: {e}"))?;
    let sys_proxy_label = if capture.has_stale_proxy {
        labels.capture_restore_stale
    } else {
        labels.capture_sys_proxy
    };
    let toggle_sys_proxy =
        CheckMenuItemBuilder::with_id("tray:capture_toggle_system_proxy", sys_proxy_label)
            .checked(capture.system_proxy_enabled)
            .build(app)
            .map_err(|e| format!("menu capture_sys_proxy build failed: {e}"))?;
    let toggle_bp = CheckMenuItemBuilder::with_id(
        "tray:capture_toggle_breakpoints",
        labels.capture_toggle_breakpoints,
    )
    .checked(capture.breakpoints_enabled)
    .build(app)
    .map_err(|e| format!("menu capture_bp build failed: {e}"))?;
    let resume_all =
        MenuItemBuilder::with_id("tray:capture_resume_all", labels.capture_resume_all)
            .enabled(capture.pending_count > 0)
            .build(app)
            .map_err(|e| format!("menu capture_resume_all build failed: {e}"))?;
    let capture_settings =
        MenuItemBuilder::with_id("tray:capture_settings", labels.capture_settings)
            .build(app)
            .map_err(|e| format!("menu capture_settings build failed: {e}"))?;
    let quit_item = MenuItemBuilder::with_id("quit_app", labels.quit_app)
        .build(app)
        .map_err(|e| format!("menu quit build failed: {e}"))?;

    MenuBuilder::new(app)
        .item(&show_item)
        .separator()
        .item(&status_line)
        .item(&toggle_proxy)
        .item(&toggle_sys_proxy)
        .item(&toggle_bp)
        .item(&resume_all)
        .item(&capture_settings)
        .separator()
        .item(&quit_item)
        .build()
        .map_err(|e| format!("menu build failed: {e}"))
}

/// Shared tray configuration and active mock/capture snapshot state.
#[derive(Clone, Default)]
pub struct TrayState {
    pub minimize_to_tray: Arc<AtomicBool>,
    services: Arc<Mutex<Vec<TrayServiceSummary>>>,
    capture: Arc<Mutex<TrayCaptureSummary>>,
    last_tooltip: Arc<Mutex<String>>,
    locale: Arc<Mutex<UiLocale>>,
}

impl TrayState {
    #[must_use]
    pub fn new() -> Self {
        Self {
            minimize_to_tray: Arc::new(AtomicBool::new(true)),
            services: Arc::new(Mutex::new(Vec::new())),
            capture: Arc::new(Mutex::new(TrayCaptureSummary::default())),
            last_tooltip: Arc::new(Mutex::new("SimMock".to_string())),
            locale: Arc::new(Mutex::new(UiLocale::ZhCn)),
        }
    }

    #[must_use]
    pub fn current_locale(&self) -> UiLocale {
        self.locale.lock().map(|guard| *guard).unwrap_or_default()
    }

    #[must_use]
    pub fn capture_snapshot(&self) -> TrayCaptureSummary {
        self.capture
            .lock()
            .map(|guard| *guard)
            .unwrap_or_default()
    }

    /// Updates the tray capture summary and rebuilds the tray menu only when the summary changes.
    pub fn sync_capture_status(&self, app: Option<&AppHandle>, summary: TrayCaptureSummary) {
        let changed = match self.capture.lock() {
            Ok(mut guard) => {
                if *guard == summary {
                    false
                } else {
                    *guard = summary;
                    true
                }
            }
            Err(_) => true,
        };
        if !changed {
            return;
        }
        if let Some(app_handle) = app {
            if let Some(tray_icon) = app_handle.tray_by_id(MAIN_TRAY_ID) {
                if let Ok(menu) = build_tray_menu(app_handle, self.current_locale(), summary) {
                    let _ = tray_icon.set_menu(Some(menu));
                }
            }
        }
    }

    /// Updates the tray menu and tooltip locale.
    pub fn set_locale(&self, app: Option<&AppHandle>, locale: UiLocale) -> Result<(), String> {
        if let Ok(mut guard) = self.locale.lock() {
            *guard = locale;
        }
        let tooltip = format_tray_tooltip_for_locale(&self.services_snapshot(), locale);
        self.apply_tooltip_if_changed(app, tooltip);
        if let Some(app_handle) = app {
            if let Some(tray_icon) = app_handle.tray_by_id(MAIN_TRAY_ID) {
                let menu = build_tray_menu(app_handle, locale, self.capture_snapshot())?;
                tray_icon
                    .set_menu(Some(menu))
                    .map_err(|e| format!("tray set_menu failed: {e}"))?;
            }
        }
        Ok(())
    }

    #[must_use]
    pub fn should_minimize_to_tray(&self) -> bool {
        self.minimize_to_tray.load(Ordering::Relaxed)
    }

    pub fn set_minimize_to_tray(&self, val: bool) {
        self.minimize_to_tray.store(val, Ordering::Relaxed);
    }

    pub fn replace_services(&self, list: Vec<TrayServiceSummary>) {
        if let Ok(mut guard) = self.services.lock() {
            *guard = list;
        }
    }

    /// Replaces the in-memory service list and refreshes the system tray tooltip when changed.
    pub fn replace_services_and_update_tooltip(
        &self,
        app: Option<&AppHandle>,
        list: Vec<TrayServiceSummary>,
    ) {
        let tooltip = format_tray_tooltip_for_locale(&list, self.current_locale());
        self.replace_services(list);
        self.apply_tooltip_if_changed(app, tooltip);
    }

    /// Returns a cloned snapshot of the currently tracked tray service summaries.
    #[must_use]
    pub fn services_snapshot(&self) -> Vec<TrayServiceSummary> {
        self.services
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    /// Synchronizes tray service summaries from live [`MockServerStatus`] entries and dynamically
    /// updates the `"main_tray"` tooltip when an [`AppHandle`] is available.
    pub fn sync_from_mock_statuses(&self, app: Option<&AppHandle>, statuses: &[MockServerStatus]) {
        let summaries: Vec<TrayServiceSummary> =
            statuses.iter().map(TrayServiceSummary::from).collect();
        self.replace_services_and_update_tooltip(app, summaries);
    }

    fn apply_tooltip_if_changed(&self, app: Option<&AppHandle>, tooltip: String) {
        let changed = self
            .last_tooltip
            .lock()
            .map(|mut prev| {
                if *prev == tooltip {
                    false
                } else {
                    *prev = tooltip.clone();
                    true
                }
            })
            .unwrap_or(true);

        if changed {
            if let Some(app_handle) = app {
                if let Some(tray_icon) = app_handle.tray_by_id(MAIN_TRAY_ID) {
                    let _ = tray_icon.set_tooltip(Some(tooltip));
                }
            }
        }
    }

    pub fn build_tray(&self, app: &AppHandle) -> Result<(), String> {
        let menu = build_tray_menu(app, self.current_locale(), self.capture_snapshot())?;

        let mut builder = TrayIconBuilder::with_id(MAIN_TRAY_ID)
            .tooltip("SimMock")
            .menu(&menu)
            .on_menu_event(|app_handle, event| {
                let id = event.id().as_ref();
                match id {
                    "show_main" => {
                        if let Some(win) = app_handle.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                    "tray:capture_settings" => {
                        if let Some(win) = app_handle.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                        let _ = app_handle.emit(
                            EVENT_MENU_ACTION,
                            MenuActionPayload {
                                action: "capture_settings".to_string(),
                            },
                        );
                    }
                    "tray:capture_toggle_proxy" => {
                        let handle = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Some(mgr) = handle.try_state::<CaptureManager>() {
                                let status = mgr.get_status();
                                if status.running {
                                    let _ = mgr.stop().await;
                                } else {
                                    let _ = mgr.start().await;
                                }
                            }
                        });
                    }
                    "tray:capture_toggle_system_proxy" => {
                        let handle = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Some(mgr) = handle.try_state::<CaptureManager>() {
                                if mgr.check_stale_proxy_snapshot().is_some() {
                                    let _ = mgr.restore_stale_proxy().await;
                                } else {
                                    let next = !mgr.get_status().system_proxy_enabled;
                                    let _ = mgr.set_system_proxy(next).await;
                                }
                            }
                        });
                    }
                    "tray:capture_toggle_breakpoints" => {
                        if let Some(mgr) = app_handle.try_state::<CaptureManager>() {
                            let next = !mgr.get_status().breakpoints_enabled;
                            let _ = mgr.set_breakpoints_enabled(next);
                        }
                    }
                    "tray:capture_resume_all" => {
                        if let Some(mgr) = app_handle.try_state::<CaptureManager>() {
                            let _ = mgr.resume_all_intercepts();
                        }
                    }
                    "quit_app" => {
                        crate::request_graceful_exit(app_handle.clone());
                    }
                    _ => {}
                }
            });

        if let Some(icon) = app.default_window_icon().cloned() {
            builder = builder.icon(icon);
        }

        builder
            .build(app)
            .map_err(|e| format!("tray build failed: {e}"))?;

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sync_from_mock_statuses_updates_services_and_tooltip() {
        let tray = TrayState::new();
        assert_eq!(format_tray_tooltip(&tray.services_snapshot()), "SimMock");

        let statuses = vec![
            MockServerStatus {
                workspace_id: "ws-alpha".to_string(),
                project_code: "alpha".to_string(),
                name: "Alpha Mock".to_string(),
                port: 18080,
                running: true,
                active_env_slug: Some("local-mock".to_string()),
                request_count: 12,
                started_at_utc: "2026-12-06T00:00:00Z".to_string(),
            },
            MockServerStatus {
                workspace_id: "ws-beta".to_string(),
                project_code: "beta".to_string(),
                name: "Beta Mock".to_string(),
                port: 18081,
                running: false,
                active_env_slug: None,
                request_count: 3,
                started_at_utc: "2026-12-06T00:00:00Z".to_string(),
            },
        ];

        tray.sync_from_mock_statuses(None, &statuses);
        let snap = tray.services_snapshot();
        assert_eq!(snap.len(), 2);
        assert_eq!(snap[0].id, "ws-alpha");
        assert_eq!(snap[0].port, 18080);
        assert_eq!(snap[0].request_count, 12);
        assert_eq!(
            format_tray_tooltip(&snap),
            "SimMock — 1 mock service(s) running"
        );

        tray.sync_from_mock_statuses(None, &[]);
        assert!(tray.services_snapshot().is_empty());
        assert_eq!(format_tray_tooltip(&tray.services_snapshot()), "SimMock");
    }

    #[test]
    fn tray_labels_and_tooltips_respect_locale() {
        let zh = tray_menu_labels(UiLocale::ZhCn);
        assert_eq!(zh.show_main, "显示 SimMock");
        assert_eq!(zh.quit_app, "退出");

        let en = tray_menu_labels(UiLocale::EnUs);
        assert_eq!(en.show_main, "Show SimMock");
        assert_eq!(en.quit_app, "Quit");

        let services = vec![TrayServiceSummary {
            id: "ws-1".to_string(),
            name: "Demo".to_string(),
            port: 9000,
            running: true,
            request_count: 1,
        }];
        assert_eq!(
            format_tray_tooltip_for_locale(&services, UiLocale::ZhCn),
            "SimMock — 1 个 Mock 服务运行中"
        );
        assert_eq!(
            format_tray_tooltip_for_locale(&services, UiLocale::EnUs),
            "SimMock — 1 mock service(s) running"
        );

        let tray = TrayState::new();
        assert_eq!(tray.current_locale(), UiLocale::ZhCn);
        tray.set_locale(None, UiLocale::EnUs).expect("set en");
        assert_eq!(tray.current_locale(), UiLocale::EnUs);
        tray.set_locale(None, UiLocale::ZhCn).expect("set zh");
        assert_eq!(tray.current_locale(), UiLocale::ZhCn);
    }
}

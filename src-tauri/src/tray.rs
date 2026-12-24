use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::menu::{Menu, MenuBuilder, MenuItemBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager};

use crate::host_runtime::MockServerStatus;
use crate::menu::UiLocale;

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

/// Localized labels for the system tray context menu.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TrayMenuLabels {
    pub show_main: &'static str,
    pub quit_app: &'static str,
}

/// Returns the system tray context menu labels for the requested locale.
#[must_use]
pub const fn tray_menu_labels(locale: UiLocale) -> TrayMenuLabels {
    match locale {
        UiLocale::ZhCn => TrayMenuLabels {
            show_main: "显示 SimMock",
            quit_app: "退出",
        },
        UiLocale::EnUs => TrayMenuLabels {
            show_main: "Show SimMock",
            quit_app: "Quit",
        },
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

fn build_tray_menu(app: &AppHandle, locale: UiLocale) -> Result<Menu<tauri::Wry>, String> {
    let labels = tray_menu_labels(locale);
    let show_item = MenuItemBuilder::with_id("show_main", labels.show_main)
        .build(app)
        .map_err(|e| format!("menu show build failed: {e}"))?;
    let quit_item = MenuItemBuilder::with_id("quit_app", labels.quit_app)
        .build(app)
        .map_err(|e| format!("menu quit build failed: {e}"))?;

    MenuBuilder::new(app)
        .item(&show_item)
        .separator()
        .item(&quit_item)
        .build()
        .map_err(|e| format!("menu build failed: {e}"))
}

/// Shared tray configuration and active mock service snapshot state.
#[derive(Clone, Default)]
pub struct TrayState {
    pub minimize_to_tray: Arc<AtomicBool>,
    services: Arc<Mutex<Vec<TrayServiceSummary>>>,
    last_tooltip: Arc<Mutex<String>>,
    locale: Arc<Mutex<UiLocale>>,
}

impl TrayState {
    #[must_use]
    pub fn new() -> Self {
        Self {
            minimize_to_tray: Arc::new(AtomicBool::new(true)),
            services: Arc::new(Mutex::new(Vec::new())),
            last_tooltip: Arc::new(Mutex::new("SimMock".to_string())),
            locale: Arc::new(Mutex::new(UiLocale::ZhCn)),
        }
    }

    #[must_use]
    pub fn current_locale(&self) -> UiLocale {
        self.locale.lock().map(|guard| *guard).unwrap_or_default()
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
                let menu = build_tray_menu(app_handle, locale)?;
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
        let menu = build_tray_menu(app, self.current_locale())?;

        let mut builder = TrayIconBuilder::with_id(MAIN_TRAY_ID)
            .tooltip("SimMock")
            .menu(&menu)
            .on_menu_event(|app_handle, event| {
                if event.id().as_ref() == "show_main" {
                    if let Some(win) = app_handle.get_webview_window("main") {
                        let _ = win.show();
                        let _ = win.set_focus();
                    }
                } else if event.id().as_ref() == "quit_app" {
                    crate::request_graceful_exit(app_handle.clone());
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

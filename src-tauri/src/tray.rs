use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager};

use crate::host_runtime::MockServerStatus;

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

/// Formats the desktop system tray tooltip text from current service summaries.
#[must_use]
pub fn format_tray_tooltip(services: &[TrayServiceSummary]) -> String {
    let running_count = services.iter().filter(|svc| svc.running).count();
    if running_count == 0 {
        "SimMock".to_string()
    } else {
        format!("SimMock — {running_count} mock service(s) running")
    }
}

/// Shared tray configuration and active mock service snapshot state.
#[derive(Clone, Default)]
pub struct TrayState {
    pub minimize_to_tray: Arc<AtomicBool>,
    services: Arc<Mutex<Vec<TrayServiceSummary>>>,
    last_tooltip: Arc<Mutex<String>>,
}

impl TrayState {
    #[must_use]
    pub fn new() -> Self {
        Self {
            minimize_to_tray: Arc::new(AtomicBool::new(true)),
            services: Arc::new(Mutex::new(Vec::new())),
            last_tooltip: Arc::new(Mutex::new("SimMock".to_string())),
        }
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
        let tooltip = format_tray_tooltip(&list);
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
        let show_item = MenuItemBuilder::with_id("show_main", "Show SimMock")
            .build(app)
            .map_err(|e| format!("menu show build failed: {e}"))?;
        let quit_item = MenuItemBuilder::with_id("quit_app", "Quit")
            .build(app)
            .map_err(|e| format!("menu quit build failed: {e}"))?;

        let menu = MenuBuilder::new(app)
            .item(&show_item)
            .separator()
            .item(&quit_item)
            .build()
            .map_err(|e| format!("menu build failed: {e}"))?;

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
                    let handle = app_handle.clone();
                    tauri::async_runtime::spawn(async move {
                        crate::shutdown_all_services(&handle).await;
                        handle.exit(0);
                    });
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
}

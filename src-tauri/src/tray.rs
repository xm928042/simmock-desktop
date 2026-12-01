use serde::Deserialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Deserialize)]
pub struct TrayServiceSummary {
    pub id: i64,
    pub name: String,
    pub port: u16,
    pub running: bool,
    pub request_count: u64,
}

#[derive(Clone, Default)]
pub struct TrayState {
    pub minimize_to_tray: Arc<AtomicBool>,
    services: Arc<Mutex<Vec<TrayServiceSummary>>>,
}

impl TrayState {
    pub fn new() -> Self {
        Self {
            minimize_to_tray: Arc::new(AtomicBool::new(true)),
            services: Arc::new(Mutex::new(Vec::new())),
        }
    }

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

        let mut builder = TrayIconBuilder::with_id("main_tray")
            .tooltip("SimMock")
            .menu(&menu)
            .on_menu_event(|app_handle, event| {
                if event.id().as_ref() == "show_main" {
                    if let Some(win) = app_handle.get_webview_window("main") {
                        let _ = win.show();
                        let _ = win.set_focus();
                    }
                } else if event.id().as_ref() == "quit_app" {
                    app_handle.exit(0);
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

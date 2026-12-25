#![forbid(unsafe_code)]

pub mod capture;
pub mod commands;
pub mod error;
pub mod host_runtime;
pub mod keyring;
pub mod load_worker;
pub mod menu;
pub mod process_util;
pub mod runtime_db;
pub mod tray;
pub mod watcher;
pub mod workspace_store;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, RunEvent, WebviewWindow, WindowEvent};
use tauri_plugin_window_state::{StateFlags, WindowExt};
use tokio::sync::{broadcast, watch, OnceCell};
use tokio::task::JoinHandle;

use crate::capture::capture_store::CaptureStore;
use crate::capture::manager::CaptureManager;
use crate::capture::mitm_ca::MitmCaManager;
use crate::capture::sys_proxy::NativeOsProxyBackend;
use crate::error::DesktopHostError;
use crate::host_runtime::DesktopHostRuntime;
use crate::keyring::KeyringVault;
use crate::load_worker::LoadWorkerManager;
use crate::runtime_db::RuntimeDb;
use crate::tray::TrayState;

/// Event name emitted to frontend listeners for live secret-scrubbed mock traffic.
pub const EVENT_MOCK_TRAFFIC: &str = "mock:traffic";

/// Event name emitted to frontend listeners when external disk changes trigger workspace reload.
pub const EVENT_WORKSPACE_CHANGED: &str = "workspace:changed";

const EVENT_FORWARDER_DRAIN_TIMEOUT: Duration = Duration::from_secs(1);

const DEFAULT_WINDOW_WIDTH: f64 = 1360.0;
const DEFAULT_WINDOW_HEIGHT: f64 = 860.0;
const MIN_WINDOW_WIDTH: f64 = 1024.0;
const MIN_WINDOW_HEIGHT: f64 = 680.0;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LogicalRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SanitizedWindowBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub size_changed: bool,
    pub position_changed: bool,
}

/// Persisted window state flags excluding `VISIBLE` (which breaks tray-hidden exit)
/// and `DECORATIONS` (which can clobber macOS `TitleBarStyle::Overlay`).
#[must_use]
pub fn window_state_flags() -> StateFlags {
    StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED | StateFlags::FULLSCREEN
}

/// Computes sanitized logical window bounds relative to the active monitor work area.
///
/// Handles:
/// - Abnormally small / non-finite restored sizes (e.g., cross-DPI Retina mismatch from
///   `tauri-plugin-window-state` storing physical pixels without `scale_factor`), resetting
///   to default dimensions clamped to `work_area` and centering.
/// - Oversized restored sizes exceeding `work_area`.
/// - Off-screen or partially clipped positions, clamping back into `work_area`.
#[must_use]
pub fn compute_sanitized_window_bounds(
    current_inner_w: f64,
    current_inner_h: f64,
    current_outer_x: f64,
    current_outer_y: f64,
    current_outer_w: f64,
    current_outer_h: f64,
    work_area: LogicalRect,
) -> Option<SanitizedWindowBounds> {
    if !work_area.width.is_finite()
        || !work_area.height.is_finite()
        || work_area.width <= 0.0
        || work_area.height <= 0.0
    {
        return None;
    }

    let frame_extra_w = if current_outer_w.is_finite() && current_inner_w.is_finite() {
        (current_outer_w - current_inner_w).max(0.0)
    } else {
        0.0
    };
    let frame_extra_h = if current_outer_h.is_finite() && current_inner_h.is_finite() {
        (current_outer_h - current_inner_h).max(0.0)
    } else {
        0.0
    };

    let max_inner_w = (work_area.width - frame_extra_w).max(1.0);
    let max_inner_h = (work_area.height - frame_extra_h).max(1.0);
    let eff_min_w = MIN_WINDOW_WIDTH.min(max_inner_w);
    let eff_min_h = MIN_WINDOW_HEIGHT.min(max_inner_h);

    if !current_inner_w.is_finite()
        || !current_inner_h.is_finite()
        || current_inner_w + 1.0 < eff_min_w
        || current_inner_h + 1.0 < eff_min_h
    {
        let target_w = DEFAULT_WINDOW_WIDTH.min(max_inner_w);
        let target_h = DEFAULT_WINDOW_HEIGHT.min(max_inner_h);
        let target_outer_w = target_w + frame_extra_w;
        let target_outer_h = target_h + frame_extra_h;
        let target_x = work_area.x + ((work_area.width - target_outer_w) / 2.0).max(0.0);
        let target_y = work_area.y + ((work_area.height - target_outer_h) / 2.0).max(0.0);
        return Some(SanitizedWindowBounds {
            x: target_x,
            y: target_y,
            width: target_w,
            height: target_h,
            size_changed: true,
            position_changed: true,
        });
    }

    let target_w = current_inner_w.min(max_inner_w);
    let target_h = current_inner_h.min(max_inner_h);
    let size_changed =
        (target_w - current_inner_w).abs() > 1.0 || (target_h - current_inner_h).abs() > 1.0;

    let target_outer_w = target_w + frame_extra_w;
    let target_outer_h = target_h + frame_extra_h;
    let min_x = work_area.x;
    let max_x = (work_area.x + work_area.width - target_outer_w).max(min_x);
    let min_y = work_area.y;
    let max_y = (work_area.y + work_area.height - target_outer_h).max(min_y);

    let (clamped_x, clamped_y) = if !current_outer_x.is_finite() || !current_outer_y.is_finite() {
        (
            work_area.x + ((work_area.width - target_outer_w) / 2.0).max(0.0),
            work_area.y + ((work_area.height - target_outer_h) / 2.0).max(0.0),
        )
    } else {
        (
            current_outer_x.clamp(min_x, max_x),
            current_outer_y.clamp(min_y, max_y),
        )
    };

    let position_changed = !current_outer_x.is_finite()
        || !current_outer_y.is_finite()
        || (clamped_x - current_outer_x).abs() > 1.0
        || (clamped_y - current_outer_y).abs() > 1.0;

    if !size_changed && !position_changed {
        return None;
    }

    Some(SanitizedWindowBounds {
        x: clamped_x,
        y: clamped_y,
        width: target_w,
        height: target_h,
        size_changed,
        position_changed,
    })
}

fn restore_and_sanitize_main_window(window: &WebviewWindow) {
    let _ = window.restore_state(window_state_flags());

    if window.is_fullscreen().unwrap_or(false) || window.is_maximized().unwrap_or(false) {
        let _ = window.show();
        return;
    }

    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        let _ = window.show();
        return;
    };

    let mon_scale = monitor.scale_factor().max(1.0);
    let win_scale = window.scale_factor().unwrap_or(mon_scale).max(1.0);

    let (Ok(inner_size), Ok(outer_size), Ok(outer_pos)) = (
        window.inner_size(),
        window.outer_size(),
        window.outer_position(),
    ) else {
        let _ = window.show();
        return;
    };

    let work = monitor.work_area();
    let work_area = LogicalRect {
        x: f64::from(work.position.x) / mon_scale,
        y: f64::from(work.position.y) / mon_scale,
        width: f64::from(work.size.width) / mon_scale,
        height: f64::from(work.size.height) / mon_scale,
    };

    if let Some(bounds) = compute_sanitized_window_bounds(
        f64::from(inner_size.width) / win_scale,
        f64::from(inner_size.height) / win_scale,
        f64::from(outer_pos.x) / win_scale,
        f64::from(outer_pos.y) / win_scale,
        f64::from(outer_size.width) / win_scale,
        f64::from(outer_size.height) / win_scale,
        work_area,
    ) {
        if bounds.size_changed {
            let _ = window.set_size(LogicalSize::new(bounds.width, bounds.height));
        }
        if bounds.position_changed {
            let _ = window.set_position(LogicalPosition::new(bounds.x, bounds.y));
        }
    }

    let _ = window.show();
}

/// Idempotent host shutdown coordinator ensuring background event forwarders, active load worker
/// subprocesses, mock server listeners, and the SQLite WAL pool are cleanly torn down exactly once.
#[derive(Clone)]
pub struct HostShutdownGuard {
    inner: Arc<HostShutdownGuardInner>,
}

struct HostShutdownGuardInner {
    started: AtomicBool,
    finished: AtomicBool,
    exit_requested: AtomicBool,
    completed: OnceCell<()>,
    events_shutdown_tx: watch::Sender<bool>,
    forwarder_tasks: StdMutex<Vec<JoinHandle<()>>>,
}

impl Default for HostShutdownGuard {
    fn default() -> Self {
        Self::new()
    }
}

impl HostShutdownGuard {
    #[must_use]
    pub fn new() -> Self {
        let (events_shutdown_tx, _) = watch::channel(false);
        Self {
            inner: Arc::new(HostShutdownGuardInner {
                started: AtomicBool::new(false),
                finished: AtomicBool::new(false),
                exit_requested: AtomicBool::new(false),
                completed: OnceCell::new(),
                events_shutdown_tx,
                forwarder_tasks: StdMutex::new(Vec::new()),
            }),
        }
    }

    #[must_use]
    pub fn subscribe_events_shutdown(&self) -> watch::Receiver<bool> {
        self.inner.events_shutdown_tx.subscribe()
    }

    pub fn register_forwarder_task(&self, handle: JoinHandle<()>) {
        if let Ok(mut guard) = self.inner.forwarder_tasks.lock() {
            guard.push(handle);
        }
    }

    #[must_use]
    pub fn is_shutdown_started(&self) -> bool {
        self.inner.started.load(Ordering::SeqCst)
    }

    #[must_use]
    pub fn is_shutdown_completed(&self) -> bool {
        self.inner.finished.load(Ordering::SeqCst)
    }

    /// Atomically claims the one-shot async exit trigger so overlapping close/quit/exit events
    /// only spawn a single background shutdown-and-exit task.
    pub fn claim_exit_dispatch(&self) -> bool {
        !self.inner.exit_requested.swap(true, Ordering::SeqCst)
    }

    /// Executes shutdown cleanup exactly once; concurrent callers wait until teardown finishes.
    pub async fn run_once<F, Fut>(&self, cleanup: F)
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = ()>,
    {
        self.inner.started.store(true, Ordering::SeqCst);
        let _ = self
            .inner
            .completed
            .get_or_init(|| async move {
                let _ = self.inner.events_shutdown_tx.send(true);
                let tasks: Vec<JoinHandle<()>> = self
                    .inner
                    .forwarder_tasks
                    .lock()
                    .map(|mut guard| guard.drain(..).collect())
                    .unwrap_or_default();

                for mut task in tasks {
                    if tokio::time::timeout(EVENT_FORWARDER_DRAIN_TIMEOUT, &mut task)
                        .await
                        .is_err()
                    {
                        task.abort();
                    }
                }

                cleanup().await;
                self.inner.finished.store(true, Ordering::SeqCst);
            })
            .await;
    }
}

/// Idempotently shuts down all background host event forwarders, active `simmock-cli` load
/// workers, local multi-protocol mock servers, and the SQLite WAL runtime database.
///
/// This function deliberately performs zero main-thread UI/tray calls so it can never deadlock
/// with the Tauri event loop regardless of which thread initiates shutdown.
pub async fn shutdown_all_services(app: &AppHandle) {
    let cleanup = || async {
        if let Some(capture) = app.try_state::<CaptureManager>() {
            capture.shutdown().await;
        }
        if let Some(load_worker) = app.try_state::<LoadWorkerManager>() {
            load_worker.shutdown_all().await;
        }
        if let Some(runtime) = app.try_state::<DesktopHostRuntime>() {
            runtime.shutdown_all().await;
        }
        if let Some(tray) = app.try_state::<TrayState>() {
            // Pass `None` to update in-memory state only without calling `TrayIcon::set_tooltip`
            // (which dispatches synchronously to the main thread in Tauri).
            tray.sync_from_mock_statuses(None, &[]);
        }
    };

    if let Some(guard) = app.try_state::<HostShutdownGuard>() {
        guard.run_once(cleanup).await;
    } else {
        cleanup().await;
    }
}

/// Schedules asynchronous graceful host shutdown and then exits the Tauri application without
/// ever blocking the main UI thread.
pub fn request_graceful_exit(app: AppHandle) {
    if let Some(guard) = app.try_state::<HostShutdownGuard>() {
        if guard.is_shutdown_completed() {
            app.exit(0);
            return;
        }
        if !guard.claim_exit_dispatch() {
            return;
        }
    }

    tauri::async_runtime::spawn(async move {
        shutdown_all_services(&app).await;
        app.exit(0);
    });
}

fn spawn_host_event_forwarders(
    app: AppHandle,
    runtime: DesktopHostRuntime,
    tray: TrayState,
    shutdown_guard: &HostShutdownGuard,
) {
    let mut traffic_rx = runtime.subscribe_traffic();
    let mut traffic_shutdown_rx = shutdown_guard.subscribe_events_shutdown();
    let app_traffic = app.clone();
    let runtime_traffic = runtime.clone();
    let tray_traffic = tray.clone();
    let guard_traffic = shutdown_guard.clone();

    let traffic_task = tauri::async_runtime::handle().inner().spawn(async move {
        loop {
            tokio::select! {
                biased;
                changed = traffic_shutdown_rx.changed() => {
                    if changed.is_err() || *traffic_shutdown_rx.borrow() {
                        break;
                    }
                }
                recv = traffic_rx.recv() => {
                    match recv {
                        Ok(notif) => {
                            let _ = app_traffic.emit(EVENT_MOCK_TRAFFIC, &notif);
                            let app_for_tray = (!guard_traffic.is_shutdown_started()).then_some(&app_traffic);
                            tray_traffic.sync_from_mock_statuses(
                                app_for_tray,
                                &runtime_traffic.list_mock_statuses(),
                            );
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            let app_for_tray = (!guard_traffic.is_shutdown_started()).then_some(&app_traffic);
                            tray_traffic.sync_from_mock_statuses(
                                app_for_tray,
                                &runtime_traffic.list_mock_statuses(),
                            );
                        }
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    });
    shutdown_guard.register_forwarder_task(traffic_task);

    let mut reload_rx = runtime.subscribe_workspace_reloads();
    let mut reload_shutdown_rx = shutdown_guard.subscribe_events_shutdown();
    let app_reload = app;
    let runtime_reload = runtime;
    let tray_reload = tray;
    let guard_reload = shutdown_guard.clone();

    let reload_task = tauri::async_runtime::handle().inner().spawn(async move {
        loop {
            tokio::select! {
                biased;
                changed = reload_shutdown_rx.changed() => {
                    if changed.is_err() || *reload_shutdown_rx.borrow() {
                        break;
                    }
                }
                recv = reload_rx.recv() => {
                    match recv {
                        Ok(notif) => {
                            let mock_reloaded = notif.mock_reloaded;
                            let _ = app_reload.emit(EVENT_WORKSPACE_CHANGED, &notif);
                            if mock_reloaded {
                                let app_for_tray = (!guard_reload.is_shutdown_started()).then_some(&app_reload);
                                tray_reload.sync_from_mock_statuses(
                                    app_for_tray,
                                    &runtime_reload.list_mock_statuses(),
                                );
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    });
    shutdown_guard.register_forwarder_task(reload_task);
}

pub fn run() {
    let tray_state = TrayState::new();
    let shutdown_guard = HostShutdownGuard::new();

    match tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.set_focus();
            }
        }))
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(window_state_flags())
                .skip_initial_state("main")
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        .manage(tray_state.clone())
        .manage(shutdown_guard.clone())
        .on_window_event(move |window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let tray = window.state::<TrayState>();
                if tray.should_minimize_to_tray() {
                    api.prevent_close();
                    let _ = window.hide();
                } else {
                    api.prevent_close();
                    request_graceful_exit(window.app_handle().clone());
                }
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let tray = handle.state::<TrayState>().inner().clone();
            let guard = handle.state::<HostShutdownGuard>().inner().clone();
            let _ = tray.build_tray(&handle);
            if let Some(win) = handle.get_webview_window("main") {
                #[cfg(not(target_os = "macos"))]
                let _ = win.set_decorations(false);
                let _ = win.set_theme(Some(tauri::Theme::Dark));
            }
            let _ = menu::install_app_menu(&handle);

            let data_dir = handle.path().app_data_dir().map_err(|err| {
                Box::new(DesktopHostError::io(
                    "无法解析应用私有数据目录",
                    "Failed to resolve application private data directory",
                    err,
                )) as Box<dyn std::error::Error>
            })?;
            let resource_dir = handle.path().resource_dir().ok();

            let handle_for_capture = handle.clone();
            let (keyring_vault, host_runtime, load_worker, capture_manager) =
                tauri::async_runtime::block_on(async {
                    let vault = KeyringVault::with_data_dir(data_dir.clone());
                    let db = RuntimeDb::open(&data_dir.join("runtime.db")).await?;
                    let capture_store = CaptureStore::init(db.pool().clone()).await?;
                    let ca = Arc::new(MitmCaManager::with_data_dir(&data_dir));
                    let capture_mgr = CaptureManager::new(
                        capture_store,
                        ca,
                        vault.clone(),
                        Arc::new(NativeOsProxyBackend),
                        Some(handle_for_capture),
                    )
                    .await?;
                    let runtime = DesktopHostRuntime::new(db, vault.clone())?;
                    let worker = LoadWorkerManager::new(runtime.clone(), resource_dir);
                    Ok::<_, DesktopHostError>((vault, runtime, worker, capture_mgr))
                })
                .map_err(|err| Box::new(err) as Box<dyn std::error::Error>)?;

            app.manage(keyring_vault);
            app.manage(host_runtime.clone());
            app.manage(load_worker);
            app.manage(capture_manager);

            spawn_host_event_forwarders(handle, host_runtime, tray, &guard);

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // Workspace Management
            commands::workspace_list,
            commands::workspace_open,
            commands::workspace_create,
            commands::workspace_inspect_folder,
            commands::workspace_save,
            commands::workspace_save_requests,
            commands::workspace_close,
            commands::workspace_remove,
            commands::workspace_open_in_file_manager,
            commands::workspace_get_snapshot,
            commands::workspace_set_active_env,
            commands::workspace_set_port_override,
            commands::workspace_search,
            commands::workspace_export_bundle,
            commands::workspace_import_content,
            commands::workspace_preview_csv_asset,
            commands::workspace_save_csv_asset,
            // Mock Server & Example Snapshots
            commands::mock_start,
            commands::mock_stop,
            commands::mock_status_list,
            commands::mock_logs_query,
            commands::mock_logs_clear,
            commands::example_versions_list,
            commands::example_version_snapshot,
            commands::example_version_rollback,
            // Multi-Protocol Debug & Helpers
            commands::debug_execute_http,
            commands::debug_cancel_request,
            commands::debug_history_list,
            commands::debug_history_delete,
            commands::debug_history_clear,
            commands::debug_history_clear_returning,
            commands::debug_history_restore,
            commands::debug_history_delete_batch,
            commands::debug_save_response_file,
            commands::debug_apply_extracted_vars,
            commands::debug_execute_graphql,
            commands::debug_execute_sse,
            commands::debug_execute_ws,
            commands::debug_ws_connect,
            commands::debug_ws_send,
            commands::debug_ws_disconnect,
            commands::debug_execute_grpc,
            commands::proto_inspect,
            commands::template_list_functions,
            commands::template_preview,
            commands::matcher_templatize,
            commands::matcher_schema_diff,
            // Data Bank & Scenario
            commands::bank_test_datasource,
            commands::bank_execute_operation,
            commands::scenario_execute,
            // Isolated Load Testing & Reports
            commands::load_start,
            commands::load_stop,
            commands::load_active_runs,
            commands::load_reports_list,
            commands::load_report_get,
            commands::load_report_delete,
            commands::load_reports_compare,
            // Dual-Track Three-Way Sync
            commands::sync_compute_plan,
            commands::sync_pull,
            commands::sync_push,
            commands::sync_commit_resolution,
            // Credentials
            commands::secret_set,
            commands::secret_delete,
            commands::secret_list_keys,
            commands::secret_has,
            // Platform, Window, Dialog & Tray
            commands::get_platform_info,
            commands::set_window_theme_bg,
            commands::open_logs_dir,
            commands::pick_folder,
            commands::pick_file,
            commands::save_file,
            commands::update_tray_services,
            commands::set_close_behavior,
            commands::set_app_locale,
            commands::app_quit,
            // HTTP/HTTPS Traffic Capture Proxy
            commands::capture_get_status,
            commands::capture_start,
            commands::capture_stop,
            commands::capture_pause_recording,
            commands::capture_get_settings,
            commands::capture_update_settings,
            commands::capture_set_system_proxy,
            commands::capture_detect_upstream_proxy,
            commands::capture_probe_upstream_proxy,
            commands::capture_check_stale_proxy_snapshot,
            commands::capture_restore_stale_proxy,
            commands::capture_dismiss_stale_proxy,
            commands::capture_get_ca_info,
            commands::capture_check_ca_trust,
            commands::capture_regenerate_ca,
            commands::capture_export_ca,
            commands::capture_add_domain_rule,
            commands::capture_remove_domain_rule,
            commands::capture_list_breakpoints,
            commands::capture_save_breakpoint,
            commands::capture_delete_breakpoint,
            commands::capture_set_breakpoints_enabled,
            commands::capture_set_intercept_modes,
            commands::capture_list_pending_intercepts,
            commands::capture_resolve_intercept,
            commands::capture_resume_all_intercepts,
            commands::capture_list_entries,
            commands::capture_get_entry_detail,
            commands::capture_delete_entries,
            commands::capture_delete_entries_by_host,
            commands::capture_delete_entries_by_app,
            commands::capture_clear_entries,
            commands::capture_undo_entries,
            commands::capture_redo_entries,
            commands::capture_replay_entry,
            commands::capture_replay_advanced,
            commands::capture_export_har,
            commands::capture_import_har,
            commands::capture_launch_browser,
            commands::capture_launch_terminal,
            commands::capture_list_rewrite_rules,
            commands::capture_save_rewrite_rule,
            commands::capture_delete_rewrite_rule,
            commands::capture_get_lan_info,
        ])
        .build(tauri::generate_context!())
    {
        Ok(app) => {
            let initial_window_shown = Arc::new(AtomicBool::new(false));
            app.run(move |app_handle, event| match event {
                RunEvent::Ready => {
                    if initial_window_shown
                        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                        .is_ok()
                    {
                        if let Some(win) = app_handle.get_webview_window("main") {
                            restore_and_sanitize_main_window(&win);
                            let _ = win.set_focus();
                        }
                    }
                }
                RunEvent::ExitRequested { api, .. } => {
                    let completed = app_handle
                        .try_state::<HostShutdownGuard>()
                        .map(|guard| guard.is_shutdown_completed())
                        .unwrap_or(true);
                    if !completed {
                        api.prevent_exit();
                        request_graceful_exit(app_handle.clone());
                    }
                }
                RunEvent::Exit => {
                    let completed = app_handle
                        .try_state::<HostShutdownGuard>()
                        .map(|guard| guard.is_shutdown_completed())
                        .unwrap_or(true);
                    if !completed {
                        // Non-UI emergency fallback only; `shutdown_all_services` never dispatches
                        // to the main UI thread.
                        tauri::async_runtime::block_on(shutdown_all_services(app_handle));
                    }
                }
                _ => {}
            });
        }
        Err(err) => {
            eprintln!("Failed to build SimMock Desktop application: {err}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[tokio::test]
    async fn host_shutdown_guard_runs_cleanup_exactly_once_and_tracks_completion_state() {
        let guard = HostShutdownGuard::new();
        assert!(!guard.is_shutdown_started());
        assert!(!guard.is_shutdown_completed());
        assert!(guard.claim_exit_dispatch());
        assert!(!guard.claim_exit_dispatch());

        let mut rx = guard.subscribe_events_shutdown();
        let forwarder_exited = Arc::new(AtomicBool::new(false));
        let exited_flag = Arc::clone(&forwarder_exited);

        let task = tokio::spawn(async move {
            let _ = rx.changed().await;
            exited_flag.store(true, Ordering::SeqCst);
        });
        guard.register_forwarder_task(task);

        let cleanup_calls = Arc::new(AtomicUsize::new(0));
        let observed_mid_shutdown = Arc::new(AtomicBool::new(false));
        let c1 = Arc::clone(&cleanup_calls);
        let c2 = Arc::clone(&cleanup_calls);
        let mid_flag = Arc::clone(&observed_mid_shutdown);

        let g1 = guard.clone();
        let g1_check = guard.clone();
        let g2 = guard.clone();
        tokio::join!(
            g1.run_once(|| async move {
                // During cleanup, shutdown is started but must not yet be marked completed.
                let mid_ok = g1_check.is_shutdown_started() && !g1_check.is_shutdown_completed();
                mid_flag.store(mid_ok, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(20)).await;
                c1.fetch_add(1, Ordering::SeqCst);
            }),
            g2.run_once(|| async move {
                c2.fetch_add(1, Ordering::SeqCst);
            }),
        );

        assert!(observed_mid_shutdown.load(Ordering::SeqCst));
        assert!(guard.is_shutdown_started());
        assert!(guard.is_shutdown_completed());
        assert!(forwarder_exited.load(Ordering::SeqCst));
        assert_eq!(cleanup_calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn window_state_flags_excludes_visible_and_decorations() {
        let flags = window_state_flags();
        assert!(flags.contains(StateFlags::SIZE));
        assert!(flags.contains(StateFlags::POSITION));
        assert!(flags.contains(StateFlags::MAXIMIZED));
        assert!(flags.contains(StateFlags::FULLSCREEN));
        assert!(!flags.contains(StateFlags::VISIBLE));
        assert!(!flags.contains(StateFlags::DECORATIONS));
    }

    #[test]
    fn sanitize_window_bounds_resets_and_centers_retina_shrunk_window() {
        let work_area = LogicalRect {
            x: 0.0,
            y: 25.0,
            width: 1470.0,
            height: 900.0,
        };
        let sanitized =
            compute_sanitized_window_bounds(575.5, 401.5, 1003.0, 35.5, 575.5, 401.5, work_area)
                .expect("shrunk Retina window should be reset and centered");

        assert!(sanitized.size_changed);
        assert!(sanitized.position_changed);
        assert_eq!(sanitized.width, 1360.0);
        assert_eq!(sanitized.height, 860.0);
        assert_eq!(sanitized.x, 55.0);
        assert_eq!(sanitized.y, 45.0);
    }

    #[test]
    fn sanitize_window_bounds_preserves_valid_in_bounds_window() {
        let work_area = LogicalRect {
            x: 0.0,
            y: 25.0,
            width: 1470.0,
            height: 900.0,
        };
        let result =
            compute_sanitized_window_bounds(1280.0, 800.0, 80.0, 60.0, 1280.0, 800.0, work_area);
        assert_eq!(result, None);
    }

    #[test]
    fn sanitize_window_bounds_clamps_partially_offscreen_window_without_resizing() {
        let work_area = LogicalRect {
            x: 0.0,
            y: 25.0,
            width: 1470.0,
            height: 900.0,
        };
        let sanitized =
            compute_sanitized_window_bounds(1200.0, 760.0, 1100.0, 260.0, 1200.0, 760.0, work_area)
                .expect("partially off-screen window should be clamped into work area");

        assert!(!sanitized.size_changed);
        assert!(sanitized.position_changed);
        assert_eq!(sanitized.width, 1200.0);
        assert_eq!(sanitized.height, 760.0);
        assert_eq!(sanitized.x, 270.0);
        assert_eq!(sanitized.y, 165.0);
    }

    #[test]
    fn sanitize_window_bounds_clamps_oversized_window_to_small_monitor_work_area() {
        let work_area = LogicalRect {
            x: 0.0,
            y: 24.0,
            width: 1280.0,
            height: 720.0,
        };
        let sanitized =
            compute_sanitized_window_bounds(1600.0, 1000.0, -50.0, 0.0, 1600.0, 1028.0, work_area)
                .expect("oversized window should shrink to fit monitor work area");

        assert!(sanitized.size_changed);
        assert!(sanitized.position_changed);
        assert_eq!(sanitized.width, 1280.0);
        assert_eq!(sanitized.height, 692.0);
        assert_eq!(sanitized.x, 0.0);
        assert_eq!(sanitized.y, 24.0);
    }
}

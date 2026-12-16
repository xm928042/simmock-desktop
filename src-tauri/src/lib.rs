#![forbid(unsafe_code)]

pub mod commands;
pub mod error;
pub mod host_runtime;
pub mod keyring;
pub mod load_worker;
pub mod runtime_db;
pub mod tray;
pub mod watcher;
pub mod workspace_store;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager, RunEvent, WindowEvent};
use tokio::sync::{broadcast, watch, OnceCell};
use tokio::task::JoinHandle;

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
        .plugin(tauri_plugin_window_state::Builder::default().build())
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

            let data_dir = handle.path().app_data_dir().map_err(|err| {
                Box::new(DesktopHostError::io(
                    "无法解析应用私有数据目录",
                    "Failed to resolve application private data directory",
                    err,
                )) as Box<dyn std::error::Error>
            })?;
            let resource_dir = handle.path().resource_dir().ok();

            let (keyring_vault, host_runtime, load_worker) =
                tauri::async_runtime::block_on(async {
                    let vault = KeyringVault::with_data_dir(data_dir.clone());
                    let db = RuntimeDb::open(&data_dir.join("runtime.db")).await?;
                    let runtime = DesktopHostRuntime::new(db, vault.clone())?;
                    let worker = LoadWorkerManager::new(runtime.clone(), resource_dir);
                    Ok::<_, DesktopHostError>((vault, runtime, worker))
                })
                .map_err(|err| Box::new(err) as Box<dyn std::error::Error>)?;

            app.manage(keyring_vault);
            app.manage(host_runtime.clone());
            app.manage(load_worker);

            spawn_host_event_forwarders(handle, host_runtime, tray, &guard);

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // Workspace Management
            commands::workspace_list,
            commands::workspace_open,
            commands::workspace_create,
            commands::workspace_save,
            commands::workspace_save_requests,
            commands::workspace_close,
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
            commands::debug_execute_graphql,
            commands::debug_execute_sse,
            commands::debug_execute_ws,
            commands::debug_execute_grpc,
            commands::proto_inspect,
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
            // Credentials (Canonical + Compatibility Aliases)
            commands::secret_set,
            commands::secret_delete,
            commands::secret_list_keys,
            commands::secret_has,
            commands::set_secret,
            commands::delete_secret,
            commands::list_secret_keys,
            commands::has_secret,
            // Platform, Window, Dialog & Tray
            commands::get_platform_info,
            commands::set_window_theme_bg,
            commands::open_logs_dir,
            commands::pick_folder,
            commands::pick_file,
            commands::save_file,
            commands::update_tray_services,
            commands::set_close_behavior,
        ])
        .build(tauri::generate_context!())
    {
        Ok(app) => {
            app.run(|app_handle, event| match event {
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
}

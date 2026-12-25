//! High-level coordinator tying together the local capture proxy server, ECDSA root CA,
//! OS system proxy snapshots, declarative breakpoints, replay engine, SQLite WAL batch writer,
//! and throttled Tauri IPC/tray/menu updates.

use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use chrono::Utc;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{mpsc, watch, Mutex as AsyncMutex};
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::capture::breakpoints::BreakpointEngine;
use crate::capture::capture_store::CaptureStore;
use crate::capture::mitm_ca::MitmCaManager;
use crate::capture::proxy_server::{
    ProxyServerHandle, ProxySharedContext, CAPTURE_CHANNEL_CAPACITY,
};
use crate::capture::replay::{replay_advanced as run_replay_advanced, replay_single_entry};
use crate::capture::rewrite::RewriteEngine;
use crate::capture::sys_proxy::{extract_detected_upstream_proxy, OsProxyBackend, SystemProxyState};
use crate::capture::types::{
    effective_bypass_domains, normalize_host, BreakpointScope, CaInfo, CaTrustState,
    CaptureBreakpointRule, CaptureEntryDetail, CaptureEntryRecord, CaptureEntrySummary,
    CaptureLanInfo, CaptureListFilter, CaptureRewriteRule, CaptureSettings, CaptureStatus,
    InterceptResolution, PendingIntercept, ReplayAdvancedReport, ReplayAdvancedRequest,
    SysProxySnapshot,
};
use crate::error::DesktopHostError;
use crate::keyring::KeyringVault;
use crate::menu::CaptureMenuState;
use crate::tray::{TrayCaptureSummary, TrayState};

/// Event emitted with throttled batches (`50ms` / `100` items) of lightweight summaries.
pub const EVENT_CAPTURE_ENTRY_BATCH: &str = "capture://entry-batch";
/// Event emitted whenever capture proxy, system proxy, breakpoint, or stale snapshot state changes.
pub const EVENT_CAPTURE_STATUS_CHANGED: &str = "capture://status-changed";
/// Event emitted whenever a suspended breakpoint item is added or resolved/expired.
pub const EVENT_CAPTURE_INTERCEPT_PENDING: &str = "capture://intercept-pending";

const DB_FLUSH_INTERVAL: Duration = Duration::from_millis(100);
const DB_FLUSH_BATCH_SIZE: usize = 50;
const IPC_FLUSH_INTERVAL: Duration = Duration::from_millis(50);
const IPC_FLUSH_BATCH_SIZE: usize = 100;

/// Payload emitted on `capture://intercept-pending`.
#[derive(Debug, Clone, serde::Serialize)]
pub struct InterceptPendingEvent {
    pub added: Option<PendingIntercept>,
    pub pending_count: usize,
}

struct CaptureManagerInner {
    store: CaptureStore,
    os_backend: Arc<dyn OsProxyBackend>,
    app: Option<AppHandle>,
    shared: Arc<ProxySharedContext>,
    server: AsyncMutex<Option<ProxyServerHandle>>,
    sys_proxy_enabled: AtomicBool,
    sys_proxy_taken_over_by_session: AtomicBool,
    active_snapshot: RwLock<Option<SysProxySnapshot>>,
    stale_snapshot: RwLock<Option<SysProxySnapshot>>,
    sys_proxy_override_interface: RwLock<Option<String>>,
    ca_trust_cache: RwLock<CaTrustState>,
    shutdown_started: AtomicBool,
    ingest_shutdown_tx: watch::Sender<bool>,
    ingest_task: AsyncMutex<Option<JoinHandle<()>>>,
}

/// Thread-safe desktop traffic capture coordinator stored in Tauri managed state.
#[derive(Clone)]
pub struct CaptureManager {
    inner: Arc<CaptureManagerInner>,
}

impl CaptureManager {
    /// Initializes `CaptureManager` from SQLite settings, rules, and any leftover proxy snapshot.
    pub async fn new(
        store: CaptureStore,
        ca: Arc<MitmCaManager>,
        vault: KeyringVault,
        os_backend: Arc<dyn OsProxyBackend>,
        app: Option<AppHandle>,
    ) -> Result<Self, DesktopHostError> {
        let settings = store.load_settings().await.unwrap_or_default();
        let rules = store.list_breakpoints().await.unwrap_or_default();
        let rewrite_rules = store.list_rewrite_rules().await.unwrap_or_default();
        let max_seq = store.max_seq_no().await.unwrap_or(0);
        let stale = store.get_active_proxy_snapshot().await.unwrap_or(None);

        let breakpoints = Arc::new(BreakpointEngine::new());
        breakpoints.set_scope(settings.breakpoint_scope);
        breakpoints.set_skip_static_assets(settings.breakpoint_skip_static_assets);
        let _ = breakpoints.replace_rules(rules);

        let rewrite_engine = Arc::new(RewriteEngine::new());
        let _ = rewrite_engine.replace_rules(rewrite_rules);

        let (record_tx, record_rx) = mpsc::channel::<CaptureEntryRecord>(CAPTURE_CHANNEL_CAPACITY);
        let (ingest_shutdown_tx, ingest_shutdown_rx) = watch::channel(false);

        let app_for_intercept = app.clone();
        let on_intercept_event: crate::capture::proxy_server::InterceptEventCallback =
            Arc::new(move |added, pending_count| {
                if let Some(handle) = &app_for_intercept {
                    let _ = handle.emit(
                        EVENT_CAPTURE_INTERCEPT_PENDING,
                        &InterceptPendingEvent {
                            added,
                            pending_count,
                        },
                    );
                }
            });

        let initial_trust = ca.probe_os_trust();

        let shared = Arc::new(ProxySharedContext {
            settings: RwLock::new(settings),
            detected_upstream_proxy: RwLock::new(
                stale.as_ref().and_then(|s| s.upstream_proxy_url.clone()),
            ),
            recording_paused: AtomicBool::new(false),
            total_captured: AtomicU64::new(0),
            dropped_samples: AtomicU64::new(0),
            next_seq_no: AtomicI64::new(max_seq),
            ca,
            breakpoints,
            rewrite_engine,
            vault,
            record_tx,
            on_intercept_event,
            bound_port: AtomicU64::new(0),
            ca_trust_state: RwLock::new(initial_trust),
            spki_browser_launched: AtomicBool::new(false),
        });

        let inner = Arc::new(CaptureManagerInner {
            store: store.clone(),
            os_backend,
            app: app.clone(),
            shared: Arc::clone(&shared),
            server: AsyncMutex::new(None),
            sys_proxy_enabled: AtomicBool::new(false),
            sys_proxy_taken_over_by_session: AtomicBool::new(false),
            active_snapshot: RwLock::new(None),
            stale_snapshot: RwLock::new(stale),
            sys_proxy_override_interface: RwLock::new(None),
            ca_trust_cache: RwLock::new(initial_trust),
            shutdown_started: AtomicBool::new(false),
            ingest_shutdown_tx,
            ingest_task: AsyncMutex::new(None),
        });

        let task = spawn_ingest_worker(store, Arc::clone(&shared), app, record_rx, ingest_shutdown_rx);
        *inner.ingest_task.lock().await = Some(task);

        let manager = Self { inner };
        manager.broadcast_status_and_sync_shell();
        Ok(manager)
    }

    #[must_use]
    pub fn get_settings(&self) -> CaptureSettings {
        self.inner.shared.snapshot_settings()
    }

    #[must_use]
    pub fn get_status(&self) -> CaptureStatus {
        let settings = self.inner.shared.snapshot_settings();
        let bound_port = self.inner.shared.bound_port.load(Ordering::Relaxed) as u16;
        let running = bound_port > 0;
        CaptureStatus {
            running,
            port: if running { bound_port } else { settings.port },
            bind_host: settings.bind_host,
            recording_paused: self.inner.shared.recording_paused.load(Ordering::Relaxed),
            system_proxy_enabled: self.inner.sys_proxy_enabled.load(Ordering::Relaxed),
            active_upstream_proxy: self.inner.shared.active_upstream_proxy(),
            breakpoints_enabled: self.inner.shared.breakpoints.is_enabled(),
            intercept_request_enabled: self.inner.shared.breakpoints.is_request_enabled(),
            intercept_response_enabled: self.inner.shared.breakpoints.is_response_enabled(),
            breakpoint_scope: self.inner.shared.breakpoints.scope(),
            pending_intercept_count: self.inner.shared.breakpoints.pending_count(),
            stale_proxy_snapshot: self
                .inner
                .stale_snapshot
                .read()
                .ok()
                .and_then(|g| g.clone()),
            total_captured: self.inner.shared.total_captured.load(Ordering::Relaxed),
            dropped_samples: self.inner.shared.dropped_samples.load(Ordering::Relaxed),
            ca_trust_state: self
                .inner
                .ca_trust_cache
                .read()
                .map(|g| *g)
                .unwrap_or(CaTrustState::Unknown),
            https_mitm_active: self.inner.shared.is_https_mitm_active(),
            sys_proxy_override_interface: self
                .inner
                .sys_proxy_override_interface
                .read()
                .ok()
                .and_then(|g| g.clone()),
        }
    }

    fn sync_ca_trust(&self, state: CaTrustState) {
        if let Ok(mut w) = self.inner.ca_trust_cache.write() {
            *w = state;
        }
        if let Ok(mut w) = self.inner.shared.ca_trust_state.write() {
            *w = state;
        }
    }

    #[must_use]
    pub fn menu_state(&self) -> CaptureMenuState {
        let status = self.get_status();
        CaptureMenuState {
            running: status.running,
            port: status.port,
            system_proxy_enabled: status.system_proxy_enabled,
            recording_paused: status.recording_paused,
            breakpoints_enabled: status.breakpoints_enabled,
            pending_count: status.pending_intercept_count,
        }
    }

    /// Starts the local capture proxy listener (optionally applying `auto_system_proxy`).
    pub async fn start(&self) -> Result<CaptureStatus, DesktopHostError> {
        let settings = self.get_settings();
        settings.validate()?;
        self.inner.shared.ca.ensure_loaded()?;

        {
            let mut guard = self.inner.server.lock().await;
            if guard.is_none() {
                let handle = ProxyServerHandle::start(
                    &settings.bind_host,
                    settings.port,
                    Arc::clone(&self.inner.shared),
                )
                .await?;
                *guard = Some(handle);
            }
        }

        self.sync_ca_trust(self.inner.shared.ca.probe_os_trust());

        if settings.auto_system_proxy && !self.inner.sys_proxy_enabled.load(Ordering::Relaxed) {
            let _ = self.set_system_proxy(true).await;
        }

        self.broadcast_status_and_sync_shell();
        Ok(self.get_status())
    }

    /// Starts the capture proxy on an explicit port (primarily for isolated tests with `port = 0`).
    pub async fn start_on_port(&self, port: u16) -> Result<CaptureStatus, DesktopHostError> {
        let settings = self.get_settings();
        self.inner.shared.ca.ensure_loaded()?;
        let mut guard = self.inner.server.lock().await;
        if let Some(old) = guard.take() {
            old.stop().await;
        }
        let handle = ProxyServerHandle::start(
            &settings.bind_host,
            port,
            Arc::clone(&self.inner.shared),
        )
        .await?;
        *guard = Some(handle);
        drop(guard);
        self.broadcast_status_and_sync_shell();
        Ok(self.get_status())
    }

    /// Stops the capture proxy listener, resumes any pending breakpoints, and restores system proxy.
    pub async fn stop(&self) -> Result<CaptureStatus, DesktopHostError> {
        self.inner.shared.breakpoints.resume_all();

        let maybe_server = self.inner.server.lock().await.take();
        if let Some(server) = maybe_server {
            server.stop().await;
        }
        self.inner.shared.bound_port.store(0, Ordering::SeqCst);
        self.inner
            .shared
            .spki_browser_launched
            .store(false, Ordering::SeqCst);

        if self.inner.sys_proxy_enabled.load(Ordering::Relaxed) {
            let _ = self.set_system_proxy(false).await;
        }

        self.broadcast_status_and_sync_shell();
        Ok(self.get_status())
    }

    pub fn set_recording_paused(&self, paused: bool) -> CaptureStatus {
        self.inner
            .shared
            .recording_paused
            .store(paused, Ordering::Release);
        self.broadcast_status_and_sync_shell();
        self.get_status()
    }

    /// Saves updated settings; if running and port changed, atomically rebinds and refreshes system proxy.
    pub async fn update_settings(
        &self,
        new_settings: CaptureSettings,
    ) -> Result<CaptureStatus, DesktopHostError> {
        new_settings.validate()?;
        let old_settings = self.get_settings();
        let bind_changed =
            old_settings.port != new_settings.port || old_settings.bind_host != new_settings.bind_host;

        let mut rebind_err: Option<DesktopHostError> = None;
        if bind_changed {
            let mut server_guard = self.inner.server.lock().await;
            if let Some(old_server) = server_guard.take() {
                let old_port = old_server.port();
                let new_server = if old_settings.bind_host == new_settings.bind_host {
                    match ProxyServerHandle::start(
                        &new_settings.bind_host,
                        new_settings.port,
                        Arc::clone(&self.inner.shared),
                    )
                    .await
                    {
                        Ok(s) => {
                            old_server.stop().await;
                            s
                        }
                        Err(err) => {
                            *server_guard = Some(old_server);
                            return Err(err);
                        }
                    }
                } else {
                    old_server.stop().await;
                    match ProxyServerHandle::start(
                        &new_settings.bind_host,
                        new_settings.port,
                        Arc::clone(&self.inner.shared),
                    )
                    .await
                    {
                        Ok(s) => s,
                        Err(err) => {
                            if let Ok(restored) = ProxyServerHandle::start(
                                &old_settings.bind_host,
                                old_port,
                                Arc::clone(&self.inner.shared),
                            )
                            .await
                            {
                                *server_guard = Some(restored);
                            } else {
                                self.inner.shared.bound_port.store(0, Ordering::SeqCst);
                            }
                            return Err(err);
                        }
                    }
                };

                // If system proxy is currently taken over, refresh OS proxy atomically; roll back on error.
                if self.inner.sys_proxy_enabled.load(Ordering::Relaxed) {
                    let active_snap = self
                        .inner
                        .active_snapshot
                        .read()
                        .ok()
                        .and_then(|g| g.clone());
                    if let Some(snap) = active_snap {
                        if let Ok(os_state) =
                            serde_json::from_str::<SystemProxyState>(&snap.original_state_json)
                        {
                            let backend = Arc::clone(&self.inner.os_backend);
                            let bind = local_proxy_host(&new_settings.bind_host).to_string();
                            let port = new_server.port();
                            let bypass = effective_bypass_domains(&new_settings);
                            let apply_res = tokio::task::spawn_blocking(move || {
                                backend.apply_proxy(&os_state, &bind, port, &bypass)
                            })
                            .await
                            .unwrap_or_else(|e| {
                                Err(DesktopHostError::internal(
                                    format!("刷新系统代理线程异常：{e}"),
                                    format!("System proxy refresh task panicked: {e}"),
                                ))
                            });

                            if let Err(err) = apply_res {
                                // Roll back listener to old port.
                                new_server.stop().await;
                                if let Ok(rolled) = ProxyServerHandle::start(
                                    &old_settings.bind_host,
                                    old_port,
                                    Arc::clone(&self.inner.shared),
                                )
                                .await
                                {
                                    *server_guard = Some(rolled);
                                }
                                rebind_err = Some(DesktopHostError::new(
                                    "capture.port_rebind_rollback",
                                    format!("同步刷新系统代理端口失败，已自动回滚至端口 {old_port}：{}", err.message_zh),
                                    format!("Failed to refresh system proxy port; rolled back to port {old_port}: {}", err.message_en),
                                ));
                            } else {
                                *server_guard = Some(new_server);
                                let _ = self
                                    .inner
                                    .store
                                    .update_active_snapshot_port(port)
                                    .await;
                                if let Ok(mut w) = self.inner.active_snapshot.write() {
                                    if let Some(s) = w.as_mut() {
                                        s.captured_port = port;
                                    }
                                }
                            }
                        } else {
                            *server_guard = Some(new_server);
                        }
                    } else {
                        *server_guard = Some(new_server);
                    }
                } else {
                    *server_guard = Some(new_server);
                }
            }
        }

        if let Some(err) = rebind_err {
            self.broadcast_status_and_sync_shell();
            return Err(err);
        }

        self.inner.store.save_settings(&new_settings).await?;
        self.inner
            .shared
            .breakpoints
            .set_scope(new_settings.breakpoint_scope);
        self.inner
            .shared
            .breakpoints
            .set_skip_static_assets(new_settings.breakpoint_skip_static_assets);
        if let Ok(mut w) = self.inner.shared.settings.write() {
            *w = new_settings.clone();
        }

        let bypass_changed = old_settings.capture_loopback != new_settings.capture_loopback
            || old_settings.bypass_domains != new_settings.bypass_domains;
        if !bind_changed && bypass_changed && self.inner.sys_proxy_enabled.load(Ordering::Relaxed) {
            let active_snap = self
                .inner
                .active_snapshot
                .read()
                .ok()
                .and_then(|g| g.clone());
            if let Some(snap) = active_snap {
                if let Ok(os_state) =
                    serde_json::from_str::<SystemProxyState>(&snap.original_state_json)
                {
                    let backend = Arc::clone(&self.inner.os_backend);
                    let bind = local_proxy_host(&new_settings.bind_host).to_string();
                    let bound = self.inner.shared.bound_port.load(Ordering::Relaxed) as u16;
                    let port = if bound > 0 { bound } else { new_settings.port };
                    let bypass = effective_bypass_domains(&new_settings);
                    let backend_check = Arc::clone(&backend);
                    let _ = tokio::task::spawn_blocking(move || {
                        backend.apply_proxy(&os_state, &bind, port, &bypass)
                    })
                    .await;
                    let override_iface = tokio::task::spawn_blocking(move || {
                        backend_check.detect_proxy_override_interface(port)
                    })
                    .await
                    .ok()
                    .flatten();
                    if let Ok(mut w) = self.inner.sys_proxy_override_interface.write() {
                        *w = override_iface;
                    }
                }
            }
        }

        self.broadcast_status_and_sync_shell();
        Ok(self.get_status())
    }

    /// Toggles OS system proxy takeover with pre-takeover snapshotting and upstream proxy detection.
    pub async fn set_system_proxy(&self, enabled: bool) -> Result<CaptureStatus, DesktopHostError> {
        if enabled {
            let settings = self.get_settings();
            if self.inner.shared.bound_port.load(Ordering::Relaxed) == 0 {
                settings.validate()?;
                self.inner.shared.ca.ensure_loaded()?;
                let mut guard = self.inner.server.lock().await;
                if guard.is_none() {
                    let handle = ProxyServerHandle::start(
                        &settings.bind_host,
                        settings.port,
                        Arc::clone(&self.inner.shared),
                    )
                    .await?;
                    *guard = Some(handle);
                }
                drop(guard);
                self.sync_ca_trust(self.inner.shared.ca.probe_os_trust());
            }
            let active_port = {
                let bound = self.inner.shared.bound_port.load(Ordering::Relaxed) as u16;
                if bound > 0 { bound } else { settings.port }
            };
            let backend = Arc::clone(&self.inner.os_backend);
            let os_state = tokio::task::spawn_blocking(move || backend.snapshot_current())
                .await
                .map_err(|e| {
                    DesktopHostError::internal(
                        format!("读取系统代理快照线程异常：{e}"),
                        format!("System proxy snapshot task panicked: {e}"),
                    )
                })??;

            let detected_upstream = extract_detected_upstream_proxy(&os_state, active_port);
            if let Ok(mut w) = self.inner.shared.detected_upstream_proxy.write() {
                *w = detected_upstream.clone();
            }

            let service_names: Vec<String> =
                os_state.services.iter().map(|s| s.name.clone()).collect();
            let snapshot = SysProxySnapshot {
                id: Uuid::new_v4().to_string(),
                platform: os_state.platform.clone(),
                service_or_scope: service_names.join(", "),
                original_state_json: serde_json::to_string(&os_state).unwrap_or_else(|_| "{}".to_string()),
                captured_port: active_port,
                upstream_proxy_url: detected_upstream,
                active: true,
                created_at_utc: Utc::now().to_rfc3339(),
            };
            self.inner.store.save_proxy_snapshot(&snapshot).await?;

            let backend_apply = Arc::clone(&self.inner.os_backend);
            let bind_host = local_proxy_host(&settings.bind_host).to_string();
            let bypass = effective_bypass_domains(&settings);
            let os_state_apply = os_state.clone();
            let apply_res = tokio::task::spawn_blocking(move || {
                backend_apply.apply_proxy(&os_state_apply, &bind_host, active_port, &bypass)
            })
            .await
            .map_err(|e| {
                DesktopHostError::internal(
                    format!("接管系统代理线程异常：{e}"),
                    format!("System proxy apply task panicked: {e}"),
                )
            })?;

            if let Err(err) = apply_res {
                let _ = self
                    .inner
                    .store
                    .mark_proxy_snapshot_inactive(Some(&snapshot.id))
                    .await;
                return Err(err);
            }

            if let Ok(mut w) = self.inner.active_snapshot.write() {
                *w = Some(snapshot);
            }
            if let Ok(mut w) = self.inner.stale_snapshot.write() {
                *w = None;
            }
            let backend_probe = Arc::clone(&self.inner.os_backend);
            let override_iface = tokio::task::spawn_blocking(move || {
                backend_probe.detect_proxy_override_interface(active_port)
            })
            .await
            .ok()
            .flatten();
            if let Ok(mut w) = self.inner.sys_proxy_override_interface.write() {
                *w = override_iface;
            }
            self.inner.sys_proxy_enabled.store(true, Ordering::SeqCst);
            self.inner
                .sys_proxy_taken_over_by_session
                .store(true, Ordering::SeqCst);
        } else {
            let snap_opt = self
                .inner
                .active_snapshot
                .read()
                .ok()
                .and_then(|g| g.clone());
            let snap_opt = match snap_opt {
                Some(s) => Some(s),
                None => self.inner.store.get_active_proxy_snapshot().await?,
            };
            if let Some(snap) = snap_opt {
                self.restore_snapshot_internal(&snap).await?;
            }
            if let Ok(mut w) = self.inner.active_snapshot.write() {
                *w = None;
            }
            if let Ok(mut w) = self.inner.stale_snapshot.write() {
                *w = None;
            }
            if let Ok(mut w) = self.inner.sys_proxy_override_interface.write() {
                *w = None;
            }
            self.inner.sys_proxy_enabled.store(false, Ordering::SeqCst);
            self.inner
                .sys_proxy_taken_over_by_session
                .store(false, Ordering::SeqCst);
        }

        self.broadcast_status_and_sync_shell();
        Ok(self.get_status())
    }

    pub async fn detect_upstream_proxy(&self) -> Result<Option<String>, DesktopHostError> {
        let port = self.get_status().port;
        let backend = Arc::clone(&self.inner.os_backend);
        let os_state = tokio::task::spawn_blocking(move || backend.snapshot_current())
            .await
            .map_err(|e| {
                DesktopHostError::internal(
                    format!("探测上游代理线程异常：{e}"),
                    format!("Upstream proxy detection task panicked: {e}"),
                )
            })??;
        let detected = extract_detected_upstream_proxy(&os_state, port);
        if let Ok(mut w) = self.inner.shared.detected_upstream_proxy.write() {
            *w = detected.clone();
        }
        self.broadcast_status_and_sync_shell();
        Ok(detected)
    }

    #[must_use]
    pub fn check_stale_proxy_snapshot(&self) -> Option<SysProxySnapshot> {
        self.inner
            .stale_snapshot
            .read()
            .ok()
            .and_then(|g| g.clone())
    }

    pub async fn restore_stale_proxy(&self) -> Result<CaptureStatus, DesktopHostError> {
        let snap_opt = self
            .inner
            .stale_snapshot
            .read()
            .ok()
            .and_then(|g| g.clone());
        let snap_opt = match snap_opt {
            Some(s) => Some(s),
            None => self.inner.store.get_active_proxy_snapshot().await?,
        };
        if let Some(snap) = snap_opt {
            self.restore_snapshot_internal(&snap).await?;
        }
        if let Ok(mut w) = self.inner.stale_snapshot.write() {
            *w = None;
        }
        if let Ok(mut w) = self.inner.sys_proxy_override_interface.write() {
            *w = None;
        }
        self.inner.sys_proxy_enabled.store(false, Ordering::SeqCst);
        self.broadcast_status_and_sync_shell();
        Ok(self.get_status())
    }

    pub async fn dismiss_stale_proxy(&self) -> Result<CaptureStatus, DesktopHostError> {
        self.inner.store.mark_proxy_snapshot_inactive(None).await?;
        if let Ok(mut w) = self.inner.stale_snapshot.write() {
            *w = None;
        }
        self.broadcast_status_and_sync_shell();
        Ok(self.get_status())
    }

    pub fn get_ca_info(&self) -> Result<CaInfo, DesktopHostError> {
        let info = self.inner.shared.ca.ca_info()?;
        self.sync_ca_trust(info.trust_state);
        Ok(info)
    }

    pub fn check_ca_trust(&self) -> CaTrustState {
        let state = self.inner.shared.ca.probe_os_trust();
        self.sync_ca_trust(state);
        self.broadcast_status_and_sync_shell();
        state
    }

    pub fn regenerate_ca(&self) -> Result<CaInfo, DesktopHostError> {
        let info = self.inner.shared.ca.regenerate()?;
        self.sync_ca_trust(info.trust_state);
        self.broadcast_status_and_sync_shell();
        Ok(info)
    }

    pub fn export_ca(&self, dest_path: &Path) -> Result<CaInfo, DesktopHostError> {
        let info = self.inner.shared.ca.export_public_cert(dest_path)?;
        self.sync_ca_trust(info.trust_state);
        self.broadcast_status_and_sync_shell();
        Ok(info)
    }

    pub async fn add_domain_rule(
        &self,
        list_kind: &str,
        pattern: &str,
    ) -> Result<CaptureSettings, DesktopHostError> {
        let normalized = normalize_host(pattern);
        if normalized.is_empty() {
            return Err(DesktopHostError::invalid_input(
                "域名规则不能为空",
                "Domain pattern must not be empty",
            ));
        }
        let mut settings = self.get_settings();
        let target = match list_kind {
            "whitelist" => &mut settings.decrypt_whitelist,
            "blacklist" => &mut settings.decrypt_blacklist,
            "bypass" => &mut settings.bypass_domains,
            _ => {
                return Err(DesktopHostError::invalid_input(
                    "未知域名列表类型",
                    "Unknown domain list kind",
                ));
            }
        };
        if !target.iter().any(|existing| normalize_host(existing) == normalized) {
            target.push(pattern.trim().to_string());
        }
        self.inner.store.save_settings(&settings).await?;
        if let Ok(mut w) = self.inner.shared.settings.write() {
            *w = settings.clone();
        }
        Ok(settings)
    }

    pub async fn remove_domain_rule(
        &self,
        list_kind: &str,
        pattern: &str,
    ) -> Result<CaptureSettings, DesktopHostError> {
        let normalized = normalize_host(pattern);
        let mut settings = self.get_settings();
        let target = match list_kind {
            "whitelist" => &mut settings.decrypt_whitelist,
            "blacklist" => &mut settings.decrypt_blacklist,
            "bypass" => &mut settings.bypass_domains,
            _ => {
                return Err(DesktopHostError::invalid_input(
                    "未知域名列表类型",
                    "Unknown domain list kind",
                ));
            }
        };
        target.retain(|existing| normalize_host(existing) != normalized);
        self.inner.store.save_settings(&settings).await?;
        if let Ok(mut w) = self.inner.shared.settings.write() {
            *w = settings.clone();
        }
        Ok(settings)
    }

    pub async fn list_breakpoints(&self) -> Result<Vec<CaptureBreakpointRule>, DesktopHostError> {
        self.inner.store.list_breakpoints().await
    }

    pub async fn save_breakpoint(
        &self,
        rule: CaptureBreakpointRule,
    ) -> Result<Vec<CaptureBreakpointRule>, DesktopHostError> {
        BreakpointEngine::validate_rule(&rule)?;
        self.inner.store.save_breakpoint(&rule).await?;
        let rules = self.inner.store.list_breakpoints().await?;
        self.inner.shared.breakpoints.replace_rules(rules.clone())?;
        Ok(rules)
    }

    pub async fn delete_breakpoint(
        &self,
        id: &str,
    ) -> Result<Vec<CaptureBreakpointRule>, DesktopHostError> {
        self.inner.store.delete_breakpoint(id).await?;
        let rules = self.inner.store.list_breakpoints().await?;
        self.inner.shared.breakpoints.replace_rules(rules.clone())?;
        Ok(rules)
    }

    pub fn set_breakpoints_enabled(&self, enabled: bool) -> CaptureStatus {
        let released = self.inner.shared.breakpoints.set_enabled(enabled);
        if released > 0 {
            let remaining = self.inner.shared.breakpoints.pending_count();
            (self.inner.shared.on_intercept_event)(None, remaining);
        }
        self.broadcast_status_and_sync_shell();
        self.get_status()
    }

    pub async fn set_intercept_modes(
        &self,
        intercept_request: bool,
        intercept_response: bool,
        scope: Option<BreakpointScope>,
    ) -> Result<CaptureStatus, DesktopHostError> {
        if let Some(next_scope) = scope {
            let mut settings = self.get_settings();
            if settings.breakpoint_scope != next_scope {
                settings.breakpoint_scope = next_scope;
                self.inner.store.save_settings(&settings).await?;
                if let Ok(mut w) = self.inner.shared.settings.write() {
                    *w = settings;
                }
            }
            self.inner.shared.breakpoints.set_scope(next_scope);
        }
        let released = self
            .inner
            .shared
            .breakpoints
            .set_intercept_modes(intercept_request, intercept_response);
        if released > 0 {
            let remaining = self.inner.shared.breakpoints.pending_count();
            (self.inner.shared.on_intercept_event)(None, remaining);
        }
        self.broadcast_status_and_sync_shell();
        Ok(self.get_status())
    }

    #[must_use]
    pub fn list_pending_intercepts(&self) -> Vec<PendingIntercept> {
        self.inner.shared.breakpoints.list_pending()
    }

    pub fn resolve_intercept(
        &self,
        intercept_id: &str,
        resolution: InterceptResolution,
    ) -> Result<usize, DesktopHostError> {
        let remaining = self
            .inner
            .shared
            .breakpoints
            .resolve(intercept_id, resolution)?;
        (self.inner.shared.on_intercept_event)(None, remaining);
        self.broadcast_status_and_sync_shell();
        Ok(remaining)
    }

    pub fn resume_all_intercepts(&self) -> usize {
        let released = self.inner.shared.breakpoints.resume_all();
        (self.inner.shared.on_intercept_event)(None, 0);
        self.broadcast_status_and_sync_shell();
        released
    }

    #[must_use]
    pub fn list_rewrite_rules(&self) -> Vec<CaptureRewriteRule> {
        self.inner.shared.rewrite_engine.list_rules()
    }

    pub async fn save_rewrite_rule(
        &self,
        rule: CaptureRewriteRule,
    ) -> Result<Vec<CaptureRewriteRule>, DesktopHostError> {
        RewriteEngine::validate_rule(&rule)?;
        self.inner.store.save_rewrite_rule(&rule).await?;
        let rules = self.inner.store.list_rewrite_rules().await?;
        self.inner.shared.rewrite_engine.replace_rules(rules.clone())?;
        Ok(rules)
    }

    pub async fn delete_rewrite_rule(
        &self,
        id: &str,
    ) -> Result<Vec<CaptureRewriteRule>, DesktopHostError> {
        self.inner.store.delete_rewrite_rule(id).await?;
        let rules = self.inner.store.list_rewrite_rules().await?;
        self.inner.shared.rewrite_engine.replace_rules(rules.clone())?;
        Ok(rules)
    }

    #[must_use]
    pub fn get_lan_info(&self) -> CaptureLanInfo {
        let settings = self.get_settings();
        let status = self.get_status();
        let lan_ips = detect_lan_ipv4_addresses();
        let primary_ip = lan_ips
            .first()
            .cloned()
            .unwrap_or_else(|| "127.0.0.1".to_string());
        let lan_enabled = is_lan_bind_host(&settings.bind_host);
        CaptureLanInfo {
            lan_ips,
            port: status.port,
            bind_host: settings.bind_host,
            lan_enabled,
            cert_page_url: format!("http://{primary_ip}:{}/cert", status.port),
            cert_download_url: format!("http://{primary_ip}:{}/ca.crt", status.port),
        }
    }

    pub async fn list_entries(
        &self,
        filter: CaptureListFilter,
    ) -> Result<Vec<CaptureEntrySummary>, DesktopHostError> {
        self.inner.store.list_entries(&filter).await
    }

    pub async fn get_entry_detail(
        &self,
        id: &str,
    ) -> Result<Option<CaptureEntryDetail>, DesktopHostError> {
        self.inner.store.get_entry_detail(id).await
    }

    pub async fn delete_entries(&self, ids: Vec<String>) -> Result<u64, DesktopHostError> {
        self.inner.store.delete_entries(&ids).await
    }

    pub async fn delete_entries_by_host(&self, host: &str) -> Result<u64, DesktopHostError> {
        self.inner.store.delete_entries_by_host(host).await
    }

    pub async fn clear_entries(&self) -> Result<u64, DesktopHostError> {
        let removed = self.inner.store.clear_entries().await?;
        self.inner.shared.total_captured.store(0, Ordering::Relaxed);
        self.broadcast_status_and_sync_shell();
        Ok(removed)
    }

    pub async fn replay_entry(
        &self,
        entry_id: &str,
        skip_breakpoints: bool,
    ) -> Result<CaptureEntryDetail, DesktopHostError> {
        let settings = self.get_settings();
        let bound_port = self.inner.shared.bound_port.load(Ordering::Relaxed) as u16;
        let capture_proxy_url = (bound_port > 0)
            .then(|| format!("http://{}:{bound_port}", local_proxy_host(&settings.bind_host)));
        let upstream_proxy_url = self.inner.shared.active_upstream_proxy();
        let shared = Arc::clone(&self.inner.shared);

        let (detail, record) = replay_single_entry(
            &self.inner.store,
            &settings,
            capture_proxy_url.as_deref(),
            upstream_proxy_url.as_deref(),
            entry_id,
            skip_breakpoints,
            move || shared.next_seq_no.fetch_add(1, Ordering::Relaxed) + 1,
        )
        .await?;

        let _ = self
            .inner
            .store
            .insert_entries_batch(std::slice::from_ref(&record), settings.sqlite_max_entries)
            .await;
        if let Some(app) = &self.inner.app {
            let _ = app.emit(EVENT_CAPTURE_ENTRY_BATCH, &vec![detail.summary.clone()]);
        }
        Ok(detail)
    }

    pub async fn replay_advanced(
        &self,
        req: ReplayAdvancedRequest,
    ) -> Result<ReplayAdvancedReport, DesktopHostError> {
        let settings = self.get_settings();
        let bound_port = self.inner.shared.bound_port.load(Ordering::Relaxed) as u16;
        let capture_proxy_url = (bound_port > 0)
            .then(|| format!("http://{}:{bound_port}", local_proxy_host(&settings.bind_host)));
        let upstream_proxy_url = self.inner.shared.active_upstream_proxy();

        let shared_seq = Arc::clone(&self.inner.shared);
        let shared_emit = Arc::clone(&self.inner.shared);
        let report = run_replay_advanced(
            self.inner.store.clone(),
            settings,
            capture_proxy_url,
            upstream_proxy_url,
            req,
            Arc::new(move || shared_seq.next_seq_no.fetch_add(1, Ordering::Relaxed) + 1),
            Arc::new(move |rec| {
                let _ = shared_emit.record_tx.try_send(rec);
            }),
        )
        .await?;
        Ok(report)
    }

    pub async fn export_har(
        &self,
        ids: Option<Vec<String>>,
        filter: Option<CaptureListFilter>,
        redact_sensitive: bool,
    ) -> Result<String, DesktopHostError> {
        self.inner
            .store
            .export_har(ids.as_deref(), filter.as_ref(), redact_sensitive)
            .await
    }

    pub async fn import_har(
        &self,
        har_json: &str,
    ) -> Result<Vec<CaptureEntrySummary>, DesktopHostError> {
        let max_rows = self.get_settings().sqlite_max_entries;
        let summaries = self.inner.store.import_har(har_json, max_rows).await?;
        if let Some(app) = &self.inner.app {
            if !summaries.is_empty() {
                let _ = app.emit(EVENT_CAPTURE_ENTRY_BATCH, &summaries);
            }
        }
        Ok(summaries)
    }

    /// Ensures the capture proxy is listening (starting it on the configured port if stopped)
    /// and launches an isolated Chromium-based browser window wired directly to the capture proxy.
    /// Works even when Clash/VPN TUN mode overrides the OS system proxy.
    pub async fn launch_capture_browser(&self) -> Result<String, DesktopHostError> {
        let status = if self.inner.shared.bound_port.load(Ordering::Relaxed) == 0 {
            self.start().await?
        } else {
            self.get_status()
        };
        let spki = self.inner.shared.ca.root_spki_sha256_base64()?;
        let proxy_url = format!("http://{}:{}", local_proxy_host(&status.bind_host), status.port);
        let profile_dir = self.inner.shared.ca.capture_root().join("browser-profile");
        std::fs::create_dir_all(&profile_dir).map_err(|err| {
            DesktopHostError::io(
                "创建独立抓包浏览器配置目录失败",
                "Failed to create isolated capture browser profile directory",
                err,
            )
        })?;

        let (browser_name, binary_path) = detect_capture_browser().ok_or_else(|| {
            DesktopHostError::new(
                "capture.browser_not_found",
                "未检测到支持的 Chromium 浏览器（Chrome / Edge / Brave / Chromium），请安装后重试或改用「代理终端」",
                "No supported Chromium browser (Chrome / Edge / Brave / Chromium) was found; install one or use Proxy Terminal instead",
            )
        })?;

        let mut cmd = std::process::Command::new(&binary_path);
        cmd.args([
            format!("--proxy-server={proxy_url}"),
            format!("--ignore-certificate-errors-spki-list={spki}"),
            format!("--user-data-dir={}", profile_dir.display()),
            "--no-first-run".to_string(),
            "--no-default-browser-check".to_string(),
            "about:blank".to_string(),
        ]);
        cmd.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        cmd.spawn().map_err(|err| {
            DesktopHostError::new(
                "capture.browser_launch_failed",
                format!("启动抓包浏览器 {browser_name} 失败：{err}"),
                format!("Failed to launch capture browser {browser_name}: {err}"),
            )
        })?;

        self.inner
            .shared
            .spki_browser_launched
            .store(true, Ordering::SeqCst);
        self.broadcast_status_and_sync_shell();
        Ok(browser_name)
    }

    /// Ensures the capture proxy is listening and opens a native terminal window preconfigured
    /// with `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` pointing at the capture proxy.
    pub async fn launch_capture_terminal(&self) -> Result<String, DesktopHostError> {
        let status = if self.inner.shared.bound_port.load(Ordering::Relaxed) == 0 {
            self.start().await?
        } else {
            self.get_status()
        };
        let settings = self.get_settings();
        let proxy_url = format!("http://{}:{}", local_proxy_host(&status.bind_host), status.port);
        let no_proxy = if settings.capture_loopback {
            ""
        } else {
            "localhost,127.0.0.1,::1"
        };

        #[cfg(target_os = "macos")]
        {
            let capture_root = self.inner.shared.ca.capture_root();
            std::fs::create_dir_all(&capture_root).map_err(|err| {
                DesktopHostError::io(
                    "创建抓包运行目录失败",
                    "Failed to create capture runtime directory",
                    err,
                )
            })?;
            let script_path = capture_root.join("simmock-proxy-shell.command");
            let script_content = build_proxy_terminal_script(&proxy_url, no_proxy);
            write_executable_script(&script_path, &script_content)?;
            std::process::Command::new("open")
                .args(["-a", "Terminal"])
                .arg(&script_path)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .map_err(|err| {
                    DesktopHostError::new(
                        "capture.terminal_launch_failed",
                        format!("打开代理终端失败：{err}"),
                        format!("Failed to open proxy terminal: {err}"),
                    )
                })?;
            Ok("Terminal".to_string())
        }
        #[cfg(target_os = "windows")]
        {
            let cmd_line = format!(
                "set HTTP_PROXY={proxy_url}&& set HTTPS_PROXY={proxy_url}&& set ALL_PROXY={proxy_url}&& set NO_PROXY={no_proxy}&& echo SimMock Capture Proxy Terminal -^> {proxy_url}"
            );
            std::process::Command::new("cmd")
                .args(["/C", "start", "cmd", "/K", &cmd_line])
                .spawn()
                .map_err(|err| {
                    DesktopHostError::new(
                        "capture.terminal_launch_failed",
                        format!("打开代理终端失败：{err}"),
                        format!("Failed to open proxy terminal: {err}"),
                    )
                })?;
            Ok("CMD".to_string())
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            let capture_root = self.inner.shared.ca.capture_root();
            std::fs::create_dir_all(&capture_root).map_err(|err| {
                DesktopHostError::io(
                    "创建抓包运行目录失败",
                    "Failed to create capture runtime directory",
                    err,
                )
            })?;
            let script_path = capture_root.join("simmock-proxy-shell.sh");
            let script_content = build_proxy_terminal_script(&proxy_url, no_proxy);
            write_executable_script(&script_path, &script_content)?;
            let script_str = script_path.to_string_lossy().to_string();
            for (term, args) in [
                ("x-terminal-emulator", vec!["-e", script_str.as_str()]),
                ("gnome-terminal", vec!["--", script_str.as_str()]),
                ("konsole", vec!["-e", script_str.as_str()]),
            ] {
                if std::process::Command::new(term).args(&args).spawn().is_ok() {
                    return Ok(term.to_string());
                }
            }
            Err(DesktopHostError::new(
                "capture.terminal_not_found",
                "未检测到可用终端模拟器，请复制环境变量命令手动运行",
                "No supported terminal emulator found; copy the env command and run it manually",
            ))
        }
    }

    /// Graceful host shutdown: releases breakpoints, stops proxy, flushes DB queue, restores OS
    /// proxy (within 2s timeout), and clears entries if `clear_on_exit` is enabled.
    ///
    /// Performs zero main-thread UI/tray calls to avoid deadlocking with the Tauri event loop.
    pub async fn shutdown(&self) {
        self.inner.shutdown_started.store(true, Ordering::SeqCst);
        self.inner.shared.breakpoints.resume_all();

        if let Some(server) = self.inner.server.lock().await.take() {
            server.stop().await;
        }
        self.inner.shared.bound_port.store(0, Ordering::SeqCst);
        self.inner
            .shared
            .spki_browser_launched
            .store(false, Ordering::SeqCst);

        let _ = self.inner.ingest_shutdown_tx.send(true);
        if let Some(mut task) = self.inner.ingest_task.lock().await.take() {
            if tokio::time::timeout(Duration::from_secs(1), &mut task)
                .await
                .is_err()
            {
                task.abort();
            }
        }

        if self
            .inner
            .sys_proxy_taken_over_by_session
            .load(Ordering::SeqCst)
        {
            let snap_opt = self
                .inner
                .active_snapshot
                .read()
                .ok()
                .and_then(|g| g.clone());
            if let Some(snap) = snap_opt {
                let _ = tokio::time::timeout(
                    Duration::from_secs(2),
                    self.restore_snapshot_internal(&snap),
                )
                .await;
            }
            self.inner.sys_proxy_enabled.store(false, Ordering::SeqCst);
            self.inner
                .sys_proxy_taken_over_by_session
                .store(false, Ordering::SeqCst);
        }

        if self.get_settings().clear_on_exit {
            let _ = self.inner.store.clear_entries().await;
        }
    }

    async fn restore_snapshot_internal(
        &self,
        snapshot: &SysProxySnapshot,
    ) -> Result<(), DesktopHostError> {
        let os_state: SystemProxyState = serde_json::from_str(&snapshot.original_state_json)
            .map_err(|err| {
                DesktopHostError::internal(
                    format!("解析系统代理快照失败：{err}"),
                    format!("Failed to parse stored system proxy snapshot: {err}"),
                )
            })?;
        let backend = Arc::clone(&self.inner.os_backend);
        tokio::task::spawn_blocking(move || backend.restore_snapshot(&os_state))
            .await
            .map_err(|e| {
                DesktopHostError::internal(
                    format!("还原系统代理线程异常：{e}"),
                    format!("System proxy restore task panicked: {e}"),
                )
            })??;
        self.inner
            .store
            .mark_proxy_snapshot_inactive(Some(&snapshot.id))
            .await?;
        Ok(())
    }

    fn broadcast_status_and_sync_shell(&self) {
        if self.inner.shutdown_started.load(Ordering::SeqCst) {
            return;
        }
        let status = self.get_status();
        let Some(app) = &self.inner.app else {
            return;
        };
        let _ = app.emit(EVENT_CAPTURE_STATUS_CHANGED, &status);

        let menu_state = CaptureMenuState {
            running: status.running,
            port: status.port,
            system_proxy_enabled: status.system_proxy_enabled,
            recording_paused: status.recording_paused,
            breakpoints_enabled: status.breakpoints_enabled,
            pending_count: status.pending_intercept_count,
        };
        let tray_summary = TrayCaptureSummary {
            running: status.running,
            port: status.port,
            system_proxy_enabled: status.system_proxy_enabled,
            breakpoints_enabled: status.breakpoints_enabled,
            pending_count: status.pending_intercept_count,
            has_stale_proxy: status.stale_proxy_snapshot.is_some(),
        };

        if let Some(tray) = app.try_state::<TrayState>() {
            let locale = tray.current_locale();
            tray.sync_capture_status(Some(app), tray_summary);
            let _ = crate::menu::apply_app_menu_with_capture(app, locale, menu_state);
        }
    }
}

fn spawn_ingest_worker(
    store: CaptureStore,
    shared: Arc<ProxySharedContext>,
    app: Option<AppHandle>,
    mut rx: mpsc::Receiver<CaptureEntryRecord>,
    mut shutdown_rx: watch::Receiver<bool>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut db_buf: Vec<CaptureEntryRecord> = Vec::with_capacity(DB_FLUSH_BATCH_SIZE);
        let mut ipc_buf: Vec<CaptureEntrySummary> = Vec::with_capacity(IPC_FLUSH_BATCH_SIZE);
        let mut db_tick = tokio::time::interval(DB_FLUSH_INTERVAL);
        let mut ipc_tick = tokio::time::interval(IPC_FLUSH_INTERVAL);
        db_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        ipc_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            tokio::select! {
                biased;
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        while let Ok(rec) = rx.try_recv() {
                            db_buf.push(rec);
                        }
                        if !db_buf.is_empty() {
                            let max_rows = shared.snapshot_settings().sqlite_max_entries;
                            if let Err(err) = store.insert_entries_batch(&db_buf, max_rows).await {
                                eprintln!("[simmock-capture] failed to persist batch: {}", err.message_en);
                            }
                            db_buf.clear();
                        }
                        break;
                    }
                }
                maybe_rec = rx.recv() => {
                    match maybe_rec {
                        Some(rec) => {
                            ipc_buf.push(rec.detail.summary.clone());
                            db_buf.push(rec);
                            if db_buf.len() >= DB_FLUSH_BATCH_SIZE {
                                let max_rows = shared.snapshot_settings().sqlite_max_entries;
                                if let Err(err) = store.insert_entries_batch(&db_buf, max_rows).await {
                                    eprintln!("[simmock-capture] failed to persist batch: {}", err.message_en);
                                }
                                db_buf.clear();
                            }
                            if ipc_buf.len() >= IPC_FLUSH_BATCH_SIZE {
                                if let Some(handle) = &app {
                                    let _ = handle.emit(EVENT_CAPTURE_ENTRY_BATCH, &ipc_buf);
                                }
                                ipc_buf.clear();
                            }
                        }
                        None => break,
                    }
                }
                _ = db_tick.tick() => {
                    if !db_buf.is_empty() {
                        let max_rows = shared.snapshot_settings().sqlite_max_entries;
                        if let Err(err) = store.insert_entries_batch(&db_buf, max_rows).await {
                            eprintln!("[simmock-capture] failed to persist batch: {}", err.message_en);
                        }
                        db_buf.clear();
                    }
                }
                _ = ipc_tick.tick() => {
                    if !ipc_buf.is_empty() {
                        if let Some(handle) = &app {
                            let _ = handle.emit(EVENT_CAPTURE_ENTRY_BATCH, &ipc_buf);
                        }
                        ipc_buf.clear();
                    }
                }
            }
        }
    })
}

fn local_proxy_host(bind_host: &str) -> &str {
    match bind_host.trim() {
        "0.0.0.0" | "" => "127.0.0.1",
        "::" | "[::]" => "::1",
        other => other,
    }
}

fn is_lan_bind_host(bind_host: &str) -> bool {
    let trimmed = bind_host.trim();
    trimmed == "0.0.0.0"
        || trimmed == "::"
        || (!trimmed.is_empty()
            && !matches!(trimmed, "127.0.0.1" | "localhost" | "::1" | "[::1]"))
}

fn detect_lan_ipv4_addresses() -> Vec<String> {
    let mut ips: Vec<String> = Vec::new();
    for target in ["8.8.8.8:80", "1.1.1.1:80", "192.0.2.1:80"] {
        if let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0") {
            if sock.connect(target).is_ok() {
                if let Ok(local) = sock.local_addr() {
                    if let std::net::IpAddr::V4(v4) = local.ip() {
                        if !v4.is_loopback() && !v4.is_unspecified() {
                            let s = v4.to_string();
                            if !ips.contains(&s) {
                                ips.push(s);
                            }
                        }
                    }
                }
            }
        }
    }
    ips
}

fn detect_browser_binary_from_candidates(candidates: &[(&str, &str)]) -> Option<(String, String)> {
    for (name, bin_path) in candidates {
        let path = Path::new(bin_path);
        if path.is_file() {
            return Some(((*name).to_string(), (*bin_path).to_string()));
        }
    }
    None
}

fn detect_capture_browser() -> Option<(String, String)> {
    #[cfg(target_os = "macos")]
    {
        detect_browser_binary_from_candidates(&[
            (
                "Google Chrome",
                "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            ),
            (
                "Microsoft Edge",
                "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            ),
            (
                "Brave Browser",
                "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
            ),
            (
                "Chromium",
                "/Applications/Chromium.app/Contents/MacOS/Chromium",
            ),
        ])
    }
    #[cfg(target_os = "windows")]
    {
        let local_app = std::env::var("LOCALAPPDATA").unwrap_or_default();
        let chrome_local = format!(r"{local_app}\Google\Chrome\Application\chrome.exe");
        let edge_local = format!(r"{local_app}\Microsoft\Edge\Application\msedge.exe");
        let candidates = [
            (
                "Google Chrome",
                r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            ),
            (
                "Google Chrome",
                r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
            ),
            ("Google Chrome", chrome_local.as_str()),
            (
                "Microsoft Edge",
                r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            ),
            (
                "Microsoft Edge",
                r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
            ),
            ("Microsoft Edge", edge_local.as_str()),
        ];
        detect_browser_binary_from_candidates(&candidates)
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        detect_browser_binary_from_candidates(&[
            ("Google Chrome", "/usr/bin/google-chrome"),
            ("Google Chrome", "/usr/bin/google-chrome-stable"),
            ("Chromium", "/usr/bin/chromium"),
            ("Chromium", "/usr/bin/chromium-browser"),
            ("Microsoft Edge", "/usr/bin/microsoft-edge"),
        ])
    }
}

#[cfg(unix)]
fn build_proxy_terminal_script(proxy_url: &str, no_proxy: &str) -> String {
    format!(
        "#!/bin/zsh\n\
export HTTP_PROXY=\"{proxy_url}\"\n\
export HTTPS_PROXY=\"{proxy_url}\"\n\
export ALL_PROXY=\"{proxy_url}\"\n\
export http_proxy=\"{proxy_url}\"\n\
export https_proxy=\"{proxy_url}\"\n\
export NO_PROXY=\"{no_proxy}\"\n\
export no_proxy=\"{no_proxy}\"\n\
echo \"SimMock Capture Proxy Terminal -> {proxy_url}\"\n\
echo \"NO_PROXY={no_proxy}\"\n\
exec \"${{SHELL:-/bin/zsh}}\" -l\n"
    )
}

#[cfg(unix)]
fn write_executable_script(path: &Path, content: &str) -> Result<(), DesktopHostError> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;

    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o700)
        .open(path)
        .map_err(|err| {
            DesktopHostError::io(
                "写入代理终端启动脚本失败",
                "Failed to write proxy terminal launch script",
                err,
            )
        })?;
    file.write_all(content.as_bytes()).map_err(|err| {
        DesktopHostError::io(
            "保存代理终端启动脚本失败",
            "Failed to flush proxy terminal launch script",
            err,
        )
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::sync::Mutex as StdMutex;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use hyper::server::conn::http1;
    use hyper::service::service_fn;
    use hyper_util::rt::TokioIo;
    use tokio::net::TcpListener;
    use tokio_rustls::TlsAcceptor;

    use crate::capture::sys_proxy::NetworkServiceProxyState;
    use crate::capture::types::{CaptureBreakpointRule, InterceptAction, InterceptPhase};
    use crate::runtime_db::RuntimeDb;

    struct FakeOsBackend {
        state: StdMutex<SystemProxyState>,
        fail_apply_port: StdMutex<Option<u16>>,
        restore_calls: AtomicU64,
    }

    impl FakeOsBackend {
        fn new(initial: SystemProxyState) -> Self {
            Self {
                state: StdMutex::new(initial),
                fail_apply_port: StdMutex::new(None),
                restore_calls: AtomicU64::new(0),
            }
        }
    }

    impl OsProxyBackend for FakeOsBackend {
        fn snapshot_current(&self) -> Result<SystemProxyState, DesktopHostError> {
            Ok(self.state.lock().unwrap().clone())
        }
        fn apply_proxy(
            &self,
            _snapshot: &SystemProxyState,
            bind_host: &str,
            port: u16,
            bypass: &[String],
        ) -> Result<(), DesktopHostError> {
            if *self.fail_apply_port.lock().unwrap() == Some(port) {
                return Err(DesktopHostError::new(
                    "capture.sys_proxy_failed",
                    "模拟刷新系统代理失败",
                    "Simulated system proxy failure",
                ));
            }
            let mut st = self.state.lock().unwrap();
            st.services[0].http_enabled = true;
            st.services[0].http_host = bind_host.to_string();
            st.services[0].http_port = port;
            st.services[0].https_enabled = true;
            st.services[0].https_host = bind_host.to_string();
            st.services[0].https_port = port;
            st.services[0].bypass_domains = bypass.to_vec();
            Ok(())
        }
        fn restore_snapshot(&self, snapshot: &SystemProxyState) -> Result<(), DesktopHostError> {
            self.restore_calls.fetch_add(1, Ordering::SeqCst);
            *self.state.lock().unwrap() = snapshot.clone();
            Ok(())
        }
    }

    async fn spawn_http_upstream() -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let svc = service_fn(|req: http::Request<hyper::body::Incoming>| async move {
                        if req.uri().path() == "/gzip" {
                            let mut enc = GzEncoder::new(Vec::new(), Compression::default());
                            enc.write_all(b"{\"compressed\":true}").unwrap();
                            let gz = enc.finish().unwrap();
                            return Ok::<_, std::convert::Infallible>(
                                http::Response::builder()
                                    .status(200)
                                    .header("content-type", "application/json")
                                    .header("content-encoding", "gzip")
                                    .header("content-length", gz.len().to_string())
                                    .body(http_body_util::Full::new(bytes::Bytes::from(gz)))
                                    .unwrap(),
                            );
                        }
                        use http_body_util::BodyExt;
                        let body_bytes = req
                            .into_body()
                            .collect()
                            .await
                            .map(|c| c.to_bytes())
                            .unwrap_or_default();
                        let reply = serde_json::json!({
                            "echo": String::from_utf8_lossy(&body_bytes),
                            "len": body_bytes.len(),
                        })
                        .to_string();
                        Ok::<_, std::convert::Infallible>(
                            http::Response::builder()
                                .status(200)
                                .header("content-type", "application/json")
                                .header("content-length", reply.len().to_string())
                                .body(http_body_util::Full::new(bytes::Bytes::from(reply)))
                                .unwrap(),
                        )
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), svc)
                        .await;
                });
            }
        });
        port
    }

    async fn spawn_https_upstream(ca: &MitmCaManager) -> u16 {
        let leaf_cfg = ca.issue_leaf_config("127.0.0.1").unwrap();
        let acceptor = TlsAcceptor::from(leaf_cfg);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let acc = acceptor.clone();
                tokio::spawn(async move {
                    let Ok(tls) = acc.accept(stream).await else {
                        return;
                    };
                    let svc = service_fn(|_req: http::Request<hyper::body::Incoming>| async move {
                        let body = "{\"tls\":\"ok\"}";
                        Ok::<_, std::convert::Infallible>(
                            http::Response::builder()
                                .status(200)
                                .header("content-type", "application/json")
                                .header("content-length", body.len().to_string())
                                .body(http_body_util::Full::new(bytes::Bytes::from_static(body.as_bytes())))
                                .unwrap(),
                        )
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(tls), svc)
                        .await;
                });
            }
        });
        port
    }

    async fn build_test_manager() -> (tempfile::TempDir, CaptureManager, Arc<FakeOsBackend>, Arc<MitmCaManager>) {
        let dir = tempfile::tempdir().unwrap();
        let db = RuntimeDb::open(&dir.path().join("runtime.db")).await.unwrap();
        let store = CaptureStore::init(db.pool().clone()).await.unwrap();
        let ca = Arc::new(MitmCaManager::with_data_dir(dir.path()));
        let vault = KeyringVault::encrypted_only(dir.path().to_path_buf());
        let initial_os = SystemProxyState {
            platform: "macos".to_string(),
            services: vec![NetworkServiceProxyState {
                name: "Wi-Fi".to_string(),
                http_enabled: false,
                http_host: String::new(),
                http_port: 0,
                https_enabled: false,
                https_host: String::new(),
                https_port: 0,
                bypass_domains: vec!["*.local".to_string()],
            }],
            auto_config_url: None,
        };
        let backend = Arc::new(FakeOsBackend::new(initial_os));
        let mgr = CaptureManager::new(
            store,
            Arc::clone(&ca),
            vault,
            Arc::clone(&backend) as Arc<dyn OsProxyBackend>,
            None,
        )
        .await
        .unwrap();
        (dir, mgr, backend, ca)
    }

    #[tokio::test]
    async fn http_gzip_loop_https_mitm_and_replay_e2e() {
        let (_dir, mgr, _backend, ca) = build_test_manager().await;
        let mut s = mgr.get_settings();
        s.allow_insecure_upstream = true;
        s.auto_bypass_https_when_ca_untrusted = false;
        mgr.update_settings(s).await.unwrap();
        let status = mgr.start_on_port(0).await.unwrap();
        let proxy_port = status.port;
        let proxy_url = format!("http://127.0.0.1:{proxy_port}");

        let http_up = spawn_http_upstream().await;
        let https_up = spawn_https_upstream(&ca).await;

        let ca_pem = ca.root_cert_pem().unwrap();
        let reqwest_cert = reqwest::Certificate::from_pem(ca_pem.as_bytes()).unwrap();
        let client = reqwest::Client::builder()
            .proxy(reqwest::Proxy::all(&proxy_url).unwrap())
            .add_root_certificate(reqwest_cert)
            .build()
            .unwrap();

        // 1. Plain HTTP gzip lossless passthrough + preview decompression
        let gz_resp = client
            .get(format!("http://127.0.0.1:{http_up}/gzip"))
            .header("accept-encoding", "gzip")
            .send()
            .await
            .unwrap();
        assert_eq!(gz_resp.status(), 200);
        let raw_gz_body = gz_resp.bytes().await.unwrap();
        assert!(raw_gz_body.starts_with(&[0x1f, 0x8b]));

        // 2. Self-loop returns 508 Loop Detected
        let loop_resp = client
            .get(format!("http://127.0.0.1:{proxy_port}/self"))
            .send()
            .await
            .unwrap();
        assert_eq!(loop_resp.status(), 508);

        // 3. HTTPS MITM decryption verified with SimMock root CA
        let tls_resp = client
            .get(format!("https://127.0.0.1:{https_up}/secret"))
            .send()
            .await
            .unwrap();
        assert_eq!(tls_resp.status(), 200);
        assert_eq!(tls_resp.text().await.unwrap(), "{\"tls\":\"ok\"}");

        tokio::time::sleep(Duration::from_millis(250)).await;
        let entries = mgr.list_entries(CaptureListFilter::default()).await.unwrap();
        assert!(entries.len() >= 3);

        let gz_summary = entries.iter().find(|e| e.path == "/gzip").expect("gzip entry");
        let gz_detail = mgr.get_entry_detail(&gz_summary.id).await.unwrap().unwrap();
        assert_eq!(gz_detail.response_body_preview, "{\"compressed\":true}");

        let tls_summary = entries.iter().find(|e| e.path == "/secret").expect("https entry");
        assert_eq!(tls_summary.tls_state, crate::capture::types::TlsCaptureState::MitmDecrypted);

        // 4. Single & advanced replay
        let replayed = mgr.replay_entry(&tls_summary.id, true).await.unwrap();
        assert!(replayed.summary.is_replay);
        assert_eq!(replayed.summary.status_code, Some(200));

        let batch = mgr
            .replay_advanced(ReplayAdvancedRequest {
                entry_id: tls_summary.id.clone(),
                count: 3,
                concurrency: 2,
                interval_ms: 0,
                skip_breakpoints: true,
            })
            .await
            .unwrap();
        assert_eq!(batch.total, 3);
        assert_eq!(batch.succeeded, 3);

        mgr.shutdown().await;
    }

    #[tokio::test]
    async fn request_and_response_breakpoints_e2e() {
        let (_dir, mgr, _backend, _ca) = build_test_manager().await;
        let status = mgr.start_on_port(0).await.unwrap();
        let proxy_port = status.port;
        let http_up = spawn_http_upstream().await;

        mgr.save_breakpoint(CaptureBreakpointRule {
            id: "req-mock".to_string(),
            name: "MockReply".to_string(),
            enabled: true,
            url_pattern: "*/mock-reply".to_string(),
            is_regex: false,
            methods: vec![],
            break_request: true,
            break_response: false,
            status_filter: None,
            sort_order: 1,
        })
        .await
        .unwrap();
        mgr.save_breakpoint(CaptureBreakpointRule {
            id: "req-edit".to_string(),
            name: "EditReq".to_string(),
            enabled: true,
            url_pattern: "*/echo".to_string(),
            is_regex: false,
            methods: vec!["POST".to_string()],
            break_request: true,
            break_response: true,
            status_filter: Some("2xx".to_string()),
            sort_order: 2,
        })
        .await
        .unwrap();
        mgr.set_intercept_modes(true, true, Some(BreakpointScope::RulesOnly))
            .await
            .unwrap();

        let client = reqwest::Client::builder()
            .proxy(reqwest::Proxy::all(format!("http://127.0.0.1:{proxy_port}")).unwrap())
            .build()
            .unwrap();

        // MockReply returns synthetic 418 without hitting upstream
        let client_mock = client.clone();
        let req_task = tokio::spawn(async move {
            client_mock
                .get(format!("http://127.0.0.1:{http_up}/mock-reply"))
                .send()
                .await
                .unwrap()
        });
        tokio::time::sleep(Duration::from_millis(60)).await;
        let pending = mgr.list_pending_intercepts();
        assert_eq!(pending.len(), 1);
        mgr.resolve_intercept(
            &pending[0].intercept_id,
            InterceptResolution {
                action: InterceptAction::MockReply,
                method: None,
                url: None,
                status_code: Some(418),
                reason: Some("I'm a teapot".to_string()),
                headers: None,
                body_text: Some("{\"fake\":true}".to_string()),
                body_is_base64: false,
            },
        )
        .unwrap();
        let mock_resp = req_task.await.unwrap();
        assert_eq!(mock_resp.status(), 418);
        assert_eq!(mock_resp.text().await.unwrap(), "{\"fake\":true}");

        // Request edit + response edit (recomputes Content-Length)
        let req_edit_task = tokio::spawn(async move {
            client
                .post(format!("http://127.0.0.1:{http_up}/echo"))
                .body("old")
                .send()
                .await
                .unwrap()
        });
        tokio::time::sleep(Duration::from_millis(60)).await;
        let p_req = mgr.list_pending_intercepts();
        assert_eq!(p_req[0].phase, InterceptPhase::Request);
        mgr.resolve_intercept(
            &p_req[0].intercept_id,
            InterceptResolution {
                action: InterceptAction::Execute,
                method: None,
                url: None,
                status_code: None,
                reason: None,
                headers: None,
                body_text: Some("modified-longer-payload".to_string()),
                body_is_base64: false,
            },
        )
        .unwrap();

        tokio::time::sleep(Duration::from_millis(60)).await;
        let p_resp = mgr.list_pending_intercepts();
        assert_eq!(p_resp[0].phase, InterceptPhase::Response);
        assert!(p_resp[0].body_text.contains("modified-longer-payload"));
        mgr.resolve_intercept(
            &p_resp[0].intercept_id,
            InterceptResolution {
                action: InterceptAction::Execute,
                method: None,
                url: None,
                status_code: Some(202),
                reason: Some("Accepted".to_string()),
                headers: None,
                body_text: Some("{\"patched\":1}".to_string()),
                body_is_base64: false,
            },
        )
        .unwrap();

        let final_resp = req_edit_task.await.unwrap();
        assert_eq!(final_resp.status(), 202);
        assert_eq!(final_resp.text().await.unwrap(), "{\"patched\":1}");

        mgr.shutdown().await;
    }

    #[tokio::test]
    async fn live_port_rebind_syncs_proxy_rolls_back_and_shutdown_restores() {
        let (_dir, mgr, backend, _ca) = build_test_manager().await;
        let start = mgr.start_on_port(0).await.unwrap();
        let initial_port = start.port;

        mgr.set_system_proxy(true).await.unwrap();
        assert_eq!(backend.state.lock().unwrap().services[0].http_port, initial_port);

        // Pick a fresh ephemeral port (retrying on concurrent TOCTOU reuse) and verify live rebind updates OS proxy.
        let mut next_port = 0u16;
        let mut rebound = false;
        for _ in 0..8 {
            let probe = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let candidate = probe.local_addr().unwrap().port();
            drop(probe);
            if candidate == initial_port {
                continue;
            }
            let mut next_settings = mgr.get_settings();
            next_settings.port = candidate;
            match mgr.update_settings(next_settings).await {
                Ok(_) => {
                    next_port = candidate;
                    rebound = true;
                    break;
                }
                Err(err) if err.code == "capture.port_in_use" => continue,
                Err(err) => panic!("unexpected rebind error: {err:?}"),
            }
        }
        assert!(rebound, "failed to rebind to an ephemeral port after retries");
        assert_eq!(mgr.get_status().port, next_port);
        assert_eq!(backend.state.lock().unwrap().services[0].http_port, next_port);

        // Simulate OS proxy apply failure (retrying if ephemeral port was grabbed before bind) and confirm rollback.
        let mut rolled_back = false;
        for _ in 0..8 {
            let probe2 = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let fail_port = probe2.local_addr().unwrap().port();
            drop(probe2);
            if fail_port == next_port || fail_port == initial_port {
                continue;
            }
            *backend.fail_apply_port.lock().unwrap() = Some(fail_port);
            let mut fail_settings = mgr.get_settings();
            fail_settings.port = fail_port;
            match mgr.update_settings(fail_settings).await {
                Err(err) if err.code == "capture.port_rebind_rollback" => {
                    rolled_back = true;
                    break;
                }
                Err(err) if err.code == "capture.port_in_use" => continue,
                other => panic!("expected port_rebind_rollback, got: {other:?}"),
            }
        }
        assert!(rolled_back, "failed to trigger port_rebind_rollback after retries");
        assert_eq!(mgr.get_status().port, next_port);

        mgr.shutdown().await;
        assert!(backend.restore_calls.load(Ordering::SeqCst) >= 1);
        assert!(!backend.state.lock().unwrap().services[0].http_enabled);
    }

    #[tokio::test]
    async fn request_breakpoint_rewrite_loop_and_content_encoding_regression() {
        let (_dir, mgr, _backend, _ca) = build_test_manager().await;
        let status = mgr.start_on_port(0).await.unwrap();
        let proxy_port = status.port;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up_port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let svc = service_fn(|req: http::Request<hyper::body::Incoming>| async move {
                        let has_ce = req.headers().contains_key("content-encoding");
                        let cl = req
                            .headers()
                            .get("content-length")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_string);
                        use http_body_util::BodyExt;
                        let body_bytes = req
                            .into_body()
                            .collect()
                            .await
                            .map(|c| c.to_bytes())
                            .unwrap_or_default();
                        let reply = serde_json::json!({
                            "has_content_encoding": has_ce,
                            "content_length": cl,
                            "body": String::from_utf8_lossy(&body_bytes),
                        })
                        .to_string();
                        Ok::<_, std::convert::Infallible>(
                            http::Response::builder()
                                .status(200)
                                .header("content-type", "application/json")
                                .header("content-length", reply.len().to_string())
                                .body(http_body_util::Full::new(bytes::Bytes::from(reply)))
                                .unwrap(),
                        )
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), svc)
                        .await;
                });
            }
        });

        mgr.save_breakpoint(CaptureBreakpointRule {
            id: "req-loop".to_string(),
            name: "RewriteLoop".to_string(),
            enabled: true,
            url_pattern: "*/rewrite-loop".to_string(),
            is_regex: false,
            methods: vec![],
            break_request: true,
            break_response: false,
            status_filter: None,
            sort_order: 1,
        })
        .await
        .unwrap();
        mgr.save_breakpoint(CaptureBreakpointRule {
            id: "req-gzip".to_string(),
            name: "EditGzipBody".to_string(),
            enabled: true,
            url_pattern: "*/edit-gzip".to_string(),
            is_regex: false,
            methods: vec!["POST".to_string()],
            break_request: true,
            break_response: false,
            status_filter: None,
            sort_order: 2,
        })
        .await
        .unwrap();
        mgr.set_intercept_modes(true, false, Some(BreakpointScope::RulesOnly))
            .await
            .unwrap();

        let client = reqwest::Client::builder()
            .proxy(reqwest::Proxy::all(format!("http://127.0.0.1:{proxy_port}")).unwrap())
            .build()
            .unwrap();

        // Scenario A: rewriting URL to proxy's own loopback port returns 508 immediately.
        let c_loop = client.clone();
        let loop_task = tokio::spawn(async move {
            c_loop
                .get(format!("http://127.0.0.1:{up_port}/rewrite-loop"))
                .send()
                .await
                .unwrap()
        });
        tokio::time::sleep(Duration::from_millis(60)).await;
        let p_loop = mgr.list_pending_intercepts();
        assert_eq!(p_loop.len(), 1);
        mgr.resolve_intercept(
            &p_loop[0].intercept_id,
            InterceptResolution {
                action: InterceptAction::Execute,
                method: None,
                url: Some(format!("http://127.0.0.1:{proxy_port}/loop")),
                status_code: None,
                reason: None,
                headers: None,
                body_text: None,
                body_is_base64: false,
            },
        )
        .unwrap();
        let loop_resp = loop_task.await.unwrap();
        assert_eq!(loop_resp.status(), 508);

        // Scenario B: editing body on a gzip-marked request strips content-encoding & recalculates content-length.
        let plain = r#"{"plain":true}"#;
        let c_gz = client.clone();
        let gz_task = tokio::spawn(async move {
            c_gz.post(format!("http://127.0.0.1:{up_port}/edit-gzip"))
                .header("content-encoding", "gzip")
                .body(vec![0x1f, 0x8b, 0x08, 0x00])
                .send()
                .await
                .unwrap()
        });
        tokio::time::sleep(Duration::from_millis(60)).await;
        let p_gz = mgr.list_pending_intercepts();
        assert_eq!(p_gz.len(), 1);
        mgr.resolve_intercept(
            &p_gz[0].intercept_id,
            InterceptResolution {
                action: InterceptAction::Execute,
                method: None,
                url: None,
                status_code: None,
                reason: None,
                headers: None,
                body_text: Some(plain.to_string()),
                body_is_base64: false,
            },
        )
        .unwrap();
        let gz_resp = gz_task.await.unwrap();
        assert_eq!(gz_resp.status(), 200);
        let json: serde_json::Value = gz_resp.json().await.unwrap();
        assert_eq!(json["has_content_encoding"], false);
        assert_eq!(json["content_length"], plain.len().to_string());
        assert_eq!(json["body"], plain);

        mgr.shutdown().await;
    }

    #[tokio::test]
    async fn untrusted_ca_captures_http_and_bypasses_https_and_sys_proxy_autostarts() {
        let (_dir, mgr, backend, ca) = build_test_manager().await;

        // Assign an ephemeral free port so set_system_proxy auto-starts without touching 8888.
        let probe = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let test_port = probe.local_addr().unwrap().port();
        drop(probe);
        let mut init_settings = mgr.get_settings();
        init_settings.port = test_port;
        mgr.update_settings(init_settings).await.unwrap();

        // 1. Turning on system proxy without calling start() must auto-start the listener.
        assert!(!mgr.get_status().running);
        let st = mgr.set_system_proxy(true).await.unwrap();
        assert!(st.running);
        assert!(st.system_proxy_enabled);
        assert_eq!(st.port, test_port);
        assert!(!st.https_mitm_active);

        // 2. With default auto_bypass_https_when_ca_untrusted = true and an untrusted CA:
        //    - HTTP is captured cleanly in plaintext
        //    - HTTPS automatically bypasses MITM (no TLS failure for untrusted client) and records CONNECT
        let http_up = spawn_http_upstream().await;
        let https_up = spawn_https_upstream(&ca).await;
        let ca_pem = ca.root_cert_pem().unwrap();
        let reqwest_cert = reqwest::Certificate::from_pem(ca_pem.as_bytes()).unwrap();
        let proxy_url = format!("http://127.0.0.1:{test_port}");

        let plain_client = reqwest::Client::builder()
            .proxy(reqwest::Proxy::all(&proxy_url).unwrap())
            .build()
            .unwrap();
        let http_resp = plain_client
            .get(format!("http://127.0.0.1:{http_up}/gzip"))
            .send()
            .await
            .unwrap();
        assert_eq!(http_resp.status(), 200);

        let tls_client = reqwest::Client::builder()
            .proxy(reqwest::Proxy::all(&proxy_url).unwrap())
            .add_root_certificate(reqwest_cert)
            .build()
            .unwrap();
        let https_resp = tls_client
            .get(format!("https://127.0.0.1:{https_up}/secret"))
            .send()
            .await
            .unwrap();
        assert_eq!(https_resp.status(), 200);
        assert_eq!(https_resp.text().await.unwrap(), "{\"tls\":\"ok\"}");
        drop(tls_client);
        drop(plain_client);

        tokio::time::sleep(Duration::from_millis(250)).await;
        let entries = mgr.list_entries(CaptureListFilter::default()).await.unwrap();
        let http_entry = entries.iter().find(|e| e.path == "/gzip").expect("http entry");
        assert_eq!(http_entry.tls_state, crate::capture::types::TlsCaptureState::PlainHttp);
        let bypass_entry = entries.iter().find(|e| e.method == "CONNECT").expect("connect bypass entry");
        assert_eq!(bypass_entry.tls_state, crate::capture::types::TlsCaptureState::BypassTunnel);

        // 3. Enabling capture_loopback strips localhost / 127.0.0.1 from OS proxy bypass_domains live.
        let mut loop_settings = mgr.get_settings();
        loop_settings.capture_loopback = true;
        mgr.update_settings(loop_settings).await.unwrap();
        let applied_bypass = backend.state.lock().unwrap().services[0].bypass_domains.clone();
        assert!(!applied_bypass.iter().any(|d| d == "localhost" || d == "127.0.0.1"));
        assert!(applied_bypass.iter().any(|d| d == "*.local"));

        mgr.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "live network test using installed macOS root CA and system curl/Chrome"]
    async fn live_real_network_http_and_https_mitm_with_installed_ca() {
        let home = std::env::var("HOME").expect("HOME");
        let real_data_dir =
            std::path::PathBuf::from(home).join("Library/Application Support/dev.simmock.desktop");
        let real_ca_cert = real_data_dir.join("capture/ca/root-ca.crt");
        if !real_ca_cert.is_file() {
            println!("SKIP: real root CA not found at {}", real_ca_cert.display());
            return;
        }

        let dir = tempfile::tempdir().unwrap();
        let db = RuntimeDb::open(&dir.path().join("runtime.db")).await.unwrap();
        let store = CaptureStore::init(db.pool().clone()).await.unwrap();
        // Read-only reuse of the user's installed CA (never regenerates or modifies it).
        let ca = Arc::new(MitmCaManager::with_data_dir(&real_data_dir));
        let vault = KeyringVault::encrypted_only(dir.path().to_path_buf());
        let initial_os = SystemProxyState {
            platform: "macos".to_string(),
            services: vec![NetworkServiceProxyState {
                name: "Wi-Fi".to_string(),
                http_enabled: false,
                http_host: String::new(),
                http_port: 0,
                https_enabled: false,
                https_host: String::new(),
                https_port: 0,
                bypass_domains: vec!["*.local".to_string()],
            }],
            auto_config_url: None,
        };
        let backend = Arc::new(FakeOsBackend::new(initial_os));
        let mgr = CaptureManager::new(
            store,
            Arc::clone(&ca),
            vault,
            Arc::clone(&backend) as Arc<dyn OsProxyBackend>,
            None,
        )
        .await
        .unwrap();

        let status = mgr.start_on_port(0).await.unwrap();
        let trust = mgr.check_ca_trust();
        let status_after = mgr.get_status();
        println!(
            "LIVE_STATUS running={} port={} trust={:?} https_mitm_active={}",
            status.running, status.port, trust, status_after.https_mitm_active
        );
        assert_eq!(trust, CaTrustState::Trusted, "installed root CA must be trusted");
        assert!(status_after.https_mitm_active, "HTTPS MITM must be active when CA is trusted");

        let proxy_url = format!("http://127.0.0.1:{}", status.port);

        // Live A1: native macOS curl over HTTP
        let curl_http = std::process::Command::new("curl")
            .args(["-sS", "--max-time", "12", "--proxy", &proxy_url, "http://example.com"])
            .output()
            .expect("run curl http");
        let curl_http_body = String::from_utf8_lossy(&curl_http.stdout);
        println!(
            "LIVE_CURL_HTTP exit={:?} contains_example={} stderr={}",
            curl_http.status.code(),
            curl_http_body.contains("Example Domain"),
            String::from_utf8_lossy(&curl_http.stderr).trim()
        );
        assert!(curl_http.status.success(), "curl http failed");
        assert!(curl_http_body.contains("Example Domain"), "curl http missing Example Domain");

        // Live A2: native macOS curl over HTTPS WITHOUT -k (uses OS keychain trust!)
        let curl_https = std::process::Command::new("curl")
            .args(["-sS", "--max-time", "12", "--proxy", &proxy_url, "https://example.com"])
            .output()
            .expect("run curl https");
        let curl_https_body = String::from_utf8_lossy(&curl_https.stdout);
        println!(
            "LIVE_CURL_HTTPS exit={:?} contains_example={} stderr={}",
            curl_https.status.code(),
            curl_https_body.contains("Example Domain"),
            String::from_utf8_lossy(&curl_https.stderr).trim()
        );
        assert!(curl_https.status.success(), "curl https (strict trust) failed");
        assert!(curl_https_body.contains("Example Domain"), "curl https missing Example Domain");

        // Live A3: localhost dev server if reachable
        let curl_local = std::process::Command::new("curl")
            .args(["-sS", "--max-time", "5", "--proxy", &proxy_url, "-o", "/dev/null", "-w", "%{http_code}", "http://127.0.0.1:5273/"])
            .output()
            .expect("run curl local");
        let local_code = String::from_utf8_lossy(&curl_local.stdout).trim().to_string();
        println!("LIVE_CURL_LOCAL exit={:?} code={}", curl_local.status.code(), local_code);
        assert!(curl_local.status.success(), "curl local failed");

        // Live B: real headless Google Chrome WITHOUT --ignore-certificate-errors
        let chrome_path = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
        if std::path::Path::new(chrome_path).is_file() {
            let chrome_profile = dir.path().join("chrome-profile");
            let chrome_out = std::process::Command::new(chrome_path)
                .args([
                    "--headless=new",
                    "--disable-gpu",
                    "--no-first-run",
                    "--no-default-browser-check",
                    &format!("--user-data-dir={}", chrome_profile.display()),
                    &format!("--proxy-server={proxy_url}"),
                    "--dump-dom",
                    "https://example.com/",
                ])
                .output()
                .expect("run chrome");
            let dom = String::from_utf8_lossy(&chrome_out.stdout);
            let err_txt = String::from_utf8_lossy(&chrome_out.stderr);
            println!(
                "LIVE_CHROME exit={:?} has_example={} dom_len={} stderr_head={}",
                chrome_out.status.code(),
                dom.contains("Example Domain"),
                dom.len(),
                err_txt.lines().take(5).collect::<Vec<_>>().join(" | ")
            );
            assert!(chrome_out.status.success(), "chrome failed");
            assert!(dom.contains("Example Domain"), "chrome did not load Example Domain over MITM");
        }

        // Live C: inspect persisted entries in SQLite
        tokio::time::sleep(Duration::from_millis(350)).await;
        let entries = mgr.list_entries(CaptureListFilter::default()).await.unwrap();
        println!("LIVE_CAPTURED_COUNT={}", entries.len());
        let mut saw_plain_http = false;
        let mut saw_mitm_https = false;
        for entry in &entries {
            println!(
                "ENTRY seq={} {} {}://{}:{}{} status={:?} tls={:?} err={:?}",
                entry.seq_no,
                entry.method,
                entry.scheme,
                entry.host,
                entry.port,
                entry.path,
                entry.status_code,
                entry.tls_state,
                entry.error_code
            );
            if entry.scheme == "http"
                && entry.host == "example.com"
                && entry.tls_state == crate::capture::types::TlsCaptureState::PlainHttp
                && entry.status_code == Some(200)
            {
                saw_plain_http = true;
            }
            if entry.scheme == "https"
                && entry.host == "example.com"
                && entry.tls_state == crate::capture::types::TlsCaptureState::MitmDecrypted
                && entry.status_code == Some(200)
            {
                if let Some(detail) = mgr.get_entry_detail(&entry.id).await.unwrap() {
                    if detail.response_body_preview.contains("Example Domain") {
                        saw_mitm_https = true;
                        println!(
                            "MITM_SAMPLE_PREVIEW={}",
                            detail
                                .response_body_preview
                                .chars()
                                .take(120)
                                .collect::<String>()
                                .replace('\n', " ")
                        );
                    }
                }
            }
        }
        assert!(saw_plain_http, "expected captured PlainHttp 200 entry for http://example.com");
        assert!(saw_mitm_https, "expected captured MitmDecrypted 200 entry for https://example.com with Example Domain body");

        mgr.shutdown().await;
    }

    #[test]
    fn browser_detection_and_proxy_terminal_script_generation() {
        let dir = tempfile::tempdir().unwrap();
        let fake_chrome = dir.path().join("chrome");
        std::fs::write(&fake_chrome, b"bin").unwrap();
        let chrome_str = fake_chrome.to_string_lossy().to_string();
        let missing = dir.path().join("missing-browser");
        let missing_str = missing.to_string_lossy().to_string();

        let found = detect_browser_binary_from_candidates(&[
            ("Missing", missing_str.as_str()),
            ("Google Chrome", chrome_str.as_str()),
        ]);
        assert_eq!(found, Some(("Google Chrome".to_string(), chrome_str)));
        assert_eq!(
            detect_browser_binary_from_candidates(&[("Missing", missing_str.as_str())]),
            None
        );

        #[cfg(unix)]
        {
            let script = build_proxy_terminal_script("http://127.0.0.1:8888", "localhost,127.0.0.1,::1");
            assert!(script.contains("export HTTP_PROXY=\"http://127.0.0.1:8888\""));
            assert!(script.contains("export HTTPS_PROXY=\"http://127.0.0.1:8888\""));
            assert!(script.contains("export NO_PROXY=\"localhost,127.0.0.1,::1\""));
            assert!(script.contains("exec \"${SHELL:-/bin/zsh}\" -l"));
        }
    }

    #[tokio::test]
    async fn rewrite_rules_cert_endpoint_throttling_and_ws_frames_e2e() {
        use crate::capture::types::{RewriteAction, RewriteRuleKind, ThrottleProfile};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let (dir, mgr, _backend, _ca) = build_test_manager().await;
        let status = mgr.start_on_port(0).await.unwrap();
        let proxy_port = status.port;
        let proxy_url = format!("http://127.0.0.1:{proxy_port}");

        // Mock server listening on ephemeral port to validate MapLocalMock + header injection.
        let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_port = mock_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = mock_listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let svc = service_fn(|req: http::Request<hyper::body::Incoming>| async move {
                        let mapped_from = req
                            .headers()
                            .get("x-simmock-mapped-from")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        let reply = serde_json::json!({
                            "source": "local_mock",
                            "path": req.uri().path(),
                            "mapped_from": mapped_from,
                        })
                        .to_string();
                        Ok::<_, std::convert::Infallible>(
                            http::Response::builder()
                                .status(200)
                                .header("content-type", "application/json")
                                .header("content-length", reply.len().to_string())
                                .body(http_body_util::Full::new(bytes::Bytes::from(reply)))
                                .unwrap(),
                        )
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), svc)
                        .await;
                });
            }
        });

        // Upstream server inspecting query, header, gzip, and echo.
        let up_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up_port = up_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = up_listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let svc = service_fn(|req: http::Request<hyper::body::Incoming>| async move {
                        let custom_hdr = req
                            .headers()
                            .get("x-rewritten")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        let query = req.uri().query().unwrap_or("").to_string();
                        let reply = serde_json::json!({
                            "path": req.uri().path(),
                            "query": query,
                            "header": custom_hdr,
                            "label": "OLD_LABEL",
                        })
                        .to_string();
                        if req.uri().path() == "/rw-gzip" {
                            let mut enc = GzEncoder::new(Vec::new(), Compression::default());
                            enc.write_all(reply.as_bytes()).unwrap();
                            let gz = enc.finish().unwrap();
                            return Ok::<_, std::convert::Infallible>(
                                http::Response::builder()
                                    .status(200)
                                    .header("content-type", "application/json")
                                    .header("content-encoding", "gzip")
                                    .header("content-length", gz.len().to_string())
                                    .body(http_body_util::Full::new(bytes::Bytes::from(gz)))
                                    .unwrap(),
                            );
                        }
                        Ok::<_, std::convert::Infallible>(
                            http::Response::builder()
                                .status(200)
                                .header("content-type", "application/json")
                                .header("content-length", reply.len().to_string())
                                .body(http_body_util::Full::new(bytes::Bytes::from(reply)))
                                .unwrap(),
                        )
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), svc)
                        .await;
                });
            }
        });

        let local_json_path = dir.path().join("mapped.json");
        std::fs::write(&local_json_path, r#"{"file":"ok"}"#).unwrap();

        mgr.save_rewrite_rule(CaptureRewriteRule {
            id: "r-mock".to_string(),
            name: "ToMock".to_string(),
            enabled: true,
            kind: RewriteRuleKind::MapLocalMock,
            url_pattern: "*/api/mock-me".to_string(),
            is_regex: false,
            methods: vec![],
            target_url: None,
            local_file_path: None,
            mock_port: Some(mock_port),
            mock_path_override: Some("/mocked-target".to_string()),
            actions: vec![],
            sort_order: 1,
        })
        .await
        .unwrap();

        mgr.save_rewrite_rule(CaptureRewriteRule {
            id: "r-file".to_string(),
            name: "ToFile".to_string(),
            enabled: true,
            kind: RewriteRuleKind::MapLocalFile,
            url_pattern: "*/api/file-me".to_string(),
            is_regex: false,
            methods: vec![],
            target_url: None,
            local_file_path: Some(local_json_path.to_string_lossy().to_string()),
            mock_port: None,
            mock_path_override: None,
            actions: vec![],
            sort_order: 2,
        })
        .await
        .unwrap();

        mgr.save_rewrite_rule(CaptureRewriteRule {
            id: "r-remote".to_string(),
            name: "ToRemote".to_string(),
            enabled: true,
            kind: RewriteRuleKind::MapRemote,
            url_pattern: "*/api/remote-me".to_string(),
            is_regex: false,
            methods: vec![],
            target_url: Some(format!("http://127.0.0.1:{up_port}/prefixed")),
            local_file_path: None,
            mock_port: None,
            mock_path_override: None,
            actions: vec![],
            sort_order: 3,
        })
        .await
        .unwrap();

        mgr.save_rewrite_rule(CaptureRewriteRule {
            id: "r-rewrite".to_string(),
            name: "PatchRw".to_string(),
            enabled: true,
            kind: RewriteRuleKind::Rewrite,
            url_pattern: "*/rw-gzip".to_string(),
            is_regex: false,
            methods: vec![],
            target_url: None,
            local_file_path: None,
            mock_port: None,
            mock_path_override: None,
            actions: vec![
                RewriteAction::SetRequestHeader {
                    key: "x-rewritten".to_string(),
                    value: "yes".to_string(),
                },
                RewriteAction::SetQueryParam {
                    key: "env".to_string(),
                    value: "sim".to_string(),
                },
                RewriteAction::SetResponseStatus { status_code: 201 },
                RewriteAction::ReplaceResponseBody {
                    search: "OLD_LABEL".to_string(),
                    replacement: "NEW_LABEL".to_string(),
                    is_regex: false,
                },
            ],
            sort_order: 4,
        })
        .await
        .unwrap();

        let client = reqwest::Client::builder()
            .proxy(reqwest::Proxy::all(&proxy_url).unwrap())
            .build()
            .unwrap();
        let direct = reqwest::Client::new();

        // 1. MapLocalMock
        let m_json: serde_json::Value = client
            .get("http://example.invalid/api/mock-me")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(m_json["source"], "local_mock");
        assert_eq!(m_json["path"], "/mocked-target");
        assert!(m_json["mapped_from"].as_str().unwrap_or("").contains("example.invalid"));

        // 2. MapLocalFile
        let f_resp = client
            .get("http://example.invalid/api/file-me")
            .send()
            .await
            .unwrap();
        assert_eq!(f_resp.status(), 200);
        assert_eq!(f_resp.text().await.unwrap(), r#"{"file":"ok"}"#);

        // 3. MapRemote
        let rem_json: serde_json::Value = client
            .get("http://example.invalid/api/remote-me")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(rem_json["path"], "/prefixed/api/remote-me");

        // 4. Rewrite (request header/query + response status/body + strips gzip)
        let rw_resp = client
            .get(format!("http://127.0.0.1:{up_port}/rw-gzip"))
            .send()
            .await
            .unwrap();
        assert_eq!(rw_resp.status(), 201);
        assert!(rw_resp.headers().get("content-encoding").is_none());
        let rw_json: serde_json::Value = rw_resp.json().await.unwrap();
        assert_eq!(rw_json["header"], "yes");
        assert_eq!(rw_json["query"], "env=sim");
        assert_eq!(rw_json["label"], "NEW_LABEL");

        // 5. Mobile cert download endpoints (public cert only, zero private key leak)
        let crt_resp = direct
            .get(format!("http://127.0.0.1:{proxy_port}/ca.crt"))
            .send()
            .await
            .unwrap();
        assert_eq!(crt_resp.status(), 200);
        let crt_text = crt_resp.text().await.unwrap();
        assert!(crt_text.contains("BEGIN CERTIFICATE"));
        assert!(!crt_text.contains("PRIVATE KEY"));

        let page_resp = direct
            .get(format!("http://127.0.0.1:{proxy_port}/cert"))
            .send()
            .await
            .unwrap();
        assert_eq!(page_resp.status(), 200);
        let page_html = page_resp.text().await.unwrap();
        assert!(page_html.contains("/ca.crt"));
        assert!(!page_html.contains("PRIVATE KEY"));

        // 6. Throttling custom latency injection
        let mut t_settings = mgr.get_settings();
        t_settings.throttle_profile = ThrottleProfile::Custom;
        t_settings.throttle_latency_ms = 80;
        mgr.update_settings(t_settings).await.unwrap();
        let t0 = std::time::Instant::now();
        let _ = client
            .get(format!("http://127.0.0.1:{up_port}/ping"))
            .send()
            .await
            .unwrap();
        assert!(
            t0.elapsed() >= Duration::from_millis(70),
            "expected throttle latency >= 70ms, got {:?}",
            t0.elapsed()
        );
        let mut reset_settings = mgr.get_settings();
        reset_settings.throttle_profile = ThrottleProfile::Off;
        reset_settings.throttle_latency_ms = 0;
        mgr.update_settings(reset_settings).await.unwrap();

        // 7. WebSocket passive RFC 6455 frame inspection (masked client + unmasked server)
        let ws_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_port = ws_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut s, _)) = ws_listener.accept().await {
                let mut buf = [0u8; 1024];
                let _ = s.read(&mut buf).await;
                let resp = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n";
                let _ = s.write_all(resp.as_bytes()).await;
                let _ = s.read(&mut buf).await;
                // Unmasked server text frame: "pong"
                let mut server_frame = vec![0x81u8, 4u8];
                server_frame.extend_from_slice(b"pong");
                let _ = s.write_all(&server_frame).await;
                let _ = s.flush().await;
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        });

        let mut ws_client = tokio::net::TcpStream::connect(format!("127.0.0.1:{proxy_port}"))
            .await
            .unwrap();
        let handshake = format!(
            "GET http://127.0.0.1:{ws_port}/ws HTTP/1.1\r\nHost: 127.0.0.1:{ws_port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
        );
        ws_client.write_all(handshake.as_bytes()).await.unwrap();
        let mut hs_buf = [0u8; 1024];
        let hs_n = ws_client.read(&mut hs_buf).await.unwrap();
        assert!(String::from_utf8_lossy(&hs_buf[..hs_n]).contains("101"));

        // Masked client text frame: "ping"
        let mask = [0x11u8, 0x22, 0x33, 0x44];
        let mut cframe = vec![0x81u8, 0x80 | 4u8];
        cframe.extend_from_slice(&mask);
        for (i, b) in b"ping".iter().enumerate() {
            cframe.push(b ^ mask[i % 4]);
        }
        ws_client.write_all(&cframe).await.unwrap();
        let mut sf_buf = [0u8; 64];
        let sf_n = ws_client.read(&mut sf_buf).await.unwrap();
        assert!(sf_n >= 6);
        assert_eq!(&sf_buf[2..6], b"pong");
        drop(ws_client);

        tokio::time::sleep(Duration::from_millis(300)).await;
        let entries = mgr.list_entries(CaptureListFilter::default()).await.unwrap();
        let ws_entry = entries
            .iter()
            .find(|e| e.resource_type == "ws" || e.path == "/ws")
            .expect("ws entry captured");
        assert!(
            ws_entry.ws_frame_count >= 2,
            "expected >= 2 decoded ws frames, got {}",
            ws_entry.ws_frame_count
        );
        let ws_detail = mgr.get_entry_detail(&ws_entry.id).await.unwrap().unwrap();
        assert!(ws_detail.ws_frames.iter().any(|f| f.payload_preview == "ping" && f.direction == "send"));
        assert!(ws_detail.ws_frames.iter().any(|f| f.payload_preview == "pong" && f.direction == "recv"));

        // Verify matched_rule persisted on rewritten entry (MapLocalMock overrides path to /mocked-target)
        let mock_entry = entries.iter().find(|e| e.path == "/mocked-target").expect("mock entry");
        assert_eq!(mock_entry.matched_rule.as_deref(), Some("Mock: ToMock"));

        // Verify LAN info shape
        let lan = mgr.get_lan_info();
        assert_eq!(lan.port, proxy_port);
        assert!(lan.cert_download_url.ends_with("/ca.crt"));

        mgr.shutdown().await;
    }
}

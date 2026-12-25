//! High-level coordinator tying together the local capture proxy server, ECDSA root CA,
//! OS system proxy snapshots, declarative breakpoints, replay engine, SQLite WAL batch writer,
//! and throttled Tauri IPC/tray/menu updates.

use std::collections::VecDeque;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use chrono::Utc;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{mpsc, oneshot, watch, Mutex as AsyncMutex};
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::capture::app_resolver::ClientAppResolver;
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
    CaptureUndoActionKind, CaptureUndoMeta, CaptureUndoResult, InterceptResolution,
    PendingIntercept, ReplayAdvancedReport, ReplayAdvancedRequest, SysProxySnapshot,
    UpstreamProxyMode, UpstreamProxyProbeResult,
};
use crate::error::DesktopHostError;
use crate::keyring::KeyringVault;
use crate::menu::{CaptureMenuState, UiLocale};
use crate::tray::{TrayCaptureSummary, TrayState};

/// Event emitted with throttled batches (`50ms` / `100` items) of lightweight summaries.
pub const EVENT_CAPTURE_ENTRY_BATCH: &str = "capture://entry-batch";
/// Event emitted whenever capture proxy, system proxy, breakpoint, or stale snapshot state changes.
pub const EVENT_CAPTURE_STATUS_CHANGED: &str = "capture://status-changed";
/// Event emitted whenever a suspended breakpoint item is added or resolved/expired.
pub const EVENT_CAPTURE_INTERCEPT_PENDING: &str = "capture://intercept-pending";

const DB_FLUSH_BATCH_SIZE: usize = 50;
const IPC_FLUSH_INTERVAL: Duration = Duration::from_millis(50);
const IPC_FLUSH_BATCH_SIZE: usize = 100;
const INGEST_FLUSH_TIMEOUT: Duration = Duration::from_millis(500);
const CAPTURE_UNDO_MAX_STEPS: usize = 20;
const CAPTURE_UNDO_MAX_BYTES: usize = 64 * 1024 * 1024;
const CAPTURE_UNDO_SINGLE_STEP_MAX_BYTES: usize = 128 * 1024 * 1024;

struct IngestFlushRequest {
    drop_pending_ipc: bool,
    ack: oneshot::Sender<()>,
    resume: Option<oneshot::Receiver<()>>,
}

struct CaptureUndoStep {
    step_id: u64,
    action_kind: CaptureUndoActionKind,
    host: Option<String>,
    records: Vec<CaptureEntryRecord>,
    approx_bytes: usize,
    max_seq: i64,
    reset_from_seq: i64,
}

impl CaptureUndoStep {
    fn meta(&self) -> CaptureUndoMeta {
        CaptureUndoMeta {
            step_id: self.step_id,
            action_kind: self.action_kind,
            affected_count: self.records.len(),
            host: self.host.clone(),
        }
    }
}

#[derive(Debug, Default, Clone)]
struct CaptureUndoStatusCache {
    can_undo: bool,
    can_redo: bool,
    next_undo: Option<CaptureUndoMeta>,
    next_redo: Option<CaptureUndoMeta>,
}

#[derive(Default)]
struct CaptureUndoStack {
    next_step_id: u64,
    past: VecDeque<CaptureUndoStep>,
    future: Vec<CaptureUndoStep>,
    total_past_bytes: usize,
}

fn estimate_capture_record_bytes(rec: &CaptureEntryRecord) -> usize {
    rec.request_body_blob
        .len()
        .saturating_add(rec.response_body_blob.len())
        .saturating_add(1024)
}

impl CaptureUndoStack {
    fn push(
        &mut self,
        action_kind: CaptureUndoActionKind,
        host: Option<String>,
        records: Vec<CaptureEntryRecord>,
    ) {
        self.push_with_reset(action_kind, host, records, 0);
    }

    fn push_with_reset(
        &mut self,
        action_kind: CaptureUndoActionKind,
        host: Option<String>,
        records: Vec<CaptureEntryRecord>,
        reset_from_seq: i64,
    ) {
        self.push_with_reset_and_limits(
            action_kind,
            host,
            records,
            reset_from_seq,
            CAPTURE_UNDO_MAX_STEPS,
            CAPTURE_UNDO_MAX_BYTES,
            CAPTURE_UNDO_SINGLE_STEP_MAX_BYTES,
        );
    }

    #[cfg(test)]
    fn push_with_limits(
        &mut self,
        action_kind: CaptureUndoActionKind,
        host: Option<String>,
        records: Vec<CaptureEntryRecord>,
        max_steps: usize,
        max_total_bytes: usize,
        single_step_max_bytes: usize,
    ) {
        self.push_with_reset_and_limits(
            action_kind,
            host,
            records,
            0,
            max_steps,
            max_total_bytes,
            single_step_max_bytes,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn push_with_reset_and_limits(
        &mut self,
        action_kind: CaptureUndoActionKind,
        host: Option<String>,
        records: Vec<CaptureEntryRecord>,
        reset_from_seq: i64,
        max_steps: usize,
        max_total_bytes: usize,
        single_step_max_bytes: usize,
    ) {
        if records.is_empty() {
            return;
        }
        let max_seq = records
            .iter()
            .map(|r| r.detail.summary.seq_no)
            .max()
            .unwrap_or(0);
        let mut kept: Vec<CaptureEntryRecord> = Vec::with_capacity(records.len());
        let mut step_bytes = 0usize;
        for rec in records {
            let rec_bytes = estimate_capture_record_bytes(&rec);
            if !kept.is_empty() && step_bytes.saturating_add(rec_bytes) > single_step_max_bytes {
                break;
            }
            step_bytes = step_bytes.saturating_add(rec_bytes);
            kept.push(rec);
        }
        self.next_step_id = self.next_step_id.saturating_add(1);
        self.past.push_back(CaptureUndoStep {
            step_id: self.next_step_id,
            action_kind,
            host,
            records: kept,
            approx_bytes: step_bytes,
            max_seq,
            reset_from_seq,
        });
        self.total_past_bytes = self.total_past_bytes.saturating_add(step_bytes);
        self.future.clear();

        let cap_steps = max_steps.max(1);
        while self.past.len() > 1
            && (self.past.len() > cap_steps || self.total_past_bytes > max_total_bytes)
        {
            if let Some(evicted) = self.past.pop_front() {
                self.total_past_bytes = self.total_past_bytes.saturating_sub(evicted.approx_bytes);
            }
        }
    }

    fn status_cache(&self) -> CaptureUndoStatusCache {
        CaptureUndoStatusCache {
            can_undo: !self.past.is_empty(),
            can_redo: !self.future.is_empty(),
            next_undo: self.past.back().map(CaptureUndoStep::meta),
            next_redo: self.future.last().map(CaptureUndoStep::meta),
        }
    }

    fn max_past_seq(&self) -> i64 {
        self.past
            .iter()
            .map(|s| s.max_seq.max(s.reset_from_seq))
            .max()
            .unwrap_or(0)
    }

    fn mark_latest_reset_from(&mut self, reset_from_seq: i64) {
        if let Some(last) = self.past.back_mut() {
            last.reset_from_seq = last.reset_from_seq.max(reset_from_seq);
        }
    }

    fn clear(&mut self) {
        self.past.clear();
        self.future.clear();
        self.total_past_bytes = 0;
    }
}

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
    sys_proxy_lock: AsyncMutex<()>,
    sys_proxy_enabled: AtomicBool,
    sys_proxy_taken_over_by_session: AtomicBool,
    active_snapshot: RwLock<Option<SysProxySnapshot>>,
    stale_snapshot: RwLock<Option<SysProxySnapshot>>,
    sys_proxy_override_interface: RwLock<Option<String>>,
    ca_trust_cache: RwLock<CaTrustState>,
    shutdown_started: AtomicBool,
    ingest_shutdown_tx: watch::Sender<bool>,
    ingest_flush_tx: mpsc::UnboundedSender<IngestFlushRequest>,
    ingest_task: AsyncMutex<Option<JoinHandle<()>>>,
    undo_stack: AsyncMutex<CaptureUndoStack>,
    undo_status_cache: RwLock<CaptureUndoStatusCache>,
    last_shell_sync: Mutex<Option<(UiLocale, CaptureMenuState, TrayCaptureSummary)>>,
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
        let initial_count = store.count_entries().await.unwrap_or(0);
        let stale = store.get_active_proxy_snapshot().await.unwrap_or(None);

        let breakpoints = Arc::new(BreakpointEngine::new());
        breakpoints.set_scope(settings.breakpoint_scope);
        breakpoints.set_skip_static_assets(settings.breakpoint_skip_static_assets);
        let _ = breakpoints.replace_rules(rules);

        let rewrite_engine = Arc::new(RewriteEngine::new());
        let _ = rewrite_engine.replace_rules(rewrite_rules);

        let (record_tx, record_rx) = mpsc::channel::<CaptureEntryRecord>(CAPTURE_CHANNEL_CAPACITY);
        let (ingest_shutdown_tx, ingest_shutdown_rx) = watch::channel(false);
        let (ingest_flush_tx, ingest_flush_rx) = mpsc::unbounded_channel::<IngestFlushRequest>();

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

        let should_probe_trust = ca.cert_path().is_file();
        let initial_trust = if should_probe_trust {
            CaTrustState::Unknown
        } else {
            CaTrustState::NotExported
        };

        let shared = Arc::new(ProxySharedContext {
            settings: RwLock::new(settings),
            detected_upstream_proxy: RwLock::new(
                stale.as_ref().and_then(|s| s.upstream_proxy_url.clone()),
            ),
            upstream_proxy_error: RwLock::new(None),
            on_status_changed: RwLock::new(None),
            recording_paused: AtomicBool::new(false),
            total_captured: AtomicU64::new(initial_count),
            dropped_samples: AtomicU64::new(0),
            next_seq_no: AtomicI64::new(max_seq),
            ca,
            breakpoints,
            rewrite_engine,
            app_resolver: Arc::new(ClientAppResolver::new()),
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
            sys_proxy_lock: AsyncMutex::new(()),
            sys_proxy_enabled: AtomicBool::new(false),
            sys_proxy_taken_over_by_session: AtomicBool::new(false),
            active_snapshot: RwLock::new(None),
            stale_snapshot: RwLock::new(stale),
            sys_proxy_override_interface: RwLock::new(None),
            ca_trust_cache: RwLock::new(initial_trust),
            shutdown_started: AtomicBool::new(false),
            ingest_shutdown_tx,
            ingest_flush_tx,
            ingest_task: AsyncMutex::new(None),
            undo_stack: AsyncMutex::new(CaptureUndoStack::default()),
            undo_status_cache: RwLock::new(CaptureUndoStatusCache::default()),
            last_shell_sync: Mutex::new(None),
        });

        let task = spawn_ingest_worker(
            store,
            Arc::clone(&shared),
            app,
            record_rx,
            ingest_flush_rx,
            ingest_shutdown_rx,
        );
        *inner.ingest_task.lock().await = Some(task);

        let manager = Self { inner };
        let weak_inner = Arc::downgrade(&manager.inner);
        if let Ok(mut cb) = manager.inner.shared.on_status_changed.write() {
            *cb = Some(Arc::new(move || {
                if let Some(strong) = weak_inner.upgrade() {
                    if !strong.shutdown_started.load(Ordering::SeqCst) {
                        CaptureManager { inner: strong }.broadcast_status_and_sync_shell();
                    }
                }
            }));
        }
        manager.broadcast_status_and_sync_shell();
        if should_probe_trust {
            let mgr_for_probe = manager.clone();
            tokio::spawn(async move {
                let ca_for_probe = Arc::clone(&mgr_for_probe.inner.shared.ca);
                if let Ok(state) = tokio::task::spawn_blocking(move || ca_for_probe.probe_os_trust()).await {
                    if !mgr_for_probe.inner.shutdown_started.load(Ordering::SeqCst) {
                        mgr_for_probe.sync_ca_trust(state);
                        mgr_for_probe.broadcast_status_and_sync_shell();
                    }
                }
            });
        }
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
        let undo_cache = self
            .inner
            .undo_status_cache
            .read()
            .map(|g| g.clone())
            .unwrap_or_default();
        CaptureStatus {
            running,
            port: if running { bound_port } else { settings.port },
            bind_host: settings.bind_host,
            recording_paused: self.inner.shared.recording_paused.load(Ordering::Relaxed),
            system_proxy_enabled: self.inner.sys_proxy_enabled.load(Ordering::Relaxed),
            active_upstream_proxy: self.inner.shared.active_upstream_proxy(),
            upstream_proxy_error: self.inner.shared.current_upstream_proxy_error(),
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
            can_undo: undo_cache.can_undo,
            can_redo: undo_cache.can_redo,
            next_undo: undo_cache.next_undo,
            next_redo: undo_cache.next_redo,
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

        let active_port = {
            let bound = self.inner.shared.bound_port.load(Ordering::Relaxed) as u16;
            if bound > 0 { bound } else { settings.port }
        };
        let has_stale = self
            .inner
            .stale_snapshot
            .read()
            .ok()
            .and_then(|g| g.clone())
            .is_some();
        if !settings.auto_system_proxy
            && !self.inner.sys_proxy_enabled.load(Ordering::Relaxed)
            && settings.upstream_proxy_mode == UpstreamProxyMode::AutoFollowOriginal
            && !has_stale
        {
            self.refresh_detected_upstream_from_os(active_port).await;
        }

        if settings.auto_system_proxy && !self.inner.sys_proxy_enabled.load(Ordering::Relaxed) {
            let _ = self.set_system_proxy(true).await;
        }

        self.spawn_active_upstream_probe();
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
        self.inner.shared.report_upstream_proxy_error(None);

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
        let _sys_guard = self.inner.sys_proxy_lock.lock().await;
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
                            let os_state_apply = os_state.clone();
                            let apply_res = tokio::task::spawn_blocking(move || {
                                backend.apply_proxy(&os_state_apply, &bind, port, &bypass)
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
                                } else {
                                    self.inner.shared.bound_port.store(0, Ordering::SeqCst);
                                    let backend_rb = Arc::clone(&self.inner.os_backend);
                                    let state_rb = os_state.clone();
                                    let _ = tokio::task::spawn_blocking(move || {
                                        backend_rb.restore_snapshot(&state_rb)
                                    })
                                    .await;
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
            self.sync_active_os_proxy_bypass(&new_settings).await?;
        }

        let upstream_changed = old_settings.upstream_proxy_mode != new_settings.upstream_proxy_mode
            || old_settings.manual_upstream_proxy != new_settings.manual_upstream_proxy;
        if upstream_changed {
            self.inner.shared.report_upstream_proxy_error(None);
            let has_stale = self
                .inner
                .stale_snapshot
                .read()
                .ok()
                .and_then(|g| g.clone())
                .is_some();
            if new_settings.upstream_proxy_mode == UpstreamProxyMode::AutoFollowOriginal
                && !self.inner.sys_proxy_enabled.load(Ordering::Relaxed)
                && !has_stale
            {
                let active_port = {
                    let bound = self.inner.shared.bound_port.load(Ordering::Relaxed) as u16;
                    if bound > 0 { bound } else { new_settings.port }
                };
                self.refresh_detected_upstream_from_os(active_port).await;
            }
            if self.inner.shared.bound_port.load(Ordering::Relaxed) > 0 {
                self.spawn_active_upstream_probe();
            }
        }

        self.broadcast_status_and_sync_shell();
        Ok(self.get_status())
    }

    /// Toggles OS system proxy takeover with pre-takeover snapshotting and upstream proxy detection.
    pub async fn set_system_proxy(&self, enabled: bool) -> Result<CaptureStatus, DesktopHostError> {
        let _sys_guard = self.inner.sys_proxy_lock.lock().await;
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

            // Idempotent guard: never overwrite the original OS proxy snapshot when already active on the same port.
            if self.inner.sys_proxy_enabled.load(Ordering::SeqCst) {
                let existing_port = self
                    .inner
                    .active_snapshot
                    .read()
                    .ok()
                    .and_then(|g| g.as_ref().map(|s| s.captured_port));
                if existing_port == Some(active_port) {
                    return Ok(self.get_status());
                }
            }

            // If a leftover snapshot from a prior crash/session exists, reuse its true original state
            // instead of snapshotting our own already-taken-over 127.0.0.1:<port> proxy.
            let existing_stale = self
                .inner
                .stale_snapshot
                .read()
                .ok()
                .and_then(|g| g.clone());
            let existing_active = match existing_stale {
                Some(s) => Some(s),
                None => self.inner.store.get_active_proxy_snapshot().await?,
            };
            let reused_state: Option<(SystemProxyState, Option<String>)> = existing_active
                .as_ref()
                .and_then(|snap| {
                    serde_json::from_str::<SystemProxyState>(&snap.original_state_json)
                        .ok()
                        .map(|st| (st, snap.upstream_proxy_url.clone()))
                });

            let (os_state, detected_upstream) = if let Some((orig, orig_upstream)) = reused_state {
                (orig, orig_upstream)
            } else {
                let backend = Arc::clone(&self.inner.os_backend);
                let snapped = tokio::task::spawn_blocking(move || backend.snapshot_current())
                    .await
                    .map_err(|e| {
                        DesktopHostError::internal(
                            format!("读取系统代理快照线程异常：{e}"),
                            format!("System proxy snapshot task panicked: {e}"),
                        )
                    })??;
                let detected = extract_detected_upstream_proxy(&snapped, active_port);
                (snapped, detected)
            };

            if let Ok(mut w) = self.inner.shared.detected_upstream_proxy.write() {
                *w = detected_upstream.clone();
            }

            let service_names: Vec<String> =
                os_state.services.iter().map(|s| s.name.clone()).collect();
            let snapshot = SysProxySnapshot {
                id: Uuid::new_v4().to_string(),
                platform: os_state.platform.clone(),
                service_or_scope: service_names.join(", "),
                original_state_json: serde_json::to_string(&os_state)
                    .unwrap_or_else(|_| "{}".to_string()),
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
                // Best-effort rollback of any partially modified OS interfaces/registry keys.
                let backend_rollback = Arc::clone(&self.inner.os_backend);
                let os_state_rollback = os_state.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    backend_rollback.restore_snapshot(&os_state_rollback)
                })
                .await;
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
            self.spawn_active_upstream_probe();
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
            self.clear_detected_upstream_proxy();
        }

        self.broadcast_status_and_sync_shell();
        Ok(self.get_status())
    }

    fn clear_detected_upstream_proxy(&self) {
        if let Ok(mut w) = self.inner.shared.detected_upstream_proxy.write() {
            *w = None;
        }
        self.inner.shared.report_upstream_proxy_error(None);
    }

    async fn refresh_detected_upstream_from_os(&self, own_port: u16) -> Option<String> {
        let backend = Arc::clone(&self.inner.os_backend);
        let os_state = tokio::task::spawn_blocking(move || backend.snapshot_current())
            .await
            .ok()?
            .ok()?;
        let detected = extract_detected_upstream_proxy(&os_state, own_port);
        if let Ok(mut w) = self.inner.shared.detected_upstream_proxy.write() {
            *w = detected.clone();
        }
        detected
    }

    fn spawn_active_upstream_probe(&self) {
        let Some(url) = self.inner.shared.active_upstream_proxy() else {
            self.inner.shared.report_upstream_proxy_error(None);
            return;
        };
        let inner = Arc::clone(&self.inner);
        tokio::spawn(async move {
            let probe_err = probe_proxy_url_tcp(&url, Duration::from_millis(800))
                .await
                .err();
            if inner.shutdown_started.load(Ordering::SeqCst) {
                return;
            }
            if inner.shared.active_upstream_proxy().as_deref() == Some(url.as_str()) {
                inner.shared.report_upstream_proxy_error(probe_err);
            }
        });
    }

    pub async fn probe_upstream_proxy(
        &self,
        proxy_url: Option<String>,
    ) -> UpstreamProxyProbeResult {
        let explicit = proxy_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let active = self.inner.shared.active_upstream_proxy();
        let target = explicit.clone().or_else(|| active.clone());
        let Some(url) = target else {
            self.inner.shared.report_upstream_proxy_error(None);
            return UpstreamProxyProbeResult {
                proxy_url: None,
                reachable: true,
                error: None,
            };
        };

        let error = probe_proxy_url_tcp(&url, Duration::from_millis(1200))
            .await
            .err();
        let matches_active = explicit.is_none() || active.as_deref() == Some(url.as_str());
        if matches_active {
            self.inner.shared.report_upstream_proxy_error(error.clone());
        }
        UpstreamProxyProbeResult {
            proxy_url: Some(url),
            reachable: error.is_none(),
            error,
        }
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
        self.inner.shared.report_upstream_proxy_error(None);
        if let Ok(mut w) = self.inner.shared.detected_upstream_proxy.write() {
            *w = detected.clone();
        }
        self.spawn_active_upstream_probe();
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
        let _sys_guard = self.inner.sys_proxy_lock.lock().await;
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
        self.clear_detected_upstream_proxy();
        self.broadcast_status_and_sync_shell();
        Ok(self.get_status())
    }

    pub async fn dismiss_stale_proxy(&self) -> Result<CaptureStatus, DesktopHostError> {
        let _sys_guard = self.inner.sys_proxy_lock.lock().await;
        self.inner.store.mark_proxy_snapshot_inactive(None).await?;
        if let Ok(mut w) = self.inner.stale_snapshot.write() {
            *w = None;
        }
        self.clear_detected_upstream_proxy();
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

    async fn sync_active_os_proxy_bypass(
        &self,
        settings: &CaptureSettings,
    ) -> Result<(), DesktopHostError> {
        let active_snap = self
            .inner
            .active_snapshot
            .read()
            .ok()
            .and_then(|g| g.clone());
        let Some(snap) = active_snap else {
            return Ok(());
        };
        let Ok(os_state) = serde_json::from_str::<SystemProxyState>(&snap.original_state_json)
        else {
            return Ok(());
        };
        let backend = Arc::clone(&self.inner.os_backend);
        let bind = local_proxy_host(&settings.bind_host).to_string();
        let bound = self.inner.shared.bound_port.load(Ordering::Relaxed) as u16;
        let port = if bound > 0 { bound } else { settings.port };
        let bypass = effective_bypass_domains(settings);
        let backend_check = Arc::clone(&backend);
        tokio::task::spawn_blocking(move || backend.apply_proxy(&os_state, &bind, port, &bypass))
            .await
            .map_err(|e| {
                DesktopHostError::internal(
                    format!("更新系统代理绕过名单线程异常：{e}"),
                    format!("System proxy bypass update task panicked: {e}"),
                )
            })??;
        let override_iface = tokio::task::spawn_blocking(move || {
            backend_check.detect_proxy_override_interface(port)
        })
        .await
        .ok()
        .flatten();
        if let Ok(mut w) = self.inner.sys_proxy_override_interface.write() {
            *w = override_iface;
        }
        Ok(())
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
        settings.validate()?;
        if list_kind == "bypass" && self.inner.sys_proxy_enabled.load(Ordering::Relaxed) {
            let _sys_guard = self.inner.sys_proxy_lock.lock().await;
            self.sync_active_os_proxy_bypass(&settings).await?;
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
        settings.validate()?;
        if list_kind == "bypass" && self.inner.sys_proxy_enabled.load(Ordering::Relaxed) {
            let _sys_guard = self.inner.sys_proxy_lock.lock().await;
            self.sync_active_os_proxy_bypass(&settings).await?;
        }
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

    async fn flush_ingest(&self, drop_pending_ipc: bool) {
        let (ack_tx, ack_rx) = oneshot::channel();
        if self
            .inner
            .ingest_flush_tx
            .send(IngestFlushRequest {
                drop_pending_ipc,
                ack: ack_tx,
                resume: None,
            })
            .is_err()
        {
            return;
        }
        let _ = tokio::time::timeout(INGEST_FLUSH_TIMEOUT, ack_rx).await;
    }

    async fn flush_ingest_and_pause(&self, drop_pending_ipc: bool) -> Option<oneshot::Sender<()>> {
        let (ack_tx, ack_rx) = oneshot::channel();
        let (resume_tx, resume_rx) = oneshot::channel();
        if self
            .inner
            .ingest_flush_tx
            .send(IngestFlushRequest {
                drop_pending_ipc,
                ack: ack_tx,
                resume: Some(resume_rx),
            })
            .is_err()
        {
            return None;
        }
        let _ = tokio::time::timeout(INGEST_FLUSH_TIMEOUT, ack_rx).await;
        Some(resume_tx)
    }

    fn sync_undo_status_cache(&self, cache: CaptureUndoStatusCache) {
        if let Ok(mut w) = self.inner.undo_status_cache.write() {
            *w = cache;
        }
    }

    pub async fn delete_entries(&self, ids: Vec<String>) -> Result<u64, DesktopHostError> {
        let mut undo = self.inner.undo_stack.lock().await;
        self.flush_ingest(false).await;
        let captured = self.inner.store.delete_entries_returning(&ids).await?;
        let removed = captured.len() as u64;
        if !captured.is_empty() {
            undo.push(CaptureUndoActionKind::DeleteEntries, None, captured);
            self.sync_undo_status_cache(undo.status_cache());
        }
        if let Ok(total) = self.inner.store.count_entries().await {
            self.inner.shared.total_captured.store(total, Ordering::Relaxed);
        }
        drop(undo);
        self.broadcast_status_and_sync_shell();
        Ok(removed)
    }

    pub async fn delete_entries_by_host(&self, host: &str) -> Result<u64, DesktopHostError> {
        let trimmed = host.trim();
        let mut undo = self.inner.undo_stack.lock().await;
        self.flush_ingest(false).await;
        let (removed, captured) = self
            .inner
            .store
            .delete_entries_by_host_returning(trimmed, CAPTURE_UNDO_SINGLE_STEP_MAX_BYTES)
            .await?;
        if !captured.is_empty() {
            undo.push(
                CaptureUndoActionKind::DeleteByHost,
                Some(trimmed.to_string()),
                captured,
            );
            self.sync_undo_status_cache(undo.status_cache());
        }
        if let Ok(total) = self.inner.store.count_entries().await {
            self.inner.shared.total_captured.store(total, Ordering::Relaxed);
        }
        drop(undo);
        self.broadcast_status_and_sync_shell();
        Ok(removed)
    }

    pub async fn delete_entries_by_app(&self, app_id: &str) -> Result<u64, DesktopHostError> {
        let trimmed = app_id.trim();
        let mut undo = self.inner.undo_stack.lock().await;
        self.flush_ingest(false).await;
        let (removed, captured) = self
            .inner
            .store
            .delete_entries_by_app_returning(trimmed, CAPTURE_UNDO_SINGLE_STEP_MAX_BYTES)
            .await?;
        if !captured.is_empty() {
            undo.push(
                CaptureUndoActionKind::DeleteByApp,
                Some(trimmed.to_string()),
                captured,
            );
            self.sync_undo_status_cache(undo.status_cache());
        }
        if let Ok(total) = self.inner.store.count_entries().await {
            self.inner.shared.total_captured.store(total, Ordering::Relaxed);
        }
        drop(undo);
        self.broadcast_status_and_sync_shell();
        Ok(removed)
    }

    pub async fn clear_entries(&self) -> Result<u64, DesktopHostError> {
        let mut undo = self.inner.undo_stack.lock().await;
        let _ingest_pause = self.flush_ingest_and_pause(true).await;
        let old_seq = self.inner.shared.next_seq_no.swap(0, Ordering::SeqCst);
        let (removed, captured) = match self
            .inner
            .store
            .clear_entries_returning(CAPTURE_UNDO_SINGLE_STEP_MAX_BYTES)
            .await
        {
            Ok(res) => res,
            Err(err) => {
                self.inner
                    .shared
                    .next_seq_no
                    .fetch_max(old_seq, Ordering::SeqCst);
                return Err(err);
            }
        };
        let max_captured_seq = captured
            .iter()
            .map(|r| r.detail.summary.seq_no)
            .max()
            .unwrap_or(0);
        let reset_from_seq = old_seq.max(max_captured_seq).max(undo.max_past_seq());
        if !captured.is_empty() {
            undo.push_with_reset(
                CaptureUndoActionKind::ClearAll,
                None,
                captured,
                reset_from_seq,
            );
            self.sync_undo_status_cache(undo.status_cache());
        } else if old_seq > 0 {
            undo.mark_latest_reset_from(reset_from_seq);
        }
        drop(_ingest_pause);
        let total = self.inner.store.count_entries().await.unwrap_or(0);
        self.inner.shared.total_captured.store(total, Ordering::Relaxed);
        drop(undo);
        self.broadcast_status_and_sync_shell();
        Ok(removed)
    }

    /// Restores the most recently deleted/cleared capture entries without FIFO-trimming newer rows.
    pub async fn undo_entries(&self) -> Result<CaptureUndoResult, DesktopHostError> {
        let mut undo = self.inner.undo_stack.lock().await;
        let Some(step) = undo.past.pop_back() else {
            let cache = undo.status_cache();
            let total = self.inner.shared.total_captured.load(Ordering::Relaxed);
            return Ok(CaptureUndoResult {
                performed: false,
                step_id: None,
                action_kind: None,
                affected_count: 0,
                host: None,
                entries: Vec::new(),
                total_captured: total,
                can_undo: cache.can_undo,
                can_redo: cache.can_redo,
                next_undo: cache.next_undo,
                next_redo: cache.next_redo,
            });
        };
        undo.total_past_bytes = undo.total_past_bytes.saturating_sub(step.approx_bytes);

        let restore_res = if step.reset_from_seq > 0 {
            let delta = step.reset_from_seq;
            let db_max = self.inner.store.max_seq_no().await.unwrap_or(0);
            self.inner
                .shared
                .next_seq_no
                .fetch_max(db_max, Ordering::SeqCst);
            let prev_seq = self.inner.shared.next_seq_no.fetch_add(delta, Ordering::SeqCst);
            let _ingest_pause = self.flush_ingest_and_pause(false).await;
            let res = self
                .inner
                .store
                .restore_entries_batch_shifting(&step.records, prev_seq, delta)
                .await;
            drop(_ingest_pause);
            res
        } else {
            self.flush_ingest(false).await;
            let res = self.inner.store.restore_entries_batch(&step.records).await;
            if res.is_ok() {
                self.inner
                    .shared
                    .next_seq_no
                    .fetch_max(step.max_seq, Ordering::SeqCst);
            }
            res
        };

        if let Err(err) = restore_res {
            undo.total_past_bytes = undo.total_past_bytes.saturating_add(step.approx_bytes);
            undo.past.push_back(step);
            return Err(err);
        }

        let meta = step.meta();
        undo.future.push(step);
        let cache = undo.status_cache();
        self.sync_undo_status_cache(cache.clone());
        let total = self.inner.store.count_entries().await.unwrap_or(0);
        self.inner.shared.total_captured.store(total, Ordering::Relaxed);
        let limit = self.get_settings().memory_window_limit;
        let entries = self
            .inner
            .store
            .list_entries(&CaptureListFilter {
                limit: Some(limit),
                ..Default::default()
            })
            .await?;
        drop(undo);
        self.broadcast_status_and_sync_shell();

        Ok(CaptureUndoResult {
            performed: true,
            step_id: Some(meta.step_id),
            action_kind: Some(meta.action_kind),
            affected_count: meta.affected_count,
            host: meta.host,
            entries,
            total_captured: total,
            can_undo: cache.can_undo,
            can_redo: cache.can_redo,
            next_undo: cache.next_undo,
            next_redo: cache.next_redo,
        })
    }

    /// Re-applies the most recently undone capture deletion using only its original entry IDs.
    pub async fn redo_entries(&self) -> Result<CaptureUndoResult, DesktopHostError> {
        let mut undo = self.inner.undo_stack.lock().await;
        self.flush_ingest(false).await;
        let Some(mut step) = undo.future.pop() else {
            let cache = undo.status_cache();
            let total = self.inner.shared.total_captured.load(Ordering::Relaxed);
            return Ok(CaptureUndoResult {
                performed: false,
                step_id: None,
                action_kind: None,
                affected_count: 0,
                host: None,
                entries: Vec::new(),
                total_captured: total,
                can_undo: cache.can_undo,
                can_redo: cache.can_redo,
                next_undo: cache.next_undo,
                next_redo: cache.next_redo,
            });
        };

        let ids: Vec<String> = step.records.iter().map(|r| r.detail.summary.id.clone()).collect();
        if let Err(err) = self.inner.store.delete_entries(&ids).await {
            undo.future.push(step);
            return Err(err);
        }

        let total = self.inner.store.count_entries().await.unwrap_or(0);
        if total == 0 && step.action_kind == CaptureUndoActionKind::ClearAll {
            let old_seq = self.inner.shared.next_seq_no.swap(0, Ordering::SeqCst);
            step.reset_from_seq = old_seq.max(step.max_seq).max(undo.max_past_seq());
        } else {
            step.reset_from_seq = 0;
        }
        let meta = step.meta();
        undo.total_past_bytes = undo.total_past_bytes.saturating_add(step.approx_bytes);
        undo.past.push_back(step);
        let cache = undo.status_cache();
        self.sync_undo_status_cache(cache.clone());
        self.inner.shared.total_captured.store(total, Ordering::Relaxed);
        let limit = self.get_settings().memory_window_limit;
        let entries = self
            .inner
            .store
            .list_entries(&CaptureListFilter {
                limit: Some(limit),
                ..Default::default()
            })
            .await?;
        drop(undo);
        self.broadcast_status_and_sync_shell();

        Ok(CaptureUndoResult {
            performed: true,
            step_id: Some(meta.step_id),
            action_kind: Some(meta.action_kind),
            affected_count: meta.affected_count,
            host: meta.host,
            entries,
            total_captured: total,
            can_undo: cache.can_undo,
            can_redo: cache.can_redo,
            next_undo: cache.next_undo,
            next_redo: cache.next_redo,
        })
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
        let ca_pem = self.inner.shared.ca.root_cert_pem().ok();
        let shared = Arc::clone(&self.inner.shared);

        let (detail, record) = replay_single_entry(
            &self.inner.store,
            &settings,
            capture_proxy_url.as_deref(),
            upstream_proxy_url.as_deref(),
            ca_pem.as_deref(),
            Some(&self.inner.shared.vault),
            entry_id,
            skip_breakpoints,
            move || shared.next_seq_no.fetch_add(1, Ordering::SeqCst) + 1,
        )
        .await?;

        self.inner
            .store
            .insert_entries_batch(std::slice::from_ref(&record), settings.sqlite_max_entries)
            .await?;
        if let Ok(count) = self.inner.store.count_entries().await {
            self.inner.shared.total_captured.store(count, Ordering::Relaxed);
        }
        if let Some(app) = &self.inner.app {
            let _ = app.emit(EVENT_CAPTURE_ENTRY_BATCH, &vec![detail.summary.clone()]);
        }
        self.broadcast_status_and_sync_shell();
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
        let ca_pem = self.inner.shared.ca.root_cert_pem().ok();
        let vault = Some(self.inner.shared.vault.clone());

        let shared_seq = Arc::clone(&self.inner.shared);
        let shared_emit = Arc::clone(&self.inner.shared);
        let report = run_replay_advanced(
            self.inner.store.clone(),
            settings,
            capture_proxy_url,
            upstream_proxy_url,
            ca_pem,
            vault,
            req,
            Arc::new(move || shared_seq.next_seq_no.fetch_add(1, Ordering::SeqCst) + 1),
            Arc::new(move |rec| match shared_emit.record_tx.try_send(rec) {
                Ok(()) => {
                    shared_emit.total_captured.fetch_add(1, Ordering::Relaxed);
                }
                Err(_) => {
                    shared_emit.dropped_samples.fetch_add(1, Ordering::Relaxed);
                }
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
        self.flush_ingest(false).await;
        let max_rows = self.get_settings().sqlite_max_entries;
        let summaries = self.inner.store.import_har(har_json, max_rows).await?;
        if let Some(max_imported_seq) = summaries.iter().map(|s| s.seq_no).max() {
            self.inner
                .shared
                .next_seq_no
                .fetch_max(max_imported_seq, Ordering::SeqCst);
        }
        if let Ok(count) = self.inner.store.count_entries().await {
            self.inner.shared.total_captured.store(count, Ordering::Relaxed);
        }
        if let Some(app) = &self.inner.app {
            if !summaries.is_empty() {
                let _ = app.emit(EVENT_CAPTURE_ENTRY_BATCH, &summaries);
            }
        }
        self.broadcast_status_and_sync_shell();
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

        let mut cmd = crate::process_util::background_std_command(&binary_path);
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
            crate::process_util::background_std_command("open")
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
            crate::process_util::background_std_command("cmd")
                .args(["/C", "start", "SimMock Proxy Terminal", "cmd", "/K", &cmd_line])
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
                if crate::process_util::background_std_command(term).args(&args).spawn().is_ok() {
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

        {
            let mut undo = self.inner.undo_stack.lock().await;
            undo.clear();
            self.sync_undo_status_cache(undo.status_cache());
        }

        if self.get_settings().clear_on_exit {
            let _ = self.inner.store.clear_entries().await;
            self.inner.shared.next_seq_no.store(0, Ordering::SeqCst);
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
            let next_key = (locale, menu_state, tray_summary);
            let changed = match self.inner.last_shell_sync.lock() {
                Ok(mut guard) => {
                    if guard.as_ref() == Some(&next_key) {
                        false
                    } else {
                        *guard = Some(next_key);
                        true
                    }
                }
                Err(_) => true,
            };
            if changed {
                tray.sync_capture_status(Some(app), tray_summary);
                let _ = crate::menu::apply_app_menu_with_capture(app, locale, menu_state);
            }
        }
    }
}

async fn flush_ingest_pending(
    store: &CaptureStore,
    shared: &Arc<ProxySharedContext>,
    app: Option<&AppHandle>,
    pending: &mut Vec<CaptureEntryRecord>,
    emit_ipc: bool,
) {
    if pending.is_empty() {
        return;
    }
    let max_rows = shared.snapshot_settings().sqlite_max_entries;
    match store.insert_entries_batch(pending, max_rows).await {
        Ok(()) => {
            if emit_ipc {
                if let Some(handle) = app {
                    for chunk in pending.chunks(IPC_FLUSH_BATCH_SIZE) {
                        let summaries: Vec<CaptureEntrySummary> =
                            chunk.iter().map(|r| r.detail.summary.clone()).collect();
                        let _ = handle.emit(EVENT_CAPTURE_ENTRY_BATCH, &summaries);
                    }
                }
            }
        }
        Err(err) => {
            eprintln!("[simmock-capture] failed to persist batch: {}", err.message_en);
            shared
                .dropped_samples
                .fetch_add(pending.len() as u64, Ordering::Relaxed);
        }
    }
    pending.clear();
}

async fn probe_proxy_url_tcp(proxy_url: &str, timeout: Duration) -> Result<(), String> {
    let parsed = url::Url::parse(proxy_url)
        .map_err(|e| format!("Invalid upstream proxy URL: {e}"))?;
    let host = parsed
        .host_str()
        .ok_or_else(|| "Upstream proxy URL is missing host".to_string())?
        .trim_matches(|c| c == '[' || c == ']')
        .to_string();
    let port = parsed.port_or_known_default().unwrap_or(8080);
    match tokio::time::timeout(timeout, tokio::net::TcpStream::connect((host.as_str(), port))).await
    {
        Ok(Ok(_stream)) => Ok(()),
        Ok(Err(err)) => Err(format!("TCP connect failed for {host}:{port}: {err}")),
        Err(_) => Err(format!("TCP connect timed out for {host}:{port}")),
    }
}

fn spawn_ingest_worker(
    store: CaptureStore,
    shared: Arc<ProxySharedContext>,
    app: Option<AppHandle>,
    mut rx: mpsc::Receiver<CaptureEntryRecord>,
    mut flush_rx: mpsc::UnboundedReceiver<IngestFlushRequest>,
    mut shutdown_rx: watch::Receiver<bool>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut pending: Vec<CaptureEntryRecord> = Vec::with_capacity(DB_FLUSH_BATCH_SIZE);
        let mut flush_tick = tokio::time::interval(IPC_FLUSH_INTERVAL);
        flush_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            tokio::select! {
                biased;
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        while let Ok(rec) = rx.try_recv() {
                            pending.push(rec);
                        }
                        flush_ingest_pending(&store, &shared, app.as_ref(), &mut pending, false).await;
                        break;
                    }
                }
                maybe_flush = flush_rx.recv() => {
                    if let Some(req) = maybe_flush {
                        while let Ok(rec) = rx.try_recv() {
                            pending.push(rec);
                        }
                        flush_ingest_pending(
                            &store,
                            &shared,
                            app.as_ref(),
                            &mut pending,
                            !req.drop_pending_ipc,
                        )
                        .await;
                        let _ = req.ack.send(());
                        if let Some(mut resume_rx) = req.resume {
                            loop {
                                tokio::select! {
                                    biased;
                                    changed = shutdown_rx.changed() => {
                                        if changed.is_err() || *shutdown_rx.borrow() {
                                            while let Ok(rec) = rx.try_recv() {
                                                pending.push(rec);
                                            }
                                            flush_ingest_pending(
                                                &store,
                                                &shared,
                                                app.as_ref(),
                                                &mut pending,
                                                false,
                                            )
                                            .await;
                                            return;
                                        }
                                    }
                                    _ = &mut resume_rx => break,
                                }
                            }
                        }
                    }
                }
                maybe_rec = rx.recv() => {
                    match maybe_rec {
                        Some(rec) => {
                            pending.push(rec);
                            if pending.len() >= DB_FLUSH_BATCH_SIZE {
                                flush_ingest_pending(
                                    &store,
                                    &shared,
                                    app.as_ref(),
                                    &mut pending,
                                    true,
                                )
                                .await;
                            }
                        }
                        None => break,
                    }
                }
                _ = flush_tick.tick() => {
                    if !pending.is_empty() {
                        flush_ingest_pending(
                            &store,
                            &shared,
                            app.as_ref(),
                            &mut pending,
                            true,
                        )
                        .await;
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
fn shell_single_quote(val: &str) -> String {
    format!("'{}'", val.replace('\'', "'\\''"))
}

#[cfg(unix)]
fn build_proxy_terminal_script(proxy_url: &str, no_proxy: &str) -> String {
    let q_proxy = shell_single_quote(proxy_url);
    let q_no_proxy = shell_single_quote(no_proxy);
    format!(
        "#!/bin/sh\n\
export HTTP_PROXY={q_proxy}\n\
export HTTPS_PROXY={q_proxy}\n\
export ALL_PROXY={q_proxy}\n\
export http_proxy={q_proxy}\n\
export https_proxy={q_proxy}\n\
export NO_PROXY={q_no_proxy}\n\
export no_proxy={q_no_proxy}\n\
printf 'SimMock Capture Proxy Terminal -> %s\\n' {q_proxy}\n\
printf 'NO_PROXY=%s\\n' {q_no_proxy}\n\
exec \"${{SHELL:-/bin/sh}}\" -l\n"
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
            raw_proxy_server: None,
            raw_proxy_override: None,
            linux_mode: None,
            linux_ignore_hosts: None,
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
        let mut p_loop = Vec::new();
        for _ in 0..40 {
            p_loop = mgr.list_pending_intercepts();
            if !p_loop.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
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
            raw_proxy_server: None,
            raw_proxy_override: None,
            linux_mode: None,
            linux_ignore_hosts: None,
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
            assert!(script.starts_with("#!/bin/sh\n"));
            assert!(script.contains("export HTTP_PROXY='http://127.0.0.1:8888'"));
            assert!(script.contains("export HTTPS_PROXY='http://127.0.0.1:8888'"));
            assert!(script.contains("export NO_PROXY='localhost,127.0.0.1,::1'"));
            assert!(script.contains("exec \"${SHELL:-/bin/sh}\" -l"));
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

    fn make_manager_test_record(id: &str, seq_no: i64, host: &str, payload: &[u8]) -> CaptureEntryRecord {
        use crate::capture::types::{CaptureTiming, TlsCaptureState};
        CaptureEntryRecord {
            detail: CaptureEntryDetail {
                summary: CaptureEntrySummary {
                    id: id.to_string(),
                    seq_no,
                    scheme: "https".to_string(),
                    host: host.to_string(),
                    port: 443,
                    method: "POST".to_string(),
                    path: format!("/p/{seq_no}"),
                    query_string: String::new(),
                    status_code: Some(200),
                    content_type: "application/octet-stream".to_string(),
                    resource_type: "bin".to_string(),
                    tls_state: TlsCaptureState::MitmDecrypted,
                    is_replay: false,
                    intercepted_phase: None,
                    error_code: None,
                    request_size: payload.len() as u64,
                    response_size: payload.len() as u64,
                    duration_ms: 10.0,
                    started_at_ms: 1_760_000_000_000 + seq_no,
                    req_truncated: false,
                    resp_truncated: false,
                    is_binary: true,
                    matched_rule: None,
                    ws_frame_count: 0,
                    client_app_id: None,
                    client_app_name: None,
                    client_pid: None,
                    client_app_kind: crate::capture::types::ClientAppKind::Unknown,
                },
                reason: "OK".to_string(),
                protocol: "HTTP/1.1".to_string(),
                client_addr: "127.0.0.1:12345".to_string(),
                remote_ip: "93.184.216.34".to_string(),
                upstream_proxy_used: None,
                timing: CaptureTiming::default(),
                request_headers: Default::default(),
                response_headers: Default::default(),
                request_body_preview: String::new(),
                response_body_preview: String::new(),
                request_body_is_base64: true,
                response_body_is_base64: true,
                error_message: None,
                ws_frames: Vec::new(),
            },
            request_body_blob: payload.to_vec(),
            response_body_blob: payload.to_vec(),
        }
    }

    #[tokio::test]
    async fn undo_redo_clear_delete_host_and_preserve_new_traffic() {
        let (_dir, mgr, _os, _ca) = build_test_manager().await;
        let initial = vec![
            make_manager_test_record("u1", 1, "a.example.com", &[0, 1, 2, 255]),
            make_manager_test_record("u2", 2, "b.example.com", b"hello"),
            make_manager_test_record("u3", 3, "a.example.com", b"world"),
        ];
        mgr.inner.store.insert_entries_batch(&initial, 100).await.unwrap();

        // Clear all -> undo -> new traffic arrives -> redo keeps new traffic.
        assert_eq!(mgr.clear_entries().await.unwrap(), 3);
        let st = mgr.get_status();
        assert_eq!(st.total_captured, 0);
        assert!(st.can_undo);
        assert!(!st.can_redo);
        assert_eq!(st.next_undo.as_ref().unwrap().action_kind, CaptureUndoActionKind::ClearAll);
        assert_eq!(st.next_undo.as_ref().unwrap().affected_count, 3);
        let clear_step_id = st.next_undo.as_ref().unwrap().step_id;
        assert!(clear_step_id > 0);

        // Clearing an empty list must NOT clobber existing undo/redo stacks.
        assert_eq!(mgr.clear_entries().await.unwrap(), 0);
        assert!(mgr.get_status().can_undo);
        assert_eq!(mgr.get_status().next_undo.as_ref().unwrap().affected_count, 3);
        assert_eq!(mgr.get_status().next_undo.as_ref().unwrap().step_id, clear_step_id);

        let undone = mgr.undo_entries().await.unwrap();
        assert!(undone.performed);
        assert_eq!(undone.step_id, Some(clear_step_id));
        assert_eq!(undone.action_kind, Some(CaptureUndoActionKind::ClearAll));
        assert_eq!(undone.affected_count, 3);
        assert_eq!(undone.total_captured, 3);
        assert!(!undone.can_undo);
        assert!(undone.can_redo);
        let restored_u1 = mgr.inner.store.get_entry_record("u1").await.unwrap().unwrap();
        assert_eq!(restored_u1.response_body_blob, vec![0, 1, 2, 255]);

        // New entry captured after undo must survive redo.
        let newer = make_manager_test_record("u4", 4, "c.example.com", b"new");
        mgr.inner.store.insert_entries_batch(&[newer], 100).await.unwrap();
        let redone = mgr.redo_entries().await.unwrap();
        assert!(redone.performed);
        assert_eq!(redone.step_id, Some(clear_step_id));
        assert_eq!(redone.total_captured, 1);
        assert_eq!(redone.entries.len(), 1);
        assert_eq!(redone.entries[0].id, "u4");
        assert!(redone.can_undo);
        assert!(!redone.can_redo);

        // Multi-step deleteEntries + deleteEntriesByHost undo/redo.
        let extra = vec![
            make_manager_test_record("d1", 5, "dup.test", b"x"),
            make_manager_test_record("d2", 6, "dup.test", b"y"),
        ];
        mgr.inner.store.insert_entries_batch(&extra, 100).await.unwrap();
        assert_eq!(mgr.delete_entries(vec!["u4".to_string()]).await.unwrap(), 1);
        assert_eq!(mgr.delete_entries_by_host("dup.test").await.unwrap(), 2);
        assert_eq!(mgr.get_status().total_captured, 0);

        let u_host = mgr.undo_entries().await.unwrap();
        assert_eq!(u_host.action_kind, Some(CaptureUndoActionKind::DeleteByHost));
        assert_eq!(u_host.host.as_deref(), Some("dup.test"));
        assert_eq!(u_host.entries.len(), 2);

        let u_single = mgr.undo_entries().await.unwrap();
        assert_eq!(u_single.action_kind, Some(CaptureUndoActionKind::DeleteEntries));
        assert_eq!(u_single.entries.len(), 3);

        // deleteEntriesByApp + undo/redo roundtrip.
        let mut app_rec = make_manager_test_record("app-1", 7, "app.test", b"z");
        app_rec.detail.summary.client_app_id = Some("com.example.App".to_string());
        app_rec.detail.summary.client_app_name = Some("Example App".to_string());
        app_rec.detail.summary.client_app_kind = crate::capture::types::ClientAppKind::LocalApp;
        mgr.inner.store.insert_entries_batch(&[app_rec], 100).await.unwrap();
        assert_eq!(mgr.delete_entries_by_app("com.example.app").await.unwrap(), 1);
        let u_app = mgr.undo_entries().await.unwrap();
        assert!(u_app.performed);
        assert_eq!(u_app.action_kind, Some(CaptureUndoActionKind::DeleteByApp));
        assert_eq!(u_app.host.as_deref(), Some("com.example.app"));
        assert_eq!(mgr.redo_entries().await.unwrap().action_kind, Some(CaptureUndoActionKind::DeleteByApp));

        mgr.shutdown().await;
    }

    #[test]
    fn undo_stack_enforces_step_and_byte_limits_keeping_newest() {
        let mut stack = CaptureUndoStack::default();
        // Enforce step cap = 3 while keeping newest entries.
        for i in 1..=5 {
            stack.push_with_limits(
                CaptureUndoActionKind::DeleteEntries,
                None,
                vec![make_manager_test_record(&format!("s{i}"), i, "example.com", b"a")],
                3,
                10 * 1024 * 1024,
                10 * 1024 * 1024,
            );
        }
        assert_eq!(stack.past.len(), 3);
        assert_eq!(stack.past.front().unwrap().records[0].detail.summary.id, "s3");
        assert_eq!(stack.past.back().unwrap().records[0].detail.summary.id, "s5");

        // Byte cap evicts older steps but always retains the single newest step.
        let mut byte_stack = CaptureUndoStack::default();
        byte_stack.push_with_limits(
            CaptureUndoActionKind::ClearAll,
            None,
            vec![make_manager_test_record("b1", 1, "example.com", &vec![1u8; 4096])],
            20,
            6000,
            100_000,
        );
        byte_stack.push_with_limits(
            CaptureUndoActionKind::ClearAll,
            None,
            vec![make_manager_test_record("b2", 2, "example.com", &vec![2u8; 8192])],
            20,
            6000,
            100_000,
        );
        assert_eq!(byte_stack.past.len(), 1);
        assert_eq!(byte_stack.past.back().unwrap().records[0].detail.summary.id, "b2");

        // Single-step cap truncates oldest records while preserving at least 1 newest record.
        let mut single_stack = CaptureUndoStack::default();
        single_stack.push_with_limits(
            CaptureUndoActionKind::ClearAll,
            None,
            vec![
                make_manager_test_record("c3", 3, "example.com", &vec![3u8; 2048]),
                make_manager_test_record("c2", 2, "example.com", &vec![2u8; 2048]),
                make_manager_test_record("c1", 1, "example.com", &vec![1u8; 2048]),
            ],
            20,
            100_000,
            3500,
        );
        assert_eq!(single_stack.past.back().unwrap().records.len(), 1);
        assert_eq!(single_stack.past.back().unwrap().records[0].detail.summary.id, "c3");
    }

    #[tokio::test]
    async fn set_system_proxy_is_idempotent_and_reuses_stale_original_snapshot() {
        let (_dir, mgr, os, _ca) = build_test_manager().await;
        // Simulate an already-active real user proxy on 127.0.0.1:7890.
        let original_state = SystemProxyState {
            platform: "macos".to_string(),
            services: vec![NetworkServiceProxyState {
                name: "Wi-Fi".to_string(),
                http_enabled: true,
                http_host: "127.0.0.1".to_string(),
                http_port: 7890,
                https_enabled: true,
                https_host: "127.0.0.1".to_string(),
                https_port: 7890,
                bypass_domains: vec!["localhost".to_string()],
            }],
            auto_config_url: None,
            raw_proxy_server: None,
            raw_proxy_override: None,
            linux_mode: None,
            linux_ignore_hosts: None,
        };
        let mut settings = mgr.get_settings();
        settings.port = 18888;
        mgr.update_settings(settings).await.unwrap();
        mgr.start().await.unwrap();

        // Seed a stale snapshot representing the true pre-crash proxy (7890) while the OS
        // currently looks taken-over (18888).
        let stale_snap = SysProxySnapshot {
            id: "stale-1".to_string(),
            platform: "macos".to_string(),
            service_or_scope: "Wi-Fi".to_string(),
            original_state_json: serde_json::to_string(&original_state).unwrap(),
            captured_port: 18888,
            upstream_proxy_url: Some("http://127.0.0.1:7890".to_string()),
            active: true,
            created_at_utc: Utc::now().to_rfc3339(),
        };
        mgr.inner.store.save_proxy_snapshot(&stale_snap).await.unwrap();
        *mgr.inner.stale_snapshot.write().unwrap() = Some(stale_snap);
        *os.state.lock().unwrap() = SystemProxyState {
            platform: "macos".to_string(),
            services: vec![NetworkServiceProxyState {
                name: "Wi-Fi".to_string(),
                http_enabled: true,
                http_host: "127.0.0.1".to_string(),
                http_port: 18888,
                https_enabled: true,
                https_host: "127.0.0.1".to_string(),
                https_port: 18888,
                bypass_domains: vec!["localhost".to_string()],
            }],
            auto_config_url: None,
            raw_proxy_server: None,
            raw_proxy_override: None,
            linux_mode: None,
            linux_ignore_hosts: None,
        };

        // Calling set_system_proxy(true) twice must reuse stale original (7890) and be idempotent.
        mgr.set_system_proxy(true).await.unwrap();
        let active_after_first = mgr.inner.store.get_active_proxy_snapshot().await.unwrap().unwrap();
        let saved_first: SystemProxyState =
            serde_json::from_str(&active_after_first.original_state_json).unwrap();
        assert_eq!(saved_first.services[0].http_port, 7890);

        mgr.set_system_proxy(true).await.unwrap();
        let active_after_second = mgr.inner.store.get_active_proxy_snapshot().await.unwrap().unwrap();
        assert_eq!(active_after_second.id, active_after_first.id);

        // Disabling restores the real original proxy (7890), NOT SimMock's 18888.
        mgr.set_system_proxy(false).await.unwrap();
        let restored = os.state.lock().unwrap().clone();
        assert_eq!(restored.services[0].http_port, 7890);

        mgr.shutdown().await;
    }

    #[tokio::test]
    async fn proxy_streams_oversized_bodies_preserves_multi_set_cookie_and_bounds_replay() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (_dir, mgr, _os, ca) = build_test_manager().await;
        let big_payload = vec![b'X'; 128 * 1024]; // > 64 KB cap used below
        let big_payload_srv = big_payload.clone();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = listener.accept().await else {
                    break;
                };
                let resp_bytes = big_payload_srv.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut tmp = [0u8; 4096];
                    let header_end = loop {
                        let Ok(n) = s.read(&mut tmp).await else { return };
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            break pos + 4;
                        }
                    };
                    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
                    let content_len = head
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            k.eq_ignore_ascii_case("content-length")
                                .then(|| v.trim().parse::<usize>().ok())
                                .flatten()
                        })
                        .unwrap_or(0);
                    while buf.len() - header_end < content_len {
                        let Ok(n) = s.read(&mut tmp).await else { return };
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                    }
                    if head.starts_with("POST /upload ") {
                        let body_len = buf.len() - header_end;
                        let reply = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nSet-Cookie: a=1; Path=/\r\nSet-Cookie: b=2; HttpOnly\r\nConnection: close\r\n\r\n{body_len}",
                            body_len.to_string().len()
                        );
                        let _ = s.write_all(reply.as_bytes()).await;
                    } else if head.starts_with("GET /big ") {
                        let header = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nSet-Cookie: s1=one\r\nSet-Cookie: s2=two\r\nConnection: close\r\n\r\n",
                            resp_bytes.len()
                        );
                        let _ = s.write_all(header.as_bytes()).await;
                        let _ = s.write_all(&resp_bytes).await;
                    } else {
                        let _ = s
                            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                            .await;
                    }
                });
            }
        });

        let mut settings = mgr.get_settings();
        settings.capture_loopback = true;
        settings.breakpoint_max_body_bytes = 64 * 1024;
        settings.body_preview_max_bytes = 64 * 1024;
        mgr.update_settings(settings).await.unwrap();
        let st = mgr.start().await.unwrap();
        let proxy_port = st.port;

        let client = reqwest::Client::builder()
            .proxy(reqwest::Proxy::all(format!("http://127.0.0.1:{proxy_port}")).unwrap())
            .build()
            .unwrap();

        // 1. Oversized upload + multi Set-Cookie preservation.
        let upload_resp = client
            .post(format!("http://127.0.0.1:{upstream_port}/upload"))
            .body(big_payload.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(upload_resp.status(), 200);
        let cookies: Vec<&str> = upload_resp
            .headers()
            .get_all("set-cookie")
            .iter()
            .map(|v| v.to_str().unwrap())
            .collect();
        assert_eq!(cookies.len(), 2, "expected both Set-Cookie headers preserved, got {cookies:?}");
        assert_eq!(upload_resp.text().await.unwrap(), big_payload.len().to_string());

        // 2. Enable global response intercept so GET /big hits the response breakpoint/rewrite path
        // and must overflow back to lossless streaming without truncation or hanging pending.
        mgr.set_intercept_modes(false, true, Some(BreakpointScope::All))
            .await
            .unwrap();
        let big_resp = client
            .get(format!("http://127.0.0.1:{upstream_port}/big"))
            .send()
            .await
            .unwrap();
        assert_eq!(big_resp.status(), 200);
        let big_cookies: Vec<&str> = big_resp
            .headers()
            .get_all("set-cookie")
            .iter()
            .map(|v| v.to_str().unwrap())
            .collect();
        assert_eq!(big_cookies.len(), 2);
        let received = big_resp.bytes().await.unwrap();
        assert_eq!(received.len(), big_payload.len());
        assert!(mgr.list_pending_intercepts().is_empty());

        // 3. MapLocalFile rejects CA private key at BOTH validation time and runtime (via symlink -> 403).
        let ca_key_path = ca.capture_root().join("ca").join("root-ca.key");
        let val_err = mgr
            .inner
            .shared
            .rewrite_engine
            .replace_rules(vec![CaptureRewriteRule {
                id: "rw-sec".to_string(),
                name: "SecTest".to_string(),
                enabled: true,
                kind: crate::capture::types::RewriteRuleKind::MapLocalFile,
                url_pattern: "*/secret-key*".to_string(),
                is_regex: false,
                methods: vec![],
                target_url: None,
                local_file_path: Some(ca_key_path.to_string_lossy().to_string()),
                mock_port: None,
                mock_path_override: None,
                actions: vec![],
                sort_order: 1,
            }])
            .unwrap_err();
        assert_eq!(val_err.code, "capture.map_local_forbidden");

        // Ensure capture root exists, then verify runtime canonicalize guard rejects symlink / directory targets.
        let _ = ca.ensure_loaded();
        let target_path = if ca_key_path.exists() {
            #[cfg(unix)]
            {
                let link = _dir.path().join("harmless.txt");
                let _ = std::os::unix::fs::symlink(&ca_key_path, &link);
                link
            }
            #[cfg(not(unix))]
            {
                ca.capture_root().to_path_buf()
            }
        } else {
            ca.capture_root().to_path_buf()
        };
        mgr.inner
            .shared
            .rewrite_engine
            .replace_rules(vec![CaptureRewriteRule {
                id: "rw-sec-rt".to_string(),
                name: "SecTestRt".to_string(),
                enabled: true,
                kind: crate::capture::types::RewriteRuleKind::MapLocalFile,
                url_pattern: "*/secret-key*".to_string(),
                is_regex: false,
                methods: vec![],
                target_url: None,
                local_file_path: Some(target_path.to_string_lossy().to_string()),
                mock_port: None,
                mock_path_override: None,
                actions: vec![],
                sort_order: 1,
            }])
            .unwrap();
        let forbidden = client
            .get(format!("http://127.0.0.1:{upstream_port}/secret-key"))
            .send()
            .await
            .unwrap();
        assert_eq!(forbidden.status(), 403);

        // 4. Bounded replay response read caps stored blob at body_preview_max_bytes while reporting full response_size.
        let mut big_entry_opt = None;
        for _ in 0..40 {
            mgr.flush_ingest(false).await;
            let entries = mgr.list_entries(CaptureListFilter::default()).await.unwrap();
            if let Some(found) = entries.into_iter().find(|e| e.path == "/big") {
                big_entry_opt = Some(found);
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        let big_entry = big_entry_opt.expect("big entry recorded");
        let replayed = mgr.replay_entry(&big_entry.id, true).await.unwrap();
        assert_eq!(replayed.summary.response_size, big_payload.len() as u64);
        assert!(replayed.summary.resp_truncated);
        let stored_replay = mgr.inner.store.get_entry_record(&replayed.summary.id).await.unwrap().unwrap();
        assert_eq!(stored_replay.response_body_blob.len(), 64 * 1024);

        mgr.shutdown().await;
    }

    #[tokio::test]
    async fn import_har_advances_seq_bypass_syncs_os_and_terminal_script_is_posix() {
        let (_dir, mgr, os, _ca) = build_test_manager().await;
        let har_json = serde_json::json!({
            "log": {
                "entries": [
                    {
                        "startedDateTime": "2026-01-01T00:00:00Z",
                        "time": 12.0,
                        "request": { "method": "GET", "url": "http://har.example/a", "headers": [] },
                        "response": { "status": 200, "statusText": "OK", "headers": [], "content": { "mimeType": "text/plain", "text": "a" } }
                    },
                    {
                        "startedDateTime": "2026-01-01T00:00:01Z",
                        "time": 15.0,
                        "request": { "method": "GET", "url": "http://har.example/b", "headers": [] },
                        "response": { "status": 200, "statusText": "OK", "headers": [], "content": { "mimeType": "text/plain", "text": "b" } }
                    }
                ]
            }
        })
        .to_string();
        let imported = mgr.import_har(&har_json).await.unwrap();
        assert_eq!(imported.len(), 2);
        let max_seq = imported.iter().map(|s| s.seq_no).max().unwrap();
        assert!(mgr.inner.shared.next_seq_no.load(Ordering::SeqCst) >= max_seq);
        assert_eq!(mgr.get_status().total_captured, 2);

        // Enabling system proxy then adding a bypass domain syncs OS proxy bypass list immediately.
        let mut settings = mgr.get_settings();
        settings.port = 18889;
        mgr.update_settings(settings).await.unwrap();
        mgr.start().await.unwrap();
        mgr.set_system_proxy(true).await.unwrap();
        mgr.add_domain_rule("bypass", "*.corp.internal").await.unwrap();
        let applied_bypass = os.state.lock().unwrap().services[0].bypass_domains.clone();
        assert!(applied_bypass.iter().any(|d| d == "*.corp.internal"));
        mgr.remove_domain_rule("bypass", "*.corp.internal").await.unwrap();
        let after_remove = os.state.lock().unwrap().services[0].bypass_domains.clone();
        assert!(!after_remove.iter().any(|d| d == "*.corp.internal"));

        #[cfg(unix)]
        {
            let script = build_proxy_terminal_script("http://127.0.0.1:8888", "a'b$(whoami)");
            assert!(script.starts_with("#!/bin/sh\n"));
            assert!(script.contains("'a'\\''b$(whoami)'"));
            assert!(script.contains("exec \"${SHELL:-/bin/sh}\" -l"));
        }

        mgr.shutdown().await;
    }

    #[tokio::test]
    async fn clear_entries_resets_seq_no_to_one_and_handles_undo_redo_without_collisions() {
        let (_dir, mgr, _os, _ca) = build_test_manager().await;

        let allocate = |mgr: &CaptureManager| {
            mgr.inner.shared.next_seq_no.fetch_add(1, Ordering::SeqCst) + 1
        };

        // 1) Initial 1..=3 -> clear resets next_seq_no to 0 -> new traffic starts at 1, 2.
        let initial = vec![
            make_manager_test_record("c1", allocate(&mgr), "a.test", b"1"),
            make_manager_test_record("c2", allocate(&mgr), "a.test", b"2"),
            make_manager_test_record("c3", allocate(&mgr), "a.test", b"3"),
        ];
        mgr.inner.store.insert_entries_batch(&initial, 100).await.unwrap();
        assert_eq!(mgr.clear_entries().await.unwrap(), 3);
        assert_eq!(mgr.inner.shared.next_seq_no.load(Ordering::SeqCst), 0);

        let n1 = make_manager_test_record("n1", allocate(&mgr), "b.test", b"n1");
        let n2 = make_manager_test_record("n2", allocate(&mgr), "b.test", b"n2");
        assert_eq!(n1.detail.summary.seq_no, 1);
        assert_eq!(n2.detail.summary.seq_no, 2);
        mgr.inner.store.insert_entries_batch(&[n1, n2], 100).await.unwrap();

        // 2) Undo clear shifts post-clear entries to 4, 5 while restoring 1..=3.
        let undone = mgr.undo_entries().await.unwrap();
        assert!(undone.performed);
        assert_eq!(
            undone.entries.iter().map(|e| (e.id.as_str(), e.seq_no)).collect::<Vec<_>>(),
            vec![("n2", 5), ("n1", 4), ("c3", 3), ("c2", 2), ("c1", 1)]
        );
        assert_eq!(mgr.inner.shared.next_seq_no.load(Ordering::SeqCst), 5);
        assert_eq!(allocate(&mgr), 6);
        mgr.inner.shared.next_seq_no.store(5, Ordering::SeqCst);

        // 3) Redo clear with post-clear entries present keeps 4, 5 and does NOT reset or double-shift.
        let redone = mgr.redo_entries().await.unwrap();
        assert!(redone.performed);
        assert_eq!(
            redone.entries.iter().map(|e| (e.id.as_str(), e.seq_no)).collect::<Vec<_>>(),
            vec![("n2", 5), ("n1", 4)]
        );
        assert_eq!(mgr.inner.shared.next_seq_no.load(Ordering::SeqCst), 5);
        let undone_again = mgr.undo_entries().await.unwrap();
        assert_eq!(
            undone_again.entries.iter().map(|e| (e.id.as_str(), e.seq_no)).collect::<Vec<_>>(),
            vec![("n2", 5), ("n1", 4), ("c3", 3), ("c2", 2), ("c1", 1)]
        );

        // 4) Delete (4, 5) -> Clear (1..=3) -> new entry (1) -> Undo Clear -> Undo Delete.
        assert_eq!(mgr.delete_entries(vec!["n1".to_string(), "n2".to_string()]).await.unwrap(), 2);
        assert_eq!(mgr.clear_entries().await.unwrap(), 3);
        assert_eq!(mgr.inner.shared.next_seq_no.load(Ordering::SeqCst), 0);
        let n3 = make_manager_test_record("n3", allocate(&mgr), "c.test", b"n3");
        assert_eq!(n3.detail.summary.seq_no, 1);
        mgr.inner.store.insert_entries_batch(&[n3], 100).await.unwrap();

        let u_clear = mgr.undo_entries().await.unwrap();
        assert_eq!(
            u_clear.entries.iter().map(|e| (e.id.as_str(), e.seq_no)).collect::<Vec<_>>(),
            vec![("n3", 6), ("c3", 3), ("c2", 2), ("c1", 1)]
        );
        let u_delete = mgr.undo_entries().await.unwrap();
        assert_eq!(
            u_delete.entries.iter().map(|e| (e.id.as_str(), e.seq_no)).collect::<Vec<_>>(),
            vec![("n3", 6), ("n2", 5), ("n1", 4), ("c3", 3), ("c2", 2), ("c1", 1)]
        );

        // 5) Clear -> Undo (no new traffic) -> Redo Clear (empty table) resets next_seq_no to 0.
        assert_eq!(mgr.clear_entries().await.unwrap(), 6);
        let _ = mgr.undo_entries().await.unwrap();
        let redone_empty = mgr.redo_entries().await.unwrap();
        assert!(redone_empty.performed);
        assert_eq!(redone_empty.total_captured, 0);
        assert_eq!(mgr.inner.shared.next_seq_no.load(Ordering::SeqCst), 0);
        assert_eq!(allocate(&mgr), 1);

        mgr.shutdown().await;
    }

    #[tokio::test]
    async fn clearing_or_restoring_proxy_clears_detected_upstream_and_probe_reports_reachability() {
        let (_dir, mgr, os, _ca) = build_test_manager().await;
        // Start with a fake pre-existing proxy on OS state.
        *os.state.lock().unwrap() = SystemProxyState {
            platform: "macos".to_string(),
            services: vec![NetworkServiceProxyState {
                name: "Wi-Fi".to_string(),
                http_enabled: true,
                http_host: "127.0.0.1".to_string(),
                http_port: 19991,
                https_enabled: true,
                https_host: "127.0.0.1".to_string(),
                https_port: 19991,
                bypass_domains: vec![],
            }],
            auto_config_url: None,
            raw_proxy_server: None,
            raw_proxy_override: None,
            linux_mode: None,
            linux_ignore_hosts: None,
        };
        let mut settings = mgr.get_settings();
        settings.port = 18891;
        settings.auto_system_proxy = false;
        mgr.update_settings(settings).await.unwrap();

        // start() refreshes detected_upstream_proxy in AutoFollowOriginal when not taking over OS proxy.
        let started = mgr.start().await.unwrap();
        assert_eq!(
            started.active_upstream_proxy.as_deref(),
            Some("http://127.0.0.1:19991")
        );

        // Take over then disable system proxy -> clears detected_upstream_proxy & upstream_proxy_error.
        mgr.set_system_proxy(true).await.unwrap();
        mgr.inner
            .shared
            .report_upstream_proxy_error(Some("refused".to_string()));
        let disabled = mgr.set_system_proxy(false).await.unwrap();
        assert_eq!(disabled.active_upstream_proxy, None);
        assert_eq!(disabled.upstream_proxy_error, None);

        // restore_stale_proxy clears detected_upstream_proxy & error.
        *mgr.inner.shared.detected_upstream_proxy.write().unwrap() =
            Some("http://127.0.0.1:19992".to_string());
        mgr.inner
            .shared
            .report_upstream_proxy_error(Some("stale-err".to_string()));
        let restored = mgr.restore_stale_proxy().await.unwrap();
        assert_eq!(restored.active_upstream_proxy, None);
        assert_eq!(restored.upstream_proxy_error, None);

        // dismiss_stale_proxy clears detected_upstream_proxy & error.
        *mgr.inner.shared.detected_upstream_proxy.write().unwrap() =
            Some("http://127.0.0.1:19993".to_string());
        mgr.inner
            .shared
            .report_upstream_proxy_error(Some("stale-err-2".to_string()));
        let dismissed = mgr.dismiss_stale_proxy().await.unwrap();
        assert_eq!(dismissed.active_upstream_proxy, None);
        assert_eq!(dismissed.upstream_proxy_error, None);

        // Probe reachable ephemeral listener vs closed port.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let open_port = listener.local_addr().unwrap().port();
        let ok_probe = mgr
            .probe_upstream_proxy(Some(format!("http://127.0.0.1:{open_port}")))
            .await;
        assert!(ok_probe.reachable);
        assert_eq!(ok_probe.error, None);
        drop(listener);

        let fail_probe = mgr
            .probe_upstream_proxy(Some(format!("http://127.0.0.1:{open_port}")))
            .await;
        assert!(!fail_probe.reachable);
        assert!(fail_probe.error.unwrap_or_default().contains("TCP connect"));

        mgr.shutdown().await;
    }
}

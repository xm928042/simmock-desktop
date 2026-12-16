//! Recursive workspace filesystem watcher with self-write suppression and event debouncing.

use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::Utc;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, mpsc};
use tokio::task::JoinHandle;

use crate::error::DesktopHostError;

/// Default suppression window for host-originated file writes to prevent hot-reload loops.
pub const DEFAULT_SELF_WRITE_SUPPRESSION_MS: u64 = 600;

/// Default quiet-period debounce window for coalescing burst filesystem events.
pub const DEFAULT_DEBOUNCE_MS: u64 = 200;

const EVENT_CHANNEL_CAPACITY: usize = 128;
const PRUNE_THRESHOLD: usize = 256;

/// Tracks recently written host paths so self-originated writes do not trigger reload loops.
#[derive(Debug, Clone)]
pub struct SelfWriteTracker {
    entries: Arc<Mutex<HashMap<PathBuf, Instant>>>,
    suppression_window: Duration,
}

impl Default for SelfWriteTracker {
    fn default() -> Self {
        Self::new(Duration::from_millis(DEFAULT_SELF_WRITE_SUPPRESSION_MS))
    }
}

impl SelfWriteTracker {
    /// Creates a new [`SelfWriteTracker`] with the given suppression duration.
    #[must_use]
    pub fn new(suppression_window: Duration) -> Self {
        Self {
            entries: Arc::new(Mutex::new(HashMap::new())),
            suppression_window,
        }
    }

    /// Returns the configured suppression window.
    #[must_use]
    pub fn suppression_window(&self) -> Duration {
        self.suppression_window
    }

    /// Records a host-initiated write or removal for `path`.
    ///
    /// Normalizes symlinked ancestors (for example macOS `/var` -> `/private/var`) so
    /// pre-creation paths match post-creation OS watcher events reliably.
    pub fn record_write(&self, path: &Path) {
        let normalized = normalize_watch_path(path);
        let now = Instant::now();
        let mut guard = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.len() >= PRUNE_THRESHOLD {
            let window = self.suppression_window;
            guard.retain(|_, ts| now.saturating_duration_since(*ts) <= window);
        }
        guard.insert(normalized, now);
    }

    /// Returns `true` if `path` falls within the active self-write suppression window,
    /// while pruning any expired entries.
    #[must_use]
    pub fn is_suppressed(&self, path: &Path) -> bool {
        let normalized = normalize_watch_path(path);
        let now = Instant::now();
        let window = self.suppression_window;
        let mut guard = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.retain(|_, ts| now.saturating_duration_since(*ts) <= window);
        guard.contains_key(&normalized)
    }

    /// Clears all tracked self-write entries.
    pub fn clear(&self) {
        let mut guard = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.clear();
    }
}

/// Coalesced external filesystem change notification emitted for a watched workspace.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceChangedEvent {
    /// Logical identifier of the watched workspace.
    pub workspace_id: String,
    /// Root directory of the watched workspace.
    pub root_path: PathBuf,
    /// Sorted unique workspace-relative paths (forward-slash separated) that changed.
    pub changed_relative_paths: Vec<String>,
    /// ISO-8601 UTC timestamp when the coalesced change batch was emitted.
    pub detected_at_utc: String,
}

struct WorkspaceWatchHandle {
    _watcher: RecommendedWatcher,
    active: Arc<AtomicBool>,
    debounce_task: JoinHandle<()>,
}

impl Drop for WorkspaceWatchHandle {
    fn drop(&mut self) {
        self.active.store(false, Ordering::SeqCst);
        self.debounce_task.abort();
    }
}

struct WatcherInner {
    debounce: Duration,
    tracker: SelfWriteTracker,
    event_tx: broadcast::Sender<WorkspaceChangedEvent>,
    handles: Mutex<HashMap<String, WorkspaceWatchHandle>>,
}

/// Manages recursive filesystem watchers across multiple open workspaces.
#[derive(Clone)]
pub struct WorkspaceWatcher {
    inner: Arc<WatcherInner>,
}

impl std::fmt::Debug for WorkspaceWatcher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let watched = self.watched_workspace_ids();
        f.debug_struct("WorkspaceWatcher")
            .field("debounce", &self.inner.debounce)
            .field("watched_workspace_ids", &watched)
            .finish()
    }
}

impl Default for WorkspaceWatcher {
    fn default() -> Self {
        Self::new()
    }
}

impl WorkspaceWatcher {
    /// Creates a new [`WorkspaceWatcher`] with default debounce (`200ms`) and
    /// self-write suppression (`600ms`).
    #[must_use]
    pub fn new() -> Self {
        Self::with_config(
            Duration::from_millis(DEFAULT_DEBOUNCE_MS),
            Duration::from_millis(DEFAULT_SELF_WRITE_SUPPRESSION_MS),
        )
    }

    /// Creates a new [`WorkspaceWatcher`] with explicit debounce and suppression windows.
    #[must_use]
    pub fn with_config(debounce: Duration, suppression_window: Duration) -> Self {
        let (event_tx, _) = broadcast::channel(EVENT_CHANNEL_CAPACITY);
        Self {
            inner: Arc::new(WatcherInner {
                debounce,
                tracker: SelfWriteTracker::new(suppression_window),
                event_tx,
                handles: Mutex::new(HashMap::new()),
            }),
        }
    }

    /// Returns a clone of the shared [`SelfWriteTracker`].
    #[must_use]
    pub fn tracker(&self) -> SelfWriteTracker {
        self.inner.tracker.clone()
    }

    /// Subscribes to coalesced [`WorkspaceChangedEvent`] notifications across all watched workspaces.
    #[must_use]
    pub fn subscribe(&self) -> broadcast::Receiver<WorkspaceChangedEvent> {
        self.inner.event_tx.subscribe()
    }

    /// Returns the sorted list of currently watched workspace identifiers.
    #[must_use]
    pub fn watched_workspace_ids(&self) -> Vec<String> {
        let guard = self
            .inner
            .handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut ids: Vec<String> = guard.keys().cloned().collect();
        ids.sort();
        ids
    }

    /// Starts (or restarts) recursive watching on `root_path` for `workspace_id`.
    pub fn watch_workspace(
        &self,
        workspace_id: impl Into<String>,
        root_path: impl AsRef<Path>,
    ) -> Result<(), DesktopHostError> {
        let workspace_id = workspace_id.into();
        if workspace_id.trim().is_empty() {
            return Err(DesktopHostError::invalid_input(
                "工作区标识不能为空",
                "Workspace ID must not be empty",
            ));
        }

        let display_root = root_path.as_ref().to_path_buf();
        let canonical_root = fs::canonicalize(&display_root).map_err(|err| {
            DesktopHostError::io(
                format!("无法解析待监听工作区目录 `{}`", display_root.display()),
                format!(
                    "Failed to resolve watched workspace directory `{}`",
                    display_root.display()
                ),
                err,
            )
        })?;
        if !canonical_root.is_dir() {
            return Err(DesktopHostError::new(
                "desktop.invalid_workspace_path",
                format!("待监听路径 `{}` 不是有效目录", display_root.display()),
                format!(
                    "Watched path `{}` is not a valid directory",
                    display_root.display()
                ),
            ));
        }

        let runtime = tokio::runtime::Handle::try_current().map_err(|err| {
            DesktopHostError::internal(
                format!("启动文件监听器需要有效的 Tokio 运行时：{err}"),
                format!("Starting workspace watcher requires an active Tokio runtime: {err}"),
            )
        })?;

        let (raw_tx, raw_rx) = mpsc::unbounded_channel::<String>();
        let tracker = self.inner.tracker.clone();
        let callback_root = canonical_root.clone();
        let active = Arc::new(AtomicBool::new(true));
        let callback_active = active.clone();

        let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
            if !callback_active.load(Ordering::SeqCst) {
                return;
            }
            let Ok(event) = res else {
                return;
            };
            if matches!(event.kind, EventKind::Access(_)) {
                return;
            }

            for raw_path in event.paths {
                let normalized = normalize_watch_path(&raw_path);
                let Ok(rel) = normalized.strip_prefix(&callback_root) else {
                    continue;
                };
                if rel.as_os_str().is_empty() || should_ignore_relative_path(rel) {
                    continue;
                }
                if fs::symlink_metadata(&normalized)
                    .map(|meta| meta.is_dir())
                    .unwrap_or(false)
                {
                    continue;
                }
                if tracker.is_suppressed(&normalized) {
                    continue;
                }
                let rel_string = path_to_slash_string(rel);
                if !rel_string.is_empty() {
                    let _ = raw_tx.send(rel_string);
                }
            }
        })
        .map_err(|err| {
            DesktopHostError::io(
                "创建文件系统监听器失败",
                "Failed to initialize filesystem watcher",
                err,
            )
        })?;

        watcher
            .watch(&canonical_root, RecursiveMode::Recursive)
            .map_err(|err| {
                DesktopHostError::io(
                    format!("注册工作区目录监听失败 `{}`", display_root.display()),
                    format!(
                        "Failed to watch workspace directory `{}`",
                        display_root.display()
                    ),
                    err,
                )
            })?;

        let debounce = self.inner.debounce;
        let event_tx = self.inner.event_tx.clone();
        let task_ws_id = workspace_id.clone();
        let task_active = active.clone();
        let debounce_task = runtime.spawn(run_debounce_loop(
            task_ws_id,
            display_root,
            debounce,
            task_active,
            raw_rx,
            event_tx,
        ));

        let mut guard = self
            .inner
            .handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.insert(
            workspace_id,
            WorkspaceWatchHandle {
                _watcher: watcher,
                active,
                debounce_task,
            },
        );

        Ok(())
    }

    /// Stops watching `workspace_id`. Returns `true` if a watcher was active and removed.
    pub fn unwatch_workspace(&self, workspace_id: &str) -> bool {
        let mut guard = self
            .inner
            .handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(handle) = guard.remove(workspace_id) {
            handle.active.store(false, Ordering::SeqCst);
            true
        } else {
            false
        }
    }

    /// Stops all active workspace watchers immediately.
    pub fn stop_all(&self) {
        let mut guard = self
            .inner
            .handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for handle in guard.values() {
            handle.active.store(false, Ordering::SeqCst);
        }
        guard.clear();
    }
}

async fn run_debounce_loop(
    workspace_id: String,
    root_path: PathBuf,
    debounce: Duration,
    active: Arc<AtomicBool>,
    mut raw_rx: mpsc::UnboundedReceiver<String>,
    event_tx: broadcast::Sender<WorkspaceChangedEvent>,
) {
    let mut pending = BTreeSet::new();
    let timer = tokio::time::sleep(Duration::from_secs(86_400));
    tokio::pin!(timer);
    let mut timer_active = false;

    loop {
        if !active.load(Ordering::SeqCst) {
            break;
        }
        tokio::select! {
            maybe_rel = raw_rx.recv() => {
                match maybe_rel {
                    Some(rel) => {
                        if !active.load(Ordering::SeqCst) {
                            break;
                        }
                        pending.insert(rel);
                        timer.as_mut().reset(tokio::time::Instant::now() + debounce);
                        timer_active = true;
                    }
                    None => break,
                }
            }
            () = &mut timer, if timer_active => {
                timer_active = false;
                if !active.load(Ordering::SeqCst) {
                    break;
                }
                if !pending.is_empty() {
                    let changed_relative_paths: Vec<String> = pending.iter().cloned().collect();
                    pending.clear();
                    if !active.load(Ordering::SeqCst) {
                        break;
                    }
                    let evt = WorkspaceChangedEvent {
                        workspace_id: workspace_id.clone(),
                        root_path: root_path.clone(),
                        changed_relative_paths,
                        detected_at_utc: Utc::now().to_rfc3339(),
                    };
                    let _ = event_tx.send(evt);
                }
            }
        }
    }
}

/// Normalizes a filesystem path for reliable self-write suppression matching across
/// symlinked OS roots (e.g. macOS `/var` -> `/private/var`) and not-yet-created files.
#[must_use]
pub fn normalize_watch_path(path: &Path) -> PathBuf {
    if let Ok(canonical) = fs::canonicalize(path) {
        return canonical;
    }

    let mut tail = Vec::new();
    let mut cursor = path;
    while let Some(name) = cursor.file_name() {
        tail.push(name.to_os_string());
        match cursor.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => {
                if let Ok(mut canonical_parent) = fs::canonicalize(parent) {
                    for seg in tail.into_iter().rev() {
                        canonical_parent.push(seg);
                    }
                    return canonical_parent;
                }
                cursor = parent;
            }
            _ => break,
        }
    }

    let mut clean = PathBuf::new();
    for component in path.components() {
        if !matches!(component, Component::CurDir) {
            clean.push(component.as_os_str());
        }
    }
    clean
}

/// Returns `true` if a workspace-relative path belongs to ignored VCS, cache, dependency,
/// OS metadata, or temporary atomic-write artifacts.
#[must_use]
pub fn should_ignore_relative_path(rel: &Path) -> bool {
    for component in rel.components() {
        if let Component::Normal(seg) = component {
            let name = seg.to_string_lossy();
            if name == ".git"
                || name == ".simmock-cache"
                || name == "node_modules"
                || name.eq_ignore_ascii_case(".ds_store")
            {
                return true;
            }
        }
    }

    if let Some(file_name) = rel.file_name().and_then(|n| n.to_str()) {
        let lower = file_name.to_ascii_lowercase();
        if lower.contains(".simmock.tmp")
            || lower.ends_with(".tmp")
            || lower.ends_with(".swp")
            || lower.ends_with('~')
            || lower.starts_with(".#")
        {
            return true;
        }
    }

    false
}

fn path_to_slash_string(path: &Path) -> String {
    path.components()
        .filter_map(|component| match component {
            Component::Normal(seg) => Some(seg.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn self_write_tracker_normalizes_symlinks_new_files_and_expires() {
        let temp = tempfile::tempdir().expect("create tempdir");
        let real_dir = temp.path().join("real");
        fs::create_dir_all(&real_dir).expect("create real dir");

        #[cfg(unix)]
        {
            let link_dir = temp.path().join("linked");
            std::os::unix::fs::symlink(&real_dir, &link_dir).expect("create symlink");

            let tracker = SelfWriteTracker::new(Duration::from_millis(250));
            let via_link = link_dir.join("new_sub").join("orders.api.json");
            let via_real = real_dir.join("new_sub").join("orders.api.json");

            tracker.record_write(&via_link);
            assert!(tracker.is_suppressed(&via_real));

            // Create the file after recording and verify post-creation canonical path still matches.
            fs::create_dir_all(real_dir.join("new_sub")).expect("create sub");
            fs::write(&via_real, "{}").expect("write file");
            assert!(tracker.is_suppressed(&via_real));
            assert!(tracker.is_suppressed(&via_link));

            std::thread::sleep(Duration::from_millis(300));
            assert!(!tracker.is_suppressed(&via_real));
        }

        #[cfg(not(unix))]
        {
            let tracker = SelfWriteTracker::new(Duration::from_millis(80));
            let target = real_dir.join("orders.api.json");
            tracker.record_write(&target);
            assert!(tracker.is_suppressed(&target));
            std::thread::sleep(Duration::from_millis(110));
            assert!(!tracker.is_suppressed(&target));
        }
    }

    #[test]
    fn ignore_rules_filter_vcs_cache_and_temp_artifacts() {
        assert!(should_ignore_relative_path(Path::new(".git/HEAD")));
        assert!(should_ignore_relative_path(Path::new(
            ".simmock-cache/index.db"
        )));
        assert!(should_ignore_relative_path(Path::new(
            "node_modules/pkg/index.js"
        )));
        assert!(should_ignore_relative_path(Path::new("apis/.DS_Store")));
        assert!(should_ignore_relative_path(Path::new(
            "apis/.orders.api.json.abc.simmock.tmp"
        )));
        assert!(should_ignore_relative_path(Path::new("scratch.tmp")));

        assert!(!should_ignore_relative_path(Path::new(
            "simmock.project.json"
        )));
        assert!(!should_ignore_relative_path(Path::new(
            "apis/orders/create.api.json"
        )));
        assert!(!should_ignore_relative_path(Path::new(
            "environments/local-mock.env.json"
        )));
        assert!(!should_ignore_relative_path(Path::new(
            "protos/greeter.proto"
        )));
        assert!(!should_ignore_relative_path(Path::new(
            "requests/collection.json"
        )));
        assert!(!should_ignore_relative_path(Path::new(
            "requests/orders/get-order.req.json"
        )));
        assert!(should_ignore_relative_path(Path::new(
            "requests/.get-order.req.json.1.simmock.tmp"
        )));
        assert!(should_ignore_relative_path(Path::new("requests/.DS_Store")));
    }

    #[tokio::test]
    async fn watcher_suppresses_self_writes_with_zero_events() {
        let temp = tempfile::tempdir().expect("create tempdir");
        let root = temp.path();
        fs::create_dir_all(root.join("apis")).expect("create apis dir");

        let watcher = WorkspaceWatcher::with_config(
            Duration::from_millis(80),
            Duration::from_millis(800),
        );
        let mut rx = watcher.subscribe();
        watcher
            .watch_workspace("ws-self", root)
            .expect("start watching");

        // Let OS file watcher attach cleanly before writing.
        tokio::time::sleep(Duration::from_millis(150)).await;

        let target = root.join("apis").join("self-written.api.json");
        let tracker = watcher.tracker();
        tracker.record_write(root.join("apis").as_path());
        tracker.record_write(&target);
        fs::write(&target, "{\"ok\":true}\n").expect("write tracked file");
        tracker.record_write(&target);

        let result = tokio::time::timeout(Duration::from_millis(450), rx.recv()).await;
        assert!(
            result.is_err(),
            "expected zero events for self-written file, got: {result:?}"
        );

        watcher.stop_all();
    }

    #[tokio::test]
    async fn watcher_coalesces_external_burst_writes_into_single_debounced_event() {
        let temp = tempfile::tempdir().expect("create tempdir");
        let root = temp.path();
        fs::create_dir_all(root.join("apis")).expect("create apis");
        fs::create_dir_all(root.join("environments")).expect("create environments");
        fs::create_dir_all(root.join("scenarios")).expect("create scenarios");
        fs::create_dir_all(root.join(".git")).expect("create .git");

        let watcher = WorkspaceWatcher::with_config(
            Duration::from_millis(180),
            Duration::from_millis(600),
        );
        let mut rx = watcher.subscribe();
        watcher
            .watch_workspace("ws-burst", root)
            .expect("start watching");

        tokio::time::sleep(Duration::from_millis(150)).await;

        // Trigger burst writes to 3 real workspace files plus ignored artifacts.
        fs::write(root.join("apis/orders.api.json"), "{\"name\":\"orders\"}\n")
            .expect("write api");
        fs::write(
            root.join("environments/local-mock.env.json"),
            "{\"slug\":\"local-mock\"}\n",
        )
        .expect("write env");
        fs::write(
            root.join("scenarios/checkout.scenario.json"),
            "{\"id\":\"checkout\"}\n",
        )
        .expect("write scenario");
        fs::write(root.join(".git/index"), "ignored").expect("write git index");
        fs::write(root.join("apis/.tmp.simmock.tmp"), "ignored").expect("write tmp");

        let event = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .expect("should receive debounced event within timeout")
            .expect("broadcast channel should stay open");

        assert_eq!(event.workspace_id, "ws-burst");
        assert_eq!(event.root_path, root.to_path_buf());
        assert_eq!(
            event.changed_relative_paths,
            vec![
                "apis/orders.api.json".to_string(),
                "environments/local-mock.env.json".to_string(),
                "scenarios/checkout.scenario.json".to_string(),
            ]
        );
        assert!(!event.detected_at_utc.is_empty());

        // Ensure no duplicate second event fires for the same burst.
        let extra = tokio::time::timeout(Duration::from_millis(350), rx.recv()).await;
        assert!(
            extra.is_err(),
            "burst writes should coalesce into a single event, got extra: {extra:?}"
        );

        // After unwatching, further edits emit no events.
        assert!(watcher.unwatch_workspace("ws-burst"));
        assert!(!watcher.unwatch_workspace("ws-burst"));
        fs::write(root.join("apis/after-unwatch.api.json"), "{}").expect("write after unwatch");
        let after = tokio::time::timeout(Duration::from_millis(350), rx.recv()).await;
        assert!(after.is_err(), "unwatched workspace must not emit events");
    }
}

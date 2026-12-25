//! Isolated load-testing subprocess manager orchestrating `simmock-cli worker --stdio-ipc`.
//!
//! Enforces multi-tier binary resolution, non-loopback high-load confirmation gating,
//! restricted environment-variable secret injection (zero plaintext secrets in argv, stdin,
//! disk, or logs), 5-second `Ready` IPC handshake, streaming `MetricsTick` delivery,
//! canonical [`LoadReportEnvelope`] persistence, guaranteed `teardown_steps` cleanup, and
//! zero-orphan subprocess termination.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use chrono::{SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use simmock_protocol::{
    validate_project_secrets, ApiSpec, BankVariableScope, EnvironmentSpec, LoadPlanSpec,
    LoadProfileMode, LoadProfileSpec, LoadReportEnvelope, LoadReportSource, LoadReportSummary,
    LoadTimeseriesPoint, ProtocolKind, ScenarioSpec, ScenarioStepKind, ScenarioStepSpec,
    SimMockProjectEnvelope, SlaResultEntry, LOAD_REPORT_FORMAT,
};
use simmock_runner::{
    decode_hdr_histogram_b64, detect_main_bank_ops, encode_hdr_histogram_b64, evaluate_sla_rules,
    histogram_to_latency_summary, validate_sla_rules, FinalWorkerReport, MetricsTick,
    ScenarioExecutor, ScenarioPhase, ScenarioRunConfig, SecretProvider, SlaMetricsSnapshot,
    WorkSlice, DEFAULT_HTTP_TIMEOUT_MS,
};
use simmock_template::{BilingualError, DesktopLocalPolicy, OutboundCaller, OutboundPolicy};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, watch, Notify};
use tokio::task::{JoinHandle, JoinSet};
use url::{Host, Url};
use uuid::Uuid;

use crate::error::{sanitize_ascii, scrub_sensitive_text, DesktopHostError};
use crate::host_runtime::DesktopHostRuntime;
use crate::keyring::KeyringVault;

/// Canonical NDJSON handshake protocol identifier emitted by `simmock-cli worker --stdio-ipc`.
pub const WORKER_IPC_PROTOCOL: &str = "simmock-worker-ipc";

/// Maximum sustained RPS permitted against non-loopback targets without explicit confirmation.
pub const NON_LOOPBACK_MAX_SAFE_RPS: f64 = 1_000.0;

/// Maximum virtual users permitted against non-loopback targets without explicit confirmation.
pub const NON_LOOPBACK_MAX_SAFE_VUS: u32 = 100;

const READY_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const GRACEFUL_STOP_TIMEOUT: Duration = Duration::from_millis(1_200);
const IPC_CONTROL_WRITE_TIMEOUT: Duration = Duration::from_millis(250);
const NORMAL_EXIT_DRAIN_TIMEOUT: Duration = Duration::from_millis(1_000);
const STOP_REAP_SAFETY_TIMEOUT: Duration = Duration::from_secs(2);
const SHUTDOWN_DRAIN_SAFETY_TIMEOUT: Duration = Duration::from_secs(10);
const STDERR_JOIN_TIMEOUT: Duration = Duration::from_millis(250);
const TICK_SEND_TIMEOUT: Duration = Duration::from_millis(100);
const TERMINAL_EVENT_SEND_TIMEOUT: Duration = Duration::from_millis(500);
const MAX_IPC_LINE_BYTES: usize = 64 * 1024 * 1024;
const MAX_STDERR_CAPTURE_BYTES: usize = 16 * 1024;
const MAX_DEV_ANCESTOR_DEPTH: usize = 8;

/// Minimal allowlist of parent process environment variables safe to inherit by the worker.
const ALLOWED_PARENT_ENV_VARS: &[&str] = &[
    "PATH",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "TMPDIR",
    "TEMP",
    "TMP",
    "USER",
    "LOGNAME",
    "USERNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "REQUESTS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
    "SYSTEMROOT",
    "COMSPEC",
    "PATHEXT",
    "WINDIR",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "NUMBER_OF_PROCESSORS",
    "XDG_RUNTIME_DIR",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
];

// -----------------------------------------------------------------------------
// Public IPC & Manager Data Structures
// -----------------------------------------------------------------------------

/// Request payload to start an isolated load-test run in a `simmock-cli worker` subprocess.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LoadStartRequest {
    /// Owning workspace identifier registered in [`DesktopHostRuntime`].
    pub workspace_id: String,
    /// Identifier of the [`LoadPlanSpec`] within the workspace project.
    pub plan_id: String,
    /// Optional environment slug overriding `plan.target_env_slug` and workspace `active_env_slug`.
    #[serde(default)]
    pub env_slug: Option<String>,
    /// Explicit user confirmation allowing high-load (`> 1000 RPS` or `> 100 VUs`) runs against
    /// non-loopback targets.
    #[serde(default)]
    pub confirm_non_loopback: bool,
    /// Optional per-request timeout override in milliseconds.
    #[serde(default)]
    pub request_timeout_ms: Option<u64>,
    /// Optional ad-hoc variable overrides merged into scenario variables (must not contain secrets).
    #[serde(default)]
    pub extra_vars: BTreeMap<String, Value>,
}

/// Immediate receipt returned once the worker subprocess completes handshake and accepts `StartSlice`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoadStartReceipt {
    /// Host-generated unique run identifier.
    pub run_id: String,
    /// Slice identifier dispatched to `simmock-cli worker`.
    pub slice_id: String,
    /// Owning workspace identifier.
    pub workspace_id: String,
    /// Executed load plan identifier.
    pub plan_id: String,
    /// Executed scenario identifier.
    pub scenario_id: String,
    /// Deduplicated Data Bank operation keys detected inside `main_steps` (UI risk warning).
    pub main_bank_ops_warning: Vec<String>,
    /// RFC-3339 UTC timestamp when execution started.
    pub started_at_utc: String,
}

/// Streaming telemetry and lifecycle events emitted for an isolated load run.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum LoadStreamEvent {
    /// Emitted once the worker subprocess has accepted the slice and started execution.
    Started {
        /// Unique load run identifier.
        run_id: String,
        /// Worker slice identifier.
        slice_id: String,
        /// High-risk Data Bank operation keys detected in `main_steps`.
        main_bank_ops_warning: Vec<String>,
        /// RFC-3339 UTC start timestamp.
        started_at_utc: String,
    },
    /// Periodic 1-second live telemetry update streamed from the worker subprocess.
    Tick {
        /// Unique load run identifier.
        run_id: String,
        /// Live worker metrics tick.
        tick: MetricsTick,
    },
    /// Emitted after normal completion, SLA evaluation, and `RuntimeDb` report persistence.
    Completed {
        /// Unique load run identifier.
        run_id: String,
        /// Persisted canonical load report envelope (`source = "desktop"`).
        report: LoadReportEnvelope,
        /// High-risk Data Bank operation keys detected in `main_steps`.
        main_bank_ops_warning: Vec<String>,
    },
    /// Emitted after user-initiated stop or host shutdown terminates the run.
    Stopped {
        /// Unique load run identifier.
        run_id: String,
        /// Optional partial load report if emitted during the graceful stop drain window.
        report: Option<LoadReportEnvelope>,
    },
    /// Emitted when the worker fails, crashes, or returns a fatal protocol/runtime error.
    Failed {
        /// Unique load run identifier.
        run_id: String,
        /// Secret-scrubbed bilingual diagnostic error.
        error: DesktopHostError,
    },
}

/// Summary metadata for a currently active isolated load run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActiveLoadRunSummary {
    /// Unique load run identifier.
    pub run_id: String,
    /// Worker slice identifier.
    pub slice_id: String,
    /// Owning workspace identifier.
    pub workspace_id: String,
    /// Executed load plan identifier.
    pub plan_id: String,
    /// Executed scenario identifier.
    pub scenario_id: String,
    /// RFC-3339 UTC start timestamp.
    pub started_at_utc: String,
}

// -----------------------------------------------------------------------------
// Wire Protocol Mirror (`simmock-cli/src/worker_ipc.rs`)
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum WorkerIpcRequest {
    StartSlice {
        project: Box<SimMockProjectEnvelope>,
        slice: Box<WorkSlice>,
        #[serde(default)]
        proto_sources: BTreeMap<String, String>,
        #[serde(default)]
        inline_csvs: BTreeMap<String, Vec<u8>>,
        #[serde(default)]
        asset_root: Option<PathBuf>,
        #[serde(default)]
        sqlite_root: Option<PathBuf>,
        #[serde(default)]
        local_mock_port: Option<u16>,
        #[serde(default)]
        initial_vars: BTreeMap<String, Value>,
        #[serde(default)]
        request_timeout_ms: Option<u64>,
    },
    StopSlice {
        slice_id: String,
    },
    Shutdown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum WorkerIpcResponse {
    Ready {
        protocol: String,
    },
    Tick {
        tick: MetricsTick,
    },
    Report {
        report: FinalWorkerReport,
    },
    Stopped {
        #[allow(dead_code)]
        slice_id: String,
    },
    Error {
        #[serde(default)]
        #[allow(dead_code)]
        slice_id: Option<String>,
        error: BilingualError,
    },
}

// -----------------------------------------------------------------------------
// Multi-Tier `simmock-cli` Binary Resolution
// -----------------------------------------------------------------------------

/// Resolves the `simmock-cli` executable path across five prioritized tiers:
/// 1. `SIMMOCK_CLI_PATH` environment variable (fails explicitly if set to a missing path)
/// 2. Sibling directory of `std::env::current_exe()` (including target-triple suffixed binaries)
/// 3. Optional `resource_dir/binaries/`
/// 4. Dev workspace lookup (`simmock-core/target/{release,debug}/simmock-cli{,.exe}`)
/// 5. System `PATH` manual scan (zero shell invocation)
pub fn resolve_simmock_cli_binary(resource_dir: Option<&Path>) -> Result<PathBuf, DesktopHostError> {
    let env_override = std::env::var_os("SIMMOCK_CLI_PATH");
    let path_env = std::env::var_os("PATH");
    resolve_simmock_cli_binary_with_env(
        resource_dir,
        env_override.as_deref(),
        path_env.as_deref(),
    )
}

fn resolve_simmock_cli_binary_with_env(
    resource_dir: Option<&Path>,
    env_override: Option<&OsStr>,
    path_env: Option<&OsStr>,
) -> Result<PathBuf, DesktopHostError> {
    // 1. Explicit SIMMOCK_CLI_PATH override
    if let Some(raw_override) = env_override {
        let trimmed = raw_override.to_string_lossy().trim().to_string();
        if !trimmed.is_empty() {
            let candidate = PathBuf::from(&trimmed);
            if candidate.is_file() {
                return Ok(candidate);
            }
            return Err(DesktopHostError::new(
                "desktop.load_worker_not_found",
                format!(
                    "环境变量 SIMMOCK_CLI_PATH 指向的压测引擎可执行文件不存在或不可用：`{trimmed}`"
                ),
                format!(
                    "SIMMOCK_CLI_PATH points to a missing or invalid load worker binary: `{}`",
                    sanitize_ascii(&trimmed)
                ),
            ));
        }
    }

    // 2. Sibling directory of current_exe()
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            if let Some(found) = find_cli_in_dir(exe_dir) {
                return Ok(found);
            }
        }
    }

    // 3. Optional resource_dir/binaries/
    if let Some(res_dir) = resource_dir {
        if let Some(found) = find_cli_in_dir(&res_dir.join("binaries")) {
            return Ok(found);
        }
    }

    // 4. Dev workspace derived path: simmock-core/target/{release,debug}/simmock-cli{,.exe}
    let mut anchors: Vec<PathBuf> = Vec::with_capacity(3);
    if let Some(manifest_dir) = option_env!("CARGO_MANIFEST_DIR") {
        anchors.push(PathBuf::from(manifest_dir));
    }
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            anchors.push(exe_dir.to_path_buf());
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        anchors.push(cwd);
    }

    let mut visited = HashSet::new();
    for anchor in anchors {
        for ancestor in anchor.ancestors().take(MAX_DEV_ANCESTOR_DEPTH) {
            if !visited.insert(ancestor.to_path_buf()) {
                continue;
            }
            for profile in ["release", "debug"] {
                let candidate = ancestor
                    .join("simmock-core")
                    .join("target")
                    .join(profile)
                    .join(cli_exe_name());
                if is_executable_file(&candidate) {
                    return Ok(candidate);
                }
            }
        }
    }

    // 5. System PATH manual scan (zero shell invocation)
    if let Some(raw_path) = path_env {
        for dir in std::env::split_paths(raw_path) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            let candidate = dir.join(cli_exe_name());
            if is_executable_file(&candidate) {
                return Ok(candidate);
            }
        }
    }

    Err(DesktopHostError::new(
        "desktop.load_worker_not_found",
        "未找到独立压测引擎 `simmock-cli` 可执行文件，请设置 SIMMOCK_CLI_PATH 或重新安装应用",
        "Isolated load worker binary `simmock-cli` was not found; set SIMMOCK_CLI_PATH or reinstall the application",
    ))
}

fn cli_exe_name() -> &'static str {
    if cfg!(windows) {
        "simmock-cli.exe"
    } else {
        "simmock-cli"
    }
}

fn find_cli_in_dir(dir: &Path) -> Option<PathBuf> {
    let direct_names: &[&str] = if cfg!(windows) {
        &["simmock-cli.exe", "simmock-cli"]
    } else {
        &["simmock-cli"]
    };
    for name in direct_names {
        let candidate = dir.join(name);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }

    // Also support target-triple suffixed sidecar names (e.g. `simmock-cli-aarch64-apple-darwin`).
    let entries = fs::read_dir(dir).ok()?;
    let mut suffixed: Vec<PathBuf> = entries
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                return false;
            };
            if !name.starts_with("simmock-cli-") {
                return false;
            }
            if cfg!(windows) {
                name.to_ascii_lowercase().ends_with(".exe")
            } else {
                !name.ends_with(".d") && !name.ends_with(".pdb") && !name.ends_with(".tmp")
            }
        })
        .filter(|path| is_executable_file(path))
        .collect();
    suffixed.sort();
    suffixed.into_iter().next()
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

// -----------------------------------------------------------------------------
// Non-Loopback High-Load Gate
// -----------------------------------------------------------------------------

/// Evaluates whether a load plan exceeds safe non-loopback thresholds without confirmation.
///
/// Rejects with `"desktop.load_confirm_required"` when
/// `(effective_peak_rps > 1000.0 || effective_max_vus > 100)` AND any resolved target URL is
/// non-loopback (or cannot be statically proven loopback) AND `!confirm_non_loopback`.
pub fn check_non_loopback_high_load_gate(
    project: &SimMockProjectEnvelope,
    plan: &LoadPlanSpec,
    scenario: &ScenarioSpec,
    effective_env_slug: Option<&str>,
    extra_vars: &BTreeMap<String, Value>,
    local_mock_port: Option<u16>,
    confirm_non_loopback: bool,
) -> Result<(), DesktopHostError> {
    if confirm_non_loopback {
        return Ok(());
    }

    let (effective_peak_rps, effective_max_vus) = compute_effective_peak_load(&plan.profile);
    let is_high_load = effective_peak_rps > NON_LOOPBACK_MAX_SAFE_RPS
        || effective_max_vus > NON_LOOPBACK_MAX_SAFE_VUS;
    if !is_high_load {
        return Ok(());
    }

    let non_loopback_targets = detect_non_loopback_targets(
        project,
        scenario,
        effective_env_slug,
        extra_vars,
        local_mock_port,
    );
    if non_loopback_targets.is_empty() {
        return Ok(());
    }

    let target_summary = scrub_sensitive_text(&non_loopback_targets.join(", "));
    let target_summary_en = sanitize_ascii(&target_summary);
    let peak_rps_rounded = effective_peak_rps.round() as u64;
    let load_desc_zh = if peak_rps_rounded > 0 {
        format!("预计峰值 {peak_rps_rounded} RPS / {effective_max_vus} VUs")
    } else {
        format!("预计峰值 {effective_max_vus} VUs")
    };
    let load_desc_en = if peak_rps_rounded > 0 {
        format!("estimated peak {peak_rps_rounded} RPS / {effective_max_vus} VUs")
    } else {
        format!("estimated peak {effective_max_vus} VUs")
    };

    Err(DesktopHostError::new(
        "desktop.load_confirm_required",
        format!(
            "压测目标 `{target_summary}` 非本机环回地址且{load_desc_zh}（超过非本机免确认上限 1000 RPS / 100 VUs），请二次确认后再启动"
        ),
        format!(
            "Load target `{target_summary_en}` is non-loopback with {load_desc_en} (exceeds safe unconfirmed limit 1000 RPS / 100 VUs); explicit confirmation is required"
        ),
    ))
}

fn compute_effective_peak_load(profile: &LoadProfileSpec) -> (f64, u32) {
    let mut peak_rps = profile.target_rps.map(|v| v as f64).unwrap_or(0.0);
    let mut max_vus = profile.max_vus;

    for stage in &profile.stages {
        if let Some(rps) = stage.target_rps {
            peak_rps = peak_rps.max(rps as f64);
        }
        if let Some(vus) = stage.target_vus {
            max_vus = max_vus.max(vus);
        }
    }

    (sanitize_finite(peak_rps), max_vus)
}

fn detect_non_loopback_targets(
    project: &SimMockProjectEnvelope,
    scenario: &ScenarioSpec,
    effective_env_slug: Option<&str>,
    extra_vars: &BTreeMap<String, Value>,
    local_mock_port: Option<u16>,
) -> Vec<String> {
    let mut non_loopback: BTreeSet<String> = BTreeSet::new();
    let resolved_base_url =
        resolve_static_base_url(project, scenario, effective_env_slug, extra_vars, local_mock_port);

    // Check any step dynamically mutating BASE_URL in setup_steps (including nested API pre/post steps).
    let mut setup_visited_apis = HashSet::new();
    inspect_steps_for_base_url_mutations(
        project,
        &scenario.setup_steps,
        &mut setup_visited_apis,
        &mut non_loopback,
    );

    // Collect all ApiCall / BankOp / BASE_URL mutation risks from main_steps (and nested API pre/post steps).
    let mut visited_apis = HashSet::new();
    let mut saw_api_call = false;
    inspect_steps_for_non_loopback(
        project,
        &scenario.main_steps,
        resolved_base_url.as_deref(),
        &mut visited_apis,
        &mut saw_api_call,
        &mut non_loopback,
    );

    // If BASE_URL itself is explicitly non-loopback and no ApiCall overrode it with a loopback URL,
    // also guard against non-loopback BASE_URL when main_steps had no static API URL.
    if !saw_api_call {
        match resolved_base_url.as_deref() {
            Some(base_url) if is_loopback_url(base_url) => {}
            Some(base_url) => {
                non_loopback.insert(base_url.to_string());
            }
            None => {
                non_loopback.insert("<unresolved BASE_URL>".to_string());
            }
        }
    }

    non_loopback.into_iter().collect()
}

fn inspect_step_base_url_mutation(
    project: &SimMockProjectEnvelope,
    step: &ScenarioStepSpec,
    non_loopback: &mut BTreeSet<String>,
) {
    if step.kind == ScenarioStepKind::SetVar
        && step
            .var_name
            .as_deref()
            .is_some_and(|v| v.eq_ignore_ascii_case("base_url"))
    {
        match step.value.as_ref().and_then(Value::as_str) {
            Some(candidate) if is_loopback_url(candidate) => {}
            Some(candidate) => {
                non_loopback.insert(candidate.trim().to_string());
            }
            None => {
                non_loopback.insert("<dynamic BASE_URL>".to_string());
            }
        }
    }

    if step
        .extract
        .iter()
        .any(|rule| rule.var.eq_ignore_ascii_case("base_url"))
    {
        non_loopback.insert("<extracted BASE_URL>".to_string());
    }

    if step.kind == ScenarioStepKind::BankOp {
        if let Some(op_key) = step
            .operation_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if let Some(op) = project.bank.operations.iter().find(|o| o.key == op_key) {
                if op
                    .capture_rules
                    .iter()
                    .any(|rule| rule.var.eq_ignore_ascii_case("base_url"))
                {
                    non_loopback.insert(format!("<captured BASE_URL from {op_key}>"));
                }
            }
        }
    }
}

fn inspect_steps_for_base_url_mutations(
    project: &SimMockProjectEnvelope,
    steps: &[ScenarioStepSpec],
    visited_apis: &mut HashSet<String>,
    non_loopback: &mut BTreeSet<String>,
) {
    for step in steps {
        inspect_step_base_url_mutation(project, step, non_loopback);
        if step.kind == ScenarioStepKind::ApiCall {
            if let Some(api_key) = step
                .api_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if let Some(api) = resolve_api(project, api_key) {
                    let canonical = canonical_api_key(api);
                    if visited_apis.insert(canonical) {
                        inspect_steps_for_base_url_mutations(
                            project,
                            &api.pre_steps,
                            visited_apis,
                            non_loopback,
                        );
                        inspect_steps_for_base_url_mutations(
                            project,
                            &api.post_steps,
                            visited_apis,
                            non_loopback,
                        );
                    }
                }
            }
        }
    }
}

fn inspect_steps_for_non_loopback(
    project: &SimMockProjectEnvelope,
    steps: &[ScenarioStepSpec],
    resolved_base_url: Option<&str>,
    visited_apis: &mut HashSet<String>,
    saw_api_call: &mut bool,
    non_loopback: &mut BTreeSet<String>,
) {
    for step in steps {
        inspect_step_base_url_mutation(project, step, non_loopback);
        match step.kind {
            ScenarioStepKind::ApiCall => {
                *saw_api_call = true;
                let Some(api_key) = step
                    .api_key
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    non_loopback.insert("<missing api_key>".to_string());
                    continue;
                };

                if let Some(api) = resolve_api(project, api_key) {
                    let trimmed_path = api.path.trim();
                    if has_url_scheme(trimmed_path) {
                        if !is_loopback_url(trimmed_path) {
                            non_loopback.insert(trimmed_path.to_string());
                        }
                    } else if trimmed_path.starts_with("${") {
                        // A path starting with an unresolved template could resolve to any host.
                        non_loopback.insert(trimmed_path.to_string());
                    } else {
                        match resolved_base_url {
                            Some(base_url) if is_loopback_url(base_url) => {}
                            Some(base_url) => {
                                non_loopback.insert(base_url.to_string());
                            }
                            None => {
                                non_loopback.insert(format!("<unresolved BASE_URL for {api_key}>"));
                            }
                        }
                    }

                    let canonical = canonical_api_key(api);
                    if visited_apis.insert(canonical) {
                        inspect_steps_for_non_loopback(
                            project,
                            &api.pre_steps,
                            resolved_base_url,
                            visited_apis,
                            saw_api_call,
                            non_loopback,
                        );
                        inspect_steps_for_non_loopback(
                            project,
                            &api.post_steps,
                            resolved_base_url,
                            visited_apis,
                            saw_api_call,
                            non_loopback,
                        );
                    }
                } else if has_url_scheme(api_key) {
                    if !is_loopback_url(api_key) {
                        non_loopback.insert(api_key.to_string());
                    }
                } else {
                    match resolved_base_url {
                        Some(base_url) if is_loopback_url(base_url) => {}
                        Some(base_url) => {
                            non_loopback.insert(base_url.to_string());
                        }
                        None => {
                            non_loopback.insert(format!("<unresolved target {api_key}>"));
                        }
                    }
                }
            }
            ScenarioStepKind::BankOp => {
                if let Some(op_key) = step
                    .operation_key
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if let Some(op) = project.bank.operations.iter().find(|o| o.key == op_key) {
                        if let Some(ds) = project
                            .bank
                            .datasources
                            .iter()
                            .find(|d| d.key == op.datasource_key)
                        {
                            if ds.db_type != simmock_protocol::DataSourceType::Sqlite
                                && !is_loopback_host(&ds.host)
                            {
                                let label = if ds.host.trim().is_empty() {
                                    format!("datasource:{}", ds.key)
                                } else {
                                    format!("datasource:{}:{}", ds.key, ds.host.trim())
                                };
                                non_loopback.insert(label);
                            }
                        }
                    }
                }
            }
            ScenarioStepKind::SetVar | ScenarioStepKind::Delay => {}
        }
    }
}

fn resolve_static_base_url(
    project: &SimMockProjectEnvelope,
    scenario: &ScenarioSpec,
    effective_env_slug: Option<&str>,
    extra_vars: &BTreeMap<String, Value>,
    local_mock_port: Option<u16>,
) -> Option<String> {
    if let Some(val) = find_base_url_in_map(extra_vars) {
        return Some(val);
    }
    if let Some(val) = find_base_url_in_map(&scenario.variables) {
        return Some(val);
    }
    if let Some(env) = select_environment(project, effective_env_slug) {
        if let Some(env_var) = env
            .variables
            .iter()
            .find(|v| v.key.eq_ignore_ascii_case("BASE_URL"))
        {
            if env_var.is_secret {
                // Never fall back to local_mock_port when BASE_URL is secret: treat conservatively as unresolved.
                return None;
            }
            if let Some(val) = env_var
                .default_value
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return Some(val.to_string());
            }
        }
    }
    if let Some(bank_var) = project.bank.variables.iter().find(|v| {
        v.scope == BankVariableScope::Global && bank_var_symbol(v).eq_ignore_ascii_case("BASE_URL")
    }) {
        if bank_var.is_secret {
            // Never fall back to local_mock_port when global bank BASE_URL is secret.
            return None;
        }
        if let Some(val) = bank_var
            .value
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(val.to_string());
        }
    }
    local_mock_port.map(|port| format!("http://127.0.0.1:{port}"))
}

fn find_base_url_in_map(map: &BTreeMap<String, Value>) -> Option<String> {
    map.get("BASE_URL")
        .or_else(|| {
            map.iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("base_url"))
                .map(|(_, v)| v)
        })
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn has_url_scheme(raw: &str) -> bool {
    let trimmed = raw.trim();
    if let Some((scheme, _)) = trimmed.split_once("://") {
        !scheme.is_empty()
            && scheme
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    } else {
        false
    }
}

/// Returns `true` strictly when `raw_url` parses as a concrete loopback address
/// (`localhost`, `127.0.0.0/8`, `::1`, or IPv4-mapped `::ffff:127.0.0.0/8`) with no
/// unresolved template placeholders.
#[must_use]
pub fn is_loopback_url(raw_url: &str) -> bool {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.contains("${") {
        return false;
    }
    let Ok(parsed) = Url::parse(trimmed) else {
        return false;
    };
    match parsed.host() {
        Some(Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => {
            ip.is_loopback() || ip.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        }
        None => false,
    }
}

fn is_loopback_host(raw_host: &str) -> bool {
    let trimmed = raw_host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']');
    if trimmed.is_empty() || trimmed.contains("${") {
        return false;
    }
    if trimmed.eq_ignore_ascii_case("localhost") {
        return true;
    }
    if let Ok(ip) = trimmed.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => v4.is_loopback(),
            std::net::IpAddr::V6(v6) => {
                v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
            }
        };
    }
    false
}

// -----------------------------------------------------------------------------
// Restricted Environment-Variable Secret Injection
// -----------------------------------------------------------------------------

struct WorkerSecretInjection {
    env_vars: BTreeMap<String, String>,
    secret_values: Vec<String>,
    secret_var_names: HashSet<String>,
}

/// Normalizes a secret reference segment identically to `simmock-cli`'s `EnvSecretProvider`.
fn normalize_env_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut last_was_underscore = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_uppercase());
            last_was_underscore = false;
        } else if !last_was_underscore && !out.is_empty() {
            out.push('_');
            last_was_underscore = true;
        }
    }
    while out.ends_with('_') {
        out.pop();
    }
    out
}

fn worker_secret_env_keys(secret_ref: &str) -> Vec<String> {
    let trimmed = secret_ref.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let mut keys = Vec::with_capacity(2);
    let full_norm = normalize_env_segment(trimmed);
    if !full_norm.is_empty() {
        keys.push(format!("SIMMOCK_SECRET_{full_norm}"));
    }
    if let Some(tail) = trimmed
        .rsplit(['/', ':'])
        .next()
        .filter(|segment| !segment.is_empty() && *segment != trimmed)
    {
        let tail_norm = normalize_env_segment(tail);
        if !tail_norm.is_empty() {
            let tail_key = format!("SIMMOCK_SECRET_{tail_norm}");
            if !keys.contains(&tail_key) {
                keys.push(tail_key);
            }
        }
    }
    keys
}

async fn collect_worker_secret_injection(
    vault: &KeyringVault,
    project: &SimMockProjectEnvelope,
    scenario: &ScenarioSpec,
    effective_env_slug: Option<&str>,
) -> Result<WorkerSecretInjection, DesktopHostError> {
    let mut env_vars = BTreeMap::new();
    let mut secret_values = Vec::new();
    let mut secret_var_names = HashSet::new();

    // 1. Global Data Bank secret variables
    for bank_var in &project.bank.variables {
        if bank_var.scope != BankVariableScope::Global || !bank_var.is_secret {
            continue;
        }
        let symbol = bank_var_symbol(bank_var);
        secret_var_names.insert(bank_var.key.clone());
        secret_var_names.insert(symbol.to_string());

        let candidates = [
            format!("bank/{}", bank_var.key),
            format!("bank/{symbol}"),
            format!("{}/{}", project.project.code, bank_var.key),
        ];
        if let Some(val) = resolve_first_secret(vault, &candidates).await? {
            if !val.is_empty() {
                secret_values.push(val.clone());
                let primary_ref = format!("bank/{}", bank_var.key);
                insert_secret_env_mapping(&mut env_vars, &primary_ref, &val);
                if symbol != bank_var.key {
                    let fallback_ref = format!("bank/{symbol}");
                    insert_secret_env_mapping(&mut env_vars, &fallback_ref, &val);
                }
            }
        }
    }

    // 2. Target environment secret variables (`env/<slug>/<VAR>` -> `SIMMOCK_SECRET_ENV_<SLUG>_<VAR>` + `SIMMOCK_SECRET_<VAR>`)
    if let Some(env) = select_environment(project, effective_env_slug) {
        for env_var in &env.variables {
            if !env_var.is_secret {
                continue;
            }
            secret_var_names.insert(env_var.key.clone());

            let candidates = [
                format!("env/{}/{}", env.slug, env_var.key),
                format!("env://{}/{}/{}", project.project.code, env.slug, env_var.key),
                format!("keychain://simmock/{}/{}", project.project.code, env_var.key),
                format!("{}/{}", project.project.code, env_var.key),
            ];
            if let Some(val) = resolve_first_secret(vault, &candidates).await? {
                if !val.is_empty() {
                    secret_values.push(val.clone());
                    let primary_ref = format!("env/{}/{}", env.slug, env_var.key);
                    let keys = worker_secret_env_keys(&primary_ref);
                    for key in keys {
                        // Environment secrets have higher precedence than global bank variables.
                        env_vars.insert(key, val.clone());
                    }
                }
            }
        }
    }

    // 3. Referenced Data Bank datasource credentials (`secret_ref`)
    let referenced_ds_keys = collect_scenario_datasource_keys(project, scenario);
    for ds in &project.bank.datasources {
        if !referenced_ds_keys.contains(&ds.key) {
            continue;
        }
        let Some(secret_ref) = ds
            .secret_ref
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if let Some(val) = vault
            .get_secret(secret_ref)
            .await
            .map_err(DesktopHostError::from)?
        {
            if !val.is_empty() {
                secret_values.push(val.clone());
                insert_secret_env_mapping(&mut env_vars, secret_ref, &val);
            }
        }
    }

    // Sort longest-first and deduplicate so shorter secrets never corrupt longer matches during scrubbing.
    secret_values.retain(|s| !s.is_empty());
    secret_values.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    secret_values.dedup();

    Ok(WorkerSecretInjection {
        env_vars,
        secret_values,
        secret_var_names,
    })
}

async fn resolve_first_secret(
    vault: &KeyringVault,
    candidates: &[String],
) -> Result<Option<String>, DesktopHostError> {
    for candidate in candidates {
        if let Some(val) = vault
            .get_secret(candidate)
            .await
            .map_err(DesktopHostError::from)?
        {
            return Ok(Some(val));
        }
    }
    Ok(None)
}

fn insert_secret_env_mapping(env_vars: &mut BTreeMap<String, String>, secret_ref: &str, val: &str) {
    let keys = worker_secret_env_keys(secret_ref);
    if let Some((first, rest)) = keys.split_first() {
        // Always set exact normalized ref key; set tail fallback only if not already claimed.
        env_vars.insert(first.clone(), val.to_string());
        for tail in rest {
            env_vars
                .entry(tail.clone())
                .or_insert_with(|| val.to_string());
        }
    }
}

fn collect_scenario_datasource_keys(
    project: &SimMockProjectEnvelope,
    scenario: &ScenarioSpec,
) -> HashSet<String> {
    let mut op_keys = HashSet::new();
    let mut visited_apis = HashSet::new();
    let all_steps = scenario
        .setup_steps
        .iter()
        .chain(scenario.main_steps.iter())
        .chain(scenario.teardown_steps.iter());
    collect_operation_keys_from_steps(project, all_steps, &mut visited_apis, &mut op_keys);

    let mut ds_keys = HashSet::new();
    for op in &project.bank.operations {
        if op_keys.contains(&op.key) {
            ds_keys.insert(op.datasource_key.clone());
        }
    }
    ds_keys
}

fn collect_operation_keys_from_steps<'a>(
    project: &'a SimMockProjectEnvelope,
    steps: impl Iterator<Item = &'a ScenarioStepSpec>,
    visited_apis: &mut HashSet<String>,
    op_keys: &mut HashSet<String>,
) {
    for step in steps {
        match step.kind {
            ScenarioStepKind::BankOp => {
                if let Some(op_key) = step
                    .operation_key
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    op_keys.insert(op_key.to_string());
                }
            }
            ScenarioStepKind::ApiCall => {
                if let Some(api_key) = step.api_key.as_deref().map(str::trim) {
                    if let Some(api) = resolve_api(project, api_key) {
                        let canonical = canonical_api_key(api);
                        if visited_apis.insert(canonical) {
                            collect_operation_keys_from_steps(
                                project,
                                api.pre_steps.iter().chain(api.post_steps.iter()),
                                visited_apis,
                                op_keys,
                            );
                        }
                    }
                }
            }
            ScenarioStepKind::SetVar | ScenarioStepKind::Delay => {}
        }
    }
}

fn configure_restricted_worker_env(cmd: &mut Command, secret_envs: &BTreeMap<String, String>) {
    cmd.env_clear();

    for (k, v) in std::env::vars_os() {
        let Some(name) = k.to_str() else {
            continue;
        };
        let upper = name.to_ascii_uppercase();
        if upper.starts_with("SIMMOCK_SECRET_") {
            continue;
        }
        if ALLOWED_PARENT_ENV_VARS
            .iter()
            .any(|allowed| upper == *allowed)
        {
            cmd.env(k, v);
        }
    }

    for (k, v) in secret_envs {
        cmd.env(k, v);
    }
}

// -----------------------------------------------------------------------------
// LoadWorkerManager
// -----------------------------------------------------------------------------

struct ActiveRunEntry {
    summary: ActiveLoadRunSummary,
    stop_tx: watch::Sender<bool>,
    process_reaped_rx: watch::Receiver<bool>,
    #[cfg(test)]
    child_pid: Option<u32>,
}

struct LoadWorkerManagerInner {
    runtime: DesktopHostRuntime,
    resource_dir: Option<PathBuf>,
    active_runs: StdMutex<HashMap<String, ActiveRunEntry>>,
    driver_done_handles: StdMutex<HashMap<String, watch::Receiver<bool>>>,
    is_shutdown: AtomicBool,
    shutdown_tx: watch::Sender<bool>,
    in_flight_starts: AtomicUsize,
    in_flight_zero: Notify,
}

struct InFlightStartGuard {
    inner: Arc<LoadWorkerManagerInner>,
}

impl InFlightStartGuard {
    fn acquire(inner: &Arc<LoadWorkerManagerInner>) -> Self {
        inner.in_flight_starts.fetch_add(1, Ordering::SeqCst);
        Self {
            inner: Arc::clone(inner),
        }
    }
}

impl Drop for InFlightStartGuard {
    fn drop(&mut self) {
        if self.inner.in_flight_starts.fetch_sub(1, Ordering::SeqCst) == 1 {
            self.inner.in_flight_zero.notify_waiters();
        }
    }
}

/// Manages isolated `simmock-cli worker --stdio-ipc` load-testing subprocesses.
#[derive(Clone)]
pub struct LoadWorkerManager {
    inner: Arc<LoadWorkerManagerInner>,
}

impl std::fmt::Debug for LoadWorkerManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LoadWorkerManager")
            .field("active_runs", &self.list_active_runs().len())
            .field(
                "is_shutdown",
                &self.inner.is_shutdown.load(Ordering::Relaxed),
            )
            .finish_non_exhaustive()
    }
}

struct TeardownContext {
    executor: ScenarioExecutor,
    teardown_steps: Vec<ScenarioStepSpec>,
    vars: BTreeMap<String, Value>,
}

impl TeardownContext {
    async fn run_and_close(mut self) {
        if !self.teardown_steps.is_empty() {
            let empty_extra = BTreeMap::new();
            let _ = self
                .executor
                .run_phase(
                    ScenarioPhase::Teardown,
                    &self.teardown_steps,
                    &mut self.vars,
                    &empty_extra,
                    false,
                )
                .await;
        }
        self.executor.close().await;
    }
}

struct WorkerDriverContext {
    manager_inner: Arc<LoadWorkerManagerInner>,
    run_id: String,
    slice_id: String,
    workspace_id: String,
    project_code: String,
    plan: LoadPlanSpec,
    scenario_id: String,
    started_at_utc: String,
    main_bank_ops_warning: Vec<String>,
    secret_values: Vec<String>,
    child: Child,
    stdin: Option<ChildStdin>,
    stdout_reader: BufReader<ChildStdout>,
    stderr_task: Option<JoinHandle<String>>,
    teardown_ctx: Option<TeardownContext>,
    stop_rx: watch::Receiver<bool>,
    process_reaped_tx: watch::Sender<bool>,
    done_tx: watch::Sender<bool>,
    event_tx: mpsc::Sender<LoadStreamEvent>,
}

struct ActiveRunCleanupGuard {
    manager_inner: Arc<LoadWorkerManagerInner>,
    run_id: String,
    process_reaped_tx: watch::Sender<bool>,
    done_tx: watch::Sender<bool>,
}

impl Drop for ActiveRunCleanupGuard {
    fn drop(&mut self) {
        {
            let mut guard = self
                .manager_inner
                .active_runs
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            guard.remove(&self.run_id);
        }
        let _ = self.process_reaped_tx.send(true);
        {
            let mut guard = self
                .manager_inner
                .driver_done_handles
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            guard.remove(&self.run_id);
        }
        let _ = self.done_tx.send(true);
    }
}

impl LoadWorkerManager {
    /// Creates a new [`LoadWorkerManager`] bound to `runtime` and optional bundled `resource_dir`.
    #[must_use]
    pub fn new(runtime: DesktopHostRuntime, resource_dir: Option<PathBuf>) -> Self {
        let (shutdown_tx, _) = watch::channel(false);
        Self {
            inner: Arc::new(LoadWorkerManagerInner {
                runtime,
                resource_dir,
                active_runs: StdMutex::new(HashMap::new()),
                driver_done_handles: StdMutex::new(HashMap::new()),
                is_shutdown: AtomicBool::new(false),
                shutdown_tx,
                in_flight_starts: AtomicUsize::new(0),
                in_flight_zero: Notify::new(),
            }),
        }
    }

    /// Lists all currently active isolated load runs ordered by start time then run ID.
    #[must_use]
    pub fn list_active_runs(&self) -> Vec<ActiveLoadRunSummary> {
        let guard = self
            .inner
            .active_runs
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        let mut runs: Vec<ActiveLoadRunSummary> =
            guard.values().map(|entry| entry.summary.clone()).collect();
        runs.sort_by(|a, b| {
            a.started_at_utc
                .cmp(&b.started_at_utc)
                .then_with(|| a.run_id.cmp(&b.run_id))
        });
        runs
    }

    /// Starts an isolated `simmock-cli worker --stdio-ipc` subprocess for `req` and streams
    /// telemetry and lifecycle updates to `event_tx`.
    pub async fn start_load_run(
        &self,
        req: LoadStartRequest,
        event_tx: mpsc::Sender<LoadStreamEvent>,
    ) -> Result<LoadStartReceipt, DesktopHostError> {
        // Register in-flight start BEFORE checking `is_shutdown` (SeqCst store-load barrier) so
        // concurrent `shutdown_all()` always observes and awaits this startup attempt.
        let _in_flight_guard = InFlightStartGuard::acquire(&self.inner);
        let mut shutdown_rx = self.inner.shutdown_tx.subscribe();
        if self.inner.is_shutdown.load(Ordering::SeqCst) {
            return Err(runtime_shutdown_error());
        }

        // 1. Load workspace snapshot, plan, and scenario.
        let snapshot = self
            .inner
            .runtime
            .get_workspace_snapshot(&req.workspace_id)
            .await?;
        let project = snapshot.project;
        let proto_sources = snapshot.proto_sources;
        let workspace_root = PathBuf::from(&snapshot.record.root_path);
        let local_mock_port = snapshot
            .mock_status
            .as_ref()
            .filter(|m| m.running)
            .map(|m| m.port)
            .or_else(|| self.inner.runtime.running_mock_port(&req.workspace_id));

        let plan = project
            .load_plans
            .iter()
            .find(|p| p.id == req.plan_id)
            .ok_or_else(|| {
                DesktopHostError::not_found(
                    format!("压测计划 `{}`", req.plan_id),
                    format!("Load plan `{}`", sanitize_ascii(&req.plan_id)),
                )
            })?
            .clone();

        let scenario = project
            .scenarios
            .iter()
            .find(|s| s.id == plan.scenario_id)
            .ok_or_else(|| {
                DesktopHostError::not_found(
                    format!("压测场景 `{}`", plan.scenario_id),
                    format!("Scenario `{}`", sanitize_ascii(&plan.scenario_id)),
                )
            })?
            .clone();

        if scenario.main_steps.is_empty() {
            return Err(DesktopHostError::invalid_input(
                format!("场景 `{}` 的 main_steps 不能为空", scenario.id),
                format!(
                    "Scenario `{}` main_steps must not be empty",
                    sanitize_ascii(&scenario.id)
                ),
            ));
        }

        let duration_sec = validate_load_profile(&plan.profile)?;
        validate_sla_rules(&plan.sla_rules).map_err(DesktopHostError::from)?;

        // 2. Validate explicit `req.env_slug` if provided, then resolve target environment slug
        // (`req.env_slug` > `plan.target_env_slug` > `record.active_env_slug`).
        if let Some(requested_slug) = req
            .env_slug
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if !project
                .environments
                .iter()
                .any(|env| env.slug == requested_slug)
            {
                return Err(DesktopHostError::not_found(
                    format!("环境 `{requested_slug}`"),
                    format!("Environment `{}`", sanitize_ascii(requested_slug)),
                ));
            }
        }

        let effective_env_slug = req
            .env_slug
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                let s = plan.target_env_slug.trim();
                (!s.is_empty()).then_some(s)
            })
            .or_else(|| {
                snapshot
                    .record
                    .active_env_slug
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .or_else(|| {
                select_environment(&project, None).map(|e| e.slug.as_str())
            })
            .unwrap_or_default()
            .to_string();

        // 3. Secret hygiene gate & Non-Loopback High-Load Gate.
        validate_project_secrets(&project).map_err(DesktopHostError::from)?;
        check_non_loopback_high_load_gate(
            &project,
            &plan,
            &scenario,
            (!effective_env_slug.is_empty()).then_some(effective_env_slug.as_str()),
            &req.extra_vars,
            local_mock_port,
            req.confirm_non_loopback,
        )?;

        let main_bank_ops_warning = detect_main_bank_ops(&scenario, &project);

        // 4. Resolve `simmock-cli` binary path.
        let cli_path = resolve_simmock_cli_binary(self.inner.resource_dir.as_deref())?;

        // 5. Collect restricted worker secret environment variables (zero plaintext in argv/stdin/disk).
        let secret_injection = collect_worker_secret_injection(
            self.inner.runtime.vault(),
            &project,
            &scenario,
            (!effective_env_slug.is_empty()).then_some(effective_env_slug.as_str()),
        )
        .await?;

        // 6. Execute one-time `setup_steps` in host if configured (holding `teardown_ctx` if needed).
        let (worker_initial_vars, mut teardown_ctx) = self
            .prepare_setup_and_teardown(
                &project,
                &scenario,
                &effective_env_slug,
                &proto_sources,
                &workspace_root,
                local_mock_port,
                req.request_timeout_ms,
                &req.extra_vars,
                &secret_injection,
                shutdown_rx.clone(),
            )
            .await?;

        if self.inner.is_shutdown.load(Ordering::SeqCst) {
            if let Some(ctx) = teardown_ctx.take() {
                ctx.run_and_close().await;
            }
            return Err(runtime_shutdown_error());
        }

        // 7. Spawn isolated `simmock-cli worker --stdio-ipc` subprocess.
        let mut cmd = Command::new(&cli_path);
        cmd.args(["worker", "--stdio-ipc"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        configure_restricted_worker_env(&mut cmd, &secret_injection.env_vars);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(err) => {
                if let Some(ctx) = teardown_ctx.take() {
                    ctx.run_and_close().await;
                }
                return Err(scrub_host_error_secrets(
                    DesktopHostError::io(
                        format!("启动压测子进程 `{}` 失败", cli_path.display()),
                        format!(
                            "Failed to spawn load worker subprocess `{}`",
                            sanitize_ascii(&cli_path.display().to_string())
                        ),
                        err,
                    ),
                    &secret_injection.secret_values,
                ));
            }
        };

        let mut stdin = child.stdin.take().ok_or_else(|| {
            DesktopHostError::internal(
                "压测子进程标准输入管道不可用",
                "Load worker subprocess stdin pipe is unavailable",
            )
        })?;
        let stdout = child.stdout.take().ok_or_else(|| {
            DesktopHostError::internal(
                "压测子进程标准输出管道不可用",
                "Load worker subprocess stdout pipe is unavailable",
            )
        })?;
        let stderr_task = child.stderr.take().map(spawn_bounded_stderr_reader);
        let mut stdout_reader = BufReader::new(stdout);

        // 8. Enforce 5-second `Ready` NDJSON handshake (interruptible immediately on shutdown_all).
        if let Err(handshake_err) = verify_ready_handshake(
            &mut stdout_reader,
            &mut shutdown_rx,
            &secret_injection.secret_values,
        )
        .await
        {
            kill_and_reap_child(&mut child).await;
            let stderr_note = finish_stderr_reader(stderr_task, &secret_injection.secret_values).await;
            if let Some(ctx) = teardown_ctx.take() {
                ctx.run_and_close().await;
            }
            let err = if stderr_note.is_empty() || handshake_err.code == "desktop.runtime_shutdown" {
                handshake_err
            } else {
                handshake_err.with_details(stderr_note)
            };
            return Err(scrub_host_error_secrets(err, &secret_injection.secret_values));
        }

        // 9. Build WorkSlice and transmit StartSlice NDJSON over stdin (bounded + shutdown-interruptible).
        let run_uuid = Uuid::new_v4();
        let run_id = format!("run-{run_uuid}");
        let short_id = &run_uuid.simple().to_string()[..8];
        let slice_id = format!("{}-{short_id}-slice-0", plan.id);
        let started_at_utc = now_utc_rfc3339();

        let slice = WorkSlice {
            slice_id: slice_id.clone(),
            plan_id: plan.id.clone(),
            scenario_id: scenario.id.clone(),
            target_env_slug: effective_env_slug,
            worker_index: 0,
            total_workers: 1,
            max_vus: plan.profile.max_vus.max(1),
            target_rps: plan.profile.target_rps.map(|r| r as f64),
            duration_sec,
            csv_offset: 0,
            csv_stride: 1,
        };

        let start_frame = WorkerIpcRequest::StartSlice {
            project: Box::new(project.clone()),
            slice: Box::new(slice),
            proto_sources,
            inline_csvs: BTreeMap::new(),
            asset_root: Some(workspace_root.clone()),
            sqlite_root: Some(workspace_root),
            local_mock_port,
            initial_vars: worker_initial_vars,
            request_timeout_ms: req.request_timeout_ms,
        };

        let write_outcome: Result<(), Result<String, ()>> = tokio::select! {
            biased;
            _ = wait_for_stop(&mut shutdown_rx) => Err(Err(())),
            res = tokio::time::timeout(
                READY_HANDSHAKE_TIMEOUT,
                write_ipc_request(&mut stdin, &start_frame),
            ) => match res {
                Ok(Ok(())) => Ok(()),
                Ok(Err(err)) => Err(Ok(err)),
                Err(_) => Err(Ok("timed out writing StartSlice IPC frame".to_string())),
            },
        };

        if let Err(write_err) = write_outcome {
            drop(stdin);
            kill_and_reap_child(&mut child).await;
            let stderr_note = finish_stderr_reader(stderr_task, &secret_injection.secret_values).await;
            if let Some(ctx) = teardown_ctx.take() {
                ctx.run_and_close().await;
            }
            return match write_err {
                Err(()) => Err(runtime_shutdown_error()),
                Ok(ipc_err) => {
                    let mut err = DesktopHostError::new(
                        "desktop.load_worker_ipc_error",
                        format!("向压测子进程发送 StartSlice 指令失败：{ipc_err}"),
                        format!(
                            "Failed to send StartSlice IPC frame to load worker: {}",
                            sanitize_ascii(&ipc_err)
                        ),
                    );
                    if !stderr_note.is_empty() {
                        err = err.with_details(stderr_note);
                    }
                    Err(scrub_host_error_secrets(err, &secret_injection.secret_values))
                }
            };
        }

        // 10. Register active run (atomically re-checking shutdown), emit Started, spawn driver.
        let summary = ActiveLoadRunSummary {
            run_id: run_id.clone(),
            slice_id: slice_id.clone(),
            workspace_id: req.workspace_id.clone(),
            plan_id: plan.id.clone(),
            scenario_id: scenario.id.clone(),
            started_at_utc: started_at_utc.clone(),
        };
        let (stop_tx, stop_rx) = watch::channel(false);
        let (process_reaped_tx, process_reaped_rx) = watch::channel(false);
        let (done_tx, done_rx) = watch::channel(false);

        #[cfg(test)]
        let child_pid = child.id();

        let registered = {
            let mut active_guard = self
                .inner
                .active_runs
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            if self.inner.is_shutdown.load(Ordering::SeqCst) {
                false
            } else {
                active_guard.insert(
                    run_id.clone(),
                    ActiveRunEntry {
                        summary,
                        stop_tx,
                        process_reaped_rx,
                        #[cfg(test)]
                        child_pid,
                    },
                );
                let mut done_guard = self
                    .inner
                    .driver_done_handles
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner());
                done_guard.insert(run_id.clone(), done_rx);
                true
            }
        };

        if !registered {
            drop(stdin);
            kill_and_reap_child(&mut child).await;
            let _ = finish_stderr_reader(stderr_task, &secret_injection.secret_values).await;
            if let Some(ctx) = teardown_ctx.take() {
                ctx.run_and_close().await;
            }
            return Err(runtime_shutdown_error());
        }

        let receipt = LoadStartReceipt {
            run_id: run_id.clone(),
            slice_id: slice_id.clone(),
            workspace_id: req.workspace_id.clone(),
            plan_id: plan.id.clone(),
            scenario_id: scenario.id.clone(),
            main_bank_ops_warning: main_bank_ops_warning.clone(),
            started_at_utc: started_at_utc.clone(),
        };

        // Emit Started before spawning driver so downstream observers always see Started first.
        let _ = tokio::time::timeout(
            TERMINAL_EVENT_SEND_TIMEOUT,
            event_tx.send(LoadStreamEvent::Started {
                run_id: run_id.clone(),
                slice_id: slice_id.clone(),
                main_bank_ops_warning: main_bank_ops_warning.clone(),
                started_at_utc: started_at_utc.clone(),
            }),
        )
        .await;

        let driver_ctx = WorkerDriverContext {
            manager_inner: Arc::clone(&self.inner),
            run_id,
            slice_id,
            workspace_id: req.workspace_id,
            project_code: project.project.code,
            plan,
            scenario_id: scenario.id,
            started_at_utc,
            main_bank_ops_warning,
            secret_values: secret_injection.secret_values,
            child,
            stdin: Some(stdin),
            stdout_reader,
            stderr_task,
            teardown_ctx,
            stop_rx,
            process_reaped_tx,
            done_tx,
            event_tx,
        };

        tokio::spawn(run_worker_driver(driver_ctx));
        Ok(receipt)
    }

    /// Requests immediate cancellation of `run_id` and waits until the subprocess is reaped and
    /// removed from `active_runs` (strictly `<= 2s`, unblocked by post-stop `teardown_steps`).
    ///
    /// Returns `Ok(true)` if an active run was found and stopped, or `Ok(false)` if no such run
    /// is currently active.
    pub async fn stop_run(&self, run_id: &str) -> Result<bool, DesktopHostError> {
        let entry_handles = {
            let guard = self
                .inner
                .active_runs
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            guard
                .get(run_id)
                .map(|entry| (entry.stop_tx.clone(), entry.process_reaped_rx.clone()))
        };

        let Some((stop_tx, mut process_reaped_rx)) = entry_handles else {
            return Ok(false);
        };

        let _ = stop_tx.send(true);
        let _ = tokio::time::timeout(
            STOP_REAP_SAFETY_TIMEOUT,
            process_reaped_rx.wait_for(|reaped| *reaped),
        )
        .await;
        Ok(true)
    }

    /// Stops every currently active load worker run belonging to `workspace_id`.
    pub async fn stop_runs_for_workspace(&self, workspace_id: &str) {
        let run_ids: Vec<String> = {
            let guard = self
                .inner
                .active_runs
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            guard
                .iter()
                .filter(|(_, entry)| entry.summary.workspace_id == workspace_id)
                .map(|(run_id, _)| run_id.clone())
                .collect()
        };

        for run_id in run_ids {
            let _ = self.stop_run(&run_id).await;
        }
    }

    /// Marks the manager shut down, interrupts all in-flight startups, signals all active workers
    /// concurrently, and awaits full subprocess reclamation and `teardown_steps` completion so
    /// zero orphan processes or in-flight startups remain.
    pub async fn shutdown_all(&self) {
        self.inner.is_shutdown.store(true, Ordering::SeqCst);
        let _ = self.inner.shutdown_tx.send(true);

        // Wait until every in-flight `start_load_run` has either aborted+cleaned up or finished registering.
        loop {
            let notified = self.inner.in_flight_zero.notified();
            if self.inner.in_flight_starts.load(Ordering::SeqCst) == 0 {
                break;
            }
            notified.await;
        }

        // Signal all active runs to stop immediately.
        let stop_senders: Vec<watch::Sender<bool>> = {
            let guard = self
                .inner
                .active_runs
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            guard.values().map(|entry| entry.stop_tx.clone()).collect()
        };
        for stop_tx in stop_senders {
            let _ = stop_tx.send(true);
        }

        // Await full driver completion (child reap + guaranteed teardown) across all runs.
        let done_receivers: Vec<watch::Receiver<bool>> = {
            let guard = self
                .inner
                .driver_done_handles
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            guard.values().cloned().collect()
        };

        if done_receivers.is_empty() {
            return;
        }

        let mut waiters = JoinSet::new();
        for mut done_rx in done_receivers {
            waiters.spawn(async move {
                let _ = tokio::time::timeout(
                    SHUTDOWN_DRAIN_SAFETY_TIMEOUT,
                    done_rx.wait_for(|finished| *finished),
                )
                .await;
            });
        }

        while waiters.join_next().await.is_some() {}
    }

    #[cfg(test)]
    pub(crate) fn active_run_pid(&self, run_id: &str) -> Option<u32> {
        let guard = self
            .inner
            .active_runs
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        guard.get(run_id).and_then(|entry| entry.child_pid)
    }

    #[allow(clippy::too_many_arguments)]
    async fn prepare_setup_and_teardown(
        &self,
        project: &SimMockProjectEnvelope,
        scenario: &ScenarioSpec,
        effective_env_slug: &str,
        proto_sources: &BTreeMap<String, String>,
        workspace_root: &Path,
        local_mock_port: Option<u16>,
        request_timeout_ms: Option<u64>,
        extra_vars: &BTreeMap<String, Value>,
        secret_injection: &WorkerSecretInjection,
        shutdown_rx: watch::Receiver<bool>,
    ) -> Result<(BTreeMap<String, Value>, Option<TeardownContext>), DesktopHostError> {
        let needs_executor = !scenario.setup_steps.is_empty() || !scenario.teardown_steps.is_empty();
        if !needs_executor {
            let sanitized_extra = strip_secret_vars(
                extra_vars,
                &secret_injection.secret_var_names,
                &secret_injection.secret_values,
            );
            return Ok((sanitized_extra, None));
        }

        let mut exec_cfg = ScenarioRunConfig::new(
            project.clone(),
            Arc::new(DesktopLocalPolicy::new()) as Arc<dyn OutboundPolicy>,
            Arc::new(self.inner.runtime.vault().clone()),
        )
        .with_caller(OutboundCaller::LoadWorker)
        .with_local_mock_port(local_mock_port)
        .with_proto_sources(proto_sources.clone())
        .with_sqlite_root(workspace_root.to_path_buf())
        .with_default_timeout_ms(request_timeout_ms.unwrap_or(DEFAULT_HTTP_TIMEOUT_MS))
        .with_cancel_rx(shutdown_rx);

        if !effective_env_slug.is_empty() {
            exec_cfg = exec_cfg.with_env_slug(effective_env_slug.to_string());
        }

        let executor = ScenarioExecutor::build(exec_cfg)
            .await
            .map_err(|err| scrub_host_error_secrets(DesktopHostError::from(err), &secret_injection.secret_values))?;

        let (mut vars, mut secret_keys) = executor
            .init_variables(scenario)
            .await
            .map_err(|err| scrub_host_error_secrets(DesktopHostError::from(err), &secret_injection.secret_values))?;
        secret_keys.extend(secret_injection.secret_var_names.iter().cloned());

        for (k, v) in extra_vars {
            vars.insert(k.clone(), v.clone());
        }

        if !scenario.setup_steps.is_empty() {
            let empty_extra = BTreeMap::new();
            let setup_results = executor
                .run_phase(
                    ScenarioPhase::Setup,
                    &scenario.setup_steps,
                    &mut vars,
                    &empty_extra,
                    true,
                )
                .await;

            if let Some(failed) = setup_results.iter().find(|r| !r.passed) {
                // Guaranteed teardown cleanup when setup fails.
                if !scenario.teardown_steps.is_empty() {
                    let _ = executor
                        .run_phase(
                            ScenarioPhase::Teardown,
                            &scenario.teardown_steps,
                            &mut vars,
                            &empty_extra,
                            false,
                        )
                        .await;
                }
                executor.close().await;

                let err = failed
                    .error
                    .clone()
                    .map(DesktopHostError::from)
                    .unwrap_or_else(|| {
                        DesktopHostError::new(
                            "runner.scenario_failed",
                            format!("压测前置步骤 `{}` 执行失败", failed.step_id),
                            format!(
                                "Load setup step `{}` failed",
                                sanitize_ascii(&failed.step_id)
                            ),
                        )
                    });
                return Err(scrub_host_error_secrets(
                    err,
                    &secret_injection.secret_values,
                ));
            }
        }

        let worker_initial_vars =
            strip_secret_vars(&vars, &secret_keys, &secret_injection.secret_values);

        let teardown_ctx = if scenario.teardown_steps.is_empty() {
            executor.close().await;
            None
        } else {
            Some(TeardownContext {
                executor,
                teardown_steps: scenario.teardown_steps.clone(),
                vars,
            })
        };

        Ok((worker_initial_vars, teardown_ctx))
    }
}

// -----------------------------------------------------------------------------
// Background Subprocess Driver & Reclamation
// -----------------------------------------------------------------------------

async fn run_worker_driver(mut ctx: WorkerDriverContext) {
    let _cleanup_guard = ActiveRunCleanupGuard {
        manager_inner: Arc::clone(&ctx.manager_inner),
        run_id: ctx.run_id.clone(),
        process_reaped_tx: ctx.process_reaped_tx.clone(),
        done_tx: ctx.done_tx.clone(),
    };

    let mut timeseries: Vec<LoadTimeseriesPoint> = Vec::new();
    let mut peak_rps: f64 = 0.0;
    let mut prev_failed: u64 = 0;

    let mut stop_requested = *ctx.stop_rx.borrow();
    let mut final_worker_report: Option<FinalWorkerReport> = None;
    let mut terminal_error: Option<DesktopHostError> = None;

    // Phase A: Normal execution loop.
    if !stop_requested {
        loop {
            tokio::select! {
                biased;
                _ = wait_for_stop(&mut ctx.stop_rx) => {
                    stop_requested = true;
                    break;
                }
                line_res = read_bounded_line(&mut ctx.stdout_reader, MAX_IPC_LINE_BYTES) => {
                    match handle_stdout_line(
                        line_res,
                        &ctx.run_id,
                        &ctx.secret_values,
                        &mut timeseries,
                        &mut peak_rps,
                        &mut prev_failed,
                        &ctx.event_tx,
                    )
                    .await
                    {
                        LineOutcome::Continue => {}
                        LineOutcome::Report(report) => {
                            final_worker_report = Some(report);
                            break;
                        }
                        LineOutcome::Failed(err) => {
                            terminal_error = Some(err);
                            break;
                        }
                    }
                }
            }
        }
    }

    // Phase B: Bounded graceful stop drain (max 1.2s) -> forced kill + reap strictly within <= 2s.
    if stop_requested {
        let stop_deadline = Instant::now() + GRACEFUL_STOP_TIMEOUT;
        let mut stop_sent = false;
        if let Some(ref mut stdin_pipe) = ctx.stdin {
            let write_budget = stop_deadline
                .saturating_duration_since(Instant::now())
                .min(IPC_CONTROL_WRITE_TIMEOUT);
            match tokio::time::timeout(
                write_budget,
                write_ipc_request(
                    stdin_pipe,
                    &WorkerIpcRequest::StopSlice {
                        slice_id: ctx.slice_id.clone(),
                    },
                ),
            )
            .await
            {
                Ok(Ok(())) => {
                    stop_sent = true;
                }
                Ok(Err(_)) | Err(_) => {
                    // Frozen or broken stdin pipe: drop immediately and escalate straight to kill + reap.
                    ctx.stdin = None;
                }
            }
        }

        if stop_sent {
            // Wait up to remaining stop_deadline for final Report (ignoring Stopped/Ticks).
            loop {
                let remaining = stop_deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    break;
                }
                match tokio::time::timeout(
                    remaining,
                    read_bounded_line(&mut ctx.stdout_reader, MAX_IPC_LINE_BYTES),
                )
                .await
                {
                    Ok(Ok(Some(line))) => {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        match serde_json::from_str::<WorkerIpcResponse>(trimmed) {
                            Ok(WorkerIpcResponse::Tick { tick }) => {
                                record_tick(&tick, &mut timeseries, &mut peak_rps, &mut prev_failed);
                            }
                            Ok(WorkerIpcResponse::Report { report }) => {
                                final_worker_report = Some(report);
                                break;
                            }
                            Ok(
                                WorkerIpcResponse::Stopped { .. }
                                | WorkerIpcResponse::Ready { .. },
                            ) => {}
                            Ok(WorkerIpcResponse::Error { .. }) | Err(_) => {
                                break;
                            }
                        }
                    }
                    Ok(Ok(None)) | Ok(Err(_)) | Err(_) => break,
                }
            }
        }

        // Ask worker to exit cleanly (bounded write timeout), drop stdin, wait remaining budget, then kill + reap.
        if let Some(mut stdin_pipe) = ctx.stdin.take() {
            let write_budget = stop_deadline
                .saturating_duration_since(Instant::now())
                .min(IPC_CONTROL_WRITE_TIMEOUT);
            if !write_budget.is_zero() {
                let _ = tokio::time::timeout(
                    write_budget,
                    write_ipc_request(&mut stdin_pipe, &WorkerIpcRequest::Shutdown),
                )
                .await;
            }
            drop(stdin_pipe);
        }
        let exit_budget = if stop_sent {
            stop_deadline
                .saturating_duration_since(Instant::now())
                .min(Duration::from_millis(250))
        } else {
            Duration::ZERO
        };
        reap_child_with_timeout(&mut ctx.child, exit_budget).await;
    } else {
        // Normal completion or error: request clean Shutdown (bounded write), drop stdin, and guarantee reap.
        if let Some(mut stdin_pipe) = ctx.stdin.take() {
            let _ = tokio::time::timeout(
                IPC_CONTROL_WRITE_TIMEOUT,
                write_ipc_request(&mut stdin_pipe, &WorkerIpcRequest::Shutdown),
            )
            .await;
            drop(stdin_pipe);
        }
        reap_child_with_timeout(&mut ctx.child, NORMAL_EXIT_DRAIN_TIMEOUT).await;
    }

    // Subprocess is now guaranteed dead and reaped: remove from `active_runs` and wake `stop_run`
    // immediately so slow post-stop `teardown_steps` never delay stop acknowledgement.
    {
        let mut guard = ctx
            .manager_inner
            .active_runs
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        guard.remove(&ctx.run_id);
    }
    let _ = ctx.process_reaped_tx.send(true);

    let stderr_note = finish_stderr_reader(ctx.stderr_task.take(), &ctx.secret_values).await;

    // Guaranteed teardown execution regardless of completion, stop, or failure.
    if let Some(teardown) = ctx.teardown_ctx.take() {
        teardown.run_and_close().await;
    }

    // Build and persist LoadReportEnvelope if worker produced a report.
    let assembled_report = match final_worker_report {
        Some(worker_report) => {
            match build_load_report_envelope(
                &ctx,
                &worker_report,
                timeseries,
                peak_rps,
            ) {
                Ok(envelope) => {
                    match ctx
                        .manager_inner
                        .runtime
                        .db()
                        .save_load_report(&ctx.workspace_id, &envelope)
                        .await
                    {
                        Ok(_) => Ok(Some(envelope)),
                        Err(db_err) => {
                            if stop_requested {
                                Ok(Some(envelope))
                            } else {
                                Err(scrub_host_error_secrets(db_err, &ctx.secret_values))
                            }
                        }
                    }
                }
                Err(build_err) => {
                    if stop_requested {
                        Ok(None)
                    } else {
                        Err(scrub_host_error_secrets(build_err, &ctx.secret_values))
                    }
                }
            }
        }
        None => Ok(None),
    };

    // Emit final lifecycle event.
    let final_event = if stop_requested {
        LoadStreamEvent::Stopped {
            run_id: ctx.run_id.clone(),
            report: assembled_report.ok().flatten(),
        }
    } else {
        match assembled_report {
            Ok(Some(report)) => LoadStreamEvent::Completed {
                run_id: ctx.run_id.clone(),
                report,
                main_bank_ops_warning: ctx.main_bank_ops_warning.clone(),
            },
            Ok(None) => {
                let mut err = terminal_error.unwrap_or_else(|| {
                    DesktopHostError::new(
                        "desktop.load_worker_ipc_error",
                        "压测子进程在返回最终报告前异常退出",
                        "Load worker subprocess exited before emitting a final report",
                    )
                });
                if err.details.is_none() && !stderr_note.is_empty() {
                    err = err.with_details(stderr_note);
                }
                LoadStreamEvent::Failed {
                    run_id: ctx.run_id.clone(),
                    error: scrub_host_error_secrets(err, &ctx.secret_values),
                }
            }
            Err(err) => {
                let err = if err.details.is_none() && !stderr_note.is_empty() {
                    err.with_details(stderr_note)
                } else {
                    err
                };
                LoadStreamEvent::Failed {
                    run_id: ctx.run_id.clone(),
                    error: scrub_host_error_secrets(err, &ctx.secret_values),
                }
            }
        }
    };

    let _ = tokio::time::timeout(TERMINAL_EVENT_SEND_TIMEOUT, ctx.event_tx.send(final_event)).await;
    // `_cleanup_guard` Drop removes `driver_done_handles` entry and signals `done_tx.send(true)`.
}

enum LineOutcome {
    Continue,
    Report(FinalWorkerReport),
    Failed(DesktopHostError),
}

async fn handle_stdout_line(
    line_res: Result<Option<String>, BoundedLineError>,
    run_id: &str,
    secret_values: &[String],
    timeseries: &mut Vec<LoadTimeseriesPoint>,
    peak_rps: &mut f64,
    prev_failed: &mut u64,
    event_tx: &mpsc::Sender<LoadStreamEvent>,
) -> LineOutcome {
    match line_res {
        Ok(Some(line)) => {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                return LineOutcome::Continue;
            }
            match serde_json::from_str::<WorkerIpcResponse>(trimmed) {
                Ok(WorkerIpcResponse::Tick { tick }) => {
                    record_tick(&tick, timeseries, peak_rps, prev_failed);
                    let _ = tokio::time::timeout(
                        TICK_SEND_TIMEOUT,
                        event_tx.send(LoadStreamEvent::Tick {
                            run_id: run_id.to_string(),
                            tick,
                        }),
                    )
                    .await;
                    LineOutcome::Continue
                }
                Ok(WorkerIpcResponse::Report { report }) => LineOutcome::Report(report),
                Ok(WorkerIpcResponse::Error { error, .. }) => LineOutcome::Failed(
                    scrub_host_error_secrets(DesktopHostError::from(error), secret_values),
                ),
                Ok(WorkerIpcResponse::Stopped { .. } | WorkerIpcResponse::Ready { .. }) => {
                    LineOutcome::Continue
                }
                Err(parse_err) => LineOutcome::Failed(scrub_host_error_secrets(
                    DesktopHostError::new(
                        "desktop.load_worker_ipc_error",
                        format!("解析压测子进程 NDJSON 输出失败：{parse_err}"),
                        format!(
                            "Failed to parse load worker NDJSON output: {}",
                            sanitize_ascii(&parse_err.to_string())
                        ),
                    ),
                    secret_values,
                )),
            }
        }
        Ok(None) => LineOutcome::Failed(DesktopHostError::new(
            "desktop.load_worker_ipc_error",
            "压测子进程在完成前关闭了标准输出通道",
            "Load worker subprocess closed stdout unexpectedly before completing",
        )),
        Err(BoundedLineError::TooLarge) => LineOutcome::Failed(DesktopHostError::new(
            "desktop.load_worker_ipc_error",
            format!("压测子进程单帧输出超过最大上限 ({MAX_IPC_LINE_BYTES} 字节)"),
            format!(
                "Load worker subprocess IPC frame exceeded maximum allowed size ({MAX_IPC_LINE_BYTES} bytes)"
            ),
        )),
        Err(BoundedLineError::InvalidUtf8) => LineOutcome::Failed(DesktopHostError::new(
            "desktop.load_worker_ipc_error",
            "压测子进程输出了非法的 UTF-8 字节流",
            "Load worker subprocess emitted invalid UTF-8 bytes",
        )),
        Err(BoundedLineError::Io(err)) => LineOutcome::Failed(scrub_host_error_secrets(
            DesktopHostError::io(
                "读取压测子进程输出失败",
                "Failed to read load worker subprocess stdout",
                err,
            ),
            secret_values,
        )),
    }
}

fn record_tick(
    tick: &MetricsTick,
    timeseries: &mut Vec<LoadTimeseriesPoint>,
    peak_rps: &mut f64,
    prev_failed: &mut u64,
) {
    let rps = sanitize_finite(tick.rps);
    *peak_rps = peak_rps.max(rps);
    let window_errors = tick.requests_failed.saturating_sub(*prev_failed);
    *prev_failed = tick.requests_failed;
    let second = ((tick.elapsed_ms.saturating_add(500)) / 1_000).max(1);
    timeseries.push(LoadTimeseriesPoint {
        second,
        rps,
        active_vus: tick.active_vus,
        errors: window_errors,
        p99_ms: sanitize_finite(tick.p99_ms),
    });
}

fn build_load_report_envelope(
    ctx: &WorkerDriverContext,
    worker_report: &FinalWorkerReport,
    timeseries_1s: Vec<LoadTimeseriesPoint>,
    collected_peak_rps: f64,
) -> Result<LoadReportEnvelope, DesktopHostError> {
    let decoded_hist = decode_hdr_histogram_b64(&worker_report.histogram_snapshot_b64)
        .map_err(DesktopHostError::from)?;
    let latency_ms = histogram_to_latency_summary(&decoded_hist);

    let avg_rps = if worker_report.requests_total > 0 {
        let dur_secs = (worker_report.duration_ms.max(1) as f64) / 1_000.0;
        sanitize_finite(worker_report.requests_total as f64 / dur_secs)
    } else {
        0.0
    };
    let peak_rps = sanitize_finite(collected_peak_rps.max(avg_rps));
    let error_rate = if worker_report.requests_total > 0 {
        sanitize_finite(
            worker_report.requests_failed as f64 / worker_report.requests_total as f64,
        )
        .clamp(0.0, 1.0)
    } else {
        0.0
    };

    let sla_snapshot = SlaMetricsSnapshot {
        total_requests: worker_report.requests_total,
        failed_requests: worker_report.requests_failed,
        error_rate,
        avg_rps,
        peak_rps,
        latency_ms: latency_ms.clone(),
    };
    let sla_results: Vec<SlaResultEntry> =
        evaluate_sla_rules(&ctx.plan.sla_rules, &sla_snapshot).map_err(DesktopHostError::from)?;
    let was_sla_aborted = worker_report
        .errors
        .iter()
        .any(|e| e.code == "runner.load_aborted" && e.en.contains("abort_on_breach"));
    let sla_passed = !was_sla_aborted && sla_results.iter().all(|r| r.passed);

    let mut error_breakdown: BTreeMap<String, u64> = BTreeMap::new();
    for err in &worker_report.errors {
        let clean_code = scrub_explicit_secrets(
            if err.code.trim().is_empty() {
                "unknown"
            } else {
                err.code.trim()
            },
            &ctx.secret_values,
        );
        *error_breakdown.entry(clean_code).or_insert(0) += 1;
    }

    let hdr_histogram_b64 = if worker_report.histogram_snapshot_b64.trim().is_empty() {
        encode_hdr_histogram_b64(&decoded_hist).map_err(DesktopHostError::from)?
    } else {
        worker_report.histogram_snapshot_b64.clone()
    };

    Ok(LoadReportEnvelope {
        format: LOAD_REPORT_FORMAT.to_string(),
        report_id: format!("rpt-{}-{}", ctx.plan.id, Uuid::new_v4().simple()),
        project_code: ctx.project_code.clone(),
        plan_id: ctx.plan.id.clone(),
        scenario_id: ctx.scenario_id.clone(),
        source: LoadReportSource::Desktop,
        started_at: ctx.started_at_utc.clone(),
        ended_at: now_utc_rfc3339(),
        summary: LoadReportSummary {
            total_requests: worker_report.requests_total,
            success_requests: worker_report
                .requests_total
                .saturating_sub(worker_report.requests_failed),
            failed_requests: worker_report.requests_failed,
            avg_rps,
            peak_rps,
            latency_ms,
            error_breakdown,
        },
        sla_passed,
        sla_results,
        timeseries_1s,
        hdr_histogram_b64: Some(hdr_histogram_b64),
    })
}

// -----------------------------------------------------------------------------
// IPC Framing, Handshake & Child Process Helpers
// -----------------------------------------------------------------------------

enum BoundedLineError {
    TooLarge,
    InvalidUtf8,
    Io(std::io::Error),
}

async fn read_bounded_line(
    reader: &mut BufReader<ChildStdout>,
    max_bytes: usize,
) -> Result<Option<String>, BoundedLineError> {
    let mut buf = Vec::new();
    loop {
        let available = reader.fill_buf().await.map_err(BoundedLineError::Io)?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            break;
        }

        if let Some(newline_pos) = available.iter().position(|&b| b == b'\n') {
            if buf.len().saturating_add(newline_pos) > max_bytes {
                return Err(BoundedLineError::TooLarge);
            }
            buf.extend_from_slice(&available[..newline_pos]);
            reader.consume(newline_pos + 1);
            break;
        }

        if buf.len().saturating_add(available.len()) > max_bytes {
            return Err(BoundedLineError::TooLarge);
        }
        buf.extend_from_slice(available);
        let len = available.len();
        reader.consume(len);
    }

    if buf.last() == Some(&b'\r') {
        buf.pop();
    }
    String::from_utf8(buf)
        .map(Some)
        .map_err(|_| BoundedLineError::InvalidUtf8)
}

async fn write_ipc_request(
    stdin: &mut ChildStdin,
    req: &WorkerIpcRequest,
) -> Result<(), String> {
    let mut line = serde_json::to_string(req).map_err(|err| err.to_string())?;
    line.push('\n');
    stdin
        .write_all(line.as_bytes())
        .await
        .map_err(|err| err.to_string())?;
    stdin.flush().await.map_err(|err| err.to_string())?;
    Ok(())
}

async fn verify_ready_handshake(
    stdout_reader: &mut BufReader<ChildStdout>,
    shutdown_rx: &mut watch::Receiver<bool>,
    secret_values: &[String],
) -> Result<(), DesktopHostError> {
    let line_res = tokio::select! {
        biased;
        _ = wait_for_stop(shutdown_rx) => {
            return Err(runtime_shutdown_error());
        }
        res = tokio::time::timeout(
            READY_HANDSHAKE_TIMEOUT,
            read_bounded_line(stdout_reader, MAX_IPC_LINE_BYTES),
        ) => res,
    };

    let line = match line_res {
        Err(_) => {
            return Err(DesktopHostError::new(
                "desktop.load_worker_handshake_timeout",
                "等待压测子进程 Ready 握手超时（5 秒）",
                "Timed out waiting 5s for load worker subprocess Ready handshake",
            ));
        }
        Ok(Ok(Some(line))) => line,
        Ok(Ok(None)) => {
            return Err(DesktopHostError::new(
                "desktop.load_worker_handshake_failed",
                "压测子进程在发送 Ready 握手前已退出",
                "Load worker subprocess exited before emitting Ready handshake",
            ));
        }
        Ok(Err(BoundedLineError::TooLarge)) => {
            return Err(DesktopHostError::new(
                "desktop.load_worker_handshake_failed",
                "压测子进程握手帧超过最大允许长度",
                "Load worker subprocess handshake frame exceeded maximum allowed size",
            ));
        }
        Ok(Err(BoundedLineError::InvalidUtf8)) => {
            return Err(DesktopHostError::new(
                "desktop.load_worker_handshake_failed",
                "压测子进程握手输出不是有效的 UTF-8 文本",
                "Load worker subprocess handshake output was not valid UTF-8",
            ));
        }
        Ok(Err(BoundedLineError::Io(err))) => {
            return Err(scrub_host_error_secrets(
                DesktopHostError::new(
                    "desktop.load_worker_handshake_failed",
                    format!("读取压测子进程 Ready 握手失败：{err}"),
                    format!(
                        "Failed to read load worker Ready handshake: {}",
                        sanitize_ascii(&err.to_string())
                    ),
                ),
                secret_values,
            ));
        }
    };

    let frame: WorkerIpcResponse = serde_json::from_str(line.trim()).map_err(|err| {
        scrub_host_error_secrets(
            DesktopHostError::new(
                "desktop.load_worker_handshake_failed",
                format!("解析压测子进程 Ready 握手帧失败：{err}"),
                format!(
                    "Failed to parse load worker Ready handshake frame: {}",
                    sanitize_ascii(&err.to_string())
                ),
            ),
            secret_values,
        )
    })?;

    match frame {
        WorkerIpcResponse::Ready { protocol } if protocol == WORKER_IPC_PROTOCOL => Ok(()),
        WorkerIpcResponse::Ready { protocol } => Err(DesktopHostError::new(
            "desktop.load_worker_handshake_failed",
            format!(
                "压测子进程握手协议不匹配：期望 `{WORKER_IPC_PROTOCOL}`，实际为 `{protocol}`"
            ),
            format!(
                "Load worker handshake protocol mismatch: expected `{WORKER_IPC_PROTOCOL}`, got `{}`",
                sanitize_ascii(&protocol)
            ),
        )),
        other => Err(DesktopHostError::new(
            "desktop.load_worker_handshake_failed",
            format!("压测子进程未发送 Ready 握手帧，收到异常帧：{other:?}"),
            "Load worker subprocess did not emit Ready handshake frame",
        )),
    }
}

fn spawn_bounded_stderr_reader(mut stderr: ChildStderr) -> JoinHandle<String> {
    tokio::spawn(async move {
        let mut captured = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match stderr.read(&mut chunk).await {
                Ok(0) => break,
                Ok(n) => {
                    if captured.len() < MAX_STDERR_CAPTURE_BYTES {
                        let remaining = MAX_STDERR_CAPTURE_BYTES - captured.len();
                        captured.extend_from_slice(&chunk[..n.min(remaining)]);
                    }
                }
                Err(_) => break,
            }
        }
        String::from_utf8_lossy(&captured).trim().to_string()
    })
}

async fn finish_stderr_reader(
    task: Option<JoinHandle<String>>,
    secret_values: &[String],
) -> String {
    let Some(mut handle) = task else {
        return String::new();
    };
    let raw = match tokio::time::timeout(STDERR_JOIN_TIMEOUT, &mut handle).await {
        Ok(Ok(text)) => text,
        _ => {
            handle.abort();
            String::new()
        }
    };
    if raw.is_empty() {
        String::new()
    } else {
        scrub_explicit_secrets(&raw, secret_values)
    }
}

async fn reap_child_with_timeout(child: &mut Child, timeout: Duration) {
    if !timeout.is_zero()
        && tokio::time::timeout(timeout, child.wait())
            .await
            .is_ok()
    {
        return;
    }
    kill_and_reap_child(child).await;
}

async fn kill_and_reap_child(child: &mut Child) {
    let _ = child.kill().await;
    let _ = child.wait().await;
}

async fn wait_for_stop(stop_rx: &mut watch::Receiver<bool>) {
    if *stop_rx.borrow() {
        return;
    }
    while stop_rx.changed().await.is_ok() {
        if *stop_rx.borrow() {
            return;
        }
    }
}

// -----------------------------------------------------------------------------
// Validation, Scrubbing & Lookup Helpers
// -----------------------------------------------------------------------------

fn runtime_shutdown_error() -> DesktopHostError {
    DesktopHostError::new(
        "desktop.runtime_shutdown",
        "压测子进程管理器已关闭，无法启动新压测任务",
        "Load worker manager is shut down and cannot start new load runs",
    )
}

fn validate_load_profile(profile: &LoadProfileSpec) -> Result<u64, DesktopHostError> {
    if profile.max_vus == 0 {
        return Err(DesktopHostError::invalid_input(
            "压测配置 max_vus 必须大于 0",
            "Load profile max_vus must be greater than 0",
        ));
    }
    match profile.mode {
        LoadProfileMode::FixedVu => {
            let dur = profile.duration_sec.unwrap_or(0);
            if dur == 0 {
                return Err(DesktopHostError::invalid_input(
                    "FixedVu 模式必须配置大于 0 的 duration_sec",
                    "FixedVu profile requires duration_sec > 0",
                ));
            }
            Ok(dur)
        }
        LoadProfileMode::ConstantRps => {
            let dur = profile.duration_sec.unwrap_or(0);
            if dur == 0 {
                return Err(DesktopHostError::invalid_input(
                    "ConstantRps 模式必须配置大于 0 的 duration_sec",
                    "ConstantRps profile requires duration_sec > 0",
                ));
            }
            if profile.target_rps.unwrap_or(0) == 0 {
                return Err(DesktopHostError::invalid_input(
                    "ConstantRps 模式必须配置大于 0 的 target_rps",
                    "ConstantRps profile requires target_rps > 0",
                ));
            }
            Ok(dur)
        }
        LoadProfileMode::Ramping | LoadProfileMode::Spike => {
            if profile.stages.is_empty() {
                return Err(DesktopHostError::invalid_input(
                    "Ramping/Spike 模式至少需要配置一个 stage",
                    "Ramping/Spike profile requires at least one stage",
                ));
            }
            let mut total: u64 = 0;
            for (idx, stage) in profile.stages.iter().enumerate() {
                if stage.duration_sec == 0 {
                    return Err(DesktopHostError::invalid_input(
                        format!("第 {} 个 stage 的 duration_sec 必须大于 0", idx + 1),
                        format!("Stage {} duration_sec must be greater than 0", idx + 1),
                    ));
                }
                if stage.target_rps.is_none() && stage.target_vus.is_none() {
                    return Err(DesktopHostError::invalid_input(
                        format!("第 {} 个 stage 必须指定 target_rps 或 target_vus", idx + 1),
                        format!(
                            "Stage {} must specify either target_rps or target_vus",
                            idx + 1
                        ),
                    ));
                }
                total = total.saturating_add(stage.duration_sec);
            }
            Ok(total)
        }
    }
}

fn select_environment<'a>(
    project: &'a SimMockProjectEnvelope,
    slug: Option<&str>,
) -> Option<&'a EnvironmentSpec> {
    slug.map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|target| project.environments.iter().find(|e| e.slug == target))
        .or_else(|| project.environments.iter().find(|e| e.is_default))
        .or_else(|| project.environments.first())
}

fn bank_var_symbol(var: &simmock_protocol::BankVariableSpec) -> &str {
    if var.name.trim().is_empty() {
        var.key.as_str()
    } else {
        var.name.as_str()
    }
}

fn canonical_api_key(api: &ApiSpec) -> String {
    if api.protocol == ProtocolKind::Grpc {
        return format!("/{}", grpc_api_normalized_path(api));
    }
    let method = api.method.trim().to_ascii_uppercase();
    if method.is_empty() {
        api.path.clone()
    } else {
        format!("{method}:{}", api.path)
    }
}

fn grpc_api_normalized_path(api: &ApiSpec) -> String {
    let trimmed = api.path.trim().trim_start_matches('/');
    if !trimmed.is_empty() {
        return trimmed.to_string();
    }
    if let Some(grpc) = &api.grpc {
        return format!(
            "{}/{}",
            grpc.service.trim().trim_start_matches('/'),
            grpc.method_name.trim().trim_start_matches('/')
        );
    }
    String::new()
}

fn resolve_api<'a>(project: &'a SimMockProjectEnvelope, raw_key: &str) -> Option<&'a ApiSpec> {
    let key = raw_key.trim();
    if key.is_empty() {
        return None;
    }

    if let Some(found) = project.apis.iter().find(|api| canonical_api_key(api) == key) {
        return Some(found);
    }

    if let Some((req_method, req_path)) = key.split_once(':') {
        let req_method_upper = req_method.trim().to_ascii_uppercase();
        let req_path_trimmed = req_path.trim();
        if let Some(found) = project.apis.iter().find(|api| {
            if api.protocol == ProtocolKind::Grpc {
                let norm = grpc_api_normalized_path(api);
                (req_method_upper == "GRPC" || req_method_upper == "POST")
                    && req_path_trimmed.trim_start_matches('/') == norm
            } else {
                api.method.trim().eq_ignore_ascii_case(&req_method_upper)
                    && api.path.trim() == req_path_trimmed
            }
        }) {
            return Some(found);
        }
    }

    let trimmed_key = key.trim_start_matches('/');
    if let Some(found) = project.apis.iter().find(|api| {
        api.protocol == ProtocolKind::Grpc && grpc_api_normalized_path(api) == trimmed_key
    }) {
        return Some(found);
    }

    project
        .apis
        .iter()
        .find(|api| !api.name.is_empty() && api.name == key)
}

fn strip_secret_vars(
    vars: &BTreeMap<String, Value>,
    secret_keys: &HashSet<String>,
    secret_values: &[String],
) -> BTreeMap<String, Value> {
    let mut safe = BTreeMap::new();
    for (k, v) in vars {
        if secret_keys.contains(k) || text_contains_secret(k, secret_values) {
            continue;
        }
        if value_contains_secret(v, secret_values) {
            continue;
        }
        safe.insert(k.clone(), v.clone());
    }
    safe
}

fn text_contains_secret(text: &str, secret_values: &[String]) -> bool {
    secret_values
        .iter()
        .any(|secret| !secret.is_empty() && text.contains(secret))
}

fn value_contains_secret(val: &Value, secret_values: &[String]) -> bool {
    if secret_values.is_empty() {
        return false;
    }
    match val {
        Value::String(s) => text_contains_secret(s, secret_values),
        Value::Array(items) => items
            .iter()
            .any(|item| value_contains_secret(item, secret_values)),
        Value::Object(map) => map.iter().any(|(k, item)| {
            text_contains_secret(k, secret_values) || value_contains_secret(item, secret_values)
        }),
        _ => false,
    }
}

fn scrub_explicit_secrets(text: &str, secrets: &[String]) -> String {
    let mut out = scrub_sensitive_text(text);
    if secrets.len() <= 1 || secrets.windows(2).all(|w| w[0].len() >= w[1].len()) {
        for secret in secrets {
            if !secret.is_empty() && out.contains(secret) {
                out = out.replace(secret, "[REDACTED]");
            }
        }
    } else {
        let mut sorted: Vec<&str> = secrets
            .iter()
            .map(String::as_str)
            .filter(|s| !s.is_empty())
            .collect();
        sorted.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
        sorted.dedup();
        for secret in sorted {
            if out.contains(secret) {
                out = out.replace(secret, "[REDACTED]");
            }
        }
    }
    out
}

fn scrub_host_error_secrets(mut err: DesktopHostError, secrets: &[String]) -> DesktopHostError {
    err.message_zh = scrub_explicit_secrets(&err.message_zh, secrets);
    err.message_en = sanitize_ascii(&scrub_explicit_secrets(&err.message_en, secrets));
    if let Some(details) = err.details.take() {
        err.details = Some(scrub_explicit_secrets(&details, secrets));
    }
    err
}

fn sanitize_finite(val: f64) -> f64 {
    if val.is_finite() {
        val
    } else {
        0.0
    }
}

fn now_utc_rfc3339() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

// -----------------------------------------------------------------------------
// Unit & Real Subprocess Integration Tests
// -----------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use simmock_matcher::{MatchMode, MatchOperator, MatchType};
    use simmock_protocol::{
        AssertionSpec, EnvVariableSpec, EnvironmentScope, ExampleStub, LoadStageSpec, ProjectMeta,
        PROJECT_FORMAT,
    };
    use tempfile::TempDir;

    use crate::runtime_db::RuntimeDb;

    /// Coordinates access to process-global `SIMMOCK_CLI_PATH` across concurrent tests.
    static CLI_ENV_LOCK: tokio::sync::RwLock<()> = tokio::sync::RwLock::const_new(());

    struct EnvVarGuard {
        key: &'static str,
        previous: Option<std::ffi::OsString>,
    }

    impl EnvVarGuard {
        fn set(key: &'static str, value: &OsStr) -> Self {
            let previous = std::env::var_os(key);
            std::env::set_var(key, value);
            Self { key, previous }
        }

        fn remove(key: &'static str) -> Self {
            let previous = std::env::var_os(key);
            std::env::remove_var(key);
            Self { key, previous }
        }
    }

    impl Drop for EnvVarGuard {
        fn drop(&mut self) {
            match &self.previous {
                Some(prev) => std::env::set_var(self.key, prev),
                None => std::env::remove_var(self.key),
            }
        }
    }

    fn make_load_test_project(
        base_url: &str,
        expected_secret_header: Option<&str>,
        duration_sec: u64,
        max_vus: u32,
        target_rps: Option<u64>,
        mode: LoadProfileMode,
    ) -> SimMockProjectEnvelope {
        let mut global_headers = BTreeMap::new();
        let mut env_vars = vec![EnvVariableSpec {
            key: "BASE_URL".to_string(),
            default_value: Some(base_url.to_string()),
            is_secret: false,
            description: "Target base URL".to_string(),
        }];
        let mut examples = Vec::new();

        if let Some(expected_secret) = expected_secret_header {
            global_headers.insert("X-Load-Token".to_string(), "${vars.LOAD_SECRET}".to_string());
            env_vars.push(EnvVariableSpec {
                key: "LOAD_SECRET".to_string(),
                default_value: None,
                is_secret: true,
                description: "Load worker vault secret".to_string(),
            });
            let mut match_headers = BTreeMap::new();
            match_headers.insert("x-load-token".to_string(), json!(expected_secret));
            examples.push(ExampleStub {
                name: "authorized".to_string(),
                match_headers,
                match_query: BTreeMap::new(),
                match_body: BTreeMap::new(),
                match_mode: MatchMode::All,
                match_path_params: BTreeMap::new(),
                pre_steps: Vec::new(),
                status_code: 200,
                response_headers: BTreeMap::from([(
                    "content-type".to_string(),
                    "application/json".to_string(),
                )]),
                response_body: r#"{"ok":true,"auth":"verified"}"#.to_string(),
                response_format: "json".to_string(),
                response_delay: 0,
                delay_strategy: "fixed".to_string(),
                delay_min: 0,
                delay_max: 0,
                asset_delivery: "inline".to_string(),
                is_recorded: false,
                sort_order: 0,
                is_default: false,
                sse_events: None,
                ws_rules: None,
            });
            examples.push(ExampleStub {
                name: "unauthorized_fallback".to_string(),
                match_headers: BTreeMap::new(),
                match_query: BTreeMap::new(),
                match_body: BTreeMap::new(),
                match_mode: MatchMode::All,
                match_path_params: BTreeMap::new(),
                pre_steps: Vec::new(),
                status_code: 401,
                response_headers: BTreeMap::from([(
                    "content-type".to_string(),
                    "application/json".to_string(),
                )]),
                response_body: r#"{"ok":false,"error":"missing_secret"}"#.to_string(),
                response_format: "json".to_string(),
                response_delay: 0,
                delay_strategy: "fixed".to_string(),
                delay_min: 0,
                delay_max: 0,
                asset_delivery: "inline".to_string(),
                is_recorded: false,
                sort_order: 1,
                is_default: true,
                sse_events: None,
                ws_rules: None,
            });
        } else {
            examples.push(ExampleStub {
                name: "default_ok".to_string(),
                match_headers: BTreeMap::new(),
                match_query: BTreeMap::new(),
                match_body: BTreeMap::new(),
                match_mode: MatchMode::All,
                match_path_params: BTreeMap::new(),
                pre_steps: Vec::new(),
                status_code: 200,
                response_headers: BTreeMap::from([(
                    "content-type".to_string(),
                    "application/json".to_string(),
                )]),
                response_body: r#"{"ok":true}"#.to_string(),
                response_format: "json".to_string(),
                response_delay: 0,
                delay_strategy: "fixed".to_string(),
                delay_min: 0,
                delay_max: 0,
                asset_delivery: "inline".to_string(),
                is_recorded: false,
                sort_order: 0,
                is_default: true,
                sse_events: None,
                ws_rules: None,
            });
        }

        SimMockProjectEnvelope {
            format: PROJECT_FORMAT.to_string(),
            exported_at: now_utc_rfc3339(),
            project: ProjectMeta {
                code: "load-demo".to_string(),
                name: "Load Demo".to_string(),
                description: "Isolated load worker integration fixture".to_string(),
                faker_locale: "zh_CN".to_string(),
                base_path: String::new(),
                default_port: 0,
                global_headers,
                upstream_proxy: None,
            },
            directories: vec!["/load".to_string()],
            environments: vec![EnvironmentSpec {
                slug: "local-mock".to_string(),
                name: "Local Mock".to_string(),
                scope: EnvironmentScope::Local,
                is_default: true,
                variables: env_vars,
            }],
            apis: vec![ApiSpec {
                protocol: ProtocolKind::Http,
                directory_path: "/load".to_string(),
                method: "GET".to_string(),
                path: "/ping".to_string(),
                match_type: MatchType::Exact,
                priority: 0,
                name: "Ping".to_string(),
                description: String::new(),
                sort_order: 0,
                pre_steps: Vec::new(),
                post_steps: Vec::new(),
                grpc: None,
                assertions: Vec::new(),
                examples,
            }],
            bank: simmock_protocol::BankSpec::default(),
            scenarios: vec![ScenarioSpec {
                id: "scn-ping".to_string(),
                name: "Ping Scenario".to_string(),
                description: String::new(),
                variables: BTreeMap::new(),
                setup_steps: Vec::new(),
                main_steps: vec![ScenarioStepSpec {
                    id: "step-ping".to_string(),
                    kind: ScenarioStepKind::ApiCall,
                    api_key: Some("GET:/ping".to_string()),
                    operation_key: None,
                    override_body: None,
                    var_name: None,
                    value: None,
                    delay_ms: None,
                    extract: Vec::new(),
                    assertions: vec![AssertionSpec {
                        target: "status".to_string(),
                        operator: MatchOperator::EqualTo,
                        expected: Some(json!(200)),
                    }],
                }],
                teardown_steps: Vec::new(),
            }],
            load_plans: vec![LoadPlanSpec {
                id: "plan-ping".to_string(),
                name: "Ping Load Plan".to_string(),
                scenario_id: "scn-ping".to_string(),
                target_env_slug: "local-mock".to_string(),
                profile: LoadProfileSpec {
                    mode,
                    max_vus,
                    target_rps,
                    duration_sec: Some(duration_sec),
                    stages: Vec::new(),
                },
                datasets: Vec::new(),
                sla_rules: Vec::new(),
                push_report_to_server: false,
            }],
            assets_manifest: Vec::new(),
        }
    }

    async fn setup_runtime_and_workspace(
        project_builder: impl FnOnce(u16) -> SimMockProjectEnvelope,
    ) -> (TempDir, DesktopHostRuntime, LoadWorkerManager, String) {
        let tmp = TempDir::new().expect("tempdir");
        let db = RuntimeDb::open(&tmp.path().join("app-data/runtime.db"))
            .await
            .expect("open runtime db");
        let vault = KeyringVault::encrypted_only(tmp.path().join("app-data/vault"));
        let runtime = DesktopHostRuntime::new(db, vault).expect("create desktop host runtime");

        let ws_dir = tmp.path().join("workspace");
        let created = runtime
            .create_workspace(&ws_dir, "load-demo", "Load Demo", 0)
            .await
            .expect("create workspace");
        let ws_id = created.record.id.clone();

        // Start mock server on ephemeral port (0) first so we know its bound port.
        let mock_status = runtime
            .start_mock_server(&ws_id, Some(0))
            .await
            .expect("start mock server");
        let bound_port = mock_status.port;

        let project = project_builder(bound_port);
        runtime
            .save_workspace_project(&ws_id, project)
            .await
            .expect("save load project and hot reload mock");

        let manager = LoadWorkerManager::new(runtime.clone(), None);
        (tmp, runtime, manager, ws_id)
    }

    fn is_pid_alive(pid: u32) -> bool {
        #[cfg(unix)]
        {
            std::process::Command::new("kill")
                .args(["-0", &pid.to_string()])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
        }
        #[cfg(windows)]
        {
            std::process::Command::new("tasklist")
                .args(["/FI", &format!("PID eq {pid}")])
                .output()
                .is_ok_and(|out| {
                    String::from_utf8_lossy(&out.stdout).contains(&pid.to_string())
                })
        }
    }

    #[tokio::test]
    async fn resolve_simmock_cli_binary_prefers_env_and_finds_dev_binary() {
        let _env_guard = CLI_ENV_LOCK.write().await;

        // 1. Without SIMMOCK_CLI_PATH, resolves dev workspace `simmock-core/target/{release,debug}/simmock-cli`.
        let dev_path = {
            let _unset = EnvVarGuard::remove("SIMMOCK_CLI_PATH");
            resolve_simmock_cli_binary(None).expect("dev workspace simmock-cli should resolve")
        };
        assert!(dev_path.is_file());
        assert!(
            dev_path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("simmock-cli")),
            "unexpected resolved binary path: {}",
            dev_path.display()
        );

        // 2. Explicit valid SIMMOCK_CLI_PATH takes top priority.
        let tmp = TempDir::new().expect("tempdir");
        let fake_cli = tmp.path().join(cli_exe_name());
        fs::write(&fake_cli, b"#!/bin/sh\n").expect("write fake cli");
        {
            let _set = EnvVarGuard::set("SIMMOCK_CLI_PATH", fake_cli.as_os_str());
            let resolved =
                resolve_simmock_cli_binary(None).expect("explicit SIMMOCK_CLI_PATH must win");
            assert_eq!(resolved, fake_cli);
        }

        // 3. Explicit nonexistent SIMMOCK_CLI_PATH returns explicit bilingual `desktop.load_worker_not_found`.
        let missing = tmp.path().join("does-not-exist-simmock-cli");
        {
            let _set = EnvVarGuard::set("SIMMOCK_CLI_PATH", missing.as_os_str());
            let err = resolve_simmock_cli_binary(None)
                .expect_err("missing SIMMOCK_CLI_PATH must fail explicitly");
            assert_eq!(err.code, "desktop.load_worker_not_found");
            assert!(err.message_en.is_ascii());
            assert!(err.message_en.contains("SIMMOCK_CLI_PATH"));
        }
    }

    #[test]
    fn non_loopback_high_load_gate_blocks_unconfirmed_and_allows_loopback_or_confirmed() {
        // 1. External domain + target_rps > 1000 + unconfirmed -> blocked
        let ext_high_rps = make_load_test_project(
            "https://api.example.com",
            None,
            10,
            50,
            Some(1500),
            LoadProfileMode::ConstantRps,
        );
        let err = check_non_loopback_high_load_gate(
            &ext_high_rps,
            &ext_high_rps.load_plans[0],
            &ext_high_rps.scenarios[0],
            Some("local-mock"),
            &BTreeMap::new(),
            None,
            false,
        )
        .expect_err("external high RPS without confirmation must be blocked");
        assert_eq!(err.code, "desktop.load_confirm_required");
        assert!(err.message_en.contains("api.example.com"));
        assert!(err.message_en.contains("1500 RPS"));

        // 2. External domain + max_vus > 100 + unconfirmed -> blocked
        let ext_high_vus = make_load_test_project(
            "https://staging.example.org",
            None,
            10,
            150,
            None,
            LoadProfileMode::FixedVu,
        );
        let err_vus = check_non_loopback_high_load_gate(
            &ext_high_vus,
            &ext_high_vus.load_plans[0],
            &ext_high_vus.scenarios[0],
            Some("local-mock"),
            &BTreeMap::new(),
            None,
            false,
        )
        .expect_err("external high VUs without confirmation must be blocked");
        assert_eq!(err_vus.code, "desktop.load_confirm_required");
        assert!(err_vus.message_en.contains("150 VUs"));

        // 3. External domain + Ramping stage peak > 1000 RPS -> blocked
        let mut ext_ramping = make_load_test_project(
            "https://staging.example.org",
            None,
            10,
            20,
            None,
            LoadProfileMode::Ramping,
        );
        ext_ramping.load_plans[0].profile.stages = vec![LoadStageSpec {
            duration_sec: 10,
            target_rps: Some(2500),
            target_vus: Some(80),
        }];
        let err_stage = check_non_loopback_high_load_gate(
            &ext_ramping,
            &ext_ramping.load_plans[0],
            &ext_ramping.scenarios[0],
            Some("local-mock"),
            &BTreeMap::new(),
            None,
            false,
        )
        .expect_err("external ramping stage > 1000 RPS must be blocked");
        assert_eq!(err_stage.code, "desktop.load_confirm_required");

        // 4. External domain + low load (vus <= 100 && rps <= 1000) -> allowed
        let ext_low = make_load_test_project(
            "https://api.example.com",
            None,
            10,
            50,
            Some(500),
            LoadProfileMode::ConstantRps,
        );
        check_non_loopback_high_load_gate(
            &ext_low,
            &ext_low.load_plans[0],
            &ext_low.scenarios[0],
            Some("local-mock"),
            &BTreeMap::new(),
            None,
            false,
        )
        .expect("external low load must pass gate");

        // 5. Loopback (127.0.0.1 / localhost / [::1]) + high load (5000 RPS) + unconfirmed -> allowed
        for loopback_url in [
            "http://127.0.0.1:8787",
            "http://localhost:8787",
            "http://[::1]:8787",
        ] {
            let local_high = make_load_test_project(
                loopback_url,
                None,
                10,
                250,
                Some(5000),
                LoadProfileMode::ConstantRps,
            );
            check_non_loopback_high_load_gate(
                &local_high,
                &local_high.load_plans[0],
                &local_high.scenarios[0],
                Some("local-mock"),
                &BTreeMap::new(),
                None,
                false,
            )
            .unwrap_or_else(|e| panic!("loopback URL `{loopback_url}` must pass gate: {e}"));
        }

        // 6. External domain + high load + confirmed == true -> allowed
        check_non_loopback_high_load_gate(
            &ext_high_rps,
            &ext_high_rps.load_plans[0],
            &ext_high_rps.scenarios[0],
            Some("local-mock"),
            &BTreeMap::new(),
            None,
            true,
        )
        .expect("confirmed external high load must pass gate");

        // 7. Unresolved template BASE_URL + high load + unconfirmed -> conservatively blocked
        let templated = make_load_test_project(
            "${vars.DYNAMIC_HOST}",
            None,
            10,
            200,
            None,
            LoadProfileMode::FixedVu,
        );
        let err_tpl = check_non_loopback_high_load_gate(
            &templated,
            &templated.load_plans[0],
            &templated.scenarios[0],
            Some("local-mock"),
            &BTreeMap::new(),
            None,
            false,
        )
        .expect_err("unresolved template BASE_URL must be treated as non-loopback");
        assert_eq!(err_tpl.code, "desktop.load_confirm_required");
    }

    #[tokio::test]
    async fn real_worker_subprocess_executes_load_against_local_mock_streams_ticks_and_persists_report(
    ) {
        let _env_guard = CLI_ENV_LOCK.read().await;

        let secret_val = "load-vault-secret-998877";
        let (_tmp, runtime, manager, ws_id) = setup_runtime_and_workspace(|port| {
            make_load_test_project(
                &format!("http://127.0.0.1:{port}"),
                Some(secret_val),
                2,
                2,
                None,
                LoadProfileMode::FixedVu,
            )
        })
        .await;

        // Store the secret strictly in KeyringVault (never on disk project JSON).
        runtime
            .vault()
            .set_secret("env/local-mock", "LOAD_SECRET", secret_val)
            .expect("store vault secret");

        let (tx, mut rx) = mpsc::channel::<LoadStreamEvent>(128);
        let receipt = manager
            .start_load_run(
                LoadStartRequest {
                    workspace_id: ws_id.clone(),
                    plan_id: "plan-ping".to_string(),
                    env_slug: None,
                    confirm_non_loopback: false,
                    request_timeout_ms: Some(3_000),
                    extra_vars: BTreeMap::new(),
                },
                tx,
            )
            .await
            .expect("start isolated load worker");

        assert_eq!(receipt.workspace_id, ws_id);
        assert_eq!(receipt.plan_id, "plan-ping");
        assert_eq!(receipt.scenario_id, "scn-ping");

        let mut saw_started = false;
        let mut tick_count = 0usize;
        let mut completed_report: Option<LoadReportEnvelope> = None;
        let mut all_events_serialized = Vec::new();

        let drain_res = tokio::time::timeout(Duration::from_secs(20), async {
            while let Some(ev) = rx.recv().await {
                all_events_serialized.push(
                    serde_json::to_string(&ev).expect("serialize stream event"),
                );
                match ev {
                    LoadStreamEvent::Started { run_id, .. } => {
                        assert_eq!(run_id, receipt.run_id);
                        saw_started = true;
                    }
                    LoadStreamEvent::Tick { run_id, tick } => {
                        assert_eq!(run_id, receipt.run_id);
                        assert_eq!(tick.slice_id, receipt.slice_id);
                        tick_count += 1;
                    }
                    LoadStreamEvent::Completed { run_id, report, .. } => {
                        assert_eq!(run_id, receipt.run_id);
                        completed_report = Some(report);
                        break;
                    }
                    LoadStreamEvent::Failed { error, .. } => {
                        panic!("load worker failed unexpectedly: {error}");
                    }
                    LoadStreamEvent::Stopped { .. } => {
                        panic!("load worker stopped unexpectedly");
                    }
                }
            }
        })
        .await;
        assert!(drain_res.is_ok(), "timed out waiting for load run completion");

        assert!(saw_started, "expected LoadStreamEvent::Started");
        assert!(tick_count >= 1, "expected at least 1 LoadStreamEvent::Tick");

        let report = completed_report.expect("expected LoadStreamEvent::Completed");
        assert_eq!(report.format, LOAD_REPORT_FORMAT);
        assert_eq!(report.source, LoadReportSource::Desktop);
        assert!(
            report.summary.total_requests > 0,
            "expected total_requests > 0"
        );
        assert_eq!(
            report.summary.failed_requests, 0,
            "expected all requests to authenticate using restricted env secret (0 failures), got {:?}",
            report.summary.error_breakdown
        );
        assert!(
            report
                .hdr_histogram_b64
                .as_deref()
                .is_some_and(|s| !s.is_empty()),
            "expected non-empty hdr_histogram_b64"
        );

        // Verify persisted report in RuntimeDb.
        let listed = runtime
            .db()
            .list_load_reports(&ws_id, Some("plan-ping"), 10)
            .await
            .expect("list persisted reports");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].report_id, report.report_id);
        assert_eq!(listed[0].source, "desktop");

        let loaded = runtime
            .db()
            .get_load_report(&ws_id, &report.report_id)
            .await
            .expect("get persisted report");
        assert_eq!(loaded.report_id, report.report_id);
        assert_eq!(loaded.summary.total_requests, report.summary.total_requests);

        // Zero secret leakage across stream events and persisted report JSON.
        let report_json = serde_json::to_string(&loaded).expect("serialize persisted report");
        assert!(
            !report_json.contains(secret_val),
            "persisted load report leaked plaintext secret"
        );
        for ev_json in &all_events_serialized {
            assert!(
                !ev_json.contains(secret_val),
                "stream event leaked plaintext secret"
            );
        }

        // Wait briefly for cleanup guard drop if needed, then verify active_runs is empty.
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(manager.list_active_runs().is_empty());

        manager.shutdown_all().await;
        runtime.shutdown_all().await;
    }

    #[tokio::test]
    async fn stop_run_kills_long_running_worker_within_two_seconds_without_orphan() {
        let _env_guard = CLI_ENV_LOCK.read().await;

        let (_tmp, runtime, manager, ws_id) = setup_runtime_and_workspace(|port| {
            make_load_test_project(
                &format!("http://127.0.0.1:{port}"),
                None,
                30,
                2,
                None,
                LoadProfileMode::FixedVu,
            )
        })
        .await;

        let (tx, mut rx) = mpsc::channel::<LoadStreamEvent>(64);
        let receipt = manager
            .start_load_run(
                LoadStartRequest {
                    workspace_id: ws_id.clone(),
                    plan_id: "plan-ping".to_string(),
                    env_slug: None,
                    confirm_non_loopback: false,
                    request_timeout_ms: Some(3_000),
                    extra_vars: BTreeMap::new(),
                },
                tx,
            )
            .await
            .expect("start 30s load run");

        let child_pid = manager
            .active_run_pid(&receipt.run_id)
            .expect("active run must record subprocess PID");
        assert!(is_pid_alive(child_pid), "worker PID should be alive initially");
        assert_eq!(manager.list_active_runs().len(), 1);

        // Wait for Started event and let the worker run briefly.
        let first_ev = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("receive Started")
            .expect("channel open");
        assert!(matches!(first_ev, LoadStreamEvent::Started { .. }));
        tokio::time::sleep(Duration::from_millis(200)).await;

        // Invoke stop_run and verify prompt termination <= 2.5s and zero orphan process.
        let stop_started = Instant::now();
        let stopped = manager
            .stop_run(&receipt.run_id)
            .await
            .expect("stop_run succeeds");
        let elapsed = stop_started.elapsed();
        assert!(stopped, "stop_run should return true for active run");
        assert!(
            elapsed <= Duration::from_millis(2_500),
            "stop_run took too long: {elapsed:?}"
        );
        assert!(
            manager.list_active_runs().is_empty(),
            "active_runs must be empty after stop_run returns"
        );
        assert!(
            !is_pid_alive(child_pid),
            "worker subprocess PID {child_pid} must not remain alive after stop_run"
        );

        // Idempotent second stop_run returns Ok(false).
        assert!(!manager.stop_run(&receipt.run_id).await.expect("second stop"));

        // Verify Stopped terminal event arrived.
        let mut saw_stopped = false;
        while let Ok(Some(ev)) = tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
            if matches!(ev, LoadStreamEvent::Stopped { .. }) {
                saw_stopped = true;
                break;
            }
        }
        assert!(saw_stopped, "expected LoadStreamEvent::Stopped after stop_run");

        manager.shutdown_all().await;
        runtime.shutdown_all().await;
    }

    #[tokio::test]
    async fn shutdown_all_terminates_active_workers_and_blocks_new_runs() {
        let _env_guard = CLI_ENV_LOCK.read().await;

        let (_tmp, runtime, manager, ws_id) = setup_runtime_and_workspace(|port| {
            make_load_test_project(
                &format!("http://127.0.0.1:{port}"),
                None,
                30,
                2,
                None,
                LoadProfileMode::FixedVu,
            )
        })
        .await;

        let (tx, _rx) = mpsc::channel::<LoadStreamEvent>(64);
        let receipt = manager
            .start_load_run(
                LoadStartRequest {
                    workspace_id: ws_id.clone(),
                    plan_id: "plan-ping".to_string(),
                    env_slug: None,
                    confirm_non_loopback: false,
                    request_timeout_ms: Some(3_000),
                    extra_vars: BTreeMap::new(),
                },
                tx,
            )
            .await
            .expect("start load run before shutdown");

        let child_pid = manager
            .active_run_pid(&receipt.run_id)
            .expect("active run has PID");
        assert!(is_pid_alive(child_pid));

        manager.shutdown_all().await;
        assert!(manager.list_active_runs().is_empty());
        assert!(
            !is_pid_alive(child_pid),
            "worker PID {child_pid} must be terminated by shutdown_all"
        );

        // Subsequent start_load_run must be rejected with `desktop.runtime_shutdown`.
        let (tx2, _rx2) = mpsc::channel::<LoadStreamEvent>(8);
        let err = manager
            .start_load_run(
                LoadStartRequest {
                    workspace_id: ws_id,
                    plan_id: "plan-ping".to_string(),
                    env_slug: None,
                    confirm_non_loopback: false,
                    request_timeout_ms: None,
                    extra_vars: BTreeMap::new(),
                },
                tx2,
            )
            .await
            .expect_err("start_load_run after shutdown_all must fail");
        assert_eq!(err.code, "desktop.runtime_shutdown");
        assert!(err.message_en.is_ascii());

        runtime.shutdown_all().await;
    }

    #[tokio::test]
    async fn worker_secret_injection_scopes_to_target_env_and_referenced_datasources() {
        let tmp = TempDir::new().expect("tempdir");
        let vault = KeyringVault::encrypted_only(tmp.path().join("vault"));
        vault
            .set_secret("env/local-mock", "API_TOKEN", "env-secret-val-1")
            .expect("set env secret");
        vault
            .set_secret("env/other-env", "OTHER_TOKEN", "other-env-secret")
            .expect("set other env secret");
        vault
            .set_secret("load-demo", "used-db", "used-db-password")
            .expect("set used ds secret");
        vault
            .set_secret("load-demo", "unused-db", "unused-db-password")
            .expect("set unused ds secret");

        let mut project = make_load_test_project(
            "http://127.0.0.1:8787",
            None,
            2,
            2,
            None,
            LoadProfileMode::FixedVu,
        );
        project.environments[0].variables.push(EnvVariableSpec {
            key: "API_TOKEN".to_string(),
            default_value: None,
            is_secret: true,
            description: "Token".to_string(),
        });
        project.environments.push(EnvironmentSpec {
            slug: "other-env".to_string(),
            name: "Other Env".to_string(),
            scope: EnvironmentScope::Local,
            is_default: false,
            variables: vec![EnvVariableSpec {
                key: "OTHER_TOKEN".to_string(),
                default_value: None,
                is_secret: true,
                description: "Other".to_string(),
            }],
        });
        project.bank.datasources.push(simmock_protocol::DataSourceSpec {
            key: "ds_used".to_string(),
            name: "Used DB".to_string(),
            scope: EnvironmentScope::Local,
            managed_by_server: false,
            db_type: simmock_protocol::DataSourceType::Postgres,
            host: "127.0.0.1".to_string(),
            port: Some(5432),
            database_name: "app".to_string(),
            username: "simmock".to_string(),
            secret_ref: Some("keychain://simmock/load-demo/used-db".to_string()),
            is_enabled: true,
        });
        project.bank.datasources.push(simmock_protocol::DataSourceSpec {
            key: "ds_unused".to_string(),
            name: "Unused DB".to_string(),
            scope: EnvironmentScope::Local,
            managed_by_server: false,
            db_type: simmock_protocol::DataSourceType::Postgres,
            host: "127.0.0.1".to_string(),
            port: Some(5432),
            database_name: "other".to_string(),
            username: "simmock".to_string(),
            secret_ref: Some("keychain://simmock/load-demo/unused-db".to_string()),
            is_enabled: true,
        });
        project.bank.operations.push(simmock_protocol::BankOperationSpec {
            key: "op_seed".to_string(),
            name: "Seed".to_string(),
            op_type: simmock_protocol::BankOperationType::DbQuery,
            datasource_key: "ds_used".to_string(),
            sql_text: Some("SELECT 1".to_string()),
            redis_command: None,
            redis_args: None,
            timeout_ms: 1_000,
            max_rows: Some(10),
            is_write: false,
            capture_rules: Vec::new(),
        });
        project.scenarios[0].main_steps.push(ScenarioStepSpec {
            id: "step-bank".to_string(),
            kind: ScenarioStepKind::BankOp,
            api_key: None,
            operation_key: Some("op_seed".to_string()),
            override_body: None,
            var_name: None,
            value: None,
            delay_ms: None,
            extract: Vec::new(),
            assertions: Vec::new(),
        });

        let injection = collect_worker_secret_injection(
            &vault,
            &project,
            &project.scenarios[0],
            Some("local-mock"),
        )
        .await
        .expect("collect worker secret injection");

        assert_eq!(
            injection
                .env_vars
                .get("SIMMOCK_SECRET_ENV_LOCAL_MOCK_API_TOKEN")
                .map(String::as_str),
            Some("env-secret-val-1")
        );
        assert_eq!(
            injection
                .env_vars
                .get("SIMMOCK_SECRET_API_TOKEN")
                .map(String::as_str),
            Some("env-secret-val-1")
        );
        assert_eq!(
            injection
                .env_vars
                .get("SIMMOCK_SECRET_KEYCHAIN_SIMMOCK_LOAD_DEMO_USED_DB")
                .map(String::as_str),
            Some("used-db-password")
        );
        assert!(
            !injection
                .env_vars
                .values()
                .any(|v| v == "other-env-secret" || v == "unused-db-password"),
            "unrelated environment or datasource secrets must not be injected"
        );
        assert_eq!(
            detect_main_bank_ops(&project.scenarios[0], &project),
            vec!["op_seed".to_string()]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn handshake_failure_returns_bilingual_error_and_reaps_child() {
        use std::os::unix::fs::PermissionsExt;

        let _env_guard = CLI_ENV_LOCK.write().await;

        let (_tmp, runtime, manager, ws_id) = setup_runtime_and_workspace(|port| {
            make_load_test_project(
                &format!("http://127.0.0.1:{port}"),
                None,
                2,
                1,
                None,
                LoadProfileMode::FixedVu,
            )
        })
        .await;

        let bad_cli_dir = TempDir::new().expect("tempdir");
        let bad_cli = bad_cli_dir.path().join("simmock-cli");
        fs::write(&bad_cli, b"#!/bin/sh\necho 'not-valid-ndjson'\necho 'Authorization: Bearer topsecret' >&2\nexit 1\n")
            .expect("write bad cli script");
        fs::set_permissions(&bad_cli, fs::Permissions::from_mode(0o755)).expect("chmod bad cli");

        let err = {
            let _override = EnvVarGuard::set("SIMMOCK_CLI_PATH", bad_cli.as_os_str());
            let (tx, _rx) = mpsc::channel::<LoadStreamEvent>(8);
            manager
                .start_load_run(
                    LoadStartRequest {
                        workspace_id: ws_id,
                        plan_id: "plan-ping".to_string(),
                        env_slug: None,
                        confirm_non_loopback: false,
                        request_timeout_ms: None,
                        extra_vars: BTreeMap::new(),
                    },
                    tx,
                )
                .await
                .expect_err("bad handshake must fail")
        };

        assert_eq!(err.code, "desktop.load_worker_handshake_failed");
        assert!(err.message_en.is_ascii());
        let details = err.details.as_deref().unwrap_or_default();
        assert!(!details.contains("topsecret"), "stderr details leaked secret: {details}");
        assert!(manager.list_active_runs().is_empty());

        manager.shutdown_all().await;
        runtime.shutdown_all().await;
    }

    #[test]
    fn non_loopback_gate_blocks_secret_base_url_with_local_mock_and_detects_nested_api_step_mutations(
    ) {
        // 1. Secret environment BASE_URL MUST NOT fall back to local_mock_port (127.0.0.1).
        let mut secret_env_proj = make_load_test_project(
            "http://127.0.0.1:8787",
            None,
            10,
            200,
            Some(2_000),
            LoadProfileMode::ConstantRps,
        );
        secret_env_proj.environments[0].variables = vec![EnvVariableSpec {
            key: "BASE_URL".to_string(),
            default_value: None,
            is_secret: true,
            description: "External secret base URL".to_string(),
        }];
        let err_secret_env = check_non_loopback_high_load_gate(
            &secret_env_proj,
            &secret_env_proj.load_plans[0],
            &secret_env_proj.scenarios[0],
            Some("local-mock"),
            &BTreeMap::new(),
            Some(8787),
            false,
        )
        .expect_err("secret BASE_URL must not fall back to local_mock_port");
        assert_eq!(err_secret_env.code, "desktop.load_confirm_required");

        // 2. Secret global bank BASE_URL MUST NOT fall back to local_mock_port either.
        let mut secret_bank_proj = make_load_test_project(
            "http://127.0.0.1:8787",
            None,
            10,
            200,
            Some(2_000),
            LoadProfileMode::ConstantRps,
        );
        secret_bank_proj.environments[0].variables.clear();
        secret_bank_proj
            .bank
            .variables
            .push(simmock_protocol::BankVariableSpec {
                key: "BASE_URL".to_string(),
                name: "BASE_URL".to_string(),
                scope: BankVariableScope::Global,
                api_key: None,
                value: None,
                is_secret: true,
                source: "manual".to_string(),
            });
        let err_secret_bank = check_non_loopback_high_load_gate(
            &secret_bank_proj,
            &secret_bank_proj.load_plans[0],
            &secret_bank_proj.scenarios[0],
            Some("local-mock"),
            &BTreeMap::new(),
            Some(8787),
            false,
        )
        .expect_err("secret global bank BASE_URL must not fall back to local_mock_port");
        assert_eq!(err_secret_bank.code, "desktop.load_confirm_required");

        // 3. `api.pre_steps` SetVar overwriting BASE_URL to an external host is detected.
        let mut pre_setvar_proj = make_load_test_project(
            "http://127.0.0.1:8787",
            None,
            10,
            200,
            None,
            LoadProfileMode::FixedVu,
        );
        pre_setvar_proj.apis[0].pre_steps.push(ScenarioStepSpec {
            id: "pre-set-url".to_string(),
            kind: ScenarioStepKind::SetVar,
            api_key: None,
            operation_key: None,
            override_body: None,
            var_name: Some("BASE_URL".to_string()),
            value: Some(json!("https://prod.example.com")),
            delay_ms: None,
            extract: Vec::new(),
            assertions: Vec::new(),
        });
        let err_pre_setvar = check_non_loopback_high_load_gate(
            &pre_setvar_proj,
            &pre_setvar_proj.load_plans[0],
            &pre_setvar_proj.scenarios[0],
            Some("local-mock"),
            &BTreeMap::new(),
            Some(8787),
            false,
        )
        .expect_err("api.pre_steps SetVar mutating BASE_URL must be blocked");
        assert_eq!(err_pre_setvar.code, "desktop.load_confirm_required");
        assert!(err_pre_setvar.message_en.contains("prod.example.com"));

        // 4. `api.pre_steps` extract rule writing BASE_URL is detected.
        let mut pre_extract_proj = make_load_test_project(
            "http://127.0.0.1:8787",
            None,
            10,
            200,
            None,
            LoadProfileMode::FixedVu,
        );
        pre_extract_proj.apis[0].pre_steps.push(ScenarioStepSpec {
            id: "pre-extract".to_string(),
            kind: ScenarioStepKind::SetVar,
            api_key: None,
            operation_key: None,
            override_body: None,
            var_name: Some("TMP".to_string()),
            value: Some(json!("ok")),
            delay_ms: None,
            extract: vec![simmock_protocol::ExtractRuleSpec {
                var: "base_url".to_string(),
                source: "jsonpath".to_string(),
                expr: "$.endpoint".to_string(),
            }],
            assertions: Vec::new(),
        });
        let err_pre_extract = check_non_loopback_high_load_gate(
            &pre_extract_proj,
            &pre_extract_proj.load_plans[0],
            &pre_extract_proj.scenarios[0],
            Some("local-mock"),
            &BTreeMap::new(),
            Some(8787),
            false,
        )
        .expect_err("api.pre_steps extract mutating BASE_URL must be blocked");
        assert_eq!(err_pre_extract.code, "desktop.load_confirm_required");

        // 5. `api.post_steps` BankOp capture_rules writing BASE_URL is detected.
        let mut post_bank_proj = make_load_test_project(
            "http://127.0.0.1:8787",
            None,
            10,
            200,
            None,
            LoadProfileMode::FixedVu,
        );
        post_bank_proj
            .bank
            .operations
            .push(simmock_protocol::BankOperationSpec {
                key: "op_fetch_endpoint".to_string(),
                name: "Fetch Endpoint".to_string(),
                op_type: simmock_protocol::BankOperationType::DbQuery,
                datasource_key: "ds_local".to_string(),
                sql_text: Some("SELECT endpoint FROM targets LIMIT 1".to_string()),
                redis_command: None,
                redis_args: None,
                timeout_ms: 1_000,
                max_rows: Some(1),
                is_write: false,
                capture_rules: vec![simmock_protocol::CaptureRuleSpec {
                    var: "BASE_URL".to_string(),
                    path: "$.rows[0].endpoint".to_string(),
                }],
            });
        post_bank_proj.apis[0].post_steps.push(ScenarioStepSpec {
            id: "post-bank-capture".to_string(),
            kind: ScenarioStepKind::BankOp,
            api_key: None,
            operation_key: Some("op_fetch_endpoint".to_string()),
            override_body: None,
            var_name: None,
            value: None,
            delay_ms: None,
            extract: Vec::new(),
            assertions: Vec::new(),
        });
        let err_post_bank = check_non_loopback_high_load_gate(
            &post_bank_proj,
            &post_bank_proj.load_plans[0],
            &post_bank_proj.scenarios[0],
            Some("local-mock"),
            &BTreeMap::new(),
            Some(8787),
            false,
        )
        .expect_err("api.post_steps BankOp capture_rules writing BASE_URL must be blocked");
        assert_eq!(err_post_bank.code, "desktop.load_confirm_required");
    }

    #[tokio::test]
    async fn secret_scrubbing_sorts_longest_first_and_strips_secret_var_and_object_keys() {
        let tmp = TempDir::new().expect("tempdir");
        let vault = KeyringVault::encrypted_only(tmp.path().join("vault"));
        vault
            .set_secret("env/local-mock", "SHORT_TOK", "tok")
            .expect("set short secret");
        vault
            .set_secret("env/local-mock", "LONG_TOK", "tok_prod_secret")
            .expect("set long secret");

        let mut project = make_load_test_project(
            "http://127.0.0.1:8787",
            None,
            2,
            1,
            None,
            LoadProfileMode::FixedVu,
        );
        project.environments[0].variables.push(EnvVariableSpec {
            key: "SHORT_TOK".to_string(),
            default_value: None,
            is_secret: true,
            description: "Short".to_string(),
        });
        project.environments[0].variables.push(EnvVariableSpec {
            key: "LONG_TOK".to_string(),
            default_value: None,
            is_secret: true,
            description: "Long".to_string(),
        });

        let injection = collect_worker_secret_injection(
            &vault,
            &project,
            &project.scenarios[0],
            Some("local-mock"),
        )
        .await
        .expect("collect secrets");

        assert_eq!(
            injection.secret_values,
            vec!["tok_prod_secret".to_string(), "tok".to_string()]
        );

        let raw = "upstream rejected tok_prod_secret and tok";
        let scrubbed = scrub_explicit_secrets(raw, &injection.secret_values);
        assert_eq!(scrubbed, "upstream rejected [REDACTED] and [REDACTED]");
        assert!(!scrubbed.contains("_prod_secret"));
        assert!(!scrubbed.contains("tok"));

        // Direct call with unsorted slice also scrubs longest-first without substring residue.
        let unsorted = vec!["tok".to_string(), "tok_prod_secret".to_string()];
        let scrubbed_unsorted = scrub_explicit_secrets(raw, &unsorted);
        assert_eq!(
            scrubbed_unsorted,
            "upstream rejected [REDACTED] and [REDACTED]"
        );

        // `strip_secret_vars` drops top-level secret-bearing keys and nested object keys.
        let mut vars = BTreeMap::new();
        vars.insert("safe_key".to_string(), json!("safe_value"));
        vars.insert("header_tok_prod_secret".to_string(), json!("innocent"));
        vars.insert(
            "nested_obj".to_string(),
            json!({ "key_with_tok_prod_secret": 123 }),
        );
        let stripped = strip_secret_vars(&vars, &HashSet::new(), &injection.secret_values);
        assert_eq!(stripped.len(), 1);
        assert_eq!(stripped.get("safe_key"), Some(&json!("safe_value")));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shutdown_all_interrupts_in_flight_handshake_and_waits_for_child_reap() {
        use std::os::unix::fs::PermissionsExt;

        let _env_guard = CLI_ENV_LOCK.write().await;

        let (_tmp, runtime, manager, ws_id) = setup_runtime_and_workspace(|port| {
            make_load_test_project(
                &format!("http://127.0.0.1:{port}"),
                None,
                10,
                1,
                None,
                LoadProfileMode::FixedVu,
            )
        })
        .await;

        let hang_dir = TempDir::new().expect("tempdir");
        let pid_file = hang_dir.path().join("worker.pid");
        let hang_cli = hang_dir.path().join("simmock-cli");
        let script = format!(
            "#!/bin/sh\necho $$ > \"{}\"\nexec sleep 30\n",
            pid_file.display()
        );
        fs::write(&hang_cli, script.as_bytes()).expect("write hanging cli script");
        fs::set_permissions(&hang_cli, fs::Permissions::from_mode(0o755))
            .expect("chmod hanging cli");

        let _override = EnvVarGuard::set("SIMMOCK_CLI_PATH", hang_cli.as_os_str());

        let manager_for_start = manager.clone();
        let ws_id_for_start = ws_id.clone();
        let start_handle = tokio::spawn(async move {
            let (tx, _rx) = mpsc::channel::<LoadStreamEvent>(8);
            manager_for_start
                .start_load_run(
                    LoadStartRequest {
                        workspace_id: ws_id_for_start,
                        plan_id: "plan-ping".to_string(),
                        env_slug: None,
                        confirm_non_loopback: false,
                        request_timeout_ms: None,
                        extra_vars: BTreeMap::new(),
                    },
                    tx,
                )
                .await
        });

        // Wait until the hanging child process has started and written its PID (inside Ready handshake).
        let child_pid = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let Ok(raw) = fs::read_to_string(&pid_file) {
                    if let Ok(pid) = raw.trim().parse::<u32>() {
                        return pid;
                    }
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("hanging worker wrote its PID");
        assert!(is_pid_alive(child_pid), "hanging worker should be alive during handshake");

        // Trigger concurrent shutdown_all(): must interrupt the 5s handshake immediately and reap child.
        let shutdown_started = Instant::now();
        manager.shutdown_all().await;
        let shutdown_elapsed = shutdown_started.elapsed();
        assert!(
            shutdown_elapsed < Duration::from_secs(2),
            "shutdown_all should interrupt handshake immediately instead of waiting 5s: {shutdown_elapsed:?}"
        );
        assert!(
            !is_pid_alive(child_pid),
            "in-flight worker PID {child_pid} must be reaped before shutdown_all returns"
        );
        assert!(manager.list_active_runs().is_empty());

        let start_err = start_handle
            .await
            .expect("join start_load_run task")
            .expect_err("interrupted start_load_run must return runtime_shutdown");
        assert_eq!(start_err.code, "desktop.runtime_shutdown");

        runtime.shutdown_all().await;
    }

    #[tokio::test]
    async fn explicit_missing_env_slug_returns_not_found() {
        let _env_guard = CLI_ENV_LOCK.read().await;

        let (_tmp, runtime, manager, ws_id) = setup_runtime_and_workspace(|port| {
            make_load_test_project(
                &format!("http://127.0.0.1:{port}"),
                None,
                2,
                1,
                None,
                LoadProfileMode::FixedVu,
            )
        })
        .await;

        let (tx, _rx) = mpsc::channel::<LoadStreamEvent>(8);
        let err = manager
            .start_load_run(
                LoadStartRequest {
                    workspace_id: ws_id,
                    plan_id: "plan-ping".to_string(),
                    env_slug: Some("missing-env-slug".to_string()),
                    confirm_non_loopback: false,
                    request_timeout_ms: None,
                    extra_vars: BTreeMap::new(),
                },
                tx,
            )
            .await
            .expect_err("missing explicit env_slug must return not_found");
        assert_eq!(err.code, "desktop.not_found");
        assert!(err.message_en.is_ascii());
        assert!(err.message_en.contains("missing-env-slug"));

        manager.shutdown_all().await;
        runtime.shutdown_all().await;
    }

    #[tokio::test]
    async fn stop_run_returns_within_two_seconds_even_with_slow_teardown_steps() {
        let _env_guard = CLI_ENV_LOCK.read().await;

        let (_tmp, runtime, manager, ws_id) = setup_runtime_and_workspace(|port| {
            let mut project = make_load_test_project(
                &format!("http://127.0.0.1:{port}"),
                None,
                30,
                2,
                None,
                LoadProfileMode::FixedVu,
            );
            project.scenarios[0].teardown_steps.push(ScenarioStepSpec {
                id: "slow-teardown-delay".to_string(),
                kind: ScenarioStepKind::Delay,
                api_key: None,
                operation_key: None,
                override_body: None,
                var_name: None,
                value: None,
                delay_ms: Some(1_800),
                extract: Vec::new(),
                assertions: Vec::new(),
            });
            project
        })
        .await;

        let (tx, mut rx) = mpsc::channel::<LoadStreamEvent>(64);
        let receipt = manager
            .start_load_run(
                LoadStartRequest {
                    workspace_id: ws_id,
                    plan_id: "plan-ping".to_string(),
                    env_slug: None,
                    confirm_non_loopback: false,
                    request_timeout_ms: Some(3_000),
                    extra_vars: BTreeMap::new(),
                },
                tx,
            )
            .await
            .expect("start load run with slow teardown");

        let child_pid = manager
            .active_run_pid(&receipt.run_id)
            .expect("active run has PID");
        let first_ev = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("receive Started")
            .expect("channel open");
        assert!(matches!(first_ev, LoadStreamEvent::Started { .. }));
        tokio::time::sleep(Duration::from_millis(150)).await;

        // `stop_run` must return immediately once the child is reaped, not blocked by the 1.8s teardown.
        let stop_started = Instant::now();
        let stopped = manager
            .stop_run(&receipt.run_id)
            .await
            .expect("stop_run succeeds");
        let stop_elapsed = stop_started.elapsed();
        assert!(stopped);
        assert!(
            stop_elapsed < Duration::from_millis(1_600),
            "stop_run must not block on 1.8s teardown_steps: {stop_elapsed:?}"
        );
        assert!(manager.list_active_runs().is_empty());
        assert!(!is_pid_alive(child_pid));

        // `shutdown_all` awaits full teardown completion cleanly.
        manager.shutdown_all().await;
        let mut saw_stopped = false;
        while let Ok(Some(ev)) = tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
            if matches!(ev, LoadStreamEvent::Stopped { .. }) {
                saw_stopped = true;
                break;
            }
        }
        assert!(saw_stopped, "expected Stopped event after teardown completed");

        runtime.shutdown_all().await;
    }
}

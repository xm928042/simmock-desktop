//! Shared strongly-typed DTOs, settings validation, domain matching, and redaction helpers
//! for the desktop HTTP/HTTPS traffic capture subsystem.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use url::Url;

use crate::error::DesktopHostError;

/// Default local listen port for the independent traffic capture proxy.
pub const DEFAULT_CAPTURE_PORT: u16 = 8888;
/// Default local bind address (loopback only for safety).
pub const DEFAULT_CAPTURE_BIND_HOST: &str = "127.0.0.1";
/// Default maximum entries kept in the frontend hot window.
pub const DEFAULT_MEMORY_WINDOW_LIMIT: usize = 2_000;
/// Default maximum entries retained in private SQLite WAL storage.
pub const DEFAULT_SQLITE_MAX_ENTRIES: usize = 10_000;
/// Default maximum bytes sampled per request/response body preview.
pub const DEFAULT_BODY_PREVIEW_MAX_BYTES: usize = 2 * 1024 * 1024;
/// Default maximum body bytes buffered when suspended by a breakpoint.
pub const DEFAULT_BREAKPOINT_MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
/// Default timeout in seconds before a suspended breakpoint auto-skips upstream/client.
pub const DEFAULT_BREAKPOINT_TIMEOUT_SECS: u64 = 120;
/// Default OS proxy bypass domains to avoid interfering with local services.
pub const DEFAULT_BYPASS_DOMAINS: [&str; 4] = ["localhost", "127.0.0.1", "::1", "*.local"];

/// Sensitive HTTP headers redacted by default on export / Mock / cURL generation.
pub const SENSITIVE_HEADER_NAMES: [&str; 6] = [
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "x-auth-token",
];

/// Placeholder value replacing redacted sensitive headers.
pub const REDACTED_VALUE: &str = "<REDACTED>";

fn default_true() -> bool {
    true
}

/// HTTPS interception strategy for CONNECT tunnels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HttpsDecryptMode {
    /// Decrypt all HTTPS hosts except those matching `decrypt_blacklist`.
    #[default]
    All,
    /// Decrypt only HTTPS hosts matching `decrypt_whitelist`.
    Whitelist,
    /// Never decrypt HTTPS; forward all CONNECT tunnels transparently.
    HttpOnly,
}

/// Strategy for chaining outbound captured traffic through an upstream proxy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpstreamProxyMode {
    /// Connect directly to destination servers.
    Direct,
    /// Automatically chain through the pre-existing OS proxy detected before takeover.
    #[default]
    AutoFollowOriginal,
    /// Forward through an explicitly configured upstream HTTP proxy URL.
    Manual,
}

/// Read-only trust state of the local SimMock root CA in the OS certificate store.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CaTrustState {
    #[default]
    NotExported,
    Untrusted,
    Trusted,
    Unknown,
}

/// TLS capture disposition for an individual captured entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TlsCaptureState {
    #[default]
    PlainHttp,
    MitmDecrypted,
    BypassTunnel,
    TlsFailed,
}

/// Network throttling preset applied by the proxy during forwarding.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThrottleProfile {
    #[default]
    Off,
    Fast4g,
    Regular3g,
    Slow3g,
    HighLatency,
    Custom,
}

/// Returns `(latency_ms, download_kbps, upload_kbps)` derived from preset or custom fields.
#[must_use]
pub fn effective_throttle_params(settings: &CaptureSettings) -> (u64, u64, u64) {
    match settings.throttle_profile {
        ThrottleProfile::Off => (0, 0, 0),
        ThrottleProfile::Fast4g => (40, 4096, 1536),
        ThrottleProfile::Regular3g => (120, 750, 250),
        ThrottleProfile::Slow3g => (300, 250, 100),
        ThrottleProfile::HighLatency => (600, 0, 0),
        ThrottleProfile::Custom => (
            settings.throttle_latency_ms.min(10_000),
            settings.throttle_download_kbps,
            settings.throttle_upload_kbps,
        ),
    }
}

/// Scope deciding whether breakpoints intercept all traffic or only configured rules.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BreakpointScope {
    /// Intercept every request/response matching the active direction toggles (default).
    #[default]
    All,
    /// Intercept only requests/responses matching an enabled rule in `capture_breakpoints`.
    RulesOnly,
}

/// Interception stage for declarative breakpoints.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InterceptPhase {
    Request,
    Response,
}

/// Persisted capture proxy configuration (single source of truth across popover and SettingsModal).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct CaptureSettings {
    pub port: u16,
    pub bind_host: String,
    pub auto_system_proxy: bool,
    pub capture_loopback: bool,
    pub upstream_proxy_mode: UpstreamProxyMode,
    pub manual_upstream_proxy: Option<String>,
    pub https_decrypt_mode: HttpsDecryptMode,
    pub decrypt_whitelist: Vec<String>,
    pub decrypt_blacklist: Vec<String>,
    pub bypass_domains: Vec<String>,
    pub allow_insecure_upstream: bool,
    #[serde(default = "default_true")]
    pub auto_bypass_https_when_ca_untrusted: bool,
    pub breakpoint_timeout_secs: u64,
    pub breakpoint_max_body_bytes: usize,
    pub replay_skip_breakpoints: bool,
    #[serde(default)]
    pub breakpoint_scope: BreakpointScope,
    #[serde(default)]
    pub breakpoint_skip_static_assets: bool,
    pub memory_window_limit: usize,
    pub sqlite_max_entries: usize,
    pub body_preview_max_bytes: usize,
    pub clear_on_exit: bool,
    pub redact_sensitive_on_export: bool,
    #[serde(default)]
    pub throttle_profile: ThrottleProfile,
    #[serde(default)]
    pub throttle_latency_ms: u64,
    #[serde(default)]
    pub throttle_download_kbps: u64,
    #[serde(default)]
    pub throttle_upload_kbps: u64,
    #[serde(default)]
    pub hidden_hosts: Vec<String>,
}

impl Default for CaptureSettings {
    fn default() -> Self {
        Self {
            port: DEFAULT_CAPTURE_PORT,
            bind_host: DEFAULT_CAPTURE_BIND_HOST.to_string(),
            auto_system_proxy: false,
            capture_loopback: false,
            upstream_proxy_mode: UpstreamProxyMode::AutoFollowOriginal,
            manual_upstream_proxy: None,
            https_decrypt_mode: HttpsDecryptMode::All,
            decrypt_whitelist: Vec::new(),
            decrypt_blacklist: Vec::new(),
            bypass_domains: DEFAULT_BYPASS_DOMAINS.iter().map(|s| (*s).to_string()).collect(),
            allow_insecure_upstream: false,
            auto_bypass_https_when_ca_untrusted: true,
            breakpoint_timeout_secs: DEFAULT_BREAKPOINT_TIMEOUT_SECS,
            breakpoint_max_body_bytes: DEFAULT_BREAKPOINT_MAX_BODY_BYTES,
            replay_skip_breakpoints: true,
            breakpoint_scope: BreakpointScope::All,
            breakpoint_skip_static_assets: false,
            memory_window_limit: DEFAULT_MEMORY_WINDOW_LIMIT,
            sqlite_max_entries: DEFAULT_SQLITE_MAX_ENTRIES,
            body_preview_max_bytes: DEFAULT_BODY_PREVIEW_MAX_BYTES,
            clear_on_exit: false,
            redact_sensitive_on_export: true,
            throttle_profile: ThrottleProfile::Off,
            throttle_latency_ms: 0,
            throttle_download_kbps: 0,
            throttle_upload_kbps: 0,
            hidden_hosts: Vec::new(),
        }
    }
}

impl CaptureSettings {
    /// Validates numeric bounds, port safety, and manual upstream proxy URL syntax.
    pub fn validate(&self) -> Result<(), DesktopHostError> {
        if self.port < 1024 {
            return Err(DesktopHostError::new(
                "capture.invalid_port",
                format!("抓包监听端口必须在 1024–65535 之间，当前值：{}", self.port),
                format!("Capture proxy port must be between 1024 and 65535, got {}", self.port),
            ));
        }

        let bind_trimmed = self.bind_host.trim();
        if bind_trimmed.is_empty() {
            return Err(DesktopHostError::new(
                "capture.invalid_bind_host",
                "抓包监听地址不能为空",
                "Capture bind host must not be empty",
            ));
        }

        if !(15..=600).contains(&self.breakpoint_timeout_secs) {
            return Err(DesktopHostError::new(
                "capture.invalid_timeout",
                "断点挂起超时时间必须在 15–600 秒之间",
                "Breakpoint timeout must be between 15 and 600 seconds",
            ));
        }

        if !(64 * 1024..=16 * 1024 * 1024).contains(&self.breakpoint_max_body_bytes) {
            return Err(DesktopHostError::new(
                "capture.invalid_buffer_limit",
                "断点单 Body 最大缓冲必须在 64 KB–16 MB 之间",
                "Breakpoint max body buffer must be between 64 KB and 16 MB",
            ));
        }

        if !(100..=20_000).contains(&self.memory_window_limit) {
            return Err(DesktopHostError::new(
                "capture.invalid_window_limit",
                "内存热窗条数上限必须在 100–20000 之间",
                "Memory window limit must be between 100 and 20000",
            ));
        }

        if !(500..=200_000).contains(&self.sqlite_max_entries) {
            return Err(DesktopHostError::new(
                "capture.invalid_sqlite_limit",
                "SQLite 保留条数上限必须在 500–200000 之间",
                "SQLite retention limit must be between 500 and 200000",
            ));
        }

        if !(64 * 1024..=16 * 1024 * 1024).contains(&self.body_preview_max_bytes) {
            return Err(DesktopHostError::new(
                "capture.invalid_preview_limit",
                "单条 Body 预览上限必须在 64 KB–16 MB 之间",
                "Body preview limit must be between 64 KB and 16 MB",
            ));
        }

        if self.upstream_proxy_mode == UpstreamProxyMode::Manual {
            let raw = self.manual_upstream_proxy.as_deref().unwrap_or("").trim();
            if raw.is_empty() {
                return Err(DesktopHostError::new(
                    "capture.invalid_upstream_proxy",
                    "手动上游代理模式必须填写有效的 HTTP 代理地址",
                    "Manual upstream proxy mode requires a valid HTTP proxy URL",
                ));
            }
            let parsed = Url::parse(raw).map_err(|err| {
                DesktopHostError::new(
                    "capture.invalid_upstream_proxy",
                    format!("上游代理地址格式无效：{err}"),
                    format!("Invalid upstream proxy URL: {err}"),
                )
            })?;
            if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
                return Err(DesktopHostError::new(
                    "capture.invalid_upstream_proxy",
                    "上游代理地址仅支持带主机名的 http:// 或 https:// URL",
                    "Upstream proxy URL must use http:// or https:// with a valid host",
                ));
            }
            if !parsed.username().is_empty() || parsed.password().is_some() {
                return Err(DesktopHostError::new(
                    "capture.upstream_secret_in_url",
                    "上游代理地址禁止直接嵌入账号密码，请使用系统钥匙串保存凭据",
                    "Do not embed credentials directly in the upstream proxy URL; store them in the OS keychain",
                ));
            }
        }

        Ok(())
    }
}

/// Live status snapshot emitted to the frontend StatusBar, ActivityRail, tray, and menus.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CaptureStatus {
    pub running: bool,
    pub port: u16,
    pub bind_host: String,
    pub recording_paused: bool,
    pub system_proxy_enabled: bool,
    pub active_upstream_proxy: Option<String>,
    pub breakpoints_enabled: bool,
    pub intercept_request_enabled: bool,
    pub intercept_response_enabled: bool,
    pub breakpoint_scope: BreakpointScope,
    pub pending_intercept_count: usize,
    pub stale_proxy_snapshot: Option<SysProxySnapshot>,
    pub total_captured: u64,
    pub dropped_samples: u64,
    pub ca_trust_state: CaTrustState,
    pub https_mitm_active: bool,
    pub sys_proxy_override_interface: Option<String>,
}

/// Five-segment request timing breakdown (milliseconds).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CaptureTiming {
    pub dns_ms: f64,
    pub tcp_ms: f64,
    pub tls_ms: f64,
    pub ttfb_ms: f64,
    pub download_ms: f64,
    pub total_ms: f64,
}

/// Lightweight summary row pushed in throttled IPC batches (`capture://entry-batch`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CaptureEntrySummary {
    pub id: String,
    pub seq_no: i64,
    pub scheme: String,
    pub host: String,
    pub port: u16,
    pub method: String,
    pub path: String,
    pub query_string: String,
    pub status_code: Option<u16>,
    pub content_type: String,
    pub resource_type: String,
    pub tls_state: TlsCaptureState,
    pub is_replay: bool,
    pub intercepted_phase: Option<InterceptPhase>,
    pub error_code: Option<String>,
    pub request_size: u64,
    pub response_size: u64,
    pub duration_ms: f64,
    pub started_at_ms: i64,
    pub req_truncated: bool,
    pub resp_truncated: bool,
    pub is_binary: bool,
    #[serde(default)]
    pub matched_rule: Option<String>,
    #[serde(default)]
    pub ws_frame_count: usize,
}

/// Decoded RFC 6455 WebSocket frame recorded passively for inspection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CapturedWsFrame {
    pub seq: u64,
    pub direction: String,
    pub opcode: String,
    pub payload_preview: String,
    pub size_bytes: usize,
    pub is_base64: bool,
    pub truncated: bool,
    pub timestamp_ms: i64,
}

/// Full captured entry detail loaded lazily when a row is selected in the inspector.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CaptureEntryDetail {
    pub summary: CaptureEntrySummary,
    pub reason: String,
    pub protocol: String,
    pub client_addr: String,
    pub remote_ip: String,
    pub upstream_proxy_used: Option<String>,
    pub timing: CaptureTiming,
    pub request_headers: BTreeMap<String, String>,
    pub response_headers: BTreeMap<String, String>,
    pub request_body_preview: String,
    pub response_body_preview: String,
    pub request_body_is_base64: bool,
    pub response_body_is_base64: bool,
    pub error_message: Option<String>,
    #[serde(default)]
    pub ws_frames: Vec<CapturedWsFrame>,
}

/// Persistence record bundling detail and raw sampled preview blobs for SQLite WAL writes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CaptureEntryRecord {
    pub detail: CaptureEntryDetail,
    pub request_body_blob: Vec<u8>,
    pub response_body_blob: Vec<u8>,
}

/// Multi-dimensional filter criteria for listing captured entries from SQLite.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct CaptureListFilter {
    pub keyword: Option<String>,
    pub is_regex: bool,
    pub search_body: bool,
    pub protocols: Vec<String>,
    pub resource_types: Vec<String>,
    pub methods: Vec<String>,
    pub status_groups: Vec<String>,
    pub host_focus: Option<String>,
    pub only_replayed: bool,
    pub only_intercepted: bool,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
}

/// Declarative pure-Rust breakpoint rule (zero JS sandbox).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CaptureBreakpointRule {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub url_pattern: String,
    pub is_regex: bool,
    #[serde(default)]
    pub methods: Vec<String>,
    pub break_request: bool,
    pub break_response: bool,
    #[serde(default)]
    pub status_filter: Option<String>,
    #[serde(default)]
    pub sort_order: i32,
}

/// Live pending intercepted request or response suspended waiting for user resolution.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingIntercept {
    pub intercept_id: String,
    pub entry_id: String,
    pub rule_id: String,
    pub rule_name: String,
    pub phase: InterceptPhase,
    pub method: String,
    pub url: String,
    pub status_code: Option<u16>,
    pub reason: String,
    pub headers: BTreeMap<String, String>,
    pub body_text: String,
    pub is_binary: bool,
    pub created_at_ms: i64,
    pub timeout_secs: u64,
}

/// User action for resolving a suspended breakpoint item.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InterceptAction {
    /// Apply edited fields and continue forwarding to upstream or client.
    Execute,
    /// Resume forwarding with original unmodified bytes.
    Skip,
    /// Skip upstream completely and return a synthetic response to the client (request phase only).
    MockReply,
    /// Terminate the connection immediately without forwarding.
    Abort,
}

/// Resolution payload submitted by the breakpoint editor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InterceptResolution {
    pub action: InterceptAction,
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub status_code: Option<u16>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub headers: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub body_text: Option<String>,
    #[serde(default)]
    pub body_is_base64: bool,
}

/// Persisted snapshot of the original OS system proxy configuration prior to takeover.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SysProxySnapshot {
    pub id: String,
    pub platform: String,
    pub service_or_scope: String,
    pub original_state_json: String,
    pub captured_port: u16,
    pub upstream_proxy_url: Option<String>,
    pub active: bool,
    pub created_at_utc: String,
}

/// Public metadata for the local ECDSA P-256 MITM root CA (never contains private key material).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CaInfo {
    pub subject: String,
    pub fingerprint_sha256: String,
    pub not_before_utc: String,
    pub not_after_utc: String,
    pub cert_path: String,
    pub exported: bool,
    pub trust_state: CaTrustState,
    #[serde(default)]
    pub spki_sha256_base64: String,
}

/// LAN discovery info returned for mobile QR capture setup.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CaptureLanInfo {
    pub lan_ips: Vec<String>,
    pub port: u16,
    pub bind_host: String,
    pub lan_enabled: bool,
    pub cert_page_url: String,
    pub cert_download_url: String,
}

/// Non-blocking automatic rewrite rule category.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RewriteRuleKind {
    MapLocalMock,
    MapLocalFile,
    MapRemote,
    Rewrite,
}

/// Single declarative rewrite transformation action.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RewriteAction {
    SetRequestHeader { key: String, value: String },
    RemoveRequestHeader { key: String },
    SetQueryParam { key: String, value: String },
    RemoveQueryParam { key: String },
    SetResponseHeader { key: String, value: String },
    RemoveResponseHeader { key: String },
    ReplaceRequestBody { search: String, replacement: String, is_regex: bool },
    ReplaceResponseBody { search: String, replacement: String, is_regex: bool },
    SetResponseStatus { status_code: u16 },
}

/// Persisted declarative non-blocking rewrite rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CaptureRewriteRule {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub kind: RewriteRuleKind,
    pub url_pattern: String,
    pub is_regex: bool,
    #[serde(default)]
    pub methods: Vec<String>,
    #[serde(default)]
    pub target_url: Option<String>,
    #[serde(default)]
    pub local_file_path: Option<String>,
    #[serde(default)]
    pub mock_port: Option<u16>,
    #[serde(default)]
    pub mock_path_override: Option<String>,
    #[serde(default)]
    pub actions: Vec<RewriteAction>,
    #[serde(default)]
    pub sort_order: i32,
}

/// Request options for batch/advanced replay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplayAdvancedRequest {
    pub entry_id: String,
    pub count: usize,
    pub concurrency: usize,
    pub interval_ms: u64,
    pub skip_breakpoints: bool,
}

/// Aggregated summary of an advanced replay batch execution.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReplayAdvancedReport {
    pub total: usize,
    pub succeeded: usize,
    pub failed: usize,
    pub min_ms: f64,
    pub avg_ms: f64,
    pub p95_ms: f64,
    pub max_ms: f64,
    pub entry_ids: Vec<String>,
}

/// Normalizes a hostname for case-insensitive matching (strips optional brackets/port).
#[must_use]
pub fn normalize_host(raw: &str) -> String {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.starts_with('[') {
        if let Some(end) = trimmed.find(']') {
            return trimmed[1..end].to_string();
        }
    }
    if trimmed.matches(':').count() == 1 {
        if let Some((host, port)) = trimmed.split_once(':') {
            if port.bytes().all(|b| b.is_ascii_digit()) {
                return host.trim_end_matches('.').to_string();
            }
        }
    }
    trimmed.trim_end_matches('.').to_string()
}

/// Matches a hostname against an exact domain or leading wildcard pattern (e.g. `*.example.com`).
#[must_use]
pub fn matches_domain_pattern(host: &str, pattern: &str) -> bool {
    let h = normalize_host(host);
    let p = normalize_host(pattern);
    if h.is_empty() || p.is_empty() {
        return false;
    }
    if p == "*" {
        return true;
    }
    if let Some(suffix) = p.strip_prefix("*.") {
        if suffix.is_empty() {
            return false;
        }
        return h == suffix || h.ends_with(&format!(".{suffix}"));
    }
    h == p
}

/// Evaluates whether an HTTPS CONNECT target host should be decrypted (MITM) or bypassed.
#[must_use]
pub fn should_decrypt_host(host: &str, settings: &CaptureSettings) -> bool {
    match settings.https_decrypt_mode {
        HttpsDecryptMode::HttpOnly => false,
        HttpsDecryptMode::Whitelist => settings
            .decrypt_whitelist
            .iter()
            .any(|pattern| matches_domain_pattern(host, pattern)),
        HttpsDecryptMode::All => !settings
            .decrypt_blacklist
            .iter()
            .any(|pattern| matches_domain_pattern(host, pattern)),
    }
}

/// Returns the effective OS proxy bypass domain list, stripping loopback entries when
/// `capture_loopback` is enabled so local dev servers and API traffic enter the capture proxy.
#[must_use]
pub fn effective_bypass_domains(settings: &CaptureSettings) -> Vec<String> {
    if !settings.capture_loopback {
        return settings.bypass_domains.clone();
    }
    settings
        .bypass_domains
        .iter()
        .filter(|entry| {
            let norm = entry.trim().to_ascii_lowercase();
            !matches!(norm.as_str(), "localhost" | "127.0.0.1" | "::1" | "[::1]")
        })
        .cloned()
        .collect()
}

/// Classifies a compact resource type token from `Content-Type` header and request path.
#[must_use]
pub fn classify_resource_type(content_type: &str, path: &str) -> String {
    let ct = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if ct.contains("event-stream") {
        return "sse".to_string();
    }
    if ct.contains("json") {
        return "json".to_string();
    }
    if ct.contains("html") {
        return "html".to_string();
    }
    if ct.contains("javascript") || ct.contains("ecmascript") {
        return "js".to_string();
    }
    if ct.contains("css") {
        return "css".to_string();
    }
    if ct.starts_with("image/") || ct.starts_with("audio/") || ct.starts_with("video/") {
        return "img".to_string();
    }
    if ct.contains("x-www-form-urlencoded") || ct.contains("multipart/form-data") {
        return "form".to_string();
    }
    if ct.contains("octet-stream") || ct.contains("pdf") || ct.contains("zip") {
        return "bin".to_string();
    }
    if ct.contains("xml") {
        return "xml".to_string();
    }

    let path_lower = path.split('?').next().unwrap_or("").to_ascii_lowercase();
    if path_lower.ends_with(".js") || path_lower.ends_with(".mjs") {
        return "js".to_string();
    }
    if path_lower.ends_with(".css") {
        return "css".to_string();
    }
    if path_lower.ends_with(".png")
        || path_lower.ends_with(".jpg")
        || path_lower.ends_with(".jpeg")
        || path_lower.ends_with(".gif")
        || path_lower.ends_with(".webp")
        || path_lower.ends_with(".svg")
        || path_lower.ends_with(".ico")
    {
        return "img".to_string();
    }
    if path_lower.ends_with(".html") || path_lower.ends_with(".htm") {
        return "html".to_string();
    }
    "other".to_string()
}

/// Returns a copy of `headers` with sensitive authentication/cookie values replaced by `<REDACTED>`.
#[must_use]
pub fn redact_headers(headers: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    headers
        .iter()
        .map(|(k, v)| {
            let lower = k.to_ascii_lowercase();
            let is_sensitive = SENSITIVE_HEADER_NAMES.contains(&lower.as_str())
                || lower.contains("secret")
                || lower.contains("token")
                || lower.contains("password")
                || lower.contains("api-key")
                || lower.contains("apikey");
            if is_sensitive {
                (k.clone(), REDACTED_VALUE.to_string())
            } else {
                (k.clone(), v.clone())
            }
        })
        .collect()
}

/// Common high-sensitivity or certificate-pinning domains suggested for optional bypass import.
#[must_use]
pub fn suggested_pinning_domains() -> Vec<&'static str> {
    vec![
        "*.apple.com",
        "*.icloud.com",
        "*.mzstatic.com",
        "*.windowsupdate.com",
        "*.digicert.com",
        "*.ocsp.apple.com",
        "*.gvt1.com",
        "*.accounts.google.com",
        "*.bankofchina.com",
        "*.icbc.com.cn",
        "*.cmbchina.com",
        "*.alipay.com",
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn domain_wildcard_matching_and_normalization() {
        assert_eq!(normalize_host("API.Example.COM:443"), "api.example.com");
        assert_eq!(normalize_host("[::1]:8888"), "::1");
        assert!(matches_domain_pattern("api.example.com", "*.example.com"));
        assert!(matches_domain_pattern("example.com", "*.example.com"));
        assert!(matches_domain_pattern("API.EXAMPLE.COM:443", "*.example.com"));
        assert!(!matches_domain_pattern("notexample.com", "*.example.com"));
        assert!(matches_domain_pattern("foo.bar", "FOO.BAR"));
        assert!(!matches_domain_pattern("sub.foo.bar", "foo.bar"));
    }

    #[test]
    fn should_decrypt_respects_all_whitelist_and_http_only_modes() {
        let mut settings = CaptureSettings {
            decrypt_blacklist: vec!["*.apple.com".to_string()],
            ..Default::default()
        };
        assert!(should_decrypt_host("api.example.com", &settings));
        assert!(!should_decrypt_host("push.apple.com", &settings));

        settings.https_decrypt_mode = HttpsDecryptMode::Whitelist;
        settings.decrypt_whitelist = vec!["*.internal.test".to_string()];
        assert!(should_decrypt_host("gw.internal.test", &settings));
        assert!(!should_decrypt_host("api.example.com", &settings));

        settings.https_decrypt_mode = HttpsDecryptMode::HttpOnly;
        assert!(!should_decrypt_host("gw.internal.test", &settings));
    }

    #[test]
    fn settings_validation_rejects_bad_ports_and_embedded_proxy_secrets() {
        let ok = CaptureSettings::default();
        assert!(ok.validate().is_ok());

        let mut bad_port = ok.clone();
        bad_port.port = 80;
        assert_eq!(bad_port.validate().unwrap_err().code, "capture.invalid_port");

        let mut bad_timeout = ok.clone();
        bad_timeout.breakpoint_timeout_secs = 5;
        assert_eq!(
            bad_timeout.validate().unwrap_err().code,
            "capture.invalid_timeout"
        );

        let mut secret_url = ok;
        secret_url.upstream_proxy_mode = UpstreamProxyMode::Manual;
        secret_url.manual_upstream_proxy = Some("http://user:pass@127.0.0.1:7890".to_string());
        assert_eq!(
            secret_url.validate().unwrap_err().code,
            "capture.upstream_secret_in_url"
        );
    }

    #[test]
    fn redacts_sensitive_headers_case_insensitively() {
        let mut headers = BTreeMap::new();
        headers.insert("Authorization".to_string(), "Bearer secret-jwt".to_string());
        headers.insert("Cookie".to_string(), "sid=abc".to_string());
        headers.insert("X-Custom-Token".to_string(), "tok_123".to_string());
        headers.insert("Content-Type".to_string(), "application/json".to_string());

        let redacted = redact_headers(&headers);
        assert_eq!(redacted.get("Authorization").unwrap(), REDACTED_VALUE);
        assert_eq!(redacted.get("Cookie").unwrap(), REDACTED_VALUE);
        assert_eq!(redacted.get("X-Custom-Token").unwrap(), REDACTED_VALUE);
        assert_eq!(
            redacted.get("Content-Type").unwrap(),
            "application/json"
        );
    }

    #[test]
    fn effective_bypass_domains_strips_loopback_when_enabled() {
        let mut settings = CaptureSettings::default();
        assert!(settings.auto_bypass_https_when_ca_untrusted);
        assert!(effective_bypass_domains(&settings).iter().any(|d| d == "localhost"));
        assert!(effective_bypass_domains(&settings).iter().any(|d| d == "127.0.0.1"));

        settings.capture_loopback = true;
        let effective = effective_bypass_domains(&settings);
        assert!(!effective.iter().any(|d| d == "localhost" || d == "127.0.0.1" || d == "::1"));
        assert!(effective.iter().any(|d| d == "*.local"));

        let legacy_json = serde_json::json!({
            "port": 8888,
            "bind_host": "127.0.0.1",
            "auto_system_proxy": false,
            "capture_loopback": false,
            "upstream_proxy_mode": "auto_follow_original",
            "manual_upstream_proxy": null,
            "https_decrypt_mode": "all",
            "decrypt_whitelist": [],
            "decrypt_blacklist": [],
            "bypass_domains": ["localhost", "127.0.0.1"],
            "allow_insecure_upstream": false,
            "breakpoint_timeout_secs": 120,
            "breakpoint_max_body_bytes": 4194304,
            "replay_skip_breakpoints": true,
            "memory_window_limit": 2000,
            "sqlite_max_entries": 10000,
            "body_preview_max_bytes": 2097152,
            "clear_on_exit": false,
            "redact_sensitive_on_export": true
        });
        let deserialized: CaptureSettings = serde_json::from_value(legacy_json).unwrap();
        assert!(deserialized.auto_bypass_https_when_ca_untrusted);
        assert_eq!(deserialized.breakpoint_scope, BreakpointScope::All);
        assert!(!deserialized.breakpoint_skip_static_assets);
    }
}

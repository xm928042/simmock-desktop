//! Pure-Rust declarative request/response breakpoint matcher and async suspend/resume engine.
//!
//! Zero JS sandbox: all rule matching uses linear-time `regex` (immune to ReDoS) or escaped
//! wildcards. Hard concurrency (`32`), timeout, and body-edit header sanitization guardrails
//! prevent deadlocks and corrupted downstream framing.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use regex::Regex;
use tokio::sync::oneshot;

use crate::capture::types::{
    BreakpointScope, CaptureBreakpointRule, InterceptAction, InterceptPhase, InterceptResolution,
    PendingIntercept,
};
use crate::error::DesktopHostError;

/// Hard upper bound on simultaneously suspended connections to prevent pool exhaustion.
pub const MAX_PENDING_INTERCEPTS: usize = 32;
/// Synthetic rule ID emitted when global request interception matches without a specific rule.
pub const GLOBAL_REQUEST_RULE_ID: &str = "__global_request__";
/// Synthetic rule ID emitted when global response interception matches without a specific rule.
pub const GLOBAL_RESPONSE_RULE_ID: &str = "__global_response__";

struct CompiledRule {
    spec: CaptureBreakpointRule,
    matcher: Regex,
}

struct PendingEntry {
    meta: PendingIntercept,
    tx: oneshot::Sender<InterceptResolution>,
}

struct PendingCleanupGuard {
    pending: Arc<Mutex<HashMap<String, PendingEntry>>>,
    intercept_id: String,
    armed: bool,
    on_cancelled: Option<Box<dyn FnOnce(usize) + Send>>,
}

impl Drop for PendingCleanupGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        if let Ok(mut guard) = self.pending.lock() {
            if guard.remove(&self.intercept_id).is_some() {
                let remaining = guard.len();
                drop(guard);
                if let Some(cb) = self.on_cancelled.take() {
                    cb(remaining);
                }
            }
        }
    }
}

/// Outcome returned when a suspended breakpoint resumes or bypasses.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SuspendOutcome {
    pub resolution: InterceptResolution,
    pub timed_out: bool,
    pub overflow_skipped: bool,
}

impl SuspendOutcome {
    fn skip(timed_out: bool, overflow_skipped: bool) -> Self {
        Self {
            resolution: InterceptResolution {
                action: InterceptAction::Skip,
                method: None,
                url: None,
                status_code: None,
                reason: None,
                headers: None,
                body_text: None,
                body_is_base64: false,
            },
            timed_out,
            overflow_skipped,
        }
    }
}

/// Manages declarative breakpoint rules, independent send/receive toggles, and live suspended queues.
pub struct BreakpointEngine {
    intercept_request: AtomicBool,
    intercept_response: AtomicBool,
    scope: RwLock<BreakpointScope>,
    skip_static_assets: AtomicBool,
    rules: Mutex<Vec<CompiledRule>>,
    pending: Arc<Mutex<HashMap<String, PendingEntry>>>,
}

impl Default for BreakpointEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl BreakpointEngine {
    #[must_use]
    pub fn new() -> Self {
        Self {
            intercept_request: AtomicBool::new(false),
            intercept_response: AtomicBool::new(false),
            scope: RwLock::new(BreakpointScope::All),
            skip_static_assets: AtomicBool::new(false),
            rules: Mutex::new(Vec::new()),
            pending: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    #[must_use]
    pub fn is_request_enabled(&self) -> bool {
        self.intercept_request.load(Ordering::Acquire)
    }

    #[must_use]
    pub fn is_response_enabled(&self) -> bool {
        self.intercept_response.load(Ordering::Acquire)
    }

    #[must_use]
    pub fn is_enabled(&self) -> bool {
        self.is_request_enabled() || self.is_response_enabled()
    }

    #[must_use]
    pub fn scope(&self) -> BreakpointScope {
        self.scope
            .read()
            .map(|g| *g)
            .unwrap_or(BreakpointScope::All)
    }

    pub fn set_scope(&self, scope: BreakpointScope) {
        if let Ok(mut w) = self.scope.write() {
            *w = scope;
        }
    }

    pub fn set_skip_static_assets(&self, skip: bool) {
        self.skip_static_assets.store(skip, Ordering::Release);
    }

    #[must_use]
    pub fn skip_static_assets(&self) -> bool {
        self.skip_static_assets.load(Ordering::Acquire)
    }

    /// Sets independent send/receive intercept switches. Disabling one direction releases
    /// only pending items belonging to that phase.
    pub fn set_intercept_modes(&self, req: bool, resp: bool) -> usize {
        self.intercept_request.store(req, Ordering::Release);
        self.intercept_response.store(resp, Ordering::Release);

        let drained: Vec<PendingEntry> = match self.pending.lock() {
            Ok(mut guard) => {
                let ids_to_release: Vec<String> = guard
                    .iter()
                    .filter(|(_, entry)| {
                        (!req && entry.meta.phase == InterceptPhase::Request)
                            || (!resp && entry.meta.phase == InterceptPhase::Response)
                    })
                    .map(|(id, _)| id.clone())
                    .collect();
                ids_to_release
                    .into_iter()
                    .filter_map(|id| guard.remove(&id))
                    .collect()
            }
            Err(_) => return 0,
        };

        let count = drained.len();
        for entry in drained {
            let _ = entry.tx.send(skip_resolution());
        }
        count
    }

    /// Enables or disables breakpoint interception (legacy single-switch wrapper).
    /// Enabling when both directions are off turns on both request and response interception
    /// so legacy menus/tray toggles preserve full two-phase behavior; disabling resumes all held items.
    pub fn set_enabled(&self, enabled: bool) -> usize {
        if enabled {
            if !self.is_request_enabled() && !self.is_response_enabled() {
                return self.set_intercept_modes(true, true);
            }
            0
        } else {
            self.set_intercept_modes(false, false)
        }
    }

    /// Replaces and compiles all declarative breakpoint rules sorted by `sort_order`.
    pub fn replace_rules(&self, mut rules: Vec<CaptureBreakpointRule>) -> Result<(), DesktopHostError> {
        rules.sort_by_key(|r| (r.sort_order, r.id.clone()));
        let mut compiled = Vec::with_capacity(rules.len());
        for rule in rules {
            let matcher = compile_rule_pattern(&rule.url_pattern, rule.is_regex)?;
            compiled.push(CompiledRule { spec: rule, matcher });
        }
        let mut guard = self.rules.lock().map_err(|_| {
            DesktopHostError::internal("断点规则锁异常", "Breakpoint rules mutex poisoned")
        })?;
        *guard = compiled;
        Ok(())
    }

    /// Validates a single breakpoint rule pattern without storing it.
    pub fn validate_rule(rule: &CaptureBreakpointRule) -> Result<(), DesktopHostError> {
        if rule.url_pattern.trim().is_empty() {
            return Err(DesktopHostError::new(
                "capture.invalid_breakpoint_rule",
                "断点 URL 匹配模式不能为空",
                "Breakpoint URL pattern must not be empty",
            ));
        }
        let _ = compile_rule_pattern(&rule.url_pattern, rule.is_regex)?;
        if let Some(status_filter) = rule.status_filter.as_deref().filter(|s| !s.trim().is_empty()) {
            parse_status_filter_valid(status_filter)?;
        }
        Ok(())
    }

    /// Returns the rule matching an outbound request, synthesizing a global rule in `All` scope.
    #[must_use]
    pub fn match_request(&self, method: &str, url: &str) -> Option<CaptureBreakpointRule> {
        if !self.is_request_enabled() {
            return None;
        }
        let scope = self.scope();
        if scope == BreakpointScope::All && self.skip_static_assets() && is_static_asset_url(url) {
            return None;
        }
        let matched = self.rules.lock().ok().and_then(|guard| {
            guard
                .iter()
                .find(|r| {
                    r.spec.enabled
                        && r.spec.break_request
                        && method_matches(&r.spec.methods, method)
                        && r.matcher.is_match(url)
                })
                .map(|r| r.spec.clone())
        });
        if matched.is_some() || scope == BreakpointScope::RulesOnly {
            return matched;
        }
        Some(synthetic_global_rule(InterceptPhase::Request))
    }

    /// Returns the rule matching an inbound response, synthesizing a global rule in `All` scope.
    #[must_use]
    pub fn match_response(
        &self,
        method: &str,
        url: &str,
        status_code: u16,
    ) -> Option<CaptureBreakpointRule> {
        if !self.is_response_enabled() {
            return None;
        }
        let scope = self.scope();
        if scope == BreakpointScope::All && self.skip_static_assets() && is_static_asset_url(url) {
            return None;
        }
        let matched = self.rules.lock().ok().and_then(|guard| {
            guard
                .iter()
                .find(|r| {
                    r.spec.enabled
                        && r.spec.break_response
                        && method_matches(&r.spec.methods, method)
                        && r.matcher.is_match(url)
                        && status_matches(r.spec.status_filter.as_deref(), status_code)
                })
                .map(|r| r.spec.clone())
        });
        if matched.is_some() || scope == BreakpointScope::RulesOnly {
            return matched;
        }
        Some(synthetic_global_rule(InterceptPhase::Response))
    }

    /// Returns a snapshot list of all currently suspended items ordered by creation time.
    #[must_use]
    pub fn list_pending(&self) -> Vec<PendingIntercept> {
        let Ok(guard) = self.pending.lock() else {
            return Vec::new();
        };
        let mut items: Vec<PendingIntercept> = guard.values().map(|e| e.meta.clone()).collect();
        items.sort_by_key(|item| (item.created_at_ms, item.intercept_id.clone()));
        items
    }

    #[must_use]
    pub fn pending_count(&self) -> usize {
        self.pending.lock().map(|g| g.len()).unwrap_or(0)
    }

    /// Registers a suspended item and waits until resolved, resumed, or `timeout` elapses.
    ///
    /// Automatically returns `Skip` when the pending queue is already at `MAX_PENDING_INTERCEPTS`.
    pub async fn suspend_and_wait<F>(
        &self,
        meta: PendingIntercept,
        timeout: Duration,
        on_registered: F,
    ) -> SuspendOutcome
    where
        F: FnOnce(&PendingIntercept),
    {
        self.suspend_and_wait_with_cancel(meta, timeout, on_registered, |_| {})
            .await
    }

    /// Same as [`suspend_and_wait`], plus invokes `on_cancelled(remaining)` if the awaited future
    /// is dropped before resolution (e.g. client disconnects while suspended).
    pub async fn suspend_and_wait_with_cancel<F, C>(
        &self,
        meta: PendingIntercept,
        timeout: Duration,
        on_registered: F,
        on_cancelled: C,
    ) -> SuspendOutcome
    where
        F: FnOnce(&PendingIntercept),
        C: FnOnce(usize) + Send + 'static,
    {
        let intercept_id = meta.intercept_id.clone();
        let (tx, rx) = oneshot::channel();
        {
            let Ok(mut guard) = self.pending.lock() else {
                return SuspendOutcome::skip(false, false);
            };
            // Check phase enablement under the pending mutex to avoid disable/insert TOCTOU races.
            let phase_active = match meta.phase {
                InterceptPhase::Request => self.is_request_enabled(),
                InterceptPhase::Response => self.is_response_enabled(),
            };
            if !phase_active {
                return SuspendOutcome::skip(false, false);
            }
            if guard.len() >= MAX_PENDING_INTERCEPTS {
                return SuspendOutcome::skip(false, true);
            }
            guard.insert(
                intercept_id.clone(),
                PendingEntry {
                    meta: meta.clone(),
                    tx,
                },
            );
        }

        let mut cleanup = PendingCleanupGuard {
            pending: Arc::clone(&self.pending),
            intercept_id: intercept_id.clone(),
            armed: true,
            on_cancelled: Some(Box::new(on_cancelled)),
        };
        on_registered(&meta);

        let outcome = match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(resolution)) => {
                cleanup.armed = false;
                SuspendOutcome {
                    resolution,
                    timed_out: false,
                    overflow_skipped: false,
                }
            }
            Ok(Err(_)) => {
                if let Ok(mut guard) = self.pending.lock() {
                    guard.remove(&intercept_id);
                }
                cleanup.armed = false;
                SuspendOutcome::skip(false, false)
            }
            Err(_) => {
                if let Ok(mut guard) = self.pending.lock() {
                    guard.remove(&intercept_id);
                }
                cleanup.armed = false;
                SuspendOutcome::skip(true, false)
            }
        };
        outcome
    }

    /// Delivers a user resolution to a suspended intercept entry.
    pub fn resolve(
        &self,
        intercept_id: &str,
        resolution: InterceptResolution,
    ) -> Result<usize, DesktopHostError> {
        let (entry, remaining) = {
            let mut guard = self.pending.lock().map_err(|_| {
                DesktopHostError::internal("断点挂起队列锁异常", "Pending intercepts mutex poisoned")
            })?;
            let phase = guard
                .get(intercept_id)
                .map(|e| e.meta.phase)
                .ok_or_else(|| {
                    DesktopHostError::new(
                        "capture.intercept_not_found",
                        "该断点挂起项已超时、已放行或不存在",
                        "Intercepted item has already timed out, been released, or does not exist",
                    )
                })?;
            if phase == InterceptPhase::Response && resolution.action == InterceptAction::MockReply {
                return Err(DesktopHostError::invalid_input(
                    "响应断点阶段不支持伪造响应动作，请使用放行或中止",
                    "MockReply is only allowed during request breakpoints; use Execute, Skip, or Abort",
                ));
            }
            let removed = guard.remove(intercept_id).ok_or_else(|| {
                DesktopHostError::new(
                    "capture.intercept_not_found",
                    "该断点挂起项已超时、已放行或不存在",
                    "Intercepted item has already timed out, been released, or does not exist",
                )
            })?;
            (removed, guard.len())
        };

        let _ = entry.tx.send(resolution);
        Ok(remaining)
    }

    /// Immediately releases all suspended items with unmodified `Skip` semantics.
    pub fn resume_all(&self) -> usize {
        let drained: Vec<PendingEntry> = match self.pending.lock() {
            Ok(mut guard) => guard.drain().map(|(_, entry)| entry).collect(),
            Err(_) => return 0,
        };
        let count = drained.len();
        for entry in drained {
            let _ = entry.tx.send(InterceptResolution {
                action: InterceptAction::Skip,
                method: None,
                url: None,
                status_code: None,
                reason: None,
                headers: None,
                body_text: None,
                body_is_base64: false,
            });
        }
        count
    }
}

/// Normalizes HTTP headers after editing a request or response body, omitting `content-length`
/// on `HEAD` requests and bodyless `1xx` / `204` / `304` responses.
#[must_use]
pub fn sanitize_headers_for_status(
    headers: &BTreeMap<String, String>,
    status_code: Option<u16>,
    is_head_request: bool,
    new_body_len: usize,
    strip_content_encoding: bool,
) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for (k, v) in headers {
        let lower = k.to_ascii_lowercase();
        if lower == "content-length" || lower == "transfer-encoding" {
            continue;
        }
        if strip_content_encoding && lower == "content-encoding" {
            continue;
        }
        out.insert(k.clone(), v.clone());
    }
    let body_disallowed =
        is_head_request || matches!(status_code, Some(100..=199 | 204 | 304));
    if !body_disallowed {
        out.insert("content-length".to_string(), new_body_len.to_string());
    }
    out
}

/// Normalizes HTTP headers after editing a request or response body:
/// removes conflicting `Transfer-Encoding` and stale `Content-Length`, optionally strips
/// `Content-Encoding` (when response body has been decompressed for editing), and sets the
/// exact new `content-length`.
#[must_use]
pub fn sanitize_headers_after_body_edit(
    headers: &BTreeMap<String, String>,
    new_body_len: usize,
    strip_content_encoding: bool,
) -> BTreeMap<String, String> {
    sanitize_headers_for_status(headers, None, false, new_body_len, strip_content_encoding)
}

fn skip_resolution() -> InterceptResolution {
    InterceptResolution {
        action: InterceptAction::Skip,
        method: None,
        url: None,
        status_code: None,
        reason: None,
        headers: None,
        body_text: None,
        body_is_base64: false,
    }
}

fn synthetic_global_rule(phase: InterceptPhase) -> CaptureBreakpointRule {
    match phase {
        InterceptPhase::Request => CaptureBreakpointRule {
            id: GLOBAL_REQUEST_RULE_ID.to_string(),
            name: "Global Request Intercept".to_string(),
            enabled: true,
            url_pattern: "*".to_string(),
            is_regex: false,
            methods: Vec::new(),
            break_request: true,
            break_response: false,
            status_filter: None,
            sort_order: -1,
        },
        InterceptPhase::Response => CaptureBreakpointRule {
            id: GLOBAL_RESPONSE_RULE_ID.to_string(),
            name: "Global Response Intercept".to_string(),
            enabled: true,
            url_pattern: "*".to_string(),
            is_regex: false,
            methods: Vec::new(),
            break_request: false,
            break_response: true,
            status_filter: None,
            sort_order: -1,
        },
    }
}

/// Returns `true` when `url` points at a common static asset extension (ignoring query/fragment).
#[must_use]
pub fn is_static_asset_url(url: &str) -> bool {
    let without_hash = url.split('#').next().unwrap_or(url);
    let path = without_hash.split('?').next().unwrap_or(without_hash);
    let lower = path.to_ascii_lowercase();
    const EXTS: [&str; 17] = [
        ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".css", ".woff", ".woff2",
        ".ttf", ".eot", ".otf", ".mp4", ".webm", ".mp3", ".map",
    ];
    EXTS.iter().any(|ext| lower.ends_with(ext))
}

fn compile_rule_pattern(pattern: &str, is_regex: bool) -> Result<Regex, DesktopHostError> {
    let trimmed = pattern.trim();
    if trimmed.is_empty() {
        return Err(DesktopHostError::new(
            "capture.invalid_breakpoint_rule",
            "断点匹配模式不能为空",
            "Breakpoint URL pattern must not be empty",
        ));
    }
    let expr = if is_regex {
        trimmed.to_string()
    } else {
        let mut buf = String::from("(?i)");
        for ch in trimmed.chars() {
            match ch {
                '*' => buf.push_str(".*"),
                '?' => buf.push('.'),
                other => {
                    let s = other.to_string();
                    buf.push_str(&regex::escape(&s));
                }
            }
        }
        buf
    };
    Regex::new(&expr).map_err(|err| {
        DesktopHostError::new(
            "capture.invalid_breakpoint_rule",
            format!("断点匹配正则无效：{err}"),
            format!("Invalid breakpoint regex pattern: {err}"),
        )
    })
}

fn method_matches(allowed: &[String], actual: &str) -> bool {
    if allowed.is_empty() {
        return true;
    }
    allowed
        .iter()
        .any(|m| m.trim().eq_ignore_ascii_case(actual.trim()))
}

fn parse_status_filter_valid(raw: &str) -> Result<(), DesktopHostError> {
    for part in raw.split(',').map(str::trim).filter(|p| !p.is_empty()) {
        let lower = part.to_ascii_lowercase();
        if matches!(lower.as_str(), "1xx" | "2xx" | "3xx" | "4xx" | "5xx") {
            continue;
        }
        if let Some((lo, hi)) = lower.split_once('-') {
            let a = lo.trim().parse::<u16>().map_err(|_| bad_status_err(part))?;
            let b = hi.trim().parse::<u16>().map_err(|_| bad_status_err(part))?;
            if a > b || b > 599 {
                return Err(bad_status_err(part));
            }
            continue;
        }
        let code = lower.parse::<u16>().map_err(|_| bad_status_err(part))?;
        if !(100..=599).contains(&code) {
            return Err(bad_status_err(part));
        }
    }
    Ok(())
}

fn bad_status_err(part: &str) -> DesktopHostError {
    DesktopHostError::new(
        "capture.invalid_status_filter",
        format!("状态码过滤规则无效：{part}"),
        format!("Invalid status code filter token: {part}"),
    )
}

fn status_matches(filter: Option<&str>, status_code: u16) -> bool {
    let Some(raw) = filter.map(str::trim).filter(|s| !s.is_empty()) else {
        return true;
    };
    for part in raw.split(',').map(str::trim).filter(|p| !p.is_empty()) {
        let lower = part.to_ascii_lowercase();
        match lower.as_str() {
            "1xx" if (100..=199).contains(&status_code) => return true,
            "2xx" if (200..=299).contains(&status_code) => return true,
            "3xx" if (300..=399).contains(&status_code) => return true,
            "4xx" if (400..=499).contains(&status_code) => return true,
            "5xx" if (500..=599).contains(&status_code) => return true,
            _ => {
                if let Some((lo, hi)) = lower.split_once('-') {
                    if let (Ok(a), Ok(b)) = (lo.trim().parse::<u16>(), hi.trim().parse::<u16>()) {
                        if (a..=b).contains(&status_code) {
                            return true;
                        }
                    }
                } else if let Ok(code) = lower.parse::<u16>() {
                    if code == status_code {
                        return true;
                    }
                }
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn sample_rule(id: &str, url_pattern: &str, req: bool, resp: bool) -> CaptureBreakpointRule {
        CaptureBreakpointRule {
            id: id.to_string(),
            name: id.to_string(),
            enabled: true,
            url_pattern: url_pattern.to_string(),
            is_regex: false,
            methods: vec!["POST".to_string()],
            break_request: req,
            break_response: resp,
            status_filter: Some("2xx,500".to_string()),
            sort_order: 0,
        }
    }

    fn sample_pending(id: &str, phase: InterceptPhase) -> PendingIntercept {
        PendingIntercept {
            intercept_id: id.to_string(),
            entry_id: format!("entry-{id}"),
            rule_id: "r1".to_string(),
            rule_name: "Order Rule".to_string(),
            phase,
            method: "POST".to_string(),
            url: "https://api.example.com/order".to_string(),
            status_code: (phase == InterceptPhase::Response).then_some(200),
            reason: "OK".to_string(),
            headers: BTreeMap::new(),
            body_text: "{}".to_string(),
            is_binary: false,
            created_at_ms: 1_000,
            timeout_secs: 120,
        }
    }

    #[test]
    fn matches_wildcard_regex_method_and_status_filter() {
        let engine = BreakpointEngine::new();
        engine
            .replace_rules(vec![sample_rule("r1", "*/order/*", true, true)])
            .expect("compile rules");

        // Disabled globally by default.
        assert!(engine.match_request("POST", "https://api.example.com/order/create").is_none());

        // RulesOnly mode matches only configured rules.
        engine.set_scope(BreakpointScope::RulesOnly);
        engine.set_intercept_modes(true, true);
        assert!(engine.match_request("POST", "https://api.example.com/order/create").is_some());
        assert!(engine.match_request("GET", "https://api.example.com/order/create").is_none());
        assert!(engine.match_response("POST", "https://api.example.com/order/create", 201).is_some());
        assert!(engine.match_response("POST", "https://api.example.com/order/create", 500).is_some());
        assert!(engine.match_response("POST", "https://api.example.com/order/create", 404).is_none());
    }

    #[test]
    fn global_scope_intercepts_with_zero_rules_and_optional_static_skip() {
        let engine = BreakpointEngine::new();
        assert_eq!(engine.scope(), BreakpointScope::All);
        assert!(engine.match_request("GET", "https://api.example.com/items").is_none());

        engine.set_intercept_modes(true, false);
        let req_hit = engine
            .match_request("GET", "https://api.example.com/items")
            .expect("global request match");
        assert_eq!(req_hit.id, GLOBAL_REQUEST_RULE_ID);
        assert!(engine.match_response("GET", "https://api.example.com/items", 200).is_none());

        engine.set_intercept_modes(false, true);
        let resp_hit = engine
            .match_response("GET", "https://api.example.com/items", 200)
            .expect("global response match");
        assert_eq!(resp_hit.id, GLOBAL_RESPONSE_RULE_ID);
        assert!(engine.match_request("GET", "https://api.example.com/items").is_none());

        // Named rule takes precedence over synthetic global label when matched.
        engine
            .replace_rules(vec![sample_rule("named-1", "*/items*", true, true)])
            .unwrap();
        let named = engine
            .match_response("POST", "https://api.example.com/items", 200)
            .unwrap();
        assert_eq!(named.id, "named-1");

        // Static asset skip only applies when opted in.
        assert!(engine
            .match_response("GET", "https://cdn.example.com/logo.png?v=1", 200)
            .is_some());
        engine.set_skip_static_assets(true);
        assert!(engine
            .match_response("GET", "https://cdn.example.com/logo.png?v=1", 200)
            .is_none());
        assert!(engine
            .match_response("GET", "https://cdn.example.com/styles/app.css", 200)
            .is_none());
        assert!(engine
            .match_response("GET", "https://api.example.com/v/users", 200)
            .is_some());
    }

    #[tokio::test]
    async fn disabling_single_direction_releases_only_that_phase() {
        let engine = Arc::new(BreakpointEngine::new());
        engine.set_intercept_modes(true, true);

        let e_req = Arc::clone(&engine);
        let req_task = tokio::spawn(async move {
            e_req
                .suspend_and_wait(sample_pending("req-1", InterceptPhase::Request), Duration::from_secs(5), |_| {})
                .await
        });
        let e_resp = Arc::clone(&engine);
        let resp_task = tokio::spawn(async move {
            e_resp
                .suspend_and_wait(sample_pending("resp-1", InterceptPhase::Response), Duration::from_secs(5), |_| {})
                .await
        });
        tokio::time::sleep(Duration::from_millis(25)).await;
        assert_eq!(engine.pending_count(), 2);

        // Turn off request interception only; response item must remain suspended.
        let released = engine.set_intercept_modes(false, true);
        assert_eq!(released, 1);
        let req_out = req_task.await.unwrap();
        assert_eq!(req_out.resolution.action, InterceptAction::Skip);
        assert_eq!(engine.pending_count(), 1);

        // Resolving the remaining response item still works cleanly.
        engine
            .resolve(
                "resp-1",
                InterceptResolution {
                    action: InterceptAction::Execute,
                    method: None,
                    url: None,
                    status_code: Some(201),
                    reason: Some("Created".to_string()),
                    headers: None,
                    body_text: Some("{\"patched\":true}".to_string()),
                    body_is_base64: false,
                },
            )
            .expect("resolve resp-1");
        let resp_out = resp_task.await.unwrap();
        assert_eq!(resp_out.resolution.action, InterceptAction::Execute);
        assert_eq!(resp_out.resolution.status_code, Some(201));
    }

    #[tokio::test]
    async fn suspend_resolve_timeout_and_resume_all() {
        let engine = Arc::new(BreakpointEngine::new());
        engine.set_intercept_modes(true, true);

        // 1. Explicit Execute resolution
        let e1 = Arc::clone(&engine);
        let wait_task = tokio::spawn(async move {
            e1.suspend_and_wait(sample_pending("i1", InterceptPhase::Request), Duration::from_secs(5), |_| {})
                .await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(engine.pending_count(), 1);
        engine
            .resolve(
                "i1",
                InterceptResolution {
                    action: InterceptAction::Execute,
                    method: Some("POST".to_string()),
                    url: None,
                    status_code: None,
                    reason: None,
                    headers: None,
                    body_text: Some("{\"amount\":99}".to_string()),
                    body_is_base64: false,
                },
            )
            .expect("resolve i1");
        let outcome = wait_task.await.unwrap();
        assert!(!outcome.timed_out);
        assert_eq!(outcome.resolution.action, InterceptAction::Execute);
        assert_eq!(outcome.resolution.body_text.as_deref(), Some("{\"amount\":99}"));

        // 2. Timeout auto-skips
        let timeout_outcome = engine
            .suspend_and_wait(
                sample_pending("i2", InterceptPhase::Response),
                Duration::from_millis(30),
                |_| {},
            )
            .await;
        assert!(timeout_outcome.timed_out);
        assert_eq!(timeout_outcome.resolution.action, InterceptAction::Skip);
        assert_eq!(engine.pending_count(), 0);

        // 3. Disabling breakpoints immediately resumes all pending
        let e2 = Arc::clone(&engine);
        let held = tokio::spawn(async move {
            e2.suspend_and_wait(sample_pending("i3", InterceptPhase::Request), Duration::from_secs(5), |_| {})
                .await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(engine.set_enabled(false), 1);
        let released = held.await.unwrap();
        assert_eq!(released.resolution.action, InterceptAction::Skip);
        assert!(!released.timed_out);
    }

    #[tokio::test]
    async fn enforces_max_pending_concurrency_limit() {
        let engine = Arc::new(BreakpointEngine::new());
        engine.set_enabled(true);
        let mut handles = Vec::new();
        for idx in 0..MAX_PENDING_INTERCEPTS {
            let e = Arc::clone(&engine);
            handles.push(tokio::spawn(async move {
                e.suspend_and_wait(
                    sample_pending(&format!("cap-{idx}"), InterceptPhase::Request),
                    Duration::from_secs(5),
                    |_| {},
                )
                .await
            }));
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(engine.pending_count(), MAX_PENDING_INTERCEPTS);

        let overflow = engine
            .suspend_and_wait(
                sample_pending("overflow", InterceptPhase::Request),
                Duration::from_secs(5),
                |_| {},
            )
            .await;
        assert!(overflow.overflow_skipped);
        assert_eq!(overflow.resolution.action, InterceptAction::Skip);

        assert_eq!(engine.resume_all(), MAX_PENDING_INTERCEPTS);
        for h in handles {
            let _ = h.await;
        }
    }

    #[test]
    fn sanitize_headers_recalculates_length_and_strips_encoding() {
        let mut headers = BTreeMap::new();
        headers.insert("Content-Length".to_string(), "12".to_string());
        headers.insert("Transfer-Encoding".to_string(), "chunked".to_string());
        headers.insert("Content-Encoding".to_string(), "gzip".to_string());
        headers.insert("Content-Type".to_string(), "application/json".to_string());

        let sanitized = sanitize_headers_after_body_edit(&headers, 42, true);
        assert_eq!(sanitized.get("content-length").map(String::as_str), Some("42"));
        assert!(!sanitized.contains_key("Content-Length"));
        assert!(!sanitized.contains_key("Transfer-Encoding"));
        assert!(!sanitized.contains_key("Content-Encoding"));
        assert_eq!(
            sanitized.get("Content-Type").map(String::as_str),
            Some("application/json")
        );
    }

    #[tokio::test]
    async fn dropped_suspended_futures_release_pending_slots_and_fire_cancel_cb() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let engine = BreakpointEngine::new();
        engine.set_intercept_modes(true, false);
        let cancel_count = Arc::new(AtomicUsize::new(0));

        // Cancel more than MAX_PENDING_INTERCEPTS times to verify zero slot leaks.
        for i in 0..(MAX_PENDING_INTERCEPTS + 8) {
            let cb_counter = Arc::clone(&cancel_count);
            let fut = engine.suspend_and_wait_with_cancel(
                sample_pending(&format!("drop-{i}"), InterceptPhase::Request),
                Duration::from_secs(30),
                |_| {},
                move |remaining| {
                    assert_eq!(remaining, 0);
                    cb_counter.fetch_add(1, Ordering::SeqCst);
                },
            );
            let _ = tokio::time::timeout(Duration::from_millis(5), fut).await;
            assert_eq!(engine.pending_count(), 0);
        }

        assert_eq!(cancel_count.load(Ordering::SeqCst), MAX_PENDING_INTERCEPTS + 8);
    }

    #[tokio::test]
    async fn resolve_mock_reply_on_response_keeps_pending_and_sanitizes_bodyless_status() {
        let engine = Arc::new(BreakpointEngine::new());
        engine.set_intercept_modes(false, true);
        let e = Arc::clone(&engine);
        let waiter = tokio::spawn(async move {
            e.suspend_and_wait(
                sample_pending("resp-1", InterceptPhase::Response),
                Duration::from_secs(5),
                |_| {},
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        let err = engine
            .resolve(
                "resp-1",
                InterceptResolution {
                    action: InterceptAction::MockReply,
                    method: None,
                    url: None,
                    status_code: Some(200),
                    reason: None,
                    headers: None,
                    body_text: Some("bad".to_string()),
                    body_is_base64: false,
                },
            )
            .unwrap_err();
        assert_eq!(err.code, "desktop.invalid_input");
        assert_eq!(engine.pending_count(), 1);

        engine
            .resolve(
                "resp-1",
                InterceptResolution {
                    action: InterceptAction::Skip,
                    method: None,
                    url: None,
                    status_code: None,
                    reason: None,
                    headers: None,
                    body_text: None,
                    body_is_base64: false,
                },
            )
            .unwrap();
        assert_eq!(waiter.await.unwrap().resolution.action, InterceptAction::Skip);

        let mut hdrs = BTreeMap::new();
        hdrs.insert("Content-Length".to_string(), "12".to_string());
        assert!(!sanitize_headers_for_status(&hdrs, Some(204), false, 0, true).contains_key("content-length"));
        assert!(!sanitize_headers_for_status(&hdrs, Some(304), false, 0, true).contains_key("content-length"));
        assert!(!sanitize_headers_for_status(&hdrs, Some(200), true, 12, true).contains_key("content-length"));
        assert_eq!(
            sanitize_headers_for_status(&hdrs, Some(200), false, 7, true)
                .get("content-length")
                .map(String::as_str),
            Some("7")
        );
    }
}

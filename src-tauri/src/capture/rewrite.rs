//! Declarative, zero-JS automatic rewrite engine for captured HTTP/HTTPS traffic.
//!
//! Supports:
//! - `MapLocalMock`: reroutes matching requests straight to the local SimMock Mock server
//! - `MapLocalFile`: serves a bounded local file (<= 16 MB) directly without hitting upstream
//! - `MapRemote`: rewrites scheme/host/port/path prefix to a remote target origin
//! - `Rewrite`: applies request/response header, query, status, and body substitutions

use std::collections::{BTreeMap, HashMap};
use std::sync::RwLock;

use regex::Regex;
use url::Url;

use crate::capture::breakpoints::{sanitize_headers_after_body_edit, sanitize_headers_for_status};
use crate::capture::types::{
    CaptureRewriteRule, RewriteAction, RewriteRuleKind,
};
use crate::error::DesktopHostError;

/// Maximum local file size served by `MapLocalFile` rules (16 MB).
pub const MAX_MAP_LOCAL_FILE_BYTES: u64 = 16 * 1024 * 1024;

/// Result of applying a matching `MapLocalMock` or `MapRemote` URL rewrite.
#[derive(Debug, Clone)]
pub struct UrlRewriteOutcome {
    pub scheme: String,
    pub host: String,
    pub port: u16,
    pub path: String,
    pub query: String,
}

#[derive(Debug)]
struct CompiledRewriteRule {
    spec: CaptureRewriteRule,
    url_matcher: Regex,
    body_regexes: HashMap<usize, Regex>,
}

/// Thread-safe holder and evaluator for automatic rewrite rules.
#[derive(Debug, Default)]
pub struct RewriteEngine {
    rules: RwLock<Vec<CompiledRewriteRule>>,
}

impl RewriteEngine {
    #[must_use]
    pub fn new() -> Self {
        Self {
            rules: RwLock::new(Vec::new()),
        }
    }

    /// Replaces the active rule set after validating and precompiling every rule, sorted by `sort_order`.
    pub fn replace_rules(&self, mut rules: Vec<CaptureRewriteRule>) -> Result<(), DesktopHostError> {
        for rule in &rules {
            Self::validate_rule(rule)?;
        }
        rules.sort_by_key(|r| (r.sort_order, r.name.clone(), r.id.clone()));
        let mut compiled = Vec::with_capacity(rules.len());
        for rule in rules {
            let url_matcher = compile_pattern(&rule.url_pattern, rule.is_regex)?;
            let mut body_regexes = HashMap::new();
            for (idx, action) in rule.actions.iter().enumerate() {
                match action {
                    RewriteAction::ReplaceRequestBody {
                        search,
                        is_regex: true,
                        ..
                    }
                    | RewriteAction::ReplaceResponseBody {
                        search,
                        is_regex: true,
                        ..
                    } => {
                        let re = Regex::new(search).map_err(|err| {
                            DesktopHostError::new(
                                "capture.invalid_rewrite_rule",
                                format!("Body 替换正则无效：{err}"),
                                format!("Invalid body replace regex: {err}"),
                            )
                        })?;
                        body_regexes.insert(idx, re);
                    }
                    _ => {}
                }
            }
            compiled.push(CompiledRewriteRule {
                spec: rule,
                url_matcher,
                body_regexes,
            });
        }
        if let Ok(mut guard) = self.rules.write() {
            *guard = compiled;
        }
        Ok(())
    }

    /// Returns a snapshot of currently loaded rules.
    #[must_use]
    pub fn list_rules(&self) -> Vec<CaptureRewriteRule> {
        self.rules
            .read()
            .map(|g| g.iter().map(|c| c.spec.clone()).collect())
            .unwrap_or_default()
    }

    /// Validates rule pattern syntax, target URL safety, and action bounds.
    pub fn validate_rule(rule: &CaptureRewriteRule) -> Result<(), DesktopHostError> {
        if rule.name.trim().is_empty() {
            return Err(DesktopHostError::new(
                "capture.invalid_rewrite_rule",
                "改包规则名称不能为空",
                "Rewrite rule name must not be empty",
            ));
        }
        if rule.url_pattern.trim().is_empty() {
            return Err(DesktopHostError::new(
                "capture.invalid_rewrite_rule",
                "改包规则 URL 匹配模式不能为空",
                "Rewrite rule URL pattern must not be empty",
            ));
        }
        compile_pattern(&rule.url_pattern, rule.is_regex)?;

        match rule.kind {
            RewriteRuleKind::MapLocalMock => {
                if let Some(p) = rule.mock_port {
                    if p < 1024 {
                        return Err(DesktopHostError::new(
                            "capture.invalid_rewrite_rule",
                            "本地 Mock 端口必须在 1024–65535 之间",
                            "Local Mock port must be between 1024 and 65535",
                        ));
                    }
                }
            }
            RewriteRuleKind::MapLocalFile => {
                let fp = rule.local_file_path.as_deref().unwrap_or("").trim();
                if fp.is_empty() {
                    return Err(DesktopHostError::new(
                        "capture.invalid_rewrite_rule",
                        "Map Local 文件路径不能为空",
                        "Map Local file path must not be empty",
                    ));
                }
                if fp.contains('\0') {
                    return Err(DesktopHostError::new(
                        "capture.map_local_forbidden",
                        "Map Local 文件路径包含非法空字节",
                        "Map Local file path must not contain null bytes",
                    ));
                }
                let path = std::path::Path::new(fp);
                if !path.is_absolute() {
                    return Err(DesktopHostError::new(
                        "capture.map_local_forbidden",
                        "Map Local 必须使用绝对文件路径",
                        "Map Local file path must be absolute",
                    ));
                }
                if path
                    .components()
                    .any(|c| matches!(c, std::path::Component::ParentDir))
                {
                    return Err(DesktopHostError::new(
                        "capture.map_local_forbidden",
                        "Map Local 文件路径禁止包含 .. 目录跳转",
                        "Map Local file path must not contain parent directory traversal (..)",
                    ));
                }
                let file_name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                let in_ssh_dir = path.components().any(|c| {
                    c.as_os_str()
                        .to_str()
                        .map(|s| s.eq_ignore_ascii_case(".ssh"))
                        .unwrap_or(false)
                });
                if file_name == "root-ca.key" || in_ssh_dir {
                    return Err(DesktopHostError::new(
                        "capture.map_local_forbidden",
                        "出于安全考虑，禁止将私钥或 .ssh 目录文件用于 Map Local",
                        "Refusing to expose private key or .ssh files via Map Local",
                    ));
                }
            }
            RewriteRuleKind::MapRemote => {
                let raw = rule.target_url.as_deref().unwrap_or("").trim();
                let parsed = Url::parse(raw).map_err(|err| {
                    DesktopHostError::new(
                        "capture.invalid_rewrite_rule",
                        format!("Map Remote 目标 URL 无效：{err}"),
                        format!("Invalid Map Remote target URL: {err}"),
                    )
                })?;
                if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
                    return Err(DesktopHostError::new(
                        "capture.invalid_rewrite_rule",
                        "Map Remote 仅支持带主机名的 http:// 或 https:// 地址",
                        "Map Remote target URL must use http:// or https:// with a host",
                    ));
                }
                if !parsed.username().is_empty() || parsed.password().is_some() {
                    return Err(DesktopHostError::new(
                        "capture.invalid_rewrite_rule",
                        "Map Remote 目标 URL 禁止嵌入账号密码",
                        "Do not embed credentials inside Map Remote target URL",
                    ));
                }
            }
            RewriteRuleKind::Rewrite => {
                if rule.actions.is_empty() {
                    return Err(DesktopHostError::new(
                        "capture.invalid_rewrite_rule",
                        "Rewrite 规则至少需要配置一条改写动作",
                        "Rewrite rule requires at least one action",
                    ));
                }
                for action in &rule.actions {
                    match action {
                        RewriteAction::SetRequestHeader { key, .. }
                        | RewriteAction::RemoveRequestHeader { key }
                        | RewriteAction::SetResponseHeader { key, .. }
                        | RewriteAction::RemoveResponseHeader { key }
                        | RewriteAction::SetQueryParam { key, .. }
                        | RewriteAction::RemoveQueryParam { key } => {
                            if key.trim().is_empty() {
                                return Err(DesktopHostError::new(
                                    "capture.invalid_rewrite_rule",
                                    "改写动作的键名不能为空",
                                    "Rewrite action key must not be empty",
                                ));
                            }
                        }
                        RewriteAction::ReplaceRequestBody { search, is_regex, .. }
                        | RewriteAction::ReplaceResponseBody { search, is_regex, .. } => {
                            if search.is_empty() {
                                return Err(DesktopHostError::new(
                                    "capture.invalid_rewrite_rule",
                                    "Body 替换规则的匹配内容不能为空",
                                    "Body replace search pattern must not be empty",
                                ));
                            }
                            if *is_regex {
                                Regex::new(search).map_err(|err| {
                                    DesktopHostError::new(
                                        "capture.invalid_rewrite_rule",
                                        format!("Body 替换正则无效：{err}"),
                                        format!("Invalid body replace regex: {err}"),
                                    )
                                })?;
                            }
                        }
                        RewriteAction::SetResponseStatus { status_code } => {
                            if !(100..=599).contains(status_code) {
                                return Err(DesktopHostError::new(
                                    "capture.invalid_rewrite_rule",
                                    "响应状态码必须在 100–599 之间",
                                    "Response status code must be between 100 and 599",
                                ));
                            }
                        }
                    }
                }
            }
        }

        Ok(())
    }

    /// Finds the first enabled rule matching `method` and `full_url`.
    #[must_use]
    pub fn match_request(&self, method: &str, full_url: &str) -> Option<CaptureRewriteRule> {
        let guard = self.rules.read().ok()?;
        guard
            .iter()
            .find(|c| {
                c.spec.enabled
                    && method_matches_rule(&c.spec, method)
                    && c.url_matcher.is_match(full_url)
            })
            .map(|c| c.spec.clone())
    }

    /// Applies request-phase rewrite actions using precompiled regexes when available.
    pub fn apply_request_actions_for_rule(
        &self,
        rule: &CaptureRewriteRule,
        headers: &mut BTreeMap<String, String>,
        query_string: &mut String,
        body: &mut Vec<u8>,
    ) {
        let guard = self.rules.read().ok();
        let compiled_map = guard
            .as_ref()
            .and_then(|g| g.iter().find(|c| c.spec.id == rule.id))
            .map(|c| &c.body_regexes);
        apply_request_actions_inner(&rule.actions, compiled_map, headers, query_string, body);
    }

    /// Applies response-phase rewrite actions using precompiled regexes and decoding status.
    pub fn apply_response_actions_for_rule(
        &self,
        rule: &CaptureRewriteRule,
        status_code: &mut u16,
        headers: &mut BTreeMap<String, String>,
        body: &mut Vec<u8>,
        body_decoded: bool,
        is_head_request: bool,
    ) -> (bool, bool) {
        let guard = self.rules.read().ok();
        let compiled_map = guard
            .as_ref()
            .and_then(|g| g.iter().find(|c| c.spec.id == rule.id))
            .map(|c| &c.body_regexes);
        apply_response_actions_inner(
            &rule.actions,
            compiled_map,
            status_code,
            headers,
            body,
            body_decoded,
            is_head_request,
        )
    }

    /// Returns `true` when `rule` contains any response-phase rewrite action.
    #[must_use]
    pub fn has_response_actions(rule: &CaptureRewriteRule) -> bool {
        rule.actions.iter().any(|a| {
            matches!(
                a,
                RewriteAction::SetResponseHeader { .. }
                    | RewriteAction::RemoveResponseHeader { .. }
                    | RewriteAction::ReplaceResponseBody { .. }
                    | RewriteAction::SetResponseStatus { .. }
            )
        })
    }

    /// Computes rewritten target URL for `MapLocalMock` rules.
    pub fn apply_map_local_mock(
        rule: &CaptureRewriteRule,
        orig_path: &str,
        orig_query: &str,
        fallback_mock_port: Option<u16>,
    ) -> Result<UrlRewriteOutcome, DesktopHostError> {
        let port = rule
            .mock_port
            .filter(|&p| p >= 1024)
            .or(fallback_mock_port.filter(|&p| p >= 1024))
            .ok_or_else(|| {
                DesktopHostError::new(
                    "capture.mock_not_running",
                    "未检测到运行中的本地 Mock 端口，请先在「Mock 服务」中启动服务",
                    "No running local Mock server port found; start Mock Service first",
                )
            })?;
        let path = rule
            .mock_path_override
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|p| {
                if p.starts_with('/') {
                    p.to_string()
                } else {
                    format!("/{p}")
                }
            })
            .unwrap_or_else(|| orig_path.to_string());
        Ok(UrlRewriteOutcome {
            scheme: "http".to_string(),
            host: "127.0.0.1".to_string(),
            port,
            path,
            query: orig_query.to_string(),
        })
    }

    /// Computes rewritten target URL for `MapRemote` rules, preserving original path/query when
    /// target URL specifies only an origin or prefix.
    pub fn apply_map_remote(
        rule: &CaptureRewriteRule,
        orig_path: &str,
        orig_query: &str,
    ) -> Result<UrlRewriteOutcome, DesktopHostError> {
        let raw = rule.target_url.as_deref().unwrap_or("").trim();
        let target = Url::parse(raw).map_err(|err| {
            DesktopHostError::new(
                "capture.invalid_rewrite_rule",
                format!("Map Remote 目标 URL 无效：{err}"),
                format!("Invalid Map Remote target URL: {err}"),
            )
        })?;
        let scheme = target.scheme().to_string();
        let host = target.host_str().unwrap_or("").to_string();
        let default_port = if scheme == "https" { 443 } else { 80 };
        let port = target.port_or_known_default().unwrap_or(default_port);

        let target_path = target.path();
        let path = if target_path.is_empty() || target_path == "/" {
            orig_path.to_string()
        } else {
            let trimmed_prefix = target_path.trim_end_matches('/');
            let suffix = if orig_path.starts_with('/') {
                orig_path
            } else {
                ""
            };
            format!("{trimmed_prefix}{suffix}")
        };
        let query = match target.query() {
            Some(tq) if !tq.is_empty() && !orig_query.is_empty() => format!("{orig_query}&{tq}"),
            Some(tq) if !tq.is_empty() => tq.to_string(),
            _ => orig_query.to_string(),
        };

        Ok(UrlRewriteOutcome {
            scheme,
            host,
            port,
            path,
            query,
        })
    }

    /// Applies request-phase rewrite actions (headers, query string, body).
    pub fn apply_request_actions(
        actions: &[RewriteAction],
        headers: &mut BTreeMap<String, String>,
        query_string: &mut String,
        body: &mut Vec<u8>,
    ) {
        apply_request_actions_inner(actions, None, headers, query_string, body);
    }

    /// Applies response-phase rewrite actions with explicit decode state and `HEAD` handling.
    ///
    /// Returns `(headers_or_status_touched, body_changed)`. Never runs body substitutions or
    /// strips `Content-Encoding` when `body_decoded` is `false`.
    pub fn apply_response_actions_checked(
        actions: &[RewriteAction],
        status_code: &mut u16,
        headers: &mut BTreeMap<String, String>,
        body: &mut Vec<u8>,
        body_decoded: bool,
        is_head_request: bool,
    ) -> (bool, bool) {
        apply_response_actions_inner(
            actions,
            None,
            status_code,
            headers,
            body,
            body_decoded,
            is_head_request,
        )
    }

    /// Applies response-phase rewrite actions (status code, headers, body).
    pub fn apply_response_actions(
        actions: &[RewriteAction],
        status_code: &mut u16,
        headers: &mut BTreeMap<String, String>,
        decoded_body: &mut Vec<u8>,
    ) -> bool {
        let (touched, body_changed) = apply_response_actions_inner(
            actions,
            None,
            status_code,
            headers,
            decoded_body,
            true,
            false,
        );
        touched || body_changed
    }
}

fn apply_request_actions_inner(
    actions: &[RewriteAction],
    compiled_regexes: Option<&HashMap<usize, Regex>>,
    headers: &mut BTreeMap<String, String>,
    query_string: &mut String,
    body: &mut Vec<u8>,
) {
    let mut body_changed = false;
    for (idx, action) in actions.iter().enumerate() {
        match action {
            RewriteAction::SetRequestHeader { key, value } => {
                remove_header_ci(headers, key);
                headers.insert(key.trim().to_string(), value.clone());
            }
            RewriteAction::RemoveRequestHeader { key } => {
                remove_header_ci(headers, key);
            }
            RewriteAction::SetQueryParam { key, value } => {
                let mut pairs = parse_query_pairs(query_string);
                let mut updated = false;
                for (k, v) in &mut pairs {
                    if k == key {
                        *v = value.clone();
                        updated = true;
                    }
                }
                if !updated {
                    pairs.push((key.clone(), value.clone()));
                }
                *query_string = encode_query_pairs(&pairs);
            }
            RewriteAction::RemoveQueryParam { key } => {
                let pairs: Vec<(String, String)> = parse_query_pairs(query_string)
                    .into_iter()
                    .filter(|(k, _)| k != key)
                    .collect();
                *query_string = encode_query_pairs(&pairs);
            }
            RewriteAction::ReplaceRequestBody {
                search,
                replacement,
                is_regex,
            } => {
                if let Ok(text) = std::str::from_utf8(body) {
                    let next = apply_text_replace(
                        text,
                        search,
                        replacement,
                        *is_regex,
                        compiled_regexes.and_then(|m| m.get(&idx)),
                    );
                    if next != text {
                        *body = next.into_bytes();
                        body_changed = true;
                    }
                }
            }
            _ => {}
        }
    }
    if body_changed {
        *headers = sanitize_headers_after_body_edit(headers, body.len(), true);
    }
}

fn apply_response_actions_inner(
    actions: &[RewriteAction],
    compiled_regexes: Option<&HashMap<usize, Regex>>,
    status_code: &mut u16,
    headers: &mut BTreeMap<String, String>,
    body: &mut Vec<u8>,
    body_decoded: bool,
    is_head_request: bool,
) -> (bool, bool) {
    let mut touched_meta = false;
    let mut body_changed = false;
    for (idx, action) in actions.iter().enumerate() {
        match action {
            RewriteAction::SetResponseStatus { status_code: sc } => {
                *status_code = *sc;
                touched_meta = true;
            }
            RewriteAction::SetResponseHeader { key, value } => {
                remove_header_ci(headers, key);
                headers.insert(key.trim().to_string(), value.clone());
                touched_meta = true;
            }
            RewriteAction::RemoveResponseHeader { key } => {
                remove_header_ci(headers, key);
                touched_meta = true;
            }
            RewriteAction::ReplaceResponseBody {
                search,
                replacement,
                is_regex,
            } if body_decoded => {
                if let Ok(text) = std::str::from_utf8(body) {
                    let next = apply_text_replace(
                        text,
                        search,
                        replacement,
                        *is_regex,
                        compiled_regexes.and_then(|m| m.get(&idx)),
                    );
                    if next != text {
                        *body = next.into_bytes();
                        body_changed = true;
                    }
                }
            }
            _ => {}
        }
    }
    if touched_meta || body_changed {
        *headers = sanitize_headers_for_status(
            headers,
            Some(*status_code),
            is_head_request,
            body.len(),
            body_decoded,
        );
    }
    (touched_meta, body_changed)
}

fn compile_pattern(pattern: &str, is_regex: bool) -> Result<Regex, DesktopHostError> {
    let trimmed = pattern.trim();
    if is_regex {
        Regex::new(trimmed).map_err(|err| {
            DesktopHostError::new(
                "capture.invalid_rewrite_rule",
                format!("改包规则正则无效：{err}"),
                format!("Invalid rewrite rule regex: {err}"),
            )
        })
    } else {
        let escaped = regex::escape(trimmed).replace(r"\*", ".*");
        Regex::new(&format!("(?i)^{escaped}$")).map_err(|err| {
            DesktopHostError::new(
                "capture.invalid_rewrite_rule",
                format!("改包规则通配符编译失败：{err}"),
                format!("Failed to compile rewrite wildcard pattern: {err}"),
            )
        })
    }
}

fn method_matches_rule(rule: &CaptureRewriteRule, method: &str) -> bool {
    rule.methods.is_empty()
        || rule
            .methods
            .iter()
            .any(|m| m.trim().eq_ignore_ascii_case(method))
}

fn remove_header_ci(headers: &mut BTreeMap<String, String>, key: &str) {
    let target = key.trim().to_ascii_lowercase();
    headers.retain(|k, _| k.to_ascii_lowercase() != target);
}

fn parse_query_pairs(qs: &str) -> Vec<(String, String)> {
    if qs.trim().is_empty() {
        return Vec::new();
    }
    url::form_urlencoded::parse(qs.as_bytes())
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect()
}

fn encode_query_pairs(pairs: &[(String, String)]) -> String {
    let mut ser = url::form_urlencoded::Serializer::new(String::new());
    for (k, v) in pairs {
        ser.append_pair(k, v);
    }
    ser.finish()
}

fn apply_text_replace(
    text: &str,
    search: &str,
    replacement: &str,
    is_regex: bool,
    compiled: Option<&Regex>,
) -> String {
    if is_regex {
        if let Some(re) = compiled {
            return re.replace_all(text, replacement).into_owned();
        }
        if let Ok(re) = Regex::new(search) {
            return re.replace_all(text, replacement).into_owned();
        }
        text.to_string()
    } else {
        text.replace(search, replacement)
    }
}

/// Infers a sensible `Content-Type` header for a `MapLocalFile` response path.
#[must_use]
pub fn infer_content_type_for_path(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".json") {
        "application/json; charset=utf-8"
    } else if lower.ends_with(".html") || lower.ends_with(".htm") {
        "text/html; charset=utf-8"
    } else if lower.ends_with(".js") || lower.ends_with(".mjs") {
        "application/javascript; charset=utf-8"
    } else if lower.ends_with(".css") {
        "text/css; charset=utf-8"
    } else if lower.ends_with(".xml") {
        "application/xml; charset=utf-8"
    } else if lower.ends_with(".txt") || lower.ends_with(".log") {
        "text/plain; charset=utf-8"
    } else if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else {
        "application/octet-stream"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_and_matches_map_local_mock_and_map_remote() {
        let engine = RewriteEngine::new();
        let mock_rule = CaptureRewriteRule {
            id: "r1".to_string(),
            name: "HijackOrders".to_string(),
            enabled: true,
            kind: RewriteRuleKind::MapLocalMock,
            url_pattern: "https://api.example.com/orders*".to_string(),
            is_regex: false,
            methods: vec!["GET".to_string()],
            target_url: None,
            local_file_path: None,
            mock_port: Some(9000),
            mock_path_override: Some("/orders".to_string()),
            actions: vec![],
            sort_order: 1,
        };
        let remote_rule = CaptureRewriteRule {
            id: "r2".to_string(),
            name: "ToStaging".to_string(),
            enabled: true,
            kind: RewriteRuleKind::MapRemote,
            url_pattern: "https://prod.example.com/*".to_string(),
            is_regex: false,
            methods: vec![],
            target_url: Some("https://staging.example.com:8443/v".to_string()),
            local_file_path: None,
            mock_port: None,
            mock_path_override: None,
            actions: vec![],
            sort_order: 2,
        };
        engine.replace_rules(vec![remote_rule.clone(), mock_rule.clone()]).unwrap();

        let hit = engine
            .match_request("GET", "https://api.example.com/orders?id=1")
            .expect("mock rule match");
        assert_eq!(hit.id, "r1");
        let mapped = RewriteEngine::apply_map_local_mock(&hit, "/orders", "id=1", None).unwrap();
        assert_eq!(mapped.scheme, "http");
        assert_eq!(mapped.host, "127.0.0.1");
        assert_eq!(mapped.port, 9000);
        assert_eq!(mapped.path, "/orders");
        assert_eq!(mapped.query, "id=1");

        let remote_hit = engine
            .match_request("POST", "https://prod.example.com/users/42")
            .expect("remote rule match");
        let rem = RewriteEngine::apply_map_remote(&remote_hit, "/users/42", "a=1").unwrap();
        assert_eq!(rem.scheme, "https");
        assert_eq!(rem.host, "staging.example.com");
        assert_eq!(rem.port, 8443);
        assert_eq!(rem.path, "/v/users/42");
        assert_eq!(rem.query, "a=1");

        // Rejects embedded credentials in MapRemote URL
        let mut bad = remote_rule;
        bad.target_url = Some("https://user:pass@staging.example.com".to_string());
        assert!(RewriteEngine::validate_rule(&bad).is_err());
    }

    #[test]
    fn rewrites_request_and_response_headers_query_and_body() {
        let actions = vec![
            RewriteAction::SetRequestHeader {
                key: "X-Env".to_string(),
                value: "canary".to_string(),
            },
            RewriteAction::SetQueryParam {
                key: "debug".to_string(),
                value: "1".to_string(),
            },
            RewriteAction::ReplaceRequestBody {
                search: "old".to_string(),
                replacement: "new-value".to_string(),
                is_regex: false,
            },
            RewriteAction::SetResponseStatus { status_code: 201 },
            RewriteAction::SetResponseHeader {
                key: "X-Rewritten".to_string(),
                value: "yes".to_string(),
            },
            RewriteAction::ReplaceResponseBody {
                search: r#""ok":\s*false"#.to_string(),
                replacement: r#""ok":true"#.to_string(),
                is_regex: true,
            },
        ];

        let mut req_headers = BTreeMap::new();
        req_headers.insert("content-type".to_string(), "application/json".to_string());
        let mut qs = "foo=bar".to_string();
        let mut req_body = b"{\"v\":\"old\"}".to_vec();
        RewriteEngine::apply_request_actions(&actions, &mut req_headers, &mut qs, &mut req_body);
        assert_eq!(req_headers.get("X-Env").map(String::as_str), Some("canary"));
        assert!(qs.contains("debug=1"));
        assert_eq!(String::from_utf8(req_body).unwrap(), "{\"v\":\"new-value\"}");

        let mut status = 200u16;
        let mut resp_headers = BTreeMap::new();
        resp_headers.insert("Content-Encoding".to_string(), "gzip".to_string());
        let mut resp_body = b"{\"ok\": false}".to_vec();
        let changed = RewriteEngine::apply_response_actions(
            &actions,
            &mut status,
            &mut resp_headers,
            &mut resp_body,
        );
        assert!(changed);
        assert_eq!(status, 201);
        assert_eq!(resp_headers.get("X-Rewritten").map(String::as_str), Some("yes"));
        assert!(!resp_headers.contains_key("Content-Encoding"));
        assert_eq!(String::from_utf8(resp_body).unwrap(), "{\"ok\":true}");
    }

    #[test]
    fn map_local_file_validation_rejects_unsafe_paths() {
        let base_rule = |fp: &str| CaptureRewriteRule {
            id: "ml-1".to_string(),
            name: "LocalFile".to_string(),
            enabled: true,
            kind: RewriteRuleKind::MapLocalFile,
            url_pattern: "*/file*".to_string(),
            is_regex: false,
            methods: vec![],
            target_url: None,
            local_file_path: Some(fp.to_string()),
            mock_port: None,
            mock_path_override: None,
            actions: vec![],
            sort_order: 1,
        };

        for bad in [
            "relative/path.json",
            "/tmp/../etc/passwd",
            "/Users/alice/.ssh/id_rsa",
            "/tmp/ca/root-ca.key",
            "/tmp/bad\0name.json",
        ] {
            let err = RewriteEngine::validate_rule(&base_rule(bad)).unwrap_err();
            assert_eq!(err.code, "capture.map_local_forbidden", "expected forbidden for {bad}");
        }

        assert!(RewriteEngine::validate_rule(&base_rule("/tmp/safe-mock.json")).is_ok());
    }

    #[test]
    fn rejects_zero_mock_port_and_preserves_encoding_when_undecoded() {
        let zero_port = CaptureRewriteRule {
            id: "ml-0".to_string(),
            name: "ZeroPort".to_string(),
            enabled: true,
            kind: RewriteRuleKind::MapLocalMock,
            url_pattern: "*/api*".to_string(),
            is_regex: false,
            methods: vec![],
            target_url: None,
            local_file_path: None,
            mock_port: Some(0),
            mock_path_override: None,
            actions: vec![],
            sort_order: 1,
        };
        assert_eq!(
            RewriteEngine::validate_rule(&zero_port).unwrap_err().code,
            "capture.invalid_rewrite_rule"
        );

        let mut status = 200u16;
        let mut hdrs = BTreeMap::new();
        hdrs.insert("Content-Encoding".to_string(), "zstd".to_string());
        let mut body = vec![0x28, 0xb5, 0x2f, 0xfd];
        let actions = vec![
            RewriteAction::SetResponseHeader {
                key: "X-Tag".to_string(),
                value: "1".to_string(),
            },
            RewriteAction::ReplaceResponseBody {
                search: "a".to_string(),
                replacement: "b".to_string(),
                is_regex: false,
            },
        ];
        let (meta_touched, body_changed) = RewriteEngine::apply_response_actions_checked(
            &actions,
            &mut status,
            &mut hdrs,
            &mut body,
            false,
            false,
        );
        assert!(meta_touched);
        assert!(!body_changed);
        assert_eq!(hdrs.get("Content-Encoding").map(String::as_str), Some("zstd"));
        assert_eq!(hdrs.get("X-Tag").map(String::as_str), Some("1"));
    }
}

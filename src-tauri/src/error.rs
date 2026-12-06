//! Structured bilingual error envelope and sanitization helpers for the desktop host.

use std::fmt;

use serde::{Deserialize, Serialize};
use simmock_template::BilingualError;

/// Structured bilingual error returned across all Tauri IPC commands.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DesktopHostError {
    /// Stable dotted error code (for example `"desktop.port_in_use"`).
    pub code: String,
    /// Simplified Chinese diagnostic message (secret-scrubbed).
    pub message_zh: String,
    /// English diagnostic message (strictly ASCII and secret-scrubbed).
    pub message_en: String,
    /// Optional diagnostic detail string (secret-scrubbed).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<String>,
}

impl DesktopHostError {
    /// Creates a new [`DesktopHostError`], automatically scrubbing secrets and enforcing ASCII on `message_en`.
    #[must_use]
    pub fn new(
        code: impl Into<String>,
        message_zh: impl Into<String>,
        message_en: impl Into<String>,
    ) -> Self {
        let zh = scrub_sensitive_text(&message_zh.into());
        let en = sanitize_ascii(&scrub_sensitive_text(&message_en.into()));
        Self {
            code: code.into(),
            message_zh: zh,
            message_en: en,
            details: None,
        }
    }

    /// Attaches scrubbed diagnostic details to this error.
    #[must_use]
    pub fn with_details(mut self, details: impl Into<String>) -> Self {
        let scrubbed = scrub_sensitive_text(&details.into());
        if scrubbed.trim().is_empty() {
            self.details = None;
        } else {
            self.details = Some(scrubbed);
        }
        self
    }

    /// Creates a `"desktop.io_error"` from an underlying I/O or OS error.
    #[must_use]
    pub fn io(
        context_zh: impl AsRef<str>,
        context_en: impl AsRef<str>,
        err: impl fmt::Display,
    ) -> Self {
        let raw_err = err.to_string();
        let scrubbed_err = scrub_sensitive_text(&raw_err);
        let ascii_err = sanitize_ascii(&scrubbed_err);
        Self::new(
            "desktop.io_error",
            format!("{}：{scrubbed_err}", context_zh.as_ref()),
            format!("{}: {ascii_err}", context_en.as_ref()),
        )
    }

    /// Creates a `"desktop.invalid_input"` error for rejected arguments or malformed inputs.
    #[must_use]
    pub fn invalid_input(
        message_zh: impl Into<String>,
        message_en: impl Into<String>,
    ) -> Self {
        Self::new("desktop.invalid_input", message_zh, message_en)
    }

    /// Creates a `"desktop.internal_error"` error for unexpected host failures.
    #[must_use]
    pub fn internal(
        message_zh: impl Into<String>,
        message_en: impl Into<String>,
    ) -> Self {
        Self::new("desktop.internal_error", message_zh, message_en)
    }

    /// Creates a `"desktop.port_in_use"` error when a local Mock listener port is unavailable.
    #[must_use]
    pub fn port_in_use(port: u16) -> Self {
        Self::new(
            "desktop.port_in_use",
            format!("本地端口 {port} 已被占用，请在工作区设置中更换端口或停止占用进程后重试"),
            format!(
                "Local port {port} is already in use; choose another port in workspace settings or stop the conflicting process"
            ),
        )
    }

    /// Creates a `"desktop.not_found"` error for missing workspaces, runs, or records.
    #[must_use]
    pub fn not_found(entity_zh: impl AsRef<str>, entity_en: impl AsRef<str>) -> Self {
        Self::new(
            "desktop.not_found",
            format!("未找到{}", entity_zh.as_ref()),
            format!("{} not found", entity_en.as_ref()),
        )
    }

    /// Creates a `"desktop.load_confirm_required"` error gating high-RPS non-loopback load tests.
    #[must_use]
    pub fn load_confirm_required(target: impl AsRef<str>, estimated_rps: u64) -> Self {
        let target = scrub_sensitive_text(target.as_ref());
        let target_en = sanitize_ascii(&target);
        Self::new(
            "desktop.load_confirm_required",
            format!(
                "压测目标 `{target}` 非本机环回地址且预计峰值达到 {estimated_rps} RPS，请二次确认后再启动"
            ),
            format!(
                "Load target `{target_en}` is non-loopback with estimated peak {estimated_rps} RPS; explicit confirmation is required"
            ),
        )
    }

    /// Converts this error into a core [`BilingualError`].
    #[must_use]
    pub fn to_bilingual(&self) -> BilingualError {
        BilingualError::new(
            self.code.clone(),
            self.message_zh.clone(),
            self.message_en.clone(),
        )
    }
}

impl fmt::Display for DesktopHostError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {} / {}", self.code, self.message_en, self.message_zh)
    }
}

impl std::error::Error for DesktopHostError {}

impl From<BilingualError> for DesktopHostError {
    fn from(err: BilingualError) -> Self {
        Self::new(err.code, err.zh, err.en)
    }
}

impl From<DesktopHostError> for BilingualError {
    fn from(err: DesktopHostError) -> Self {
        err.to_bilingual()
    }
}

/// Scrubs credentials, bearer tokens, `smp_` tokens, URL passwords, and sensitive key/value pairs.
#[must_use]
pub fn scrub_sensitive_text(input: &str) -> String {
    let step1 = scrub_url_credentials(input);
    let step2 = scrub_smp_tokens(&step1);
    let step3 = scrub_sensitive_kv(&step2);
    scrub_auth_schemes(&step3)
}

/// Ensures English diagnostic text is strictly ASCII without leaking non-ASCII glyphs or control chars.
#[must_use]
pub fn sanitize_ascii(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\t' | '\n' | '\r' => out.push(' '),
            c if c.is_ascii_control() => {}
            c if c.is_ascii() => out.push(c),
            '：' => out.push_str(": "),
            '，' => out.push_str(", "),
            '；' => out.push_str("; "),
            '。' => out.push('.'),
            '（' => out.push('('),
            '）' => out.push(')'),
            '“' | '”' => out.push('"'),
            '‘' | '’' => out.push('\''),
            '—' | '–' => out.push('-'),
            _ => {
                if !out.ends_with('?') {
                    out.push('?');
                }
            }
        }
    }
    out.trim().to_string()
}

fn is_auth_value_stop(b: u8) -> bool {
    matches!(
        b,
        b' ' | b'\t' | b'\r' | b'\n' | b',' | b';' | b')' | b']' | b'}' | b'"' | b'\''
    )
}

fn scrub_url_credentials(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0;

    while let Some(rel) = input[cursor..].find("://") {
        let scheme_end = cursor + rel + 3;
        out.push_str(&input[cursor..scheme_end]);

        let rest = &input[scheme_end..];
        let auth_limit = rest
            .find(['/', '?', '#', ' ', '\t', '\n', '\r', '"', '\''])
            .unwrap_or(rest.len());
        let authority = &rest[..auth_limit];

        if let Some(at_pos) = authority.rfind('@') {
            let userinfo = &authority[..at_pos];
            if let Some(colon_pos) = userinfo.find(':') {
                out.push_str(&userinfo[..colon_pos]);
                out.push_str(":[REDACTED]");
                out.push_str(&authority[at_pos..]);
            } else {
                out.push_str("[REDACTED]");
                out.push_str(&authority[at_pos..]);
            }
            cursor = scheme_end + auth_limit;
        } else {
            cursor = scheme_end;
        }
    }

    out.push_str(&input[cursor..]);
    out
}

fn scrub_smp_tokens(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        if input[i..].starts_with("smp_") {
            let prev_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
            if prev_ok {
                let mut end = i + 4;
                while end < bytes.len()
                    && (bytes[end].is_ascii_alphanumeric()
                        || matches!(bytes[end], b'.' | b'_' | b'-'))
                {
                    end += 1;
                }
                if end > i + 4 {
                    out.push_str("smp_[REDACTED]");
                    i = end;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap_or_default();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn scrub_auth_schemes(input: &str) -> String {
    let bytes = input.as_bytes();
    let lower = input.to_ascii_lowercase();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        let prev_ok = i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
        let matched = if prev_ok
            && lower[i..].starts_with("bearer")
            && bytes
                .get(i + 6)
                .is_some_and(|&b| matches!(b, b' ' | b'\t'))
        {
            Some(6usize)
        } else if prev_ok
            && lower[i..].starts_with("basic")
            && bytes
                .get(i + 5)
                .is_some_and(|&b| matches!(b, b' ' | b'\t'))
        {
            Some(5usize)
        } else {
            None
        };

        if let Some(scheme_len) = matched {
            let mut val_start = i + scheme_len;
            while val_start < bytes.len() && matches!(bytes[val_start], b' ' | b'\t') {
                val_start += 1;
            }
            if val_start < bytes.len() && !input[val_start..].starts_with("[REDACTED]") {
                let mut val_end = val_start;
                while val_end < bytes.len() && !is_auth_value_stop(bytes[val_end]) {
                    val_end += 1;
                }
                if val_end > val_start {
                    out.push_str(&input[i..val_start]);
                    out.push_str("[REDACTED]");
                    i = val_end;
                    continue;
                }
            }
        }

        let ch = input[i..].chars().next().unwrap_or_default();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

const SENSITIVE_KEYS: &[&str] = &[
    "proxy-authorization",
    "x-simmock-token",
    "authorization",
    "refresh_token",
    "access_token",
    "private_key",
    "set-cookie",
    "x-api-key",
    "password",
    "api_key",
    "api-key",
    "apikey",
    "passwd",
    "secret",
    "cookie",
    "token",
];

fn is_key_boundary(b: u8) -> bool {
    !(b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn scrub_sensitive_kv(input: &str) -> String {
    let bytes = input.as_bytes();
    let lower = input.to_ascii_lowercase();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        // Allow `_` / `-` prefixes (e.g. `db_password`, `x-auth-token`) while keeping a strict
        // trailing boundary so non-secret suffixes like `password_hash` or `prompt_tokens` pass.
        let prev_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
        if prev_ok {
            if let Some(&key) = SENSITIVE_KEYS.iter().find(|&&k| {
                lower[i..].starts_with(k)
                    && bytes
                        .get(i + k.len())
                        .is_none_or(|&next| is_key_boundary(next))
            }) {
                let mut sep_idx = i + key.len();
                // Allow optional closing quote around JSON key name like `"api_key": "..."`.
                if sep_idx < bytes.len() && matches!(bytes[sep_idx], b'"' | b'\'') {
                    sep_idx += 1;
                }
                while sep_idx < bytes.len() && matches!(bytes[sep_idx], b' ' | b'\t') {
                    sep_idx += 1;
                }
                if sep_idx < bytes.len() && matches!(bytes[sep_idx], b'=' | b':') {
                    let mut val_start = sep_idx + 1;
                    while val_start < bytes.len() && matches!(bytes[val_start], b' ' | b'\t') {
                        val_start += 1;
                    }
                    if val_start < bytes.len() {
                        let quote = match bytes[val_start] {
                            b'"' => Some(b'"'),
                            b'\'' => Some(b'\''),
                            _ => None,
                        };
                        if let Some(q) = quote {
                            let content_start = val_start + 1;
                            let mut content_end = content_start;
                            while content_end < bytes.len() {
                                if bytes[content_end] == b'\\' && content_end + 1 < bytes.len() {
                                    content_end += 2;
                                    continue;
                                }
                                if bytes[content_end] == q {
                                    break;
                                }
                                content_end += 1;
                            }
                            if content_end > content_start
                                && &input[content_start..content_end] != "[REDACTED]"
                            {
                                out.push_str(&input[i..=val_start]);
                                out.push_str("[REDACTED]");
                                if content_end < bytes.len() {
                                    out.push(q as char);
                                    i = content_end + 1;
                                } else {
                                    i = bytes.len();
                                }
                                continue;
                            }
                        } else if !input[val_start..].starts_with("[REDACTED]")
                            && !input[val_start..].starts_with("smp_[REDACTED]")
                        {
                            let mut val_end = val_start;
                            while val_end < bytes.len()
                                && !matches!(
                                    bytes[val_end],
                                    b' ' | b'\t'
                                        | b'\n'
                                        | b'\r'
                                        | b','
                                        | b';'
                                        | b'&'
                                        | b'}'
                                        | b')'
                                        | b']'
                                )
                            {
                                val_end += 1;
                            }
                            if val_end > val_start {
                                // Consume two-word auth scheme values like `Authorization: Bearer <token>`.
                                if matches!(key, "authorization" | "proxy-authorization") {
                                    let first_word = &lower[val_start..val_end];
                                    if matches!(first_word, "bearer" | "basic") {
                                        let mut second_start = val_end;
                                        while second_start < bytes.len()
                                            && matches!(bytes[second_start], b' ' | b'\t')
                                        {
                                            second_start += 1;
                                        }
                                        let mut second_end = second_start;
                                        while second_end < bytes.len()
                                            && !matches!(
                                                bytes[second_end],
                                                b' ' | b'\t'
                                                    | b'\n'
                                                    | b'\r'
                                                    | b','
                                                    | b';'
                                                    | b'&'
                                                    | b'}'
                                                    | b')'
                                                    | b']'
                                            )
                                        {
                                            second_end += 1;
                                        }
                                        if second_end > second_start {
                                            val_end = second_end;
                                        }
                                    }
                                }
                                out.push_str(&input[i..val_start]);
                                out.push_str("[REDACTED]");
                                i = val_end;
                                continue;
                            }
                        }
                    }
                }
            }
        }

        let ch = input[i..].chars().next().unwrap_or_default();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_bilingual_error_and_serializes_cleanly() {
        let core_err = BilingualError::new(
            "protocol.secret_leak_detected",
            "检测到明文密钥",
            "Plaintext secret detected",
        );
        let host_err = DesktopHostError::from(core_err.clone());
        assert_eq!(host_err.code, "protocol.secret_leak_detected");
        assert_eq!(host_err.message_zh, "检测到明文密钥");
        assert_eq!(host_err.message_en, "Plaintext secret detected");
        assert!(host_err.details.is_none());

        let json = serde_json::to_value(&host_err).expect("serialize error");
        assert!(json.get("details").is_none());
        assert_eq!(host_err.to_bilingual(), core_err);

        let with_details = host_err.with_details("Authorization: Bearer topsecret123");
        assert_eq!(
            with_details.details.as_deref(),
            Some("Authorization: [REDACTED]")
        );
    }

    #[test]
    fn scrubs_all_secret_patterns_without_leaking_values() {
        let raw = "connect mysql://admin:SuperPass99@127.0.0.1:3306/db failed; \
                   token=smp_live_abcdef123456; Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig; \
                   \"api_key\": \"sk-secret-value\"; x-api-key: key_987654; password=my_pwd";
        let scrubbed = scrub_sensitive_text(raw);

        for leaked in [
            "SuperPass99",
            "smp_live_abcdef123456",
            "eyJhbGciOiJIUzI1NiJ9",
            "sk-secret-value",
            "key_987654",
            "my_pwd",
        ] {
            assert!(
                !scrubbed.contains(leaked),
                "scrubbed text leaked `{leaked}`: {scrubbed}"
            );
        }
        assert!(scrubbed.contains("mysql://admin:[REDACTED]@127.0.0.1:3306/db"));
        assert!(scrubbed.contains("Bearer [REDACTED]"));
        assert!(scrubbed.contains("\"api_key\": \"[REDACTED]\""));
    }

    #[test]
    fn scrubs_prefixed_keys_escaped_quotes_and_extended_auth_tokens() {
        let prefixed = "db_password=Secret123 pg_password: \"Secret456\" client_secret=shh_val \
                        auth_token=tok123 x-auth-token: tok456 mysql_passwd=pwd789 \
                        password_hash=sha256ok prompt_tokens=42";
        let scrubbed_prefixed = scrub_sensitive_text(prefixed);
        for leaked in ["Secret123", "Secret456", "shh_val", "tok123", "tok456", "pwd789"] {
            assert!(
                !scrubbed_prefixed.contains(leaked),
                "prefixed key leaked `{leaked}`: {scrubbed_prefixed}"
            );
        }
        assert!(scrubbed_prefixed.contains("password_hash=sha256ok"));
        assert!(scrubbed_prefixed.contains("prompt_tokens=42"));

        let escaped = r#"{"password": "abc\"def\\ghi", 'secret': 'x\'tail'}"#;
        let scrubbed_escaped = scrub_sensitive_text(escaped);
        for leaked in ["abc", "def", "ghi", "tail"] {
            assert!(
                !scrubbed_escaped.contains(leaked),
                "escaped quote value leaked `{leaked}`: {scrubbed_escaped}"
            );
        }
        assert_eq!(
            scrubbed_escaped,
            r#"{"password": "[REDACTED]", 'secret': '[REDACTED]'}"#
        );

        let auth = "Bearer\tabc:def~123!$@rest, Basic\tuser:pa$s!~99; ok";
        let scrubbed_auth = scrub_sensitive_text(auth);
        for leaked in ["abc", "def", "123", "rest", "user", "pa$s", "99"] {
            assert!(
                !scrubbed_auth.contains(leaked),
                "auth scheme token leaked `{leaked}`: {scrubbed_auth}"
            );
        }
        assert_eq!(scrubbed_auth, "Bearer\t[REDACTED], Basic\t[REDACTED]; ok");
    }

    #[test]
    fn scrubs_truncated_quoted_secrets_at_eof() {
        let trunc_pwd = r#"{"password": "secret_trun"#;
        let scrubbed_pwd = scrub_sensitive_text(trunc_pwd);
        assert_eq!(scrubbed_pwd, r#"{"password": "[REDACTED]"#);
        assert!(!scrubbed_pwd.contains("secret_trun"));
        assert_eq!(scrub_sensitive_text(&scrubbed_pwd), scrubbed_pwd);

        let trunc_key = r#"{"api_key": "sk_trun"#;
        let scrubbed_key = scrub_sensitive_text(trunc_key);
        assert_eq!(scrubbed_key, r#"{"api_key": "[REDACTED]"#);
        assert!(!scrubbed_key.contains("sk_trun"));

        let trunc_single = "{'secret': 'top_secret_val";
        let scrubbed_single = scrub_sensitive_text(trunc_single);
        assert_eq!(scrubbed_single, "{'secret': '[REDACTED]");
        assert!(!scrubbed_single.contains("top_secret_val"));
    }

    #[test]
    fn sanitize_ascii_guarantees_strict_ascii_english_messages() {
        let err = DesktopHostError::new(
            "desktop.io_error",
            "写入失败：权限被拒绝",
            "Write failed：权限被拒绝\u{0000} (path)",
        );
        assert!(err.message_en.is_ascii());
        assert!(!err.message_en.contains('权'));
        assert!(!err.message_en.contains('\0'));
        assert!(err.message_en.contains("Write failed: "));
    }

    #[test]
    fn helper_constructors_emit_expected_codes() {
        assert_eq!(DesktopHostError::port_in_use(8787).code, "desktop.port_in_use");
        assert_eq!(
            DesktopHostError::not_found("工作区", "Workspace").code,
            "desktop.not_found"
        );
        assert_eq!(
            DesktopHostError::invalid_input("参数无效", "Invalid input").code,
            "desktop.invalid_input"
        );
        assert_eq!(
            DesktopHostError::internal("内部错误", "Internal error").code,
            "desktop.internal_error"
        );
        assert_eq!(
            DesktopHostError::io("读取失败", "Read failed", "permission denied").code,
            "desktop.io_error"
        );
        let confirm = DesktopHostError::load_confirm_required("https://api.example.com", 2500);
        assert_eq!(confirm.code, "desktop.load_confirm_required");
        assert!(confirm.message_en.contains("2500 RPS"));
    }
}

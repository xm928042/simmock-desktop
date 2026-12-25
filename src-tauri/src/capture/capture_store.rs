//! Private SQLite (WAL) persistence, FIFO retention, multi-dimensional query filtering,
//! breakpoint/settings/snapshot CRUD, and HAR 1.2 export/import for captured traffic.

use std::collections::BTreeMap;

use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine;
use chrono::{DateTime, TimeZone, Utc};
use regex::Regex;
use serde_json::{json, Value};
use sqlx::{QueryBuilder, Row, Sqlite, SqlitePool};
use uuid::Uuid;

use crate::capture::types::{
    classify_resource_type, redact_headers, CaptureBreakpointRule, CaptureEntryDetail,
    CaptureEntryRecord, CaptureEntrySummary, CaptureListFilter, CaptureRewriteRule, CaptureSettings,
    CaptureTiming, CapturedWsFrame, InterceptPhase, RewriteAction, RewriteRuleKind,
    SysProxySnapshot, TlsCaptureState,
};
use crate::error::DesktopHostError;

const DEFAULT_LIST_LIMIT: usize = 500;
const MAX_LIST_LIMIT: usize = 10_000;

/// Persistent SQLite WAL store for captured traffic, breakpoints, settings, and proxy snapshots.
#[derive(Debug, Clone)]
pub struct CaptureStore {
    pool: SqlitePool,
}

impl CaptureStore {
    /// Initializes all capture tables and indexes on the shared application-private SQLite pool.
    pub async fn init(pool: SqlitePool) -> Result<Self, DesktopHostError> {
        let store = Self { pool };
        store.init_tables().await?;
        Ok(store)
    }

    async fn init_tables(&self) -> Result<(), DesktopHostError> {
        const DDL_STATEMENTS: [&str; 10] = [
            "CREATE TABLE IF NOT EXISTS capture_entries (
                id TEXT PRIMARY KEY NOT NULL,
                seq_no INTEGER NOT NULL,
                scheme TEXT NOT NULL,
                host TEXT NOT NULL,
                port INTEGER NOT NULL,
                method TEXT NOT NULL,
                path TEXT NOT NULL,
                query_string TEXT NOT NULL DEFAULT '',
                status_code INTEGER,
                reason TEXT NOT NULL DEFAULT '',
                protocol TEXT NOT NULL DEFAULT 'HTTP/1.1',
                content_type TEXT NOT NULL DEFAULT '',
                resource_type TEXT NOT NULL DEFAULT 'other',
                tls_state TEXT NOT NULL DEFAULT 'plain_http',
                is_replay INTEGER NOT NULL DEFAULT 0,
                intercepted_phase TEXT,
                error_code TEXT,
                error_message TEXT,
                request_size INTEGER NOT NULL DEFAULT 0,
                response_size INTEGER NOT NULL DEFAULT 0,
                duration_ms REAL NOT NULL DEFAULT 0,
                started_at_ms INTEGER NOT NULL,
                timing_json TEXT NOT NULL DEFAULT '{}',
                client_addr TEXT NOT NULL DEFAULT '',
                remote_ip TEXT NOT NULL DEFAULT '',
                upstream_proxy_used TEXT,
                request_headers_json TEXT NOT NULL DEFAULT '{}',
                response_headers_json TEXT NOT NULL DEFAULT '{}',
                request_body_blob BLOB NOT NULL DEFAULT X'',
                response_body_blob BLOB NOT NULL DEFAULT X'',
                request_body_is_base64 INTEGER NOT NULL DEFAULT 0,
                response_body_is_base64 INTEGER NOT NULL DEFAULT 0,
                req_truncated INTEGER NOT NULL DEFAULT 0,
                resp_truncated INTEGER NOT NULL DEFAULT 0,
                is_binary INTEGER NOT NULL DEFAULT 0,
                matched_rule TEXT,
                ws_frames_json TEXT NOT NULL DEFAULT '[]'
            )",
            "CREATE INDEX IF NOT EXISTS idx_capture_entries_seq ON capture_entries (seq_no DESC)",
            "CREATE INDEX IF NOT EXISTS idx_capture_entries_started ON capture_entries (started_at_ms DESC)",
            "CREATE INDEX IF NOT EXISTS idx_capture_entries_host_path ON capture_entries (host, path)",
            "CREATE INDEX IF NOT EXISTS idx_capture_entries_status ON capture_entries (status_code)",
            "CREATE INDEX IF NOT EXISTS idx_capture_entries_flags ON capture_entries (is_replay, intercepted_phase)",
            "CREATE TABLE IF NOT EXISTS capture_breakpoints (
                id TEXT PRIMARY KEY NOT NULL,
                name TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                url_pattern TEXT NOT NULL,
                is_regex INTEGER NOT NULL DEFAULT 0,
                methods_json TEXT NOT NULL DEFAULT '[]',
                break_request INTEGER NOT NULL DEFAULT 1,
                break_response INTEGER NOT NULL DEFAULT 0,
                status_filter TEXT,
                sort_order INTEGER NOT NULL DEFAULT 0
            )",
            "CREATE TABLE IF NOT EXISTS capture_settings (
                singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
                settings_json TEXT NOT NULL
            )",
            "CREATE TABLE IF NOT EXISTS sys_proxy_snapshots (
                id TEXT PRIMARY KEY NOT NULL,
                platform TEXT NOT NULL,
                service_or_scope TEXT NOT NULL,
                original_state_json TEXT NOT NULL,
                captured_port INTEGER NOT NULL,
                upstream_proxy_url TEXT,
                active INTEGER NOT NULL DEFAULT 1,
                created_at_utc TEXT NOT NULL
            )",
            "CREATE TABLE IF NOT EXISTS capture_rewrite_rules (
                id TEXT PRIMARY KEY NOT NULL,
                name TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                kind TEXT NOT NULL,
                url_pattern TEXT NOT NULL,
                is_regex INTEGER NOT NULL DEFAULT 0,
                methods_json TEXT NOT NULL DEFAULT '[]',
                target_url TEXT,
                local_file_path TEXT,
                mock_port INTEGER,
                mock_path_override TEXT,
                actions_json TEXT NOT NULL DEFAULT '[]',
                sort_order INTEGER NOT NULL DEFAULT 0
            )",
        ];

        for stmt in DDL_STATEMENTS {
            sqlx::query(stmt).execute(&self.pool).await.map_err(|err| {
                DesktopHostError::new(
                    "capture.db_error",
                    format!("初始化抓包数据表失败：{err}"),
                    format!("Failed to initialize capture SQLite schema: {err}"),
                )
            })?;
        }

        // Idempotent migration for pre-existing databases lacking new columns.
        let cols = sqlx::query("PRAGMA table_info(capture_entries)")
            .fetch_all(&self.pool)
            .await
            .map_err(map_db_err("检查抓包表列失败", "Failed to inspect capture_entries columns"))?;
        let has_matched_rule = cols.iter().any(|r| r.get::<String, _>("name") == "matched_rule");
        let has_ws_frames = cols.iter().any(|r| r.get::<String, _>("name") == "ws_frames_json");
        if !has_matched_rule {
            sqlx::query("ALTER TABLE capture_entries ADD COLUMN matched_rule TEXT")
                .execute(&self.pool)
                .await
                .map_err(map_db_err("升级 matched_rule 列失败", "Failed to add matched_rule column"))?;
        }
        if !has_ws_frames {
            sqlx::query("ALTER TABLE capture_entries ADD COLUMN ws_frames_json TEXT NOT NULL DEFAULT '[]'")
                .execute(&self.pool)
                .await
                .map_err(map_db_err("升级 ws_frames_json 列失败", "Failed to add ws_frames_json column"))?;
        }
        Ok(())
    }

    /// Returns the next monotonic sequence number persisted in `capture_entries`.
    pub async fn max_seq_no(&self) -> Result<i64, DesktopHostError> {
        let row = sqlx::query("SELECT COALESCE(MAX(seq_no), 0) AS max_seq FROM capture_entries")
            .fetch_one(&self.pool)
            .await
            .map_err(map_db_err("查询抓包序号失败", "Failed to query max capture sequence"))?;
        Ok(row.get::<i64, _>("max_seq"))
    }

    /// Inserts a batch of captured records inside a single SQLite transaction and FIFO-trims oldest rows.
    pub async fn insert_entries_batch(
        &self,
        entries: &[CaptureEntryRecord],
        max_rows: usize,
    ) -> Result<(), DesktopHostError> {
        if entries.is_empty() {
            return Ok(());
        }
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(map_db_err("开启抓包批写事务失败", "Failed to begin capture batch transaction"))?;

        for record in entries {
            let d = &record.detail;
            let s = &d.summary;
            let timing_json = serde_json::to_string(&d.timing).unwrap_or_else(|_| "{}".to_string());
            let req_headers_json =
                serde_json::to_string(&d.request_headers).unwrap_or_else(|_| "{}".to_string());
            let resp_headers_json =
                serde_json::to_string(&d.response_headers).unwrap_or_else(|_| "{}".to_string());
            let tls_str = tls_state_to_str(s.tls_state);
            let intercept_str = s.intercepted_phase.map(intercept_phase_to_str);
            let ws_frames_json = serde_json::to_string(&d.ws_frames).unwrap_or_else(|_| "[]".to_string());

            sqlx::query(
                "INSERT OR REPLACE INTO capture_entries (
                    id, seq_no, scheme, host, port, method, path, query_string,
                    status_code, reason, protocol, content_type, resource_type, tls_state,
                    is_replay, intercepted_phase, error_code, error_message,
                    request_size, response_size, duration_ms, started_at_ms, timing_json,
                    client_addr, remote_ip, upstream_proxy_used,
                    request_headers_json, response_headers_json,
                    request_body_blob, response_body_blob,
                    request_body_is_base64, response_body_is_base64,
                    req_truncated, resp_truncated, is_binary,
                    matched_rule, ws_frames_json
                ) VALUES (
                    ?, ?, ?, ?, ?, ?, ?, ?,
                    ?, ?, ?, ?, ?, ?,
                    ?, ?, ?, ?,
                    ?, ?, ?, ?, ?,
                    ?, ?, ?,
                    ?, ?,
                    ?, ?,
                    ?, ?,
                    ?, ?, ?,
                    ?, ?
                )",
            )
            .bind(&s.id)
            .bind(s.seq_no)
            .bind(&s.scheme)
            .bind(&s.host)
            .bind(i64::from(s.port))
            .bind(&s.method)
            .bind(&s.path)
            .bind(&s.query_string)
            .bind(s.status_code.map(i64::from))
            .bind(&d.reason)
            .bind(&d.protocol)
            .bind(&s.content_type)
            .bind(&s.resource_type)
            .bind(tls_str)
            .bind(i64::from(s.is_replay))
            .bind(intercept_str)
            .bind(s.error_code.as_deref())
            .bind(d.error_message.as_deref())
            .bind(s.request_size as i64)
            .bind(s.response_size as i64)
            .bind(s.duration_ms)
            .bind(s.started_at_ms)
            .bind(timing_json)
            .bind(&d.client_addr)
            .bind(&d.remote_ip)
            .bind(d.upstream_proxy_used.as_deref())
            .bind(req_headers_json)
            .bind(resp_headers_json)
            .bind(&record.request_body_blob)
            .bind(&record.response_body_blob)
            .bind(i64::from(d.request_body_is_base64))
            .bind(i64::from(d.response_body_is_base64))
            .bind(i64::from(s.req_truncated))
            .bind(i64::from(s.resp_truncated))
            .bind(i64::from(s.is_binary))
            .bind(s.matched_rule.as_deref())
            .bind(ws_frames_json)
            .execute(&mut *tx)
            .await
            .map_err(map_db_err("写入抓包记录失败", "Failed to insert capture entry"))?;
        }

        if max_rows > 0 {
            sqlx::query(
                "DELETE FROM capture_entries WHERE seq_no NOT IN (
                    SELECT seq_no FROM capture_entries ORDER BY seq_no DESC LIMIT ?
                )",
            )
            .bind(max_rows as i64)
            .execute(&mut *tx)
            .await
            .map_err(map_db_err("裁剪超限抓包记录失败", "Failed to FIFO-trim capture entries"))?;
        }

        tx.commit()
            .await
            .map_err(map_db_err("提交抓包批写事务失败", "Failed to commit capture batch transaction"))?;
        Ok(())
    }

    /// Queries lightweight summaries honoring multi-dimensional filters and pagination.
    pub async fn list_entries(
        &self,
        filter: &CaptureListFilter,
    ) -> Result<Vec<CaptureEntrySummary>, DesktopHostError> {
        let mut qb = QueryBuilder::<Sqlite>::new(
            "SELECT id, seq_no, scheme, host, port, method, path, query_string,
                    status_code, content_type, resource_type, tls_state,
                    is_replay, intercepted_phase, error_code,
                    request_size, response_size, duration_ms, started_at_ms,
                    req_truncated, resp_truncated, is_binary, matched_rule, ws_frames_json",
        );
        if filter.search_body {
            qb.push(", request_body_blob, response_body_blob");
        }
        qb.push(" FROM capture_entries WHERE 1 = 1");

        if let Some(host_focus) = filter.host_focus.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            qb.push(" AND LOWER(host) = LOWER(")
                .push_bind(host_focus)
                .push(")");
        }
        if filter.only_replayed {
            qb.push(" AND is_replay = 1");
        }
        if filter.only_intercepted {
            qb.push(" AND intercepted_phase IS NOT NULL");
        }
        if !filter.protocols.is_empty() {
            qb.push(" AND LOWER(scheme) IN (");
            let mut sep = qb.separated(", ");
            for proto in &filter.protocols {
                sep.push_bind(proto.trim().to_ascii_lowercase());
            }
            sep.push_unseparated(")");
        }
        if !filter.resource_types.is_empty() {
            qb.push(" AND LOWER(resource_type) IN (");
            let mut sep = qb.separated(", ");
            for rt in &filter.resource_types {
                sep.push_bind(rt.trim().to_ascii_lowercase());
            }
            sep.push_unseparated(")");
        }
        if !filter.methods.is_empty() {
            qb.push(" AND UPPER(method) IN (");
            let mut sep = qb.separated(", ");
            for method in &filter.methods {
                sep.push_bind(method.trim().to_ascii_uppercase());
            }
            sep.push_unseparated(")");
        }

        let kw = filter
            .keyword
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let regex_filter = if filter.is_regex {
            if let Some(pat) = kw {
                Some(Regex::new(pat).map_err(|err| {
                    DesktopHostError::new(
                        "capture.invalid_filter_regex",
                        format!("过滤正则无效：{err}"),
                        format!("Invalid filter regex: {err}"),
                    )
                })?)
            } else {
                None
            }
        } else {
            None
        };

        qb.push(" ORDER BY seq_no DESC");

        let rows = qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(map_db_err("查询抓包列表失败", "Failed to query capture entries"))?;

        let limit = filter
            .limit
            .unwrap_or(DEFAULT_LIST_LIMIT)
            .clamp(1, MAX_LIST_LIMIT);
        let offset = filter.offset.unwrap_or(0);
        let mut results = Vec::new();
        let mut skipped = 0usize;

        for row in rows {
            let summary = row_to_summary(&row);
            if !matches_status_groups(&filter.status_groups, summary.status_code, summary.error_code.as_deref()) {
                continue;
            }
            if let Some(keyword) = kw {
                let mut haystack = format!(
                    "{}://{} {}{}",
                    summary.scheme,
                    summary.host,
                    summary.path,
                    if summary.query_string.is_empty() {
                        String::new()
                    } else {
                        format!("?{}", summary.query_string)
                    }
                );
                if filter.search_body {
                    let req_blob: Vec<u8> = row.get("request_body_blob");
                    let resp_blob: Vec<u8> = row.get("response_body_blob");
                    haystack.push(' ');
                    haystack.push_str(&String::from_utf8_lossy(&req_blob));
                    haystack.push(' ');
                    haystack.push_str(&String::from_utf8_lossy(&resp_blob));
                }
                let matched = match &regex_filter {
                    Some(re) => re.is_match(&haystack),
                    None => haystack
                        .to_ascii_lowercase()
                        .contains(&keyword.to_ascii_lowercase()),
                };
                if !matched {
                    continue;
                }
            }
            if skipped < offset {
                skipped += 1;
                continue;
            }
            results.push(summary);
            if results.len() >= limit {
                break;
            }
        }
        Ok(results)
    }

    /// Loads full entry detail including headers and lazily fetched preview bodies.
    pub async fn get_entry_detail(
        &self,
        id: &str,
    ) -> Result<Option<CaptureEntryDetail>, DesktopHostError> {
        let row_opt = sqlx::query(
            "SELECT * FROM capture_entries WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .map_err(map_db_err("查询抓包详情失败", "Failed to load capture entry detail"))?;

        Ok(row_opt.map(|row| row_to_detail(&row)))
    }

    /// Returns raw persisted record (including body blobs) for replay/export.
    pub async fn get_entry_record(
        &self,
        id: &str,
    ) -> Result<Option<CaptureEntryRecord>, DesktopHostError> {
        let row_opt = sqlx::query("SELECT * FROM capture_entries WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await
            .map_err(map_db_err("查询抓包原始记录失败", "Failed to load capture entry record"))?;
        Ok(row_opt.map(|row| {
            let detail = row_to_detail(&row);
            let request_body_blob: Vec<u8> = row.get("request_body_blob");
            let response_body_blob: Vec<u8> = row.get("response_body_blob");
            CaptureEntryRecord {
                detail,
                request_body_blob,
                response_body_blob,
            }
        }))
    }

    /// Deletes specific capture entries by ID.
    pub async fn delete_entries(&self, ids: &[String]) -> Result<u64, DesktopHostError> {
        if ids.is_empty() {
            return Ok(0);
        }
        let mut qb = QueryBuilder::<Sqlite>::new("DELETE FROM capture_entries WHERE id IN (");
        let mut sep = qb.separated(", ");
        for id in ids {
            sep.push_bind(id);
        }
        sep.push_unseparated(")");
        let res = qb
            .build()
            .execute(&self.pool)
            .await
            .map_err(map_db_err("删除抓包记录失败", "Failed to delete capture entries"))?;
        Ok(res.rows_affected())
    }

    /// Deletes all entries matching a given host (used by domain-tree context menu).
    pub async fn delete_entries_by_host(&self, host: &str) -> Result<u64, DesktopHostError> {
        let res = sqlx::query("DELETE FROM capture_entries WHERE LOWER(host) = LOWER(?)")
            .bind(host.trim())
            .execute(&self.pool)
            .await
            .map_err(map_db_err("按域名删除抓包记录失败", "Failed to delete entries by host"))?;
        Ok(res.rows_affected())
    }

    /// Truncates all captured traffic entries.
    pub async fn clear_entries(&self) -> Result<u64, DesktopHostError> {
        let res = sqlx::query("DELETE FROM capture_entries")
            .execute(&self.pool)
            .await
            .map_err(map_db_err("清空抓包记录失败", "Failed to clear capture entries"))?;
        Ok(res.rows_affected())
    }

    /// Loads persisted capture proxy settings (or returns defaults if absent).
    pub async fn load_settings(&self) -> Result<CaptureSettings, DesktopHostError> {
        let row_opt = sqlx::query("SELECT settings_json FROM capture_settings WHERE singleton_id = 1")
            .fetch_optional(&self.pool)
            .await
            .map_err(map_db_err("读取抓包配置失败", "Failed to load capture settings"))?;
        if let Some(row) = row_opt {
            let raw: String = row.get("settings_json");
            if let Ok(parsed) = serde_json::from_str::<CaptureSettings>(&raw) {
                return Ok(parsed);
            }
        }
        Ok(CaptureSettings::default())
    }

    /// Validates and persists capture proxy settings.
    pub async fn save_settings(&self, settings: &CaptureSettings) -> Result<(), DesktopHostError> {
        settings.validate()?;
        let json_str = serde_json::to_string(settings).map_err(|err| {
            DesktopHostError::internal(
                format!("序列化抓包配置失败：{err}"),
                format!("Failed to serialize capture settings: {err}"),
            )
        })?;
        sqlx::query(
            "INSERT INTO capture_settings (singleton_id, settings_json)
             VALUES (1, ?)
             ON CONFLICT(singleton_id) DO UPDATE SET settings_json = excluded.settings_json",
        )
        .bind(json_str)
        .execute(&self.pool)
        .await
        .map_err(map_db_err("保存抓包配置失败", "Failed to save capture settings"))?;
        Ok(())
    }

    /// Lists all declarative breakpoint rules ordered by `sort_order`.
    pub async fn list_breakpoints(&self) -> Result<Vec<CaptureBreakpointRule>, DesktopHostError> {
        let rows = sqlx::query(
            "SELECT * FROM capture_breakpoints ORDER BY sort_order ASC, id ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(map_db_err("查询断点规则失败", "Failed to list breakpoint rules"))?;
        Ok(rows
            .into_iter()
            .map(|r| {
                let methods_json: String = r.get("methods_json");
                let methods: Vec<String> = serde_json::from_str(&methods_json).unwrap_or_default();
                CaptureBreakpointRule {
                    id: r.get("id"),
                    name: r.get("name"),
                    enabled: r.get::<i64, _>("enabled") != 0,
                    url_pattern: r.get("url_pattern"),
                    is_regex: r.get::<i64, _>("is_regex") != 0,
                    methods,
                    break_request: r.get::<i64, _>("break_request") != 0,
                    break_response: r.get::<i64, _>("break_response") != 0,
                    status_filter: r.get("status_filter"),
                    sort_order: r.get::<i64, _>("sort_order") as i32,
                }
            })
            .collect())
    }

    /// Upserts a breakpoint rule.
    pub async fn save_breakpoint(&self, rule: &CaptureBreakpointRule) -> Result<(), DesktopHostError> {
        let methods_json = serde_json::to_string(&rule.methods).unwrap_or_else(|_| "[]".to_string());
        sqlx::query(
            "INSERT INTO capture_breakpoints (
                id, name, enabled, url_pattern, is_regex, methods_json,
                break_request, break_response, status_filter, sort_order
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                enabled = excluded.enabled,
                url_pattern = excluded.url_pattern,
                is_regex = excluded.is_regex,
                methods_json = excluded.methods_json,
                break_request = excluded.break_request,
                break_response = excluded.break_response,
                status_filter = excluded.status_filter,
                sort_order = excluded.sort_order",
        )
        .bind(&rule.id)
        .bind(&rule.name)
        .bind(i64::from(rule.enabled))
        .bind(&rule.url_pattern)
        .bind(i64::from(rule.is_regex))
        .bind(methods_json)
        .bind(i64::from(rule.break_request))
        .bind(i64::from(rule.break_response))
        .bind(rule.status_filter.as_deref())
        .bind(i64::from(rule.sort_order))
        .execute(&self.pool)
        .await
        .map_err(map_db_err("保存断点规则失败", "Failed to save breakpoint rule"))?;
        Ok(())
    }

    /// Deletes a breakpoint rule by ID.
    pub async fn delete_breakpoint(&self, id: &str) -> Result<bool, DesktopHostError> {
        let res = sqlx::query("DELETE FROM capture_breakpoints WHERE id = ?")
            .bind(id)
            .execute(&self.pool)
            .await
            .map_err(map_db_err("删除断点规则失败", "Failed to delete breakpoint rule"))?;
        Ok(res.rows_affected() > 0)
    }

    /// Lists all persisted automatic rewrite rules ordered by `sort_order`.
    pub async fn list_rewrite_rules(&self) -> Result<Vec<CaptureRewriteRule>, DesktopHostError> {
        let rows = sqlx::query(
            "SELECT * FROM capture_rewrite_rules ORDER BY sort_order ASC, id ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(map_db_err("查询改包规则失败", "Failed to list rewrite rules"))?;
        Ok(rows
            .into_iter()
            .filter_map(|r| {
                let kind_str: String = r.get("kind");
                let kind = parse_rewrite_kind(&kind_str)?;
                let methods_json: String = r.get("methods_json");
                let actions_json: String = r.get("actions_json");
                let methods: Vec<String> = serde_json::from_str(&methods_json).unwrap_or_default();
                let actions: Vec<RewriteAction> = serde_json::from_str(&actions_json).unwrap_or_default();
                Some(CaptureRewriteRule {
                    id: r.get("id"),
                    name: r.get("name"),
                    enabled: r.get::<i64, _>("enabled") != 0,
                    kind,
                    url_pattern: r.get("url_pattern"),
                    is_regex: r.get::<i64, _>("is_regex") != 0,
                    methods,
                    target_url: r.get("target_url"),
                    local_file_path: r.get("local_file_path"),
                    mock_port: r.get::<Option<i64>, _>("mock_port").map(|p| p as u16),
                    mock_path_override: r.get("mock_path_override"),
                    actions,
                    sort_order: r.get::<i64, _>("sort_order") as i32,
                })
            })
            .collect())
    }

    /// Upserts an automatic rewrite rule.
    pub async fn save_rewrite_rule(&self, rule: &CaptureRewriteRule) -> Result<(), DesktopHostError> {
        let methods_json = serde_json::to_string(&rule.methods).unwrap_or_else(|_| "[]".to_string());
        let actions_json = serde_json::to_string(&rule.actions).unwrap_or_else(|_| "[]".to_string());
        sqlx::query(
            "INSERT INTO capture_rewrite_rules (
                id, name, enabled, kind, url_pattern, is_regex, methods_json,
                target_url, local_file_path, mock_port, mock_path_override, actions_json, sort_order
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                enabled = excluded.enabled,
                kind = excluded.kind,
                url_pattern = excluded.url_pattern,
                is_regex = excluded.is_regex,
                methods_json = excluded.methods_json,
                target_url = excluded.target_url,
                local_file_path = excluded.local_file_path,
                mock_port = excluded.mock_port,
                mock_path_override = excluded.mock_path_override,
                actions_json = excluded.actions_json,
                sort_order = excluded.sort_order",
        )
        .bind(&rule.id)
        .bind(&rule.name)
        .bind(i64::from(rule.enabled))
        .bind(rewrite_kind_to_str(rule.kind))
        .bind(&rule.url_pattern)
        .bind(i64::from(rule.is_regex))
        .bind(methods_json)
        .bind(rule.target_url.as_deref())
        .bind(rule.local_file_path.as_deref())
        .bind(rule.mock_port.map(i64::from))
        .bind(rule.mock_path_override.as_deref())
        .bind(actions_json)
        .bind(i64::from(rule.sort_order))
        .execute(&self.pool)
        .await
        .map_err(map_db_err("保存改包规则失败", "Failed to save rewrite rule"))?;
        Ok(())
    }

    /// Deletes an automatic rewrite rule by ID.
    pub async fn delete_rewrite_rule(&self, id: &str) -> Result<bool, DesktopHostError> {
        let res = sqlx::query("DELETE FROM capture_rewrite_rules WHERE id = ?")
            .bind(id)
            .execute(&self.pool)
            .await
            .map_err(map_db_err("删除改包规则失败", "Failed to delete rewrite rule"))?;
        Ok(res.rows_affected() > 0)
    }

    /// Saves a pre-takeover OS system proxy snapshot (marking previous active rows inactive).
    pub async fn save_proxy_snapshot(
        &self,
        snapshot: &SysProxySnapshot,
    ) -> Result<(), DesktopHostError> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(map_db_err("开启代理快照事务失败", "Failed to begin proxy snapshot transaction"))?;
        sqlx::query("UPDATE sys_proxy_snapshots SET active = 0 WHERE active = 1")
            .execute(&mut *tx)
            .await
            .map_err(map_db_err("更新历史代理快照失败", "Failed to deactivate previous proxy snapshots"))?;
        sqlx::query(
            "INSERT INTO sys_proxy_snapshots (
                id, platform, service_or_scope, original_state_json,
                captured_port, upstream_proxy_url, active, created_at_utc
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&snapshot.id)
        .bind(&snapshot.platform)
        .bind(&snapshot.service_or_scope)
        .bind(&snapshot.original_state_json)
        .bind(i64::from(snapshot.captured_port))
        .bind(snapshot.upstream_proxy_url.as_deref())
        .bind(i64::from(snapshot.active))
        .bind(&snapshot.created_at_utc)
        .execute(&mut *tx)
        .await
        .map_err(map_db_err("写入代理快照失败", "Failed to persist proxy snapshot"))?;
        tx.commit()
            .await
            .map_err(map_db_err("提交代理快照事务失败", "Failed to commit proxy snapshot transaction"))?;
        Ok(())
    }

    /// Returns the active un-restored OS proxy snapshot, if any.
    pub async fn get_active_proxy_snapshot(
        &self,
    ) -> Result<Option<SysProxySnapshot>, DesktopHostError> {
        let row_opt = sqlx::query(
            "SELECT * FROM sys_proxy_snapshots WHERE active = 1 ORDER BY created_at_utc DESC LIMIT 1",
        )
        .fetch_optional(&self.pool)
        .await
        .map_err(map_db_err("查询活动代理快照失败", "Failed to query active proxy snapshot"))?;
        Ok(row_opt.map(|r| SysProxySnapshot {
            id: r.get("id"),
            platform: r.get("platform"),
            service_or_scope: r.get("service_or_scope"),
            original_state_json: r.get("original_state_json"),
            captured_port: r.get::<i64, _>("captured_port") as u16,
            upstream_proxy_url: r.get("upstream_proxy_url"),
            active: r.get::<i64, _>("active") != 0,
            created_at_utc: r.get("created_at_utc"),
        }))
    }

    /// Updates the recorded captured port on the active snapshot (after live port rebind).
    pub async fn update_active_snapshot_port(&self, new_port: u16) -> Result<(), DesktopHostError> {
        sqlx::query("UPDATE sys_proxy_snapshots SET captured_port = ? WHERE active = 1")
            .bind(i64::from(new_port))
            .execute(&self.pool)
            .await
            .map_err(map_db_err("更新代理快照端口失败", "Failed to update active proxy snapshot port"))?;
        Ok(())
    }

    /// Marks the specified (or all) proxy snapshots as restored/inactive.
    pub async fn mark_proxy_snapshot_inactive(
        &self,
        snapshot_id: Option<&str>,
    ) -> Result<(), DesktopHostError> {
        match snapshot_id {
            Some(id) => {
                sqlx::query("UPDATE sys_proxy_snapshots SET active = 0 WHERE id = ?")
                    .bind(id)
                    .execute(&self.pool)
                    .await
            }
            None => {
                sqlx::query("UPDATE sys_proxy_snapshots SET active = 0 WHERE active = 1")
                    .execute(&self.pool)
                    .await
            }
        }
        .map_err(map_db_err("标记代理快照已还原失败", "Failed to mark proxy snapshot inactive"))?;
        Ok(())
    }

    /// Exports captured entries (explicit IDs or filtered) as HAR 1.2 JSON with optional redaction.
    pub async fn export_har(
        &self,
        ids: Option<&[String]>,
        filter: Option<&CaptureListFilter>,
        redact_sensitive: bool,
    ) -> Result<String, DesktopHostError> {
        let mut records = Vec::new();
        if let Some(id_list) = ids {
            for id in id_list {
                if let Some(rec) = self.get_entry_record(id).await? {
                    records.push(rec);
                }
            }
        } else {
            let eff_filter = filter.cloned().unwrap_or_default();
            let summaries = self.list_entries(&eff_filter).await?;
            for sum in summaries {
                if let Some(rec) = self.get_entry_record(&sum.id).await? {
                    records.push(rec);
                }
            }
        }

        let har_entries: Vec<Value> = records
            .into_iter()
            .map(|rec| record_to_har_entry(&rec, redact_sensitive))
            .collect();

        let har = json!({
            "log": {
                "version": "1.2",
                "creator": {
                    "name": "SimMock Desktop",
                    "version": env!("CARGO_PKG_VERSION"),
                },
                "entries": har_entries,
            }
        });
        serde_json::to_string_pretty(&har).map_err(|err| {
            DesktopHostError::internal(
                format!("序列化 HAR 失败：{err}"),
                format!("Failed to serialize HAR JSON: {err}"),
            )
        })
    }

    /// Imports entries from a HAR 1.2 JSON payload into `capture_entries`.
    pub async fn import_har(
        &self,
        har_json: &str,
        max_rows: usize,
    ) -> Result<Vec<CaptureEntrySummary>, DesktopHostError> {
        let parsed: Value = serde_json::from_str(har_json).map_err(|err| {
            DesktopHostError::new(
                "capture.har_invalid",
                format!("HAR 文件不是有效的 JSON：{err}"),
                format!("HAR file is not valid JSON: {err}"),
            )
        })?;
        let entries = parsed
            .get("log")
            .and_then(|log| log.get("entries"))
            .and_then(Value::as_array)
            .ok_or_else(|| {
                DesktopHostError::new(
                    "capture.har_invalid",
                    "HAR 文件缺少 log.entries 数组",
                    "HAR file is missing required log.entries array",
                )
            })?;

        let mut next_seq = self.max_seq_no().await? + 1;
        let mut records = Vec::with_capacity(entries.len());
        let mut summaries = Vec::with_capacity(entries.len());

        for item in entries {
            let rec = har_entry_to_record(item, next_seq)?;
            next_seq += 1;
            summaries.push(rec.detail.summary.clone());
            records.push(rec);
        }

        self.insert_entries_batch(&records, max_rows).await?;
        Ok(summaries)
    }
}

fn record_to_har_entry(rec: &CaptureEntryRecord, redact_sensitive: bool) -> Value {
    let d = &rec.detail;
    let s = &d.summary;
    let req_headers = if redact_sensitive {
        redact_headers(&d.request_headers)
    } else {
        d.request_headers.clone()
    };
    let resp_headers = if redact_sensitive {
        redact_headers(&d.response_headers)
    } else {
        d.response_headers.clone()
    };

    let full_url = build_full_url(s);
    let started_dt = Utc
        .timestamp_millis_opt(s.started_at_ms)
        .single()
        .unwrap_or_else(Utc::now)
        .to_rfc3339();

    let req_headers_arr: Vec<Value> = req_headers
        .iter()
        .map(|(k, v)| json!({ "name": k, "value": v }))
        .collect();
    let resp_headers_arr: Vec<Value> = resp_headers
        .iter()
        .map(|(k, v)| json!({ "name": k, "value": v }))
        .collect();

    let req_content_type = req_headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
        .map(|(_, v)| v.clone())
        .unwrap_or_default();

    let mut request_obj = json!({
        "method": s.method,
        "url": full_url,
        "httpVersion": d.protocol,
        "cookies": [],
        "headers": req_headers_arr,
        "queryString": parse_query_pairs(&s.query_string),
        "headersSize": -1,
        "bodySize": s.request_size as i64,
    });
    if !rec.request_body_blob.is_empty() {
        let text = if d.request_body_is_base64 {
            BASE64_STD.encode(&rec.request_body_blob)
        } else {
            String::from_utf8_lossy(&rec.request_body_blob).to_string()
        };
        request_obj["postData"] = json!({
            "mimeType": req_content_type,
            "text": text,
        });
    }

    let resp_content = if d.response_body_is_base64 {
        json!({
            "size": s.response_size as i64,
            "mimeType": s.content_type,
            "text": BASE64_STD.encode(&rec.response_body_blob),
            "encoding": "base64",
        })
    } else {
        json!({
            "size": s.response_size as i64,
            "mimeType": s.content_type,
            "text": String::from_utf8_lossy(&rec.response_body_blob).to_string(),
        })
    };

    json!({
        "startedDateTime": started_dt,
        "time": s.duration_ms,
        "request": request_obj,
        "response": {
            "status": s.status_code.unwrap_or(0),
            "statusText": d.reason,
            "httpVersion": d.protocol,
            "cookies": [],
            "headers": resp_headers_arr,
            "content": resp_content,
            "redirectURL": "",
            "headersSize": -1,
            "bodySize": s.response_size as i64,
        },
        "cache": {},
        "timings": {
            "dns": d.timing.dns_ms,
            "connect": d.timing.tcp_ms,
            "ssl": d.timing.tls_ms,
            "send": 0,
            "wait": d.timing.ttfb_ms,
            "receive": d.timing.download_ms,
        },
        "serverIPAddress": d.remote_ip,
    })
}

fn har_entry_to_record(entry: &Value, seq_no: i64) -> Result<CaptureEntryRecord, DesktopHostError> {
    let req = entry.get("request").ok_or_else(|| {
        DesktopHostError::new(
            "capture.har_invalid",
            "HAR 条目缺少 request 字段",
            "HAR entry is missing request object",
        )
    })?;
    let resp = entry.get("response").unwrap_or(&Value::Null);

    let url_str = req.get("url").and_then(Value::as_str).unwrap_or("http://localhost/");
    let parsed_url = url::Url::parse(url_str).map_err(|err| {
        DesktopHostError::new(
            "capture.har_invalid",
            format!("HAR 条目 URL 无效 ({url_str})：{err}"),
            format!("Invalid URL in HAR entry ({url_str}): {err}"),
        )
    })?;
    let scheme = parsed_url.scheme().to_ascii_lowercase();
    let host = parsed_url.host_str().unwrap_or("localhost").to_string();
    let port = parsed_url
        .port_or_known_default()
        .unwrap_or(if scheme == "https" { 443 } else { 80 });
    let path = parsed_url.path().to_string();
    let query_string = parsed_url.query().unwrap_or("").to_string();

    let method = req
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("GET")
        .to_ascii_uppercase();
    let status_code = resp
        .get("status")
        .and_then(Value::as_u64)
        .filter(|&c| c > 0 && c <= u16::MAX as u64)
        .map(|c| c as u16);
    let reason = resp
        .get("statusText")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let protocol = req
        .get("httpVersion")
        .and_then(Value::as_str)
        .unwrap_or("HTTP/1.1")
        .to_string();

    let request_headers = parse_har_headers(req.get("headers"));
    let response_headers = parse_har_headers(resp.get("headers"));

    let req_text = req
        .get("postData")
        .and_then(|p| p.get("text"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let request_body_blob = req_text.as_bytes().to_vec();

    let content_obj = resp.get("content").unwrap_or(&Value::Null);
    let content_type = content_obj
        .get("mimeType")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let resp_encoding = content_obj.get("encoding").and_then(Value::as_str).unwrap_or("");
    let resp_text_raw = content_obj.get("text").and_then(Value::as_str).unwrap_or("");
    let (response_body_blob, response_body_is_base64) = if resp_encoding.eq_ignore_ascii_case("base64") {
        let decoded = BASE64_STD.decode(resp_text_raw).unwrap_or_default();
        (decoded, true)
    } else {
        (resp_text_raw.as_bytes().to_vec(), false)
    };

    let started_at_ms = entry
        .get("startedDateTime")
        .and_then(Value::as_str)
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|dt| dt.timestamp_millis())
        .unwrap_or_else(|| Utc::now().timestamp_millis());
    let duration_ms = entry.get("time").and_then(Value::as_f64).unwrap_or(0.0);
    let timings_obj = entry.get("timings").unwrap_or(&Value::Null);
    let timing = CaptureTiming {
        dns_ms: timings_obj.get("dns").and_then(Value::as_f64).unwrap_or(0.0).max(0.0),
        tcp_ms: timings_obj.get("connect").and_then(Value::as_f64).unwrap_or(0.0).max(0.0),
        tls_ms: timings_obj.get("ssl").and_then(Value::as_f64).unwrap_or(0.0).max(0.0),
        ttfb_ms: timings_obj.get("wait").and_then(Value::as_f64).unwrap_or(0.0).max(0.0),
        download_ms: timings_obj.get("receive").and_then(Value::as_f64).unwrap_or(0.0).max(0.0),
        total_ms: duration_ms.max(0.0),
    };

    let resource_type = classify_resource_type(&content_type, &path);
    let tls_state = if scheme == "https" {
        TlsCaptureState::MitmDecrypted
    } else {
        TlsCaptureState::PlainHttp
    };

    let summary = CaptureEntrySummary {
        id: Uuid::new_v4().to_string(),
        seq_no,
        scheme,
        host,
        port,
        method,
        path,
        query_string,
        status_code,
        content_type,
        resource_type,
        tls_state,
        is_replay: false,
        intercepted_phase: None,
        error_code: None,
        request_size: request_body_blob.len() as u64,
        response_size: response_body_blob.len() as u64,
        duration_ms,
        started_at_ms,
        req_truncated: false,
        resp_truncated: false,
        is_binary: response_body_is_base64,
        matched_rule: None,
        ws_frame_count: 0,
    };

    let detail = CaptureEntryDetail {
        summary,
        reason,
        protocol,
        client_addr: "har-import".to_string(),
        remote_ip: entry
            .get("serverIPAddress")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        upstream_proxy_used: None,
        timing,
        request_headers,
        response_headers,
        request_body_preview: String::from_utf8_lossy(&request_body_blob).to_string(),
        response_body_preview: if response_body_is_base64 {
            BASE64_STD.encode(&response_body_blob)
        } else {
            String::from_utf8_lossy(&response_body_blob).to_string()
        },
        request_body_is_base64: false,
        response_body_is_base64,
        error_message: None,
        ws_frames: Vec::new(),
    };

    Ok(CaptureEntryRecord {
        detail,
        request_body_blob,
        response_body_blob,
    })
}

fn build_full_url(s: &CaptureEntrySummary) -> String {
    let default_port = (s.scheme == "https" && s.port == 443) || (s.scheme == "http" && s.port == 80);
    let authority = if default_port {
        s.host.clone()
    } else {
        format!("{}:{}", s.host, s.port)
    };
    if s.query_string.is_empty() {
        format!("{}://{}{}", s.scheme, authority, s.path)
    } else {
        format!("{}://{}{}?{}", s.scheme, authority, s.path, s.query_string)
    }
}

fn parse_query_pairs(query: &str) -> Vec<Value> {
    if query.is_empty() {
        return Vec::new();
    }
    url::form_urlencoded::parse(query.as_bytes())
        .map(|(k, v)| json!({ "name": k, "value": v }))
        .collect()
}

fn parse_har_headers(value: Option<&Value>) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    if let Some(arr) = value.and_then(Value::as_array) {
        for item in arr {
            if let (Some(name), Some(val)) = (
                item.get("name").and_then(Value::as_str),
                item.get("value").and_then(Value::as_str),
            ) {
                if !name.is_empty() {
                    map.insert(name.to_string(), val.to_string());
                }
            }
        }
    }
    map
}

fn matches_status_groups(groups: &[String], status_code: Option<u16>, error_code: Option<&str>) -> bool {
    if groups.is_empty() {
        return true;
    }
    for group in groups {
        match group.trim().to_ascii_lowercase().as_str() {
            "2xx" if matches!(status_code, Some(200..=299)) => return true,
            "3xx" if matches!(status_code, Some(300..=399)) => return true,
            "4xx" if matches!(status_code, Some(400..=499)) => return true,
            "5xx" if matches!(status_code, Some(500..=599)) => return true,
            "err" | "error" | "failed" if status_code.is_none() || error_code.is_some() => return true,
            _ => {}
        }
    }
    false
}

fn row_to_summary(row: &sqlx::sqlite::SqliteRow) -> CaptureEntrySummary {
    let tls_raw: String = row.get("tls_state");
    let phase_raw: Option<String> = row.get("intercepted_phase");
    let ws_raw: String = row.try_get("ws_frames_json").unwrap_or_else(|_| "[]".to_string());
    let ws_frame_count = serde_json::from_str::<Vec<CapturedWsFrame>>(&ws_raw)
        .map(|v| v.len())
        .unwrap_or(0);
    CaptureEntrySummary {
        id: row.get("id"),
        seq_no: row.get("seq_no"),
        scheme: row.get("scheme"),
        host: row.get("host"),
        port: row.get::<i64, _>("port") as u16,
        method: row.get("method"),
        path: row.get("path"),
        query_string: row.get("query_string"),
        status_code: row.get::<Option<i64>, _>("status_code").map(|c| c as u16),
        content_type: row.get("content_type"),
        resource_type: row.get("resource_type"),
        tls_state: parse_tls_state(&tls_raw),
        is_replay: row.get::<i64, _>("is_replay") != 0,
        intercepted_phase: phase_raw.as_deref().and_then(parse_intercept_phase),
        error_code: row.get("error_code"),
        request_size: row.get::<i64, _>("request_size").max(0) as u64,
        response_size: row.get::<i64, _>("response_size").max(0) as u64,
        duration_ms: row.get("duration_ms"),
        started_at_ms: row.get("started_at_ms"),
        req_truncated: row.get::<i64, _>("req_truncated") != 0,
        resp_truncated: row.get::<i64, _>("resp_truncated") != 0,
        is_binary: row.get::<i64, _>("is_binary") != 0,
        matched_rule: row.try_get("matched_rule").ok().flatten(),
        ws_frame_count,
    }
}

fn row_to_detail(row: &sqlx::sqlite::SqliteRow) -> CaptureEntryDetail {
    let summary = row_to_summary(row);
    let timing_json: String = row.get("timing_json");
    let req_headers_json: String = row.get("request_headers_json");
    let resp_headers_json: String = row.get("response_headers_json");
    let req_blob: Vec<u8> = row.get("request_body_blob");
    let resp_blob: Vec<u8> = row.get("response_body_blob");
    let req_b64 = row.get::<i64, _>("request_body_is_base64") != 0;
    let resp_b64 = row.get::<i64, _>("response_body_is_base64") != 0;
    let ws_raw: String = row.try_get("ws_frames_json").unwrap_or_else(|_| "[]".to_string());
    let ws_frames: Vec<CapturedWsFrame> = serde_json::from_str(&ws_raw).unwrap_or_default();

    CaptureEntryDetail {
        summary,
        reason: row.get("reason"),
        protocol: row.get("protocol"),
        client_addr: row.get("client_addr"),
        remote_ip: row.get("remote_ip"),
        upstream_proxy_used: row.get("upstream_proxy_used"),
        timing: serde_json::from_str(&timing_json).unwrap_or_default(),
        request_headers: serde_json::from_str(&req_headers_json).unwrap_or_default(),
        response_headers: serde_json::from_str(&resp_headers_json).unwrap_or_default(),
        request_body_preview: if req_b64 {
            BASE64_STD.encode(&req_blob)
        } else {
            String::from_utf8_lossy(&req_blob).to_string()
        },
        response_body_preview: if resp_b64 {
            BASE64_STD.encode(&resp_blob)
        } else {
            String::from_utf8_lossy(&resp_blob).to_string()
        },
        request_body_is_base64: req_b64,
        response_body_is_base64: resp_b64,
        error_message: row.get("error_message"),
        ws_frames,
    }
}

fn rewrite_kind_to_str(kind: RewriteRuleKind) -> &'static str {
    match kind {
        RewriteRuleKind::MapLocalMock => "map_local_mock",
        RewriteRuleKind::MapLocalFile => "map_local_file",
        RewriteRuleKind::MapRemote => "map_remote",
        RewriteRuleKind::Rewrite => "rewrite",
    }
}

fn parse_rewrite_kind(raw: &str) -> Option<RewriteRuleKind> {
    match raw {
        "map_local_mock" => Some(RewriteRuleKind::MapLocalMock),
        "map_local_file" => Some(RewriteRuleKind::MapLocalFile),
        "map_remote" => Some(RewriteRuleKind::MapRemote),
        "rewrite" => Some(RewriteRuleKind::Rewrite),
        _ => None,
    }
}

fn tls_state_to_str(state: TlsCaptureState) -> &'static str {
    match state {
        TlsCaptureState::PlainHttp => "plain_http",
        TlsCaptureState::MitmDecrypted => "mitm_decrypted",
        TlsCaptureState::BypassTunnel => "bypass_tunnel",
        TlsCaptureState::TlsFailed => "tls_failed",
    }
}

fn parse_tls_state(raw: &str) -> TlsCaptureState {
    match raw {
        "mitm_decrypted" => TlsCaptureState::MitmDecrypted,
        "bypass_tunnel" => TlsCaptureState::BypassTunnel,
        "tls_failed" => TlsCaptureState::TlsFailed,
        _ => TlsCaptureState::PlainHttp,
    }
}

fn intercept_phase_to_str(phase: InterceptPhase) -> &'static str {
    match phase {
        InterceptPhase::Request => "request",
        InterceptPhase::Response => "response",
    }
}

fn parse_intercept_phase(raw: &str) -> Option<InterceptPhase> {
    match raw {
        "request" => Some(InterceptPhase::Request),
        "response" => Some(InterceptPhase::Response),
        _ => None,
    }
}

fn map_db_err(zh: &'static str, en: &'static str) -> impl FnOnce(sqlx::Error) -> DesktopHostError {
    move |err| {
        DesktopHostError::new(
            "capture.db_error",
            format!("{zh}：{err}"),
            format!("{en}: {err}"),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime_db::RuntimeDb;

    fn sample_record(id: &str, seq: i64, host: &str, status: u16) -> CaptureEntryRecord {
        let mut req_headers = BTreeMap::new();
        req_headers.insert("Authorization".to_string(), "Bearer super-secret".to_string());
        req_headers.insert("Content-Type".to_string(), "application/json".to_string());

        let mut resp_headers = BTreeMap::new();
        resp_headers.insert("Set-Cookie".to_string(), "sid=xyz".to_string());

        let req_bytes = b"{\"hello\":\"world\"}".to_vec();
        let resp_bytes = b"{\"ok\":true}".to_vec();

        CaptureEntryRecord {
            detail: CaptureEntryDetail {
                summary: CaptureEntrySummary {
                    id: id.to_string(),
                    seq_no: seq,
                    scheme: "https".to_string(),
                    host: host.to_string(),
                    port: 443,
                    method: "POST".to_string(),
                    path: "/api/test".to_string(),
                    query_string: "a=1".to_string(),
                    status_code: Some(status),
                    content_type: "application/json".to_string(),
                    resource_type: "json".to_string(),
                    tls_state: TlsCaptureState::MitmDecrypted,
                    is_replay: seq % 2 == 0,
                    intercepted_phase: None,
                    error_code: None,
                    request_size: req_bytes.len() as u64,
                    response_size: resp_bytes.len() as u64,
                    duration_ms: 42.5,
                    started_at_ms: 1_760_000_000_000 + seq,
                    req_truncated: false,
                    resp_truncated: false,
                    is_binary: false,
                    matched_rule: None,
                    ws_frame_count: 0,
                },
                reason: "OK".to_string(),
                protocol: "HTTP/1.1".to_string(),
                client_addr: "127.0.0.1:50001".to_string(),
                remote_ip: "203.0.113.8".to_string(),
                upstream_proxy_used: None,
                timing: CaptureTiming {
                    dns_ms: 2.0,
                    tcp_ms: 10.0,
                    tls_ms: 15.0,
                    ttfb_ms: 12.0,
                    download_ms: 3.5,
                    total_ms: 42.5,
                },
                request_headers: req_headers,
                response_headers: resp_headers,
                request_body_preview: String::from_utf8_lossy(&req_bytes).to_string(),
                response_body_preview: String::from_utf8_lossy(&resp_bytes).to_string(),
                request_body_is_base64: false,
                response_body_is_base64: false,
                error_message: None,
                ws_frames: Vec::new(),
            },
            request_body_blob: req_bytes,
            response_body_blob: resp_bytes,
        }
    }

    #[tokio::test]
    async fn batch_insert_fifo_trim_filters_and_har_roundtrip() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = RuntimeDb::open(&dir.path().join("runtime.db")).await.expect("open db");
        let store = CaptureStore::init(db.pool().clone()).await.expect("init capture store");

        let batch = vec![
            sample_record("e1", 1, "a.example.com", 200),
            sample_record("e2", 2, "b.example.com", 500),
            sample_record("e3", 3, "a.example.com", 201),
        ];
        store.insert_entries_batch(&batch, 2).await.expect("insert with trim");

        let all = store.list_entries(&CaptureListFilter::default()).await.expect("list");
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].id, "e3");
        assert_eq!(all[1].id, "e2");

        let filtered = store
            .list_entries(&CaptureListFilter {
                status_groups: vec!["5xx".to_string()],
                only_replayed: true,
                ..Default::default()
            })
            .await
            .expect("filter");
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].id, "e2");

        // HAR export with default redaction must scrub Authorization & Set-Cookie.
        let har = store.export_har(Some(&["e2".to_string()]), None, true).await.expect("export har");
        assert!(har.contains("<REDACTED>"));
        assert!(!har.contains("super-secret"));
        assert!(!har.contains("sid=xyz"));

        let imported = store.import_har(&har, 100).await.expect("import har");
        assert_eq!(imported.len(), 1);
        assert_eq!(imported[0].host, "b.example.com");
        assert_eq!(imported[0].status_code, Some(500));
    }

    #[tokio::test]
    async fn settings_breakpoints_and_proxy_snapshots_crud() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = RuntimeDb::open(&dir.path().join("runtime.db")).await.expect("open db");
        let store = CaptureStore::init(db.pool().clone()).await.expect("init capture store");

        let mut settings = store.load_settings().await.expect("default settings");
        assert_eq!(settings.port, 8888);
        settings.port = 9888;
        store.save_settings(&settings).await.expect("save settings");
        assert_eq!(store.load_settings().await.unwrap().port, 9888);

        let rule = CaptureBreakpointRule {
            id: "bp1".to_string(),
            name: "Checkout".to_string(),
            enabled: true,
            url_pattern: "*/checkout*".to_string(),
            is_regex: false,
            methods: vec!["POST".to_string()],
            break_request: true,
            break_response: false,
            status_filter: None,
            sort_order: 1,
        };
        store.save_breakpoint(&rule).await.expect("save rule");
        assert_eq!(store.list_breakpoints().await.unwrap().len(), 1);
        assert!(store.delete_breakpoint("bp1").await.unwrap());
        assert!(store.list_breakpoints().await.unwrap().is_empty());

        let snap = SysProxySnapshot {
            id: "s1".to_string(),
            platform: "macos".to_string(),
            service_or_scope: "Wi-Fi".to_string(),
            original_state_json: "{}".to_string(),
            captured_port: 8888,
            upstream_proxy_url: Some("http://127.0.0.1:7890".to_string()),
            active: true,
            created_at_utc: Utc::now().to_rfc3339(),
        };
        store.save_proxy_snapshot(&snap).await.expect("save snap");
        assert_eq!(store.get_active_proxy_snapshot().await.unwrap().unwrap().captured_port, 8888);
        store.update_active_snapshot_port(9888).await.unwrap();
        assert_eq!(store.get_active_proxy_snapshot().await.unwrap().unwrap().captured_port, 9888);
        store.mark_proxy_snapshot_inactive(Some("s1")).await.unwrap();
        assert!(store.get_active_proxy_snapshot().await.unwrap().is_none());
    }
}

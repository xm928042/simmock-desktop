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
    canonicalize_resource_type, classify_resource_type_with_context,
    expand_resource_type_filter_tokens, redact_headers, CaptureBreakpointRule, CaptureEntryDetail,
    CaptureEntryRecord, CaptureEntrySummary, CaptureListFilter, CaptureRewriteRule, CaptureSettings,
    CaptureTiming, CapturedWsFrame, ClientAppKind, InterceptPhase, RewriteAction, RewriteRuleKind,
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
        const DDL_STATEMENTS: [&str; 11] = [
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
                ws_frames_json TEXT NOT NULL DEFAULT '[]',
                ws_frame_count INTEGER NOT NULL DEFAULT 0,
                client_app_id TEXT,
                client_app_name TEXT,
                client_pid INTEGER,
                client_app_kind TEXT NOT NULL DEFAULT 'unknown'
            )",
            "CREATE INDEX IF NOT EXISTS idx_capture_entries_seq ON capture_entries (seq_no DESC)",
            "CREATE INDEX IF NOT EXISTS idx_capture_entries_started ON capture_entries (started_at_ms DESC)",
            "CREATE INDEX IF NOT EXISTS idx_capture_entries_host_path ON capture_entries (host, path)",
            "CREATE INDEX IF NOT EXISTS idx_capture_entries_host_nocase ON capture_entries (LOWER(host), seq_no DESC)",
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
        let has_ws_frame_count = cols
            .iter()
            .any(|r| r.get::<String, _>("name") == "ws_frame_count");
        let has_client_app_id = cols
            .iter()
            .any(|r| r.get::<String, _>("name") == "client_app_id");
        let has_client_app_name = cols
            .iter()
            .any(|r| r.get::<String, _>("name") == "client_app_name");
        let has_client_pid = cols
            .iter()
            .any(|r| r.get::<String, _>("name") == "client_pid");
        let has_client_app_kind = cols
            .iter()
            .any(|r| r.get::<String, _>("name") == "client_app_kind");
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
        if !has_ws_frame_count {
            sqlx::query("ALTER TABLE capture_entries ADD COLUMN ws_frame_count INTEGER NOT NULL DEFAULT 0")
                .execute(&self.pool)
                .await
                .map_err(map_db_err("升级 ws_frame_count 列失败", "Failed to add ws_frame_count column"))?;
            let _ = sqlx::query(
                "UPDATE capture_entries
                 SET ws_frame_count = COALESCE(json_array_length(ws_frames_json), 0)
                 WHERE ws_frames_json != '[]'",
            )
            .execute(&self.pool)
            .await;
        }
        if !has_client_app_id {
            sqlx::query("ALTER TABLE capture_entries ADD COLUMN client_app_id TEXT")
                .execute(&self.pool)
                .await
                .map_err(map_db_err("升级 client_app_id 列失败", "Failed to add client_app_id column"))?;
        }
        if !has_client_app_name {
            sqlx::query("ALTER TABLE capture_entries ADD COLUMN client_app_name TEXT")
                .execute(&self.pool)
                .await
                .map_err(map_db_err("升级 client_app_name 列失败", "Failed to add client_app_name column"))?;
        }
        if !has_client_pid {
            sqlx::query("ALTER TABLE capture_entries ADD COLUMN client_pid INTEGER")
                .execute(&self.pool)
                .await
                .map_err(map_db_err("升级 client_pid 列失败", "Failed to add client_pid column"))?;
        }
        if !has_client_app_kind {
            sqlx::query(
                "ALTER TABLE capture_entries ADD COLUMN client_app_kind TEXT NOT NULL DEFAULT 'unknown'",
            )
            .execute(&self.pool)
            .await
            .map_err(map_db_err("升级 client_app_kind 列失败", "Failed to add client_app_kind column"))?;
        }
        // Ensure index exists after migrating pre-existing databases lacking client_app_id.
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_capture_entries_app_nocase ON capture_entries (LOWER(client_app_id), seq_no DESC)",
        )
        .execute(&self.pool)
        .await
        .map_err(map_db_err("创建 client_app_id 索引失败", "Failed to create client_app_id index"))?;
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

        insert_entries_in_tx(&mut tx, entries).await?;

        if max_rows > 0 {
            sqlx::query(
                "DELETE FROM capture_entries
                 WHERE seq_no < COALESCE(
                     (SELECT seq_no FROM capture_entries ORDER BY seq_no DESC LIMIT 1 OFFSET ?),
                     -1
                 )",
            )
            .bind(max_rows.saturating_sub(1) as i64)
            .execute(&mut *tx)
            .await
            .map_err(map_db_err("裁剪超限抓包记录失败", "Failed to FIFO-trim capture entries"))?;
        }

        tx.commit()
            .await
            .map_err(map_db_err("提交抓包批写事务失败", "Failed to commit capture batch transaction"))?;
        Ok(())
    }

    /// Queries lightweight summaries honoring multi-dimensional filters and pagination
    /// using SQL pushdown for unfiltered queries and bounded keyset paging when scanning keywords/bodies.
    pub async fn list_entries(
        &self,
        filter: &CaptureListFilter,
    ) -> Result<Vec<CaptureEntrySummary>, DesktopHostError> {
        const SCAN_PAGE_SIZE: i64 = 64;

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

        let limit = filter
            .limit
            .unwrap_or(DEFAULT_LIST_LIMIT)
            .clamp(1, MAX_LIST_LIMIT);
        let offset = filter.offset.unwrap_or(0);

        if kw.is_none() {
            let mut qb = QueryBuilder::<Sqlite>::new(
                "SELECT id, seq_no, scheme, host, port, method, path, query_string,
                        status_code, content_type, resource_type, tls_state,
                        is_replay, intercepted_phase, error_code,
                        request_size, response_size, duration_ms, started_at_ms,
                        req_truncated, resp_truncated, is_binary, matched_rule, ws_frame_count,
                        client_app_id, client_app_name, client_pid, client_app_kind
                 FROM capture_entries WHERE 1 = 1",
            );
            if !push_common_list_filters(&mut qb, filter) {
                return Ok(Vec::new());
            }
            qb.push(" ORDER BY seq_no DESC LIMIT ")
                .push_bind(limit as i64)
                .push(" OFFSET ")
                .push_bind(offset as i64);
            let rows = qb
                .build()
                .fetch_all(&self.pool)
                .await
                .map_err(map_db_err("查询抓包列表失败", "Failed to query capture entries"))?;
            return Ok(rows.iter().map(row_to_summary).collect());
        }

        let keyword = kw.unwrap_or("");
        let kw_lower = keyword.to_ascii_lowercase();
        let mut results = Vec::new();
        let mut skipped = 0usize;
        let mut cursor_seq: Option<i64> = None;

        loop {
            let mut qb = QueryBuilder::<Sqlite>::new(
                "SELECT id, seq_no, scheme, host, port, method, path, query_string,
                        status_code, content_type, resource_type, tls_state,
                        is_replay, intercepted_phase, error_code,
                        request_size, response_size, duration_ms, started_at_ms,
                        req_truncated, resp_truncated, is_binary, matched_rule, ws_frame_count,
                        client_app_id, client_app_name, client_pid, client_app_kind",
            );
            if filter.search_body {
                qb.push(", request_body_blob, response_body_blob");
            }
            qb.push(" FROM capture_entries WHERE 1 = 1");
            if !push_common_list_filters(&mut qb, filter) {
                return Ok(Vec::new());
            }
            if let Some(seq) = cursor_seq {
                qb.push(" AND seq_no < ").push_bind(seq);
            }
            qb.push(" ORDER BY seq_no DESC LIMIT ")
                .push_bind(SCAN_PAGE_SIZE);

            let rows = qb
                .build()
                .fetch_all(&self.pool)
                .await
                .map_err(map_db_err("查询抓包列表失败", "Failed to query capture entries"))?;
            if rows.is_empty() {
                break;
            }
            let page_len = rows.len();
            cursor_seq = rows.last().map(|r| r.get::<i64, _>("seq_no"));

            for row in &rows {
                let summary = row_to_summary(row);
                let mut haystack = build_full_url(&summary);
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
                    None => haystack.to_ascii_lowercase().contains(&kw_lower),
                };
                if !matched {
                    continue;
                }
                if skipped < offset {
                    skipped += 1;
                    continue;
                }
                results.push(summary);
                if results.len() >= limit {
                    return Ok(results);
                }
            }

            if (page_len as i64) < SCAN_PAGE_SIZE {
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

    /// Returns the total number of persisted rows in `capture_entries`.
    pub async fn count_entries(&self) -> Result<u64, DesktopHostError> {
        let row = sqlx::query("SELECT COUNT(*) AS cnt FROM capture_entries")
            .fetch_one(&self.pool)
            .await
            .map_err(map_db_err("统计抓包记录数失败", "Failed to count capture entries"))?;
        Ok(row.get::<i64, _>("cnt").max(0) as u64)
    }

    /// Deletes specific capture entries by ID in chunked batches within a single transaction.
    pub async fn delete_entries(&self, ids: &[String]) -> Result<u64, DesktopHostError> {
        let unique_ids = collect_unique_non_empty_ids(ids);
        if unique_ids.is_empty() {
            return Ok(0);
        }
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(map_db_err("开启删除抓包事务失败", "Failed to begin delete capture entries transaction"))?;
        let mut affected = 0u64;
        for chunk in unique_ids.chunks(400) {
            let mut qb = QueryBuilder::<Sqlite>::new("DELETE FROM capture_entries WHERE id IN (");
            let mut sep = qb.separated(", ");
            for id in chunk {
                sep.push_bind(id);
            }
            sep.push_unseparated(")");
            let res = qb
                .build()
                .execute(&mut *tx)
                .await
                .map_err(map_db_err("删除抓包记录失败", "Failed to delete capture entries"))?;
            affected += res.rows_affected();
        }
        tx.commit()
            .await
            .map_err(map_db_err("提交删除抓包事务失败", "Failed to commit delete capture entries transaction"))?;
        Ok(affected)
    }

    /// Atomically snapshots and deletes specific capture entries by ID, ordered by `seq_no DESC`.
    pub async fn delete_entries_returning(
        &self,
        ids: &[String],
    ) -> Result<Vec<CaptureEntryRecord>, DesktopHostError> {
        let unique_ids = collect_unique_non_empty_ids(ids);
        if unique_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(map_db_err("开启删除抓包快照事务失败", "Failed to begin delete-returning capture transaction"))?;
        let mut captured = Vec::new();
        for chunk in unique_ids.chunks(400) {
            let mut sel = QueryBuilder::<Sqlite>::new("SELECT * FROM capture_entries WHERE id IN (");
            let mut sep = sel.separated(", ");
            for id in chunk {
                sep.push_bind(id);
            }
            sep.push_unseparated(")");
            let rows = sel
                .build()
                .fetch_all(&mut *tx)
                .await
                .map_err(map_db_err("读取待删除抓包记录失败", "Failed to read capture entries before delete"))?;
            captured.extend(rows.iter().map(row_to_record_for_snapshot));

            let mut del = QueryBuilder::<Sqlite>::new("DELETE FROM capture_entries WHERE id IN (");
            let mut dsep = del.separated(", ");
            for id in chunk {
                dsep.push_bind(id);
            }
            dsep.push_unseparated(")");
            del.build()
                .execute(&mut *tx)
                .await
                .map_err(map_db_err("删除抓包记录失败", "Failed to delete capture entries"))?;
        }
        tx.commit()
            .await
            .map_err(map_db_err("提交删除抓包快照事务失败", "Failed to commit delete-returning capture transaction"))?;
        captured.sort_by_key(|a| std::cmp::Reverse(a.detail.summary.seq_no));
        Ok(captured)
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

    /// Atomically snapshots up to `max_bytes` (newest first, at least 1 row) and deletes all
    /// entries matching a host. Returns `(deleted_count, captured_snapshot)`.
    pub async fn delete_entries_by_host_returning(
        &self,
        host: &str,
        max_bytes: usize,
    ) -> Result<(u64, Vec<CaptureEntryRecord>), DesktopHostError> {
        const PAGE_SIZE: i64 = 32;
        let trimmed = host.trim();
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(map_db_err("开启按域名删除快照事务失败", "Failed to begin delete-by-host snapshot transaction"))?;
        let mut captured = Vec::new();
        let mut acc_bytes = 0usize;
        let mut cursor_seq: Option<i64> = None;

        'scan: loop {
            let rows = match cursor_seq {
                Some(seq) => {
                    sqlx::query(
                        "SELECT * FROM capture_entries WHERE LOWER(host) = LOWER(?) AND seq_no < ? ORDER BY seq_no DESC LIMIT ?",
                    )
                    .bind(trimmed)
                    .bind(seq)
                    .bind(PAGE_SIZE)
                    .fetch_all(&mut *tx)
                    .await
                }
                None => {
                    sqlx::query(
                        "SELECT * FROM capture_entries WHERE LOWER(host) = LOWER(?) ORDER BY seq_no DESC LIMIT ?",
                    )
                    .bind(trimmed)
                    .bind(PAGE_SIZE)
                    .fetch_all(&mut *tx)
                    .await
                }
            }
            .map_err(map_db_err("读取待按域名删除的抓包记录失败", "Failed to read host capture entries before delete"))?;
            if rows.is_empty() {
                break;
            }
            let page_len = rows.len();
            cursor_seq = rows.last().map(|r| r.get::<i64, _>("seq_no"));
            for row in &rows {
                let rec = row_to_record_for_snapshot(row);
                let est = rec
                    .request_body_blob
                    .len()
                    .saturating_add(rec.response_body_blob.len())
                    .saturating_add(1024);
                if !captured.is_empty() && acc_bytes.saturating_add(est) > max_bytes {
                    break 'scan;
                }
                acc_bytes = acc_bytes.saturating_add(est);
                captured.push(rec);
            }
            if (page_len as i64) < PAGE_SIZE {
                break;
            }
        }

        let del = sqlx::query("DELETE FROM capture_entries WHERE LOWER(host) = LOWER(?)")
            .bind(trimmed)
            .execute(&mut *tx)
            .await
            .map_err(map_db_err("按域名删除抓包记录失败", "Failed to delete entries by host"))?;
        tx.commit()
            .await
            .map_err(map_db_err("提交按域名删除快照事务失败", "Failed to commit delete-by-host snapshot transaction"))?;
        Ok((del.rows_affected(), captured))
    }

    /// Atomically snapshots up to `max_bytes` (newest first, at least 1 row) and deletes all
    /// entries matching a client app identifier (`__unknown__` matches NULL/empty app IDs).
    pub async fn delete_entries_by_app_returning(
        &self,
        app_id: &str,
        max_bytes: usize,
    ) -> Result<(u64, Vec<CaptureEntryRecord>), DesktopHostError> {
        const PAGE_SIZE: i64 = 32;
        let trimmed = app_id.trim();
        let is_unknown = trimmed.is_empty()
            || trimmed.eq_ignore_ascii_case(crate::capture::app_resolver::UNKNOWN_CLIENT_APP_ID);
        let mut tx = self.pool.begin().await.map_err(map_db_err(
            "开启按应用删除快照事务失败",
            "Failed to begin delete-by-app snapshot transaction",
        ))?;
        let mut captured = Vec::new();
        let mut acc_bytes = 0usize;
        let mut cursor_seq: Option<i64> = None;

        'scan: loop {
            let rows = match (is_unknown, cursor_seq) {
                (true, Some(seq)) => {
                    sqlx::query(
                        "SELECT * FROM capture_entries WHERE (client_app_id IS NULL OR TRIM(client_app_id) = '') AND seq_no < ? ORDER BY seq_no DESC LIMIT ?",
                    )
                    .bind(seq)
                    .bind(PAGE_SIZE)
                    .fetch_all(&mut *tx)
                    .await
                }
                (true, None) => {
                    sqlx::query(
                        "SELECT * FROM capture_entries WHERE (client_app_id IS NULL OR TRIM(client_app_id) = '') ORDER BY seq_no DESC LIMIT ?",
                    )
                    .bind(PAGE_SIZE)
                    .fetch_all(&mut *tx)
                    .await
                }
                (false, Some(seq)) => {
                    sqlx::query(
                        "SELECT * FROM capture_entries WHERE LOWER(client_app_id) = LOWER(?) AND seq_no < ? ORDER BY seq_no DESC LIMIT ?",
                    )
                    .bind(trimmed)
                    .bind(seq)
                    .bind(PAGE_SIZE)
                    .fetch_all(&mut *tx)
                    .await
                }
                (false, None) => {
                    sqlx::query(
                        "SELECT * FROM capture_entries WHERE LOWER(client_app_id) = LOWER(?) ORDER BY seq_no DESC LIMIT ?",
                    )
                    .bind(trimmed)
                    .bind(PAGE_SIZE)
                    .fetch_all(&mut *tx)
                    .await
                }
            }
            .map_err(map_db_err(
                "读取待按应用删除的抓包记录失败",
                "Failed to read app capture entries before delete",
            ))?;
            if rows.is_empty() {
                break;
            }
            let page_len = rows.len();
            cursor_seq = rows.last().map(|r| r.get::<i64, _>("seq_no"));
            for row in &rows {
                let rec = row_to_record_for_snapshot(row);
                let est = rec
                    .request_body_blob
                    .len()
                    .saturating_add(rec.response_body_blob.len())
                    .saturating_add(1024);
                if !captured.is_empty() && acc_bytes.saturating_add(est) > max_bytes {
                    break 'scan;
                }
                acc_bytes = acc_bytes.saturating_add(est);
                captured.push(rec);
            }
            if (page_len as i64) < PAGE_SIZE {
                break;
            }
        }

        let del = if is_unknown {
            sqlx::query(
                "DELETE FROM capture_entries WHERE (client_app_id IS NULL OR TRIM(client_app_id) = '')",
            )
            .execute(&mut *tx)
            .await
        } else {
            sqlx::query("DELETE FROM capture_entries WHERE LOWER(client_app_id) = LOWER(?)")
                .bind(trimmed)
                .execute(&mut *tx)
                .await
        }
        .map_err(map_db_err(
            "按应用删除抓包记录失败",
            "Failed to delete entries by app",
        ))?;
        tx.commit().await.map_err(map_db_err(
            "提交按应用删除快照事务失败",
            "Failed to commit delete-by-app snapshot transaction",
        ))?;
        Ok((del.rows_affected(), captured))
    }

    /// Truncates all captured traffic entries.
    pub async fn clear_entries(&self) -> Result<u64, DesktopHostError> {
        let res = sqlx::query("DELETE FROM capture_entries")
            .execute(&self.pool)
            .await
            .map_err(map_db_err("清空抓包记录失败", "Failed to clear capture entries"))?;
        Ok(res.rows_affected())
    }

    /// Atomically snapshots up to `max_bytes` (newest first, at least 1 row) and deletes all
    /// captured entries. Returns `(deleted_count, captured_snapshot)`.
    pub async fn clear_entries_returning(
        &self,
        max_bytes: usize,
    ) -> Result<(u64, Vec<CaptureEntryRecord>), DesktopHostError> {
        const PAGE_SIZE: i64 = 32;
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(map_db_err("开启清空抓包快照事务失败", "Failed to begin clear-returning capture transaction"))?;
        let mut captured = Vec::new();
        let mut acc_bytes = 0usize;
        let mut cursor_seq: Option<i64> = None;

        'scan: loop {
            let rows = match cursor_seq {
                Some(seq) => {
                    sqlx::query(
                        "SELECT * FROM capture_entries WHERE seq_no < ? ORDER BY seq_no DESC LIMIT ?",
                    )
                    .bind(seq)
                    .bind(PAGE_SIZE)
                    .fetch_all(&mut *tx)
                    .await
                }
                None => {
                    sqlx::query("SELECT * FROM capture_entries ORDER BY seq_no DESC LIMIT ?")
                        .bind(PAGE_SIZE)
                        .fetch_all(&mut *tx)
                        .await
                }
            }
            .map_err(map_db_err("读取待清空抓包记录失败", "Failed to read capture entries before clear"))?;
            if rows.is_empty() {
                break;
            }
            let page_len = rows.len();
            cursor_seq = rows.last().map(|r| r.get::<i64, _>("seq_no"));
            for row in &rows {
                let rec = row_to_record_for_snapshot(row);
                let est = rec
                    .request_body_blob
                    .len()
                    .saturating_add(rec.response_body_blob.len())
                    .saturating_add(1024);
                if !captured.is_empty() && acc_bytes.saturating_add(est) > max_bytes {
                    break 'scan;
                }
                acc_bytes = acc_bytes.saturating_add(est);
                captured.push(rec);
            }
            if (page_len as i64) < PAGE_SIZE {
                break;
            }
        }

        let del = sqlx::query("DELETE FROM capture_entries")
            .execute(&mut *tx)
            .await
            .map_err(map_db_err("清空抓包记录失败", "Failed to clear capture entries"))?;
        tx.commit()
            .await
            .map_err(map_db_err("提交清空抓包快照事务失败", "Failed to commit clear-returning capture transaction"))?;
        Ok((del.rows_affected(), captured))
    }

    /// Atomically shifts existing post-clear entries (`seq_no <= shift_up_to_seq`) up by
    /// `shift_delta` and restores `entries` verbatim without FIFO trimming.
    pub async fn restore_entries_batch_shifting(
        &self,
        entries: &[CaptureEntryRecord],
        shift_up_to_seq: i64,
        shift_delta: i64,
    ) -> Result<usize, DesktopHostError> {
        if entries.is_empty() {
            return Ok(0);
        }
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(map_db_err("开启恢复抓包事务失败", "Failed to begin restore capture transaction"))?;
        if shift_delta > 0 && shift_up_to_seq > 0 {
            sqlx::query("UPDATE capture_entries SET seq_no = seq_no + ? WHERE seq_no <= ?")
                .bind(shift_delta)
                .bind(shift_up_to_seq)
                .execute(&mut *tx)
                .await
                .map_err(map_db_err("顺延新抓包序号失败", "Failed to shift post-clear capture sequences"))?;
        }
        insert_entries_in_tx(&mut tx, entries).await?;
        tx.commit()
            .await
            .map_err(map_db_err("提交恢复抓包事务失败", "Failed to commit restore capture transaction"))?;
        Ok(entries.len())
    }

    /// Restores captured records verbatim without FIFO trimming so newer entries stay intact.
    pub async fn restore_entries_batch(
        &self,
        entries: &[CaptureEntryRecord],
    ) -> Result<usize, DesktopHostError> {
        self.restore_entries_batch_shifting(entries, 0, 0).await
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

    /// Exports captured entries (explicit IDs or filtered) as HAR 1.2 JSON in chronological order
    /// with batched reads and optional redaction.
    pub async fn export_har(
        &self,
        ids: Option<&[String]>,
        filter: Option<&CaptureListFilter>,
        redact_sensitive: bool,
    ) -> Result<String, DesktopHostError> {
        let mut records: Vec<CaptureEntryRecord> = Vec::new();
        if let Some(id_list) = ids {
            let unique_ids = collect_unique_non_empty_ids(id_list);
            for chunk in unique_ids.chunks(100) {
                let mut qb: QueryBuilder<Sqlite> =
                    QueryBuilder::new("SELECT * FROM capture_entries WHERE id IN (");
                let mut sep = qb.separated(", ");
                for id in chunk {
                    sep.push_bind(id);
                }
                sep.push_unseparated(")");
                let rows = qb
                    .build()
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err("批量读取 HAR 导出记录失败", "Failed to fetch records for HAR export"))?;
                for row in &rows {
                    records.push(row_to_record_for_snapshot(row));
                }
            }
            records.sort_by_key(|r| r.detail.summary.seq_no);
        } else {
            let eff_filter = filter.cloned().unwrap_or_default();
            let keyword = eff_filter
                .keyword
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let compiled_regex = if eff_filter.is_regex {
                match keyword {
                    Some(kw) => Some(regex::Regex::new(kw).map_err(|err| {
                        DesktopHostError::new(
                            "capture.invalid_filter_regex",
                            format!("过滤正则无效：{err}"),
                            format!("Invalid filter regex: {err}"),
                        )
                    })?),
                    None => None,
                }
            } else {
                None
            };
            let kw_lower = keyword.map(str::to_ascii_lowercase);
            let mut cursor_seq: i64 = -1;
            const PAGE_SIZE: i64 = 128;

            loop {
                let mut qb: QueryBuilder<Sqlite> =
                    QueryBuilder::new("SELECT * FROM capture_entries WHERE seq_no > ");
                qb.push_bind(cursor_seq);
                if !push_common_list_filters(&mut qb, &eff_filter) {
                    break;
                }
                qb.push(" ORDER BY seq_no ASC LIMIT ");
                qb.push_bind(PAGE_SIZE);
                let rows = qb
                    .build()
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err("分页读取 HAR 导出记录失败", "Failed to page records for HAR export"))?;
                if rows.is_empty() {
                    break;
                }
                for row in &rows {
                    let rec = row_to_record_for_snapshot(row);
                    cursor_seq = rec.detail.summary.seq_no;
                    if let Some(kw) = kw_lower.as_deref() {
                        let url_str = build_full_url(&rec.detail.summary);
                        let matched = if let Some(re) = compiled_regex.as_ref() {
                            re.is_match(&url_str)
                                || re.is_match(&rec.detail.summary.method)
                                || re.is_match(&rec.detail.summary.host)
                                || (eff_filter.search_body
                                    && (re.is_match(&String::from_utf8_lossy(&rec.request_body_blob))
                                        || re.is_match(&String::from_utf8_lossy(&rec.response_body_blob))))
                        } else {
                            url_str.to_ascii_lowercase().contains(kw)
                                || rec.detail.summary.method.to_ascii_lowercase().contains(kw)
                                || rec.detail.summary.host.to_ascii_lowercase().contains(kw)
                                || (eff_filter.search_body
                                    && (String::from_utf8_lossy(&rec.request_body_blob)
                                        .to_ascii_lowercase()
                                        .contains(kw)
                                        || String::from_utf8_lossy(&rec.response_body_blob)
                                            .to_ascii_lowercase()
                                            .contains(kw)))
                        };
                        if !matched {
                            continue;
                        }
                    }
                    records.push(rec);
                }
                if (rows.len() as i64) < PAGE_SIZE {
                    break;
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

async fn insert_entries_in_tx(
    tx: &mut sqlx::Transaction<'_, Sqlite>,
    entries: &[CaptureEntryRecord],
) -> Result<(), DesktopHostError> {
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
        let ws_frame_count = d.ws_frames.len() as i64;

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
                matched_rule, ws_frames_json, ws_frame_count,
                client_app_id, client_app_name, client_pid, client_app_kind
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
                ?, ?, ?,
                ?, ?, ?, ?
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
        .bind(ws_frame_count)
        .bind(s.client_app_id.as_deref())
        .bind(s.client_app_name.as_deref())
        .bind(s.client_pid.map(i64::from))
        .bind(client_app_kind_to_str(s.client_app_kind))
        .execute(&mut **tx)
        .await
        .map_err(map_db_err("写入抓包记录失败", "Failed to insert capture entry"))?;
    }
    Ok(())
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
        let mut r = redact_headers(&d.response_headers);
        for (k, v) in &mut r {
            if k.eq_ignore_ascii_case("location") {
                *v = crate::capture::types::redact_url_query_secrets(v);
            }
        }
        r
    } else {
        d.response_headers.clone()
    };

    let raw_full_url = build_full_url(s);
    let full_url = if redact_sensitive {
        crate::capture::types::redact_url_query_secrets(&raw_full_url)
    } else {
        raw_full_url
    };
    let query_str_for_har = if redact_sensitive {
        crate::capture::types::redact_query_string_secrets(&s.query_string)
    } else {
        s.query_string.clone()
    };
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
        "queryString": parse_query_pairs(&query_str_for_har),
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

    let har_resource_type = match canonicalize_resource_type(&s.resource_type, &s.content_type) {
        "xhr" => "xhr",
        "doc" => "document",
        "css" => "stylesheet",
        "js" => "script",
        "font" => "font",
        "img" => "image",
        "media" => "media",
        "manifest" => "manifest",
        "ws" => "websocket",
        "sse" => "eventsource",
        "wasm" => "wasm",
        _ => "other",
    };

    json!({
        "_resourceType": har_resource_type,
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

    let post_data = req.get("postData");
    let req_text = post_data
        .and_then(|p| p.get("text"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            let params = post_data
                .and_then(|p| p.get("params"))
                .and_then(Value::as_array)?;
            if params.is_empty() {
                return None;
            }
            let mut ser = url::form_urlencoded::Serializer::new(String::new());
            for item in params {
                let name = item.get("name").and_then(Value::as_str).unwrap_or("");
                let value = item.get("value").and_then(Value::as_str).unwrap_or("");
                if !name.is_empty() {
                    ser.append_pair(name, value);
                }
            }
            Some(ser.finish())
        })
        .unwrap_or_default();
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
        let cleaned: String = resp_text_raw
            .chars()
            .filter(|c| !c.is_ascii_whitespace())
            .collect();
        let decoded = BASE64_STD.decode(cleaned).unwrap_or_default();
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
    let duration_ms = entry.get("time").and_then(Value::as_f64).unwrap_or(0.0).max(0.0);
    let timings_obj = entry.get("timings").unwrap_or(&Value::Null);
    let timing = CaptureTiming {
        dns_ms: timings_obj.get("dns").and_then(Value::as_f64).unwrap_or(0.0).max(0.0),
        tcp_ms: timings_obj.get("connect").and_then(Value::as_f64).unwrap_or(0.0).max(0.0),
        tls_ms: timings_obj.get("ssl").and_then(Value::as_f64).unwrap_or(0.0).max(0.0),
        ttfb_ms: timings_obj.get("wait").and_then(Value::as_f64).unwrap_or(0.0).max(0.0),
        download_ms: timings_obj.get("receive").and_then(Value::as_f64).unwrap_or(0.0).max(0.0),
        total_ms: duration_ms.max(0.0),
    };

    let ct_lower = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let resource_type = if ct_lower.contains("event-stream") {
        "sse".to_string()
    } else if ct_lower == "websocket" {
        "ws".to_string()
    } else if ct_lower == "application/wasm" {
        "wasm".to_string()
    } else if let Some(hint) = entry
        .get("_resourceType")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        let mapped = canonicalize_resource_type(hint, &content_type);
        if mapped == "other" {
            classify_resource_type_with_context(&method, &path, &request_headers, &content_type)
        } else {
            mapped.to_string()
        }
    } else {
        classify_resource_type_with_context(&method, &path, &request_headers, &content_type)
    };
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
        client_app_id: None,
        client_app_name: None,
        client_pid: None,
        client_app_kind: ClientAppKind::Unknown,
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
    let host_fmt = if s.host.contains(':') && !s.host.starts_with('[') {
        format!("[{}]", s.host)
    } else {
        s.host.clone()
    };
    let authority = if default_port {
        host_fmt
    } else {
        format!("{host_fmt}:{}", s.port)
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

fn push_common_list_filters<'a>(
    qb: &mut QueryBuilder<'a, Sqlite>,
    filter: &'a CaptureListFilter,
) -> bool {
    if let Some(host_focus) = filter
        .host_focus
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        qb.push(" AND LOWER(host) = LOWER(")
            .push_bind(host_focus)
            .push(")");
    }
    if let Some(app_focus) = filter
        .app_focus
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if app_focus.eq_ignore_ascii_case(crate::capture::app_resolver::UNKNOWN_CLIENT_APP_ID) {
            qb.push(" AND (client_app_id IS NULL OR TRIM(client_app_id) = '')");
        } else {
            qb.push(" AND LOWER(client_app_id) = LOWER(")
                .push_bind(app_focus)
                .push(")");
        }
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
        let mut seen: Vec<&'static str> = Vec::new();
        for rt in &filter.resource_types {
            let canon = canonicalize_resource_type(rt, "");
            if !seen.contains(&canon) {
                seen.push(canon);
            }
        }
        qb.push(" AND (");
        for (idx, canon) in seen.iter().enumerate() {
            if idx > 0 {
                qb.push(" OR ");
            }
            match *canon {
                "tunnel" => {
                    qb.push("(LOWER(resource_type) = 'tunnel' OR (LOWER(resource_type) = 'other' AND LOWER(content_type) = 'tunnel'))");
                }
                "other" => {
                    qb.push("(LOWER(resource_type) IN (");
                    let mut sep = qb.separated(", ");
                    for tok in expand_resource_type_filter_tokens(canon) {
                        sep.push_bind(tok);
                    }
                    sep.push_unseparated(") AND LOWER(content_type) != 'tunnel')");
                }
                _ => {
                    qb.push("LOWER(resource_type) IN (");
                    let mut sep = qb.separated(", ");
                    for tok in expand_resource_type_filter_tokens(canon) {
                        sep.push_bind(tok);
                    }
                    sep.push_unseparated(")");
                }
            }
        }
        qb.push(")");
    }
    if !filter.methods.is_empty() {
        qb.push(" AND UPPER(method) IN (");
        let mut sep = qb.separated(", ");
        for method in &filter.methods {
            sep.push_bind(method.trim().to_ascii_uppercase());
        }
        sep.push_unseparated(")");
    }
    if !filter.status_groups.is_empty() {
        let mut clauses: Vec<&'static str> = Vec::new();
        for group in &filter.status_groups {
            match group.trim().to_ascii_lowercase().as_str() {
                "2xx" => clauses.push("(status_code >= 200 AND status_code <= 299)"),
                "3xx" => clauses.push("(status_code >= 300 AND status_code <= 399)"),
                "4xx" => clauses.push("(status_code >= 400 AND status_code <= 499)"),
                "5xx" => clauses.push("(status_code >= 500 AND status_code <= 599)"),
                "err" | "error" | "failed" => {
                    clauses.push("(status_code IS NULL OR error_code IS NOT NULL)")
                }
                _ => {}
            }
        }
        if clauses.is_empty() {
            return false;
        }
        qb.push(" AND (");
        qb.push(clauses.join(" OR "));
        qb.push(")");
    }
    true
}

fn row_to_summary(row: &sqlx::sqlite::SqliteRow) -> CaptureEntrySummary {
    let tls_raw: String = row.get("tls_state");
    let phase_raw: Option<String> = row.get("intercepted_phase");
    let ws_frame_count = row
        .try_get::<i64, _>("ws_frame_count")
        .map(|n| n.max(0) as usize)
        .unwrap_or_else(|_| {
            let ws_raw: String = row
                .try_get("ws_frames_json")
                .unwrap_or_else(|_| "[]".to_string());
            serde_json::from_str::<Vec<CapturedWsFrame>>(&ws_raw)
                .map(|v| v.len())
                .unwrap_or(0)
        });
    let content_type: String = row.get("content_type");
    let raw_resource_type: String = row.get("resource_type");
    let resource_type = canonicalize_resource_type(&raw_resource_type, &content_type).to_string();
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
        content_type,
        resource_type,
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
        client_app_id: row.try_get("client_app_id").ok().flatten(),
        client_app_name: row.try_get("client_app_name").ok().flatten(),
        client_pid: row
            .try_get::<Option<i64>, _>("client_pid")
            .ok()
            .flatten()
            .and_then(|v| u32::try_from(v).ok()),
        client_app_kind: row
            .try_get::<String, _>("client_app_kind")
            .ok()
            .as_deref()
            .map(parse_client_app_kind)
            .unwrap_or(ClientAppKind::Unknown),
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

fn collect_unique_non_empty_ids(ids: &[String]) -> Vec<String> {
    let mut seen = std::collections::HashSet::with_capacity(ids.len());
    let mut out = Vec::with_capacity(ids.len());
    for raw in ids {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && seen.insert(trimmed) {
            out.push(trimmed.to_string());
        }
    }
    out
}

fn row_to_record_for_snapshot(row: &sqlx::sqlite::SqliteRow) -> CaptureEntryRecord {
    let summary = row_to_summary(row);
    let timing_json: String = row.get("timing_json");
    let req_headers_json: String = row.get("request_headers_json");
    let resp_headers_json: String = row.get("response_headers_json");
    let request_body_blob: Vec<u8> = row.get("request_body_blob");
    let response_body_blob: Vec<u8> = row.get("response_body_blob");
    let req_b64 = row.get::<i64, _>("request_body_is_base64") != 0;
    let resp_b64 = row.get::<i64, _>("response_body_is_base64") != 0;
    let ws_raw: String = row.try_get("ws_frames_json").unwrap_or_else(|_| "[]".to_string());
    let ws_frames: Vec<CapturedWsFrame> = serde_json::from_str(&ws_raw).unwrap_or_default();

    // Omit decoded preview strings in undo snapshots; SQLite persists only raw *_body_blob.
    let detail = CaptureEntryDetail {
        summary,
        reason: row.get("reason"),
        protocol: row.get("protocol"),
        client_addr: row.get("client_addr"),
        remote_ip: row.get("remote_ip"),
        upstream_proxy_used: row.get("upstream_proxy_used"),
        timing: serde_json::from_str(&timing_json).unwrap_or_default(),
        request_headers: serde_json::from_str(&req_headers_json).unwrap_or_default(),
        response_headers: serde_json::from_str(&resp_headers_json).unwrap_or_default(),
        request_body_preview: String::new(),
        response_body_preview: String::new(),
        request_body_is_base64: req_b64,
        response_body_is_base64: resp_b64,
        error_message: row.get("error_message"),
        ws_frames,
    };
    CaptureEntryRecord {
        detail,
        request_body_blob,
        response_body_blob,
    }
}

fn client_app_kind_to_str(kind: ClientAppKind) -> &'static str {
    match kind {
        ClientAppKind::LocalApp => "local_app",
        ClientAppKind::RemoteDevice => "remote_device",
        ClientAppKind::Replay => "replay",
        ClientAppKind::Unknown => "unknown",
    }
}

fn parse_client_app_kind(raw: &str) -> ClientAppKind {
    match raw {
        "local_app" => ClientAppKind::LocalApp,
        "remote_device" => ClientAppKind::RemoteDevice,
        "replay" => ClientAppKind::Replay,
        _ => ClientAppKind::Unknown,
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
                    client_app_id: None,
                    client_app_name: None,
                    client_pid: None,
                    client_app_kind: ClientAppKind::Unknown,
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

    #[tokio::test]
    async fn returning_delete_clear_chunking_and_restore_preserve_blobs_and_new_rows() {
        use crate::capture::types::CapturedWsFrame;
        let dir = tempfile::tempdir().expect("tempdir");
        let db = RuntimeDb::open(&dir.path().join("runtime.db")).await.expect("open db");
        let store = CaptureStore::init(db.pool().clone()).await.expect("init capture store");

        let mut records = Vec::with_capacity(425);
        for i in 1..=425i64 {
            let mut rec = sample_record(
                &format!("row-{i}"),
                i,
                if i % 2 == 0 { "even.test" } else { "odd.test" },
                200,
            );
            rec.request_body_blob = vec![0x00, (i % 256) as u8, 0xff];
            rec.response_body_blob = vec![0xfe, (i % 251) as u8, 0x01];
            rec.detail.request_body_is_base64 = true;
            rec.detail.response_body_is_base64 = true;
            rec.detail.ws_frames = vec![CapturedWsFrame {
                seq: 0,
                direction: "send".to_string(),
                opcode: "text".to_string(),
                payload_preview: format!("ws-{i}"),
                size_bytes: 4,
                is_base64: false,
                truncated: false,
                timestamp_ms: 1_760_000_000_000 + i,
            }];
            records.push(rec);
        }
        store.insert_entries_batch(&records, 1000).await.unwrap();
        assert_eq!(store.count_entries().await.unwrap(), 425);

        // Chunked >400 delete_entries_returning and delete_entries.
        let ids: Vec<String> = (1..=410).map(|i| format!("row-{i}")).collect();
        let removed = store.delete_entries_returning(&ids).await.unwrap();
        assert_eq!(removed.len(), 410);
        assert_eq!(removed[0].detail.summary.seq_no, 410);
        assert!(removed[0].detail.request_body_preview.is_empty());
        assert_eq!(store.count_entries().await.unwrap(), 15);

        // Restore without trimming newer rows.
        let restored = store.restore_entries_batch(&removed).await.unwrap();
        assert_eq!(restored, 410);
        assert_eq!(store.count_entries().await.unwrap(), 425);
        let check = store.get_entry_record("row-7").await.unwrap().unwrap();
        assert_eq!(check.request_body_blob, vec![0x00, 7, 0xff]);
        assert_eq!(check.response_body_blob, vec![0xfe, 7, 0x01]);
        assert_eq!(check.detail.ws_frames.len(), 1);
        assert_eq!(check.detail.ws_frames[0].payload_preview, "ws-7");

        // Redo chunked delete_entries (>400 IDs) keeps remaining 15 rows.
        assert_eq!(store.delete_entries(&ids).await.unwrap(), 410);
        assert_eq!(store.count_entries().await.unwrap(), 15);

        // delete_entries_by_host_returning and clear_entries_returning with byte cap.
        let (host_deleted, by_host) = store
            .delete_entries_by_host_returning("even.test", 10 * 1024 * 1024)
            .await
            .unwrap();
        assert_eq!(host_deleted, 7);
        assert_eq!(by_host.len(), 7);
        assert_eq!(store.count_entries().await.unwrap(), 8);

        // Tight byte cap returns full deleted count while capping snapshot to at least 1 newest row.
        let (cleared_deleted, cleared_capped) = store.clear_entries_returning(1024).await.unwrap();
        assert_eq!(cleared_deleted, 8);
        assert_eq!(cleared_capped.len(), 1);
        assert_eq!(store.count_entries().await.unwrap(), 0);

        store.restore_entries_batch(&cleared_capped).await.unwrap();
        store.restore_entries_batch(&by_host).await.unwrap();
        assert_eq!(store.count_entries().await.unwrap(), 8);

        // URL keyword search matches full host/path without stray space, and ws_frame_count persists.
        let found = store
            .list_entries(&CaptureListFilter {
                keyword: Some("even.test/".to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
        assert!(!found.is_empty());
        assert!(found.iter().all(|s| s.ws_frame_count == 1));
    }

    #[tokio::test]
    async fn export_har_pages_past_500_in_asc_order_redacts_query_and_imports_params() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = RuntimeDb::open(&dir.path().join("runtime.db")).await.expect("open db");
        let store = CaptureStore::init(db.pool().clone()).await.expect("init capture store");

        let mut recs = Vec::with_capacity(520);
        for i in 1..=520i64 {
            let mut r = sample_record(&format!("har-{i}"), i, "har.test", 200);
            r.detail.summary.query_string = "page=1&access_token=topsecret".to_string();
            r.detail
                .response_headers
                .insert("Location".to_string(), "https://har.test/next?token=locsecret".to_string());
            recs.push(r);
        }
        store.insert_entries_batch(&recs, 1000).await.unwrap();

        let har_str = store.export_har(None, None, true).await.unwrap();
        assert!(!har_str.contains("topsecret"));
        assert!(!har_str.contains("locsecret"));
        let har_val: Value = serde_json::from_str(&har_str).unwrap();
        let arr = har_val["log"]["entries"].as_array().unwrap();
        assert_eq!(arr.len(), 520);
        // Verify chronological order (oldest started_at_ms first).
        let first_dt = arr[0]["startedDateTime"].as_str().unwrap();
        let last_dt = arr[519]["startedDateTime"].as_str().unwrap();
        assert!(first_dt < last_dt, "expected ASC order: {first_dt} vs {last_dt}");

        // Verify HAR import handles whitespace-wrapped base64, postData.params, and negative time.
        let import_json = serde_json::json!({
            "log": {
                "entries": [{
                    "startedDateTime": "2026-01-01T00:00:00Z",
                    "time": -5.0,
                    "request": {
                        "method": "POST",
                        "url": "https://har.test/submit",
                        "headers": [],
                        "postData": {
                            "params": [{"name": "a", "value": "1"}, {"name": "b", "value": "hello world"}]
                        }
                    },
                    "response": {
                        "status": 200,
                        "statusText": "OK",
                        "headers": [],
                        "content": {
                            "mimeType": "application/octet-stream",
                            "encoding": "base64",
                            "text": "AQID\nBA=="
                        }
                    }
                }]
            }
        })
        .to_string();
        let imported = store.import_har(&import_json, 1000).await.unwrap();
        assert_eq!(imported.len(), 1);
        assert_eq!(imported[0].duration_ms, 0.0);
        let rec = store.get_entry_record(&imported[0].id).await.unwrap().unwrap();
        assert_eq!(String::from_utf8(rec.request_body_blob).unwrap(), "a=1&b=hello+world");
        assert_eq!(rec.response_body_blob, vec![1, 2, 3, 4]);
    }

    #[tokio::test]
    async fn restore_entries_batch_shifting_updates_only_in_range_rows() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = RuntimeDb::open(&dir.path().join("runtime.db")).await.expect("open db");
        let store = CaptureStore::init(db.pool().clone()).await.expect("init capture store");

        let post_clear = vec![
            sample_record("new-1", 1, "new.test", 200),
            sample_record("new-2", 2, "new.test", 200),
            sample_record("future-10", 10, "new.test", 200),
        ];
        store.insert_entries_batch(&post_clear, 100).await.unwrap();

        let restored = vec![
            sample_record("old-1", 1, "old.test", 200),
            sample_record("old-2", 2, "old.test", 200),
            sample_record("old-3", 3, "old.test", 200),
        ];
        assert_eq!(
            store.restore_entries_batch_shifting(&restored, 2, 3).await.unwrap(),
            3
        );

        let listed = store
            .list_entries(&CaptureListFilter {
                limit: Some(20),
                ..Default::default()
            })
            .await
            .unwrap();
        let pairs: Vec<(&str, i64)> = listed
            .iter()
            .map(|e| (e.id.as_str(), e.seq_no))
            .collect();
        assert_eq!(
            pairs,
            vec![
                ("future-10", 10),
                ("new-2", 5),
                ("new-1", 4),
                ("old-3", 3),
                ("old-2", 2),
                ("old-1", 1),
            ]
        );
    }

    #[tokio::test]
    async fn app_columns_migration_filter_and_delete_by_app_work() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = RuntimeDb::open(&dir.path().join("legacy.db")).await.expect("open db");
        // Simulate a legacy capture_entries table lacking client_app_* columns.
        sqlx::query(
            "CREATE TABLE capture_entries (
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
                is_binary INTEGER NOT NULL DEFAULT 0
            )",
        )
        .execute(db.pool())
        .await
        .unwrap();

        let store = CaptureStore::init(db.pool().clone()).await.expect("migrate capture store");
        let mut chrome = sample_record("c1", 1, "api.foo.com", 200);
        chrome.detail.summary.client_app_id = Some("com.google.Chrome".to_string());
        chrome.detail.summary.client_app_name = Some("Google Chrome".to_string());
        chrome.detail.summary.client_pid = Some(1234);
        chrome.detail.summary.client_app_kind = ClientAppKind::LocalApp;

        let mut cursor = sample_record("c2", 2, "api.bar.com", 200);
        cursor.detail.summary.client_app_id = Some("com.todesktop.cursor".to_string());
        cursor.detail.summary.client_app_name = Some("Cursor".to_string());
        cursor.detail.summary.client_pid = Some(5678);
        cursor.detail.summary.client_app_kind = ClientAppKind::LocalApp;

        let unknown = sample_record("u1", 3, "unknown.test", 404);
        store
            .insert_entries_batch(&[chrome, cursor, unknown], 100)
            .await
            .unwrap();

        let chrome_only = store
            .list_entries(&CaptureListFilter {
                app_focus: Some("com.google.chrome".to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(chrome_only.len(), 1);
        assert_eq!(chrome_only[0].id, "c1");
        assert_eq!(chrome_only[0].client_app_name.as_deref(), Some("Google Chrome"));
        assert_eq!(chrome_only[0].client_pid, Some(1234));
        assert_eq!(chrome_only[0].client_app_kind, ClientAppKind::LocalApp);

        let unknown_only = store
            .list_entries(&CaptureListFilter {
                app_focus: Some("__unknown__".to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(unknown_only.len(), 1);
        assert_eq!(unknown_only[0].id, "u1");

        let (del_chrome, snap_chrome) = store
            .delete_entries_by_app_returning("com.google.chrome", 1024 * 1024)
            .await
            .unwrap();
        assert_eq!(del_chrome, 1);
        assert_eq!(snap_chrome[0].detail.summary.id, "c1");

        let (del_unknown, snap_unknown) = store
            .delete_entries_by_app_returning("__unknown__", 1024 * 1024)
            .await
            .unwrap();
        assert_eq!(del_unknown, 1);
        assert_eq!(snap_unknown[0].detail.summary.id, "u1");

        let remaining = store.list_entries(&CaptureListFilter::default()).await.unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, "c2");
    }

    #[tokio::test]
    async fn resource_type_canonicalizes_legacy_rows_filters_and_imports_har_hints() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = RuntimeDb::open(&dir.path().join("legacy_rt.db")).await.expect("open db");
        let store = CaptureStore::init(db.pool().clone()).await.expect("init capture store");

        let mut legacy_json = sample_record("rt-json", 1, "api.test", 200);
        legacy_json.detail.summary.resource_type = "json".to_string();
        legacy_json.detail.summary.content_type = "application/json".to_string();

        let mut legacy_html = sample_record("rt-html", 2, "web.test", 200);
        legacy_html.detail.summary.resource_type = "html".to_string();
        legacy_html.detail.summary.content_type = "text/html".to_string();

        let mut legacy_bin = sample_record("rt-bin", 3, "dl.test", 200);
        legacy_bin.detail.summary.resource_type = "bin".to_string();
        legacy_bin.detail.summary.content_type = "application/octet-stream".to_string();

        let mut legacy_tunnel = sample_record("rt-tunnel", 4, "tun.test", 200);
        legacy_tunnel.detail.summary.resource_type = "other".to_string();
        legacy_tunnel.detail.summary.content_type = "tunnel".to_string();

        store
            .insert_entries_batch(&[legacy_json, legacy_html, legacy_bin, legacy_tunnel], 100)
            .await
            .unwrap();

        let all = store.list_entries(&CaptureListFilter::default()).await.unwrap();
        let by_id: BTreeMap<&str, &str> = all
            .iter()
            .map(|e| (e.id.as_str(), e.resource_type.as_str()))
            .collect();
        assert_eq!(by_id.get("rt-json"), Some(&"xhr"));
        assert_eq!(by_id.get("rt-html"), Some(&"doc"));
        assert_eq!(by_id.get("rt-bin"), Some(&"other"));
        assert_eq!(by_id.get("rt-tunnel"), Some(&"tunnel"));

        let xhr_rows = store
            .list_entries(&CaptureListFilter {
                resource_types: vec!["xhr".to_string()],
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(xhr_rows.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), vec!["rt-json"]);

        let doc_rows = store
            .list_entries(&CaptureListFilter {
                resource_types: vec!["doc".to_string()],
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(doc_rows.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), vec!["rt-html"]);

        let tunnel_rows = store
            .list_entries(&CaptureListFilter {
                resource_types: vec!["tunnel".to_string()],
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(tunnel_rows.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), vec!["rt-tunnel"]);

        let other_rows = store
            .list_entries(&CaptureListFilter {
                resource_types: vec!["other".to_string()],
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(other_rows.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), vec!["rt-bin"]);

        // Export emits Chrome-compatible `_resourceType` and import honors hints + Sec-Fetch-Dest.
        let har_out = store
            .export_har(Some(&["rt-json".to_string()]), None, true)
            .await
            .unwrap();
        let har_val: Value = serde_json::from_str(&har_out).unwrap();
        assert_eq!(har_val["log"]["entries"][0]["_resourceType"], "xhr");

        let har_in = serde_json::json!({
            "log": {
                "entries": [
                    {
                        "_resourceType": "fetch",
                        "startedDateTime": "2026-01-01T00:00:00Z",
                        "time": 10.0,
                        "request": { "method": "GET", "url": "https://api.test/a", "headers": [] },
                        "response": { "status": 200, "statusText": "OK", "headers": [], "content": { "mimeType": "text/plain", "text": "ok" } }
                    },
                    {
                        "startedDateTime": "2026-01-01T00:00:01Z",
                        "time": 10.0,
                        "request": {
                            "method": "GET",
                            "url": "https://api.test/b",
                            "headers": [{ "name": "Sec-Fetch-Dest", "value": "font" }]
                        },
                        "response": { "status": 200, "statusText": "OK", "headers": [], "content": { "mimeType": "", "text": "" } }
                    },
                    {
                        "_resourceType": "fetch",
                        "startedDateTime": "2026-01-01T00:00:02Z",
                        "time": 10.0,
                        "request": { "method": "GET", "url": "https://api.test/sse", "headers": [] },
                        "response": { "status": 200, "statusText": "OK", "headers": [], "content": { "mimeType": "text/event-stream", "text": "" } }
                    }
                ]
            }
        })
        .to_string();
        let imported = store.import_har(&har_in, 100).await.unwrap();
        assert_eq!(imported.len(), 3);
        assert_eq!(imported[0].resource_type, "xhr");
        assert_eq!(imported[1].resource_type, "font");
        assert_eq!(imported[2].resource_type, "sse");
    }
}

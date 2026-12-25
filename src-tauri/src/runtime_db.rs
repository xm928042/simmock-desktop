//! Application-private SQLite (WAL) runtime cache and local telemetry database.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::time::Duration;

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use simmock_protocol::{
    validate_load_report, BankOperationType, DataSourceType, EnvironmentScope, ExampleStub,
    LoadReportEnvelope, LoadReportSource, LoadReportSummary, ProtocolKind, SimMockProjectEnvelope,
};
use simmock_runner::{MockMatchSource, MockTrafficEvent};
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};
use sqlx::{QueryBuilder, Row, Sqlite, SqlitePool};
use uuid::Uuid;

use crate::error::{scrub_sensitive_text, DesktopHostError};
use crate::workspace_store::SavedRequestSpec;

/// Default maximum number of traffic log rows retained per workspace.
pub const DEFAULT_LOG_MAX_ROWS: usize = 10_000;

/// Default maximum age in days for traffic log rows retained per workspace.
pub const DEFAULT_LOG_RETENTION_DAYS: i64 = 14;

/// Default rolling snapshot cap per `(workspace_id, api_key, example_name)`.
pub const DEFAULT_MAX_EXAMPLE_VERSIONS: usize = 50;

/// Maximum client-side debug history entries retained per workspace (and global quick bucket).
pub const MAX_DEBUG_HISTORY_PER_BUCKET: i64 = 500;

const DEFAULT_DEBUG_HISTORY_LIMIT: usize = 100;

const DEFAULT_LOG_QUERY_LIMIT: usize = 100;
const MAX_QUERY_LIMIT: usize = 10_000;
const MAX_SEARCH_LIMIT: usize = 1_000;
const SQLITE_POOL_MAX_CONNECTIONS: u32 = 8;
const SQLITE_BUSY_TIMEOUT_SECS: u64 = 5;

const EXACT_SENSITIVE_HEADERS: [&str; 8] = [
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "x-simmock-token",
    "x-auth-token",
    "x-access-token",
];

const SENSITIVE_HEADER_SUBSTRINGS: [&str; 8] = [
    "secret",
    "token",
    "password",
    "passwd",
    "credential",
    "api-key",
    "api_key",
    "apikey",
];

/// Workspace metadata and sync baseline record persisted in `workspaces`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceRecord {
    /// Stable workspace identifier.
    pub id: String,
    /// Canonical absolute path of the workspace root directory.
    pub root_path: String,
    /// Project slug code from `simmock.project.json`.
    pub project_code: String,
    /// Human-readable project display name.
    pub name: String,
    /// Optional local port override taking precedence over project `default_port`.
    pub local_port_override: Option<u16>,
    /// Currently selected environment slug, if any.
    pub active_env_slug: Option<String>,
    /// Serialized JSON object mapping sync entity keys to last synced SHA-256 hashes.
    pub last_sync_hashes_json: String,
    /// Optional bound remote SimMock Server base URL (credentials forbidden).
    pub remote_server_url: Option<String>,
    /// Optional bound remote SimMock Server project identifier.
    pub remote_project_id: Option<String>,
    /// RFC-3339 UTC timestamp of the last update.
    pub updated_at: String,
}

/// Indexed entity entry returned by [`RuntimeDb::search_entities`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchIndexEntry {
    /// Owning workspace identifier.
    pub workspace_id: String,
    /// Entity category (`api`, `stub`, `scenario`, `load_plan`, `datasource`, `bank_operation`, `environment`).
    pub entity_kind: String,
    /// Unique entity key within `(workspace_id, entity_kind)`.
    pub entity_key: String,
    /// Primary display title.
    pub title: String,
    /// Secondary subtitle context.
    pub subtitle: String,
    /// Optional lowercased wire protocol (`http`, `graphql`, `sse`, `websocket`, `grpc`).
    pub protocol: Option<String>,
    /// RFC-3339 UTC timestamp when this index row was rebuilt.
    pub updated_at: String,
}

/// Secret-scrubbed traffic log record stored in `request_logs`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RequestLogRecord {
    /// Unique traffic event identifier.
    pub id: String,
    /// Owning workspace identifier.
    pub workspace_id: String,
    /// Local port that handled the request.
    pub port: u16,
    /// Lowercased wire protocol name.
    pub protocol: String,
    /// HTTP/protocol method.
    pub method: String,
    /// Scrubbed request path.
    pub path: String,
    /// Response status code.
    pub status_code: u16,
    /// Request handling latency in milliseconds.
    pub latency_ms: f64,
    /// Lowercased response match source (`stub`, `proxy`, `miss`).
    pub match_source: String,
    /// Matched API route key, if any.
    pub matched_api_key: Option<String>,
    /// Matched stub example name, if any.
    pub matched_example_name: Option<String>,
    /// Scrubbed request headers map.
    pub request_headers: BTreeMap<String, String>,
    /// Scrubbed response headers map.
    pub response_headers: BTreeMap<String, String>,
    /// Scrubbed UTF-8 request payload preview.
    pub request_preview: String,
    /// Scrubbed UTF-8 response payload preview.
    pub response_preview: String,
    /// Normalized RFC-3339 UTC timestamp.
    pub timestamp_utc: String,
}

/// Query filter for [`RuntimeDb::query_request_logs`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RequestLogFilter {
    /// Optional wire protocol filter (case-insensitive).
    #[serde(default)]
    pub protocol: Option<String>,
    /// Optional match source filter (`stub`, `proxy`, `miss`).
    #[serde(default)]
    pub match_source: Option<String>,
    /// Optional multi-word search text across path, method, API key, stub name, and previews.
    #[serde(default)]
    pub search: Option<String>,
    /// Optional inclusive minimum HTTP status code.
    #[serde(default)]
    pub status_min: Option<u16>,
    /// Optional inclusive maximum HTTP status code.
    #[serde(default)]
    pub status_max: Option<u16>,
    /// Maximum rows to return (defaults to 100 when omitted).
    #[serde(default)]
    pub limit: Option<usize>,
    /// Row offset for pagination (defaults to 0 when omitted).
    #[serde(default)]
    pub offset: Option<usize>,
}

/// Secret-scrubbed client-side outbound debug history record stored in `debug_history`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DebugHistoryRecord {
    pub id: String,
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub protocol: String,
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub status_code: Option<i64>,
    #[serde(default)]
    pub latency_ms: Option<f64>,
    #[serde(default)]
    pub response_size_bytes: Option<i64>,
    pub request_snapshot_json: String,
    pub response_snapshot_json: String,
    #[serde(default)]
    pub error_json: Option<String>,
    pub created_at_utc: String,
}

/// Filter parameters for querying client-side debug history from SQLite.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct DebugHistoryQuery {
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub search: Option<String>,
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
}

/// Summary metadata for a saved stub example snapshot in `example_versions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExampleVersionSummary {
    /// Monotonically increasing snapshot identifier.
    pub id: i64,
    /// Owning workspace identifier.
    pub workspace_id: String,
    /// Canonical API route key (`METHOD:/path`).
    pub api_key: String,
    /// Stub example name.
    pub example_name: String,
    /// Scrubbed human note describing the snapshot.
    pub note: String,
    /// RFC-3339 UTC creation timestamp.
    pub created_at: String,
}

/// Full stub snapshot record returned for rollback inspection.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExampleVersionRecord {
    /// Monotonically increasing snapshot identifier.
    pub id: i64,
    /// Owning workspace identifier.
    pub workspace_id: String,
    /// Canonical API route key (`METHOD:/path`).
    pub api_key: String,
    /// Stub example name.
    pub example_name: String,
    /// Restorable [`ExampleStub`] payload.
    pub stub: ExampleStub,
    /// Scrubbed human note describing the snapshot.
    pub note: String,
    /// RFC-3339 UTC creation timestamp.
    pub created_at: String,
}

/// Summary listing row for archived load test reports in `load_reports`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LoadReportSummaryRow {
    /// Unique report identifier.
    pub report_id: String,
    /// Owning workspace identifier.
    pub workspace_id: String,
    /// Target project slug code.
    pub project_code: String,
    /// Executed load plan identifier.
    pub plan_id: String,
    /// Executed scenario identifier.
    pub scenario_id: String,
    /// Execution origin (`desktop`, `cli`, `server`, `worker`).
    pub source: String,
    /// Overall SLA evaluation pass flag.
    pub sla_passed: bool,
    /// Mean sustained requests per second.
    pub avg_rps: f64,
    /// Peak 1-second window requests per second.
    pub peak_rps: f64,
    /// 99th percentile latency in milliseconds.
    pub p99_ms: f64,
    /// Ratio of failed requests to total requests (`0.0..=1.0`).
    pub error_rate: f64,
    /// Normalized RFC-3339 UTC run start timestamp.
    pub started_at: String,
    /// Normalized RFC-3339 UTC run end timestamp.
    pub ended_at: String,
}

/// Numeric delta between a baseline and candidate load metric.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MetricDelta {
    /// Baseline report metric value.
    pub baseline: f64,
    /// Candidate report metric value.
    pub candidate: f64,
    /// Signed absolute difference (`candidate - baseline`).
    pub delta: f64,
    /// Percentage change relative to baseline (`((candidate - baseline) / baseline) * 100.0`),
    /// or `None` when baseline is zero.
    pub delta_pct: Option<f64>,
}

impl MetricDelta {
    /// Computes finite delta and relative percentage change between `baseline` and `candidate`.
    #[must_use]
    pub fn compute(baseline: f64, candidate: f64) -> Self {
        let base = sanitize_finite(baseline);
        let cand = sanitize_finite(candidate);
        let delta = cand - base;
        let delta_pct = if base.abs() <= f64::EPSILON {
            None
        } else {
            let pct = (delta / base) * 100.0;
            pct.is_finite().then_some(pct)
        };
        Self {
            baseline: base,
            candidate: cand,
            delta,
            delta_pct,
        }
    }
}

/// Side-by-side metric comparison between two archived [`LoadReportEnvelope`] records.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LoadReportComparison {
    /// Baseline report identifier.
    pub baseline_report_id: String,
    /// Candidate report identifier.
    pub candidate_report_id: String,
    /// Whether the baseline report passed SLA checks.
    pub baseline_sla_passed: bool,
    /// Whether the candidate report passed SLA checks.
    pub candidate_sla_passed: bool,
    /// Mean RPS comparison.
    pub avg_rps: MetricDelta,
    /// Peak RPS comparison.
    pub peak_rps: MetricDelta,
    /// Mean latency comparison (ms).
    pub latency_avg_ms: MetricDelta,
    /// P50 latency comparison (ms).
    pub p50_ms: MetricDelta,
    /// P90 latency comparison (ms).
    pub p90_ms: MetricDelta,
    /// P95 latency comparison (ms).
    pub p95_ms: MetricDelta,
    /// P99 latency comparison (ms).
    pub p99_ms: MetricDelta,
    /// P99.9 latency comparison (ms).
    pub p999_ms: MetricDelta,
    /// Error rate comparison (`0.0..=1.0`).
    pub error_rate: MetricDelta,
}

/// Application-private SQLite (WAL) runtime cache and telemetry database.
#[derive(Debug, Clone)]
pub struct RuntimeDb {
    pool: SqlitePool,
}

impl RuntimeDb {
    /// Opens or initializes the SQLite WAL runtime database at `db_path`.
    pub async fn open(db_path: &Path) -> Result<Self, DesktopHostError> {
        ensure_parent_dir(db_path)?;

        let options = SqliteConnectOptions::new()
            .filename(db_path)
            .create_if_missing(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Normal)
            .busy_timeout(Duration::from_secs(SQLITE_BUSY_TIMEOUT_SECS))
            .foreign_keys(true);

        let pool = SqlitePoolOptions::new()
            .max_connections(SQLITE_POOL_MAX_CONNECTIONS)
            .connect_with(options)
            .await
            .map_err(|err| {
                db_error(
                    "无法打开运行时 SQLite 数据库",
                    "Failed to open runtime SQLite database",
                    err,
                )
            })?;

        let db = Self { pool };
        db.init_tables().await?;
        Ok(db)
    }

    /// Returns a shared handle to the underlying SQLite connection pool.
    #[must_use]
    pub fn pool(&self) -> &SqlitePool {
        &self.pool
    }

    async fn init_tables(&self) -> Result<(), DesktopHostError> {
        const DDL_STATEMENTS: [&str; 11] = [
            "CREATE TABLE IF NOT EXISTS workspaces (
                id TEXT PRIMARY KEY NOT NULL,
                root_path TEXT NOT NULL UNIQUE,
                project_code TEXT NOT NULL,
                name TEXT NOT NULL,
                local_port_override INTEGER NULL,
                active_env_slug TEXT NULL,
                last_sync_hashes_json TEXT NOT NULL DEFAULT '{}',
                remote_server_url TEXT NULL,
                remote_project_id TEXT NULL,
                updated_at TEXT NOT NULL
            )",
            "CREATE TABLE IF NOT EXISTS search_index (
                workspace_id TEXT NOT NULL,
                entity_kind TEXT NOT NULL,
                entity_key TEXT NOT NULL,
                title TEXT NOT NULL,
                subtitle TEXT NOT NULL,
                protocol TEXT NULL,
                search_text TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (workspace_id, entity_kind, entity_key),
                FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
            )",
            "CREATE INDEX IF NOT EXISTS idx_search_index_workspace_protocol
                ON search_index (workspace_id, protocol)",
            "CREATE TABLE IF NOT EXISTS request_logs (
                id TEXT PRIMARY KEY NOT NULL,
                workspace_id TEXT NOT NULL,
                port INTEGER NOT NULL,
                protocol TEXT NOT NULL,
                method TEXT NOT NULL,
                path TEXT NOT NULL,
                status_code INTEGER NOT NULL,
                latency_ms REAL NOT NULL,
                match_source TEXT NOT NULL,
                matched_api_key TEXT NULL,
                matched_example_name TEXT NULL,
                request_headers_json TEXT NOT NULL,
                response_headers_json TEXT NOT NULL,
                request_preview TEXT NOT NULL,
                response_preview TEXT NOT NULL,
                timestamp_utc TEXT NOT NULL,
                FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
            )",
            "CREATE INDEX IF NOT EXISTS idx_request_logs_workspace_time
                ON request_logs (workspace_id, timestamp_utc DESC, id DESC)",
            "CREATE TABLE IF NOT EXISTS example_versions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                workspace_id TEXT NOT NULL,
                api_key TEXT NOT NULL,
                example_name TEXT NOT NULL,
                snapshot_json TEXT NOT NULL,
                note TEXT NOT NULL,
                created_at TEXT NOT NULL,
                FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
            )",
            "CREATE INDEX IF NOT EXISTS idx_example_versions_lookup
                ON example_versions (workspace_id, api_key, example_name, id DESC)",
            "CREATE TABLE IF NOT EXISTS load_reports (
                report_id TEXT PRIMARY KEY NOT NULL,
                workspace_id TEXT NOT NULL,
                project_code TEXT NOT NULL,
                plan_id TEXT NOT NULL,
                scenario_id TEXT NOT NULL,
                source TEXT NOT NULL,
                sla_passed INTEGER NOT NULL,
                avg_rps REAL NOT NULL,
                peak_rps REAL NOT NULL,
                p99_ms REAL NOT NULL,
                error_rate REAL NOT NULL,
                started_at TEXT NOT NULL,
                ended_at TEXT NOT NULL,
                report_json TEXT NOT NULL,
                FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
            )",
            "CREATE INDEX IF NOT EXISTS idx_load_reports_workspace_started
                ON load_reports (workspace_id, started_at DESC)",
            "CREATE TABLE IF NOT EXISTS debug_history (
                id TEXT PRIMARY KEY NOT NULL,
                workspace_id TEXT NULL,
                protocol TEXT NOT NULL,
                method TEXT NOT NULL,
                url TEXT NOT NULL,
                status_code INTEGER NULL,
                latency_ms REAL NULL,
                response_size_bytes INTEGER NULL,
                request_snapshot_json TEXT NOT NULL,
                response_snapshot_json TEXT NOT NULL,
                error_json TEXT NULL,
                created_at_utc TEXT NOT NULL
            )",
            "CREATE INDEX IF NOT EXISTS idx_debug_history_ws_time
                ON debug_history (workspace_id, created_at_utc DESC, id DESC)",
        ];

        for ddl in DDL_STATEMENTS {
            sqlx::query(ddl).execute(&self.pool).await.map_err(|err| {
                db_error(
                    "初始化运行时 SQLite 表结构失败",
                    "Failed to initialize runtime SQLite tables",
                    err,
                )
            })?;
        }

        Ok(())
    }

    /// Queries the active SQLite `PRAGMA journal_mode` value (lowercased, e.g. `"wal"`).
    pub async fn journal_mode(&self) -> Result<String, DesktopHostError> {
        let mode: String = sqlx::query_scalar("PRAGMA journal_mode")
            .fetch_one(&self.pool)
            .await
            .map_err(|err| {
                db_error(
                    "读取 SQLite journal_mode 失败",
                    "Failed to query SQLite journal_mode",
                    err,
                )
            })?;
        Ok(mode.to_ascii_lowercase())
    }

    /// Gracefully closes the underlying SQLite connection pool.
    pub async fn close(&self) {
        self.pool.close().await;
    }

    async fn begin_write_tx(
        &self,
        context_zh: &str,
        context_en: &str,
    ) -> Result<sqlx::Transaction<'_, Sqlite>, DesktopHostError> {
        self.pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(|err| db_error(context_zh, context_en, err))
    }

    // -------------------------------------------------------------------------
    // Workspaces
    // -------------------------------------------------------------------------

    /// Inserts or updates a workspace record without triggering `ON DELETE CASCADE`.
    ///
    /// If a workspace already exists for `record.root_path` under another ID, its existing ID is
    /// preserved so child rows (`search_index`, `request_logs`, `example_versions`, `load_reports`)
    /// remain intact.
    pub async fn upsert_workspace(
        &self,
        record: &WorkspaceRecord,
    ) -> Result<WorkspaceRecord, DesktopHostError> {
        let id = require_non_empty(&record.id, "工作区 ID", "workspace id")?;
        let root_path = require_non_empty(&record.root_path, "工作区根目录", "workspace root_path")?;
        let project_code =
            require_non_empty(&record.project_code, "项目标识", "workspace project_code")?;
        let name = require_non_empty(&record.name, "工作区名称", "workspace name")?;
        let active_env_slug = normalize_optional_str(record.active_env_slug.as_deref());
        let remote_server_url = validate_remote_server_url(record.remote_server_url.as_deref())?;
        let remote_project_id = normalize_optional_str(record.remote_project_id.as_deref());
        let last_sync_hashes_json = normalize_sync_hashes_json(&record.last_sync_hashes_json)?;
        let updated_at = normalize_timestamp_or_now(&record.updated_at);
        let port_override_i64 = record.local_port_override.map(i64::from);

        let mut tx = self
            .begin_write_tx("开启工作区事务失败", "Failed to begin workspace transaction")
            .await?;

        let existing_by_id: Option<String> =
            sqlx::query_scalar("SELECT id FROM workspaces WHERE id = ?")
                .bind(&id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(|err| {
                    db_error("查询工作区失败", "Failed to query workspace by id", err)
                })?;

        let existing_by_path: Option<String> =
            sqlx::query_scalar("SELECT id FROM workspaces WHERE root_path = ?")
                .bind(&root_path)
                .fetch_optional(&mut *tx)
                .await
                .map_err(|err| {
                    db_error("按路径查询工作区失败", "Failed to query workspace by path", err)
                })?;

        let persisted_id = match (existing_by_id, existing_by_path) {
            (Some(id_match), Some(path_match)) if id_match != path_match => {
                return Err(DesktopHostError::invalid_input(
                    format!("工作区路径 `{root_path}` 已被其他工作区 `{path_match}` 占用"),
                    format!(
                        "Workspace root_path `{root_path}` is already bound to another workspace `{path_match}`"
                    ),
                ));
            }
            (Some(existing_id), _) | (None, Some(existing_id)) => {
                sqlx::query(
                    "UPDATE workspaces
                     SET root_path = ?,
                         project_code = ?,
                         name = ?,
                         local_port_override = ?,
                         active_env_slug = ?,
                         last_sync_hashes_json = ?,
                         remote_server_url = ?,
                         remote_project_id = ?,
                         updated_at = ?
                     WHERE id = ?",
                )
                .bind(&root_path)
                .bind(&project_code)
                .bind(&name)
                .bind(port_override_i64)
                .bind(&active_env_slug)
                .bind(&last_sync_hashes_json)
                .bind(&remote_server_url)
                .bind(&remote_project_id)
                .bind(&updated_at)
                .bind(&existing_id)
                .execute(&mut *tx)
                .await
                .map_err(|err| {
                    db_error("更新工作区记录失败", "Failed to update workspace record", err)
                })?;
                existing_id
            }
            (None, None) => {
                sqlx::query(
                    "INSERT INTO workspaces (
                         id,
                         root_path,
                         project_code,
                         name,
                         local_port_override,
                         active_env_slug,
                         last_sync_hashes_json,
                         remote_server_url,
                         remote_project_id,
                         updated_at
                     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                )
                .bind(&id)
                .bind(&root_path)
                .bind(&project_code)
                .bind(&name)
                .bind(port_override_i64)
                .bind(&active_env_slug)
                .bind(&last_sync_hashes_json)
                .bind(&remote_server_url)
                .bind(&remote_project_id)
                .bind(&updated_at)
                .execute(&mut *tx)
                .await
                .map_err(|err| {
                    db_error("写入工作区记录失败", "Failed to insert workspace record", err)
                })?;
                id
            }
        };

        tx.commit().await.map_err(|err| {
            db_error(
                "提交工作区事务失败",
                "Failed to commit workspace transaction",
                err,
            )
        })?;

        Ok(WorkspaceRecord {
            id: persisted_id,
            root_path,
            project_code,
            name,
            local_port_override: record.local_port_override,
            active_env_slug,
            last_sync_hashes_json,
            remote_server_url,
            remote_project_id,
            updated_at,
        })
    }

    /// Retrieves a workspace record by its ID.
    pub async fn get_workspace(
        &self,
        workspace_id: &str,
    ) -> Result<Option<WorkspaceRecord>, DesktopHostError> {
        let row = sqlx::query(
            "SELECT id, root_path, project_code, name, local_port_override,
                    active_env_slug, last_sync_hashes_json, remote_server_url,
                    remote_project_id, updated_at
             FROM workspaces
             WHERE id = ?",
        )
        .bind(workspace_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|err| db_error("读取工作区失败", "Failed to read workspace", err))?;

        row.map(parse_workspace_row).transpose()
    }

    /// Retrieves a workspace record by its canonical root directory path.
    pub async fn get_workspace_by_path(
        &self,
        root_path: &str,
    ) -> Result<Option<WorkspaceRecord>, DesktopHostError> {
        let row = sqlx::query(
            "SELECT id, root_path, project_code, name, local_port_override,
                    active_env_slug, last_sync_hashes_json, remote_server_url,
                    remote_project_id, updated_at
             FROM workspaces
             WHERE root_path = ?",
        )
        .bind(root_path)
        .fetch_optional(&self.pool)
        .await
        .map_err(|err| db_error("按路径读取工作区失败", "Failed to read workspace by path", err))?;

        row.map(parse_workspace_row).transpose()
    }

    /// Lists all registered workspaces ordered by most recently updated first.
    pub async fn list_workspaces(&self) -> Result<Vec<WorkspaceRecord>, DesktopHostError> {
        let rows = sqlx::query(
            "SELECT id, root_path, project_code, name, local_port_override,
                    active_env_slug, last_sync_hashes_json, remote_server_url,
                    remote_project_id, updated_at
             FROM workspaces
             ORDER BY updated_at DESC, id ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|err| db_error("查询工作区列表失败", "Failed to list workspaces", err))?;

        rows.into_iter().map(parse_workspace_row).collect()
    }

    /// Permanently removes a workspace record from SQLite (cascading `search_index`,
    /// `request_logs`, `example_versions`, and `load_reports`) and clears its scoped
    /// `debug_history` rows while preserving global (`workspace_id IS NULL`) and other
    /// workspaces' history. Never touches files on disk.
    pub async fn delete_workspace(&self, workspace_id: &str) -> Result<bool, DesktopHostError> {
        let id = require_non_empty(workspace_id, "工作区 ID", "workspace id")?;
        let mut tx = self
            .begin_write_tx(
                "开启删除工作区事务失败",
                "Failed to begin delete workspace transaction",
            )
            .await?;

        sqlx::query("DELETE FROM debug_history WHERE workspace_id = ?")
            .bind(&id)
            .execute(&mut *tx)
            .await
            .map_err(|err| {
                db_error(
                    "清理工作区调试历史失败",
                    "Failed to delete workspace debug history",
                    err,
                )
            })?;

        let del_res = sqlx::query("DELETE FROM workspaces WHERE id = ?")
            .bind(&id)
            .execute(&mut *tx)
            .await
            .map_err(|err| db_error("删除工作区记录失败", "Failed to delete workspace", err))?;

        tx.commit().await.map_err(|err| {
            db_error(
                "提交删除工作区事务失败",
                "Failed to commit delete workspace transaction",
                err,
            )
        })?;

        Ok(del_res.rows_affected() > 0)
    }

    /// Updates only the project manifest metadata (`project_code`, `name`, `updated_at`) for an
    /// existing workspace without touching `local_port_override`, `active_env_slug`,
    /// `last_sync_hashes_json`, or remote server bindings.
    pub async fn update_workspace_project_meta(
        &self,
        workspace_id: &str,
        project_code: &str,
        name: &str,
    ) -> Result<WorkspaceRecord, DesktopHostError> {
        let project_code = project_code.trim().to_string();
        let name = name.trim().to_string();
        if project_code.is_empty() {
            return Err(DesktopHostError::invalid_input(
                "工作区项目代码不能为空",
                "Workspace project_code must not be empty",
            ));
        }
        if name.is_empty() {
            return Err(DesktopHostError::invalid_input(
                "工作区名称不能为空",
                "Workspace name must not be empty",
            ));
        }

        let updated_at = now_utc_rfc3339();
        let result = sqlx::query(
            "UPDATE workspaces
             SET project_code = ?, name = ?, updated_at = ?
             WHERE id = ?",
        )
        .bind(&project_code)
        .bind(&name)
        .bind(&updated_at)
        .bind(workspace_id)
        .execute(&self.pool)
        .await
        .map_err(|err| {
            db_error(
                "更新工作区项目元数据失败",
                "Failed to update workspace project metadata",
                err,
            )
        })?;

        if result.rows_affected() == 0 {
            return Err(DesktopHostError::not_found(
                format!("工作区 `{workspace_id}`"),
                format!("Workspace `{workspace_id}`"),
            ));
        }

        self.get_workspace(workspace_id).await?.ok_or_else(|| {
            DesktopHostError::not_found(
                format!("工作区 `{workspace_id}`"),
                format!("Workspace `{workspace_id}`"),
            )
        })
    }

    /// Updates the local mock port override for an existing workspace.
    pub async fn update_workspace_port_override(
        &self,
        workspace_id: &str,
        local_port_override: Option<u16>,
    ) -> Result<WorkspaceRecord, DesktopHostError> {
        let updated_at = now_utc_rfc3339();
        let port_i64 = local_port_override.map(i64::from);

        let result = sqlx::query(
            "UPDATE workspaces
             SET local_port_override = ?, updated_at = ?
             WHERE id = ?",
        )
        .bind(port_i64)
        .bind(&updated_at)
        .bind(workspace_id)
        .execute(&self.pool)
        .await
        .map_err(|err| {
            db_error(
                "更新工作区端口覆写失败",
                "Failed to update workspace port override",
                err,
            )
        })?;

        if result.rows_affected() == 0 {
            return Err(DesktopHostError::not_found(
                format!("工作区 `{workspace_id}`"),
                format!("Workspace `{workspace_id}`"),
            ));
        }

        self.get_workspace(workspace_id).await?.ok_or_else(|| {
            DesktopHostError::not_found(
                format!("工作区 `{workspace_id}`"),
                format!("Workspace `{workspace_id}`"),
            )
        })
    }

    /// Updates the active environment slug for an existing workspace.
    pub async fn update_workspace_active_env(
        &self,
        workspace_id: &str,
        active_env_slug: Option<&str>,
    ) -> Result<WorkspaceRecord, DesktopHostError> {
        let updated_at = now_utc_rfc3339();
        let slug = normalize_optional_str(active_env_slug);

        let result = sqlx::query(
            "UPDATE workspaces
             SET active_env_slug = ?, updated_at = ?
             WHERE id = ?",
        )
        .bind(&slug)
        .bind(&updated_at)
        .bind(workspace_id)
        .execute(&self.pool)
        .await
        .map_err(|err| {
            db_error(
                "更新工作区活动环境失败",
                "Failed to update workspace active environment",
                err,
            )
        })?;

        if result.rows_affected() == 0 {
            return Err(DesktopHostError::not_found(
                format!("工作区 `{workspace_id}`"),
                format!("Workspace `{workspace_id}`"),
            ));
        }

        self.get_workspace(workspace_id).await?.ok_or_else(|| {
            DesktopHostError::not_found(
                format!("工作区 `{workspace_id}`"),
                format!("Workspace `{workspace_id}`"),
            )
        })
    }

    /// Returns the persisted last-sync canonical hash baseline for `workspace_id`.
    pub async fn get_sync_hashes(
        &self,
        workspace_id: &str,
    ) -> Result<BTreeMap<String, String>, DesktopHostError> {
        let raw: Option<String> =
            sqlx::query_scalar("SELECT last_sync_hashes_json FROM workspaces WHERE id = ?")
                .bind(workspace_id)
                .fetch_optional(&self.pool)
                .await
                .map_err(|err| {
                    db_error(
                        "读取同步基线哈希失败",
                        "Failed to read workspace sync hashes",
                        err,
                    )
                })?;

        let Some(json_str) = raw else {
            return Err(DesktopHostError::not_found(
                format!("工作区 `{workspace_id}`"),
                format!("Workspace `{workspace_id}`"),
            ));
        };

        serde_json::from_str::<BTreeMap<String, String>>(&json_str).map_err(|err| {
            DesktopHostError::internal(
                format!("同步基线哈希 JSON 解析失败：{err}"),
                format!("Failed to parse stored sync hashes JSON: {err}"),
            )
        })
    }

    /// Replaces the persisted last-sync canonical hash baseline for `workspace_id`.
    pub async fn set_sync_hashes(
        &self,
        workspace_id: &str,
        hashes: &BTreeMap<String, String>,
    ) -> Result<(), DesktopHostError> {
        let serialized = serde_json::to_string(hashes).map_err(|err| {
            DesktopHostError::internal(
                format!("序列化同步基线哈希失败：{err}"),
                format!("Failed to serialize sync hashes: {err}"),
            )
        })?;
        let updated_at = now_utc_rfc3339();

        let result = sqlx::query(
            "UPDATE workspaces
             SET last_sync_hashes_json = ?, updated_at = ?
             WHERE id = ?",
        )
        .bind(&serialized)
        .bind(&updated_at)
        .bind(workspace_id)
        .execute(&self.pool)
        .await
        .map_err(|err| {
            db_error(
                "保存同步基线哈希失败",
                "Failed to save workspace sync hashes",
                err,
            )
        })?;

        if result.rows_affected() == 0 {
            return Err(DesktopHostError::not_found(
                format!("工作区 `{workspace_id}`"),
                format!("Workspace `{workspace_id}`"),
            ));
        }

        Ok(())
    }

    /// Updates the remote SimMock Server binding for an existing workspace.
    pub async fn update_remote_binding(
        &self,
        workspace_id: &str,
        remote_server_url: Option<&str>,
        remote_project_id: Option<&str>,
    ) -> Result<WorkspaceRecord, DesktopHostError> {
        let server_url = validate_remote_server_url(remote_server_url)?;
        let project_id = normalize_optional_str(remote_project_id);
        let updated_at = now_utc_rfc3339();

        let result = sqlx::query(
            "UPDATE workspaces
             SET remote_server_url = ?, remote_project_id = ?, updated_at = ?
             WHERE id = ?",
        )
        .bind(&server_url)
        .bind(&project_id)
        .bind(&updated_at)
        .bind(workspace_id)
        .execute(&self.pool)
        .await
        .map_err(|err| {
            db_error(
                "更新远端服务端绑定失败",
                "Failed to update remote server binding",
                err,
            )
        })?;

        if result.rows_affected() == 0 {
            return Err(DesktopHostError::not_found(
                format!("工作区 `{workspace_id}`"),
                format!("Workspace `{workspace_id}`"),
            ));
        }

        self.get_workspace(workspace_id).await?.ok_or_else(|| {
            DesktopHostError::not_found(
                format!("工作区 `{workspace_id}`"),
                format!("Workspace `{workspace_id}`"),
            )
        })
    }

    // -------------------------------------------------------------------------
    // Search Index
    // -------------------------------------------------------------------------

    /// Transactionally rebuilds `search_index` entries for `project` entities plus desktop-local
    /// `requests` (`entity_kind = "request"`).
    pub async fn rebuild_search_index_with_requests(
        &self,
        workspace_id: &str,
        project: &SimMockProjectEnvelope,
        requests: &[SavedRequestSpec],
    ) -> Result<usize, DesktopHostError> {
        let mut tx = self
            .begin_write_tx("开启搜索索引事务失败", "Failed to begin search index transaction")
            .await?;

        ensure_workspace_exists_tx(&mut tx, workspace_id).await?;

        sqlx::query("DELETE FROM search_index WHERE workspace_id = ?")
            .bind(workspace_id)
            .execute(&mut *tx)
            .await
            .map_err(|err| {
                db_error(
                    "清理旧搜索索引失败",
                    "Failed to clear existing search index entries",
                    err,
                )
            })?;

        let updated_at = now_utc_rfc3339();
        let rows = build_search_rows(workspace_id, project, requests, &updated_at);
        let total = rows.len();

        for item in rows {
            sqlx::query(
                "INSERT INTO search_index (
                     workspace_id,
                     entity_kind,
                     entity_key,
                     title,
                     subtitle,
                     protocol,
                     search_text,
                     updated_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(workspace_id, entity_kind, entity_key) DO UPDATE SET
                     title = excluded.title,
                     subtitle = excluded.subtitle,
                     protocol = excluded.protocol,
                     search_text = excluded.search_text,
                     updated_at = excluded.updated_at",
            )
            .bind(&item.workspace_id)
            .bind(&item.entity_kind)
            .bind(&item.entity_key)
            .bind(&item.title)
            .bind(&item.subtitle)
            .bind(&item.protocol)
            .bind(&item.search_text)
            .bind(&item.updated_at)
            .execute(&mut *tx)
            .await
            .map_err(|err| {
                db_error(
                    "写入搜索索引条目失败",
                    "Failed to insert search index entry",
                    err,
                )
            })?;
        }

        tx.commit().await.map_err(|err| {
            db_error(
                "提交搜索索引事务失败",
                "Failed to commit search index transaction",
                err,
            )
        })?;

        Ok(total)
    }

    /// Searches indexed workspace entities with multi-word AND matching and escaped SQL `LIKE`.
    pub async fn search_entities(
        &self,
        workspace_id: &str,
        query: &str,
        protocol: Option<&str>,
        limit: usize,
    ) -> Result<Vec<SearchIndexEntry>, DesktopHostError> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let capped_limit = i64::try_from(limit.min(MAX_SEARCH_LIMIT)).unwrap_or(1_000);

        let mut qb: QueryBuilder<'_, Sqlite> = QueryBuilder::new(
            "SELECT workspace_id, entity_kind, entity_key, title, subtitle, protocol, updated_at
             FROM search_index
             WHERE workspace_id = ",
        );
        qb.push_bind(workspace_id);

        if let Some(proto) = normalize_optional_str(protocol) {
            qb.push(" AND protocol = ");
            qb.push_bind(proto.to_ascii_lowercase());
        }

        for token in query.split_whitespace() {
            let escaped = escape_like_literal(&token.to_lowercase());
            let pattern = format!("%{escaped}%");
            qb.push(r" AND search_text LIKE ");
            qb.push_bind(pattern);
            qb.push(r" ESCAPE '\'");
        }

        qb.push(" ORDER BY entity_kind ASC, title ASC, entity_key ASC LIMIT ");
        qb.push_bind(capped_limit);

        let rows = qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(|err| db_error("执行实体搜索失败", "Failed to execute entity search", err))?;

        let mut entries = Vec::with_capacity(rows.len());
        for row in rows {
            entries.push(SearchIndexEntry {
                workspace_id: row.try_get("workspace_id").map_err(column_error)?,
                entity_kind: row.try_get("entity_kind").map_err(column_error)?,
                entity_key: row.try_get("entity_key").map_err(column_error)?,
                title: row.try_get("title").map_err(column_error)?,
                subtitle: row.try_get("subtitle").map_err(column_error)?,
                protocol: row.try_get("protocol").map_err(column_error)?,
                updated_at: row.try_get("updated_at").map_err(column_error)?,
            });
        }

        Ok(entries)
    }

    // -------------------------------------------------------------------------
    // Request Logs
    // -------------------------------------------------------------------------

    /// Inserts a secret-scrubbed [`MockTrafficEvent`] into `request_logs` and enforces
    /// per-workspace retention (`retention_days`) and rolling row cap (`max_rows`).
    pub async fn insert_request_log(
        &self,
        workspace_id: &str,
        event: &MockTrafficEvent,
        max_rows: usize,
        retention_days: i64,
    ) -> Result<(), DesktopHostError> {
        let log_id = if event.id.trim().is_empty() {
            Uuid::new_v4().to_string()
        } else {
            event.id.trim().to_string()
        };
        let protocol = protocol_kind_str(event.protocol);
        let match_source = match_source_str(event.match_source);
        let scrubbed_path = scrub_sensitive_text(&event.path);
        let scrubbed_req_headers = scrub_headers(&event.request_headers);
        let scrubbed_resp_headers = scrub_headers(&event.response_headers);
        let request_headers_json = serde_json::to_string(&scrubbed_req_headers).map_err(|err| {
            DesktopHostError::internal(
                format!("序列化脱敏请求头失败：{err}"),
                format!("Failed to serialize scrubbed request headers: {err}"),
            )
        })?;
        let response_headers_json =
            serde_json::to_string(&scrubbed_resp_headers).map_err(|err| {
                DesktopHostError::internal(
                    format!("序列化脱敏响应头失败：{err}"),
                    format!("Failed to serialize scrubbed response headers: {err}"),
                )
            })?;
        let request_preview = scrub_sensitive_text(&event.request_preview);
        let response_preview = scrub_sensitive_text(&event.response_preview);
        let timestamp_utc = normalize_timestamp_or_now(&event.timestamp_utc);
        let latency_ms = sanitize_finite(event.latency_ms).max(0.0);

        let mut tx = self
            .begin_write_tx("开启流量日志事务失败", "Failed to begin request log transaction")
            .await?;

        sqlx::query(
            "INSERT INTO request_logs (
                 id,
                 workspace_id,
                 port,
                 protocol,
                 method,
                 path,
                 status_code,
                 latency_ms,
                 match_source,
                 matched_api_key,
                 matched_example_name,
                 request_headers_json,
                 response_headers_json,
                 request_preview,
                 response_preview,
                 timestamp_utc
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&log_id)
        .bind(workspace_id)
        .bind(i64::from(event.port))
        .bind(protocol)
        .bind(&event.method)
        .bind(&scrubbed_path)
        .bind(i64::from(event.status_code))
        .bind(latency_ms)
        .bind(match_source)
        .bind(&event.matched_api_key)
        .bind(&event.matched_example_name)
        .bind(&request_headers_json)
        .bind(&response_headers_json)
        .bind(&request_preview)
        .bind(&response_preview)
        .bind(&timestamp_utc)
        .execute(&mut *tx)
        .await
        .map_err(|err| map_workspace_fk_error(err, workspace_id, "写入流量日志失败", "Failed to insert request log"))?;

        prune_request_logs_tx(&mut tx, workspace_id, max_rows, retention_days).await?;

        tx.commit().await.map_err(|err| {
            db_error(
                "提交流量日志事务失败",
                "Failed to commit request log transaction",
                err,
            )
        })?;

        Ok(())
    }

    /// Queries scrubbed traffic logs for `workspace_id` ordered newest first.
    pub async fn query_request_logs(
        &self,
        workspace_id: &str,
        filter: &RequestLogFilter,
    ) -> Result<Vec<RequestLogRecord>, DesktopHostError> {
        let limit = filter.limit.unwrap_or(DEFAULT_LOG_QUERY_LIMIT);
        if limit == 0 {
            return Ok(Vec::new());
        }
        let capped_limit = i64::try_from(limit.min(MAX_QUERY_LIMIT)).unwrap_or(10_000);
        let offset = i64::try_from(filter.offset.unwrap_or(0)).unwrap_or(i64::MAX);

        let mut qb: QueryBuilder<'_, Sqlite> = QueryBuilder::new(
            "SELECT id, workspace_id, port, protocol, method, path, status_code, latency_ms,
                    match_source, matched_api_key, matched_example_name,
                    request_headers_json, response_headers_json,
                    request_preview, response_preview, timestamp_utc
             FROM request_logs
             WHERE workspace_id = ",
        );
        qb.push_bind(workspace_id);

        if let Some(proto) = normalize_optional_str(filter.protocol.as_deref()) {
            qb.push(" AND protocol = ");
            qb.push_bind(proto.to_ascii_lowercase());
        }

        if let Some(source) = normalize_optional_str(filter.match_source.as_deref()) {
            qb.push(" AND match_source = ");
            qb.push_bind(source.to_ascii_lowercase());
        }

        if let Some(min_status) = filter.status_min {
            qb.push(" AND status_code >= ");
            qb.push_bind(i64::from(min_status));
        }

        if let Some(max_status) = filter.status_max {
            qb.push(" AND status_code <= ");
            qb.push_bind(i64::from(max_status));
        }

        if let Some(search) = normalize_optional_str(filter.search.as_deref()) {
            for token in search.split_whitespace() {
                let escaped = escape_like_literal(&token.to_lowercase());
                let pattern = format!("%{escaped}%");
                qb.push(" AND (LOWER(path) LIKE ");
                qb.push_bind(pattern.clone());
                qb.push(r" ESCAPE '\' OR LOWER(method) LIKE ");
                qb.push_bind(pattern.clone());
                qb.push(r" ESCAPE '\' OR LOWER(COALESCE(matched_api_key, '')) LIKE ");
                qb.push_bind(pattern.clone());
                qb.push(r" ESCAPE '\' OR LOWER(COALESCE(matched_example_name, '')) LIKE ");
                qb.push_bind(pattern.clone());
                qb.push(r" ESCAPE '\' OR LOWER(request_preview) LIKE ");
                qb.push_bind(pattern.clone());
                qb.push(r" ESCAPE '\' OR LOWER(response_preview) LIKE ");
                qb.push_bind(pattern);
                qb.push(r" ESCAPE '\')");
            }
        }

        qb.push(" ORDER BY timestamp_utc DESC, id DESC LIMIT ");
        qb.push_bind(capped_limit);
        qb.push(" OFFSET ");
        qb.push_bind(offset);

        let rows = qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(|err| db_error("查询流量日志失败", "Failed to query request logs", err))?;

        rows.into_iter().map(parse_request_log_row).collect()
    }

    /// Removes all traffic logs belonging to `workspace_id`.
    pub async fn clear_request_logs(&self, workspace_id: &str) -> Result<u64, DesktopHostError> {
        let res = sqlx::query("DELETE FROM request_logs WHERE workspace_id = ?")
            .bind(workspace_id)
            .execute(&self.pool)
            .await
            .map_err(|err| db_error("清空流量日志失败", "Failed to clear request logs", err))?;
        Ok(res.rows_affected())
    }

    // -------------------------------------------------------------------------
    // Example Versions
    // -------------------------------------------------------------------------

    /// Persists a snapshot of `stub` and transactionally enforces the rolling version cap
    /// (`max_versions`, defaulting to [`DEFAULT_MAX_EXAMPLE_VERSIONS`] when 0).
    pub async fn save_example_version(
        &self,
        workspace_id: &str,
        api_key: &str,
        example_name: &str,
        stub: &ExampleStub,
        note: &str,
        max_versions: usize,
    ) -> Result<ExampleVersionSummary, DesktopHostError> {
        let workspace_id = require_non_empty(workspace_id, "工作区 ID", "workspace_id")?;
        let api_key = require_non_empty(api_key, "接口路由键", "api_key")?;
        let example_name = require_non_empty(example_name, "Stub 示例名称", "example_name")?;
        let effective_cap = if max_versions == 0 {
            DEFAULT_MAX_EXAMPLE_VERSIONS
        } else {
            max_versions
        };
        let cap_i64 = i64::try_from(effective_cap).unwrap_or(i64::MAX);

        let snapshot_json = serde_json::to_string(stub).map_err(|err| {
            DesktopHostError::internal(
                format!("序列化 Stub 快照失败：{err}"),
                format!("Failed to serialize example stub snapshot: {err}"),
            )
        })?;
        if contains_smp_token(&snapshot_json) {
            return Err(DesktopHostError::new(
                "protocol.secret_leak_detected",
                "Stub 快照包含明文 `smp_` 访问令牌，已拒绝落盘",
                "Refused to save stub snapshot containing a plaintext `smp_` token",
            ));
        }
        if contains_inline_uri_credentials(&snapshot_json) {
            return Err(DesktopHostError::new(
                "protocol.secret_plaintext_forbidden",
                "Stub 快照包含内联明文 URI 凭据（user:pass@），已拒绝落盘",
                "Refused to save stub snapshot containing inline URI credentials (user:pass@)",
            ));
        }

        let scrubbed_note = scrub_sensitive_text(note.trim());
        let created_at = now_utc_rfc3339();

        let mut tx = self
            .begin_write_tx(
                "开启 Stub 快照事务失败",
                "Failed to begin example snapshot transaction",
            )
            .await?;

        let insert_res = sqlx::query(
            "INSERT INTO example_versions (
                 workspace_id,
                 api_key,
                 example_name,
                 snapshot_json,
                 note,
                 created_at
             ) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(&workspace_id)
        .bind(&api_key)
        .bind(&example_name)
        .bind(&snapshot_json)
        .bind(&scrubbed_note)
        .bind(&created_at)
        .execute(&mut *tx)
        .await
        .map_err(|err| {
            map_workspace_fk_error(
                err,
                &workspace_id,
                "保存 Stub 快照失败",
                "Failed to insert example version snapshot",
            )
        })?;

        let new_id = insert_res.last_insert_rowid();

        sqlx::query(
            "DELETE FROM example_versions
             WHERE workspace_id = ?
               AND api_key = ?
               AND example_name = ?
               AND id NOT IN (
                   SELECT id FROM example_versions
                   WHERE workspace_id = ?
                     AND api_key = ?
                     AND example_name = ?
                   ORDER BY id DESC
                   LIMIT ?
               )",
        )
        .bind(&workspace_id)
        .bind(&api_key)
        .bind(&example_name)
        .bind(&workspace_id)
        .bind(&api_key)
        .bind(&example_name)
        .bind(cap_i64)
        .execute(&mut *tx)
        .await
        .map_err(|err| {
            db_error(
                "裁剪历史 Stub 快照失败",
                "Failed to prune older example version snapshots",
                err,
            )
        })?;

        tx.commit().await.map_err(|err| {
            db_error(
                "提交 Stub 快照事务失败",
                "Failed to commit example snapshot transaction",
                err,
            )
        })?;

        Ok(ExampleVersionSummary {
            id: new_id,
            workspace_id,
            api_key,
            example_name,
            note: scrubbed_note,
            created_at,
        })
    }

    /// Lists saved stub snapshots for `(workspace_id, api_key, example_name)` ordered newest first.
    pub async fn list_example_versions(
        &self,
        workspace_id: &str,
        api_key: &str,
        example_name: &str,
    ) -> Result<Vec<ExampleVersionSummary>, DesktopHostError> {
        let rows = sqlx::query(
            "SELECT id, workspace_id, api_key, example_name, note, created_at
             FROM example_versions
             WHERE workspace_id = ?
               AND api_key = ?
               AND example_name = ?
             ORDER BY id DESC",
        )
        .bind(workspace_id)
        .bind(api_key)
        .bind(example_name)
        .fetch_all(&self.pool)
        .await
        .map_err(|err| {
            db_error(
                "查询 Stub 快照列表失败",
                "Failed to list example version snapshots",
                err,
            )
        })?;

        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            items.push(ExampleVersionSummary {
                id: row.try_get("id").map_err(column_error)?,
                workspace_id: row.try_get("workspace_id").map_err(column_error)?,
                api_key: row.try_get("api_key").map_err(column_error)?,
                example_name: row.try_get("example_name").map_err(column_error)?,
                note: row.try_get("note").map_err(column_error)?,
                created_at: row.try_get("created_at").map_err(column_error)?,
            });
        }

        Ok(items)
    }

    /// Retrieves a full stub snapshot record scoped to `workspace_id` for exact rollback.
    pub async fn get_example_version(
        &self,
        workspace_id: &str,
        version_id: i64,
    ) -> Result<ExampleVersionRecord, DesktopHostError> {
        let row = sqlx::query(
            "SELECT id, workspace_id, api_key, example_name, snapshot_json, note, created_at
             FROM example_versions
             WHERE workspace_id = ? AND id = ?",
        )
        .bind(workspace_id)
        .bind(version_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|err| {
            db_error(
                "读取 Stub 快照详情失败",
                "Failed to read example version snapshot",
                err,
            )
        })?;

        let Some(row) = row else {
            return Err(DesktopHostError::not_found(
                format!("Stub 快照 #{version_id}"),
                format!("Example snapshot #{version_id}"),
            ));
        };

        let snapshot_json: String = row.try_get("snapshot_json").map_err(column_error)?;
        let stub: ExampleStub = serde_json::from_str(&snapshot_json).map_err(|err| {
            DesktopHostError::internal(
                format!("反序列化 Stub 快照失败：{err}"),
                format!("Failed to deserialize example stub snapshot: {err}"),
            )
        })?;

        Ok(ExampleVersionRecord {
            id: row.try_get("id").map_err(column_error)?,
            workspace_id: row.try_get("workspace_id").map_err(column_error)?,
            api_key: row.try_get("api_key").map_err(column_error)?,
            example_name: row.try_get("example_name").map_err(column_error)?,
            stub,
            note: row.try_get("note").map_err(column_error)?,
            created_at: row.try_get("created_at").map_err(column_error)?,
        })
    }

    // -------------------------------------------------------------------------
    // Load Reports
    // -------------------------------------------------------------------------

    /// Validates and persists a [`LoadReportEnvelope`] into `load_reports`.
    pub async fn save_load_report(
        &self,
        workspace_id: &str,
        report: &LoadReportEnvelope,
    ) -> Result<LoadReportSummaryRow, DesktopHostError> {
        validate_load_report(report).map_err(DesktopHostError::from)?;
        let workspace_id = require_non_empty(workspace_id, "工作区 ID", "workspace_id")?;
        let report_id = require_non_empty(&report.report_id, "压测报告 ID", "report_id")?;

        let mut sanitized_report = report.clone();
        let mut scrubbed_breakdown = BTreeMap::new();
        for (raw_key, &count) in &report.summary.error_breakdown {
            let clean_key = scrub_sensitive_text(raw_key);
            scrubbed_breakdown
                .entry(clean_key)
                .and_modify(|existing: &mut u64| *existing = existing.saturating_add(count))
                .or_insert(count);
        }
        sanitized_report.summary.error_breakdown = scrubbed_breakdown;

        let report_json = serde_json::to_string(&sanitized_report).map_err(|err| {
            DesktopHostError::internal(
                format!("序列化压测报告失败：{err}"),
                format!("Failed to serialize load report: {err}"),
            )
        })?;
        if contains_smp_token(&report_json) {
            return Err(DesktopHostError::new(
                "protocol.secret_leak_detected",
                "压测报告包含明文 `smp_` 访问令牌，已拒绝落盘",
                "Refused to persist load report containing a plaintext `smp_` token",
            ));
        }
        if contains_inline_uri_credentials(&report_json) {
            return Err(DesktopHostError::new(
                "protocol.secret_plaintext_forbidden",
                "压测报告包含内联明文 URI 凭据（user:pass@），已拒绝落盘",
                "Refused to persist load report containing inline URI credentials (user:pass@)",
            ));
        }

        let source = load_report_source_str(sanitized_report.source).to_string();
        let sla_passed_i64 = i64::from(sanitized_report.sla_passed);
        let avg_rps = sanitize_finite(sanitized_report.summary.avg_rps);
        let peak_rps = sanitize_finite(sanitized_report.summary.peak_rps);
        let p99_ms = sanitize_finite(sanitized_report.summary.latency_ms.p99);
        let error_rate = compute_error_rate(&sanitized_report.summary);
        let started_at = normalize_timestamp_or_now(&sanitized_report.started_at);
        let ended_at = normalize_timestamp_or_now(&sanitized_report.ended_at);

        let mut tx = self
            .begin_write_tx("开启压测报告事务失败", "Failed to begin load report transaction")
            .await?;

        let existing_owner: Option<String> =
            sqlx::query_scalar("SELECT workspace_id FROM load_reports WHERE report_id = ?")
                .bind(&report_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(|err| {
                    db_error(
                        "检查压测报告归属失败",
                        "Failed to inspect existing load report owner",
                        err,
                    )
                })?;

        if let Some(owner) = existing_owner {
            if owner != workspace_id {
                return Err(DesktopHostError::invalid_input(
                    format!("压测报告 `{report_id}` 已归属其他工作区"),
                    format!("Load report `{report_id}` already belongs to another workspace"),
                ));
            }
        }

        sqlx::query(
            "INSERT INTO load_reports (
                 report_id,
                 workspace_id,
                 project_code,
                 plan_id,
                 scenario_id,
                 source,
                 sla_passed,
                 avg_rps,
                 peak_rps,
                 p99_ms,
                 error_rate,
                 started_at,
                 ended_at,
                 report_json
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(report_id) DO UPDATE SET
                 project_code = excluded.project_code,
                 plan_id = excluded.plan_id,
                 scenario_id = excluded.scenario_id,
                 source = excluded.source,
                 sla_passed = excluded.sla_passed,
                 avg_rps = excluded.avg_rps,
                 peak_rps = excluded.peak_rps,
                 p99_ms = excluded.p99_ms,
                 error_rate = excluded.error_rate,
                 started_at = excluded.started_at,
                 ended_at = excluded.ended_at,
                 report_json = excluded.report_json",
        )
        .bind(&report_id)
        .bind(&workspace_id)
        .bind(&report.project_code)
        .bind(&report.plan_id)
        .bind(&report.scenario_id)
        .bind(&source)
        .bind(sla_passed_i64)
        .bind(avg_rps)
        .bind(peak_rps)
        .bind(p99_ms)
        .bind(error_rate)
        .bind(&started_at)
        .bind(&ended_at)
        .bind(&report_json)
        .execute(&mut *tx)
        .await
        .map_err(|err| {
            map_workspace_fk_error(
                err,
                &workspace_id,
                "保存压测报告失败",
                "Failed to persist load report",
            )
        })?;

        tx.commit().await.map_err(|err| {
            db_error(
                "提交压测报告事务失败",
                "Failed to commit load report transaction",
                err,
            )
        })?;

        Ok(LoadReportSummaryRow {
            report_id,
            workspace_id,
            project_code: report.project_code.clone(),
            plan_id: report.plan_id.clone(),
            scenario_id: report.scenario_id.clone(),
            source,
            sla_passed: report.sla_passed,
            avg_rps,
            peak_rps,
            p99_ms,
            error_rate,
            started_at,
            ended_at,
        })
    }

    /// Lists archived load report summaries for `workspace_id`, optionally filtered by `plan_id`.
    pub async fn list_load_reports(
        &self,
        workspace_id: &str,
        plan_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<LoadReportSummaryRow>, DesktopHostError> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let capped_limit = i64::try_from(limit.min(MAX_QUERY_LIMIT)).unwrap_or(10_000);

        let mut qb: QueryBuilder<'_, Sqlite> = QueryBuilder::new(
            "SELECT report_id, workspace_id, project_code, plan_id, scenario_id, source,
                    sla_passed, avg_rps, peak_rps, p99_ms, error_rate, started_at, ended_at
             FROM load_reports
             WHERE workspace_id = ",
        );
        qb.push_bind(workspace_id);

        if let Some(plan) = normalize_optional_str(plan_id) {
            qb.push(" AND plan_id = ");
            qb.push_bind(plan);
        }

        qb.push(" ORDER BY started_at DESC, report_id DESC LIMIT ");
        qb.push_bind(capped_limit);

        let rows = qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(|err| db_error("查询压测报告列表失败", "Failed to list load reports", err))?;

        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            let sla_raw: i64 = row.try_get("sla_passed").map_err(column_error)?;
            items.push(LoadReportSummaryRow {
                report_id: row.try_get("report_id").map_err(column_error)?,
                workspace_id: row.try_get("workspace_id").map_err(column_error)?,
                project_code: row.try_get("project_code").map_err(column_error)?,
                plan_id: row.try_get("plan_id").map_err(column_error)?,
                scenario_id: row.try_get("scenario_id").map_err(column_error)?,
                source: row.try_get("source").map_err(column_error)?,
                sla_passed: sla_raw != 0,
                avg_rps: row.try_get("avg_rps").map_err(column_error)?,
                peak_rps: row.try_get("peak_rps").map_err(column_error)?,
                p99_ms: row.try_get("p99_ms").map_err(column_error)?,
                error_rate: row.try_get("error_rate").map_err(column_error)?,
                started_at: row.try_get("started_at").map_err(column_error)?,
                ended_at: row.try_get("ended_at").map_err(column_error)?,
            });
        }

        Ok(items)
    }

    /// Loads the full [`LoadReportEnvelope`] scoped to `workspace_id`.
    pub async fn get_load_report(
        &self,
        workspace_id: &str,
        report_id: &str,
    ) -> Result<LoadReportEnvelope, DesktopHostError> {
        let raw: Option<String> = sqlx::query_scalar(
            "SELECT report_json FROM load_reports WHERE workspace_id = ? AND report_id = ?",
        )
        .bind(workspace_id)
        .bind(report_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|err| db_error("读取压测报告详情失败", "Failed to read load report", err))?;

        let Some(report_json) = raw else {
            return Err(DesktopHostError::not_found(
                format!("压测报告 `{report_id}`"),
                format!("Load report `{report_id}`"),
            ));
        };

        serde_json::from_str::<LoadReportEnvelope>(&report_json).map_err(|err| {
            DesktopHostError::internal(
                format!("反序列化压测报告失败：{err}"),
                format!("Failed to deserialize stored load report: {err}"),
            )
        })
    }

    /// Deletes an archived load report scoped to `workspace_id`.
    pub async fn delete_load_report(
        &self,
        workspace_id: &str,
        report_id: &str,
    ) -> Result<bool, DesktopHostError> {
        let res =
            sqlx::query("DELETE FROM load_reports WHERE workspace_id = ? AND report_id = ?")
                .bind(workspace_id)
                .bind(report_id)
                .execute(&self.pool)
                .await
                .map_err(|err| {
                    db_error("删除压测报告失败", "Failed to delete load report", err)
                })?;

        Ok(res.rows_affected() > 0)
    }

    /// Computes side-by-side metric deltas between two archived load reports in `workspace_id`.
    pub async fn compare_load_reports(
        &self,
        workspace_id: &str,
        baseline_report_id: &str,
        candidate_report_id: &str,
    ) -> Result<LoadReportComparison, DesktopHostError> {
        let baseline = self.get_load_report(workspace_id, baseline_report_id).await?;
        let candidate = self
            .get_load_report(workspace_id, candidate_report_id)
            .await?;

        let base_err_rate = compute_error_rate(&baseline.summary);
        let cand_err_rate = compute_error_rate(&candidate.summary);

        Ok(LoadReportComparison {
            baseline_report_id: baseline.report_id,
            candidate_report_id: candidate.report_id,
            baseline_sla_passed: baseline.sla_passed,
            candidate_sla_passed: candidate.sla_passed,
            avg_rps: MetricDelta::compute(baseline.summary.avg_rps, candidate.summary.avg_rps),
            peak_rps: MetricDelta::compute(baseline.summary.peak_rps, candidate.summary.peak_rps),
            latency_avg_ms: MetricDelta::compute(
                baseline.summary.latency_ms.avg,
                candidate.summary.latency_ms.avg,
            ),
            p50_ms: MetricDelta::compute(
                baseline.summary.latency_ms.p50,
                candidate.summary.latency_ms.p50,
            ),
            p90_ms: MetricDelta::compute(
                baseline.summary.latency_ms.p90,
                candidate.summary.latency_ms.p90,
            ),
            p95_ms: MetricDelta::compute(
                baseline.summary.latency_ms.p95,
                candidate.summary.latency_ms.p95,
            ),
            p99_ms: MetricDelta::compute(
                baseline.summary.latency_ms.p99,
                candidate.summary.latency_ms.p99,
            ),
            p999_ms: MetricDelta::compute(
                baseline.summary.latency_ms.p999,
                candidate.summary.latency_ms.p999,
            ),
            error_rate: MetricDelta::compute(base_err_rate, cand_err_rate),
        })
    }
}

/// Scrubs sensitive HTTP/gRPC/WS headers before persistence or UI broadcast.
#[must_use]
pub fn scrub_headers(headers: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    headers
        .iter()
        .map(|(key, value)| {
            let scrubbed_val = if is_sensitive_header_name(key) {
                "[REDACTED]".to_string()
            } else {
                scrub_sensitive_text(value)
            };
            (key.clone(), scrubbed_val)
        })
        .collect()
}

fn is_sensitive_header_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    EXACT_SENSITIVE_HEADERS.contains(&lower.as_str())
        || SENSITIVE_HEADER_SUBSTRINGS
            .iter()
            .any(|needle| lower.contains(needle))
}

fn ensure_parent_dir(db_path: &Path) -> Result<(), DesktopHostError> {
    let Some(parent) = db_path.parent() else {
        return Ok(());
    };
    if parent.as_os_str().is_empty() {
        return Ok(());
    }

    let existed = parent.exists();
    if !existed {
        fs::create_dir_all(parent).map_err(|err| {
            DesktopHostError::io(
                "无法创建运行时数据库目录",
                "Failed to create runtime database parent directory",
                err,
            )
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let perms = fs::Permissions::from_mode(0o700);
            fs::set_permissions(parent, perms).map_err(|err| {
                DesktopHostError::io(
                    "无法设置运行时数据库目录权限为 0700",
                    "Failed to set 0700 permissions on runtime database parent directory",
                    err,
                )
            })?;
        }
    }

    Ok(())
}

async fn ensure_workspace_exists_tx(
    tx: &mut sqlx::Transaction<'_, Sqlite>,
    workspace_id: &str,
) -> Result<(), DesktopHostError> {
    let exists: Option<i64> = sqlx::query_scalar("SELECT 1 FROM workspaces WHERE id = ?")
        .bind(workspace_id)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|err| db_error("校验工作区存在性失败", "Failed to verify workspace existence", err))?;

    if exists.is_none() {
        return Err(DesktopHostError::not_found(
            format!("工作区 `{workspace_id}`"),
            format!("Workspace `{workspace_id}`"),
        ));
    }

    Ok(())
}

async fn prune_request_logs_tx(
    tx: &mut sqlx::Transaction<'_, Sqlite>,
    workspace_id: &str,
    max_rows: usize,
    retention_days: i64,
) -> Result<u64, DesktopHostError> {
    let mut deleted: u64 = 0;

    if retention_days > 0 {
        if let Some(cutoff_dt) = chrono::Duration::try_days(retention_days)
            .and_then(|d| Utc::now().checked_sub_signed(d))
        {
            let cutoff = cutoff_dt.to_rfc3339_opts(SecondsFormat::Micros, true);
            let age_res = sqlx::query(
                "DELETE FROM request_logs WHERE workspace_id = ? AND timestamp_utc < ?",
            )
            .bind(workspace_id)
            .bind(&cutoff)
            .execute(&mut **tx)
            .await
            .map_err(|err| {
                db_error(
                    "按保留天数裁剪流量日志失败",
                    "Failed to prune expired request logs by retention days",
                    err,
                )
            })?;
            deleted = deleted.saturating_add(age_res.rows_affected());
        }
    }

    let count_res = if max_rows == 0 {
        sqlx::query("DELETE FROM request_logs WHERE workspace_id = ?")
            .bind(workspace_id)
            .execute(&mut **tx)
            .await
    } else {
        let limit_i64 = i64::try_from(max_rows).unwrap_or(i64::MAX);
        sqlx::query(
            "DELETE FROM request_logs
             WHERE workspace_id = ?
               AND id NOT IN (
                   SELECT id FROM request_logs
                   WHERE workspace_id = ?
                   ORDER BY timestamp_utc DESC, id DESC
                   LIMIT ?
               )",
        )
        .bind(workspace_id)
        .bind(workspace_id)
        .bind(limit_i64)
        .execute(&mut **tx)
        .await
    }
    .map_err(|err| {
        db_error(
            "按条数上限裁剪流量日志失败",
            "Failed to prune excess request logs by max_rows",
            err,
        )
    })?;

    deleted = deleted.saturating_add(count_res.rows_affected());
    Ok(deleted)
}

struct SearchIndexRowInput {
    workspace_id: String,
    entity_kind: String,
    entity_key: String,
    title: String,
    subtitle: String,
    protocol: Option<String>,
    search_text: String,
    updated_at: String,
}

fn build_search_rows(
    workspace_id: &str,
    project: &SimMockProjectEnvelope,
    requests: &[SavedRequestSpec],
    updated_at: &str,
) -> Vec<SearchIndexRowInput> {
    let mut rows = Vec::new();

    for req in requests {
        let method_upper = req.method.trim().to_ascii_uppercase();
        let proto = protocol_kind_str(req.protocol).to_string();
        let title = if !req.name.trim().is_empty() {
            req.name.trim().to_string()
        } else if !req.url.trim().is_empty() {
            req.url.trim().to_string()
        } else {
            req.id.clone()
        };
        let target_label = if req.url.trim().is_empty() {
            req.id.as_str()
        } else {
            req.url.trim()
        };
        let subtitle = if req.directory_path.trim().is_empty() {
            format!("{method_upper} {target_label}").trim().to_string()
        } else {
            format!("{} · {method_upper} {target_label}", req.directory_path.trim())
        };
        let search_text = join_search_tokens(&[
            &req.name,
            &method_upper,
            &req.url,
            &req.directory_path,
            &req.description,
            &proto,
            &req.grpc_service,
            &req.grpc_method,
        ]);
        rows.push(SearchIndexRowInput {
            workspace_id: workspace_id.to_string(),
            entity_kind: "request".to_string(),
            entity_key: req.id.clone(),
            title,
            subtitle,
            protocol: Some(proto),
            search_text,
            updated_at: updated_at.to_string(),
        });
    }

    for api in &project.apis {
        let method_upper = api.method.to_ascii_uppercase();
        let api_key = format!("{method_upper}:{}", api.path);
        let proto = protocol_kind_str(api.protocol).to_string();
        let title = if api.name.trim().is_empty() {
            api_key.clone()
        } else {
            api.name.clone()
        };
        let subtitle = if api.directory_path.trim().is_empty() {
            format!("{method_upper} {}", api.path)
        } else {
            format!("{} · {method_upper} {}", api.directory_path, api.path)
        };
        let grpc_extra = api
            .grpc
            .as_ref()
            .map(|g| format!("{} {}", g.service, g.method_name))
            .unwrap_or_default();
        let api_search_text = join_search_tokens(&[
            &api.name,
            &method_upper,
            &api.path,
            &api.directory_path,
            &api.description,
            &proto,
            &grpc_extra,
        ]);

        rows.push(SearchIndexRowInput {
            workspace_id: workspace_id.to_string(),
            entity_kind: "api".to_string(),
            entity_key: api_key.clone(),
            title,
            subtitle,
            protocol: Some(proto.clone()),
            search_text: api_search_text,
            updated_at: updated_at.to_string(),
        });

        for stub in &api.examples {
            let stub_key = format!("{api_key}::{}", stub.name);
            let status_text = stub.status_code.to_string();
            let stub_search_text = join_search_tokens(&[
                &stub.name,
                &api.name,
                &method_upper,
                &api.path,
                &status_text,
                &stub.response_format,
                &proto,
            ]);
            rows.push(SearchIndexRowInput {
                workspace_id: workspace_id.to_string(),
                entity_kind: "stub".to_string(),
                entity_key: stub_key,
                title: stub.name.clone(),
                subtitle: format!("{api_key} ({})", stub.status_code),
                protocol: Some(proto.clone()),
                search_text: stub_search_text,
                updated_at: updated_at.to_string(),
            });
        }
    }

    for scenario in &project.scenarios {
        let total_steps =
            scenario.setup_steps.len() + scenario.main_steps.len() + scenario.teardown_steps.len();
        rows.push(SearchIndexRowInput {
            workspace_id: workspace_id.to_string(),
            entity_kind: "scenario".to_string(),
            entity_key: scenario.id.clone(),
            title: scenario.name.clone(),
            subtitle: format!("{} ({total_steps} steps)", scenario.id),
            protocol: None,
            search_text: join_search_tokens(&[&scenario.id, &scenario.name, &scenario.description]),
            updated_at: updated_at.to_string(),
        });
    }

    for plan in &project.load_plans {
        rows.push(SearchIndexRowInput {
            workspace_id: workspace_id.to_string(),
            entity_kind: "load_plan".to_string(),
            entity_key: plan.id.clone(),
            title: plan.name.clone(),
            subtitle: format!("scenario={} env={}", plan.scenario_id, plan.target_env_slug),
            protocol: None,
            search_text: join_search_tokens(&[
                &plan.id,
                &plan.name,
                &plan.scenario_id,
                &plan.target_env_slug,
            ]),
            updated_at: updated_at.to_string(),
        });
    }

    for ds in &project.bank.datasources {
        let db_type = data_source_type_str(ds.db_type);
        let scope = environment_scope_str(ds.scope);
        rows.push(SearchIndexRowInput {
            workspace_id: workspace_id.to_string(),
            entity_kind: "datasource".to_string(),
            entity_key: ds.key.clone(),
            title: ds.name.clone(),
            subtitle: format!("{db_type} ({scope})"),
            protocol: None,
            search_text: join_search_tokens(&[
                &ds.key,
                &ds.name,
                db_type,
                scope,
                &ds.database_name,
            ]),
            updated_at: updated_at.to_string(),
        });
    }

    for op in &project.bank.operations {
        let op_type = bank_operation_type_str(op.op_type);
        let redis_cmd = op.redis_command.as_deref().unwrap_or("");
        rows.push(SearchIndexRowInput {
            workspace_id: workspace_id.to_string(),
            entity_kind: "bank_operation".to_string(),
            entity_key: op.key.clone(),
            title: op.name.clone(),
            subtitle: format!("{op_type} -> {}", op.datasource_key),
            protocol: None,
            search_text: join_search_tokens(&[
                &op.key,
                &op.name,
                &op.datasource_key,
                op_type,
                redis_cmd,
            ]),
            updated_at: updated_at.to_string(),
        });
    }

    for env in &project.environments {
        let scope = environment_scope_str(env.scope);
        let var_keys = env
            .variables
            .iter()
            .map(|v| v.key.as_str())
            .collect::<Vec<_>>()
            .join(" ");
        rows.push(SearchIndexRowInput {
            workspace_id: workspace_id.to_string(),
            entity_kind: "environment".to_string(),
            entity_key: env.slug.clone(),
            title: env.name.clone(),
            subtitle: format!("{} ({scope})", env.slug),
            protocol: None,
            search_text: join_search_tokens(&[&env.slug, &env.name, scope, &var_keys]),
            updated_at: updated_at.to_string(),
        });
    }

    rows
}

fn join_search_tokens(parts: &[&str]) -> String {
    parts
        .iter()
        .map(|part| part.trim())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn escape_like_literal(term: &str) -> String {
    let mut out = String::with_capacity(term.len());
    for ch in term.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}

fn parse_workspace_row(row: sqlx::sqlite::SqliteRow) -> Result<WorkspaceRecord, DesktopHostError> {
    let port_raw: Option<i64> = row.try_get("local_port_override").map_err(column_error)?;
    let local_port_override = port_raw
        .map(|p| {
            u16::try_from(p).map_err(|_| {
                DesktopHostError::internal(
                    format!("工作区端口覆写值越界：{p}"),
                    format!("Stored workspace port override is out of range: {p}"),
                )
            })
        })
        .transpose()?;

    Ok(WorkspaceRecord {
        id: row.try_get("id").map_err(column_error)?,
        root_path: row.try_get("root_path").map_err(column_error)?,
        project_code: row.try_get("project_code").map_err(column_error)?,
        name: row.try_get("name").map_err(column_error)?,
        local_port_override,
        active_env_slug: row.try_get("active_env_slug").map_err(column_error)?,
        last_sync_hashes_json: row.try_get("last_sync_hashes_json").map_err(column_error)?,
        remote_server_url: row.try_get("remote_server_url").map_err(column_error)?,
        remote_project_id: row.try_get("remote_project_id").map_err(column_error)?,
        updated_at: row.try_get("updated_at").map_err(column_error)?,
    })
}

fn parse_request_log_row(
    row: sqlx::sqlite::SqliteRow,
) -> Result<RequestLogRecord, DesktopHostError> {
    let port_raw: i64 = row.try_get("port").map_err(column_error)?;
    let status_raw: i64 = row.try_get("status_code").map_err(column_error)?;
    let req_headers_json: String = row.try_get("request_headers_json").map_err(column_error)?;
    let resp_headers_json: String = row.try_get("response_headers_json").map_err(column_error)?;

    let port = u16::try_from(port_raw).unwrap_or(0);
    let status_code = u16::try_from(status_raw).unwrap_or(0);
    let request_headers =
        serde_json::from_str::<BTreeMap<String, String>>(&req_headers_json).unwrap_or_default();
    let response_headers =
        serde_json::from_str::<BTreeMap<String, String>>(&resp_headers_json).unwrap_or_default();

    Ok(RequestLogRecord {
        id: row.try_get("id").map_err(column_error)?,
        workspace_id: row.try_get("workspace_id").map_err(column_error)?,
        port,
        protocol: row.try_get("protocol").map_err(column_error)?,
        method: row.try_get("method").map_err(column_error)?,
        path: row.try_get("path").map_err(column_error)?,
        status_code,
        latency_ms: row.try_get("latency_ms").map_err(column_error)?,
        match_source: row.try_get("match_source").map_err(column_error)?,
        matched_api_key: row.try_get("matched_api_key").map_err(column_error)?,
        matched_example_name: row.try_get("matched_example_name").map_err(column_error)?,
        request_headers,
        response_headers,
        request_preview: row.try_get("request_preview").map_err(column_error)?,
        response_preview: row.try_get("response_preview").map_err(column_error)?,
        timestamp_utc: row.try_get("timestamp_utc").map_err(column_error)?,
    })
}

fn require_non_empty(
    value: &str,
    field_zh: &str,
    field_en: &str,
) -> Result<String, DesktopHostError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(DesktopHostError::invalid_input(
            format!("{field_zh}不能为空"),
            format!("{field_en} must not be empty"),
        ));
    }
    Ok(trimmed.to_string())
}

fn normalize_optional_str(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn normalize_sync_hashes_json(raw: &str) -> Result<String, DesktopHostError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok("{}".to_string());
    }
    let parsed: Value = serde_json::from_str(trimmed).map_err(|err| {
        DesktopHostError::invalid_input(
            format!("同步基线哈希 JSON 格式非法：{err}"),
            format!("Invalid last_sync_hashes_json payload: {err}"),
        )
    })?;
    let Some(map) = parsed.as_object() else {
        return Err(DesktopHostError::invalid_input(
            "同步基线哈希必须是 JSON 对象",
            "last_sync_hashes_json must be a JSON object",
        ));
    };
    let mut normalized = BTreeMap::new();
    for (k, v) in map {
        let Some(hash) = v.as_str() else {
            return Err(DesktopHostError::invalid_input(
                format!("同步基线哈希项 `{k}` 必须是字符串"),
                format!("Sync hash entry `{k}` must be a string"),
            ));
        };
        normalized.insert(k.clone(), hash.to_string());
    }
    serde_json::to_string(&normalized).map_err(|err| {
        DesktopHostError::internal(
            format!("序列化同步基线哈希失败：{err}"),
            format!("Failed to serialize normalized sync hashes: {err}"),
        )
    })
}

fn validate_remote_server_url(raw: Option<&str>) -> Result<Option<String>, DesktopHostError> {
    let Some(trimmed) = normalize_optional_str(raw) else {
        return Ok(None);
    };
    let parsed = url::Url::parse(&trimmed).map_err(|err| {
        DesktopHostError::invalid_input(
            format!("远端服务端地址格式非法：{err}"),
            format!("Invalid remote_server_url: {err}"),
        )
    })?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(DesktopHostError::invalid_input(
            "远端服务端地址仅支持 http 或 https 协议",
            "remote_server_url must use http or https scheme",
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(DesktopHostError::new(
            "protocol.secret_plaintext_forbidden",
            "远端服务端地址禁止内联用户名或密码凭据，请使用钥匙串保存令牌",
            "remote_server_url must not embed inline credentials; store tokens in the keyring",
        ));
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(DesktopHostError::invalid_input(
            "远端服务端基础地址禁止包含查询参数或锚点片段",
            "remote_server_url must not include query parameters or fragments",
        ));
    }
    if contains_smp_token(&trimmed) {
        return Err(DesktopHostError::new(
            "protocol.secret_leak_detected",
            "远端服务端地址禁止包含明文 `smp_` 令牌",
            "remote_server_url must not contain a plaintext `smp_` token",
        ));
    }
    Ok(Some(trimmed))
}

fn contains_inline_uri_credentials(input: &str) -> bool {
    let mut cursor = 0;
    while let Some(rel) = input[cursor..].find("://") {
        let scheme_end = cursor + rel + 3;
        let rest = &input[scheme_end..];
        let auth_limit = rest
            .find([
                '/', '?', '#', ' ', '\t', '\n', '\r', '"', '\'', '\\', ',', ';', ')', ']', '}',
            ])
            .unwrap_or(rest.len());
        let authority = &rest[..auth_limit];
        if let Some((userinfo, host)) = authority.rsplit_once('@') {
            if !host.is_empty() {
                if let Some((_, password)) = userinfo.split_once(':') {
                    if !password.is_empty()
                        && password != "[REDACTED]"
                        && !password.contains("{{")
                        && !password.contains("${")
                    {
                        return true;
                    }
                }
            }
        }
        cursor = scheme_end;
    }
    false
}

fn contains_smp_token(input: &str) -> bool {
    let bytes = input.as_bytes();
    let mut i = 0;
    while i + 4 < bytes.len() {
        if input[i..].starts_with("smp_") {
            let prev_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
            let next_ok = bytes[i + 4].is_ascii_alphanumeric()
                || matches!(bytes[i + 4], b'.' | b'_' | b'-');
            if prev_ok && next_ok {
                return true;
            }
        }
        let ch = input[i..].chars().next().unwrap_or_default();
        i += ch.len_utf8();
    }
    false
}

fn now_utc_rfc3339() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Micros, true)
}

fn normalize_timestamp_or_now(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return now_utc_rfc3339();
    }
    match DateTime::parse_from_rfc3339(trimmed) {
        Ok(parsed) => parsed
            .with_timezone(&Utc)
            .to_rfc3339_opts(SecondsFormat::Micros, true),
        Err(_) => now_utc_rfc3339(),
    }
}

fn compute_error_rate(summary: &LoadReportSummary) -> f64 {
    if summary.total_requests == 0 {
        0.0
    } else {
        sanitize_finite((summary.failed_requests as f64) / (summary.total_requests as f64))
    }
}

fn sanitize_finite(value: f64) -> f64 {
    if value.is_finite() {
        value
    } else {
        0.0
    }
}

const fn protocol_kind_str(protocol: ProtocolKind) -> &'static str {
    match protocol {
        ProtocolKind::Http => "http",
        ProtocolKind::Graphql => "graphql",
        ProtocolKind::Sse => "sse",
        ProtocolKind::Websocket => "websocket",
        ProtocolKind::Grpc => "grpc",
    }
}

const fn match_source_str(source: MockMatchSource) -> &'static str {
    match source {
        MockMatchSource::Stub => "stub",
        MockMatchSource::Proxy => "proxy",
        MockMatchSource::Miss => "miss",
    }
}

const fn data_source_type_str(db_type: DataSourceType) -> &'static str {
    match db_type {
        DataSourceType::Mysql => "mysql",
        DataSourceType::Postgres => "postgres",
        DataSourceType::Sqlite => "sqlite",
        DataSourceType::Redis => "redis",
    }
}

const fn environment_scope_str(scope: EnvironmentScope) -> &'static str {
    match scope {
        EnvironmentScope::Local => "local",
        EnvironmentScope::Server => "server",
    }
}

const fn bank_operation_type_str(op_type: BankOperationType) -> &'static str {
    match op_type {
        BankOperationType::DbQuery => "db_query",
        BankOperationType::RedisCmd => "redis_cmd",
    }
}

const fn load_report_source_str(source: LoadReportSource) -> &'static str {
    match source {
        LoadReportSource::Desktop => "desktop",
        LoadReportSource::Cli => "cli",
        LoadReportSource::Server => "server",
        LoadReportSource::Worker => "worker",
    }
}

fn map_workspace_fk_error(
    err: sqlx::Error,
    workspace_id: &str,
    context_zh: &str,
    context_en: &str,
) -> DesktopHostError {
    if let sqlx::Error::Database(ref db_err) = err {
        if db_err.is_foreign_key_violation() {
            return DesktopHostError::not_found(
                format!("工作区 `{workspace_id}`"),
                format!("Workspace `{workspace_id}`"),
            );
        }
    }
    db_error(context_zh, context_en, err)
}

fn db_error(context_zh: &str, context_en: &str, err: sqlx::Error) -> DesktopHostError {
    DesktopHostError::new(
        "desktop.db_error",
        format!("{context_zh}：{err}"),
        format!("{context_en}: {err}"),
    )
}

fn column_error(err: sqlx::Error) -> DesktopHostError {
    db_error(
        "读取 SQLite 字段失败",
        "Failed to decode SQLite row column",
        err,
    )
}

impl RuntimeDb {
    /// Inserts a secret-scrubbed outbound debug history record and prunes oldest rows beyond
    /// [`MAX_DEBUG_HISTORY_PER_BUCKET`] for that workspace bucket (`NULL` for quick requests).
    pub async fn insert_debug_history(
        &self,
        record: &DebugHistoryRecord,
    ) -> Result<(), DesktopHostError> {
        let mut tx = self
            .begin_write_tx(
                "开启写入调试历史事务失败",
                "Failed to begin debug history write transaction",
            )
            .await?;

        sqlx::query(
            "INSERT OR REPLACE INTO debug_history (
                id, workspace_id, protocol, method, url, status_code, latency_ms,
                response_size_bytes, request_snapshot_json, response_snapshot_json,
                error_json, created_at_utc
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&record.id)
        .bind(&record.workspace_id)
        .bind(&record.protocol)
        .bind(&record.method)
        .bind(&record.url)
        .bind(record.status_code)
        .bind(record.latency_ms)
        .bind(record.response_size_bytes)
        .bind(&record.request_snapshot_json)
        .bind(&record.response_snapshot_json)
        .bind(&record.error_json)
        .bind(&record.created_at_utc)
        .execute(&mut *tx)
        .await
        .map_err(|err| {
            db_error(
                "写入调试历史失败",
                "Failed to insert debug history record",
                err,
            )
        })?;

        if let Some(ws_id) = record.workspace_id.as_deref() {
            sqlx::query(
                "DELETE FROM debug_history
                 WHERE workspace_id = ?
                   AND id NOT IN (
                       SELECT id FROM debug_history
                       WHERE workspace_id = ?
                       ORDER BY created_at_utc DESC, id DESC
                       LIMIT ?
                   )",
            )
            .bind(ws_id)
            .bind(ws_id)
            .bind(MAX_DEBUG_HISTORY_PER_BUCKET)
            .execute(&mut *tx)
            .await
            .map_err(|err| {
                db_error(
                    "裁剪工作区调试历史失败",
                    "Failed to prune workspace debug history",
                    err,
                )
            })?;
        } else {
            sqlx::query(
                "DELETE FROM debug_history
                 WHERE workspace_id IS NULL
                   AND id NOT IN (
                       SELECT id FROM debug_history
                       WHERE workspace_id IS NULL
                       ORDER BY created_at_utc DESC, id DESC
                       LIMIT ?
                   )",
            )
            .bind(MAX_DEBUG_HISTORY_PER_BUCKET)
            .execute(&mut *tx)
            .await
            .map_err(|err| {
                db_error(
                    "裁剪快速调试历史失败",
                    "Failed to prune quick debug history",
                    err,
                )
            })?;
        }

        tx.commit().await.map_err(|err| {
            db_error(
                "提交调试历史事务失败",
                "Failed to commit debug history transaction",
                err,
            )
        })?;
        Ok(())
    }

    /// Queries outbound debug history ordered newest-first with optional filters.
    pub async fn query_debug_history(
        &self,
        query: &DebugHistoryQuery,
    ) -> Result<Vec<DebugHistoryRecord>, DesktopHostError> {
        let limit = i64::try_from(
            query
                .limit
                .unwrap_or(DEFAULT_DEBUG_HISTORY_LIMIT)
                .clamp(1, MAX_DEBUG_HISTORY_PER_BUCKET as usize),
        )
        .unwrap_or(MAX_DEBUG_HISTORY_PER_BUCKET);

        let mut qb: QueryBuilder<'_, Sqlite> = QueryBuilder::new(
            "SELECT id, workspace_id, protocol, method, url, status_code, latency_ms,
                    response_size_bytes, request_snapshot_json, response_snapshot_json,
                    error_json, created_at_utc
             FROM debug_history WHERE 1=1",
        );

        if let Some(ws_id) = query.workspace_id.as_deref() {
            let trimmed = ws_id.trim();
            if trimmed.is_empty() {
                qb.push(" AND workspace_id IS NULL");
            } else {
                qb.push(" AND workspace_id = ").push_bind(trimmed);
            }
        }

        if let Some(method) = query
            .method
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            qb.push(" AND UPPER(method) = ")
                .push_bind(method.to_ascii_uppercase());
        }

        if let Some(search) = query
            .search
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let escaped = escape_like_literal(&search.to_ascii_lowercase());
            let pattern = format!("%{escaped}%");
            qb.push(" AND (LOWER(url) LIKE ")
                .push_bind(pattern.clone())
                .push(" ESCAPE '\\' OR LOWER(method) LIKE ")
                .push_bind(pattern)
                .push(" ESCAPE '\\')");
        }

        qb.push(" ORDER BY created_at_utc DESC, id DESC LIMIT ")
            .push_bind(limit);

        let rows = qb.build().fetch_all(&self.pool).await.map_err(|err| {
            db_error(
                "查询调试历史失败",
                "Failed to query debug history",
                err,
            )
        })?;

        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            out.push(decode_debug_history_row(&row)?);
        }
        Ok(out)
    }

    /// Deletes a single debug history record by ID, returning `true` if a row was removed.
    pub async fn delete_debug_history(&self, id: &str) -> Result<bool, DesktopHostError> {
        let res = sqlx::query("DELETE FROM debug_history WHERE id = ?")
            .bind(id)
            .execute(&self.pool)
            .await
            .map_err(|err| {
                db_error(
                    "删除调试历史失败",
                    "Failed to delete debug history record",
                    err,
                )
            })?;
        Ok(res.rows_affected() > 0)
    }

    /// Clears debug history for the specified workspace (`None` clears all rows).
    pub async fn clear_debug_history(
        &self,
        workspace_id: Option<&str>,
    ) -> Result<u64, DesktopHostError> {
        self.clear_debug_history_returning(workspace_id)
            .await
            .map(|rows| rows.len() as u64)
    }

    /// Atomically captures and deletes debug history for the specified workspace bucket
    /// (`Some("")` clears only `workspace_id IS NULL`; `None` clears all buckets).
    pub async fn clear_debug_history_returning(
        &self,
        workspace_id: Option<&str>,
    ) -> Result<Vec<DebugHistoryRecord>, DesktopHostError> {
        let mut tx = self
            .begin_write_tx(
                "开启清空调试历史事务失败",
                "Failed to begin clear debug history transaction",
            )
            .await?;

        let filter = match workspace_id {
            Some(ws_id) => {
                let trimmed = ws_id.trim();
                if trimmed.is_empty() {
                    Some(None)
                } else {
                    Some(Some(trimmed))
                }
            }
            None => None,
        };

        let mut select_qb: QueryBuilder<'_, Sqlite> = QueryBuilder::new(
            "SELECT id, workspace_id, protocol, method, url, status_code, latency_ms,
                    response_size_bytes, request_snapshot_json, response_snapshot_json,
                    error_json, created_at_utc
             FROM debug_history",
        );
        match filter {
            Some(None) => {
                select_qb.push(" WHERE workspace_id IS NULL");
            }
            Some(Some(ws)) => {
                select_qb.push(" WHERE workspace_id = ").push_bind(ws);
            }
            None => {}
        }
        select_qb.push(" ORDER BY created_at_utc DESC, id DESC");

        let rows = select_qb
            .build()
            .fetch_all(&mut *tx)
            .await
            .map_err(|err| {
                db_error(
                    "读取待清空调试历史失败",
                    "Failed to read debug history before clear",
                    err,
                )
            })?;

        let mut captured = Vec::with_capacity(rows.len());
        for row in rows {
            captured.push(decode_debug_history_row(&row)?);
        }

        let mut delete_qb: QueryBuilder<'_, Sqlite> =
            QueryBuilder::new("DELETE FROM debug_history");
        match filter {
            Some(None) => {
                delete_qb.push(" WHERE workspace_id IS NULL");
            }
            Some(Some(ws)) => {
                delete_qb.push(" WHERE workspace_id = ").push_bind(ws);
            }
            None => {}
        }
        delete_qb.build().execute(&mut *tx).await.map_err(|err| {
            db_error(
                "清空调试历史失败",
                "Failed to clear debug history",
                err,
            )
        })?;

        tx.commit().await.map_err(|err| {
            db_error(
                "提交清空调试历史事务失败",
                "Failed to commit clear debug history transaction",
                err,
            )
        })?;
        Ok(captured)
    }

    /// Restores debug history records verbatim without triggering the 500-row rolling cap prune.
    pub async fn restore_debug_history(
        &self,
        records: &[DebugHistoryRecord],
    ) -> Result<usize, DesktopHostError> {
        let valid: Vec<&DebugHistoryRecord> = records
            .iter()
            .filter(|rec| !rec.id.trim().is_empty())
            .collect();
        if valid.is_empty() {
            return Ok(0);
        }

        let mut tx = self
            .begin_write_tx(
                "开启恢复调试历史事务失败",
                "Failed to begin restore debug history transaction",
            )
            .await?;

        for record in &valid {
            sqlx::query(
                "INSERT OR REPLACE INTO debug_history (
                    id, workspace_id, protocol, method, url, status_code, latency_ms,
                    response_size_bytes, request_snapshot_json, response_snapshot_json,
                    error_json, created_at_utc
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&record.id)
            .bind(&record.workspace_id)
            .bind(&record.protocol)
            .bind(&record.method)
            .bind(&record.url)
            .bind(record.status_code)
            .bind(record.latency_ms)
            .bind(record.response_size_bytes)
            .bind(&record.request_snapshot_json)
            .bind(&record.response_snapshot_json)
            .bind(&record.error_json)
            .bind(&record.created_at_utc)
            .execute(&mut *tx)
            .await
            .map_err(|err| {
                db_error(
                    "恢复调试历史失败",
                    "Failed to restore debug history record",
                    err,
                )
            })?;
        }

        tx.commit().await.map_err(|err| {
            db_error(
                "提交恢复调试历史事务失败",
                "Failed to commit restore debug history transaction",
                err,
            )
        })?;
        Ok(valid.len())
    }

    /// Deletes a specific batch of debug history records by ID (safe for Redo after new inserts).
    pub async fn delete_debug_history_batch(
        &self,
        ids: &[String],
    ) -> Result<u64, DesktopHostError> {
        let mut seen = std::collections::HashSet::with_capacity(ids.len());
        let mut unique_ids = Vec::with_capacity(ids.len());
        for raw in ids {
            let trimmed = raw.trim();
            if !trimmed.is_empty() && seen.insert(trimmed) {
                unique_ids.push(trimmed);
            }
        }
        if unique_ids.is_empty() {
            return Ok(0);
        }

        let mut tx = self
            .begin_write_tx(
                "开启批量删除调试历史事务失败",
                "Failed to begin batch delete debug history transaction",
            )
            .await?;

        let mut deleted = 0u64;
        for chunk in unique_ids.chunks(400) {
            let mut qb: QueryBuilder<'_, Sqlite> =
                QueryBuilder::new("DELETE FROM debug_history WHERE id IN (");
            let mut separated = qb.separated(", ");
            for id in chunk {
                separated.push_bind(*id);
            }
            separated.push_unseparated(")");
            let res = qb.build().execute(&mut *tx).await.map_err(|err| {
                db_error(
                    "批量删除调试历史失败",
                    "Failed to batch delete debug history records",
                    err,
                )
            })?;
            deleted = deleted.saturating_add(res.rows_affected());
        }

        tx.commit().await.map_err(|err| {
            db_error(
                "提交批量删除调试历史事务失败",
                "Failed to commit batch delete debug history transaction",
                err,
            )
        })?;
        Ok(deleted)
    }
}

fn decode_debug_history_row(
    row: &sqlx::sqlite::SqliteRow,
) -> Result<DebugHistoryRecord, DesktopHostError> {
    Ok(DebugHistoryRecord {
        id: row.try_get("id").map_err(column_error)?,
        workspace_id: row.try_get("workspace_id").map_err(column_error)?,
        protocol: row.try_get("protocol").map_err(column_error)?,
        method: row.try_get("method").map_err(column_error)?,
        url: row.try_get("url").map_err(column_error)?,
        status_code: row.try_get("status_code").map_err(column_error)?,
        latency_ms: row.try_get("latency_ms").map_err(column_error)?,
        response_size_bytes: row.try_get("response_size_bytes").map_err(column_error)?,
        request_snapshot_json: row
            .try_get("request_snapshot_json")
            .map_err(column_error)?,
        response_snapshot_json: row
            .try_get("response_snapshot_json")
            .map_err(column_error)?,
        error_json: row.try_get("error_json").map_err(column_error)?,
        created_at_utc: row.try_get("created_at_utc").map_err(column_error)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use simmock_matcher::{MatchMode, MatchType};
    use simmock_protocol::{
        ApiSpec, BankOperationSpec, BankSpec, DataSourceSpec, EnvVariableSpec, EnvironmentSpec,
        LatencySummaryMs, LoadPlanSpec, LoadProfileMode, LoadProfileSpec, ProjectMeta,
        ScenarioSpec, LOAD_REPORT_FORMAT, PROJECT_FORMAT,
    };
    use tempfile::TempDir;
    use tokio::task::JoinSet;

    fn sample_workspace(id: &str, root_path: &str) -> WorkspaceRecord {
        WorkspaceRecord {
            id: id.to_string(),
            root_path: root_path.to_string(),
            project_code: "demo-orders".to_string(),
            name: "Demo Orders".to_string(),
            local_port_override: Some(18080),
            active_env_slug: Some("local-dev".to_string()),
            last_sync_hashes_json: "{}".to_string(),
            remote_server_url: Some("https://simmock.internal.example".to_string()),
            remote_project_id: Some("proj-alpha".to_string()),
            updated_at: now_utc_rfc3339(),
        }
    }

    fn sample_stub(name: &str, status_code: u16, body: &str) -> ExampleStub {
        ExampleStub {
            name: name.to_string(),
            match_headers: BTreeMap::new(),
            match_query: BTreeMap::new(),
            match_body: BTreeMap::new(),
            match_mode: MatchMode::All,
            match_path_params: BTreeMap::new(),
            pre_steps: Vec::new(),
            status_code,
            response_headers: BTreeMap::from([(
                "content-type".to_string(),
                "application/json".to_string(),
            )]),
            response_body: body.to_string(),
            response_format: "json".to_string(),
            response_delay: 15,
            delay_strategy: "fixed".to_string(),
            delay_min: 0,
            delay_max: 0,
            asset_delivery: "inline".to_string(),
            is_recorded: false,
            sort_order: 1,
            is_default: false,
            sse_events: None,
            ws_rules: None,
        }
    }

    fn sample_traffic_event(id: &str, path: &str, timestamp_utc: &str) -> MockTrafficEvent {
        MockTrafficEvent {
            id: id.to_string(),
            port: 18080,
            protocol: ProtocolKind::Http,
            method: "POST".to_string(),
            path: path.to_string(),
            status_code: 200,
            latency_ms: 12.5,
            match_source: MockMatchSource::Stub,
            matched_api_key: Some("POST:/api/orders".to_string()),
            matched_example_name: Some("default".to_string()),
            request_headers: BTreeMap::from([("content-type".to_string(), "application/json".to_string())]),
            response_headers: BTreeMap::from([("content-type".to_string(), "application/json".to_string())]),
            request_preview: "{\"item\":\"book\"}".to_string(),
            response_preview: "{\"ok\":true}".to_string(),
            timestamp_utc: timestamp_utc.to_string(),
        }
    }

    struct SampleLoadReportSpec<'a> {
        report_id: &'a str,
        plan_id: &'a str,
        started_at: &'a str,
        total: u64,
        failed: u64,
        avg_rps: f64,
        peak_rps: f64,
        p50: f64,
        p90: f64,
        p95: f64,
        p99: f64,
        p999: f64,
        sla_passed: bool,
    }

    fn sample_load_report(spec: SampleLoadReportSpec<'_>) -> LoadReportEnvelope {
        LoadReportEnvelope {
            format: LOAD_REPORT_FORMAT.to_string(),
            report_id: spec.report_id.to_string(),
            project_code: "demo-orders".to_string(),
            plan_id: spec.plan_id.to_string(),
            scenario_id: "checkout-flow".to_string(),
            source: LoadReportSource::Desktop,
            started_at: spec.started_at.to_string(),
            ended_at: spec.started_at.to_string(),
            summary: LoadReportSummary {
                total_requests: spec.total,
                success_requests: spec.total.saturating_sub(spec.failed),
                failed_requests: spec.failed,
                avg_rps: spec.avg_rps,
                peak_rps: spec.peak_rps,
                latency_ms: LatencySummaryMs {
                    min: 2.0,
                    avg: (spec.p50 + spec.p90) / 2.0,
                    p50: spec.p50,
                    p90: spec.p90,
                    p95: spec.p95,
                    p99: spec.p99,
                    p999: spec.p999,
                    max: spec.p999 + 10.0,
                },
                error_breakdown: BTreeMap::new(),
            },
            sla_passed: spec.sla_passed,
            sla_results: Vec::new(),
            timeseries_1s: Vec::new(),
            hdr_histogram_b64: None,
        }
    }

    fn sample_project() -> SimMockProjectEnvelope {
        SimMockProjectEnvelope {
            format: PROJECT_FORMAT.to_string(),
            exported_at: now_utc_rfc3339(),
            project: ProjectMeta {
                code: "demo-orders".to_string(),
                name: "Demo Orders".to_string(),
                description: "Search index test project".to_string(),
                faker_locale: "zh_CN".to_string(),
                base_path: "/api".to_string(),
                default_port: 8787,
                global_headers: BTreeMap::new(),
                upstream_proxy: None,
            },
            directories: vec!["orders".to_string()],
            environments: vec![EnvironmentSpec {
                slug: "local-dev".to_string(),
                name: "Local Dev 100%_ready".to_string(),
                scope: EnvironmentScope::Local,
                is_default: true,
                variables: vec![EnvVariableSpec {
                    key: "BASE_URL".to_string(),
                    default_value: Some("http://127.0.0.1:8787".to_string()),
                    is_secret: false,
                    description: String::new(),
                }],
            }],
            apis: vec![
                ApiSpec {
                    protocol: ProtocolKind::Http,
                    directory_path: "orders".to_string(),
                    method: "POST".to_string(),
                    path: "/api/orders/discount_50%".to_string(),
                    match_type: MatchType::Exact,
                    priority: 10,
                    name: "Create Discount Order".to_string(),
                    description: r"Handles 50% promo codes and C:\tax paths".to_string(),
                    sort_order: 1,
                    pre_steps: Vec::new(),
                    post_steps: Vec::new(),
                    grpc: None,
                    assertions: Vec::new(),
                    examples: vec![sample_stub("promo_50%_ok", 200, "{\"ok\":true}")],
                },
                ApiSpec {
                    protocol: ProtocolKind::Grpc,
                    directory_path: "orders".to_string(),
                    method: "POST".to_string(),
                    path: "/orders.OrderService/GetOrder".to_string(),
                    match_type: MatchType::Exact,
                    priority: 5,
                    name: "Get Order RPC".to_string(),
                    description: "Fetches order state over gRPC".to_string(),
                    sort_order: 2,
                    pre_steps: Vec::new(),
                    post_steps: Vec::new(),
                    grpc: None,
                    assertions: Vec::new(),
                    examples: vec![sample_stub("grpc-ok", 200, "{\"id\":\"ord-1\"}")],
                },
            ],
            bank: BankSpec {
                datasources: vec![DataSourceSpec {
                    key: "orders_pg".to_string(),
                    name: "Orders Postgres".to_string(),
                    scope: EnvironmentScope::Local,
                    managed_by_server: false,
                    db_type: DataSourceType::Postgres,
                    host: "127.0.0.1".to_string(),
                    port: Some(5432),
                    database_name: "orders_db".to_string(),
                    username: "dev".to_string(),
                    secret_ref: Some("keychain://simmock/demo/pg".to_string()),
                    is_enabled: true,
                }],
                variables: Vec::new(),
                operations: vec![BankOperationSpec {
                    key: "seed_order".to_string(),
                    name: "Seed Order Row".to_string(),
                    op_type: BankOperationType::DbQuery,
                    datasource_key: "orders_pg".to_string(),
                    sql_text: Some("SELECT 1".to_string()),
                    redis_command: None,
                    redis_args: None,
                    timeout_ms: 1000,
                    max_rows: Some(10),
                    is_write: false,
                    capture_rules: Vec::new(),
                }],
            },
            scenarios: vec![ScenarioSpec {
                id: "checkout-flow".to_string(),
                name: "Checkout Flow".to_string(),
                description: "End-to-end checkout scenario".to_string(),
                variables: BTreeMap::new(),
                setup_steps: Vec::new(),
                main_steps: Vec::new(),
                teardown_steps: Vec::new(),
            }],
            load_plans: vec![LoadPlanSpec {
                id: "plan-steady".to_string(),
                name: "Steady Checkout Load".to_string(),
                scenario_id: "checkout-flow".to_string(),
                target_env_slug: "local-dev".to_string(),
                profile: LoadProfileSpec {
                    mode: LoadProfileMode::FixedVu,
                    max_vus: 10,
                    target_rps: None,
                    duration_sec: Some(30),
                    stages: Vec::new(),
                },
                datasets: Vec::new(),
                sla_rules: Vec::new(),
                push_report_to_server: false,
            }],
            assets_manifest: Vec::new(),
        }
    }

    #[tokio::test]
    async fn opens_in_wal_mode_and_supports_concurrent_reads_and_writes() {
        let tmp = TempDir::new().expect("create tempdir");
        let nested_dir = tmp.path().join("private-runtime");
        let db_path = nested_dir.join("runtime.db");

        let db = RuntimeDb::open(&db_path).await.expect("open runtime db");
        assert_eq!(db.journal_mode().await.expect("query journal mode"), "wal");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = fs::metadata(&nested_dir)
                .expect("read parent metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o700, "newly created parent directory must be 0700");
        }

        let ws = sample_workspace("ws-concurrent", "/tmp/simmock/ws-concurrent");
        db.upsert_workspace(&ws).await.expect("upsert workspace");

        let mut tasks = JoinSet::new();
        for writer_idx in 0..6usize {
            let db_clone = db.clone();
            tasks.spawn(async move {
                for seq in 0..10usize {
                    let event_id = format!("evt-{writer_idx:02}-{seq:02}");
                    let ts = Utc::now().to_rfc3339_opts(SecondsFormat::Micros, true);
                    let event = sample_traffic_event(&event_id, "/api/concurrent", &ts);
                    db_clone
                        .insert_request_log(
                            "ws-concurrent",
                            &event,
                            DEFAULT_LOG_MAX_ROWS,
                            DEFAULT_LOG_RETENTION_DAYS,
                        )
                        .await
                        .expect("concurrent insert must succeed");
                }
            });
        }

        for _reader_idx in 0..6usize {
            let db_clone = db.clone();
            tasks.spawn(async move {
                for _ in 0..10usize {
                    let _ = db_clone
                        .query_request_logs("ws-concurrent", &RequestLogFilter::default())
                        .await
                        .expect("concurrent query must succeed");
                    let _ = db_clone
                        .get_workspace("ws-concurrent")
                        .await
                        .expect("concurrent workspace get must succeed");
                }
            });
        }

        while let Some(res) = tasks.join_next().await {
            res.expect("task should not panic");
        }

        let logs = db
            .query_request_logs(
                "ws-concurrent",
                &RequestLogFilter {
                    limit: Some(100),
                    ..Default::default()
                },
            )
            .await
            .expect("query all logs");
        assert_eq!(logs.len(), 60);

        db.close().await;
    }

    #[tokio::test]
    async fn workspace_crud_and_cascade_delete_clears_child_tables() {
        let tmp = TempDir::new().expect("create tempdir");
        let db = RuntimeDb::open(&tmp.path().join("runtime.db"))
            .await
            .expect("open db");

        let ws = sample_workspace("ws-alpha", "/tmp/simmock/alpha");
        let saved = db.upsert_workspace(&ws).await.expect("insert workspace");
        assert_eq!(saved.id, "ws-alpha");

        let by_id = db
            .get_workspace("ws-alpha")
            .await
            .expect("get by id")
            .expect("workspace exists");
        assert_eq!(by_id.root_path, "/tmp/simmock/alpha");

        let by_path = db
            .get_workspace_by_path("/tmp/simmock/alpha")
            .await
            .expect("get by path")
            .expect("workspace exists");
        assert_eq!(by_path.id, "ws-alpha");

        // Re-upserting same root_path with a different candidate ID preserves original ID and FKs.
        let mut re_opened = sample_workspace("ws-new-candidate", "/tmp/simmock/alpha");
        re_opened.name = "Demo Orders Renamed".to_string();
        let merged = db
            .upsert_workspace(&re_opened)
            .await
            .expect("merge workspace by root_path");
        assert_eq!(merged.id, "ws-alpha");
        assert_eq!(merged.name, "Demo Orders Renamed");

        let updated_port = db
            .update_workspace_port_override("ws-alpha", Some(19090))
            .await
            .expect("update port");
        assert_eq!(updated_port.local_port_override, Some(19090));

        let updated_env = db
            .update_workspace_active_env("ws-alpha", Some("staging"))
            .await
            .expect("update active env");
        assert_eq!(updated_env.active_env_slug.as_deref(), Some("staging"));

        let hashes = BTreeMap::from([
            ("api:POST:/api/orders".to_string(), "sha256-aaa".to_string()),
            ("env:staging".to_string(), "sha256-bbb".to_string()),
        ]);
        db.set_sync_hashes("ws-alpha", &hashes)
            .await
            .expect("set sync hashes");
        assert_eq!(
            db.get_sync_hashes("ws-alpha")
                .await
                .expect("get sync hashes"),
            hashes
        );

        let updated_remote = db
            .update_remote_binding(
                "ws-alpha",
                Some("https://team.simmock.local"),
                Some("proj-team-1"),
            )
            .await
            .expect("update remote binding");
        assert_eq!(
            updated_remote.remote_server_url.as_deref(),
            Some("https://team.simmock.local")
        );
        assert_eq!(
            updated_remote.remote_project_id.as_deref(),
            Some("proj-team-1")
        );

        // Reject inline credentials in remote_server_url.
        let cred_err = db
            .update_remote_binding("ws-alpha", Some("https://admin:secret@team.local"), None)
            .await
            .expect_err("inline URL credentials must be rejected");
        assert_eq!(cred_err.code, "protocol.secret_plaintext_forbidden");

        let all = db.list_workspaces().await.expect("list workspaces");
        assert_eq!(all.len(), 1);

        // Populate all 4 child tables.
        db.rebuild_search_index_with_requests("ws-alpha", &sample_project(), &[])
            .await
            .expect("rebuild search index");
        db.insert_request_log(
            "ws-alpha",
            &sample_traffic_event("evt-1", "/api/orders", &now_utc_rfc3339()),
            DEFAULT_LOG_MAX_ROWS,
            DEFAULT_LOG_RETENTION_DAYS,
        )
        .await
        .expect("insert log");
        db.save_example_version(
            "ws-alpha",
            "POST:/api/orders",
            "default",
            &sample_stub("default", 200, "{\"ok\":true}"),
            "initial",
            DEFAULT_MAX_EXAMPLE_VERSIONS,
        )
        .await
        .expect("save example version");
        db.save_load_report(
            "ws-alpha",
            &sample_load_report(SampleLoadReportSpec {
                report_id: "rep-1",
                plan_id: "plan-steady",
                started_at: &now_utc_rfc3339(),
                total: 100,
                failed: 0,
                avg_rps: 50.0,
                peak_rps: 60.0,
                p50: 5.0,
                p90: 8.0,
                p95: 10.0,
                p99: 15.0,
                p999: 20.0,
                sla_passed: true,
            }),
        )
        .await
        .expect("save load report");

        let del = sqlx::query("DELETE FROM workspaces WHERE id = ?")
            .bind("ws-alpha")
            .execute(&db.pool)
            .await
            .expect("delete workspace");
        assert_eq!(del.rows_affected(), 1);
        let del_again = sqlx::query("DELETE FROM workspaces WHERE id = ?")
            .bind("ws-alpha")
            .execute(&db.pool)
            .await
            .expect("delete again");
        assert_eq!(del_again.rows_affected(), 0);

        // Verify CASCADE deleted every child row across all 4 tables.
        for table in [
            "search_index",
            "request_logs",
            "example_versions",
            "load_reports",
        ] {
            let count: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table}"))
                .fetch_one(&db.pool)
                .await
                .expect("count child table rows");
            assert_eq!(count, 0, "table `{table}` must be empty after cascade delete");
        }
    }

    #[tokio::test]
    async fn delete_workspace_cascades_cleans_debug_history_and_is_idempotent() {
        let tmp = TempDir::new().expect("create tempdir");
        let db = RuntimeDb::open(&tmp.path().join("runtime.db"))
            .await
            .expect("open db");

        db.upsert_workspace(&sample_workspace("ws-del", "/tmp/simmock/del"))
            .await
            .expect("upsert ws-del");
        db.upsert_workspace(&sample_workspace("ws-keep", "/tmp/simmock/keep"))
            .await
            .expect("upsert ws-keep");

        let make_hist = |id: &str, ws_id: Option<&str>| DebugHistoryRecord {
            id: id.to_string(),
            workspace_id: ws_id.map(str::to_string),
            protocol: "http".to_string(),
            method: "GET".to_string(),
            url: "http://127.0.0.1:9000/ping".to_string(),
            status_code: Some(200),
            latency_ms: Some(1.5),
            response_size_bytes: Some(2),
            request_snapshot_json: "{}".to_string(),
            response_snapshot_json: "{}".to_string(),
            error_json: None,
            created_at_utc: "2026-12-24T00:00:00Z".to_string(),
        };

        db.insert_debug_history(&make_hist("h-del", Some("ws-del")))
            .await
            .expect("insert ws-del debug history");
        db.insert_debug_history(&make_hist("h-keep", Some("ws-keep")))
            .await
            .expect("insert ws-keep debug history");
        db.insert_debug_history(&make_hist("h-global", None))
            .await
            .expect("insert global debug history");

        db.rebuild_search_index_with_requests("ws-del", &sample_project(), &[])
            .await
            .expect("index ws-del");
        db.rebuild_search_index_with_requests("ws-keep", &sample_project(), &[])
            .await
            .expect("index ws-keep");

        assert!(db.delete_workspace("ws-del").await.expect("first delete"));
        assert!(!db.delete_workspace("ws-del").await.expect("second delete"));

        let listed = db.list_workspaces().await.expect("list workspaces");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "ws-keep");

        let del_idx_count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM search_index WHERE workspace_id = 'ws-del'")
                .fetch_one(&db.pool)
                .await
                .expect("count deleted index");
        assert_eq!(del_idx_count, 0);

        let keep_idx_count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM search_index WHERE workspace_id = 'ws-keep'")
                .fetch_one(&db.pool)
                .await
                .expect("count kept index");
        assert!(keep_idx_count > 0);

        let hist_ids: Vec<String> =
            sqlx::query_scalar("SELECT id FROM debug_history ORDER BY id ASC")
                .fetch_all(&db.pool)
                .await
                .expect("query remaining debug history");
        assert_eq!(hist_ids, vec!["h-global".to_string(), "h-keep".to_string()]);
    }

    #[tokio::test]
    async fn search_index_rebuilds_and_escapes_like_wildcards() {
        let tmp = TempDir::new().expect("create tempdir");
        let db = RuntimeDb::open(&tmp.path().join("runtime.db"))
            .await
            .expect("open db");

        db.upsert_workspace(&sample_workspace("ws-search", "/tmp/simmock/search"))
            .await
            .expect("upsert workspace");

        let project = sample_project();
        let indexed = db
            .rebuild_search_index_with_requests("ws-search", &project, &[])
            .await
            .expect("rebuild index");
        // 2 apis + 2 stubs + 1 scenario + 1 load_plan + 1 datasource + 1 bank_op + 1 env = 9
        assert_eq!(indexed, 9);

        // Literal `%` and `_` must NOT act as SQL LIKE wildcards.
        let literal_pct = db
            .search_entities("ws-search", "50%", None, 50)
            .await
            .expect("search literal percent");
        assert_eq!(literal_pct.len(), 2);
        assert!(literal_pct
            .iter()
            .all(|item| item.entity_kind == "api" || item.entity_kind == "stub"));

        let pure_wildcard = db
            .search_entities("ws-search", "%", None, 50)
            .await
            .expect("search pure %");
        // Only entities actually containing `%`: HTTP api, HTTP stub, and Local Dev 100%_ready env.
        assert_eq!(pure_wildcard.len(), 3);

        let underscore_literal = db
            .search_entities("ws-search", "orders_pg", None, 50)
            .await
            .expect("search underscore literal");
        assert_eq!(underscore_literal.len(), 2); // datasource + bank_operation referencing orders_pg

        let backslash_literal = db
            .search_entities("ws-search", r"C:\tax", None, 50)
            .await
            .expect("search backslash literal");
        assert_eq!(backslash_literal.len(), 1);
        assert_eq!(backslash_literal[0].entity_kind, "api");

        // Multi-word AND + protocol filter.
        let grpc_only = db
            .search_entities("ws-search", "order grpc", Some("grpc"), 50)
            .await
            .expect("search grpc");
        assert_eq!(grpc_only.len(), 2); // api + stub
        assert!(grpc_only
            .iter()
            .all(|item| item.protocol.as_deref() == Some("grpc")));

        // Rebuild replaces stale rows cleanly.
        let mut smaller_project = project;
        smaller_project.scenarios.clear();
        let rebuilt_count = db
            .rebuild_search_index_with_requests("ws-search", &smaller_project, &[])
            .await
            .expect("rebuild smaller index");
        assert_eq!(rebuilt_count, 8);
        let scenario_hits = db
            .search_entities("ws-search", "checkout-flow", None, 50)
            .await
            .expect("search removed scenario");
        assert_eq!(scenario_hits.len(), 1); // only load_plan remains referencing checkout-flow
        assert_eq!(scenario_hits[0].entity_kind, "load_plan");
    }

    #[tokio::test]
    async fn search_index_indexes_saved_requests_and_clears_stale_entries() {
        use crate::workspace_store::{RequestBodyMode, SavedRequestSpec};
        use simmock_protocol::{GrpcCallType, WsFrameType};

        let tmp = TempDir::new().expect("create tempdir");
        let db = RuntimeDb::open(&tmp.path().join("runtime.db"))
            .await
            .expect("open db");

        db.upsert_workspace(&sample_workspace("ws-req-search", "/tmp/simmock/req-search"))
            .await
            .expect("upsert workspace");

        let project = sample_project();
        let req_http = SavedRequestSpec {
            id: "req-1".to_string(),
            name: "Query External Billing".to_string(),
            directory_path: "billing".to_string(),
            sort_order: 1,
            protocol: ProtocolKind::Http,
            method: "POST".to_string(),
            url: "https://billing.example.com/invoices".to_string(),
            params: Vec::new(),
            path_params: Vec::new(),
            headers: Vec::new(),
            disabled_auto_headers: Vec::new(),
            body_mode: RequestBodyMode::Json,
            body_text: "{}".to_string(),
            multipart_fields: Vec::new(),
            binary_file_path: String::new(),
            auth: crate::workspace_store::RequestAuthSpec::default(),
            graphql_query: String::new(),
            graphql_variables: String::new(),
            graphql_operation_name: String::new(),
            grpc_service: String::new(),
            grpc_method: String::new(),
            grpc_call_type: GrpcCallType::Unary,
            grpc_message_json: String::new(),
            grpc_metadata: Vec::new(),
            ws_send_text: String::new(),
            ws_frame_type: WsFrameType::Text,
            assertions: Vec::new(),
            extract_rules: Vec::new(),
            settings: crate::workspace_store::RequestSettingsSpec::default(),
            description: "Fetch invoices".to_string(),
        };
        let req_gql = SavedRequestSpec {
            id: "req-2".to_string(),
            name: "Billing GraphQL".to_string(),
            directory_path: "billing".to_string(),
            sort_order: 2,
            protocol: ProtocolKind::Graphql,
            method: "POST".to_string(),
            url: "https://billing.example.com/graphql".to_string(),
            ..req_http.clone()
        };

        let total = db
            .rebuild_search_index_with_requests("ws-req-search", &project, &[req_http.clone(), req_gql])
            .await
            .expect("rebuild with requests");
        assert_eq!(total, 11);

        let all_hits = db
            .search_entities("ws-req-search", "billing", None, 50)
            .await
            .expect("search billing");
        let request_hits: Vec<_> = all_hits
            .iter()
            .filter(|e| e.entity_kind == "request")
            .collect();
        assert_eq!(request_hits.len(), 2);

        let gql_hits = db
            .search_entities("ws-req-search", "billing", Some("graphql"), 50)
            .await
            .expect("search graphql request");
        assert_eq!(gql_hits.len(), 1);
        assert_eq!(gql_hits[0].entity_kind, "request");
        assert_eq!(gql_hits[0].entity_key, "req-2");

        // Rebuilding without req-2 clears stale row.
        db.rebuild_search_index_with_requests("ws-req-search", &project, &[req_http])
            .await
            .expect("rebuild pruned requests");
        let after_prune = db
            .search_entities("ws-req-search", "billing", Some("graphql"), 50)
            .await
            .expect("search pruned graphql request");
        assert!(after_prune.is_empty());
    }

    #[tokio::test]
    async fn request_logs_scrub_sensitive_headers_and_previews_and_prune_by_count_and_age() {
        let tmp = TempDir::new().expect("create tempdir");
        let db = RuntimeDb::open(&tmp.path().join("runtime.db"))
            .await
            .expect("open db");

        db.upsert_workspace(&sample_workspace("ws-logs", "/tmp/simmock/logs"))
            .await
            .expect("upsert workspace");

        let now = Utc::now();
        // Insert an expired event (20 days old) that must be pruned by retention_days = 14.
        let expired_ts = (now - chrono::Duration::days(20))
            .to_rfc3339_opts(SecondsFormat::Micros, true);
        let expired_evt = sample_traffic_event("evt-expired", "/api/old", &expired_ts);
        db.insert_request_log("ws-logs", &expired_evt, 5, 14)
            .await
            .expect("insert expired event");

        // Verify expired event was immediately pruned by retention_days.
        let after_expired = db
            .query_request_logs("ws-logs", &RequestLogFilter::default())
            .await
            .expect("query after expired");
        assert!(after_expired.is_empty());

        // Insert 8 fresh events with max_rows = 5, including sensitive headers & preview secrets.
        for idx in 1..=8i64 {
            let ts = (now - chrono::Duration::seconds(100 - idx))
                .to_rfc3339_opts(SecondsFormat::Micros, true);
            let mut evt = sample_traffic_event(
                &format!("evt-{idx:02}"),
                &format!("/api/items/{idx}?api_key=query_secret_{idx}"),
                &ts,
            );
            evt.request_headers = BTreeMap::from([
                ("Authorization".to_string(), format!("Bearer jwt_secret_{idx}")),
                (
                    "Proxy-Authorization".to_string(),
                    format!("Basic cHJveHk6c2VjcmV0{idx}"),
                ),
                ("Cookie".to_string(), format!("sid=cookie_val_{idx}")),
                ("X-Api-Key".to_string(), format!("key_raw_{idx}")),
                ("X-SimMock-Token".to_string(), format!("smp_live_token_{idx}")),
                ("X-Auth-Token".to_string(), format!("auth_tok_{idx}")),
                ("X-Access-Token".to_string(), format!("acc_tok_{idx}")),
                (
                    "X-Custom-Client-Secret".to_string(),
                    format!("custom_sec_{idx}"),
                ),
                ("X-Db-Password".to_string(), format!("db_pwd_{idx}")),
                ("X-User-Credential".to_string(), format!("cred_{idx}")),
                ("Content-Type".to_string(), "application/json".to_string()),
                (
                    "X-Trace-Note".to_string(),
                    format!("safe-note smp_leaked_in_header_{idx}"),
                ),
            ]);
            evt.response_headers = BTreeMap::from([
                ("Set-Cookie".to_string(), format!("session=resp_cookie_{idx}")),
                ("Content-Type".to_string(), "application/json".to_string()),
            ]);
            evt.request_preview = format!(
                "{{\"password\": \"req_pwd_{idx}\", \"token\": \"smp_live_body_{idx}\"}}"
            );
            evt.response_preview = format!(
                "postgres://admin:resp_pg_pass_{idx}@127.0.0.1:5432/db Bearer resp_bearer_{idx}"
            );

            db.insert_request_log("ws-logs", &evt, 5, 14)
                .await
                .expect("insert fresh log");
        }

        let remaining = db
            .query_request_logs(
                "ws-logs",
                &RequestLogFilter {
                    limit: Some(50),
                    ..Default::default()
                },
            )
            .await
            .expect("query remaining logs");

        // Only newest 5 (evt-08 down to evt-04) must remain.
        let ids: Vec<&str> = remaining.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, vec!["evt-08", "evt-07", "evt-06", "evt-05", "evt-04"]);

        let latest = &remaining[0];
        for header_name in [
            "Authorization",
            "Proxy-Authorization",
            "Cookie",
            "X-Api-Key",
            "X-SimMock-Token",
            "X-Auth-Token",
            "X-Access-Token",
            "X-Custom-Client-Secret",
            "X-Db-Password",
            "X-User-Credential",
        ] {
            assert_eq!(
                latest.request_headers.get(header_name).map(String::as_str),
                Some("[REDACTED]"),
                "sensitive header `{header_name}` must be redacted"
            );
        }
        assert_eq!(
            latest.request_headers.get("Content-Type").map(String::as_str),
            Some("application/json")
        );
        assert!(
            !latest
                .request_headers
                .get("X-Trace-Note")
                .expect("trace note header")
                .contains("smp_leaked_in_header_8")
        );
        assert_eq!(
            latest.response_headers.get("Set-Cookie").map(String::as_str),
            Some("[REDACTED]")
        );

        let serialized_latest = serde_json::to_string(latest).expect("serialize log record");
        for secret in [
            "jwt_secret_8",
            "cHJveHk6c2VjcmV08",
            "cookie_val_8",
            "key_raw_8",
            "smp_live_token_8",
            "auth_tok_8",
            "acc_tok_8",
            "custom_sec_8",
            "db_pwd_8",
            "cred_8",
            "resp_cookie_8",
            "req_pwd_8",
            "smp_live_body_8",
            "resp_pg_pass_8",
            "resp_bearer_8",
            "query_secret_8",
        ] {
            assert!(
                !serialized_latest.contains(secret),
                "scrubbed log leaked `{secret}`: {serialized_latest}"
            );
        }

        // Verify filter search + status range + clear.
        let filtered = db
            .query_request_logs(
                "ws-logs",
                &RequestLogFilter {
                    protocol: Some("HTTP".to_string()),
                    match_source: Some("stub".to_string()),
                    search: Some("/api/items/6".to_string()),
                    status_min: Some(200),
                    status_max: Some(299),
                    limit: Some(10),
                    offset: Some(0),
                },
            )
            .await
            .expect("query filtered logs");
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].id, "evt-06");

        let cleared = db.clear_request_logs("ws-logs").await.expect("clear logs");
        assert_eq!(cleared, 5);
        assert!(db
            .query_request_logs("ws-logs", &RequestLogFilter::default())
            .await
            .expect("query after clear")
            .is_empty());
    }

    #[tokio::test]
    async fn example_versions_enforces_rolling_cap_of_50_and_supports_exact_rollback() {
        let tmp = TempDir::new().expect("create tempdir");
        let db = RuntimeDb::open(&tmp.path().join("runtime.db"))
            .await
            .expect("open db");

        db.upsert_workspace(&sample_workspace("ws-versions", "/tmp/simmock/versions"))
            .await
            .expect("upsert workspace");

        // Reject plaintext `smp_` tokens in snapshots.
        let leaky_stub = sample_stub(
            "default",
            200,
            "{\"token\":\"smp_live_secret_must_never_be_saved\"}",
        );
        let leak_err = db
            .save_example_version(
                "ws-versions",
                "POST:/api/orders",
                "default",
                &leaky_stub,
                "should fail",
                DEFAULT_MAX_EXAMPLE_VERSIONS,
            )
            .await
            .expect_err("snapshot with smp_ token must be rejected");
        assert_eq!(leak_err.code, "protocol.secret_leak_detected");

        // Insert 55 snapshots; rolling cap of 50 must evict the oldest 5 (rev-01..rev-05).
        let mut expected_stub_42: Option<(i64, ExampleStub)> = None;
        for rev in 1..=55u32 {
            let mut stub = sample_stub(
                "default",
                200 + (rev % 5) as u16,
                &format!("{{\"revision\":{rev},\"ok\":true}}"),
            );
            stub.response_delay = u64::from(rev) * 10;
            stub.response_headers
                .insert("x-revision".to_string(), format!("rev-{rev:02}"));

            let summary = db
                .save_example_version(
                    "ws-versions",
                    "POST:/api/orders",
                    "default",
                    &stub,
                    &format!("snapshot rev-{rev:02}"),
                    DEFAULT_MAX_EXAMPLE_VERSIONS,
                )
                .await
                .expect("save snapshot");

            if rev == 42 {
                expected_stub_42 = Some((summary.id, stub));
            }
        }

        let versions = db
            .list_example_versions("ws-versions", "POST:/api/orders", "default")
            .await
            .expect("list snapshots");
        assert_eq!(versions.len(), 50);
        assert_eq!(versions[0].note, "snapshot rev-55");
        assert_eq!(versions[49].note, "snapshot rev-06");

        let (id_42, expected_stub) = expected_stub_42.expect("snapshot 42 captured");
        let restored = db
            .get_example_version("ws-versions", id_42)
            .await
            .expect("restore snapshot 42");
        assert_eq!(restored.stub, expected_stub);
        assert_eq!(restored.note, "snapshot rev-42");

        // Evicted snapshot must no longer exist.
        let evicted_id = versions[49].id - 1;
        let missing = db
            .get_example_version("ws-versions", evicted_id)
            .await
            .expect_err("evicted snapshot must not be found");
        assert_eq!(missing.code, "desktop.not_found");
    }

    #[tokio::test]
    async fn load_reports_persist_query_delete_and_compare_metrics_accurately() {
        let tmp = TempDir::new().expect("create tempdir");
        let db = RuntimeDb::open(&tmp.path().join("runtime.db"))
            .await
            .expect("open db");

        db.upsert_workspace(&sample_workspace("ws-load", "/tmp/simmock/load"))
            .await
            .expect("upsert workspace");

        // Invalid report format marker must be rejected via validate_load_report.
        let mut invalid = sample_load_report(SampleLoadReportSpec {
            report_id: "rep-bad",
            plan_id: "plan-steady",
            started_at: "2026-12-06T10:00:00Z",
            total: 100,
            failed: 0,
            avg_rps: 100.0,
            peak_rps: 120.0,
            p50: 10.0,
            p90: 20.0,
            p95: 25.0,
            p99: 40.0,
            p999: 60.0,
            sla_passed: true,
        });
        invalid.format = "invalid-format".to_string();
        let bad_err = db
            .save_load_report("ws-load", &invalid)
            .await
            .expect_err("invalid format must fail");
        assert_eq!(bad_err.code, "protocol.invalid_format");

        let baseline = sample_load_report(SampleLoadReportSpec {
            report_id: "rep-base",
            plan_id: "plan-steady",
            started_at: "2026-12-06T10:00:00Z",
            total: 1_000,
            failed: 10, // error_rate = 0.01
            avg_rps: 200.0,
            peak_rps: 250.0,
            p50: 10.0,
            p90: 20.0,
            p95: 25.0,
            p99: 40.0,
            p999: 80.0,
            sla_passed: true,
        });
        let candidate = sample_load_report(SampleLoadReportSpec {
            report_id: "rep-cand",
            plan_id: "plan-steady",
            started_at: "2026-12-06T11:00:00Z",
            total: 1_000,
            failed: 25, // error_rate = 0.025
            avg_rps: 250.0,
            peak_rps: 300.0,
            p50: 12.0,
            p90: 22.0,
            p95: 30.0,
            p99: 50.0,
            p999: 100.0,
            sla_passed: false,
        });
        let other_plan = sample_load_report(SampleLoadReportSpec {
            report_id: "rep-other",
            plan_id: "plan-spike",
            started_at: "2026-12-06T12:00:00Z",
            total: 500,
            failed: 0,
            avg_rps: 400.0,
            peak_rps: 500.0,
            p50: 5.0,
            p90: 10.0,
            p95: 12.0,
            p99: 20.0,
            p999: 30.0,
            sla_passed: true,
        });

        db.save_load_report("ws-load", &baseline)
            .await
            .expect("save baseline");
        db.save_load_report("ws-load", &candidate)
            .await
            .expect("save candidate");
        db.save_load_report("ws-load", &other_plan)
            .await
            .expect("save other plan report");

        let all_rows = db
            .list_load_reports("ws-load", None, 20)
            .await
            .expect("list all reports");
        assert_eq!(all_rows.len(), 3);
        assert_eq!(all_rows[0].report_id, "rep-other");
        assert_eq!(all_rows[1].report_id, "rep-cand");
        assert_eq!(all_rows[2].report_id, "rep-base");

        let steady_rows = db
            .list_load_reports("ws-load", Some("plan-steady"), 20)
            .await
            .expect("list plan-steady reports");
        assert_eq!(steady_rows.len(), 2);

        let loaded_base = db
            .get_load_report("ws-load", "rep-base")
            .await
            .expect("get baseline report");
        assert_eq!(loaded_base, baseline);

        let cmp = db
            .compare_load_reports("ws-load", "rep-base", "rep-cand")
            .await
            .expect("compare reports");
        assert!(cmp.baseline_sla_passed);
        assert!(!cmp.candidate_sla_passed);
        assert!((cmp.avg_rps.delta - 50.0).abs() < 1e-9);
        assert!((cmp.avg_rps.delta_pct.expect("avg_rps pct") - 25.0).abs() < 1e-9);
        assert!((cmp.peak_rps.delta - 50.0).abs() < 1e-9);
        assert!((cmp.peak_rps.delta_pct.expect("peak_rps pct") - 20.0).abs() < 1e-9);
        assert!((cmp.p50_ms.delta - 2.0).abs() < 1e-9);
        assert!((cmp.p50_ms.delta_pct.expect("p50 pct") - 20.0).abs() < 1e-9);
        assert!((cmp.p90_ms.delta - 2.0).abs() < 1e-9);
        assert!((cmp.p90_ms.delta_pct.expect("p90 pct") - 10.0).abs() < 1e-9);
        assert!((cmp.p95_ms.delta - 5.0).abs() < 1e-9);
        assert!((cmp.p95_ms.delta_pct.expect("p95 pct") - 20.0).abs() < 1e-9);
        assert!((cmp.p99_ms.delta - 10.0).abs() < 1e-9);
        assert!((cmp.p99_ms.delta_pct.expect("p99 pct") - 25.0).abs() < 1e-9);
        assert!((cmp.error_rate.delta - 0.015).abs() < 1e-9);
        assert!((cmp.error_rate.delta_pct.expect("error_rate pct") - 150.0).abs() < 1e-9);

        // Comparing zero baseline error_rate yields delta_pct = None.
        let cmp_zero = db
            .compare_load_reports("ws-load", "rep-other", "rep-cand")
            .await
            .expect("compare with zero error_rate baseline");
        assert!(cmp_zero.error_rate.delta_pct.is_none());

        assert!(db
            .delete_load_report("ws-load", "rep-other")
            .await
            .expect("delete report"));
        assert!(!db
            .delete_load_report("ws-load", "rep-other")
            .await
            .expect("delete again"));
        let missing = db
            .get_load_report("ws-load", "rep-other")
            .await
            .expect_err("deleted report must not be found");
        assert_eq!(missing.code, "desktop.not_found");
    }

    #[tokio::test]
    async fn review_hardening_covers_truncated_previews_uri_creds_remote_url_retention_and_timestamps(
    ) {
        let tmp = TempDir::new().expect("create tempdir");
        let db = RuntimeDb::open(&tmp.path().join("runtime.db"))
            .await
            .expect("open db");

        db.upsert_workspace(&sample_workspace("ws-hard", "/tmp/simmock/hard"))
            .await
            .expect("upsert workspace");

        // 1. Remote URL must reject query params and fragments.
        let query_err = db
            .update_remote_binding(
                "ws-hard",
                Some("https://team.simmock.local?token=abc"),
                None,
            )
            .await
            .expect_err("query params in remote_server_url must be rejected");
        assert_eq!(query_err.code, "desktop.invalid_input");

        let frag_err = db
            .update_remote_binding("ws-hard", Some("https://team.simmock.local#frag"), None)
            .await
            .expect_err("fragment in remote_server_url must be rejected");
        assert_eq!(frag_err.code, "desktop.invalid_input");

        // 2. Truncated quoted secrets in traffic previews + malformed timestamps canonicalized.
        let mut trunc_evt = sample_traffic_event("evt-trunc-1", "/api/login", "2026-12-06 10:00:00");
        trunc_evt.request_preview = r#"{"password": "secret_trun"#.to_string();
        trunc_evt.response_preview = r#"{"api_key": "sk_trun"#.to_string();
        db.insert_request_log("ws-hard", &trunc_evt, 100, 14)
            .await
            .expect("insert truncated preview event");

        let mut bad_ts_evt = sample_traffic_event("evt-trunc-2", "/api/check", "zzz-not-a-time");
        bad_ts_evt.request_preview = "ok".to_string();
        db.insert_request_log("ws-hard", &bad_ts_evt, 100, 14)
            .await
            .expect("insert malformed timestamp event");

        let logs = db
            .query_request_logs("ws-hard", &RequestLogFilter::default())
            .await
            .expect("query hardened logs");
        assert_eq!(logs.len(), 2);
        for row in &logs {
            assert!(
                DateTime::parse_from_rfc3339(&row.timestamp_utc).is_ok(),
                "stored timestamp `{}` must be valid RFC-3339",
                row.timestamp_utc
            );
            assert!(
                row.timestamp_utc.ends_with('Z'),
                "stored timestamp `{}` must be canonical UTC",
                row.timestamp_utc
            );
        }
        let trunc_row = logs
            .iter()
            .find(|r| r.id == "evt-trunc-1")
            .expect("find truncated row");
        assert_eq!(trunc_row.request_preview, r#"{"password": "[REDACTED]"#);
        assert_eq!(trunc_row.response_preview, r#"{"api_key": "[REDACTED]"#);

        // 3. Overflow-safe retention_days (i64::MAX must not panic and keeps recent rows).
        let mut tx = db.begin_write_tx("tx", "tx").await.expect("begin tx");
        let pruned = prune_request_logs_tx(&mut tx, "ws-hard", 100, i64::MAX)
            .await
            .expect("prune with i64::MAX retention_days must not panic");
        tx.commit().await.expect("commit tx");
        assert_eq!(pruned, 0);

        // Saturating huge offset must return empty slice cleanly instead of wrapping to 0.
        let far_page = db
            .query_request_logs(
                "ws-hard",
                &RequestLogFilter {
                    limit: Some(10),
                    offset: Some(usize::MAX),
                    ..Default::default()
                },
            )
            .await
            .expect("huge offset must saturate safely");
        assert!(far_page.is_empty());

        // 4. Stub snapshots reject inline URI credentials while allowing templates.
        let cred_stub = sample_stub(
            "default",
            200,
            r#"{"dsn":"postgres://admin:PlainPass99@127.0.0.1:5432/orders"}"#,
        );
        let uri_err = db
            .save_example_version(
                "ws-hard",
                "POST:/api/orders",
                "default",
                &cred_stub,
                "bad uri",
                DEFAULT_MAX_EXAMPLE_VERSIONS,
            )
            .await
            .expect_err("stub with inline URI credentials must be rejected");
        assert_eq!(uri_err.code, "protocol.secret_plaintext_forbidden");

        let template_stub = sample_stub(
            "default",
            200,
            r#"{"dsn":"postgres://{{ env.DB_USER }}:{{ env.DB_PASS }}@127.0.0.1:5432/orders"}"#,
        );
        db.save_example_version(
            "ws-hard",
            "POST:/api/orders",
            "default",
            &template_stub,
            "template ok",
            DEFAULT_MAX_EXAMPLE_VERSIONS,
        )
        .await
        .expect("template URI placeholders must be allowed");

        // 5. Load report scrubs & merges error_breakdown keys and rejects leaked creds elsewhere.
        let mut scrubbed_report = sample_load_report(SampleLoadReportSpec {
            report_id: "rep-scrub",
            plan_id: "plan-steady",
            started_at: "2026-12-06T10:00:00Z",
            total: 100,
            failed: 5,
            avg_rps: 50.0,
            peak_rps: 60.0,
            p50: 5.0,
            p90: 8.0,
            p95: 10.0,
            p99: 15.0,
            p999: 20.0,
            sla_passed: true,
        });
        scrubbed_report.summary.error_breakdown = BTreeMap::from([
            (
                "connect postgres://admin:PassA@127.0.0.1:5432/db failed".to_string(),
                2,
            ),
            (
                "connect postgres://admin:PassB@127.0.0.1:5432/db failed".to_string(),
                3,
            ),
            ("auth failed token=smp_live_secret999".to_string(), 1),
        ]);
        db.save_load_report("ws-hard", &scrubbed_report)
            .await
            .expect("load report with scrubbable error_breakdown must succeed");

        let loaded = db
            .get_load_report("ws-hard", "rep-scrub")
            .await
            .expect("reload scrubbed load report");
        assert_eq!(
            loaded
                .summary
                .error_breakdown
                .get("connect postgres://admin:[REDACTED]@127.0.0.1:5432/db failed"),
            Some(&5)
        );
        assert_eq!(
            loaded
                .summary
                .error_breakdown
                .get("auth failed token=smp_[REDACTED]"),
            Some(&1)
        );
        let loaded_json = serde_json::to_string(&loaded).expect("serialize reloaded report");
        for secret in ["PassA", "PassB", "smp_live_secret999"] {
            assert!(!loaded_json.contains(secret), "report leaked `{secret}`");
        }

        let mut leaky_uri_report = sample_load_report(SampleLoadReportSpec {
            report_id: "rep-leak-uri",
            plan_id: "postgres://admin:LeakPass@127.0.0.1:5432/db",
            started_at: "2026-12-06T10:00:00Z",
            total: 10,
            failed: 0,
            avg_rps: 10.0,
            peak_rps: 10.0,
            p50: 1.0,
            p90: 2.0,
            p95: 3.0,
            p99: 4.0,
            p999: 5.0,
            sla_passed: true,
        });
        leaky_uri_report.scenario_id = "sc-1".to_string();
        let leak_uri_err = db
            .save_load_report("ws-hard", &leaky_uri_report)
            .await
            .expect_err("load report with inline URI credentials must be rejected");
        assert_eq!(leak_uri_err.code, "protocol.secret_plaintext_forbidden");
    }

    #[tokio::test]
    async fn debug_history_crud_filtering_and_500_cap_pruning() {
        let tmp = TempDir::new().expect("create tempdir");
        let db = RuntimeDb::open(&tmp.path().join("runtime.db"))
            .await
            .expect("open db");

        let make_rec = |id: &str, ws: Option<&str>, method: &str, url: &str, ts: &str| {
            DebugHistoryRecord {
                id: id.to_string(),
                workspace_id: ws.map(str::to_string),
                protocol: "http".to_string(),
                method: method.to_string(),
                url: url.to_string(),
                status_code: Some(200),
                latency_ms: Some(12.5),
                response_size_bytes: Some(128),
                request_snapshot_json: "{}".to_string(),
                response_snapshot_json: "{}".to_string(),
                error_json: None,
                created_at_utc: ts.to_string(),
            }
        };

        db.insert_debug_history(&make_rec(
            "h-1",
            Some("ws-a"),
            "GET",
            "https://api.example.com/users?q=50%",
            "2026-12-22T01:00:00Z",
        ))
        .await
        .expect("insert h-1");
        db.insert_debug_history(&make_rec(
            "h-2",
            Some("ws-a"),
            "POST",
            "https://api.example.com/orders",
            "2026-12-22T02:00:00Z",
        ))
        .await
        .expect("insert h-2");
        db.insert_debug_history(&make_rec(
            "h-q",
            None,
            "DELETE",
            "https://quick.example.com/item",
            "2026-12-22T03:00:00Z",
        ))
        .await
        .expect("insert h-q");

        let ws_rows = db
            .query_debug_history(&DebugHistoryQuery {
                workspace_id: Some("ws-a".to_string()),
                ..Default::default()
            })
            .await
            .expect("query ws-a");
        assert_eq!(ws_rows.len(), 2);
        assert_eq!(ws_rows[0].id, "h-2");

        let search_rows = db
            .query_debug_history(&DebugHistoryQuery {
                workspace_id: Some("ws-a".to_string()),
                search: Some("50%".to_string()),
                method: Some("get".to_string()),
                limit: Some(10),
            })
            .await
            .expect("query filtered");
        assert_eq!(search_rows.len(), 1);
        assert_eq!(search_rows[0].id, "h-1");

        assert!(db.delete_debug_history("h-1").await.expect("delete h-1"));
        assert!(!db.delete_debug_history("h-1").await.expect("delete missing"));

        let cleared_ws = db
            .clear_debug_history(Some("ws-a"))
            .await
            .expect("clear ws-a");
        assert_eq!(cleared_ws, 1);

        let quick_rows = db
            .query_debug_history(&DebugHistoryQuery {
                workspace_id: Some(String::new()),
                ..Default::default()
            })
            .await
            .expect("query quick bucket");
        assert_eq!(quick_rows.len(), 1);
        assert_eq!(quick_rows[0].id, "h-q");

        // Verify 500-row cap pruning per bucket.
        for i in 0..505usize {
            let ts = format!("2026-12-22T04:{:02}:{:02}Z", i / 60, i % 60);
            db.insert_debug_history(&make_rec(
                &format!("cap-{i:04}"),
                Some("ws-cap"),
                "GET",
                "https://cap.example.com",
                &ts,
            ))
            .await
            .expect("insert cap row");
        }
        let capped = db
            .query_debug_history(&DebugHistoryQuery {
                workspace_id: Some("ws-cap".to_string()),
                limit: Some(500),
                ..Default::default()
            })
            .await
            .expect("query capped");
        assert_eq!(capped.len(), 500);
        assert_eq!(capped[0].id, "cap-0504");
        assert_eq!(capped[499].id, "cap-0005");
    }

    #[tokio::test]
    async fn debug_history_clear_returning_restore_and_batch_delete_preserve_new_rows() {
        let tmp = TempDir::new().expect("create tempdir");
        let db = RuntimeDb::open(&tmp.path().join("runtime.db"))
            .await
            .expect("open db");

        let make_rec = |id: &str, ws: Option<&str>, method: &str, url: &str, ts: &str| {
            DebugHistoryRecord {
                id: id.to_string(),
                workspace_id: ws.map(str::to_string),
                protocol: "http".to_string(),
                method: method.to_string(),
                url: url.to_string(),
                status_code: Some(200),
                latency_ms: Some(15.0),
                response_size_bytes: Some(64),
                request_snapshot_json: format!(r#"{{"url":"{url}"}}"#),
                response_snapshot_json: r#"{"ok":true}"#.to_string(),
                error_json: None,
                created_at_utc: ts.to_string(),
            }
        };

        db.insert_debug_history(&make_rec(
            "a-1",
            Some("ws-a"),
            "GET",
            "https://a.example.com/1",
            "2026-12-22T01:00:00Z",
        ))
        .await
        .expect("insert a-1");
        db.insert_debug_history(&make_rec(
            "a-2",
            Some("ws-a"),
            "POST",
            "https://a.example.com/2",
            "2026-12-22T02:00:00Z",
        ))
        .await
        .expect("insert a-2");
        db.insert_debug_history(&make_rec(
            "b-1",
            Some("ws-b"),
            "GET",
            "https://b.example.com/1",
            "2026-12-22T01:30:00Z",
        ))
        .await
        .expect("insert b-1");
        db.insert_debug_history(&make_rec(
            "q-1",
            None,
            "DELETE",
            "https://q.example.com/1",
            "2026-12-22T03:00:00Z",
        ))
        .await
        .expect("insert q-1");

        // Clearing ws-a returns ws-a rows newest-first and leaves ws-b and global untouched.
        let cleared_a = db
            .clear_debug_history_returning(Some("ws-a"))
            .await
            .expect("clear ws-a returning");
        assert_eq!(cleared_a.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(), vec!["a-2", "a-1"]);
        assert_eq!(
            db.query_debug_history(&DebugHistoryQuery {
                workspace_id: Some("ws-a".to_string()),
                ..Default::default()
            })
            .await
            .expect("query ws-a empty")
            .len(),
            0
        );
        assert_eq!(
            db.query_debug_history(&DebugHistoryQuery {
                workspace_id: Some("ws-b".to_string()),
                ..Default::default()
            })
            .await
            .expect("query ws-b intact")
            .len(),
            1
        );
        assert_eq!(
            db.query_debug_history(&DebugHistoryQuery {
                workspace_id: Some(String::new()),
                ..Default::default()
            })
            .await
            .expect("query quick intact")
            .len(),
            1
        );

        // Insert a brand-new row after clear.
        db.insert_debug_history(&make_rec(
            "a-new",
            Some("ws-a"),
            "PUT",
            "https://a.example.com/new",
            "2026-12-22T04:00:00Z",
        ))
        .await
        .expect("insert a-new");

        // Restoring cleared rows brings back original ids, timestamps, and snapshots alongside a-new.
        let restored = db
            .restore_debug_history(&cleared_a)
            .await
            .expect("restore ws-a");
        assert_eq!(restored, 2);
        let after_restore = db
            .query_debug_history(&DebugHistoryQuery {
                workspace_id: Some("ws-a".to_string()),
                ..Default::default()
            })
            .await
            .expect("query ws-a after restore");
        assert_eq!(
            after_restore.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["a-new", "a-2", "a-1"]
        );
        assert_eq!(after_restore[1].created_at_utc, "2026-12-22T02:00:00Z");
        assert_eq!(
            after_restore[1].request_snapshot_json,
            r#"{"url":"https://a.example.com/2"}"#
        );

        // Batch delete (Redo) removes only restored IDs and preserves a-new.
        let cleared_ids: Vec<String> = cleared_a.iter().map(|r| r.id.clone()).collect();
        let batch_deleted = db
            .delete_debug_history_batch(&cleared_ids)
            .await
            .expect("batch delete ws-a");
        assert_eq!(batch_deleted, 2);
        let after_redo = db
            .query_debug_history(&DebugHistoryQuery {
                workspace_id: Some("ws-a".to_string()),
                ..Default::default()
            })
            .await
            .expect("query ws-a after redo");
        assert_eq!(
            after_redo.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["a-new"]
        );

        // Empty and blank-only inputs return 0 cleanly.
        assert_eq!(db.restore_debug_history(&[]).await.expect("restore empty"), 0);
        assert_eq!(
            db.restore_debug_history(&[make_rec(
                "   ",
                Some("ws-a"),
                "GET",
                "https://blank.example.com",
                "2026-12-22T05:00:00Z",
            )])
            .await
            .expect("restore blank id"),
            0
        );
        assert_eq!(
            db.delete_debug_history_batch(&[])
                .await
                .expect("batch delete empty"),
            0
        );
        assert_eq!(
            db.delete_debug_history_batch(&["  ".to_string(), "".to_string()])
                .await
                .expect("batch delete blank"),
            0
        );

        // Some("") clears only workspace_id IS NULL bucket.
        let cleared_quick = db
            .clear_debug_history_returning(Some(""))
            .await
            .expect("clear quick bucket");
        assert_eq!(
            cleared_quick.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["q-1"]
        );
        assert_eq!(
            db.query_debug_history(&DebugHistoryQuery {
                workspace_id: Some("ws-b".to_string()),
                ..Default::default()
            })
            .await
            .expect("ws-b still intact")
            .len(),
            1
        );

        // None clears all remaining buckets.
        let cleared_all = db
            .clear_debug_history_returning(None)
            .await
            .expect("clear all buckets");
        assert_eq!(
            cleared_all.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["a-new", "b-1"]
        );
        assert_eq!(
            db.query_debug_history(&DebugHistoryQuery::default())
                .await
                .expect("all cleared")
                .len(),
            0
        );
    }
}

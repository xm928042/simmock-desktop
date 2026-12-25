use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use simmock_matcher::{
    SchemaDiffOptions, SchemaDiffReport, TemplatizeOptions, WsFrameMessage,
};
use simmock_protocol::{
    AssetManifestEntry, ExampleStub, GrpcCallType, ImportFormat, ImportOptions, ImportReport,
    LoadReportEnvelope, SimMockProjectEnvelope, SyncPlan,
};
use simmock_runner::{
    BankOperationResult, DataSourceHealthReport, DynamicProtoRegistry, GraphQlClientResponse,
    GrpcClientResponse, SseReceivedEvent, SseStreamResult, WsSessionResult,
};
use tauri::ipc::Channel;
use tauri::window::Color;
use tauri::{AppHandle, Manager, State, Theme};
use tauri_plugin_dialog::{DialogExt, FilePath};
use tauri_plugin_opener::OpenerExt;

use crate::capture::manager::CaptureManager;
use crate::capture::types::{
    BreakpointScope, CaInfo, CaTrustState, CaptureBreakpointRule, CaptureEntryDetail,
    CaptureEntrySummary, CaptureListFilter, CaptureSettings, CaptureStatus, CaptureUndoResult,
    InterceptResolution, PendingIntercept, ReplayAdvancedReport, ReplayAdvancedRequest,
    SysProxySnapshot, UpstreamProxyProbeResult,
};
use crate::error::DesktopHostError;
use crate::host_runtime::{
    CsvAssetPreview, DebugGraphQlRequest, DebugGrpcRequest, DebugHttpRequest, DebugHttpResult,
    DebugSseRequest, DebugWsConnectRequest, DebugWsConnectResponse, DebugWsLiveEvent,
    DebugWsRequest, DebugWsSendRequest, DesktopHostRuntime, ExportFormatKind,
    ExtractedVarApplyItem, ExtractedVarOutcome, MockServerStatus, ProtoMethodSummary,
    ProtoServiceSummary, ScenarioExecutionBundle, SyncPushOutcome, SyncResolutionRequest,
    WorkspaceSnapshot, WorkspaceSummary,
};
use crate::keyring::KeyringVault;
use crate::load_worker::{
    ActiveLoadRunSummary, LoadStartReceipt, LoadStartRequest, LoadStreamEvent, LoadWorkerManager,
};
use crate::runtime_db::{
    DebugHistoryQuery, DebugHistoryRecord, ExampleVersionSummary, LoadReportComparison,
    LoadReportSummaryRow, RequestLogFilter, RequestLogRecord, SearchIndexEntry, WorkspaceRecord,
    DEFAULT_MAX_EXAMPLE_VERSIONS,
};
use crate::tray::{TrayServiceSummary, TrayState};
use crate::workspace_store::{SavedRequestSpec, WorkspaceFolderInspection};

const DEFAULT_WORKSPACE_PORT: u16 = 9000;
const DEFAULT_SEARCH_LIMIT: u32 = 50;
const DEFAULT_LOAD_REPORTS_LIMIT: u32 = 50;
const STREAM_EVENT_CHANNEL_CAPACITY: usize = 256;

#[derive(Debug, Clone, Serialize)]
pub struct PlatformInfo {
    pub os: String,
    pub keyring_fallback_active: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FileFilterArg {
    pub name: String,
    pub extensions: Vec<String>,
}

/// Request payload for `mock_logs_query` combining workspace ownership with filter criteria.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct RequestLogQuery {
    /// Owning workspace identifier.
    pub workspace_id: String,
    /// Filter and pagination options forwarded to [`RuntimeDb::query_request_logs`].
    #[serde(flatten)]
    pub filter: RequestLogFilter,
}

/// Request payload for `debug_execute_grpc` allowing optional `workspace_id` either inside `req`
/// or as a top-level command argument.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct DebugGrpcCommandRequest {
    /// Optional workspace identifier for `.proto` files, env vars, and local mock port.
    pub workspace_id: Option<String>,
    /// Core gRPC invocation request fields.
    #[serde(flatten)]
    pub request: DebugGrpcRequest,
}

/// Metadata entry describing a built-in template function or `simmock-faker` method.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TemplateFunctionMeta {
    /// Callable identifier (e.g. `"random_int"` or `"faker.id_card_cn"`).
    pub name: String,
    /// Logical category (`"random"`, `"id"`, `"time"`, `"encode"`, `"utils"`, `"http"`, or `"faker"`).
    pub category: String,
    /// Display signature (e.g. `"random_int(min, max)"`).
    pub signature: String,
    /// Return value hint string (`"any"` / `"str"`).
    pub returns: String,
    /// Simplified Chinese description.
    pub description: String,
    /// English description.
    pub description_en: String,
    /// Example template expression.
    pub example: String,
    /// Whether this Faker method is restricted to the `zh_CN` locale.
    #[serde(default)]
    pub cn_only: bool,
    /// Safe runnable default argument list inserted by autocomplete (e.g. `"1, 100"`).
    #[serde(default)]
    pub default_args: Option<String>,
}

/// Builds the authoritative template function + Faker method catalog from `simmock-core`.
pub fn collect_template_function_catalog() -> Vec<TemplateFunctionMeta> {
    let builtin = simmock_template::builtin_function_catalog();
    let faker = simmock_faker::method_catalog();
    let mut items = Vec::with_capacity(builtin.len() + faker.len());

    for doc in builtin {
        items.push(TemplateFunctionMeta {
            name: doc.name.to_string(),
            category: doc.category.to_string(),
            signature: doc.signature.to_string(),
            returns: "any".to_string(),
            description: doc.description_zh.to_string(),
            description_en: doc.description_en.to_string(),
            example: format!("${{{}}}", doc.signature),
            cn_only: false,
            default_args: doc.default_args.map(str::to_owned),
        });
    }

    for doc in faker {
        let (description, description_en) = if doc.cn_only {
            (
                format!("{}（仅 zh_CN 语种）", doc.description_zh),
                format!("{} (zh_CN only)", doc.description_en),
            )
        } else {
            (
                doc.description_zh.to_string(),
                doc.description_en.to_string(),
            )
        };
        items.push(TemplateFunctionMeta {
            name: format!("faker.{}", doc.name),
            category: "faker".to_string(),
            signature: format!("faker.{}", doc.signature),
            returns: "str".to_string(),
            description,
            description_en,
            example: format!("${{faker.{}}}", doc.signature),
            cn_only: doc.cn_only,
            default_args: None,
        });
    }

    items
}

/// Request payload for `template_preview`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct TemplatePreviewRequest {
    /// Raw JSON AST or text template source string.
    pub template_source: String,
    /// Rendering context JSON object (defaults to `{}` when null/omitted).
    #[serde(default, alias = "context_json")]
    pub context: Value,
}

/// Request payload for `matcher_templatize`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TemplatizeRequest {
    /// Concrete JSON payload to convert into a dynamic template AST.
    pub input: Value,
    /// Optional templatization options.
    #[serde(default)]
    pub options: Option<TemplatizeOptions>,
}

/// Request payload for `matcher_schema_diff`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SchemaDiffRequest {
    /// Expected baseline JSON payload or schema sample.
    pub expected: Value,
    /// Actual observed JSON payload.
    pub actual: Value,
    /// Optional structural comparison options.
    #[serde(default)]
    pub options: Option<SchemaDiffOptions>,
}

/// Request payload for `bank_execute_operation`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct BankOperationExecuteRequest {
    /// Owning workspace identifier.
    pub workspace_id: String,
    /// Named Data Bank operation key.
    pub operation_key: String,
    /// Optional ad-hoc variable overrides merged into `${vars.*}`.
    pub vars: BTreeMap<String, Value>,
}

/// Request payload for `scenario_execute`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ScenarioExecuteRequest {
    /// Owning workspace identifier.
    pub workspace_id: String,
    /// Target scenario identifier.
    pub scenario_id: String,
    /// Optional environment slug override.
    pub env_slug: Option<String>,
    /// Optional scenario variable overrides.
    pub override_vars: BTreeMap<String, Value>,
}

pub fn current_os_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

pub fn theme_background_rgb(theme: &str) -> (u8, u8, u8) {
    if theme == "dark" {
        (23, 24, 27) // #17181b
    } else {
        (248, 250, 252) // #f8fafc
    }
}

pub fn theme_window_appearance(theme: &str) -> Theme {
    if theme == "dark" {
        Theme::Dark
    } else {
        Theme::Light
    }
}

/// Parses an export format identifier string into [`ExportFormatKind`].
pub fn parse_export_format(format: &str) -> Result<ExportFormatKind, DesktopHostError> {
    let normalized = format.trim().to_ascii_lowercase().replace('-', "_");
    match normalized.as_str() {
        "native_json" | "native" | "json" | "simmock_json" => Ok(ExportFormatKind::NativeJson),
        "postman_collection" | "postman" => Ok(ExportFormatKind::PostmanCollection),
        "open_api_json" | "openapi_json" | "openapi" => Ok(ExportFormatKind::OpenApiJson),
        "open_api_yaml" | "openapi_yaml" | "yaml" => Ok(ExportFormatKind::OpenApiYaml),
        "proto" | "protobuf" => Ok(ExportFormatKind::Proto),
        "curl" => Ok(ExportFormatKind::Curl),
        _ => Err(DesktopHostError::invalid_input(
            format!("不支持的导出格式：`{format}`"),
            format!(
                "Unsupported export format `{}` (expected native_json, postman_collection, openapi_json, openapi_yaml, proto, or curl)",
                crate::error::sanitize_ascii(format)
            ),
        )),
    }
}

/// Resolves an optional workspace identifier preferring a non-empty trimmed `top_level` value,
/// falling back to a non-empty trimmed `nested` value so whitespace-only strings never mask a
/// valid nested workspace identifier.
#[must_use]
pub fn resolve_optional_workspace_id(
    top_level: Option<String>,
    nested: Option<String>,
) -> Option<String> {
    let normalize = |opt: Option<String>| {
        opt.and_then(|raw| {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        })
    };
    normalize(top_level).or_else(|| normalize(nested))
}

fn require_non_empty_arg<'a>(
    value: &'a str,
    zh_name: &str,
    en_name: &str,
) -> Result<&'a str, DesktopHostError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(DesktopHostError::invalid_input(
            format!("{zh_name}不能为空"),
            format!("{en_name} must not be empty"),
        ));
    }
    Ok(trimmed)
}

fn refresh_tray_from_runtime(app: &AppHandle, runtime: &DesktopHostRuntime, tray: &TrayState) {
    tray.sync_from_mock_statuses(Some(app), &runtime.list_mock_statuses());
}

async fn inspect_proto_sources_map(
    proto_sources: BTreeMap<String, String>,
) -> Result<Vec<ProtoServiceSummary>, DesktopHostError> {
    if proto_sources.is_empty() {
        return Ok(Vec::new());
    }
    tokio::task::spawn_blocking(move || {
        let entry_keys: Vec<&str> = proto_sources.keys().map(String::as_str).collect();
        let registry = DynamicProtoRegistry::from_proto_sources(&entry_keys, &proto_sources)
            .map_err(DesktopHostError::from)?;
        let mut services = Vec::new();
        for svc in registry.pool().services() {
            let mut methods = Vec::new();
            for method in svc.methods() {
                let call_type = match (method.is_client_streaming(), method.is_server_streaming()) {
                    (false, false) => GrpcCallType::Unary,
                    (false, true) => GrpcCallType::ServerStreaming,
                    (true, false) => GrpcCallType::ClientStreaming,
                    (true, true) => GrpcCallType::BidiStreaming,
                };
                methods.push(ProtoMethodSummary {
                    name: method.name().to_string(),
                    full_name: format!("/{}/{}", svc.full_name(), method.name()),
                    input_type: method.input().full_name().to_string(),
                    output_type: method.output().full_name().to_string(),
                    call_type,
                });
            }
            methods.sort_by(|a, b| a.name.cmp(&b.name));
            services.push(ProtoServiceSummary {
                full_name: svc.full_name().to_string(),
                name: svc.name().to_string(),
                methods,
            });
        }
        services.sort_by(|a, b| a.full_name.cmp(&b.full_name));
        Ok(services)
    })
    .await
    .map_err(|err| {
        DesktopHostError::internal(
            format!("Proto 描述符自省任务异常中断：{err}"),
            format!("Proto descriptor introspection task failed: {err}"),
        )
    })?
}

// =============================================================================
// Workspace Management Commands
// =============================================================================

#[tauri::command]
pub async fn workspace_list(
    runtime: State<'_, DesktopHostRuntime>,
) -> Result<Vec<WorkspaceSummary>, DesktopHostError> {
    runtime.list_workspaces().await
}

#[tauri::command]
pub async fn workspace_open(
    runtime: State<'_, DesktopHostRuntime>,
    root_path: String,
) -> Result<WorkspaceSnapshot, DesktopHostError> {
    let trimmed = require_non_empty_arg(&root_path, "工作区路径", "root_path")?;
    runtime.open_workspace(Path::new(trimmed)).await
}

#[tauri::command]
pub async fn workspace_create(
    runtime: State<'_, DesktopHostRuntime>,
    root_path: String,
    project_code: String,
    name: String,
    default_port: Option<u16>,
) -> Result<WorkspaceSnapshot, DesktopHostError> {
    let trimmed = require_non_empty_arg(&root_path, "工作区路径", "root_path")?;
    runtime
        .create_workspace(
            Path::new(trimmed),
            &project_code,
            &name,
            default_port.unwrap_or(DEFAULT_WORKSPACE_PORT),
        )
        .await
}

#[tauri::command]
pub async fn workspace_inspect_folder(
    runtime: State<'_, DesktopHostRuntime>,
    folder_path: String,
) -> Result<WorkspaceFolderInspection, DesktopHostError> {
    let trimmed = require_non_empty_arg(&folder_path, "目录路径", "folder_path")?;
    runtime.inspect_workspace_folder(Path::new(trimmed)).await
}

#[tauri::command]
pub async fn workspace_save(
    app: AppHandle,
    runtime: State<'_, DesktopHostRuntime>,
    tray: State<'_, TrayState>,
    workspace_id: String,
    project: SimMockProjectEnvelope,
) -> Result<WorkspaceSnapshot, DesktopHostError> {
    let snapshot = runtime.save_workspace_project(&workspace_id, project).await?;
    refresh_tray_from_runtime(&app, &runtime, &tray);
    Ok(snapshot)
}

#[tauri::command]
pub async fn workspace_save_requests(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: String,
    requests: Vec<SavedRequestSpec>,
    request_directories: Vec<String>,
) -> Result<WorkspaceSnapshot, DesktopHostError> {
    runtime
        .save_workspace_requests(&workspace_id, requests, request_directories)
        .await
}

#[tauri::command]
pub async fn workspace_close(
    app: AppHandle,
    runtime: State<'_, DesktopHostRuntime>,
    tray: State<'_, TrayState>,
    workspace_id: String,
) -> Result<(), DesktopHostError> {
    runtime.close_workspace(&workspace_id).await?;
    refresh_tray_from_runtime(&app, &runtime, &tray);
    Ok(())
}

#[tauri::command]
pub async fn workspace_remove(
    app: AppHandle,
    runtime: State<'_, DesktopHostRuntime>,
    load_worker: State<'_, LoadWorkerManager>,
    tray: State<'_, TrayState>,
    workspace_id: String,
) -> Result<bool, DesktopHostError> {
    let trimmed = require_non_empty_arg(&workspace_id, "工作区 ID", "workspace_id")?;
    load_worker.stop_runs_for_workspace(trimmed).await;
    let deleted = runtime.remove_workspace(trimmed).await?;
    refresh_tray_from_runtime(&app, &runtime, &tray);
    Ok(deleted)
}

#[tauri::command]
pub async fn workspace_open_in_file_manager(
    app: AppHandle,
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: String,
) -> Result<(), DesktopHostError> {
    let trimmed = require_non_empty_arg(&workspace_id, "工作区 ID", "workspace_id")?;
    let path = runtime.resolve_workspace_root_path(trimmed).await?;
    let path_str = path.to_string_lossy().into_owned();
    app.opener()
        .open_path(path_str, None::<&str>)
        .map_err(|e| {
            DesktopHostError::io(
                "在系统文件管理器中打开工作区目录失败",
                "Failed to open workspace directory in file manager",
                e,
            )
        })
}

#[tauri::command]
pub async fn workspace_get_snapshot(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: String,
) -> Result<WorkspaceSnapshot, DesktopHostError> {
    runtime.get_workspace_snapshot(&workspace_id).await
}

#[tauri::command]
pub async fn workspace_set_active_env(
    app: AppHandle,
    runtime: State<'_, DesktopHostRuntime>,
    tray: State<'_, TrayState>,
    workspace_id: String,
    env_slug: Option<String>,
) -> Result<WorkspaceRecord, DesktopHostError> {
    let res = runtime
        .set_workspace_active_env(&workspace_id, env_slug)
        .await;
    refresh_tray_from_runtime(&app, &runtime, &tray);
    res
}

#[tauri::command]
pub async fn workspace_set_port_override(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: String,
    port_override: Option<u16>,
) -> Result<WorkspaceRecord, DesktopHostError> {
    runtime
        .set_workspace_port_override(&workspace_id, port_override)
        .await
}

#[tauri::command]
pub async fn workspace_search(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: String,
    query: String,
    protocol: Option<String>,
    limit: Option<u32>,
) -> Result<Vec<SearchIndexEntry>, DesktopHostError> {
    let eff_limit = usize::try_from(limit.unwrap_or(DEFAULT_SEARCH_LIMIT)).unwrap_or(50);
    runtime
        .db()
        .search_entities(&workspace_id, &query, protocol.as_deref(), eff_limit)
        .await
}

#[tauri::command]
pub async fn workspace_export_bundle(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: String,
    format: String,
    api_key: Option<String>,
) -> Result<String, DesktopHostError> {
    let format_kind = parse_export_format(&format)?;
    runtime
        .export_project(&workspace_id, format_kind, api_key.as_deref())
        .await
}

#[tauri::command]
pub async fn workspace_import_content(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: String,
    format: Option<ImportFormat>,
    content: String,
    options: Option<ImportOptions>,
) -> Result<ImportReport, DesktopHostError> {
    let mut effective_options = options.unwrap_or_default();
    let trimmed_ws = workspace_id.trim();
    if !trimmed_ws.is_empty() {
        let snapshot = runtime.get_workspace_snapshot(trimmed_ws).await?;
        if effective_options.project_code.is_none() {
            effective_options.project_code = Some(snapshot.project.project.code);
        }
        if effective_options.project_name.is_none() {
            effective_options.project_name = Some(snapshot.project.project.name);
        }
    }

    let runtime_clone = runtime.inner().clone();
    tokio::task::spawn_blocking(move || {
        runtime_clone.import_content(&content, format, Some(effective_options))
    })
    .await
    .map_err(|err| {
        DesktopHostError::internal(
            format!("导入项目解析任务异常中断：{err}"),
            format!("Project import parsing task failed: {err}"),
        )
    })?
}

#[tauri::command]
pub async fn workspace_preview_csv_asset(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: String,
    asset_key: String,
    max_rows: Option<usize>,
) -> Result<CsvAssetPreview, DesktopHostError> {
    runtime
        .preview_csv_asset(&workspace_id, &asset_key, max_rows)
        .await
}

#[tauri::command]
pub async fn workspace_save_csv_asset(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: String,
    asset_key: String,
    filename: String,
    content: String,
) -> Result<AssetManifestEntry, DesktopHostError> {
    runtime
        .save_csv_asset(&workspace_id, &asset_key, &filename, &content)
        .await
}

// =============================================================================
// Mock Server & Example Snapshot Commands
// =============================================================================

#[tauri::command]
pub async fn mock_start(
    app: AppHandle,
    runtime: State<'_, DesktopHostRuntime>,
    tray: State<'_, TrayState>,
    workspace_id: String,
    port_override: Option<u16>,
) -> Result<MockServerStatus, DesktopHostError> {
    let res = runtime
        .start_mock_server(&workspace_id, port_override)
        .await;
    refresh_tray_from_runtime(&app, &runtime, &tray);
    res
}

#[tauri::command]
pub async fn mock_stop(
    app: AppHandle,
    runtime: State<'_, DesktopHostRuntime>,
    tray: State<'_, TrayState>,
    workspace_id: String,
) -> Result<(), DesktopHostError> {
    runtime.stop_mock_server(&workspace_id).await?;
    refresh_tray_from_runtime(&app, &runtime, &tray);
    Ok(())
}

#[tauri::command]
pub fn mock_status_list(
    runtime: State<'_, DesktopHostRuntime>,
) -> Result<Vec<MockServerStatus>, DesktopHostError> {
    Ok(runtime.list_mock_statuses())
}

#[tauri::command]
pub async fn mock_logs_query(
    runtime: State<'_, DesktopHostRuntime>,
    query: RequestLogQuery,
) -> Result<Vec<RequestLogRecord>, DesktopHostError> {
    let ws_id = require_non_empty_arg(&query.workspace_id, "工作区 ID", "workspace_id")?;
    runtime.db().query_request_logs(ws_id, &query.filter).await
}

#[tauri::command]
pub async fn mock_logs_clear(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: String,
) -> Result<u64, DesktopHostError> {
    let ws_id = require_non_empty_arg(&workspace_id, "工作区 ID", "workspace_id")?;
    runtime.db().clear_request_logs(ws_id).await
}

#[tauri::command]
pub async fn example_versions_list(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: String,
    api_key: String,
    example_name: String,
    limit: Option<u32>,
) -> Result<Vec<ExampleVersionSummary>, DesktopHostError> {
    let mut versions = runtime
        .db()
        .list_example_versions(&workspace_id, &api_key, &example_name)
        .await?;
    if let Some(max_items) = limit {
        let cap = usize::try_from(max_items).unwrap_or(usize::MAX);
        versions.truncate(cap);
    }
    Ok(versions)
}

#[tauri::command]
pub async fn example_version_snapshot(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: String,
    api_key: String,
    stub: ExampleStub,
    note: Option<String>,
) -> Result<ExampleVersionSummary, DesktopHostError> {
    runtime
        .db()
        .save_example_version(
            &workspace_id,
            &api_key,
            &stub.name,
            &stub,
            note.as_deref().unwrap_or(""),
            DEFAULT_MAX_EXAMPLE_VERSIONS,
        )
        .await
}

#[tauri::command]
pub async fn example_version_rollback(
    app: AppHandle,
    runtime: State<'_, DesktopHostRuntime>,
    tray: State<'_, TrayState>,
    workspace_id: String,
    version_id: i64,
) -> Result<WorkspaceSnapshot, DesktopHostError> {
    let snapshot = runtime
        .rollback_example_version(&workspace_id, version_id)
        .await?;
    refresh_tray_from_runtime(&app, &runtime, &tray);
    Ok(snapshot)
}

// =============================================================================
// Multi-Protocol Debug & Helper Commands
// =============================================================================

#[tauri::command]
pub async fn debug_execute_http(
    runtime: State<'_, DesktopHostRuntime>,
    req: DebugHttpRequest,
) -> Result<DebugHttpResult, DesktopHostError> {
    runtime.execute_http(req).await
}

#[tauri::command]
pub fn debug_cancel_request(
    runtime: State<'_, DesktopHostRuntime>,
    request_id: String,
) -> bool {
    runtime.cancel_debug_request(&request_id)
}

#[tauri::command]
pub async fn debug_history_list(
    runtime: State<'_, DesktopHostRuntime>,
    query: Option<DebugHistoryQuery>,
) -> Result<Vec<DebugHistoryRecord>, DesktopHostError> {
    runtime.query_debug_history(query.unwrap_or_default()).await
}

#[tauri::command]
pub async fn debug_history_delete(
    runtime: State<'_, DesktopHostRuntime>,
    id: String,
) -> Result<bool, DesktopHostError> {
    runtime.delete_debug_history(&id).await
}

#[tauri::command]
pub async fn debug_history_clear(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: Option<String>,
) -> Result<u64, DesktopHostError> {
    runtime.clear_debug_history(workspace_id.as_deref()).await
}

#[tauri::command]
pub async fn debug_history_clear_returning(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: Option<String>,
) -> Result<Vec<DebugHistoryRecord>, DesktopHostError> {
    runtime
        .clear_debug_history_returning(workspace_id.as_deref())
        .await
}

#[tauri::command]
pub async fn debug_history_restore(
    runtime: State<'_, DesktopHostRuntime>,
    records: Vec<DebugHistoryRecord>,
) -> Result<usize, DesktopHostError> {
    runtime.restore_debug_history(&records).await
}

#[tauri::command]
pub async fn debug_history_delete_batch(
    runtime: State<'_, DesktopHostRuntime>,
    ids: Vec<String>,
) -> Result<u64, DesktopHostError> {
    runtime.delete_debug_history_batch(&ids).await
}

#[tauri::command]
pub async fn debug_save_response_file(
    runtime: State<'_, DesktopHostRuntime>,
    path: String,
    body_base64: Option<String>,
    body_text: Option<String>,
) -> Result<usize, DesktopHostError> {
    runtime
        .save_response_file(&path, body_base64.as_deref(), body_text.as_deref())
        .await
}

#[tauri::command]
pub async fn debug_apply_extracted_vars(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: Option<String>,
    env_slug: Option<String>,
    items: Vec<ExtractedVarApplyItem>,
) -> Result<Vec<ExtractedVarOutcome>, DesktopHostError> {
    runtime
        .apply_extracted_vars(workspace_id.as_deref(), env_slug.as_deref(), items)
        .await
}

#[tauri::command]
pub async fn debug_execute_graphql(
    runtime: State<'_, DesktopHostRuntime>,
    req: DebugGraphQlRequest,
) -> Result<GraphQlClientResponse, DesktopHostError> {
    runtime.execute_graphql(req).await
}

#[tauri::command]
pub async fn debug_execute_sse(
    runtime: State<'_, DesktopHostRuntime>,
    req: DebugSseRequest,
    on_event: Channel<SseReceivedEvent>,
) -> Result<SseStreamResult, DesktopHostError> {
    runtime
        .execute_sse(req, move |event| {
            let _ = on_event.send(event);
        })
        .await
}

#[tauri::command]
pub async fn debug_execute_ws(
    runtime: State<'_, DesktopHostRuntime>,
    req: DebugWsRequest,
    on_event: Channel<WsFrameMessage>,
) -> Result<WsSessionResult, DesktopHostError> {
    runtime
        .execute_ws(req, move |frame| {
            let _ = on_event.send(frame);
        })
        .await
}

#[tauri::command]
pub async fn debug_ws_connect(
    runtime: State<'_, DesktopHostRuntime>,
    req: DebugWsConnectRequest,
    on_event: Channel<DebugWsLiveEvent>,
) -> Result<DebugWsConnectResponse, DesktopHostError> {
    runtime
        .ws_connect(req, move |ev| {
            let _ = on_event.send(ev);
        })
        .await
}

#[tauri::command]
pub async fn debug_ws_send(
    runtime: State<'_, DesktopHostRuntime>,
    req: DebugWsSendRequest,
) -> Result<WsFrameMessage, DesktopHostError> {
    runtime.ws_send(req).await
}

#[tauri::command]
pub async fn debug_ws_disconnect(
    runtime: State<'_, DesktopHostRuntime>,
    session_id: String,
) -> Result<bool, DesktopHostError> {
    runtime.ws_disconnect(&session_id).await
}

#[tauri::command]
pub async fn debug_execute_grpc(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: Option<String>,
    req: DebugGrpcCommandRequest,
) -> Result<GrpcClientResponse, DesktopHostError> {
    let effective_ws = resolve_optional_workspace_id(workspace_id, req.workspace_id);
    runtime
        .execute_grpc(effective_ws.as_deref(), req.request)
        .await
}

#[tauri::command]
pub async fn proto_inspect(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: Option<String>,
    inline_proto_sources: Option<BTreeMap<String, String>>,
) -> Result<Vec<ProtoServiceSummary>, DesktopHostError> {
    let cleaned_ws = workspace_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let inline = inline_proto_sources.unwrap_or_default();

    if inline.is_empty() {
        return match cleaned_ws {
            Some(ws_id) => runtime.inspect_proto_services(ws_id).await,
            None => Ok(Vec::new()),
        };
    }

    let mut merged = BTreeMap::new();
    if let Some(ws_id) = cleaned_ws {
        let snapshot = runtime.get_workspace_snapshot(ws_id).await?;
        merged.extend(snapshot.proto_sources);
    }
    merged.extend(inline);
    inspect_proto_sources_map(merged).await
}

#[tauri::command]
pub fn template_list_functions() -> Result<Vec<TemplateFunctionMeta>, DesktopHostError> {
    Ok(collect_template_function_catalog())
}

#[tauri::command]
pub async fn template_preview(
    runtime: State<'_, DesktopHostRuntime>,
    req: TemplatePreviewRequest,
) -> Result<Value, DesktopHostError> {
    let ctx = if req.context.is_null() {
        json!({})
    } else {
        req.context
    };
    runtime.preview_template(&req.template_source, ctx).await
}

#[tauri::command]
pub fn matcher_templatize(
    runtime: State<'_, DesktopHostRuntime>,
    req: TemplatizeRequest,
) -> Result<Value, DesktopHostError> {
    runtime.templatize_payload(&req.input, req.options)
}

#[tauri::command]
pub fn matcher_schema_diff(
    runtime: State<'_, DesktopHostRuntime>,
    req: SchemaDiffRequest,
) -> Result<SchemaDiffReport, DesktopHostError> {
    runtime.compute_schema_diff(&req.expected, &req.actual, req.options)
}

// =============================================================================
// Data Bank & Scenario Commands
// =============================================================================

#[tauri::command]
pub async fn bank_test_datasource(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: String,
    datasource_key: String,
) -> Result<DataSourceHealthReport, DesktopHostError> {
    runtime.test_datasource(&workspace_id, &datasource_key).await
}

#[tauri::command]
pub async fn bank_execute_operation(
    runtime: State<'_, DesktopHostRuntime>,
    req: BankOperationExecuteRequest,
) -> Result<BankOperationResult, DesktopHostError> {
    runtime
        .execute_bank_operation(&req.workspace_id, &req.operation_key, req.vars)
        .await
}

#[tauri::command]
pub async fn scenario_execute(
    runtime: State<'_, DesktopHostRuntime>,
    req: ScenarioExecuteRequest,
) -> Result<ScenarioExecutionBundle, DesktopHostError> {
    runtime
        .execute_scenario(
            &req.workspace_id,
            &req.scenario_id,
            req.env_slug,
            req.override_vars,
        )
        .await
}

// =============================================================================
// Isolated Load Testing & Report Commands
// =============================================================================

#[tauri::command]
pub async fn load_start(
    load_worker: State<'_, LoadWorkerManager>,
    req: LoadStartRequest,
    on_event: Channel<LoadStreamEvent>,
) -> Result<LoadStartReceipt, DesktopHostError> {
    let (tx, mut rx) = tokio::sync::mpsc::channel::<LoadStreamEvent>(STREAM_EVENT_CHANNEL_CAPACITY);
    let forwarder = tokio::spawn(async move {
        while let Some(event) = rx.recv().await {
            if on_event.send(event).is_err() {
                break;
            }
        }
    });

    match load_worker.start_load_run(req, tx).await {
        Ok(receipt) => Ok(receipt),
        Err(err) => {
            let _ = forwarder.await;
            Err(err)
        }
    }
}

#[tauri::command]
pub async fn load_stop(
    load_worker: State<'_, LoadWorkerManager>,
    run_id: String,
) -> Result<bool, DesktopHostError> {
    load_worker.stop_run(&run_id).await
}

#[tauri::command]
pub fn load_active_runs(
    load_worker: State<'_, LoadWorkerManager>,
) -> Result<Vec<ActiveLoadRunSummary>, DesktopHostError> {
    Ok(load_worker.list_active_runs())
}

#[tauri::command]
pub async fn load_reports_list(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: String,
    plan_id: Option<String>,
    limit: Option<u32>,
) -> Result<Vec<LoadReportSummaryRow>, DesktopHostError> {
    let eff_limit = usize::try_from(limit.unwrap_or(DEFAULT_LOAD_REPORTS_LIMIT)).unwrap_or(50);
    runtime
        .db()
        .list_load_reports(&workspace_id, plan_id.as_deref(), eff_limit)
        .await
}

#[tauri::command]
pub async fn load_report_get(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: String,
    report_id: String,
) -> Result<LoadReportEnvelope, DesktopHostError> {
    runtime.db().get_load_report(&workspace_id, &report_id).await
}

#[tauri::command]
pub async fn load_report_delete(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: String,
    report_id: String,
) -> Result<bool, DesktopHostError> {
    runtime
        .db()
        .delete_load_report(&workspace_id, &report_id)
        .await
}

#[tauri::command]
pub async fn load_reports_compare(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: String,
    baseline_report_id: String,
    candidate_report_id: String,
) -> Result<LoadReportComparison, DesktopHostError> {
    runtime
        .db()
        .compare_load_reports(&workspace_id, &baseline_report_id, &candidate_report_id)
        .await
}

// =============================================================================
// Dual-Track Three-Way Sync Commands
// =============================================================================

#[tauri::command]
pub async fn sync_compute_plan(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: String,
    remote_project: SimMockProjectEnvelope,
    include_local_envs: bool,
) -> Result<SyncPlan, DesktopHostError> {
    runtime
        .compute_sync_plan(&workspace_id, &remote_project, include_local_envs)
        .await
}

#[tauri::command]
pub async fn sync_pull(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: String,
    server_url: String,
    project_id: String,
    token_secret_ref: String,
) -> Result<SimMockProjectEnvelope, DesktopHostError> {
    runtime
        .sync_pull_from_server(&workspace_id, &server_url, &project_id, &token_secret_ref)
        .await
}

#[tauri::command]
pub async fn sync_push(
    runtime: State<'_, DesktopHostRuntime>,
    workspace_id: String,
    server_url: String,
    project_id: String,
    token_secret_ref: String,
    include_local_envs: bool,
) -> Result<SyncPushOutcome, DesktopHostError> {
    runtime
        .sync_push_to_server(
            &workspace_id,
            &server_url,
            &project_id,
            &token_secret_ref,
            include_local_envs,
        )
        .await
}

#[tauri::command]
pub async fn sync_commit_resolution(
    runtime: State<'_, DesktopHostRuntime>,
    req: SyncResolutionRequest,
) -> Result<WorkspaceSnapshot, DesktopHostError> {
    runtime.sync_commit_resolution(req).await
}

// =============================================================================
// Credential Vault Commands (Canonical + Compatibility Aliases)
// =============================================================================

async fn run_secret_set(
    vault: KeyringVault,
    scope: String,
    key: String,
    value: String,
) -> Result<bool, DesktopHostError> {
    tokio::task::spawn_blocking(move || vault.set_secret(&scope, &key, &value))
        .await
        .map_err(|err| {
            DesktopHostError::internal(
                format!("保存系统凭据任务异常中断：{err}"),
                format!("Blocking credential save task failed: {err}"),
            )
        })?
}

async fn run_secret_delete(
    vault: KeyringVault,
    scope: String,
    key: String,
) -> Result<(), DesktopHostError> {
    tokio::task::spawn_blocking(move || vault.delete_secret(&scope, &key))
        .await
        .map_err(|err| {
            DesktopHostError::internal(
                format!("删除系统凭据任务异常中断：{err}"),
                format!("Blocking credential delete task failed: {err}"),
            )
        })?
}

async fn run_secret_list_keys(
    vault: KeyringVault,
    scope: String,
) -> Result<Vec<String>, DesktopHostError> {
    tokio::task::spawn_blocking(move || vault.list_secret_keys(&scope))
        .await
        .map_err(|err| {
            DesktopHostError::internal(
                format!("枚举系统凭据键名任务异常中断：{err}"),
                format!("Blocking credential key listing task failed: {err}"),
            )
        })
}

async fn run_secret_has(
    vault: KeyringVault,
    scope: String,
    key: String,
) -> Result<bool, DesktopHostError> {
    tokio::task::spawn_blocking(move || vault.has_secret(&scope, &key))
        .await
        .map_err(|err| {
            DesktopHostError::internal(
                format!("检查系统凭据存在性任务异常中断：{err}"),
                format!("Blocking credential lookup task failed: {err}"),
            )
        })
}

#[tauri::command]
pub async fn secret_set(
    vault: State<'_, KeyringVault>,
    scope: String,
    key: String,
    value: String,
) -> Result<bool, DesktopHostError> {
    run_secret_set(vault.inner().clone(), scope, key, value).await
}

#[tauri::command]
pub async fn secret_delete(
    vault: State<'_, KeyringVault>,
    scope: String,
    key: String,
) -> Result<(), DesktopHostError> {
    run_secret_delete(vault.inner().clone(), scope, key).await
}

#[tauri::command]
pub async fn secret_list_keys(
    vault: State<'_, KeyringVault>,
    scope: String,
) -> Result<Vec<String>, DesktopHostError> {
    run_secret_list_keys(vault.inner().clone(), scope).await
}

#[tauri::command]
pub async fn secret_has(
    vault: State<'_, KeyringVault>,
    scope: String,
    key: String,
) -> Result<bool, DesktopHostError> {
    run_secret_has(vault.inner().clone(), scope, key).await
}

// =============================================================================
// Platform, Window, Dialog & Tray Commands
// =============================================================================

#[tauri::command]
pub fn get_platform_info(vault: State<'_, KeyringVault>) -> Result<PlatformInfo, DesktopHostError> {
    Ok(PlatformInfo {
        os: current_os_name().to_string(),
        keyring_fallback_active: vault.is_fallback_active(),
    })
}

#[tauri::command]
pub async fn set_window_theme_bg(app: AppHandle, theme: String) -> Result<(), DesktopHostError> {
    let (r, g, b) = theme_background_rgb(&theme);
    let appearance = theme_window_appearance(&theme);
    if let Some(win) = app.get_webview_window("main") {
        win.set_theme(Some(appearance)).map_err(|e| {
            DesktopHostError::internal(
                format!("设置窗口外观主题失败：{e}"),
                format!("Failed to set window appearance theme: {e}"),
            )
        })?;
        win.set_background_color(Some(Color(r, g, b, 255)))
            .map_err(|e| {
                DesktopHostError::internal(
                    format!("设置窗口背景色失败：{e}"),
                    format!("Failed to set window background color: {e}"),
                )
            })?;
    }
    Ok(())
}

#[tauri::command]
pub async fn open_logs_dir(app: AppHandle) -> Result<(), DesktopHostError> {
    let data_dir = app.path().app_data_dir().map_err(|e| {
        DesktopHostError::io(
            "无法解析应用私有数据目录",
            "Failed to resolve application private data directory",
            e,
        )
    })?;
    let logs = data_dir.join("logs");
    std::fs::create_dir_all(&logs).map_err(|e| {
        DesktopHostError::io("创建日志目录失败", "Failed to create logs directory", e)
    })?;
    let path_str = logs.to_string_lossy().to_string();
    app.opener().open_path(path_str, None::<&str>).map_err(|e| {
        DesktopHostError::io("打开日志目录失败", "Failed to open logs directory", e)
    })
}

fn dialog_path_to_string(p: FilePath) -> String {
    let fallback = p.to_string();
    p.into_path()
        .map(|pb| pb.to_string_lossy().into_owned())
        .unwrap_or(fallback)
}

#[tauri::command]
pub async fn pick_folder(app: AppHandle) -> Result<Option<String>, DesktopHostError> {
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<FilePath>>();
    app.dialog().file().pick_folder(move |picked| {
        let _ = tx.send(picked);
    });
    let picked = rx.await.map_err(|err| {
        DesktopHostError::internal(
            format!("目录选择对话框回调中断：{err}"),
            format!("Folder picker dialog callback interrupted: {err}"),
        )
    })?;
    Ok(picked.map(dialog_path_to_string))
}

#[tauri::command]
pub async fn pick_file(
    app: AppHandle,
    filters: Option<Vec<FileFilterArg>>,
) -> Result<Option<String>, DesktopHostError> {
    let mut builder = app.dialog().file();
    if let Some(list) = filters {
        for f in list {
            let ext_refs: Vec<&str> = f.extensions.iter().map(String::as_str).collect();
            builder = builder.add_filter(f.name, &ext_refs);
        }
    }
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<FilePath>>();
    builder.pick_file(move |picked| {
        let _ = tx.send(picked);
    });
    let picked = rx.await.map_err(|err| {
        DesktopHostError::internal(
            format!("文件选择对话框回调中断：{err}"),
            format!("File picker dialog callback interrupted: {err}"),
        )
    })?;
    Ok(picked.map(dialog_path_to_string))
}

#[tauri::command]
pub async fn save_file(
    app: AppHandle,
    default_name: Option<String>,
) -> Result<Option<String>, DesktopHostError> {
    let mut builder = app.dialog().file();
    if let Some(name) = default_name {
        builder = builder.set_file_name(name);
    }
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<FilePath>>();
    builder.save_file(move |picked| {
        let _ = tx.send(picked);
    });
    let picked = rx.await.map_err(|err| {
        DesktopHostError::internal(
            format!("保存文件对话框回调中断：{err}"),
            format!("Save file dialog callback interrupted: {err}"),
        )
    })?;
    Ok(picked.map(dialog_path_to_string))
}

#[tauri::command]
pub async fn update_tray_services(
    app: AppHandle,
    tray: State<'_, TrayState>,
    services: Vec<TrayServiceSummary>,
) -> Result<(), DesktopHostError> {
    tray.replace_services_and_update_tooltip(Some(&app), services);
    Ok(())
}

#[tauri::command]
pub fn set_close_behavior(
    tray: State<'_, TrayState>,
    minimize_to_tray: bool,
) -> Result<(), DesktopHostError> {
    tray.set_minimize_to_tray(minimize_to_tray);
    Ok(())
}

#[tauri::command]
pub fn set_app_locale(
    app: AppHandle,
    tray: State<'_, TrayState>,
    locale: String,
) -> Result<(), DesktopHostError> {
    let parsed = crate::menu::UiLocale::parse(&locale);
    let capture_state = app
        .try_state::<CaptureManager>()
        .map(|mgr| mgr.menu_state())
        .unwrap_or_default();
    crate::menu::apply_app_menu_with_capture(&app, parsed, capture_state).map_err(|e| {
        DesktopHostError::internal(
            format!("更新应用菜单语言失败：{e}"),
            format!("Failed to update application menu locale: {e}"),
        )
    })?;
    tray.set_locale(Some(&app), parsed).map_err(|e| {
        DesktopHostError::internal(
            format!("更新系统托盘语言失败：{e}"),
            format!("Failed to update system tray locale: {e}"),
        )
    })?;
    Ok(())
}

#[tauri::command]
pub fn app_quit(app: AppHandle) {
    crate::request_graceful_exit(app);
}

// =============================================================================
// HTTP/HTTPS Traffic Capture Proxy Commands
// =============================================================================

#[tauri::command]
pub fn capture_get_status(capture: State<'_, CaptureManager>) -> CaptureStatus {
    capture.get_status()
}

#[tauri::command]
pub async fn capture_start(
    capture: State<'_, CaptureManager>,
) -> Result<CaptureStatus, DesktopHostError> {
    capture.start().await
}

#[tauri::command]
pub async fn capture_stop(
    capture: State<'_, CaptureManager>,
) -> Result<CaptureStatus, DesktopHostError> {
    capture.stop().await
}

#[tauri::command]
pub fn capture_pause_recording(
    capture: State<'_, CaptureManager>,
    paused: bool,
) -> CaptureStatus {
    capture.set_recording_paused(paused)
}

#[tauri::command]
pub fn capture_get_settings(capture: State<'_, CaptureManager>) -> CaptureSettings {
    capture.get_settings()
}

#[tauri::command]
pub async fn capture_update_settings(
    capture: State<'_, CaptureManager>,
    settings: CaptureSettings,
) -> Result<CaptureStatus, DesktopHostError> {
    capture.update_settings(settings).await
}

#[tauri::command]
pub async fn capture_set_system_proxy(
    capture: State<'_, CaptureManager>,
    enabled: bool,
) -> Result<CaptureStatus, DesktopHostError> {
    capture.set_system_proxy(enabled).await
}

#[tauri::command]
pub async fn capture_detect_upstream_proxy(
    capture: State<'_, CaptureManager>,
) -> Result<Option<String>, DesktopHostError> {
    capture.detect_upstream_proxy().await
}

#[tauri::command]
pub async fn capture_probe_upstream_proxy(
    capture: State<'_, CaptureManager>,
    proxy_url: Option<String>,
) -> Result<UpstreamProxyProbeResult, DesktopHostError> {
    Ok(capture.probe_upstream_proxy(proxy_url).await)
}

#[tauri::command]
pub fn capture_check_stale_proxy_snapshot(
    capture: State<'_, CaptureManager>,
) -> Option<SysProxySnapshot> {
    capture.check_stale_proxy_snapshot()
}

#[tauri::command]
pub async fn capture_restore_stale_proxy(
    capture: State<'_, CaptureManager>,
) -> Result<CaptureStatus, DesktopHostError> {
    capture.restore_stale_proxy().await
}

#[tauri::command]
pub async fn capture_dismiss_stale_proxy(
    capture: State<'_, CaptureManager>,
) -> Result<CaptureStatus, DesktopHostError> {
    capture.dismiss_stale_proxy().await
}

#[tauri::command]
pub async fn capture_get_ca_info(
    capture: State<'_, CaptureManager>,
) -> Result<CaInfo, DesktopHostError> {
    let cap = capture.inner().clone();
    tokio::task::spawn_blocking(move || cap.get_ca_info())
        .await
        .map_err(|err| {
            DesktopHostError::internal(
                format!("读取 CA 信息线程异常：{err}"),
                format!("CA info task panicked: {err}"),
            )
        })?
}

#[tauri::command]
pub async fn capture_check_ca_trust(capture: State<'_, CaptureManager>) -> Result<CaTrustState, DesktopHostError> {
    let cap = capture.inner().clone();
    tokio::task::spawn_blocking(move || cap.check_ca_trust())
        .await
        .map_err(|err| {
            DesktopHostError::internal(
                format!("检查 CA 信任状态线程异常：{err}"),
                format!("CA trust check task panicked: {err}"),
            )
        })
}

#[tauri::command]
pub async fn capture_regenerate_ca(
    capture: State<'_, CaptureManager>,
) -> Result<CaInfo, DesktopHostError> {
    let cap = capture.inner().clone();
    tokio::task::spawn_blocking(move || cap.regenerate_ca())
        .await
        .map_err(|err| {
            DesktopHostError::internal(
                format!("重新生成 CA 线程异常：{err}"),
                format!("CA regenerate task panicked: {err}"),
            )
        })?
}

#[tauri::command]
pub async fn capture_export_ca(
    capture: State<'_, CaptureManager>,
    dest_path: String,
) -> Result<CaInfo, DesktopHostError> {
    let cap = capture.inner().clone();
    tokio::task::spawn_blocking(move || cap.export_ca(Path::new(&dest_path)))
        .await
        .map_err(|err| {
            DesktopHostError::internal(
                format!("导出 CA 证书线程异常：{err}"),
                format!("CA export task panicked: {err}"),
            )
        })?
}

#[tauri::command]
pub async fn capture_add_domain_rule(
    capture: State<'_, CaptureManager>,
    list_kind: String,
    pattern: String,
) -> Result<CaptureSettings, DesktopHostError> {
    capture.add_domain_rule(&list_kind, &pattern).await
}

#[tauri::command]
pub async fn capture_remove_domain_rule(
    capture: State<'_, CaptureManager>,
    list_kind: String,
    pattern: String,
) -> Result<CaptureSettings, DesktopHostError> {
    capture.remove_domain_rule(&list_kind, &pattern).await
}

#[tauri::command]
pub async fn capture_list_breakpoints(
    capture: State<'_, CaptureManager>,
) -> Result<Vec<CaptureBreakpointRule>, DesktopHostError> {
    capture.list_breakpoints().await
}

#[tauri::command]
pub async fn capture_save_breakpoint(
    capture: State<'_, CaptureManager>,
    rule: CaptureBreakpointRule,
) -> Result<Vec<CaptureBreakpointRule>, DesktopHostError> {
    capture.save_breakpoint(rule).await
}

#[tauri::command]
pub async fn capture_delete_breakpoint(
    capture: State<'_, CaptureManager>,
    id: String,
) -> Result<Vec<CaptureBreakpointRule>, DesktopHostError> {
    capture.delete_breakpoint(&id).await
}

#[tauri::command]
pub fn capture_set_breakpoints_enabled(
    capture: State<'_, CaptureManager>,
    enabled: bool,
) -> CaptureStatus {
    capture.set_breakpoints_enabled(enabled)
}

#[tauri::command]
pub async fn capture_set_intercept_modes(
    capture: State<'_, CaptureManager>,
    intercept_request: bool,
    intercept_response: bool,
    scope: Option<BreakpointScope>,
) -> Result<CaptureStatus, DesktopHostError> {
    capture
        .set_intercept_modes(intercept_request, intercept_response, scope)
        .await
}

#[tauri::command]
pub fn capture_list_pending_intercepts(
    capture: State<'_, CaptureManager>,
) -> Vec<PendingIntercept> {
    capture.list_pending_intercepts()
}

#[tauri::command]
pub fn capture_resolve_intercept(
    capture: State<'_, CaptureManager>,
    intercept_id: String,
    resolution: InterceptResolution,
) -> Result<usize, DesktopHostError> {
    capture.resolve_intercept(&intercept_id, resolution)
}

#[tauri::command]
pub fn capture_resume_all_intercepts(capture: State<'_, CaptureManager>) -> usize {
    capture.resume_all_intercepts()
}

#[tauri::command]
pub async fn capture_list_entries(
    capture: State<'_, CaptureManager>,
    filter: CaptureListFilter,
) -> Result<Vec<CaptureEntrySummary>, DesktopHostError> {
    capture.list_entries(filter).await
}

#[tauri::command]
pub async fn capture_get_entry_detail(
    capture: State<'_, CaptureManager>,
    id: String,
) -> Result<Option<CaptureEntryDetail>, DesktopHostError> {
    capture.get_entry_detail(&id).await
}

#[tauri::command]
pub async fn capture_delete_entries(
    capture: State<'_, CaptureManager>,
    ids: Vec<String>,
) -> Result<u64, DesktopHostError> {
    capture.delete_entries(ids).await
}

#[tauri::command]
pub async fn capture_delete_entries_by_host(
    capture: State<'_, CaptureManager>,
    host: String,
) -> Result<u64, DesktopHostError> {
    capture.delete_entries_by_host(&host).await
}

#[tauri::command]
pub async fn capture_delete_entries_by_app(
    capture: State<'_, CaptureManager>,
    app_id: String,
) -> Result<u64, DesktopHostError> {
    capture.delete_entries_by_app(&app_id).await
}

#[tauri::command]
pub async fn capture_clear_entries(
    capture: State<'_, CaptureManager>,
) -> Result<u64, DesktopHostError> {
    capture.clear_entries().await
}

#[tauri::command]
pub async fn capture_undo_entries(
    capture: State<'_, CaptureManager>,
) -> Result<CaptureUndoResult, DesktopHostError> {
    capture.undo_entries().await
}

#[tauri::command]
pub async fn capture_redo_entries(
    capture: State<'_, CaptureManager>,
) -> Result<CaptureUndoResult, DesktopHostError> {
    capture.redo_entries().await
}

#[tauri::command]
pub async fn capture_replay_entry(
    capture: State<'_, CaptureManager>,
    entry_id: String,
    skip_breakpoints: bool,
) -> Result<CaptureEntryDetail, DesktopHostError> {
    capture.replay_entry(&entry_id, skip_breakpoints).await
}

#[tauri::command]
pub async fn capture_replay_advanced(
    capture: State<'_, CaptureManager>,
    req: ReplayAdvancedRequest,
) -> Result<ReplayAdvancedReport, DesktopHostError> {
    capture.replay_advanced(req).await
}

#[tauri::command]
pub async fn capture_export_har(
    capture: State<'_, CaptureManager>,
    ids: Option<Vec<String>>,
    filter: Option<CaptureListFilter>,
    redact_sensitive: bool,
) -> Result<String, DesktopHostError> {
    capture.export_har(ids, filter, redact_sensitive).await
}

#[tauri::command]
pub async fn capture_import_har(
    capture: State<'_, CaptureManager>,
    har_json: String,
) -> Result<Vec<CaptureEntrySummary>, DesktopHostError> {
    capture.import_har(&har_json).await
}

#[tauri::command]
pub async fn capture_launch_browser(
    capture: State<'_, CaptureManager>,
) -> Result<String, DesktopHostError> {
    capture.launch_capture_browser().await
}

#[tauri::command]
pub async fn capture_launch_terminal(
    capture: State<'_, CaptureManager>,
) -> Result<String, DesktopHostError> {
    capture.launch_capture_terminal().await
}

#[tauri::command]
pub async fn capture_list_rewrite_rules(
    capture: State<'_, CaptureManager>,
) -> Result<Vec<crate::capture::types::CaptureRewriteRule>, DesktopHostError> {
    Ok(capture.list_rewrite_rules())
}

#[tauri::command]
pub async fn capture_save_rewrite_rule(
    capture: State<'_, CaptureManager>,
    rule: crate::capture::types::CaptureRewriteRule,
) -> Result<Vec<crate::capture::types::CaptureRewriteRule>, DesktopHostError> {
    capture.save_rewrite_rule(rule).await
}

#[tauri::command]
pub async fn capture_delete_rewrite_rule(
    capture: State<'_, CaptureManager>,
    id: String,
) -> Result<Vec<crate::capture::types::CaptureRewriteRule>, DesktopHostError> {
    capture.delete_rewrite_rule(&id).await
}

#[tauri::command]
pub async fn capture_get_lan_info(
    capture: State<'_, CaptureManager>,
) -> Result<crate::capture::types::CaptureLanInfo, DesktopHostError> {
    let cap = capture.inner().clone();
    tokio::task::spawn_blocking(move || cap.get_lan_info())
        .await
        .map_err(|err| {
            DesktopHostError::internal(
                format!("获取局域网信息线程异常：{err}"),
                format!("LAN info task panicked: {err}"),
            )
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn theme_colors_match_master_spec() {
        assert_eq!(theme_background_rgb("light"), (248, 250, 252)); // #f8fafc
        assert_eq!(theme_background_rgb("dark"), (23, 24, 27)); // #17181b
        assert_eq!(theme_window_appearance("dark"), Theme::Dark);
        assert_eq!(theme_window_appearance("light"), Theme::Light);
    }

    #[test]
    fn parse_export_format_accepts_canonical_and_short_names() {
        assert_eq!(
            parse_export_format("native_json").expect("native_json"),
            ExportFormatKind::NativeJson
        );
        assert_eq!(
            parse_export_format("postman").expect("postman"),
            ExportFormatKind::PostmanCollection
        );
        assert_eq!(
            parse_export_format("openapi_json").expect("openapi_json"),
            ExportFormatKind::OpenApiJson
        );
        assert_eq!(
            parse_export_format("openapi-yaml").expect("openapi-yaml"),
            ExportFormatKind::OpenApiYaml
        );
        assert_eq!(
            parse_export_format("proto").expect("proto"),
            ExportFormatKind::Proto
        );
        assert_eq!(
            parse_export_format("CURL").expect("CURL"),
            ExportFormatKind::Curl
        );

        let err = parse_export_format("unknown_fmt").expect_err("unknown format must fail");
        assert_eq!(err.code, "desktop.invalid_input");
    }

    #[test]
    fn command_request_dtos_deserialize_cleanly() {
        let log_q: RequestLogQuery = serde_json::from_value(json!({
            "workspace_id": "ws-1",
            "protocol": "http",
            "limit": 25
        }))
        .expect("deserialize RequestLogQuery");
        assert_eq!(log_q.workspace_id, "ws-1");
        assert_eq!(log_q.filter.protocol.as_deref(), Some("http"));
        assert_eq!(log_q.filter.limit, Some(25));

        let grpc_cmd: DebugGrpcCommandRequest = serde_json::from_value(json!({
            "workspace_id": "ws-grpc",
            "endpoint": "http://127.0.0.1:18080",
            "service": "demo.Greeter",
            "method_name": "SayHello",
            "request_messages": [{"name": "SimMock"}]
        }))
        .expect("deserialize DebugGrpcCommandRequest");
        assert_eq!(grpc_cmd.workspace_id.as_deref(), Some("ws-grpc"));
        assert_eq!(grpc_cmd.request.service, "demo.Greeter");
        assert_eq!(grpc_cmd.request.method_name, "SayHello");
    }

    #[test]
    fn resolve_optional_workspace_id_falls_back_when_top_level_is_blank() {
        assert_eq!(
            resolve_optional_workspace_id(
                Some("   \t ".to_string()),
                Some(" ws-nested ".to_string()),
            ),
            Some("ws-nested".to_string())
        );
        assert_eq!(
            resolve_optional_workspace_id(
                Some(" ws-top ".to_string()),
                Some("ws-nested".to_string()),
            ),
            Some("ws-top".to_string())
        );
        assert_eq!(
            resolve_optional_workspace_id(Some("  ".to_string()), Some("".to_string())),
            None
        );
        assert_eq!(
            resolve_optional_workspace_id(None, Some("ws-only".to_string())),
            Some("ws-only".to_string())
        );
    }

    #[test]
    fn collect_template_function_catalog_returns_all_74_unique_entries() {
        let catalog = collect_template_function_catalog();
        assert_eq!(catalog.len(), 74);

        let mut names = std::collections::HashSet::new();
        for item in &catalog {
            assert!(
                names.insert(item.name.as_str()),
                "duplicate template catalog entry: {}",
                item.name
            );
            assert!(
                !item.description.trim().is_empty(),
                "missing Chinese description for {}",
                item.name
            );
            assert!(
                !item.description_en.trim().is_empty(),
                "missing English description for {}",
                item.name
            );
            assert!(
                item.example.starts_with("${") && item.example.ends_with('}'),
                "invalid example format for {}: {}",
                item.name,
                item.example
            );
        }

        assert!(names.contains("uuid"));
        assert!(names.contains("random_int"));
        assert!(names.contains("faker.id_card_cn"));
        assert!(names.contains("faker.name"));

        let by_name: std::collections::HashMap<&str, &TemplateFunctionMeta> =
            catalog.iter().map(|i| (i.name.as_str(), i)).collect();
        assert_eq!(
            by_name["random_int"].default_args.as_deref(),
            Some("1, 100")
        );
        assert_eq!(
            by_name["random_float"].default_args.as_deref(),
            Some("0, 1")
        );
        assert!(by_name["faker.id_card_cn"].cn_only);
        assert!(!by_name["faker.name"].cn_only);
        assert!(!by_name["random_int"].cn_only);
    }
}

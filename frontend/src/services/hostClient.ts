import {
  LOAD_REPORT_FORMAT,
  PROJECT_FORMAT,
  type ApiSpec,
  type AssetManifestEntry,
  type ExampleStub,
  type ImportFormat,
  type ImportReport,
  type JsonValue,
  type LoadReportEnvelope,
  type SimMockProjectEnvelope,
  type SyncItemDiff,
  type SyncPlan,
} from '../types/contracts.ts'
import {
  DEFAULT_WORKSPACE_DIR_NAME,
  getDirectParentDir,
  normalizePathForCompare,
  resolveWorkspaceDataDirPreview,
} from '../utils/workspacePath.ts'
import { classifyCaptureResourceType } from '../utils/captureHelpers.ts'
import {
  EVENT_CAPTURE_ENTRY_BATCH,
  EVENT_CAPTURE_INTERCEPT_PENDING,
  EVENT_CAPTURE_STATUS_CHANGED,
  EVENT_MENU_ACTION,
  EVENT_MOCK_TRAFFIC,
  EVENT_WORKSPACE_CHANGED,
  type CaInfo,
  type CaTrustState,
  type BreakpointScope,
  type CaptureBreakpointRule,
  type CaptureEntryDetail,
  type CaptureEntrySummary,
  type CaptureLanInfo,
  type CaptureListFilter,
  type CaptureRewriteRule,
  type CaptureSettings,
  type CaptureStatus,
  type CaptureUndoActionKind,
  type CaptureUndoMeta,
  type CaptureUndoResult,
  type InterceptPendingEvent,
  type InterceptResolution,
  type MenuActionEvent,
  type PendingIntercept,
  type ReplayAdvancedReport,
  type ReplayAdvancedRequest,
  type SysProxySnapshot,
  type UpstreamProxyProbeResult,
  type ActiveLoadRunSummary,
  type BankOperationExecuteRequest,
  type BankOperationResult,
  type CsvAssetPreview,
  type DataSourceHealthReport,
  type DebugGraphQlRequest,
  type DebugGraphQlResult,
  type DebugGrpcCommandRequest,
  type DebugGrpcResult,
  type DebugHistoryQuery,
  type DebugHistoryRecord,
  type DebugHttpRequest,
  type DebugHttpResult,
  type DebugSseRequest,
  type DebugWsConnectRequest,
  type DebugWsConnectResponse,
  type DebugWsLiveEvent,
  type DebugWsRequest,
  type DebugWsSendRequest,
  type DesktopHostError,
  type ExampleVersionRecord,
  type ExampleVersionSummary,
  type ExportFormatInput,
  type ExtractedVarApplyItem,
  type ExtractedVarOutcome,
  type FileFilterArg,
  type ImportOptions,
  type LoadReportComparison,
  type LoadReportSummaryRow,
  type LoadStartReceipt,
  type LoadStartRequest,
  type LoadStreamEvent,
  type MetricDelta,
  type MockServerStatus,
  type PlatformInfo,
  type PlatformOs,
  type ProtoInspectResult,
  type RequestLogQuery,
  type RequestLogRecord,
  type SavedRequestSpec,
  type ScenarioExecuteRequest,
  type ScenarioExecutionBundle,
  type SchemaDiffEntry,
  type SchemaDiffRequest,
  type SchemaDiffResult,
  type SearchIndexEntry,
  type SseReceivedEvent,
  type SseStreamResult,
  type SyncPushOutcome,
  type SyncResolutionRequest,
  type TemplateFunctionMeta,
  type TemplatePreviewRequest,
  type TemplatePreviewResult,
  type TemplatizeRequest,
  type TemplatizeResult,
  type TrayServiceSummary,
  type UnlistenFn,
  type WorkspaceFolderInspection,
  type WorkspaceRecord,
  type WorkspaceReloadNotification,
  type WorkspaceSnapshot,
  type WorkspaceSummary,
  type WorkspaceTrafficNotification,
  type WsFrameMessage,
  type WsSessionResult,
} from '../types/host.ts'

// =============================================================================
// Canonical IPC Command Registry (117 canonical commands in Rust)
// =============================================================================

export const HOST_IPC_COMMANDS = {
  // Workspace Management (17)
  workspaceList: 'workspace_list',
  workspaceOpen: 'workspace_open',
  workspaceCreate: 'workspace_create',
  workspaceInspectFolder: 'workspace_inspect_folder',
  workspaceSave: 'workspace_save',
  workspaceSaveRequests: 'workspace_save_requests',
  workspaceClose: 'workspace_close',
  workspaceRemove: 'workspace_remove',
  workspaceOpenInFileManager: 'workspace_open_in_file_manager',
  workspaceGetSnapshot: 'workspace_get_snapshot',
  workspaceSetActiveEnv: 'workspace_set_active_env',
  workspaceSetPortOverride: 'workspace_set_port_override',
  workspaceSearch: 'workspace_search',
  workspaceExportBundle: 'workspace_export_bundle',
  workspaceImportContent: 'workspace_import_content',
  workspacePreviewCsvAsset: 'workspace_preview_csv_asset',
  workspaceSaveCsvAsset: 'workspace_save_csv_asset',
  // Mock Server & Example Snapshots (8)
  mockStart: 'mock_start',
  mockStop: 'mock_stop',
  mockStatusList: 'mock_status_list',
  mockLogsQuery: 'mock_logs_query',
  mockLogsClear: 'mock_logs_clear',
  exampleVersionsList: 'example_versions_list',
  exampleVersionSnapshot: 'example_version_snapshot',
  exampleVersionRollback: 'example_version_rollback',
  // Multi-Protocol Debug & Helpers (19)
  debugExecuteHttp: 'debug_execute_http',
  debugCancelRequest: 'debug_cancel_request',
  debugHistoryList: 'debug_history_list',
  debugHistoryDelete: 'debug_history_delete',
  debugHistoryClear: 'debug_history_clear',
  debugHistoryClearReturning: 'debug_history_clear_returning',
  debugHistoryRestore: 'debug_history_restore',
  debugHistoryDeleteBatch: 'debug_history_delete_batch',
  debugSaveResponseFile: 'debug_save_response_file',
  debugApplyExtractedVars: 'debug_apply_extracted_vars',
  debugExecuteGraphQl: 'debug_execute_graphql',
  debugExecuteSse: 'debug_execute_sse',
  debugExecuteWs: 'debug_execute_ws',
  debugWsConnect: 'debug_ws_connect',
  debugWsSend: 'debug_ws_send',
  debugWsDisconnect: 'debug_ws_disconnect',
  debugExecuteGrpc: 'debug_execute_grpc',
  protoInspect: 'proto_inspect',
  templateListFunctions: 'template_list_functions',
  templatePreview: 'template_preview',
  matcherTemplatize: 'matcher_templatize',
  matcherSchemaDiff: 'matcher_schema_diff',
  // Data Bank & Scenario (3)
  bankTestDatasource: 'bank_test_datasource',
  bankExecuteOperation: 'bank_execute_operation',
  scenarioExecute: 'scenario_execute',
  // Isolated Load Testing & Reports (7)
  loadStart: 'load_start',
  loadStop: 'load_stop',
  loadActiveRuns: 'load_active_runs',
  loadReportsList: 'load_reports_list',
  loadReportGet: 'load_report_get',
  loadReportDelete: 'load_report_delete',
  loadReportsCompare: 'load_reports_compare',
  // Dual-Track Three-Way Sync (4)
  syncComputePlan: 'sync_compute_plan',
  syncPull: 'sync_pull',
  syncPush: 'sync_push',
  syncCommitResolution: 'sync_commit_resolution',
  // Credentials (4 canonical)
  secretSet: 'secret_set',
  secretDelete: 'secret_delete',
  secretListKeys: 'secret_list_keys',
  secretHas: 'secret_has',
  // Platform, Window, Dialog & Tray (10)
  getPlatformInfo: 'get_platform_info',
  setWindowThemeBg: 'set_window_theme_bg',
  openLogsDir: 'open_logs_dir',
  pickFolder: 'pick_folder',
  pickFile: 'pick_file',
  saveFile: 'save_file',
  updateTrayServices: 'update_tray_services',
  setCloseBehavior: 'set_close_behavior',
  setAppLocale: 'set_app_locale',
  appQuit: 'app_quit',
  // HTTP/HTTPS Traffic Capture Proxy (29)
  captureGetStatus: 'capture_get_status',
  captureStart: 'capture_start',
  captureStop: 'capture_stop',
  capturePauseRecording: 'capture_pause_recording',
  captureGetSettings: 'capture_get_settings',
  captureUpdateSettings: 'capture_update_settings',
  captureSetSystemProxy: 'capture_set_system_proxy',
  captureDetectUpstreamProxy: 'capture_detect_upstream_proxy',
  captureProbeUpstreamProxy: 'capture_probe_upstream_proxy',
  captureCheckStaleProxySnapshot: 'capture_check_stale_proxy_snapshot',
  captureRestoreStaleProxy: 'capture_restore_stale_proxy',
  captureDismissStaleProxy: 'capture_dismiss_stale_proxy',
  captureGetCaInfo: 'capture_get_ca_info',
  captureCheckCaTrust: 'capture_check_ca_trust',
  captureRegenerateCa: 'capture_regenerate_ca',
  captureExportCa: 'capture_export_ca',
  captureAddDomainRule: 'capture_add_domain_rule',
  captureRemoveDomainRule: 'capture_remove_domain_rule',
  captureListBreakpoints: 'capture_list_breakpoints',
  captureSaveBreakpoint: 'capture_save_breakpoint',
  captureDeleteBreakpoint: 'capture_delete_breakpoint',
  captureSetBreakpointsEnabled: 'capture_set_breakpoints_enabled',
  captureSetInterceptModes: 'capture_set_intercept_modes',
  captureListPendingIntercepts: 'capture_list_pending_intercepts',
  captureResolveIntercept: 'capture_resolve_intercept',
  captureResumeAllIntercepts: 'capture_resume_all_intercepts',
  captureListEntries: 'capture_list_entries',
  captureGetEntryDetail: 'capture_get_entry_detail',
  captureDeleteEntries: 'capture_delete_entries',
  captureDeleteEntriesByHost: 'capture_delete_entries_by_host',
  captureDeleteEntriesByApp: 'capture_delete_entries_by_app',
  captureClearEntries: 'capture_clear_entries',
  captureUndoEntries: 'capture_undo_entries',
  captureRedoEntries: 'capture_redo_entries',
  captureReplayEntry: 'capture_replay_entry',
  captureReplayAdvanced: 'capture_replay_advanced',
  captureExportHar: 'capture_export_har',
  captureImportHar: 'capture_import_har',
  captureLaunchBrowser: 'capture_launch_browser',
  captureLaunchTerminal: 'capture_launch_terminal',
  captureListRewriteRules: 'capture_list_rewrite_rules',
  captureSaveRewriteRule: 'capture_save_rewrite_rule',
  captureDeleteRewriteRule: 'capture_delete_rewrite_rule',
  captureGetLanInfo: 'capture_get_lan_info',
} as const

export interface HostChannelHandle<T> {
  onmessage: ((event: T) => void) | null
}

export interface HostTransport {
  invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>
  createChannel?<T>(onmessage: (event: T) => void): Promise<unknown> | unknown
  listen?<T>(eventName: string, handler: (payload: T) => void): Promise<UnlistenFn>
}

export function isTauriRuntime(): boolean {
  const g = globalThis as {
    window?: unknown
    isTauri?: unknown
    __TAURI_INTERNALS__?: unknown
  }
  return (
    typeof g.window !== 'undefined' &&
    (Boolean(g.isTauri) || typeof g.__TAURI_INTERNALS__ !== 'undefined')
  )
}

function createTauriTransport(): HostTransport {
  return {
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      const mod = await import('@tauri-apps/api/core')
      return mod.invoke<T>(cmd, args)
    },
    async createChannel<T>(onmessage: (event: T) => void): Promise<unknown> {
      const mod = await import('@tauri-apps/api/core')
      return new mod.Channel<T>(onmessage)
    },
    async listen<T>(eventName: string, handler: (payload: T) => void): Promise<UnlistenFn> {
      const mod = await import('@tauri-apps/api/event')
      return mod.listen<T>(eventName, (event) => {
        handler(event.payload)
      })
    },
  }
}

// =============================================================================
// Browser Preview In-Memory Demo Transport (Zero Secret Storage in Web Storage)
// =============================================================================

function cloneDeep<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function nowUtcIso(): string {
  return new Date().toISOString()
}

function hostError(
  code: string,
  message_zh: string,
  message_en: string,
  details?: string,
): DesktopHostError {
  return details ? { code, message_zh, message_en, details } : { code, message_zh, message_en }
}

function detectPlatformOs(): PlatformOs {
  const nav = typeof navigator !== 'undefined' ? navigator.userAgent.toLowerCase() : ''
  if (nav.includes('mac')) return 'macos'
  if (nav.includes('win')) return 'windows'
  const proc = (globalThis as { process?: { platform?: string } }).process
  if (proc?.platform === 'darwin') return 'macos'
  if (proc?.platform === 'win32') return 'windows'
  return 'linux'
}

function canonicalApiKey(api: Pick<ApiSpec, 'method' | 'path'>): string {
  return `${api.method.toUpperCase()}:${api.path}`
}

const DEMO_USERS_CSV =
  'user_id,email,tier\n1001,alice@example.com,gold\n1002,bob@example.com,silver\n1003,carol@example.com,bronze\n'

const MAX_DEMO_CSV_PREVIEW_BYTES = 256 * 1024
const MAX_DEMO_CSV_ASSET_BYTES = 5 * 1024 * 1024

function buildDemoProtoSource(): string {
  return [
    'syntax = "proto3";',
    'package demo;',
    '',
    'service Greeter {',
    '  rpc SayHello (HelloRequest) returns (HelloReply);',
    '  rpc StreamGreetings (HelloRequest) returns (stream HelloReply);',
    '}',
    '',
    'message HelloRequest {',
    '  string name = 1;',
    '}',
    '',
    'message HelloReply {',
    '  string message = 1;',
    '}',
  ].join('\n')
}

function buildDemoProject(): SimMockProjectEnvelope {
  const exportedAt = nowUtcIso()
  return {
    format: PROJECT_FORMAT,
    exported_at: exportedAt,
    project: {
      code: 'demo-commerce',
      name: 'SimMock Demo Commerce',
      description: 'In-memory browser preview workspace covering HTTP, GraphQL, SSE, WebSocket, and gRPC.',
      faker_locale: 'zh_CN',
      base_path: '',
      default_port: 9000,
      global_headers: {
        'X-Powered-By': 'SimMock',
      },
      upstream_proxy: null,
    },
    directories: ['orders', 'graphql', 'realtime', 'grpc'],
    environments: [
      {
        slug: 'local-mock',
        name: 'Local Mock',
        scope: 'local',
        is_default: true,
        variables: [
          {
            key: 'BASE_URL',
            default_value: 'http://127.0.0.1:9000',
            is_secret: false,
            description: 'Local multi-protocol mock base URL',
          },
          {
            key: 'API_TOKEN',
            default_value: null,
            is_secret: true,
            description: 'Stored strictly in OS keyring / memory vault',
          },
        ],
      },
      {
        slug: 'staging',
        name: 'Staging (Server)',
        scope: 'server',
        is_default: false,
        variables: [
          {
            key: 'BASE_URL',
            default_value: 'https://staging.simmock.internal',
            is_secret: false,
            description: 'Shared team staging environment',
          },
        ],
      },
    ],
    apis: [
      {
        protocol: 'http',
        directory_path: 'orders',
        method: 'GET',
        path: '/api/orders',
        match_type: 'exact',
        priority: 10,
        name: 'List Orders',
        description: 'Returns paginated mock orders',
        sort_order: 1,
        pre_steps: [],
        post_steps: [],
        grpc: null,
        assertions: [
          {
            target: 'status',
            operator: 'equalTo',
            expected: 200,
          },
        ],
        examples: [
          {
            name: 'Default Orders',
            match_headers: {},
            match_query: {},
            match_body: {},
            match_mode: 'all',
            match_path_params: {},
            pre_steps: [],
            status_code: 200,
            response_headers: { 'content-type': 'application/json' },
            response_body: JSON.stringify(
              {
                code: 0,
                items: [
                  {
                    id: 'ORD-1001',
                    customer: '${faker.name()}',
                    amount: 199.5,
                    status: 'PAID',
                  },
                ],
              },
              null,
              2,
            ),
            response_format: 'json',
            response_delay: 12,
            delay_strategy: 'fixed',
            delay_min: 0,
            delay_max: 0,
            asset_delivery: 'inline',
            is_recorded: false,
            sort_order: 1,
            is_default: true,
            sse_events: null,
            ws_rules: null,
          },
        ],
      },
      {
        protocol: 'graphql',
        directory_path: 'graphql',
        method: 'POST',
        path: '/graphql',
        match_type: 'exact',
        priority: 10,
        name: 'Order GraphQL Query',
        description: 'GraphQL query endpoint for order lookup',
        sort_order: 2,
        pre_steps: [],
        post_steps: [],
        grpc: null,
        assertions: [],
        examples: [
          {
            name: 'GetOrderById',
            match_headers: {},
            match_query: {},
            match_body: {},
            match_mode: 'all',
            match_path_params: {},
            pre_steps: [],
            status_code: 200,
            response_headers: { 'content-type': 'application/json' },
            response_body: JSON.stringify(
              { data: { order: { id: 'ORD-1001', total: 199.5 } } },
              null,
              2,
            ),
            response_format: 'json',
            response_delay: 8,
            delay_strategy: 'fixed',
            delay_min: 0,
            delay_max: 0,
            asset_delivery: 'inline',
            is_recorded: false,
            sort_order: 1,
            is_default: true,
            sse_events: null,
            ws_rules: null,
          },
        ],
      },
      {
        protocol: 'sse',
        directory_path: 'realtime',
        method: 'GET',
        path: '/events/orders',
        match_type: 'exact',
        priority: 10,
        name: 'Order Status Stream',
        description: 'Server-Sent Events stream for order updates',
        sort_order: 3,
        pre_steps: [],
        post_steps: [],
        grpc: null,
        assertions: [],
        examples: [
          {
            name: 'Order Progress Events',
            match_headers: {},
            match_query: {},
            match_body: {},
            match_mode: 'all',
            match_path_params: {},
            pre_steps: [],
            status_code: 200,
            response_headers: { 'content-type': 'text/event-stream' },
            response_body: '',
            response_format: 'text',
            response_delay: 0,
            delay_strategy: 'fixed',
            delay_min: 0,
            delay_max: 0,
            asset_delivery: 'inline',
            is_recorded: false,
            sort_order: 1,
            is_default: true,
            sse_events: [
              { event: 'order.created', id: '1', delay_ms: 10, data: '{"order_id":"ORD-1001"}' },
              { event: 'order.paid', id: '2', delay_ms: 10, data: '{"order_id":"ORD-1001","paid":true}' },
            ],
            ws_rules: null,
          },
        ],
      },
      {
        protocol: 'websocket',
        directory_path: 'realtime',
        method: 'GET',
        path: '/ws/notifications',
        match_type: 'exact',
        priority: 10,
        name: 'Notification Socket',
        description: 'Bidirectional WebSocket notification stream',
        sort_order: 4,
        pre_steps: [],
        post_steps: [],
        grpc: null,
        assertions: [],
        examples: [
          {
            name: 'Echo Ping/Pong',
            match_headers: {},
            match_query: {},
            match_body: {},
            match_mode: 'all',
            match_path_params: {},
            pre_steps: [],
            status_code: 101,
            response_headers: {},
            response_body: '',
            response_format: 'text',
            response_delay: 0,
            delay_strategy: 'fixed',
            delay_min: 0,
            delay_max: 0,
            asset_delivery: 'inline',
            is_recorded: false,
            sort_order: 1,
            is_default: true,
            sse_events: null,
            ws_rules: {
              on_connect: [{ frame_type: 'text', payload: '{"event":"connected"}' }],
              on_message: [
                {
                  match_operator: 'contains',
                  match_value: 'ping',
                  reply_delay_ms: 5,
                  replies: [{ frame_type: 'text', payload: '{"event":"pong"}' }],
                },
              ],
              interval_push: null,
            },
          },
        ],
      },
      {
        protocol: 'grpc',
        directory_path: 'grpc',
        method: 'POST',
        path: '/demo.Greeter/SayHello',
        match_type: 'exact',
        priority: 10,
        name: 'Greeter SayHello',
        description: 'Unary gRPC greeting service',
        sort_order: 5,
        pre_steps: [],
        post_steps: [],
        grpc: {
          proto_asset_key: 'protos/greeter.proto',
          service: 'demo.Greeter',
          method_name: 'SayHello',
          call_type: 'unary',
          use_reflection: false,
        },
        assertions: [],
        examples: [
          {
            name: 'Unary Greeting',
            match_headers: {},
            match_query: {},
            match_body: {},
            match_mode: 'all',
            match_path_params: {},
            pre_steps: [],
            status_code: 200,
            response_headers: { 'content-type': 'application/grpc' },
            response_body: JSON.stringify({ message: 'Hello from SimMock gRPC!' }, null, 2),
            response_format: 'json',
            response_delay: 5,
            delay_strategy: 'fixed',
            delay_min: 0,
            delay_max: 0,
            asset_delivery: 'inline',
            is_recorded: false,
            sort_order: 1,
            is_default: true,
            sse_events: null,
            ws_rules: null,
          },
        ],
      },
    ],
    bank: {
      datasources: [
        {
          key: 'local_sqlite',
          name: 'Demo SQLite',
          scope: 'local',
          managed_by_server: false,
          db_type: 'sqlite',
          host: 'demo.db',
          port: null,
          database_name: 'demo',
          username: '',
          secret_ref: null,
          is_enabled: true,
        },
      ],
      variables: [
        {
          key: 'default_currency',
          name: 'Default Currency',
          scope: 'global',
          api_key: null,
          value: 'CNY',
          is_secret: false,
          source: 'manual',
        },
      ],
      operations: [
        {
          key: 'count_orders',
          name: 'Count Orders',
          op_type: 'db_query',
          datasource_key: 'local_sqlite',
          sql_text: 'SELECT 42 AS order_count',
          redis_command: null,
          redis_args: null,
          timeout_ms: 3000,
          max_rows: 100,
          is_write: false,
          capture_rules: [{ var: 'order_count', path: '$.rows[0].order_count' }],
        },
      ],
    },
    scenarios: [
      {
        id: 'order-smoke',
        name: 'Order Smoke Scenario',
        description: 'Verify order list and status assertion',
        variables: {},
        setup_steps: [],
        main_steps: [
          {
            id: 'step-list-orders',
            kind: 'api_call',
            api_key: 'GET:/api/orders',
            operation_key: null,
            override_body: null,
            var_name: null,
            value: null,
            delay_ms: null,
            extract: [],
            assertions: [{ target: 'status', operator: 'equalTo', expected: 200 }],
          },
        ],
        teardown_steps: [],
      },
    ],
    load_plans: [
      {
        id: 'order-baseline',
        name: 'Order List Baseline',
        scenario_id: 'order-smoke',
        target_env_slug: 'local-mock',
        profile: {
          mode: 'fixed_vu',
          max_vus: 10,
          target_rps: 100,
          duration_sec: 10,
          stages: [],
        },
        datasets: [],
        sla_rules: [
          { metric: 'p99_ms', operator: 'lte', threshold: 200, abort_on_breach: false },
        ],
        push_report_to_server: false,
      },
    ],
    assets_manifest: [
      {
        asset_key: 'protos/greeter.proto',
        kind: 'proto',
        relative_path: 'protos/greeter.proto',
        sha256: 'demo-proto-sha256',
        size_bytes: 256,
        mime_type: 'text/plain',
      },
      {
        asset_key: 'users_csv',
        kind: 'dataset_csv',
        relative_path: 'datasets/users.csv',
        sha256: 'demo-users-csv-sha256',
        size_bytes: new TextEncoder().encode(DEMO_USERS_CSV).byteLength,
        mime_type: 'text/csv',
      },
    ],
  }
}

function validateProjectSecretsInMemory(project: SimMockProjectEnvelope): void {
  for (const env of project.environments) {
    for (const variable of env.variables) {
      if (variable.is_secret && variable.default_value !== null && variable.default_value !== '') {
        throw hostError(
          'protocol.secret_plaintext_forbidden',
          `环境变量 \`${env.slug}.${variable.key}\` 标记为密钥，禁止包含明文 default_value`,
          `Environment variable \`${env.slug}.${variable.key}\` is marked as secret and must not carry a plaintext default_value`,
        )
      }
    }
  }
  for (const variable of project.bank.variables) {
    if (variable.is_secret && variable.value !== null && variable.value !== '') {
      throw hostError(
        'protocol.secret_plaintext_forbidden',
        `数据银行变量 \`${variable.key}\` 标记为密钥，禁止包含明文 value`,
        `Data Bank variable \`${variable.key}\` is marked as secret and must not carry a plaintext value`,
      )
    }
  }
  const allowedSchemes = ['keychain://', 'server-preset://', 'env://', 'vault://']
  for (const ds of project.bank.datasources) {
    if (ds.secret_ref !== undefined && ds.secret_ref !== null) {
      const rawRef = ds.secret_ref
      if (rawRef.trim().length === 0) {
        throw hostError(
          'protocol.secret_plaintext_forbidden',
          `数据源 \`${ds.key}\` 的 secret_ref 不能为空白字符串`,
          `Datasource \`${ds.key}\` secret_ref must not be empty or whitespace-only`,
        )
      }
      if (/^[a-zA-Z0-9+.-]+:\/\/[^/@\s]+:[^/@\s]*@/.test(rawRef)) {
        throw hostError(
          'protocol.secret_plaintext_forbidden',
          `数据源 \`${ds.key}\` 的 secret_ref 禁止内联明文凭据 URI`,
          `Datasource \`${ds.key}\` secret_ref must not contain inline URI credentials (user:pass@)`,
        )
      }
      const matched = allowedSchemes.find((scheme) => rawRef.startsWith(scheme))
      if (!matched || rawRef.slice(matched.length).trim().length === 0) {
        throw hostError(
          'protocol.secret_plaintext_forbidden',
          `数据源 \`${ds.key}\` 的 secret_ref 必须以受支持的密钥引用协议前缀开头`,
          `Datasource \`${ds.key}\` secret_ref must start with a recognized scheme`,
        )
      }
    }
  }
}

const DEMO_REQUEST_SENSITIVE_KEY_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-simmock-token',
  'x-auth-token',
  'x-access-token',
])

const DEMO_REQUEST_SENSITIVE_SUBSTRINGS = [
  'secret',
  'token',
  'password',
  'passwd',
  'credential',
  'api-key',
  'api_key',
  'apikey',
]

function stripDemoTemplatePlaceholders(input: string): string {
  return input.replace(/\$\{[^}]*\}/g, '').replace(/\{\{[\s\S]*?\}\}/g, '')
}

function stripDemoAuthSchemePrefixes(input: string): string {
  return input.trim().replace(/^(?:(?:bearer|basic|token|apikey|digest)(?:\s+|$))+/i, '').trim()
}

function hasDemoSmpToken(text: string): boolean {
  return /(?:^|[^A-Za-z0-9])smp_[A-Za-z0-9._-]{4,}/.test(text)
}

function validateSavedRequestsInMemory(
  requests: SavedRequestSpec[],
  requestDirectories: string[],
): void {
  for (const dir of requestDirectories) {
    if (dir.includes('..') || dir.includes('\\') || dir.includes('\0')) {
      throw hostError(
        'desktop.invalid_workspace_path',
        `非法的请求目录路径 \`${dir}\``,
        `Invalid request directory path \`${dir}\``,
      )
    }
  }
  const seenIds = new Set<string>()
  for (const req of requests) {
    const trimmedId = req.id.trim()
    if (!trimmedId || seenIds.has(trimmedId)) {
      throw hostError(
        'desktop.invalid_input',
        `请求 id 非法或重复：\`${req.id}\``,
        `Invalid or duplicate request id \`${req.id}\``,
      )
    }
    seenIds.add(trimmedId)
    if (
      req.directory_path.includes('..') ||
      req.directory_path.includes('\\') ||
      req.directory_path.includes('\0')
    ) {
      throw hostError(
        'desktop.invalid_workspace_path',
        `非法的请求目录路径 \`${req.directory_path}\``,
        `Invalid request directory path \`${req.directory_path}\``,
      )
    }
    if (hasDemoSmpToken(JSON.stringify(req))) {
      throw hostError(
        'desktop.request_secret_plaintext_forbidden',
        `请求 \`${req.name || req.id}\` 中检测到明文 \`smp_\` 项目令牌，禁止落盘`,
        `Plaintext \`smp_\` project token detected in \`${req.name || req.id}\``,
      )
    }
    for (const item of [...req.headers, ...req.grpc_metadata, ...req.params]) {
      const lowerKey = item.key.trim().toLowerCase()
      const sensitive =
        DEMO_REQUEST_SENSITIVE_KEY_NAMES.has(lowerKey) ||
        DEMO_REQUEST_SENSITIVE_SUBSTRINGS.some((sub) => lowerKey.includes(sub))
      if (!sensitive) continue
      const literal = stripDemoAuthSchemePrefixes(stripDemoTemplatePlaceholders(item.value))
      if (literal.length > 0) {
        throw hostError(
          'desktop.request_secret_plaintext_forbidden',
          `请求 \`${req.name || req.id}\` 的敏感字段 \`${item.key}\` 包含明文凭据，请改用 \${vars.*} 占位符`,
          `Sensitive field \`${item.key}\` in \`${req.name || req.id}\` contains a plaintext secret; use \${vars.*} placeholders`,
        )
      }
    }
    for (const payload of [
      req.url,
      req.body_text,
      req.graphql_variables,
      req.grpc_message_json,
      req.ws_send_text,
    ]) {
      const upper = payload.toUpperCase()
      if (upper.includes('-----BEGIN') && upper.includes('PRIVATE KEY-----')) {
        throw hostError(
          'desktop.request_secret_plaintext_forbidden',
          `请求 \`${req.name || req.id}\` 包含 PEM 私钥明文，禁止落盘`,
          `Plaintext PEM private key detected in \`${req.name || req.id}\``,
        )
      }
      const stripped = stripDemoTemplatePlaceholders(payload)
      if (/(?:^|[^A-Za-z0-9])bearer\s+\S+/i.test(stripped)) {
        throw hostError(
          'desktop.request_secret_plaintext_forbidden',
          `请求 \`${req.name || req.id}\` 包含明文 Bearer 令牌，禁止落盘`,
          `Plaintext Bearer token detected in \`${req.name || req.id}\``,
        )
      }
    }
  }
}

function demoStableHash(input: unknown): string {
  const canonical = JSON.stringify(input) ?? ''
  let hA = 0x811c9dc5
  let hB = 0x9e3779b9
  for (let i = 0; i < canonical.length; i += 1) {
    const code = canonical.charCodeAt(i)
    hA = Math.imul(hA ^ code, 0x01000193) >>> 0
    hB = Math.imul(hB ^ (code + i), 0x85ebca6b) >>> 0
  }
  return `demo-${hA.toString(16).padStart(8, '0')}${hB.toString(16).padStart(8, '0')}`
}

function computeDemoEntityHashes(
  project: SimMockProjectEnvelope,
  includeLocalEnvs: boolean,
): Record<string, string> {
  const hashes: Record<string, string> = {}
  for (const dir of project.directories) {
    hashes[`dir:${dir}`] = demoStableHash(dir)
  }
  for (const env of project.environments) {
    if (!includeLocalEnvs && env.scope === 'local') continue
    hashes[`env:${env.slug}`] = demoStableHash(env)
  }
  if (
    project.bank.datasources.length > 0 ||
    project.bank.variables.length > 0 ||
    project.bank.operations.length > 0
  ) {
    hashes['bank:bank'] = demoStableHash(project.bank)
  }
  for (const api of project.apis) {
    hashes[`api:${api.protocol}:${api.method}:${api.path}`] = demoStableHash(api)
  }
  for (const scenario of project.scenarios) {
    hashes[`scenario:${scenario.id}`] = demoStableHash(scenario)
  }
  for (const plan of project.load_plans) {
    hashes[`load_plan:${plan.id}`] = demoStableHash(plan)
  }
  for (const asset of project.assets_manifest) {
    hashes[`asset:${asset.asset_key}`] = demoStableHash(asset)
  }
  return hashes
}

function createMetricDelta(baseline: number, candidate: number): MetricDelta {
  const delta = candidate - baseline
  const delta_pct = Math.abs(baseline) <= Number.EPSILON ? null : (delta / baseline) * 100
  return { baseline, candidate, delta, delta_pct }
}

function templatizeValueInMemory(input: JsonValue): JsonValue {
  if (typeof input === 'string') {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input)) {
      return '${faker.uuid()}'
    }
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input)) {
      return '${faker.email()}'
    }
    if (/^1[3-9]\d{9}$/.test(input)) {
      return '${faker.phone()}'
    }
    return input
  }
  if (Array.isArray(input)) {
    return input.map((item) => templatizeValueInMemory(item))
  }
  if (input && typeof input === 'object') {
    const out: Record<string, JsonValue> = {}
    for (const [k, v] of Object.entries(input)) {
      out[k] = templatizeValueInMemory(v)
    }
    return out
  }
  return input
}

function jsonTypeName(val: JsonValue): string {
  if (val === null) return 'null'
  if (Array.isArray(val)) return 'array'
  return typeof val
}

function computeSchemaDiffInMemory(
  expected: JsonValue,
  actual: JsonValue,
  reportExtraFields: boolean,
  path = '$',
  diffs: SchemaDiffEntry[] = [],
): SchemaDiffEntry[] {
  const expType = jsonTypeName(expected)
  const actType = jsonTypeName(actual)
  if (expType !== actType) {
    diffs.push({
      path,
      kind: 'type_mismatch',
      expected: expType,
      actual: actType,
      message_zh: `路径 ${path} 类型不匹配：期望 ${expType}，实际为 ${actType}`,
      message_en: `Type mismatch at ${path}: expected ${expType}, got ${actType}`,
    })
    return diffs
  }
  if (
    expected &&
    actual &&
    typeof expected === 'object' &&
    typeof actual === 'object' &&
    !Array.isArray(expected) &&
    !Array.isArray(actual)
  ) {
    for (const [key, expVal] of Object.entries(expected)) {
      const childPath = `${path}.${key}`
      if (!(key in actual)) {
        diffs.push({
          path: childPath,
          kind: 'missing_field',
          expected: jsonTypeName(expVal),
          actual: 'absent',
          message_zh: `缺少字段 ${childPath}`,
          message_en: `Missing field ${childPath}`,
        })
      } else {
        computeSchemaDiffInMemory(expVal, actual[key], reportExtraFields, childPath, diffs)
      }
    }
    if (reportExtraFields) {
      for (const [key, actVal] of Object.entries(actual)) {
        if (!(key in expected)) {
          const childPath = `${path}.${key}`
          diffs.push({
            path: childPath,
            kind: 'extra_field',
            expected: 'absent',
            actual: jsonTypeName(actVal),
            message_zh: `存在多余字段 ${childPath}`,
            message_en: `Unexpected extra field ${childPath}`,
          })
        }
      }
    }
  }
  return diffs
}

function previewTemplateInMemory(source: string, context: JsonValue): JsonValue {
  const vars =
    context && typeof context === 'object' && !Array.isArray(context)
      ? (context as Record<string, JsonValue>)
      : {}
  const rendered = source
    .replace(/\$\{faker\.uuid\(\)\}/g, '00000000-0000-4000-8000-000000000001')
    .replace(/\$\{faker\.name\(\)\}/g, '张演示')
    .replace(/\$\{faker\.email\(\)\}/g, 'demo@simmock.dev')
    .replace(/\$\{faker\.phone\(\)\}/g, '13800138000')
    .replace(/\$\{vars\.([a-zA-Z0-9_]+)\}/g, (_m, key: string) => {
      const val = vars[key]
      return val === undefined || val === null ? '' : String(val)
    })
  const trimmed = rendered.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed) as JsonValue
    } catch {
      return rendered
    }
  }
  return rendered
}

interface DemoWorkspaceEntry {
  snapshot: WorkspaceSnapshot
  isOpen: boolean
  logs: RequestLogRecord[]
  versions: ExampleVersionRecord[]
  reports: LoadReportEnvelope[]
  csvAssets: Map<string, string>
}

async function computeDemoSha256Hex(content: string): Promise<string> {
  const bytes = new TextEncoder().encode(content)
  if (typeof globalThis.crypto?.subtle?.digest === 'function') {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
  }
  return demoStableHash(content).padEnd(64, '0').slice(0, 64)
}

function sanitizeDemoCsvFilename(raw: string): string {
  const trimmed = raw.trim()
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(trimmed)
  ) {
    throw hostError(
      'desktop.invalid_input',
      `非法的 CSV 文件名 \`${raw}\``,
      `Invalid CSV filename \`${raw}\``,
    )
  }
  const normalized = trimmed.includes('.') ? trimmed : `${trimmed}.csv`
  if (!normalized.toLowerCase().endsWith('.csv') || normalized.length <= 4 || normalized.length > 128) {
    throw hostError(
      'desktop.invalid_input',
      `CSV 文件名 \`${raw}\` 必须以 .csv 结尾`,
      `CSV filename \`${raw}\` must end with .csv`,
    )
  }
  return normalized
}

function parseDemoCsvPreview(
  raw: string,
  maxRows: number,
): { headers: string[]; rows: string[][]; truncated: boolean; sizeBytes: number } {
  const encoder = new TextEncoder()
  const rawBytes = encoder.encode(raw)
  const sizeBytes = rawBytes.byteLength
  const byteTruncated = sizeBytes > MAX_DEMO_CSV_PREVIEW_BYTES
  let text = raw
  if (byteTruncated) {
    const sliced = rawBytes.slice(0, MAX_DEMO_CSV_PREVIEW_BYTES)
    text = new TextDecoder('utf-8', { fatal: false }).decode(sliced)
    const lastNl = text.lastIndexOf('\n')
    if (lastNl >= 0) {
      text = text.slice(0, lastNl)
    }
  }
  if (text.startsWith('\uFEFF')) {
    text = text.slice(1)
  }

  let headers: string[] | null = null
  const rows: string[][] = []
  let hasMoreRows = false
  let i = 0

  while (i < text.length) {
    const fields: string[] = []
    let field = ''
    let inQuotes = false
    let atFieldStart = true
    let rowHadQuotes = false
    let terminatedByNewline = false

    while (i < text.length) {
      const ch = text[i]
      i += 1
      if (inQuotes) {
        if (ch === '"') {
          if (i < text.length && text[i] === '"') {
            field += '"'
            i += 1
          } else {
            inQuotes = false
          }
        } else {
          field += ch
        }
      } else if (atFieldStart && ch === '"') {
        inQuotes = true
        atFieldStart = false
        rowHadQuotes = true
      } else if (ch === ',') {
        fields.push(field)
        field = ''
        atFieldStart = true
      } else if (ch === '\r') {
        if (i < text.length && text[i] === '\n') {
          i += 1
        }
        fields.push(field)
        terminatedByNewline = true
        break
      } else if (ch === '\n') {
        fields.push(field)
        terminatedByNewline = true
        break
      } else {
        atFieldStart = false
        field += ch
      }
    }

    if (!terminatedByNewline && (!atFieldStart || fields.length > 0 || rowHadQuotes)) {
      fields.push(field)
    }

    const isEmpty = fields.length === 0 || (fields.length === 1 && fields[0] === '' && !rowHadQuotes)
    if (isEmpty) continue

    if (headers === null) {
      headers = fields
    } else if (rows.length < maxRows) {
      rows.push(fields)
    } else {
      hasMoreRows = true
      break
    }
  }

  return {
    headers: headers ?? [],
    rows,
    truncated: byteTruncated || hasMoreRows,
    sizeBytes,
  }
}

function pickDemoNegotiatedSubprotocol(
  subprotocols?: string[],
  headers?: Record<string, string>,
): string | null {
  const firstExplicit = subprotocols?.map((s) => s.trim()).find(Boolean)
  if (firstExplicit) return firstExplicit
  if (headers) {
    for (const [key, value] of Object.entries(headers)) {
      if (key.trim().toLowerCase() === 'sec-websocket-protocol') {
        const firstToken = value
          .split(',')
          .map((s) => s.trim())
          .find(Boolean)
        return firstToken ?? null
      }
    }
  }
  return null
}

export function createBrowserDemoTransport(): HostTransport {
  const workspaces = new Map<string, DemoWorkspaceEntry>()
  const activeMocks = new Map<string, MockServerStatus>()
  const activeRuns = new Map<string, ActiveLoadRunSummary>()
  const secretsVault = new Map<string, Map<string, string>>()
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  const demoWsSessions = new Map<string, { onEvent: unknown }>()
  let demoDebugHistory: DebugHistoryRecord[] = []
  const emitDemo = (eventName: string, payload: unknown): void => {
    const set = listeners.get(eventName)
    if (!set) return
    for (const cb of set) {
      try {
        cb(payload)
      } catch {
        // Ignore preview listener errors.
      }
    }
  }
  let demoCaptureSettings: CaptureSettings = {
    port: 8888,
    bind_host: '127.0.0.1',
    auto_system_proxy: false,
    capture_loopback: false,
    upstream_proxy_mode: 'auto_follow_original',
    manual_upstream_proxy: null,
    https_decrypt_mode: 'all',
    decrypt_whitelist: [],
    decrypt_blacklist: [],
    bypass_domains: ['localhost', '127.0.0.1', '::1', '*.local'],
    allow_insecure_upstream: false,
    auto_bypass_https_when_ca_untrusted: true,
    breakpoint_timeout_secs: 120,
    breakpoint_max_body_bytes: 4 * 1024 * 1024,
    replay_skip_breakpoints: true,
    breakpoint_scope: 'all',
    breakpoint_skip_static_assets: false,
    memory_window_limit: 2000,
    sqlite_max_entries: 10000,
    body_preview_max_bytes: 2 * 1024 * 1024,
    clear_on_exit: false,
    redact_sensitive_on_export: true,
    throttle_profile: 'off',
    throttle_latency_ms: 0,
    throttle_download_kbps: 0,
    throttle_upload_kbps: 0,
    hidden_hosts: [],
    identify_client_app: true,
    hidden_apps: [],
    pinned_bookmarks: [],
  }
  let demoCaptureStatus: CaptureStatus = {
    running: false,
    port: 8888,
    bind_host: '127.0.0.1',
    recording_paused: false,
    system_proxy_enabled: false,
    active_upstream_proxy: null,
    upstream_proxy_error: null,
    breakpoints_enabled: false,
    intercept_request_enabled: false,
    intercept_response_enabled: false,
    breakpoint_scope: 'all',
    pending_intercept_count: 0,
    stale_proxy_snapshot: null,
    total_captured: 0,
    dropped_samples: 0,
    ca_trust_state: 'untrusted',
    https_mitm_active: false,
    sys_proxy_override_interface: null,
    can_undo: false,
    can_redo: false,
    next_undo: null,
    next_redo: null,
  }
  const computeDemoMitmActive = (): boolean => {
    if (demoCaptureSettings.https_decrypt_mode === 'http_only') return false
    if (demoCaptureSettings.auto_bypass_https_when_ca_untrusted) {
      return demoCaInfo.trust_state === 'trusted'
    }
    return true
  }
  let demoCaptureBreakpoints: CaptureBreakpointRule[] = []
  let demoCaptureRewriteRules: CaptureRewriteRule[] = []
  const demoCaptureEntries: CaptureEntryDetail[] = []
  interface DemoCaptureUndoStep {
    step_id: number
    action_kind: CaptureUndoActionKind
    host: string | null
    entries: CaptureEntryDetail[]
    max_seq: number
    reset_from_seq: number
  }
  let demoCaptureUndoStepSeq = 0
  const demoCaptureUndoPast: DemoCaptureUndoStep[] = []
  const demoCaptureUndoFuture: DemoCaptureUndoStep[] = []
  const maxDemoPastSeq = (): number => {
    let max = 0
    for (const step of demoCaptureUndoPast) {
      const candidate = Math.max(step.max_seq, step.reset_from_seq)
      if (candidate > max) max = candidate
    }
    return max
  }
  const demoStepMeta = (step: DemoCaptureUndoStep): CaptureUndoMeta => ({
    step_id: step.step_id,
    action_kind: step.action_kind,
    affected_count: step.entries.length,
    host: step.host,
  })
  const syncDemoCaptureUndoStatus = (): void => {
    demoCaptureStatus = {
      ...demoCaptureStatus,
      total_captured: demoCaptureEntries.length,
      can_undo: demoCaptureUndoPast.length > 0,
      can_redo: demoCaptureUndoFuture.length > 0,
      next_undo:
        demoCaptureUndoPast.length > 0
          ? demoStepMeta(demoCaptureUndoPast[demoCaptureUndoPast.length - 1])
          : null,
      next_redo:
        demoCaptureUndoFuture.length > 0
          ? demoStepMeta(demoCaptureUndoFuture[demoCaptureUndoFuture.length - 1])
          : null,
    }
  }
  const pushDemoCaptureUndo = (
    action_kind: CaptureUndoActionKind,
    host: string | null,
    removedEntries: CaptureEntryDetail[],
    reset_from_seq = 0,
  ): void => {
    if (removedEntries.length === 0) return
    const max_seq = removedEntries.reduce((m, item) => Math.max(m, item.summary.seq_no), 0)
    demoCaptureUndoStepSeq += 1
    demoCaptureUndoPast.push({
      step_id: demoCaptureUndoStepSeq,
      action_kind,
      host,
      entries: removedEntries.map((item) => ({ ...item, summary: { ...item.summary } })),
      max_seq,
      reset_from_seq,
    })
    if (demoCaptureUndoPast.length > 20) {
      demoCaptureUndoPast.shift()
    }
    demoCaptureUndoFuture.length = 0
  }
  let demoCaptureSeq = 1
  let demoCaptureIdSeq = 1
  const demoCaInfo: CaInfo = {
    subject: 'SimMock Local Proxy CA (DEMO)',
    fingerprint_sha256: 'A4:12:8E:30:9C:55:B2:01:44:7F:D1:8A:90:CE:12:55:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:9F',
    spki_sha256_base64: 'ZGVtb1Nwa2lTaGEyNTZGaW5nZXJwcmludERlbW9LZXk=',
    not_before_utc: new Date(Date.now() - 86400_000).toISOString(),
    not_after_utc: new Date(Date.now() + 365 * 3 * 86400_000).toISOString(),
    cert_path: '~/.local/share/dev.simmock.desktop/capture/ca/root-ca.crt',
    exported: false,
    trust_state: 'untrusted',
  }
  const compareHistoryDesc = (a: DebugHistoryRecord, b: DebugHistoryRecord): number => {
    if (b.created_at_utc !== a.created_at_utc) {
      return b.created_at_utc > a.created_at_utc ? 1 : -1
    }
    if (b.id !== a.id) {
      return b.id > a.id ? 1 : -1
    }
    return 0
  }
  const matchesHistoryBucket = (rec: DebugHistoryRecord, workspaceId: unknown): boolean => {
    if (workspaceId === undefined || workspaceId === null) return true
    const trimmed = String(workspaceId).trim()
    if (!trimmed) return rec.workspace_id === null
    return rec.workspace_id === trimmed
  }
  let versionSeq = 1
  let wsSeq = 1
  let runSeq = 1
  let logSeq = 1

  const demoProject = buildDemoProject()
  const demoUpdatedAt = nowUtcIso()
  const demoRecord: WorkspaceRecord = {
    id: 'demo-workspace',
    root_path: '/demo/simmock-demo',
    project_code: demoProject.project.code,
    name: demoProject.project.name,
    local_port_override: null,
    active_env_slug: 'local-mock',
    last_sync_hashes_json: '{}',
    remote_server_url: null,
    remote_project_id: null,
    updated_at: demoUpdatedAt,
  }
  workspaces.set(demoRecord.id, {
    snapshot: {
      record: demoRecord,
      project: demoProject,
      parse_errors: [],
      proto_sources: { 'protos/greeter.proto': buildDemoProtoSource() },
      layout: 'split_directory',
      mock_status: null,
      requests: [],
      request_directories: [],
    },
    isOpen: true,
    logs: [],
    versions: [],
    reports: [],
    csvAssets: new Map<string, string>([['datasets/users.csv', DEMO_USERS_CSV]]),
  })

  function requireWorkspace(workspaceId: string): DemoWorkspaceEntry {
    const entry = workspaces.get(workspaceId)
    if (!entry) {
      throw hostError(
        'desktop.not_found',
        `未找到工作区 \`${workspaceId}\``,
        `Workspace \`${workspaceId}\` not found`,
      )
    }
    return entry
  }

  function emitEvent(eventName: string, payload: unknown): void {
    const set = listeners.get(eventName)
    if (!set) return
    for (const fn of set) {
      fn(payload)
    }
  }

  function notifyChannel<T>(channelObj: unknown, event: T): void {
    if (channelObj && typeof channelObj === 'object' && 'onmessage' in channelObj) {
      const handler = (channelObj as HostChannelHandle<T>).onmessage
      if (typeof handler === 'function') {
        handler(event)
      }
    }
  }

  function buildSearchIndex(entry: DemoWorkspaceEntry): SearchIndexEntry[] {
    const wsId = entry.snapshot.record.id
    const updatedAt = entry.snapshot.record.updated_at
    const items: SearchIndexEntry[] = []
    for (const req of entry.snapshot.requests) {
      items.push({
        workspace_id: wsId,
        entity_kind: 'request',
        entity_key: req.id,
        title: req.name || req.url || req.id,
        subtitle: `${req.method} ${req.url || req.id}`.trim(),
        protocol: req.protocol,
        updated_at: updatedAt,
      })
    }
    for (const api of entry.snapshot.project.apis) {
      items.push({
        workspace_id: wsId,
        entity_kind: 'api',
        entity_key: canonicalApiKey(api),
        title: api.name || `${api.method} ${api.path}`,
        subtitle: `${api.method} ${api.path}`,
        protocol: api.protocol,
        updated_at: updatedAt,
      })
      for (const stub of api.examples) {
        items.push({
          workspace_id: wsId,
          entity_kind: 'stub',
          entity_key: `${canonicalApiKey(api)}#${stub.name}`,
          title: stub.name,
          subtitle: `${api.method} ${api.path}`,
          protocol: api.protocol,
          updated_at: updatedAt,
        })
      }
    }
    for (const env of entry.snapshot.project.environments) {
      items.push({
        workspace_id: wsId,
        entity_kind: 'environment',
        entity_key: env.slug,
        title: env.name,
        subtitle: env.scope,
        protocol: null,
        updated_at: updatedAt,
      })
    }
    for (const scenario of entry.snapshot.project.scenarios) {
      items.push({
        workspace_id: wsId,
        entity_kind: 'scenario',
        entity_key: scenario.id,
        title: scenario.name,
        subtitle: scenario.description,
        protocol: null,
        updated_at: updatedAt,
      })
    }
    for (const plan of entry.snapshot.project.load_plans) {
      items.push({
        workspace_id: wsId,
        entity_kind: 'load_plan',
        entity_key: plan.id,
        title: plan.name,
        subtitle: plan.scenario_id,
        protocol: null,
        updated_at: updatedAt,
      })
    }
    for (const ds of entry.snapshot.project.bank.datasources) {
      items.push({
        workspace_id: wsId,
        entity_kind: 'datasource',
        entity_key: ds.key,
        title: ds.name,
        subtitle: ds.db_type,
        protocol: null,
        updated_at: updatedAt,
      })
    }
    for (const op of entry.snapshot.project.bank.operations) {
      items.push({
        workspace_id: wsId,
        entity_kind: 'bank_operation',
        entity_key: op.key,
        title: op.name,
        subtitle: op.op_type,
        protocol: null,
        updated_at: updatedAt,
      })
    }
    return items
  }

  async function dispatch(cmd: string, args: Record<string, unknown>): Promise<unknown> {
    switch (cmd) {
      case HOST_IPC_COMMANDS.workspaceList: {
        const summaries: WorkspaceSummary[] = []
        for (const [id, entry] of workspaces.entries()) {
          const mock = activeMocks.get(id) ?? null
          summaries.push({
            record: cloneDeep(entry.snapshot.record),
            is_open: entry.isOpen,
            mock_running: Boolean(mock?.running),
            mock_port: mock?.running ? mock.port : null,
            parse_error_count: entry.snapshot.parse_errors.length,
          })
        }
        return summaries
      }

      case HOST_IPC_COMMANDS.workspaceOpen: {
        const rootPath = String(args.rootPath ?? '').trim()
        if (!rootPath) {
          throw hostError('desktop.invalid_input', '工作区路径不能为空', 'root_path must not be empty')
        }
        const normalizedRoot = rootPath.replace(/[\\/]+$/, '') || rootPath
        for (const entry of workspaces.values()) {
          const entryRoot = entry.snapshot.record.root_path.replace(/[\\/]+$/, '') || entry.snapshot.record.root_path
          if (entryRoot === normalizedRoot) {
            entry.isOpen = true
            entry.snapshot.mock_status = activeMocks.get(entry.snapshot.record.id) ?? null
            return cloneDeep(entry.snapshot)
          }
        }
        const childMatches: Array<{ label: string; entry: DemoWorkspaceEntry }> = []
        for (const entry of workspaces.values()) {
          if (getDirectParentDir(entry.snapshot.record.root_path) === normalizedRoot) {
            const parts = entry.snapshot.record.root_path.replace(/[\\/]+$/, '').split(/[\\/]/)
            childMatches.push({ label: parts[parts.length - 1] ?? entry.snapshot.record.name, entry })
          }
        }
        if (childMatches.length === 1) {
          const only = childMatches[0].entry
          only.isOpen = true
          only.snapshot.mock_status = activeMocks.get(only.snapshot.record.id) ?? null
          return cloneDeep(only.snapshot)
        }
        if (childMatches.length > 1) {
          const names = childMatches
            .map((item) => item.label)
            .sort()
            .join(', ')
          throw hostError(
            'desktop.workspace_selection_ambiguous',
            `目录 \`${normalizedRoot}\` 下存在多个 SimMock 工作区：${names}，请直接选择具体子工作区目录打开`,
            `Directory \`${normalizedRoot}\` contains multiple SimMock workspaces: ${names}; please select a specific workspace folder to open`,
          )
        }
        throw hostError(
          'desktop.not_found',
          `未找到工作区目录 \`${rootPath}\``,
          `Workspace directory \`${rootPath}\` not found`,
        )
      }

      case HOST_IPC_COMMANDS.workspaceInspectFolder: {
        const folderPath = String(args.folderPath ?? '').trim()
        if (!folderPath) {
          throw hostError('desktop.invalid_input', '目录路径不能为空', 'folder_path must not be empty')
        }
        const normalizedFolder = normalizePathForCompare(folderPath)
        for (const entry of workspaces.values()) {
          const entryRoot = normalizePathForCompare(entry.snapshot.record.root_path)
          if (entryRoot === normalizedFolder) {
            const meta = entry.snapshot.project.project
            return {
              status: 'existing_workspace',
              resolved_path: entry.snapshot.record.root_path,
              project_code: meta.code,
              name: meta.name,
              default_port: meta.default_port,
              message_zh: null,
              message_en: null,
            } satisfies WorkspaceFolderInspection
          }
        }
        return {
          status: 'empty_or_new',
          resolved_path: normalizedFolder,
          project_code: null,
          name: null,
          default_port: null,
          message_zh: null,
          message_en: null,
        } satisfies WorkspaceFolderInspection
      }

      case HOST_IPC_COMMANDS.workspaceCreate: {
        const rootPath = String(args.rootPath ?? '').trim()
        const projectCode = String(args.projectCode ?? '').trim() || 'simmock-project'
        const name = String(args.name ?? '').trim() || projectCode
        const defaultPort = typeof args.defaultPort === 'number' ? args.defaultPort : 9000
        if (!rootPath) {
          throw hostError('desktop.invalid_input', '工作区路径不能为空', 'root_path must not be empty')
        }
        const dataRoot =
          resolveWorkspaceDataDirPreview(rootPath, name, projectCode) ||
          resolveWorkspaceDataDirPreview(rootPath, DEFAULT_WORKSPACE_DIR_NAME)
        for (const entry of workspaces.values()) {
          if (entry.snapshot.record.root_path === dataRoot) {
            throw hostError(
              'desktop.workspace_already_exists',
              `目录 \`${dataRoot}\` 已存在 \`simmock.project.json\`，请改用打开工作区`,
              `Directory \`${dataRoot}\` already contains \`simmock.project.json\`; open it instead`,
            )
          }
        }
        const id = `demo-ws-${++wsSeq}`
        const now = nowUtcIso()
        const project: SimMockProjectEnvelope = {
          format: PROJECT_FORMAT,
          exported_at: now,
          project: {
            code: projectCode,
            name,
            description: '',
            faker_locale: 'zh_CN',
            base_path: '',
            default_port: defaultPort,
            global_headers: {},
            upstream_proxy: null,
          },
          directories: [],
          environments: [
            {
              slug: 'local-mock',
              name: 'Local Mock',
              scope: 'local',
              is_default: true,
              variables: [
                {
                  key: 'BASE_URL',
                  default_value: `http://127.0.0.1:${defaultPort}`,
                  is_secret: false,
                  description: 'Local mock server base URL',
                },
              ],
            },
          ],
          apis: [],
          bank: { datasources: [], variables: [], operations: [] },
          scenarios: [],
          load_plans: [],
          assets_manifest: [],
        }
        const record: WorkspaceRecord = {
          id,
          root_path: dataRoot,
          project_code: projectCode,
          name,
          local_port_override: null,
          active_env_slug: 'local-mock',
          last_sync_hashes_json: '{}',
          remote_server_url: null,
          remote_project_id: null,
          updated_at: now,
        }
        const snapshot: WorkspaceSnapshot = {
          record,
          project,
          parse_errors: [],
          proto_sources: {},
          layout: 'split_directory',
          mock_status: null,
          requests: [],
          request_directories: [],
        }
        workspaces.set(id, {
          snapshot,
          isOpen: true,
          logs: [],
          versions: [],
          reports: [],
          csvAssets: new Map<string, string>(),
        })
        return cloneDeep(snapshot)
      }

      case HOST_IPC_COMMANDS.workspaceSave: {
        const workspaceId = String(args.workspaceId ?? '')
        const project = args.project as SimMockProjectEnvelope
        const entry = requireWorkspace(workspaceId)
        validateProjectSecretsInMemory(project)
        const updatedAt = nowUtcIso()
        entry.snapshot.project = cloneDeep(project)
        entry.snapshot.record = {
          ...entry.snapshot.record,
          project_code: project.project.code,
          name: project.project.name,
          updated_at: updatedAt,
        }
        const running = activeMocks.get(workspaceId)
        if (running) {
          running.project_code = project.project.code
          running.name = project.project.name
          entry.snapshot.mock_status = cloneDeep(running)
        }
        return cloneDeep(entry.snapshot)
      }

      case HOST_IPC_COMMANDS.workspaceSaveRequests: {
        const workspaceId = String(args.workspaceId ?? '')
        const requests = cloneDeep((args.requests as SavedRequestSpec[]) ?? [])
        const requestDirectories = Array.from(
          new Set(((args.requestDirectories as string[]) ?? []).map((d) => d.trim()).filter(Boolean)),
        )
        const entry = requireWorkspace(workspaceId)
        validateSavedRequestsInMemory(requests, requestDirectories)
        entry.snapshot.requests = requests
        entry.snapshot.request_directories = requestDirectories
        return cloneDeep(entry.snapshot)
      }

      case HOST_IPC_COMMANDS.workspaceClose: {
        const workspaceId = String(args.workspaceId ?? '')
        const entry = requireWorkspace(workspaceId)
        entry.isOpen = false
        activeMocks.delete(workspaceId)
        entry.snapshot.mock_status = null
        return undefined
      }

      case HOST_IPC_COMMANDS.workspaceRemove: {
        const workspaceId = String(args.workspaceId ?? '')
        const existed = workspaces.delete(workspaceId)
        activeMocks.delete(workspaceId)
        for (const [runId, summary] of activeRuns.entries()) {
          if (summary.workspace_id === workspaceId) {
            activeRuns.delete(runId)
          }
        }
        return existed
      }

      case HOST_IPC_COMMANDS.workspaceOpenInFileManager: {
        const workspaceId = String(args.workspaceId ?? '')
        requireWorkspace(workspaceId)
        return undefined
      }

      case HOST_IPC_COMMANDS.workspaceGetSnapshot: {
        const workspaceId = String(args.workspaceId ?? '')
        const entry = requireWorkspace(workspaceId)
        entry.snapshot.mock_status = activeMocks.has(workspaceId)
          ? cloneDeep(activeMocks.get(workspaceId)!)
          : null
        return cloneDeep(entry.snapshot)
      }

      case HOST_IPC_COMMANDS.workspaceSetActiveEnv: {
        const workspaceId = String(args.workspaceId ?? '')
        const envSlug = typeof args.envSlug === 'string' && args.envSlug.trim() ? args.envSlug.trim() : null
        const entry = requireWorkspace(workspaceId)
        entry.snapshot.record.active_env_slug = envSlug
        entry.snapshot.record.updated_at = nowUtcIso()
        const running = activeMocks.get(workspaceId)
        if (running) {
          running.active_env_slug = envSlug
          entry.snapshot.mock_status = cloneDeep(running)
        }
        return cloneDeep(entry.snapshot.record)
      }

      case HOST_IPC_COMMANDS.workspaceSetPortOverride: {
        const workspaceId = String(args.workspaceId ?? '')
        const portOverride = typeof args.portOverride === 'number' ? args.portOverride : null
        const entry = requireWorkspace(workspaceId)
        entry.snapshot.record.local_port_override = portOverride
        entry.snapshot.record.updated_at = nowUtcIso()
        return cloneDeep(entry.snapshot.record)
      }

      case HOST_IPC_COMMANDS.workspaceSearch: {
        const workspaceId = String(args.workspaceId ?? '')
        const query = String(args.query ?? '').trim().toLowerCase()
        const protocol = typeof args.protocol === 'string' && args.protocol.trim()
          ? args.protocol.trim().toLowerCase()
          : null
        const limit = typeof args.limit === 'number' && args.limit > 0 ? args.limit : 50
        const entry = requireWorkspace(workspaceId)
        const all = buildSearchIndex(entry)
        const filtered = all.filter((item) => {
          if (protocol && item.protocol !== protocol) return false
          if (!query) return true
          return (
            item.title.toLowerCase().includes(query) ||
            item.subtitle.toLowerCase().includes(query) ||
            item.entity_key.toLowerCase().includes(query)
          )
        })
        return filtered.slice(0, limit)
      }

      case HOST_IPC_COMMANDS.workspaceExportBundle: {
        const workspaceId = String(args.workspaceId ?? '')
        const format = String(args.format ?? 'native_json').toLowerCase()
        const entry = requireWorkspace(workspaceId)
        if (format === 'curl') {
          const api = entry.snapshot.project.apis[0]
          if (!api) return '# No APIs available'
          return `curl -X ${api.method} 'http://127.0.0.1:${entry.snapshot.project.project.default_port}${api.path}'`
        }
        if (format === 'proto') {
          return Object.values(entry.snapshot.proto_sources).join('\n\n') || buildDemoProtoSource()
        }
        return JSON.stringify(entry.snapshot.project, null, 2)
      }

      case HOST_IPC_COMMANDS.workspaceImportContent: {
        const workspaceId = String(args.workspaceId ?? '')
        const content = String(args.content ?? '')
        const format = (typeof args.format === 'string' ? args.format : 'native') as ImportFormat
        const entry = workspaces.get(workspaceId)
        let importedProject = entry ? cloneDeep(entry.snapshot.project) : buildDemoProject()
        if (format === 'native') {
          try {
            const parsed = JSON.parse(content) as SimMockProjectEnvelope
            if (parsed && parsed.format === PROJECT_FORMAT) {
              importedProject = parsed
            }
          } catch {
            // Keep baseline project in browser preview mode.
          }
        }
        const report: ImportReport = {
          format,
          project: importedProject,
          diagnostics: [],
          skipped_scripts: [],
          stats: {
            directories: importedProject.directories.length,
            apis: importedProject.apis.length,
            examples: importedProject.apis.reduce((acc, a) => acc + a.examples.length, 0),
            environments: importedProject.environments.length,
            assets: importedProject.assets_manifest.length,
            skipped_items: 0,
            skipped_scripts: 0,
          },
        }
        return report
      }

      case HOST_IPC_COMMANDS.workspacePreviewCsvAsset: {
        const workspaceId = String(args.workspaceId ?? '')
        const assetKey = String(args.assetKey ?? '').trim()
        const rawMax = typeof args.maxRows === 'number' ? Math.trunc(args.maxRows) : 20
        const maxRows = Math.max(1, Math.min(50, Number.isFinite(rawMax) ? rawMax : 20))
        const entry = requireWorkspace(workspaceId)
        const manifest = entry.snapshot.project.assets_manifest.find(
          (item) => item.asset_key === assetKey && item.kind === 'dataset_csv',
        )
        if (!manifest) {
          throw hostError(
            'desktop.not_found',
            `未找到 CSV 数据集资源 \`${assetKey}\``,
            `CSV dataset asset \`${assetKey}\` not found`,
          )
        }
        const content = entry.csvAssets.get(manifest.relative_path)
        if (content === undefined) {
          throw hostError(
            'desktop.not_found',
            `未找到 CSV 文件 \`${manifest.relative_path}\``,
            `CSV file \`${manifest.relative_path}\` not found`,
          )
        }
        const parsed = parseDemoCsvPreview(content, maxRows)
        const preview: CsvAssetPreview = {
          asset_key: manifest.asset_key,
          relative_path: manifest.relative_path,
          headers: parsed.headers,
          rows: parsed.rows,
          total_rows_sampled: parsed.rows.length,
          truncated: parsed.truncated,
          size_bytes: parsed.sizeBytes,
        }
        return preview
      }

      case HOST_IPC_COMMANDS.workspaceSaveCsvAsset: {
        const workspaceId = String(args.workspaceId ?? '')
        const assetKey = String(args.assetKey ?? '').trim()
        const filename = String(args.filename ?? '')
        const content = String(args.content ?? '')
        const entry = requireWorkspace(workspaceId)
        if (
          !assetKey ||
          assetKey.length > 128 ||
          assetKey.includes('..') ||
          !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(assetKey)
        ) {
          throw hostError(
            'desktop.invalid_input',
            `非法的 CSV 资源键 \`${assetKey}\``,
            `Invalid CSV asset key \`${assetKey}\``,
          )
        }
        const cleanFilename = sanitizeDemoCsvFilename(filename)
        const byteLength = new TextEncoder().encode(content).byteLength
        if (byteLength > MAX_DEMO_CSV_ASSET_BYTES) {
          throw hostError(
            'desktop.invalid_input',
            'CSV 文件大小超出 5 MiB 上限',
            'CSV content exceeds 5 MiB limit',
          )
        }
        const relativePath = `datasets/${cleanFilename}`
        entry.csvAssets.set(relativePath, content)
        const sha256 = await computeDemoSha256Hex(content)
        return {
          asset_key: assetKey,
          kind: 'dataset_csv',
          relative_path: relativePath,
          sha256,
          size_bytes: byteLength,
          mime_type: 'text/csv',
        }
      }

      case HOST_IPC_COMMANDS.mockStart: {
        const workspaceId = String(args.workspaceId ?? '')
        const entry = requireWorkspace(workspaceId)
        const port =
          typeof args.portOverride === 'number'
            ? args.portOverride
            : entry.snapshot.record.local_port_override ?? entry.snapshot.project.project.default_port

        for (const [otherId, otherStatus] of activeMocks.entries()) {
          if (otherId !== workspaceId && otherStatus.running && otherStatus.port === port) {
            throw hostError(
              'desktop.port_in_use',
              `本地端口 ${port} 已被占用，请在工作区设置中更换端口或停止占用进程后重试`,
              `Local port ${port} is already in use; choose another port in workspace settings or stop the conflicting process`,
            )
          }
        }

        const status: MockServerStatus = {
          workspace_id: workspaceId,
          project_code: entry.snapshot.record.project_code,
          name: entry.snapshot.record.name,
          port,
          running: true,
          active_env_slug: entry.snapshot.record.active_env_slug,
          request_count: activeMocks.get(workspaceId)?.request_count ?? 0,
          started_at_utc: nowUtcIso(),
        }
        activeMocks.set(workspaceId, status)
        entry.snapshot.mock_status = cloneDeep(status)
        return cloneDeep(status)
      }

      case HOST_IPC_COMMANDS.mockStop: {
        const workspaceId = String(args.workspaceId ?? '')
        const entry = requireWorkspace(workspaceId)
        activeMocks.delete(workspaceId)
        entry.snapshot.mock_status = null
        return undefined
      }

      case HOST_IPC_COMMANDS.mockStatusList: {
        return Array.from(activeMocks.values()).map((s) => cloneDeep(s))
      }

      case HOST_IPC_COMMANDS.mockLogsQuery: {
        const query = args.query as RequestLogQuery
        const entry = requireWorkspace(query.workspace_id)
        const limit = query.limit ?? 100
        const offset = query.offset ?? 0
        const filtered = entry.logs.filter((row) => {
          if (query.protocol && row.protocol.toLowerCase() !== query.protocol.toLowerCase()) return false
          if (query.match_source && row.match_source !== query.match_source) return false
          if (typeof query.status_min === 'number' && row.status_code < query.status_min) return false
          if (typeof query.status_max === 'number' && row.status_code > query.status_max) return false
          if (query.search) {
            const needle = query.search.toLowerCase()
            const hay = `${row.method} ${row.path} ${row.request_preview} ${row.response_preview}`.toLowerCase()
            if (!hay.includes(needle)) return false
          }
          return true
        })
        return cloneDeep(filtered.slice(offset, offset + limit))
      }

      case HOST_IPC_COMMANDS.mockLogsClear: {
        const workspaceId = String(args.workspaceId ?? '')
        const entry = requireWorkspace(workspaceId)
        const count = entry.logs.length
        entry.logs = []
        return count
      }

      case HOST_IPC_COMMANDS.exampleVersionsList: {
        const workspaceId = String(args.workspaceId ?? '')
        const apiKey = String(args.apiKey ?? '')
        const exampleName = String(args.exampleName ?? '')
        const limit = typeof args.limit === 'number' ? args.limit : undefined
        const entry = requireWorkspace(workspaceId)
        const matches = entry.versions
          .filter((v) => v.api_key === apiKey && v.example_name === exampleName)
          .sort((a, b) => b.id - a.id)
          .map<ExampleVersionSummary>((v) => ({
            id: v.id,
            workspace_id: v.workspace_id,
            api_key: v.api_key,
            example_name: v.example_name,
            note: v.note,
            created_at: v.created_at,
          }))
        return typeof limit === 'number' ? matches.slice(0, limit) : matches
      }

      case HOST_IPC_COMMANDS.exampleVersionSnapshot: {
        const workspaceId = String(args.workspaceId ?? '')
        const apiKey = String(args.apiKey ?? '')
        const stub = args.stub as ExampleStub
        const note = typeof args.note === 'string' ? args.note : ''
        const entry = requireWorkspace(workspaceId)
        const record: ExampleVersionRecord = {
          id: versionSeq++,
          workspace_id: workspaceId,
          api_key: apiKey,
          example_name: stub.name,
          stub: cloneDeep(stub),
          note,
          created_at: nowUtcIso(),
        }
        entry.versions.push(record)
        const summary: ExampleVersionSummary = {
          id: record.id,
          workspace_id: record.workspace_id,
          api_key: record.api_key,
          example_name: record.example_name,
          note: record.note,
          created_at: record.created_at,
        }
        return summary
      }

      case HOST_IPC_COMMANDS.exampleVersionRollback: {
        const workspaceId = String(args.workspaceId ?? '')
        const versionId = Number(args.versionId)
        const entry = requireWorkspace(workspaceId)
        const found = entry.versions.find((v) => v.id === versionId)
        if (!found) {
          throw hostError(
            'desktop.not_found',
            `未找到示例快照 #${versionId}`,
            `Example version #${versionId} not found`,
          )
        }
        const targetApi = entry.snapshot.project.apis.find(
          (api) => canonicalApiKey(api) === found.api_key,
        )
        if (targetApi) {
          const idx = targetApi.examples.findIndex((ex) => ex.name === found.example_name)
          if (idx >= 0) {
            targetApi.examples[idx] = cloneDeep(found.stub)
          } else {
            targetApi.examples.push(cloneDeep(found.stub))
          }
        }
        return cloneDeep(entry.snapshot)
      }

      case HOST_IPC_COMMANDS.debugCancelRequest: {
        return false
      }

      case HOST_IPC_COMMANDS.debugHistoryList: {
        const query = (args.query as DebugHistoryQuery | undefined) ?? {}
        const limit = Math.max(1, Math.min(500, query.limit ?? 100))
        const methodFilter = query.method?.trim().toUpperCase() || ''
        const searchFilter = query.search?.trim().toLowerCase() || ''
        return demoDebugHistory
          .filter((rec) => {
            if (!matchesHistoryBucket(rec, query.workspace_id)) return false
            if (methodFilter && rec.method.toUpperCase() !== methodFilter) return false
            if (
              searchFilter &&
              !rec.url.toLowerCase().includes(searchFilter) &&
              !rec.method.toLowerCase().includes(searchFilter)
            ) {
              return false
            }
            return true
          })
          .sort(compareHistoryDesc)
          .slice(0, limit)
          .map((rec) => cloneDeep(rec))
      }

      case HOST_IPC_COMMANDS.debugHistoryDelete: {
        const id = String(args.id ?? '')
        const beforeLen = demoDebugHistory.length
        demoDebugHistory = demoDebugHistory.filter((rec) => rec.id !== id)
        return demoDebugHistory.length < beforeLen
      }

      case HOST_IPC_COMMANDS.debugHistoryClear: {
        const removed = demoDebugHistory.filter((rec) => matchesHistoryBucket(rec, args.workspaceId))
        demoDebugHistory = demoDebugHistory.filter((rec) => !matchesHistoryBucket(rec, args.workspaceId))
        return removed.length
      }

      case HOST_IPC_COMMANDS.debugHistoryClearReturning: {
        const removed = demoDebugHistory
          .filter((rec) => matchesHistoryBucket(rec, args.workspaceId))
          .sort(compareHistoryDesc)
          .map((rec) => cloneDeep(rec))
        demoDebugHistory = demoDebugHistory.filter((rec) => !matchesHistoryBucket(rec, args.workspaceId))
        return removed
      }

      case HOST_IPC_COMMANDS.debugHistoryRestore: {
        const records = Array.isArray(args.records) ? (args.records as DebugHistoryRecord[]) : []
        const byId = new Map(demoDebugHistory.map((rec) => [rec.id, rec]))
        let restored = 0
        for (const rec of records) {
          if (!rec || typeof rec.id !== 'string' || !rec.id.trim()) continue
          byId.set(rec.id, cloneDeep(rec))
          restored += 1
        }
        demoDebugHistory = Array.from(byId.values())
        return restored
      }

      case HOST_IPC_COMMANDS.debugHistoryDeleteBatch: {
        const ids = Array.isArray(args.ids) ? args.ids : []
        const idSet = new Set(
          ids
            .map((raw) => (typeof raw === 'string' ? raw.trim() : ''))
            .filter((id) => id.length > 0),
        )
        if (idSet.size === 0) return 0
        const beforeLen = demoDebugHistory.length
        demoDebugHistory = demoDebugHistory.filter((rec) => !idSet.has(rec.id))
        return beforeLen - demoDebugHistory.length
      }

      case HOST_IPC_COMMANDS.debugSaveResponseFile: {
        const text = typeof args.bodyText === 'string' ? args.bodyText : ''
        return text.length
      }

      case HOST_IPC_COMMANDS.debugApplyExtractedVars: {
        return []
      }

      case HOST_IPC_COMMANDS.debugExecuteHttp: {
        const req = args.req as DebugHttpRequest
        const bodyObj: JsonValue = {
          preview: true,
          method: req.method.toUpperCase(),
          url: req.url,
          timestamp: nowUtcIso(),
        }
        const bodyText = JSON.stringify(bodyObj, null, 2)
        const status = 200
        const assertions = (req.assertions ?? []).map((spec) => {
          const passed =
            spec.target === 'status' && spec.operator === 'equalTo'
              ? Number(spec.expected) === status
              : true
          return {
            target: spec.target,
            operator: spec.operator,
            expected: spec.expected ?? null,
            actual: spec.target === 'status' ? status : bodyObj,
            passed,
            message_zh: passed ? '断言通过' : '断言失败',
            message_en: passed ? 'Assertion passed' : 'Assertion failed',
          }
        })
        const result: DebugHttpResult = {
          status,
          final_url: req.url,
          headers: { 'content-type': 'application/json', 'x-simmock-preview': 'browser-demo' },
          body_text: bodyText,
          body_json: bodyObj,
          body_size_bytes: bodyText.length,
          timings: { dns_ms: 1.2, tcp_ms: 2.1, tls_ms: 0, ttfb_ms: 6.4, download_ms: 1.1, total_ms: 10.8 },
          assertions,
          assertions_passed: assertions.every((a) => a.passed),
        }
        if (req.workspace_id && activeMocks.has(req.workspace_id)) {
          const mockStatus = activeMocks.get(req.workspace_id)!
          mockStatus.request_count += 1
          const entry = workspaces.get(req.workspace_id)
          const logRow: RequestLogRecord = {
            id: `demo-log-${Date.now()}-${logSeq++}`,
            workspace_id: req.workspace_id,
            port: mockStatus.port,
            protocol: 'http',
            method: req.method.toUpperCase(),
            path: req.url,
            status_code: status,
            latency_ms: result.timings.total_ms,
            match_source: 'stub',
            matched_api_key: null,
            matched_example_name: 'Browser Preview',
            request_headers: req.headers ?? {},
            response_headers: result.headers,
            request_preview: req.body ?? '',
            response_preview: bodyText,
            timestamp_utc: nowUtcIso(),
          }
          entry?.logs.unshift(logRow)
          emitEvent(EVENT_MOCK_TRAFFIC, {
            workspace_id: req.workspace_id,
            request_count: mockStatus.request_count,
            event: {
              id: logRow.id,
              port: logRow.port,
              protocol: 'http',
              method: logRow.method,
              path: logRow.path,
              status_code: logRow.status_code,
              latency_ms: logRow.latency_ms,
              match_source: 'stub',
              matched_api_key: logRow.matched_api_key,
              matched_example_name: logRow.matched_example_name,
              request_headers: logRow.request_headers,
              response_headers: logRow.response_headers,
              request_preview: logRow.request_preview,
              response_preview: logRow.response_preview,
              timestamp_utc: logRow.timestamp_utc,
            },
          } satisfies WorkspaceTrafficNotification)
        }
        return result
      }

      case HOST_IPC_COMMANDS.debugExecuteGraphQl: {
        const req = args.req as DebugGraphQlRequest
        const data: JsonValue = {
          preview: true,
          operationName: req.operation_name ?? null,
        }
        const rawBody = JSON.stringify({ data }, null, 2)
        const result: DebugGraphQlResult = {
          status: 200,
          headers: { 'content-type': 'application/json' },
          data,
          errors: [],
          extensions: null,
          raw_body: rawBody,
          timings: { dns_ms: 1, tcp_ms: 1.5, tls_ms: 0, ttfb_ms: 5, download_ms: 0.8, total_ms: 8.3 },
        }
        return result
      }

      case HOST_IPC_COMMANDS.debugExecuteSse: {
        const events: SseReceivedEvent[] = [
          { event: 'message', id: '1', data: '{"step":1,"preview":true}', retry_ms: null },
          { event: 'done', id: '2', data: '{"step":2,"completed":true}', retry_ms: null },
        ]
        for (const ev of events) {
          notifyChannel(args.onEvent, ev)
        }
        const result: SseStreamResult = {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          events,
          timed_out: false,
          truncated_by_max_events: false,
          total_ms: 14.2,
        }
        return result
      }

      case HOST_IPC_COMMANDS.debugExecuteWs: {
        const req = args.req as DebugWsRequest
        const received: WsFrameMessage[] = [
          { frame_type: 'text', payload: '{"event":"connected","preview":true}' },
          ...(req.outbound_frames ?? []).map((frame) => ({
            frame_type: frame.frame_type || 'text',
            payload: `echo:${frame.payload}`,
          })),
        ]
        for (const frame of received) {
          notifyChannel(args.onEvent, frame)
        }
        const result: WsSessionResult = {
          status_code: 101,
          negotiated_subprotocol: pickDemoNegotiatedSubprotocol(req.subprotocols, req.headers),
          response_headers: { upgrade: 'websocket' },
          received_frames: received,
          closed_cleanly: true,
          timed_out: false,
          total_ms: 12.6,
        }
        return result
      }

      case HOST_IPC_COMMANDS.debugWsConnect: {
        const req = args.req as DebugWsConnectRequest
        const sessionId = req.session_id?.trim() || `ws-demo-${Date.now()}`
        demoWsSessions.set(sessionId, { onEvent: args.onEvent })
        notifyChannel(args.onEvent, {
          kind: 'frame',
          session_id: sessionId,
          frame: { frame_type: 'text', payload: '{"event":"connected","preview":true}' },
        } satisfies DebugWsLiveEvent)
        const response: DebugWsConnectResponse = {
          session_id: sessionId,
          status_code: 101,
          negotiated_subprotocol: pickDemoNegotiatedSubprotocol(req.subprotocols, req.headers),
          response_headers: { upgrade: 'websocket', connection: 'Upgrade' },
          handshake_ms: 8.4,
        }
        return response
      }

      case HOST_IPC_COMMANDS.debugWsSend: {
        const req = args.req as DebugWsSendRequest
        const session = demoWsSessions.get(req.session_id)
        if (!session) {
          throw hostError(
            'ws.not_connected',
            'WebSocket 尚未连接或已断开',
            'WebSocket is not connected',
          )
        }
        const sent: WsFrameMessage = {
          frame_type: req.frame.frame_type || 'text',
          payload: req.frame.payload,
        }
        notifyChannel(session.onEvent, {
          kind: 'frame',
          session_id: req.session_id,
          frame: {
            frame_type: sent.frame_type,
            payload: `echo:${sent.payload}`,
          },
        } satisfies DebugWsLiveEvent)
        return sent
      }

      case HOST_IPC_COMMANDS.debugWsDisconnect: {
        const sessionId = String(args.sessionId ?? '').trim()
        const session = demoWsSessions.get(sessionId)
        if (!session) {
          return false
        }
        demoWsSessions.delete(sessionId)
        notifyChannel(session.onEvent, {
          kind: 'closed',
          session_id: sessionId,
          closed_cleanly: true,
          code: 1000,
          reason: null,
        } satisfies DebugWsLiveEvent)
        return true
      }

      case HOST_IPC_COMMANDS.debugExecuteGrpc: {
        const req = args.req as DebugGrpcCommandRequest
        const result: DebugGrpcResult = {
          http_status: 200,
          grpc_status: 0,
          grpc_status_name: 'OK',
          grpc_message: null,
          response_headers: { 'content-type': 'application/grpc' },
          response_trailers: { 'grpc-status': '0' },
          response_messages: [
            {
              message: `Hello from ${req.service}/${req.method_name} (browser preview)`,
            },
          ],
          total_ms: 9.4,
        }
        return result
      }

      case HOST_IPC_COMMANDS.protoInspect: {
        const result: ProtoInspectResult = [
          {
            full_name: 'demo.Greeter',
            name: 'Greeter',
            methods: [
              {
                name: 'SayHello',
                full_name: '/demo.Greeter/SayHello',
                input_type: 'demo.HelloRequest',
                output_type: 'demo.HelloReply',
                call_type: 'unary',
              },
              {
                name: 'StreamGreetings',
                full_name: '/demo.Greeter/StreamGreetings',
                input_type: 'demo.HelloRequest',
                output_type: 'demo.HelloReply',
                call_type: 'server_streaming',
              },
            ],
          },
        ]
        return result
      }

      case HOST_IPC_COMMANDS.templateListFunctions: {
        const demoFunctions: TemplateFunctionMeta[] = [
          {
            name: 'random_int',
            category: 'random',
            signature: 'random_int(min, max)',
            returns: 'any',
            description: '生成闭区间 [min, max] 内的随机整数',
            description_en: 'Generates a random integer within the inclusive range [min, max]',
            example: '${random_int(min, max)}',
            default_args: '1, 100',
          },
          {
            name: 'random_float',
            category: 'random',
            signature: 'random_float(min, max)',
            returns: 'any',
            description: '生成区间 [min, max] 内的随机浮点数',
            description_en: 'Generates a random floating-point number within [min, max]',
            example: '${random_float(min, max)}',
            default_args: '0, 1',
          },
          {
            name: 'random_str',
            category: 'random',
            signature: 'random_str(length)',
            returns: 'any',
            description: '生成指定长度的字母数字随机字符串',
            description_en: 'Generates an alphanumeric random string of the specified length',
            example: '${random_str(length)}',
            default_args: '8',
          },
          {
            name: 'random_bool',
            category: 'random',
            signature: 'random_bool()',
            returns: 'any',
            description: '随机返回布尔值 true 或 false',
            description_en: 'Returns a random boolean value (true or false)',
            example: '${random_bool()}',
          },
          {
            name: 'random_choice',
            category: 'random',
            signature: 'random_choice(items)',
            returns: 'any',
            description: '从非空数组中随机选取一个元素',
            description_en: 'Picks one random element from a non-empty array',
            example: '${random_choice(items)}',
            default_args: "['a', 'b']",
          },
          {
            name: 'uuid',
            category: 'id',
            signature: 'uuid()',
            returns: 'any',
            description: '生成标准 36 位带连字符的 UUID 字符串',
            description_en: 'Generates a canonical 36-character hyphenated UUID string',
            example: '${uuid()}',
          },
          {
            name: 'uuid_short',
            category: 'id',
            signature: 'uuid_short()',
            returns: 'any',
            description: '生成 32 位无连字符的小写十六进制 UUID 字符串',
            description_en: 'Generates a compact 32-character lowercase hex UUID string without hyphens',
            example: '${uuid_short()}',
          },
          {
            name: 'snowflake',
            category: 'id',
            signature: 'snowflake()',
            returns: 'any',
            description: '生成引擎实例内严格单调递增的 64 位数字 ID 字符串',
            description_en: 'Generates a strictly monotonic 64-bit numeric ID string',
            example: '${snowflake()}',
          },
          {
            name: 'now',
            category: 'time',
            signature: 'now()',
            returns: 'any',
            description: '返回当前 UTC Unix 秒级时间戳',
            description_en: 'Returns the current Unix epoch timestamp in seconds',
            example: '${now()}',
          },
          {
            name: 'now_ms',
            category: 'time',
            signature: 'now_ms()',
            returns: 'any',
            description: '返回当前 UTC Unix 毫秒级时间戳',
            description_en: 'Returns the current Unix epoch timestamp in milliseconds',
            example: '${now_ms()}',
          },
          {
            name: 'now_iso',
            category: 'time',
            signature: 'now_iso()',
            returns: 'any',
            description: '返回当前 UTC RFC3339 / ISO-8601 时间字符串',
            description_en: 'Returns the current UTC timestamp formatted as RFC3339 / ISO-8601',
            example: '${now_iso()}',
          },
          {
            name: 'date_format',
            category: 'time',
            signature: 'date_format(ts, fmt)',
            returns: 'any',
            description: '将 Unix 秒级时间戳按指定 strftime 格式格式化为 UTC 字符串',
            description_en: 'Formats a Unix epoch timestamp using strftime',
            example: '${date_format(ts, fmt)}',
            default_args: "now(), '%Y-%m-%d'",
          },
          {
            name: 'md5',
            category: 'encode',
            signature: 'md5(str)',
            returns: 'any',
            description: '计算字符串的小写十六进制 MD5 摘要',
            description_en: 'Computes the lowercase hexadecimal MD5 digest of a string',
            example: '${md5(str)}',
            default_args: "'hello'",
          },
          {
            name: 'sha256',
            category: 'encode',
            signature: 'sha256(str)',
            returns: 'any',
            description: '计算字符串的小写十六进制 SHA-256 摘要',
            description_en: 'Computes the lowercase hexadecimal SHA-256 digest of a string',
            example: '${sha256(str)}',
            default_args: "'hello'",
          },
          {
            name: 'base64_encode',
            category: 'encode',
            signature: 'base64_encode(str)',
            returns: 'any',
            description: '将 UTF-8 字符串编码为标准 Base64 字符串',
            description_en: 'Encodes a UTF-8 string into standard Base64',
            example: '${base64_encode(str)}',
            default_args: "'hello'",
          },
          {
            name: 'url_encode',
            category: 'encode',
            signature: 'url_encode(str)',
            returns: 'any',
            description: '按 RFC 3986 对字符串执行全量百分号编码',
            description_en: 'Percent-encodes reserved URL characters according to RFC 3986',
            example: '${url_encode(str)}',
            default_args: "'hello world'",
          },
          {
            name: 'default',
            category: 'utils',
            signature: 'default(val, fallback)',
            returns: 'any',
            description: '当值未定义或为 null 时返回兜底值 fallback',
            description_en: 'Returns fallback when the value is undefined or null',
            example: '${default(val, fallback)}',
            default_args: "vars.global.key, 'fallback'",
          },
          {
            name: 'json_dumps',
            category: 'utils',
            signature: 'json_dumps(val)',
            returns: 'any',
            description: '将任意 JSON 值序列化为紧凑 JSON 字符串',
            description_en: 'Serializes any value into a compact JSON string',
            example: '${json_dumps(val)}',
            default_args: "{'a': 1}",
          },
          {
            name: 'faker.name',
            category: 'faker',
            signature: 'faker.name()',
            returns: 'str',
            description: '按当前语种姓名习惯生成完整姓名',
            description_en: 'Generate a localized full name following the active locale conventions',
            example: '${faker.name()}',
          },
          {
            name: 'faker.email',
            category: 'faker',
            signature: 'faker.email()',
            returns: 'str',
            description: '生成合法的纯 ASCII 小写电子邮箱地址',
            description_en: 'Generate a valid lowercase ASCII email address',
            example: '${faker.email()}',
          },
          {
            name: 'faker.phone',
            category: 'faker',
            signature: 'faker.phone()',
            returns: 'str',
            description: '按当前语种地区号码格式生成电话号码',
            description_en: 'Generate a localized telephone number formatted for the active locale',
            example: '${faker.phone()}',
          },
          {
            name: 'faker.mobile',
            category: 'faker',
            signature: 'faker.mobile(operator?)',
            returns: 'str',
            description: '生成 11 位中国大陆手机号（仅 zh_CN 语种）',
            description_en: 'Generate an 11-digit mainland China mobile number (zh_CN only)',
            example: '${faker.mobile(operator?)}',
            cn_only: true,
          },
          {
            name: 'faker.id_card_cn',
            category: 'faker',
            signature: 'faker.id_card_cn()',
            returns: 'str',
            description: '生成符合 GB11643 校验位的 18 位中国大陆身份证号（仅 zh_CN 语种）',
            description_en: 'Generate an 18-character mainland China ID card number (zh_CN only)',
            example: '${faker.id_card_cn()}',
            cn_only: true,
          },
          {
            name: 'faker.bank_card_cn',
            category: 'faker',
            signature: 'faker.bank_card_cn(length?)',
            returns: 'str',
            description: '生成符合 Luhn 校验位的银联银行卡号（仅 zh_CN 语种）',
            description_en: 'Generate a UnionPay bank card number passing Luhn checksum (zh_CN only)',
            example: '${faker.bank_card_cn(length?)}',
            cn_only: true,
          },
          {
            name: 'faker.uuid',
            category: 'faker',
            signature: 'faker.uuid()',
            returns: 'str',
            description: '生成 36 位小写随机十六进制标准 UUID',
            description_en: 'Generate a 36-character lowercase standard UUID',
            example: '${faker.uuid()}',
          },
          {
            name: 'faker.city',
            category: 'faker',
            signature: 'faker.city()',
            returns: 'str',
            description: '按当前语种生成城市名称',
            description_en: 'Generate a localized city name',
            example: '${faker.city()}',
          },
          {
            name: 'faker.address',
            category: 'faker',
            signature: 'faker.address()',
            returns: 'str',
            description: '按当前语种格式生成街道与门牌完整地址',
            description_en: 'Generate a localized street address',
            example: '${faker.address()}',
          },
          {
            name: 'faker.company',
            category: 'faker',
            signature: 'faker.company()',
            returns: 'str',
            description: '按当前语种生成公司或机构名称',
            description_en: 'Generate a localized company or organization name',
            example: '${faker.company()}',
          },
          {
            name: 'faker.ipv4',
            category: 'faker',
            signature: 'faker.ipv4()',
            returns: 'str',
            description: '生成合法的点分四段 IPv4 地址',
            description_en: 'Generate a dotted-quad IPv4 address',
            example: '${faker.ipv4()}',
          },
        ]
        return demoFunctions
      }

      case HOST_IPC_COMMANDS.templatePreview: {
        const req = args.req as TemplatePreviewRequest
        return previewTemplateInMemory(req.template_source, req.context ?? {})
      }

      case HOST_IPC_COMMANDS.matcherTemplatize: {
        const req = args.req as TemplatizeRequest
        return templatizeValueInMemory(req.input)
      }

      case HOST_IPC_COMMANDS.matcherSchemaDiff: {
        const req = args.req as SchemaDiffRequest
        const diffs = computeSchemaDiffInMemory(
          req.expected,
          req.actual,
          Boolean(req.options?.report_extra_fields),
        )
        const report: SchemaDiffResult = {
          clean: diffs.length === 0,
          diff_count: diffs.length,
          diffs,
        }
        return report
      }

      case HOST_IPC_COMMANDS.bankTestDatasource: {
        const workspaceId = String(args.workspaceId ?? '')
        const datasourceKey = String(args.datasourceKey ?? '')
        const entry = requireWorkspace(workspaceId)
        const ds = entry.snapshot.project.bank.datasources.find((d) => d.key === datasourceKey)
        if (!ds) {
          throw hostError(
            'desktop.not_found',
            `未找到数据源 \`${datasourceKey}\``,
            `Datasource \`${datasourceKey}\` not found`,
          )
        }
        const health: DataSourceHealthReport = {
          datasource_key: ds.key,
          db_type: ds.db_type,
          ok: true,
          latency_ms: 4.5,
        }
        return health
      }

      case HOST_IPC_COMMANDS.bankExecuteOperation: {
        const req = args.req as BankOperationExecuteRequest
        const entry = requireWorkspace(req.workspace_id)
        const op = entry.snapshot.project.bank.operations.find((o) => o.key === req.operation_key)
        if (!op) {
          throw hostError(
            'desktop.not_found',
            `未找到数据银行操作 \`${req.operation_key}\``,
            `Data Bank operation \`${req.operation_key}\` not found`,
          )
        }
        const result: BankOperationResult = {
          operation_key: op.key,
          datasource_key: op.datasource_key,
          op_type: op.op_type,
          sql:
            op.op_type === 'db_query'
              ? {
                  dialect: 'sqlite',
                  columns: ['order_count'],
                  rows: [{ order_count: 42 }],
                  row_count: 1,
                  truncated: false,
                  affected_rows: 0,
                  last_insert_id: null,
                  duration_ms: 3.2,
                }
              : null,
          redis:
            op.op_type === 'redis_cmd'
              ? { command: op.redis_command ?? 'PING', value: 'PONG', duration_ms: 1.4 }
              : null,
          result_json: op.op_type === 'db_query' ? { rows: [{ order_count: 42 }] } : 'PONG',
          captured_vars: {},
          duration_ms: 3.5,
        }
        return result
      }

      case HOST_IPC_COMMANDS.scenarioExecute: {
        const req = args.req as ScenarioExecuteRequest
        const entry = requireWorkspace(req.workspace_id)
        const scenario = entry.snapshot.project.scenarios.find((s) => s.id === req.scenario_id)
        if (!scenario) {
          throw hostError(
            'desktop.not_found',
            `未找到场景 \`${req.scenario_id}\``,
            `Scenario \`${req.scenario_id}\` not found`,
          )
        }
        const bundle: ScenarioExecutionBundle = {
          report: {
            scenario_id: scenario.id,
            scenario_name: scenario.name,
            env_slug: req.env_slug ?? entry.snapshot.record.active_env_slug ?? 'local-mock',
            passed: true,
            duration_ms: 15.6,
            setup_results: [],
            main_results: scenario.main_steps.map((step) => ({
              step_id: step.id,
              phase: 'main',
              kind: step.kind,
              target: step.api_key ?? step.operation_key ?? step.var_name ?? 'delay',
              passed: true,
              duration_ms: 10.2,
              status_code: step.kind === 'api_call' ? 200 : null,
              grpc_status: null,
              bytes_sent: 64,
              bytes_received: 256,
              assertions: [],
              extracted_vars: {},
              error: null,
            })),
            teardown_results: [],
            final_vars: { ...(req.override_vars ?? {}) },
            failed_assertions: 0,
            error: null,
            main_bank_ops: [],
          },
          main_bank_op_warnings: [],
        }
        return bundle
      }

      case HOST_IPC_COMMANDS.loadStart: {
        const req = args.req as LoadStartRequest
        const entry = requireWorkspace(req.workspace_id)
        const plan = entry.snapshot.project.load_plans.find((p) => p.id === req.plan_id)
        if (!plan) {
          throw hostError(
            'desktop.not_found',
            `未找到压测方案 \`${req.plan_id}\``,
            `Load plan \`${req.plan_id}\` not found`,
          )
        }
        const runId = `demo-run-${runSeq++}`
        const sliceId = `slice-${runId}`
        const startedAt = nowUtcIso()
        const receipt: LoadStartReceipt = {
          run_id: runId,
          slice_id: sliceId,
          workspace_id: req.workspace_id,
          plan_id: plan.id,
          scenario_id: plan.scenario_id,
          main_bank_ops_warning: [],
          started_at_utc: startedAt,
        }
        const report: LoadReportEnvelope = {
          format: LOAD_REPORT_FORMAT,
          report_id: `report-${runId}`,
          project_code: entry.snapshot.project.project.code,
          plan_id: plan.id,
          scenario_id: plan.scenario_id,
          source: 'desktop',
          started_at: startedAt,
          ended_at: nowUtcIso(),
          summary: {
            total_requests: 100,
            success_requests: 100,
            failed_requests: 0,
            avg_rps: 100,
            peak_rps: 120,
            latency_ms: { min: 2, avg: 8, p50: 7, p90: 12, p95: 15, p99: 21, p999: 28, max: 32 },
            error_breakdown: {},
          },
          sla_passed: true,
          sla_results: [],
          timeseries_1s: [{ second: 1, rps: 100, active_vus: plan.profile.max_vus, errors: 0, p99_ms: 21 }],
          hdr_histogram_b64: null,
        }
        entry.reports.unshift(report)
        notifyChannel<LoadStreamEvent>(args.onEvent, {
          type: 'started',
          run_id: runId,
          slice_id: sliceId,
          main_bank_ops_warning: [],
          started_at_utc: startedAt,
        })
        notifyChannel<LoadStreamEvent>(args.onEvent, {
          type: 'tick',
          run_id: runId,
          tick: {
            slice_id: sliceId,
            elapsed_ms: 1000,
            active_vus: plan.profile.max_vus,
            requests_total: 100,
            requests_failed: 0,
            rps: 100,
            p50_ms: 7,
            p90_ms: 12,
            p95_ms: 15,
            p99_ms: 21,
            bytes_sent: 6400,
            bytes_received: 25600,
          },
        })
        notifyChannel<LoadStreamEvent>(args.onEvent, {
          type: 'completed',
          run_id: runId,
          report,
          main_bank_ops_warning: [],
        })
        return receipt
      }

      case HOST_IPC_COMMANDS.loadStop: {
        const runId = String(args.runId ?? '')
        return activeRuns.delete(runId)
      }

      case HOST_IPC_COMMANDS.loadActiveRuns: {
        return Array.from(activeRuns.values()).map((r) => cloneDeep(r))
      }

      case HOST_IPC_COMMANDS.loadReportsList: {
        const workspaceId = String(args.workspaceId ?? '')
        const planId = typeof args.planId === 'string' ? args.planId : null
        const limit = typeof args.limit === 'number' ? args.limit : 50
        const entry = requireWorkspace(workspaceId)
        const rows: LoadReportSummaryRow[] = entry.reports
          .filter((r) => !planId || r.plan_id === planId)
          .slice(0, limit)
          .map((r) => ({
            report_id: r.report_id,
            workspace_id: workspaceId,
            project_code: r.project_code,
            plan_id: r.plan_id,
            scenario_id: r.scenario_id,
            source: r.source,
            sla_passed: r.sla_passed,
            avg_rps: r.summary.avg_rps,
            peak_rps: r.summary.peak_rps,
            p99_ms: r.summary.latency_ms.p99,
            error_rate:
              r.summary.total_requests > 0
                ? r.summary.failed_requests / r.summary.total_requests
                : 0,
            started_at: r.started_at,
            ended_at: r.ended_at,
          }))
        return rows
      }

      case HOST_IPC_COMMANDS.loadReportGet: {
        const workspaceId = String(args.workspaceId ?? '')
        const reportId = String(args.reportId ?? '')
        const entry = requireWorkspace(workspaceId)
        const found = entry.reports.find((r) => r.report_id === reportId)
        if (!found) {
          throw hostError('desktop.not_found', `未找到压测报告 \`${reportId}\``, `Load report \`${reportId}\` not found`)
        }
        return cloneDeep(found)
      }

      case HOST_IPC_COMMANDS.loadReportDelete: {
        const workspaceId = String(args.workspaceId ?? '')
        const reportId = String(args.reportId ?? '')
        const entry = requireWorkspace(workspaceId)
        const idx = entry.reports.findIndex((r) => r.report_id === reportId)
        if (idx < 0) return false
        entry.reports.splice(idx, 1)
        return true
      }

      case HOST_IPC_COMMANDS.loadReportsCompare: {
        const workspaceId = String(args.workspaceId ?? '')
        const baselineId = String(args.baselineReportId ?? '')
        const candidateId = String(args.candidateReportId ?? '')
        const entry = requireWorkspace(workspaceId)
        const base = entry.reports.find((r) => r.report_id === baselineId)
        const cand = entry.reports.find((r) => r.report_id === candidateId)
        if (!base || !cand) {
          throw hostError('desktop.not_found', '对比的压测报告不存在', 'Load report for comparison not found')
        }
        const baseErr =
          base.summary.total_requests > 0
            ? base.summary.failed_requests / base.summary.total_requests
            : 0
        const candErr =
          cand.summary.total_requests > 0
            ? cand.summary.failed_requests / cand.summary.total_requests
            : 0
        const comparison: LoadReportComparison = {
          baseline_report_id: base.report_id,
          candidate_report_id: cand.report_id,
          baseline_sla_passed: base.sla_passed,
          candidate_sla_passed: cand.sla_passed,
          avg_rps: createMetricDelta(base.summary.avg_rps, cand.summary.avg_rps),
          peak_rps: createMetricDelta(base.summary.peak_rps, cand.summary.peak_rps),
          latency_avg_ms: createMetricDelta(base.summary.latency_ms.avg, cand.summary.latency_ms.avg),
          p50_ms: createMetricDelta(base.summary.latency_ms.p50, cand.summary.latency_ms.p50),
          p90_ms: createMetricDelta(base.summary.latency_ms.p90, cand.summary.latency_ms.p90),
          p95_ms: createMetricDelta(base.summary.latency_ms.p95, cand.summary.latency_ms.p95),
          p99_ms: createMetricDelta(base.summary.latency_ms.p99, cand.summary.latency_ms.p99),
          p999_ms: createMetricDelta(base.summary.latency_ms.p999, cand.summary.latency_ms.p999),
          error_rate: createMetricDelta(baseErr, candErr),
        }
        return comparison
      }

      case HOST_IPC_COMMANDS.syncComputePlan: {
        const workspaceId = String(args.workspaceId ?? '')
        const includeLocalEnvs = Boolean(args.includeLocalEnvs)
        const entry = requireWorkspace(workspaceId)
        const skippedLocalEnvs = includeLocalEnvs
          ? []
          : entry.snapshot.project.environments
              .filter((e) => e.scope === 'local')
              .map((e) => e.slug)
        const items: SyncItemDiff[] = []
        const plan: SyncPlan = {
          items,
          unchanged_count: entry.snapshot.project.apis.length,
          push_count: 0,
          pull_count: 0,
          converged_count: 0,
          conflict_count: 0,
          skipped_local_envs: skippedLocalEnvs,
        }
        return plan
      }

      case HOST_IPC_COMMANDS.syncPull: {
        const workspaceId = String(args.workspaceId ?? '')
        const serverUrl = String(args.serverUrl ?? '').trim()
        const projectId = String(args.projectId ?? '').trim()
        const entry = requireWorkspace(workspaceId)
        if (serverUrl) {
          entry.snapshot.record.remote_server_url = serverUrl.replace(/\/+$/, '')
        }
        if (projectId) {
          entry.snapshot.record.remote_project_id = projectId
        }
        if (serverUrl || projectId) {
          entry.snapshot.record.updated_at = nowUtcIso()
        }
        return cloneDeep(entry.snapshot.project)
      }

      case HOST_IPC_COMMANDS.syncPush: {
        const workspaceId = String(args.workspaceId ?? '')
        const includeLocalEnvs = Boolean(args.includeLocalEnvs)
        const entry = requireWorkspace(workspaceId)
        validateProjectSecretsInMemory(entry.snapshot.project)
        const skippedLocalEnvs = includeLocalEnvs
          ? []
          : entry.snapshot.project.environments
              .filter((e) => e.scope === 'local')
              .map((e) => e.slug)
        const updatedBaseHashes = computeDemoEntityHashes(entry.snapshot.project, includeLocalEnvs)
        entry.snapshot.record.last_sync_hashes_json = JSON.stringify(updatedBaseHashes)
        entry.snapshot.record.updated_at = nowUtcIso()
        const outcome: SyncPushOutcome = {
          plan: {
            items: [],
            unchanged_count: entry.snapshot.project.apis.length,
            push_count: 0,
            pull_count: 0,
            converged_count: 0,
            conflict_count: 0,
            skipped_local_envs: skippedLocalEnvs,
          },
          pushed: true,
          updated_base_hashes: updatedBaseHashes,
          server_response: { ok: true, preview: true },
        }
        return outcome
      }

      case HOST_IPC_COMMANDS.syncCommitResolution: {
        const req = args.req as SyncResolutionRequest
        const entry = requireWorkspace(req.workspace_id)
        validateProjectSecretsInMemory(req.merged_project)
        validateProjectSecretsInMemory(req.remote_project)

        const merged = cloneDeep(req.merged_project)
        const remoteManaged = req.remote_project.bank.datasources.filter(
          (ds) => ds.managed_by_server,
        )
        if (remoteManaged.length > 0) {
          const managedKeys = new Set(remoteManaged.map((ds) => ds.key))
          merged.bank.datasources = [
            ...merged.bank.datasources.filter((ds) => !managedKeys.has(ds.key)),
            ...remoteManaged.map((ds) => cloneDeep(ds)),
          ]
          validateProjectSecretsInMemory(merged)
        }

        let nextHashes: Record<string, string> = {}
        try {
          const parsed: unknown = JSON.parse(entry.snapshot.record.last_sync_hashes_json || '{}')
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            nextHashes = { ...(parsed as Record<string, string>) }
          }
        } catch {
          nextHashes = {}
        }

        const remoteHashes = computeDemoEntityHashes(req.remote_project, req.include_local_envs)
        for (const key of new Set(req.acknowledged_entity_keys)) {
          if (key in remoteHashes) {
            nextHashes[key] = remoteHashes[key]
          } else {
            delete nextHashes[key]
          }
        }

        entry.snapshot.project = merged
        entry.snapshot.record = {
          ...entry.snapshot.record,
          project_code: merged.project.code,
          name: merged.project.name,
          last_sync_hashes_json: JSON.stringify(nextHashes),
          updated_at: nowUtcIso(),
        }
        const running = activeMocks.get(req.workspace_id)
        if (running) {
          running.project_code = merged.project.code
          running.name = merged.project.name
          entry.snapshot.mock_status = cloneDeep(running)
        }
        return cloneDeep(entry.snapshot)
      }

      case HOST_IPC_COMMANDS.secretSet: {
        const scope = String(args.scope ?? '').trim()
        const key = String(args.key ?? '').trim()
        const value = String(args.value ?? '')
        if (!scope || !key) {
          throw hostError('desktop.invalid_input', '凭据作用域与键名不能为空', 'Secret scope and key must not be empty')
        }
        let bucket = secretsVault.get(scope)
        if (!bucket) {
          bucket = new Map<string, string>()
          secretsVault.set(scope, bucket)
        }
        bucket.set(key, value)
        return false
      }

      case HOST_IPC_COMMANDS.secretDelete: {
        const scope = String(args.scope ?? '').trim()
        const key = String(args.key ?? '').trim()
        secretsVault.get(scope)?.delete(key)
        return undefined
      }

      case HOST_IPC_COMMANDS.secretListKeys: {
        const scope = String(args.scope ?? '').trim()
        const bucket = secretsVault.get(scope)
        return bucket ? Array.from(bucket.keys()).sort() : []
      }

      case HOST_IPC_COMMANDS.secretHas: {
        const scope = String(args.scope ?? '').trim()
        const key = String(args.key ?? '').trim()
        return Boolean(secretsVault.get(scope)?.has(key))
      }

      case HOST_IPC_COMMANDS.getPlatformInfo: {
        const info: PlatformInfo = {
          os: detectPlatformOs(),
          keyring_fallback_active: true,
        }
        return info
      }

      case HOST_IPC_COMMANDS.setWindowThemeBg:
      case HOST_IPC_COMMANDS.openLogsDir:
      case HOST_IPC_COMMANDS.updateTrayServices:
      case HOST_IPC_COMMANDS.setCloseBehavior:
      case HOST_IPC_COMMANDS.setAppLocale:
      case HOST_IPC_COMMANDS.appQuit:
        return undefined

      case HOST_IPC_COMMANDS.pickFolder:
      case HOST_IPC_COMMANDS.pickFile:
      case HOST_IPC_COMMANDS.saveFile:
        return null

      case HOST_IPC_COMMANDS.captureGetStatus:
        return { ...demoCaptureStatus }
      case HOST_IPC_COMMANDS.captureStart:
        demoCaptureStatus = {
          ...demoCaptureStatus,
          running: true,
          port: demoCaptureSettings.port,
          https_mitm_active: computeDemoMitmActive(),
        }
        emitDemo(EVENT_CAPTURE_STATUS_CHANGED, { ...demoCaptureStatus })
        return { ...demoCaptureStatus }
      case HOST_IPC_COMMANDS.captureStop:
        demoCaptureStatus = {
          ...demoCaptureStatus,
          running: false,
          system_proxy_enabled: false,
          pending_intercept_count: 0,
        }
        emitDemo(EVENT_CAPTURE_STATUS_CHANGED, { ...demoCaptureStatus })
        return { ...demoCaptureStatus }
      case HOST_IPC_COMMANDS.capturePauseRecording:
        demoCaptureStatus = { ...demoCaptureStatus, recording_paused: Boolean(args.paused) }
        emitDemo(EVENT_CAPTURE_STATUS_CHANGED, { ...demoCaptureStatus })
        return { ...demoCaptureStatus }
      case HOST_IPC_COMMANDS.captureGetSettings:
        return { ...demoCaptureSettings }
      case HOST_IPC_COMMANDS.captureUpdateSettings: {
        const next = (args.settings ?? demoCaptureSettings) as CaptureSettings
        demoCaptureSettings = cloneDeep(next)
        demoCaptureStatus = {
          ...demoCaptureStatus,
          port: next.port,
          bind_host: next.bind_host,
          breakpoint_scope: next.breakpoint_scope,
          https_mitm_active: computeDemoMitmActive(),
        }
        emitDemo(EVENT_CAPTURE_STATUS_CHANGED, { ...demoCaptureStatus })
        return { ...demoCaptureStatus }
      }
      case HOST_IPC_COMMANDS.captureSetSystemProxy: {
        const enabled = Boolean(args.enabled)
        demoCaptureStatus = {
          ...demoCaptureStatus,
          running: enabled ? true : demoCaptureStatus.running,
          port: demoCaptureSettings.port,
          system_proxy_enabled: enabled,
          https_mitm_active: computeDemoMitmActive(),
        }
        emitDemo(EVENT_CAPTURE_STATUS_CHANGED, { ...demoCaptureStatus })
        return { ...demoCaptureStatus }
      }
      case HOST_IPC_COMMANDS.captureDetectUpstreamProxy:
        return demoCaptureStatus.active_upstream_proxy
      case HOST_IPC_COMMANDS.captureProbeUpstreamProxy: {
        const proxyUrl = typeof args.proxyUrl === 'string' && args.proxyUrl.trim()
          ? args.proxyUrl.trim()
          : demoCaptureStatus.active_upstream_proxy
        return {
          proxy_url: proxyUrl,
          reachable: true,
          error: null,
        } satisfies UpstreamProxyProbeResult
      }
      case HOST_IPC_COMMANDS.captureCheckStaleProxySnapshot:
        return demoCaptureStatus.stale_proxy_snapshot
      case HOST_IPC_COMMANDS.captureRestoreStaleProxy:
      case HOST_IPC_COMMANDS.captureDismissStaleProxy:
        demoCaptureStatus = { ...demoCaptureStatus, stale_proxy_snapshot: null, system_proxy_enabled: false }
        emitDemo(EVENT_CAPTURE_STATUS_CHANGED, { ...demoCaptureStatus })
        return { ...demoCaptureStatus }
      case HOST_IPC_COMMANDS.captureGetCaInfo:
        return { ...demoCaInfo }
      case HOST_IPC_COMMANDS.captureCheckCaTrust:
        return demoCaInfo.trust_state
      case HOST_IPC_COMMANDS.captureRegenerateCa:
        demoCaInfo.exported = false
        return { ...demoCaInfo }
      case HOST_IPC_COMMANDS.captureExportCa:
        demoCaInfo.exported = true
        return { ...demoCaInfo }
      case HOST_IPC_COMMANDS.captureAddDomainRule: {
        const kind = String(args.listKind ?? args.list_kind ?? 'blacklist')
        const pattern = String(args.pattern ?? '').trim()
        if (pattern) {
          const targetKey =
            kind === 'whitelist'
              ? 'decrypt_whitelist'
              : kind === 'bypass'
                ? 'bypass_domains'
                : 'decrypt_blacklist'
          if (!demoCaptureSettings[targetKey].includes(pattern)) {
            demoCaptureSettings = {
              ...demoCaptureSettings,
              [targetKey]: [...demoCaptureSettings[targetKey], pattern],
            }
          }
        }
        return { ...demoCaptureSettings }
      }
      case HOST_IPC_COMMANDS.captureRemoveDomainRule: {
        const kind = String(args.listKind ?? args.list_kind ?? 'blacklist')
        const pattern = String(args.pattern ?? '').trim().toLowerCase()
        const targetKey =
          kind === 'whitelist'
            ? 'decrypt_whitelist'
            : kind === 'bypass'
              ? 'bypass_domains'
              : 'decrypt_blacklist'
        demoCaptureSettings = {
          ...demoCaptureSettings,
          [targetKey]: demoCaptureSettings[targetKey].filter((p) => p.toLowerCase() !== pattern),
        }
        return { ...demoCaptureSettings }
      }
      case HOST_IPC_COMMANDS.captureListBreakpoints:
        return [...demoCaptureBreakpoints]
      case HOST_IPC_COMMANDS.captureSaveBreakpoint: {
        const rule = args.rule as CaptureBreakpointRule
        const idx = demoCaptureBreakpoints.findIndex((r) => r.id === rule.id)
        if (idx >= 0) {
          demoCaptureBreakpoints[idx] = { ...rule }
        } else {
          demoCaptureBreakpoints.push({ ...rule })
        }
        return [...demoCaptureBreakpoints]
      }
      case HOST_IPC_COMMANDS.captureDeleteBreakpoint: {
        const id = String(args.id ?? '')
        demoCaptureBreakpoints = demoCaptureBreakpoints.filter((r) => r.id !== id)
        return [...demoCaptureBreakpoints]
      }
      case HOST_IPC_COMMANDS.captureSetBreakpointsEnabled: {
        const enabled = Boolean(args.enabled)
        const nextReq = enabled
          ? !demoCaptureStatus.intercept_request_enabled && !demoCaptureStatus.intercept_response_enabled
            ? true
            : demoCaptureStatus.intercept_request_enabled
          : false
        const nextResp = enabled
          ? !demoCaptureStatus.intercept_request_enabled && !demoCaptureStatus.intercept_response_enabled
            ? true
            : demoCaptureStatus.intercept_response_enabled
          : false
        demoCaptureStatus = {
          ...demoCaptureStatus,
          breakpoints_enabled: nextReq || nextResp,
          intercept_request_enabled: nextReq,
          intercept_response_enabled: nextResp,
          pending_intercept_count: enabled ? demoCaptureStatus.pending_intercept_count : 0,
        }
        emitDemo(EVENT_CAPTURE_STATUS_CHANGED, { ...demoCaptureStatus })
        return { ...demoCaptureStatus }
      }
      case HOST_IPC_COMMANDS.captureSetInterceptModes: {
        const interceptReq = Boolean(args.interceptRequest)
        const interceptResp = Boolean(args.interceptResponse)
        const maybeScope = args.scope as BreakpointScope | null | undefined
        if (maybeScope === 'all' || maybeScope === 'rules_only') {
          demoCaptureSettings = { ...demoCaptureSettings, breakpoint_scope: maybeScope }
        }
        demoCaptureStatus = {
          ...demoCaptureStatus,
          intercept_request_enabled: interceptReq,
          intercept_response_enabled: interceptResp,
          breakpoints_enabled: interceptReq || interceptResp,
          breakpoint_scope: demoCaptureSettings.breakpoint_scope,
          pending_intercept_count:
            interceptReq || interceptResp ? demoCaptureStatus.pending_intercept_count : 0,
        }
        emitDemo(EVENT_CAPTURE_STATUS_CHANGED, { ...demoCaptureStatus })
        return { ...demoCaptureStatus }
      }
      case HOST_IPC_COMMANDS.captureListPendingIntercepts:
        return []
      case HOST_IPC_COMMANDS.captureResolveIntercept:
      case HOST_IPC_COMMANDS.captureResumeAllIntercepts:
        demoCaptureStatus = { ...demoCaptureStatus, pending_intercept_count: 0 }
        emitDemo(EVENT_CAPTURE_STATUS_CHANGED, { ...demoCaptureStatus })
        return 0
      case HOST_IPC_COMMANDS.captureListEntries: {
        const f = args.filter as { limit?: number } | undefined
        const lim = typeof f?.limit === 'number' && Number.isInteger(f.limit) && f.limit > 0
          ? f.limit
          : demoCaptureEntries.length
        return demoCaptureEntries.slice(0, lim).map((d) => ({ ...d.summary }))
      }
      case HOST_IPC_COMMANDS.captureGetEntryDetail: {
        const id = String(args.id ?? '')
        return demoCaptureEntries.find((d) => d.summary.id === id) ?? null
      }
      case HOST_IPC_COMMANDS.captureDeleteEntries: {
        const ids = new Set((args.ids as string[] | undefined) ?? [])
        const removedItems: CaptureEntryDetail[] = []
        for (let i = demoCaptureEntries.length - 1; i >= 0; i -= 1) {
          if (ids.has(demoCaptureEntries[i].summary.id)) {
            removedItems.push(demoCaptureEntries[i])
            demoCaptureEntries.splice(i, 1)
          }
        }
        removedItems.sort((a, b) => b.summary.seq_no - a.summary.seq_no)
        pushDemoCaptureUndo('delete_entries', null, removedItems)
        syncDemoCaptureUndoStatus()
        emitDemo(EVENT_CAPTURE_STATUS_CHANGED, { ...demoCaptureStatus })
        return removedItems.length
      }
      case HOST_IPC_COMMANDS.captureDeleteEntriesByHost: {
        const host = String(args.host ?? '').trim()
        const lowerHost = host.toLowerCase()
        const removedItems: CaptureEntryDetail[] = []
        for (let i = demoCaptureEntries.length - 1; i >= 0; i -= 1) {
          if (demoCaptureEntries[i].summary.host.toLowerCase() === lowerHost) {
            removedItems.push(demoCaptureEntries[i])
            demoCaptureEntries.splice(i, 1)
          }
        }
        removedItems.sort((a, b) => b.summary.seq_no - a.summary.seq_no)
        pushDemoCaptureUndo('delete_by_host', host, removedItems)
        syncDemoCaptureUndoStatus()
        emitDemo(EVENT_CAPTURE_STATUS_CHANGED, { ...demoCaptureStatus })
        return removedItems.length
      }
      case HOST_IPC_COMMANDS.captureDeleteEntriesByApp: {
        const appId = String(args.appId ?? args.app_id ?? '').trim()
        const lowerApp = appId.toLowerCase()
        const isUnknown = !lowerApp || lowerApp === '__unknown__'
        const removedItems: CaptureEntryDetail[] = []
        for (let i = demoCaptureEntries.length - 1; i >= 0; i -= 1) {
          const entryApp = (demoCaptureEntries[i].summary.client_app_id ?? '').trim().toLowerCase()
          const matched = isUnknown ? !entryApp : entryApp === lowerApp
          if (matched) {
            removedItems.push(demoCaptureEntries[i])
            demoCaptureEntries.splice(i, 1)
          }
        }
        removedItems.sort((a, b) => b.summary.seq_no - a.summary.seq_no)
        pushDemoCaptureUndo('delete_by_app', appId || '__unknown__', removedItems)
        syncDemoCaptureUndoStatus()
        emitDemo(EVENT_CAPTURE_STATUS_CHANGED, { ...demoCaptureStatus })
        return removedItems.length
      }
      case HOST_IPC_COMMANDS.captureClearEntries: {
        const removedItems = [...demoCaptureEntries].sort(
          (a, b) => b.summary.seq_no - a.summary.seq_no,
        )
        const oldAllocatedSeq = Math.max(0, demoCaptureSeq - 1)
        const maxRemovedSeq = removedItems.reduce((m, item) => Math.max(m, item.summary.seq_no), 0)
        const resetFromSeq = Math.max(oldAllocatedSeq, maxRemovedSeq, maxDemoPastSeq())
        demoCaptureEntries.length = 0
        demoCaptureSeq = 1
        if (removedItems.length > 0) {
          pushDemoCaptureUndo('clear_all', null, removedItems, resetFromSeq)
        } else if (oldAllocatedSeq > 0 && demoCaptureUndoPast.length > 0) {
          const top = demoCaptureUndoPast[demoCaptureUndoPast.length - 1]
          top.reset_from_seq = Math.max(top.reset_from_seq, resetFromSeq)
        }
        syncDemoCaptureUndoStatus()
        emitDemo(EVENT_CAPTURE_STATUS_CHANGED, { ...demoCaptureStatus })
        return removedItems.length
      }
      case HOST_IPC_COMMANDS.captureUndoEntries: {
        const step = demoCaptureUndoPast.pop()
        if (!step) {
          return {
            performed: false,
            step_id: null,
            action_kind: null,
            affected_count: 0,
            host: null,
            entries: [],
            total_captured: demoCaptureEntries.length,
            can_undo: Boolean(demoCaptureStatus.can_undo),
            can_redo: Boolean(demoCaptureStatus.can_redo),
            next_undo: demoCaptureStatus.next_undo ?? null,
            next_redo: demoCaptureStatus.next_redo ?? null,
          } satisfies CaptureUndoResult
        }
        if (step.reset_from_seq > 0) {
          for (const item of demoCaptureEntries) {
            item.summary.seq_no += step.reset_from_seq
          }
          demoCaptureSeq = Math.max(demoCaptureSeq + step.reset_from_seq, step.reset_from_seq + 1)
        } else {
          demoCaptureSeq = Math.max(demoCaptureSeq, step.max_seq + 1)
        }
        const byId = new Map(demoCaptureEntries.map((d) => [d.summary.id, d]))
        for (const item of step.entries) {
          byId.set(item.summary.id, { ...item, summary: { ...item.summary } })
        }
        const merged = [...byId.values()].sort((a, b) => b.summary.seq_no - a.summary.seq_no)
        demoCaptureEntries.splice(0, demoCaptureEntries.length, ...merged)
        demoCaptureUndoFuture.push(step)
        syncDemoCaptureUndoStatus()
        emitDemo(EVENT_CAPTURE_STATUS_CHANGED, { ...demoCaptureStatus })
        return {
          performed: true,
          step_id: step.step_id,
          action_kind: step.action_kind,
          affected_count: step.entries.length,
          host: step.host,
          entries: demoCaptureEntries.map((d) => ({ ...d.summary })),
          total_captured: demoCaptureEntries.length,
          can_undo: Boolean(demoCaptureStatus.can_undo),
          can_redo: Boolean(demoCaptureStatus.can_redo),
          next_undo: demoCaptureStatus.next_undo ?? null,
          next_redo: demoCaptureStatus.next_redo ?? null,
        } satisfies CaptureUndoResult
      }
      case HOST_IPC_COMMANDS.captureRedoEntries: {
        const step = demoCaptureUndoFuture.pop()
        if (!step) {
          return {
            performed: false,
            step_id: null,
            action_kind: null,
            affected_count: 0,
            host: null,
            entries: [],
            total_captured: demoCaptureEntries.length,
            can_undo: Boolean(demoCaptureStatus.can_undo),
            can_redo: Boolean(demoCaptureStatus.can_redo),
            next_undo: demoCaptureStatus.next_undo ?? null,
            next_redo: demoCaptureStatus.next_redo ?? null,
          } satisfies CaptureUndoResult
        }
        const idSet = new Set(step.entries.map((d) => d.summary.id))
        for (let i = demoCaptureEntries.length - 1; i >= 0; i -= 1) {
          if (idSet.has(demoCaptureEntries[i].summary.id)) {
            demoCaptureEntries.splice(i, 1)
          }
        }
        if (demoCaptureEntries.length === 0 && step.action_kind === 'clear_all') {
          const oldAllocatedSeq = Math.max(0, demoCaptureSeq - 1)
          step.reset_from_seq = Math.max(oldAllocatedSeq, step.max_seq, maxDemoPastSeq())
          demoCaptureSeq = 1
        } else {
          step.reset_from_seq = 0
        }
        demoCaptureUndoPast.push(step)
        syncDemoCaptureUndoStatus()
        emitDemo(EVENT_CAPTURE_STATUS_CHANGED, { ...demoCaptureStatus })
        return {
          performed: true,
          step_id: step.step_id,
          action_kind: step.action_kind,
          affected_count: step.entries.length,
          host: step.host,
          entries: demoCaptureEntries.map((d) => ({ ...d.summary })),
          total_captured: demoCaptureEntries.length,
          can_undo: Boolean(demoCaptureStatus.can_undo),
          can_redo: Boolean(demoCaptureStatus.can_redo),
          next_undo: demoCaptureStatus.next_undo ?? null,
          next_redo: demoCaptureStatus.next_redo ?? null,
        } satisfies CaptureUndoResult
      }
      case HOST_IPC_COMMANDS.captureReplayEntry: {
        const id = String(args.entryId ?? args.entry_id ?? '')
        const src = demoCaptureEntries.find((d) => d.summary.id === id)
        if (!src) {
          throw hostError('desktop.not_found', '未找到抓包记录', 'Capture entry not found')
        }
        const clone: CaptureEntryDetail = {
          ...src,
          summary: {
            ...src.summary,
            id: `demo-rpl-${demoCaptureIdSeq++}`,
            seq_no: demoCaptureSeq++,
            is_replay: true,
            started_at_ms: Date.now(),
          },
        }
        demoCaptureEntries.unshift(clone)
        demoCaptureStatus = {
          ...demoCaptureStatus,
          total_captured: demoCaptureEntries.length,
        }
        emitDemo(EVENT_CAPTURE_ENTRY_BATCH, [clone.summary])
        emitDemo(EVENT_CAPTURE_STATUS_CHANGED, { ...demoCaptureStatus })
        return clone
      }
      case HOST_IPC_COMMANDS.captureReplayAdvanced: {
        const req = args.req as ReplayAdvancedRequest
        const report: ReplayAdvancedReport = {
          total: req.count,
          succeeded: req.count,
          failed: 0,
          min_ms: 12,
          avg_ms: 18,
          p95_ms: 24,
          max_ms: 25,
          entry_ids: [],
        }
        return report
      }
      case HOST_IPC_COMMANDS.captureExportHar:
        return JSON.stringify(
          {
            log: {
              version: '1.2',
              creator: { name: 'SimMock Desktop', version: '1.0.0' },
              entries: [],
            },
          },
          null,
          2,
        )
      case HOST_IPC_COMMANDS.captureImportHar: {
        const raw = String(args.harJson ?? args.har_json ?? '')
        let parsed: { log?: { entries?: unknown[] } }
        try {
          parsed = JSON.parse(raw) as { log?: { entries?: unknown[] } }
        } catch (err) {
          throw hostError(
            'capture.har_invalid',
            `HAR 文件不是有效的 JSON：${String(err)}`,
            `HAR file is not valid JSON: ${String(err)}`,
          )
        }
        if (!parsed.log || !Array.isArray(parsed.log.entries)) {
          throw hostError('capture.har_invalid', 'HAR 文件缺少 log.entries 数组', 'HAR missing log.entries')
        }
        const imported: CaptureEntrySummary[] = []
        for (const item of parsed.log.entries) {
          if (!item || typeof item !== 'object') continue
          const rec = item as Record<string, unknown>
          const reqObj = (rec.request && typeof rec.request === 'object' ? rec.request : {}) as Record<string, unknown>
          const respObj = (rec.response && typeof rec.response === 'object' ? rec.response : {}) as Record<string, unknown>
          const contentObj = (respObj.content && typeof respObj.content === 'object' ? respObj.content : {}) as Record<string, unknown>
          const postObj = (reqObj.postData && typeof reqObj.postData === 'object' ? reqObj.postData : {}) as Record<string, unknown>
          const rawUrl = typeof reqObj.url === 'string' ? reqObj.url : 'https://example.test/'
          let scheme = 'https'
          let host = 'example.test'
          let port = 443
          let pathPart = '/'
          let queryString = ''
          try {
            const u = new URL(rawUrl)
            scheme = u.protocol.replace(/:$/, '') || 'https'
            host = u.hostname || 'example.test'
            port = u.port ? Number(u.port) : scheme === 'https' || scheme === 'wss' ? 443 : 80
            pathPart = u.pathname || '/'
            queryString = u.search.startsWith('?') ? u.search.slice(1) : u.search
          } catch {
            // keep defaults
          }
          const headerListToMap = (list: unknown): Record<string, string> => {
            const map: Record<string, string> = {}
            if (!Array.isArray(list)) return map
            for (const h of list) {
              if (!h || typeof h !== 'object') continue
              const pair = h as { name?: unknown; value?: unknown }
              if (typeof pair.name === 'string' && typeof pair.value === 'string') {
                map[pair.name] = pair.value
              }
            }
            return map
          }
          const reqHeaders = headerListToMap(reqObj.headers)
          const respHeaders = headerListToMap(respObj.headers)
          const mime =
            typeof contentObj.mimeType === 'string'
              ? contentObj.mimeType
              : respHeaders['Content-Type'] ?? respHeaders['content-type'] ?? ''
          const status = typeof respObj.status === 'number' ? respObj.status : 200
          const respText = typeof contentObj.text === 'string' ? contentObj.text : ''
          const reqText = typeof postObj.text === 'string' ? postObj.text : ''
          const isBase64 = contentObj.encoding === 'base64'
          const startedIso = typeof rec.startedDateTime === 'string' ? rec.startedDateTime : ''
          const startedMs = startedIso ? Date.parse(startedIso) || Date.now() : Date.now()
          const durationMs = typeof rec.time === 'number' && Number.isFinite(rec.time) ? rec.time : 0
          const seqNo = demoCaptureSeq++
          const method = typeof reqObj.method === 'string' ? reqObj.method.toUpperCase() : 'GET'
          const resourceTypeHint =
            typeof rec._resourceType === 'string' ? rec._resourceType : undefined
          const summary: CaptureEntrySummary = {
            id: `demo-har-${demoCaptureIdSeq++}`,
            seq_no: seqNo,
            scheme,
            host,
            port,
            method,
            path: pathPart,
            query_string: queryString,
            status_code: status,
            resource_type: classifyCaptureResourceType(
              method,
              pathPart,
              reqHeaders,
              mime,
              resourceTypeHint,
            ),
            content_type: mime,
            tls_state: scheme === 'https' ? 'mitm_decrypted' : 'plain_http',
            is_replay: false,
            intercepted_phase: null,
            error_code: null,
            request_size: reqText.length,
            response_size: typeof contentObj.size === 'number' ? contentObj.size : respText.length,
            duration_ms: durationMs,
            started_at_ms: startedMs,
            req_truncated: false,
            resp_truncated: false,
            is_binary: isBase64,
            matched_rule: null,
            ws_frame_count: 0,
          }
          const detail: CaptureEntryDetail = {
            summary,
            reason: typeof respObj.statusText === 'string' ? respObj.statusText : '',
            protocol: typeof respObj.httpVersion === 'string' ? respObj.httpVersion : 'HTTP/1.1',
            client_addr: '127.0.0.1:0',
            remote_ip: '127.0.0.1',
            upstream_proxy_used: null,
            timing: {
              dns_ms: 0,
              tcp_ms: 0,
              tls_ms: 0,
              ttfb_ms: durationMs,
              download_ms: 0,
              total_ms: durationMs,
            },
            request_headers: reqHeaders,
            response_headers: respHeaders,
            request_body_preview: reqText,
            response_body_preview: respText,
            request_body_is_base64: false,
            response_body_is_base64: isBase64,
            error_message: null,
            ws_frames: [],
          }
          demoCaptureEntries.push(detail)
          imported.push({ ...summary })
        }
        demoCaptureEntries.sort((a, b) => b.summary.seq_no - a.summary.seq_no)
        imported.sort((a, b) => b.seq_no - a.seq_no)
        demoCaptureStatus = {
          ...demoCaptureStatus,
          total_captured: demoCaptureEntries.length,
        }
        emitDemo(EVENT_CAPTURE_STATUS_CHANGED, { ...demoCaptureStatus })
        return imported
      }
      case HOST_IPC_COMMANDS.captureLaunchBrowser:
        if (!demoCaptureStatus.running) {
          demoCaptureStatus = {
            ...demoCaptureStatus,
            running: true,
            port: demoCaptureSettings.port,
            https_mitm_active: computeDemoMitmActive(),
          }
          emitDemo(EVENT_CAPTURE_STATUS_CHANGED, { ...demoCaptureStatus })
        }
        return 'Google Chrome'
      case HOST_IPC_COMMANDS.captureLaunchTerminal:
        if (!demoCaptureStatus.running) {
          demoCaptureStatus = {
            ...demoCaptureStatus,
            running: true,
            port: demoCaptureSettings.port,
            https_mitm_active: computeDemoMitmActive(),
          }
          emitDemo(EVENT_CAPTURE_STATUS_CHANGED, { ...demoCaptureStatus })
        }
        return 'Terminal'
      case HOST_IPC_COMMANDS.captureListRewriteRules:
        return demoCaptureRewriteRules.map((r) => ({ ...r }))
      case HOST_IPC_COMMANDS.captureSaveRewriteRule: {
        const rule = args.rule as CaptureRewriteRule
        const idx = demoCaptureRewriteRules.findIndex((r) => r.id === rule.id)
        if (idx >= 0) {
          demoCaptureRewriteRules[idx] = { ...rule }
        } else {
          demoCaptureRewriteRules.push({ ...rule })
        }
        return demoCaptureRewriteRules.map((r) => ({ ...r }))
      }
      case HOST_IPC_COMMANDS.captureDeleteRewriteRule: {
        const id = String(args.id ?? '')
        demoCaptureRewriteRules = demoCaptureRewriteRules.filter((r) => r.id !== id)
        return demoCaptureRewriteRules.map((r) => ({ ...r }))
      }
      case HOST_IPC_COMMANDS.captureGetLanInfo: {
        const lanEnabled = demoCaptureSettings.bind_host === '0.0.0.0'
        const port = demoCaptureStatus.running ? demoCaptureStatus.port : demoCaptureSettings.port
        return {
          lan_ips: ['192.168.1.24'],
          port,
          bind_host: demoCaptureSettings.bind_host,
          lan_enabled: lanEnabled,
          cert_page_url: `http://192.168.1.24:${port}/cert`,
          cert_download_url: `http://192.168.1.24:${port}/ca.crt`,
        }
      }

      default:
        throw hostError(
          'desktop.not_found',
          `未知的宿主命令：\`${cmd}\``,
          `Unknown host command: \`${cmd}\``,
        )
    }
  }

  return {
    async invoke<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
      const result = await dispatch(cmd, args)
      return result as T
    },
    createChannel<T>(onmessage: (event: T) => void): HostChannelHandle<T> {
      return { onmessage }
    },
    async listen<T>(eventName: string, handler: (payload: T) => void): Promise<UnlistenFn> {
      let set = listeners.get(eventName)
      if (!set) {
        set = new Set()
        listeners.set(eventName, set)
      }
      const wrapped = (payload: unknown): void => {
        handler(payload as T)
      }
      set.add(wrapped)
      return () => {
        set?.delete(wrapped)
      }
    },
  }
}

// =============================================================================
// Strongly-Typed Native HostClient
// =============================================================================

export class HostClient {
  private readonly customTransport: HostTransport | null
  private cachedDemoTransport: HostTransport | null = null
  private cachedTauriTransport: HostTransport | null = null

  constructor(transport?: HostTransport) {
    this.customTransport = transport ?? null
  }

  private resolveTransport(): HostTransport {
    if (this.customTransport) {
      return this.customTransport
    }
    if (isTauriRuntime()) {
      if (!this.cachedTauriTransport) {
        this.cachedTauriTransport = createTauriTransport()
      }
      return this.cachedTauriTransport
    }
    if (!this.cachedDemoTransport) {
      this.cachedDemoTransport = createBrowserDemoTransport()
    }
    return this.cachedDemoTransport
  }

  private async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    return this.resolveTransport().invoke<T>(cmd, args)
  }

  private async createChannel<T>(onmessage?: (event: T) => void): Promise<unknown> {
    const handler = onmessage ?? (() => {})
    const transport = this.resolveTransport()
    if (transport.createChannel) {
      return transport.createChannel<T>(handler)
    }
    const fallback: HostChannelHandle<T> = { onmessage: handler }
    return fallback
  }

  // ---------------------------------------------------------------------------
  // Workspace Management (17 commands)
  // ---------------------------------------------------------------------------

  workspaceList(): Promise<WorkspaceSummary[]> {
    return this.invoke<WorkspaceSummary[]>(HOST_IPC_COMMANDS.workspaceList)
  }

  workspaceOpen(rootPath: string): Promise<WorkspaceSnapshot> {
    return this.invoke<WorkspaceSnapshot>(HOST_IPC_COMMANDS.workspaceOpen, { rootPath })
  }

  workspaceInspectFolder(folderPath: string): Promise<WorkspaceFolderInspection> {
    return this.invoke<WorkspaceFolderInspection>(HOST_IPC_COMMANDS.workspaceInspectFolder, {
      folderPath,
    })
  }

  workspaceCreate(
    rootPath: string,
    projectCode: string,
    name: string,
    defaultPort?: number | null,
  ): Promise<WorkspaceSnapshot> {
    return this.invoke<WorkspaceSnapshot>(HOST_IPC_COMMANDS.workspaceCreate, {
      rootPath,
      projectCode,
      name,
      defaultPort: defaultPort ?? null,
    })
  }

  workspaceSave(workspaceId: string, project: SimMockProjectEnvelope): Promise<WorkspaceSnapshot> {
    return this.invoke<WorkspaceSnapshot>(HOST_IPC_COMMANDS.workspaceSave, {
      workspaceId,
      project,
    })
  }

  workspaceSaveRequests(
    workspaceId: string,
    requests: SavedRequestSpec[],
    requestDirectories: string[],
  ): Promise<WorkspaceSnapshot> {
    return this.invoke<WorkspaceSnapshot>(HOST_IPC_COMMANDS.workspaceSaveRequests, {
      workspaceId,
      requests,
      requestDirectories,
    })
  }

  workspaceClose(workspaceId: string): Promise<void> {
    return this.invoke<void>(HOST_IPC_COMMANDS.workspaceClose, { workspaceId })
  }

  workspaceRemove(workspaceId: string): Promise<boolean> {
    return this.invoke<boolean>(HOST_IPC_COMMANDS.workspaceRemove, { workspaceId })
  }

  workspaceOpenInFileManager(workspaceId: string): Promise<void> {
    return this.invoke<void>(HOST_IPC_COMMANDS.workspaceOpenInFileManager, { workspaceId })
  }

  workspaceGetSnapshot(workspaceId: string): Promise<WorkspaceSnapshot> {
    return this.invoke<WorkspaceSnapshot>(HOST_IPC_COMMANDS.workspaceGetSnapshot, { workspaceId })
  }

  workspaceSetActiveEnv(workspaceId: string, envSlug: string | null): Promise<WorkspaceRecord> {
    return this.invoke<WorkspaceRecord>(HOST_IPC_COMMANDS.workspaceSetActiveEnv, {
      workspaceId,
      envSlug,
    })
  }

  workspaceSetPortOverride(
    workspaceId: string,
    portOverride: number | null,
  ): Promise<WorkspaceRecord> {
    return this.invoke<WorkspaceRecord>(HOST_IPC_COMMANDS.workspaceSetPortOverride, {
      workspaceId,
      portOverride,
    })
  }

  workspaceSearch(
    workspaceId: string,
    query: string,
    protocol?: string | null,
    limit?: number | null,
  ): Promise<SearchIndexEntry[]> {
    return this.invoke<SearchIndexEntry[]>(HOST_IPC_COMMANDS.workspaceSearch, {
      workspaceId,
      query,
      protocol: protocol ?? null,
      limit: limit ?? null,
    })
  }

  workspaceExportBundle(
    workspaceId: string,
    format: ExportFormatInput,
    apiKey?: string | null,
  ): Promise<string> {
    return this.invoke<string>(HOST_IPC_COMMANDS.workspaceExportBundle, {
      workspaceId,
      format,
      apiKey: apiKey ?? null,
    })
  }

  workspaceImportContent(
    workspaceId: string,
    content: string,
    format?: ImportFormat | null,
    options?: ImportOptions | null,
  ): Promise<ImportReport> {
    return this.invoke<ImportReport>(HOST_IPC_COMMANDS.workspaceImportContent, {
      workspaceId,
      format: format ?? null,
      content,
      options: options ?? null,
    })
  }

  workspacePreviewCsvAsset(
    workspaceId: string,
    assetKey: string,
    maxRows?: number | null,
  ): Promise<CsvAssetPreview> {
    return this.invoke<CsvAssetPreview>(HOST_IPC_COMMANDS.workspacePreviewCsvAsset, {
      workspaceId,
      assetKey,
      maxRows: maxRows ?? null,
    })
  }

  workspaceSaveCsvAsset(
    workspaceId: string,
    assetKey: string,
    filename: string,
    content: string,
  ): Promise<AssetManifestEntry> {
    return this.invoke<AssetManifestEntry>(HOST_IPC_COMMANDS.workspaceSaveCsvAsset, {
      workspaceId,
      assetKey,
      filename,
      content,
    })
  }

  // ---------------------------------------------------------------------------
  // Mock Server & Example Snapshots (8 commands)
  // ---------------------------------------------------------------------------

  mockStart(workspaceId: string, portOverride?: number | null): Promise<MockServerStatus> {
    return this.invoke<MockServerStatus>(HOST_IPC_COMMANDS.mockStart, {
      workspaceId,
      portOverride: portOverride ?? null,
    })
  }

  mockStop(workspaceId: string): Promise<void> {
    return this.invoke<void>(HOST_IPC_COMMANDS.mockStop, { workspaceId })
  }

  mockStatusList(): Promise<MockServerStatus[]> {
    return this.invoke<MockServerStatus[]>(HOST_IPC_COMMANDS.mockStatusList)
  }

  mockLogsQuery(query: RequestLogQuery): Promise<RequestLogRecord[]> {
    return this.invoke<RequestLogRecord[]>(HOST_IPC_COMMANDS.mockLogsQuery, { query })
  }

  mockLogsClear(workspaceId: string): Promise<number> {
    return this.invoke<number>(HOST_IPC_COMMANDS.mockLogsClear, { workspaceId })
  }

  exampleVersionsList(
    workspaceId: string,
    apiKey: string,
    exampleName: string,
    limit?: number | null,
  ): Promise<ExampleVersionSummary[]> {
    return this.invoke<ExampleVersionSummary[]>(HOST_IPC_COMMANDS.exampleVersionsList, {
      workspaceId,
      apiKey,
      exampleName,
      limit: limit ?? null,
    })
  }

  exampleVersionSnapshot(
    workspaceId: string,
    apiKey: string,
    stub: ExampleStub,
    note?: string | null,
  ): Promise<ExampleVersionSummary> {
    return this.invoke<ExampleVersionSummary>(HOST_IPC_COMMANDS.exampleVersionSnapshot, {
      workspaceId,
      apiKey,
      stub,
      note: note ?? null,
    })
  }

  exampleVersionRollback(workspaceId: string, versionId: number): Promise<WorkspaceSnapshot> {
    return this.invoke<WorkspaceSnapshot>(HOST_IPC_COMMANDS.exampleVersionRollback, {
      workspaceId,
      versionId,
    })
  }

  // ---------------------------------------------------------------------------
  // Multi-Protocol Debug & Helpers (9 commands)
  // ---------------------------------------------------------------------------

  debugExecuteHttp(req: DebugHttpRequest): Promise<DebugHttpResult> {
    return this.invoke<DebugHttpResult>(HOST_IPC_COMMANDS.debugExecuteHttp, { req })
  }

  debugCancelRequest(requestId: string): Promise<boolean> {
    return this.invoke<boolean>(HOST_IPC_COMMANDS.debugCancelRequest, { requestId })
  }

  debugHistoryList(query?: DebugHistoryQuery): Promise<DebugHistoryRecord[]> {
    return this.invoke<DebugHistoryRecord[]>(HOST_IPC_COMMANDS.debugHistoryList, { query })
  }

  debugHistoryDelete(id: string): Promise<boolean> {
    return this.invoke<boolean>(HOST_IPC_COMMANDS.debugHistoryDelete, { id })
  }

  debugHistoryClear(workspaceId?: string | null): Promise<number> {
    return this.invoke<number>(HOST_IPC_COMMANDS.debugHistoryClear, {
      workspaceId: workspaceId ?? null,
    })
  }

  debugHistoryClearReturning(workspaceId?: string | null): Promise<DebugHistoryRecord[]> {
    return this.invoke<DebugHistoryRecord[]>(HOST_IPC_COMMANDS.debugHistoryClearReturning, {
      workspaceId: workspaceId ?? null,
    })
  }

  debugHistoryRestore(records: DebugHistoryRecord[]): Promise<number> {
    return this.invoke<number>(HOST_IPC_COMMANDS.debugHistoryRestore, { records })
  }

  debugHistoryDeleteBatch(ids: string[]): Promise<number> {
    return this.invoke<number>(HOST_IPC_COMMANDS.debugHistoryDeleteBatch, { ids })
  }

  debugSaveResponseFile(
    path: string,
    bodyBase64?: string | null,
    bodyText?: string | null,
  ): Promise<number> {
    return this.invoke<number>(HOST_IPC_COMMANDS.debugSaveResponseFile, {
      path,
      bodyBase64: bodyBase64 ?? null,
      bodyText: bodyText ?? null,
    })
  }

  debugApplyExtractedVars(
    workspaceId: string | null,
    envSlug: string | null,
    items: ExtractedVarApplyItem[],
  ): Promise<ExtractedVarOutcome[]> {
    return this.invoke<ExtractedVarOutcome[]>(HOST_IPC_COMMANDS.debugApplyExtractedVars, {
      workspaceId,
      envSlug,
      items,
    })
  }

  debugExecuteGraphQl(req: DebugGraphQlRequest): Promise<DebugGraphQlResult> {
    return this.invoke<DebugGraphQlResult>(HOST_IPC_COMMANDS.debugExecuteGraphQl, { req })
  }

  async debugExecuteSse(
    req: DebugSseRequest,
    onEvent?: (event: SseReceivedEvent) => void,
  ): Promise<SseStreamResult> {
    const channel = await this.createChannel<SseReceivedEvent>(onEvent)
    return this.invoke<SseStreamResult>(HOST_IPC_COMMANDS.debugExecuteSse, {
      req,
      onEvent: channel,
    })
  }

  async debugExecuteWs(
    req: DebugWsRequest,
    onEvent?: (frame: WsFrameMessage) => void,
  ): Promise<WsSessionResult> {
    const channel = await this.createChannel<WsFrameMessage>(onEvent)
    return this.invoke<WsSessionResult>(HOST_IPC_COMMANDS.debugExecuteWs, {
      req,
      onEvent: channel,
    })
  }

  async debugWsConnect(
    req: DebugWsConnectRequest,
    onEvent?: (event: DebugWsLiveEvent) => void,
  ): Promise<DebugWsConnectResponse> {
    const channel = await this.createChannel<DebugWsLiveEvent>(onEvent)
    return this.invoke<DebugWsConnectResponse>(HOST_IPC_COMMANDS.debugWsConnect, {
      req,
      onEvent: channel,
    })
  }

  debugWsSend(req: DebugWsSendRequest): Promise<WsFrameMessage> {
    return this.invoke<WsFrameMessage>(HOST_IPC_COMMANDS.debugWsSend, { req })
  }

  debugWsDisconnect(sessionId: string): Promise<boolean> {
    return this.invoke<boolean>(HOST_IPC_COMMANDS.debugWsDisconnect, { sessionId })
  }

  debugExecuteGrpc(
    req: DebugGrpcCommandRequest,
    workspaceId?: string | null,
  ): Promise<DebugGrpcResult> {
    return this.invoke<DebugGrpcResult>(HOST_IPC_COMMANDS.debugExecuteGrpc, {
      workspaceId: workspaceId ?? req.workspace_id ?? null,
      req,
    })
  }

  protoInspect(
    workspaceId?: string | null,
    inlineProtoSources?: Record<string, string> | null,
  ): Promise<ProtoInspectResult> {
    return this.invoke<ProtoInspectResult>(HOST_IPC_COMMANDS.protoInspect, {
      workspaceId: workspaceId ?? null,
      inlineProtoSources: inlineProtoSources ?? null,
    })
  }

  templateListFunctions(): Promise<TemplateFunctionMeta[]> {
    return this.invoke<TemplateFunctionMeta[]>(HOST_IPC_COMMANDS.templateListFunctions)
  }

  templatePreview(req: TemplatePreviewRequest): Promise<TemplatePreviewResult> {
    return this.invoke<TemplatePreviewResult>(HOST_IPC_COMMANDS.templatePreview, { req })
  }

  matcherTemplatize(req: TemplatizeRequest): Promise<TemplatizeResult> {
    return this.invoke<TemplatizeResult>(HOST_IPC_COMMANDS.matcherTemplatize, { req })
  }

  matcherSchemaDiff(req: SchemaDiffRequest): Promise<SchemaDiffResult> {
    return this.invoke<SchemaDiffResult>(HOST_IPC_COMMANDS.matcherSchemaDiff, { req })
  }

  // ---------------------------------------------------------------------------
  // Data Bank & Scenario (3 commands)
  // ---------------------------------------------------------------------------

  bankTestDatasource(workspaceId: string, datasourceKey: string): Promise<DataSourceHealthReport> {
    return this.invoke<DataSourceHealthReport>(HOST_IPC_COMMANDS.bankTestDatasource, {
      workspaceId,
      datasourceKey,
    })
  }

  bankExecuteOperation(req: BankOperationExecuteRequest): Promise<BankOperationResult> {
    return this.invoke<BankOperationResult>(HOST_IPC_COMMANDS.bankExecuteOperation, { req })
  }

  scenarioExecute(req: ScenarioExecuteRequest): Promise<ScenarioExecutionBundle> {
    return this.invoke<ScenarioExecutionBundle>(HOST_IPC_COMMANDS.scenarioExecute, { req })
  }

  // ---------------------------------------------------------------------------
  // Isolated Load Testing & Reports (7 commands)
  // ---------------------------------------------------------------------------

  async loadStart(
    req: LoadStartRequest,
    onEvent?: (event: LoadStreamEvent) => void,
  ): Promise<LoadStartReceipt> {
    const channel = await this.createChannel<LoadStreamEvent>(onEvent)
    return this.invoke<LoadStartReceipt>(HOST_IPC_COMMANDS.loadStart, {
      req,
      onEvent: channel,
    })
  }

  loadStop(runId: string): Promise<boolean> {
    return this.invoke<boolean>(HOST_IPC_COMMANDS.loadStop, { runId })
  }

  loadActiveRuns(): Promise<ActiveLoadRunSummary[]> {
    return this.invoke<ActiveLoadRunSummary[]>(HOST_IPC_COMMANDS.loadActiveRuns)
  }

  loadReportsList(
    workspaceId: string,
    planId?: string | null,
    limit?: number | null,
  ): Promise<LoadReportSummaryRow[]> {
    return this.invoke<LoadReportSummaryRow[]>(HOST_IPC_COMMANDS.loadReportsList, {
      workspaceId,
      planId: planId ?? null,
      limit: limit ?? null,
    })
  }

  loadReportGet(workspaceId: string, reportId: string): Promise<LoadReportEnvelope> {
    return this.invoke<LoadReportEnvelope>(HOST_IPC_COMMANDS.loadReportGet, {
      workspaceId,
      reportId,
    })
  }

  loadReportDelete(workspaceId: string, reportId: string): Promise<boolean> {
    return this.invoke<boolean>(HOST_IPC_COMMANDS.loadReportDelete, {
      workspaceId,
      reportId,
    })
  }

  loadReportsCompare(
    workspaceId: string,
    baselineReportId: string,
    candidateReportId: string,
  ): Promise<LoadReportComparison> {
    return this.invoke<LoadReportComparison>(HOST_IPC_COMMANDS.loadReportsCompare, {
      workspaceId,
      baselineReportId,
      candidateReportId,
    })
  }

  // ---------------------------------------------------------------------------
  // Dual-Track Three-Way Sync (4 commands)
  // ---------------------------------------------------------------------------

  syncComputePlan(
    workspaceId: string,
    remoteProject: SimMockProjectEnvelope,
    includeLocalEnvs: boolean,
  ): Promise<SyncPlan> {
    return this.invoke<SyncPlan>(HOST_IPC_COMMANDS.syncComputePlan, {
      workspaceId,
      remoteProject,
      includeLocalEnvs,
    })
  }

  syncPull(
    workspaceId: string,
    serverUrl: string,
    projectId: string,
    tokenSecretRef: string,
  ): Promise<SimMockProjectEnvelope> {
    return this.invoke<SimMockProjectEnvelope>(HOST_IPC_COMMANDS.syncPull, {
      workspaceId,
      serverUrl,
      projectId,
      tokenSecretRef,
    })
  }

  syncPush(
    workspaceId: string,
    serverUrl: string,
    projectId: string,
    tokenSecretRef: string,
    includeLocalEnvs: boolean,
  ): Promise<SyncPushOutcome> {
    return this.invoke<SyncPushOutcome>(HOST_IPC_COMMANDS.syncPush, {
      workspaceId,
      serverUrl,
      projectId,
      tokenSecretRef,
      includeLocalEnvs,
    })
  }

  syncCommitResolution(req: SyncResolutionRequest): Promise<WorkspaceSnapshot> {
    return this.invoke<WorkspaceSnapshot>(HOST_IPC_COMMANDS.syncCommitResolution, { req })
  }

  // ---------------------------------------------------------------------------
  // Credentials (4 canonical commands)
  // ---------------------------------------------------------------------------

  secretSet(scope: string, key: string, value: string): Promise<boolean> {
    return this.invoke<boolean>(HOST_IPC_COMMANDS.secretSet, { scope, key, value })
  }

  secretDelete(scope: string, key: string): Promise<void> {
    return this.invoke<void>(HOST_IPC_COMMANDS.secretDelete, { scope, key })
  }

  secretListKeys(scope: string): Promise<string[]> {
    return this.invoke<string[]>(HOST_IPC_COMMANDS.secretListKeys, { scope })
  }

  secretHas(scope: string, key: string): Promise<boolean> {
    return this.invoke<boolean>(HOST_IPC_COMMANDS.secretHas, { scope, key })
  }

  // ---------------------------------------------------------------------------
  // Platform, Window, Dialog & Tray (10 commands)
  // ---------------------------------------------------------------------------

  getPlatformInfo(): Promise<PlatformInfo> {
    return this.invoke<PlatformInfo>(HOST_IPC_COMMANDS.getPlatformInfo)
  }

  setWindowThemeBg(theme: 'light' | 'dark'): Promise<void> {
    return this.invoke<void>(HOST_IPC_COMMANDS.setWindowThemeBg, { theme })
  }

  openLogsDir(): Promise<void> {
    return this.invoke<void>(HOST_IPC_COMMANDS.openLogsDir)
  }

  pickFolder(): Promise<string | null> {
    return this.invoke<string | null>(HOST_IPC_COMMANDS.pickFolder)
  }

  pickFile(filters?: FileFilterArg[] | null): Promise<string | null> {
    return this.invoke<string | null>(HOST_IPC_COMMANDS.pickFile, {
      filters: filters ?? null,
    })
  }

  saveFile(defaultName?: string | null): Promise<string | null> {
    return this.invoke<string | null>(HOST_IPC_COMMANDS.saveFile, {
      defaultName: defaultName ?? null,
    })
  }

  updateTrayServices(services: TrayServiceSummary[]): Promise<void> {
    return this.invoke<void>(HOST_IPC_COMMANDS.updateTrayServices, { services })
  }

  setCloseBehavior(minimizeToTray: boolean): Promise<void> {
    return this.invoke<void>(HOST_IPC_COMMANDS.setCloseBehavior, { minimizeToTray })
  }

  setAppLocale(locale: 'zh-CN' | 'en-US'): Promise<void> {
    return this.invoke<void>(HOST_IPC_COMMANDS.setAppLocale, { locale })
  }

  appQuit(): Promise<void> {
    return this.invoke<void>(HOST_IPC_COMMANDS.appQuit)
  }

  // ---------------------------------------------------------------------------
  // Host Event Subscriptions
  // ---------------------------------------------------------------------------

  async onMockTraffic(
    handler: (notification: WorkspaceTrafficNotification) => void,
  ): Promise<UnlistenFn> {
    const transport = this.resolveTransport()
    if (!transport.listen) {
      return () => {}
    }
    return transport.listen<WorkspaceTrafficNotification>(EVENT_MOCK_TRAFFIC, handler)
  }

  async onWorkspaceChanged(
    handler: (notification: WorkspaceReloadNotification) => void,
  ): Promise<UnlistenFn> {
    const transport = this.resolveTransport()
    if (!transport.listen) {
      return () => {}
    }
    return transport.listen<WorkspaceReloadNotification>(EVENT_WORKSPACE_CHANGED, handler)
  }

  async onMenuAction(
    handler: (event: MenuActionEvent) => void,
  ): Promise<UnlistenFn> {
    const transport = this.resolveTransport()
    if (!transport.listen) {
      return () => {}
    }
    return transport.listen<MenuActionEvent>(EVENT_MENU_ACTION, handler)
  }

  // ---------------------------------------------------------------------------
  // HTTP/HTTPS Traffic Capture Proxy
  // ---------------------------------------------------------------------------

  captureGetStatus(): Promise<CaptureStatus> {
    return this.invoke<CaptureStatus>(HOST_IPC_COMMANDS.captureGetStatus)
  }

  captureStart(): Promise<CaptureStatus> {
    return this.invoke<CaptureStatus>(HOST_IPC_COMMANDS.captureStart)
  }

  captureStop(): Promise<CaptureStatus> {
    return this.invoke<CaptureStatus>(HOST_IPC_COMMANDS.captureStop)
  }

  capturePauseRecording(paused: boolean): Promise<CaptureStatus> {
    return this.invoke<CaptureStatus>(HOST_IPC_COMMANDS.capturePauseRecording, { paused })
  }

  captureGetSettings(): Promise<CaptureSettings> {
    return this.invoke<CaptureSettings>(HOST_IPC_COMMANDS.captureGetSettings)
  }

  captureUpdateSettings(settings: CaptureSettings): Promise<CaptureStatus> {
    return this.invoke<CaptureStatus>(HOST_IPC_COMMANDS.captureUpdateSettings, { settings })
  }

  captureSetSystemProxy(enabled: boolean): Promise<CaptureStatus> {
    return this.invoke<CaptureStatus>(HOST_IPC_COMMANDS.captureSetSystemProxy, { enabled })
  }

  captureDetectUpstreamProxy(): Promise<string | null> {
    return this.invoke<string | null>(HOST_IPC_COMMANDS.captureDetectUpstreamProxy)
  }

  captureProbeUpstreamProxy(proxyUrl?: string | null): Promise<UpstreamProxyProbeResult> {
    return this.invoke<UpstreamProxyProbeResult>(HOST_IPC_COMMANDS.captureProbeUpstreamProxy, {
      proxyUrl: proxyUrl ?? null,
    })
  }

  captureCheckStaleProxySnapshot(): Promise<SysProxySnapshot | null> {
    return this.invoke<SysProxySnapshot | null>(HOST_IPC_COMMANDS.captureCheckStaleProxySnapshot)
  }

  captureRestoreStaleProxy(): Promise<CaptureStatus> {
    return this.invoke<CaptureStatus>(HOST_IPC_COMMANDS.captureRestoreStaleProxy)
  }

  captureDismissStaleProxy(): Promise<CaptureStatus> {
    return this.invoke<CaptureStatus>(HOST_IPC_COMMANDS.captureDismissStaleProxy)
  }

  captureGetCaInfo(): Promise<CaInfo> {
    return this.invoke<CaInfo>(HOST_IPC_COMMANDS.captureGetCaInfo)
  }

  captureCheckCaTrust(): Promise<CaTrustState> {
    return this.invoke<CaTrustState>(HOST_IPC_COMMANDS.captureCheckCaTrust)
  }

  captureRegenerateCa(): Promise<CaInfo> {
    return this.invoke<CaInfo>(HOST_IPC_COMMANDS.captureRegenerateCa)
  }

  captureExportCa(destPath: string): Promise<CaInfo> {
    return this.invoke<CaInfo>(HOST_IPC_COMMANDS.captureExportCa, { destPath })
  }

  captureAddDomainRule(
    listKind: 'whitelist' | 'blacklist' | 'bypass',
    pattern: string,
  ): Promise<CaptureSettings> {
    return this.invoke<CaptureSettings>(HOST_IPC_COMMANDS.captureAddDomainRule, {
      listKind,
      pattern,
    })
  }

  captureRemoveDomainRule(
    listKind: 'whitelist' | 'blacklist' | 'bypass',
    pattern: string,
  ): Promise<CaptureSettings> {
    return this.invoke<CaptureSettings>(HOST_IPC_COMMANDS.captureRemoveDomainRule, {
      listKind,
      pattern,
    })
  }

  captureListBreakpoints(): Promise<CaptureBreakpointRule[]> {
    return this.invoke<CaptureBreakpointRule[]>(HOST_IPC_COMMANDS.captureListBreakpoints)
  }

  captureSaveBreakpoint(rule: CaptureBreakpointRule): Promise<CaptureBreakpointRule[]> {
    return this.invoke<CaptureBreakpointRule[]>(HOST_IPC_COMMANDS.captureSaveBreakpoint, { rule })
  }

  captureDeleteBreakpoint(id: string): Promise<CaptureBreakpointRule[]> {
    return this.invoke<CaptureBreakpointRule[]>(HOST_IPC_COMMANDS.captureDeleteBreakpoint, { id })
  }

  captureSetBreakpointsEnabled(enabled: boolean): Promise<CaptureStatus> {
    return this.invoke<CaptureStatus>(HOST_IPC_COMMANDS.captureSetBreakpointsEnabled, { enabled })
  }

  captureSetInterceptModes(
    interceptRequest: boolean,
    interceptResponse: boolean,
    scope?: BreakpointScope | null,
  ): Promise<CaptureStatus> {
    return this.invoke<CaptureStatus>(HOST_IPC_COMMANDS.captureSetInterceptModes, {
      interceptRequest,
      interceptResponse,
      scope: scope ?? null,
    })
  }

  captureListPendingIntercepts(): Promise<PendingIntercept[]> {
    return this.invoke<PendingIntercept[]>(HOST_IPC_COMMANDS.captureListPendingIntercepts)
  }

  captureResolveIntercept(
    interceptId: string,
    resolution: InterceptResolution,
  ): Promise<number> {
    return this.invoke<number>(HOST_IPC_COMMANDS.captureResolveIntercept, {
      interceptId,
      resolution,
    })
  }

  captureResumeAllIntercepts(): Promise<number> {
    return this.invoke<number>(HOST_IPC_COMMANDS.captureResumeAllIntercepts)
  }

  captureListEntries(filter: CaptureListFilter = {}): Promise<CaptureEntrySummary[]> {
    return this.invoke<CaptureEntrySummary[]>(HOST_IPC_COMMANDS.captureListEntries, { filter })
  }

  captureGetEntryDetail(id: string): Promise<CaptureEntryDetail | null> {
    return this.invoke<CaptureEntryDetail | null>(HOST_IPC_COMMANDS.captureGetEntryDetail, { id })
  }

  captureDeleteEntries(ids: string[]): Promise<number> {
    return this.invoke<number>(HOST_IPC_COMMANDS.captureDeleteEntries, { ids })
  }

  captureDeleteEntriesByHost(host: string): Promise<number> {
    return this.invoke<number>(HOST_IPC_COMMANDS.captureDeleteEntriesByHost, { host })
  }

  captureDeleteEntriesByApp(appId: string): Promise<number> {
    return this.invoke<number>(HOST_IPC_COMMANDS.captureDeleteEntriesByApp, { appId })
  }

  captureClearEntries(): Promise<number> {
    return this.invoke<number>(HOST_IPC_COMMANDS.captureClearEntries)
  }

  captureUndoEntries(): Promise<CaptureUndoResult> {
    return this.invoke<CaptureUndoResult>(HOST_IPC_COMMANDS.captureUndoEntries)
  }

  captureRedoEntries(): Promise<CaptureUndoResult> {
    return this.invoke<CaptureUndoResult>(HOST_IPC_COMMANDS.captureRedoEntries)
  }

  captureReplayEntry(entryId: string, skipBreakpoints: boolean): Promise<CaptureEntryDetail> {
    return this.invoke<CaptureEntryDetail>(HOST_IPC_COMMANDS.captureReplayEntry, {
      entryId,
      skipBreakpoints,
    })
  }

  captureReplayAdvanced(req: ReplayAdvancedRequest): Promise<ReplayAdvancedReport> {
    return this.invoke<ReplayAdvancedReport>(HOST_IPC_COMMANDS.captureReplayAdvanced, { req })
  }

  captureExportHar(
    ids: string[] | null,
    filter: CaptureListFilter | null,
    redactSensitive: boolean,
  ): Promise<string> {
    return this.invoke<string>(HOST_IPC_COMMANDS.captureExportHar, {
      ids,
      filter,
      redactSensitive,
    })
  }

  captureImportHar(harJson: string): Promise<CaptureEntrySummary[]> {
    return this.invoke<CaptureEntrySummary[]>(HOST_IPC_COMMANDS.captureImportHar, { harJson })
  }

  captureLaunchBrowser(): Promise<string> {
    return this.invoke<string>(HOST_IPC_COMMANDS.captureLaunchBrowser)
  }

  captureLaunchTerminal(): Promise<string> {
    return this.invoke<string>(HOST_IPC_COMMANDS.captureLaunchTerminal)
  }

  captureListRewriteRules(): Promise<CaptureRewriteRule[]> {
    return this.invoke<CaptureRewriteRule[]>(HOST_IPC_COMMANDS.captureListRewriteRules)
  }

  captureSaveRewriteRule(rule: CaptureRewriteRule): Promise<CaptureRewriteRule[]> {
    return this.invoke<CaptureRewriteRule[]>(HOST_IPC_COMMANDS.captureSaveRewriteRule, { rule })
  }

  captureDeleteRewriteRule(id: string): Promise<CaptureRewriteRule[]> {
    return this.invoke<CaptureRewriteRule[]>(HOST_IPC_COMMANDS.captureDeleteRewriteRule, { id })
  }

  captureGetLanInfo(): Promise<CaptureLanInfo> {
    return this.invoke<CaptureLanInfo>(HOST_IPC_COMMANDS.captureGetLanInfo)
  }

  async onCaptureEntryBatch(
    handler: (batch: CaptureEntrySummary[]) => void,
  ): Promise<UnlistenFn> {
    const transport = this.resolveTransport()
    if (!transport.listen) {
      return () => {}
    }
    return transport.listen<CaptureEntrySummary[]>(EVENT_CAPTURE_ENTRY_BATCH, handler)
  }

  async onCaptureStatusChanged(
    handler: (status: CaptureStatus) => void,
  ): Promise<UnlistenFn> {
    const transport = this.resolveTransport()
    if (!transport.listen) {
      return () => {}
    }
    return transport.listen<CaptureStatus>(EVENT_CAPTURE_STATUS_CHANGED, handler)
  }

  async onCaptureInterceptPending(
    handler: (event: InterceptPendingEvent) => void,
  ): Promise<UnlistenFn> {
    const transport = this.resolveTransport()
    if (!transport.listen) {
      return () => {}
    }
    return transport.listen<InterceptPendingEvent>(EVENT_CAPTURE_INTERCEPT_PENDING, handler)
  }
}

export const hostClient = new HostClient()

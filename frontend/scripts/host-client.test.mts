import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  LOAD_REPORT_FORMAT,
  PROJECT_FORMAT,
  type ExampleStub,
  type SimMockProjectEnvelope,
} from '../src/types/contracts.ts'
import {
  EVENT_MOCK_TRAFFIC,
  EVENT_WORKSPACE_CHANGED,
  type LoadStreamEvent,
  type SseReceivedEvent,
  type WorkspaceReloadNotification,
  type WorkspaceTrafficNotification,
  type WsFrameMessage,
} from '../src/types/host.ts'
import {
  detectLocalMockNotRunningError,
  formatHostError,
  isHostErrorCode,
  isPortInUseError,
  isSecretLeakError,
  parseHostError,
} from '../src/utils/hostError.ts'
import {
  HOST_IPC_COMMANDS,
  HostClient,
  createBrowserDemoTransport,
  isTauriRuntime,
  type HostChannelHandle,
  type HostTransport,
} from '../src/services/hostClient.ts'

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const FRONTEND_DIR = resolve(THIS_DIR, '..')
const DESKTOP_ROOT = resolve(FRONTEND_DIR, '..')
const WORKSPACE_ROOT = resolve(DESKTOP_ROOT, '..')

function cloneDeepForTest<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function makeSampleStub(name = 'Default'): ExampleStub {
  return {
    name,
    match_headers: {},
    match_query: {},
    match_body: {},
    match_mode: 'all',
    match_path_params: {},
    pre_steps: [],
    status_code: 200,
    response_headers: { 'content-type': 'application/json' },
    response_body: '{"ok":true}',
    response_format: 'json',
    response_delay: 0,
    delay_strategy: 'fixed',
    delay_min: 0,
    delay_max: 0,
    asset_delivery: 'inline',
    is_recorded: false,
    sort_order: 1,
    is_default: true,
    sse_events: null,
    ws_rules: null,
  }
}

function makeSampleProject(): SimMockProjectEnvelope {
  return {
    format: PROJECT_FORMAT,
    exported_at: '2026-12-07T00:00:00Z',
    project: {
      code: 'sample',
      name: 'Sample',
      description: '',
      faker_locale: 'zh_CN',
      base_path: '',
      default_port: 9000,
      global_headers: {},
      upstream_proxy: null,
    },
    directories: [],
    environments: [],
    apis: [],
    bank: { datasources: [], variables: [], operations: [] },
    scenarios: [],
    load_plans: [],
    assets_manifest: [],
  }
}

test('contracts.ts stays synchronized with simmock-core generated contracts and constants', () => {
  assert.equal(PROJECT_FORMAT, 'simmock-project')
  assert.equal(LOAD_REPORT_FORMAT, 'simmock-load-report')

  const localContractsPath = resolve(FRONTEND_DIR, 'src/types/contracts.ts')
  const coreContractsPath = resolve(WORKSPACE_ROOT, 'simmock-core/schemas/generated/contracts.ts')

  assert.ok(existsSync(localContractsPath), 'desktop contracts.ts must exist')
  const localContent = readFileSync(localContractsPath, 'utf8')
  assert.ok(localContent.includes('export interface SimMockProjectEnvelope'))
  assert.ok(localContent.includes('export interface LoadReportEnvelope'))
  assert.ok(localContent.includes('export interface SyncPlan'))

  if (existsSync(coreContractsPath)) {
    const coreContent = readFileSync(coreContractsPath, 'utf8')
    assert.equal(
      localContent,
      coreContent,
      'frontend/src/types/contracts.ts must match simmock-core/schemas/generated/contracts.ts',
    )
  }
})

test('all 119 canonical HOST_IPC_COMMANDS are registered in src-tauri/src/lib.rs', () => {
  const libRsPath = resolve(DESKTOP_ROOT, 'src-tauri/src/lib.rs')
  const libRs = readFileSync(libRsPath, 'utf8')
  const commands = Object.values(HOST_IPC_COMMANDS)
  assert.equal(commands.length, 119)
  for (const cmd of commands) {
    assert.ok(
      libRs.includes(`commands::${cmd},`),
      `Command "${cmd}" must be registered in src-tauri/src/lib.rs`,
    )
  }
})

test('HostClient maps all 119 IPC commands, camelCase Tauri arguments, Channels, and event listeners', async () => {
  const recorded: Array<{ cmd: string; args?: Record<string, unknown> }> = []
  const subscribed = new Map<string, (payload: unknown) => void>()
  let unlistened = 0

  const transport: HostTransport = {
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      recorded.push({ cmd, args })
      if (cmd === 'debug_execute_sse') {
        const channel = args?.onEvent as HostChannelHandle<SseReceivedEvent>
        channel.onmessage?.({ event: 'tick', id: '1', data: 'hello', retry_ms: null })
      }
      if (cmd === 'debug_execute_ws') {
        const channel = args?.onEvent as HostChannelHandle<WsFrameMessage>
        channel.onmessage?.({ frame_type: 'text', payload: 'pong' })
      }
      if (cmd === 'load_start') {
        const channel = args?.onEvent as HostChannelHandle<LoadStreamEvent>
        channel.onmessage?.({
          type: 'started',
          run_id: 'r1',
          slice_id: 's1',
          main_bank_ops_warning: [],
          started_at_utc: '2026-12-07T00:00:00Z',
        })
      }
      return {} as T
    },
    createChannel<T>(onmessage: (event: T) => void): HostChannelHandle<T> {
      return { onmessage }
    },
    async listen<T>(eventName: string, handler: (payload: T) => void) {
      subscribed.set(eventName, (payload) => handler(payload as T))
      return () => {
        unlistened += 1
        subscribed.delete(eventName)
      }
    },
  }

  const client = new HostClient(transport)
  const sampleProject = makeSampleProject()
  const sampleStub = makeSampleStub()

  // Workspace (17)
  await client.workspaceList()
  await client.workspaceOpen('/tmp/ws')
  await client.workspaceCreate('/tmp/ws-new', 'demo', 'Demo', 9100)
  await client.workspaceInspectFolder('/tmp/ws')
  await client.workspaceSave('ws-1', sampleProject)
  await client.workspaceSaveRequests('ws-1', [], ['orders'])
  await client.workspaceClose('ws-1')
  await client.workspaceRemove('ws-1')
  await client.workspaceOpenInFileManager('ws-1')
  await client.workspaceGetSnapshot('ws-1')
  await client.workspaceSetActiveEnv('ws-1', 'local-mock')
  await client.workspaceSetPortOverride('ws-1', 9200)
  await client.workspaceSearch('ws-1', 'orders', 'http', 20)
  await client.workspaceExportBundle('ws-1', 'native_json', 'GET:/orders')
  await client.workspaceImportContent('ws-1', '{}', 'native', { default_port: 9000 })
  await client.workspacePreviewCsvAsset('ws-1', 'users_csv', 20)
  await client.workspaceSaveCsvAsset('ws-1', 'users_csv', 'users.csv', 'id,name\n1,Alice\n')

  // Mock & Snapshots (8)
  await client.mockStart('ws-1', 9300)
  await client.mockStop('ws-1')
  await client.mockStatusList()
  await client.mockLogsQuery({ workspace_id: 'ws-1', protocol: 'http', limit: 25 })
  await client.mockLogsClear('ws-1')
  await client.exampleVersionsList('ws-1', 'GET:/orders', 'Default', 10)
  await client.exampleVersionSnapshot('ws-1', 'GET:/orders', sampleStub, 'before edit')
  await client.exampleVersionRollback('ws-1', 42)

  // Debug & Helpers (19)
  const sampleHistoryRecord = {
    id: 'hist-1',
    workspace_id: 'ws-1',
    protocol: 'http',
    method: 'GET',
    url: 'http://127.0.0.1:9000/orders',
    status_code: 200,
    latency_ms: 12,
    response_size_bytes: 32,
    request_snapshot_json: '{}',
    response_snapshot_json: '{}',
    error_json: null,
    created_at_utc: '2026-12-24T00:00:00Z',
  }
  await client.debugExecuteHttp({ method: 'GET', url: 'http://127.0.0.1:9000/orders' })
  await client.debugCancelRequest('req-cancel-1')
  await client.debugHistoryList({ workspace_id: 'ws-1', limit: 20 })
  await client.debugHistoryDelete('hist-1')
  await client.debugHistoryClear('ws-1')
  await client.debugHistoryClearReturning('ws-1')
  await client.debugHistoryRestore([sampleHistoryRecord])
  await client.debugHistoryDeleteBatch(['hist-1'])
  await client.debugSaveResponseFile('/tmp/resp.bin', 'AQID', null)
  await client.debugApplyExtractedVars('ws-1', 'local-mock', [
    { variable_name: 'token', value: 'abc', save_as_secret: false },
  ])
  await client.debugExecuteGraphQl({ url: 'http://127.0.0.1:9000/graphql', query: '{ ping }' })
  const sseEvents: SseReceivedEvent[] = []
  await client.debugExecuteSse({ url: 'http://127.0.0.1:9000/sse' }, (ev) => sseEvents.push(ev))
  const wsFrames: WsFrameMessage[] = []
  await client.debugExecuteWs({ url: 'ws://127.0.0.1:9000/ws' }, (frame) => wsFrames.push(frame))
  await client.debugWsConnect(
    { session_id: 'ws-live-1', url: 'ws://127.0.0.1:9000/ws' },
    () => {},
  )
  await client.debugWsSend({
    session_id: 'ws-live-1',
    frame: { frame_type: 'text', payload: 'hello' },
  })
  await client.debugWsDisconnect('ws-live-1')
  await client.debugExecuteGrpc(
    { endpoint: 'http://127.0.0.1:9000', service: 'demo.Greeter', method_name: 'SayHello' },
    'ws-1',
  )
  await client.protoInspect('ws-1', { 'demo.proto': 'syntax = "proto3";' })
  await client.templateListFunctions()
  await client.templatePreview({ template_source: '{"id":"${faker.uuid()}"}', context: {} })
  await client.matcherTemplatize({ input: { email: 'a@b.com' } })
  await client.matcherSchemaDiff({ expected: { a: 1 }, actual: { a: '1' } })

  // Data Bank & Scenario (3)
  await client.bankTestDatasource('ws-1', 'local_sqlite')
  await client.bankExecuteOperation({ workspace_id: 'ws-1', operation_key: 'count_orders' })
  await client.scenarioExecute({ workspace_id: 'ws-1', scenario_id: 'order-smoke' })

  // Load & Reports (7)
  const loadEvents: LoadStreamEvent[] = []
  await client.loadStart({ workspace_id: 'ws-1', plan_id: 'plan-1' }, (ev) => loadEvents.push(ev))
  await client.loadStop('r1')
  await client.loadActiveRuns()
  await client.loadReportsList('ws-1', 'plan-1', 15)
  await client.loadReportGet('ws-1', 'rep-1')
  await client.loadReportDelete('ws-1', 'rep-1')
  await client.loadReportsCompare('ws-1', 'rep-1', 'rep-2')

  // Sync (4)
  await client.syncComputePlan('ws-1', sampleProject, true)
  await client.syncPull('ws-1', 'https://server.local', 'proj-1', 'keychain://sync/tok')
  await client.syncPush('ws-1', 'https://server.local', 'proj-1', 'keychain://sync/tok', false)
  await client.syncCommitResolution({
    workspace_id: 'ws-1',
    merged_project: sampleProject,
    remote_project: sampleProject,
    acknowledged_entity_keys: ['dir:orders'],
    include_local_envs: false,
  })

  // Credentials (4)
  await client.secretSet('ws-1', 'API_KEY', 'secret-val')
  await client.secretDelete('ws-1', 'API_KEY')
  await client.secretListKeys('ws-1')
  await client.secretHas('ws-1', 'API_KEY')

  // Platform, Dialog & Tray (10)
  await client.getPlatformInfo()
  await client.setWindowThemeBg('dark')
  await client.openLogsDir()
  await client.pickFolder()
  await client.pickFile([{ name: 'JSON', extensions: ['json'] }])
  await client.saveFile('export.json')
  await client.updateTrayServices([{ id: 'ws-1', name: 'Demo', port: 9000, running: true, request_count: 3 }])
  await client.setCloseBehavior(true)
  await client.setAppLocale('zh-CN')
  await client.appQuit()

  // HTTP/HTTPS Traffic Capture Proxy (33)
  await client.captureGetStatus()
  await client.captureStart()
  await client.captureStop()
  await client.capturePauseRecording(true)
  await client.captureGetSettings()
  await client.captureUpdateSettings({
    port: 8888,
    bind_host: '127.0.0.1',
    auto_system_proxy: false,
    capture_loopback: false,
    upstream_proxy_mode: 'auto_follow_original',
    manual_upstream_proxy: null,
    https_decrypt_mode: 'all',
    decrypt_whitelist: [],
    decrypt_blacklist: [],
    bypass_domains: ['localhost'],
    allow_insecure_upstream: false,
    breakpoint_timeout_secs: 120,
    breakpoint_max_body_bytes: 4194304,
    replay_skip_breakpoints: true,
    memory_window_limit: 2000,
    sqlite_max_entries: 10000,
    body_preview_max_bytes: 2097152,
    clear_on_exit: false,
    redact_sensitive_on_export: true,
  })
  await client.captureSetSystemProxy(true)
  await client.captureDetectUpstreamProxy()
  await client.captureProbeUpstreamProxy('http://127.0.0.1:7890')
  await client.captureCheckStaleProxySnapshot()
  await client.captureRestoreStaleProxy()
  await client.captureDismissStaleProxy()
  await client.captureGetCaInfo()
  await client.captureCheckCaTrust()
  await client.captureRegenerateCa()
  await client.captureExportCa('/tmp/ca.crt')
  await client.captureAddDomainRule('blacklist', '*.apple.com')
  await client.captureRemoveDomainRule('blacklist', '*.apple.com')
  await client.captureListBreakpoints()
  await client.captureSaveBreakpoint({
    id: 'bp-1',
    name: 'Order',
    enabled: true,
    url_pattern: '*/orders*',
    is_regex: false,
    methods: ['POST'],
    break_request: true,
    break_response: false,
    status_filter: null,
    sort_order: 1,
  })
  await client.captureDeleteBreakpoint('bp-1')
  await client.captureSetBreakpointsEnabled(true)
  await client.captureSetInterceptModes(true, false, 'all')
  await client.captureListPendingIntercepts()
  await client.captureResolveIntercept('i-1', { action: 'skip' })
  await client.captureResumeAllIntercepts()
  await client.captureListEntries({})
  await client.captureGetEntryDetail('e-1')
  await client.captureDeleteEntries(['e-1'])
  await client.captureDeleteEntriesByHost('example.com')
  await client.captureDeleteEntriesByApp('com.google.chrome')
  await client.captureClearEntries()
  await client.captureUndoEntries()
  await client.captureRedoEntries()
  await client.captureReplayEntry('e-1', true)
  await client.captureReplayAdvanced({
    entry_id: 'e-1',
    count: 2,
    concurrency: 1,
    interval_ms: 0,
    skip_breakpoints: true,
  })
  await client.captureExportHar(null, null, true)
  await client.captureImportHar('{"log":{"entries":[]}}')
  await client.captureLaunchBrowser()
  await client.captureLaunchTerminal()
  await client.captureListRewriteRules()
  await client.captureSaveRewriteRule({
    id: 'rw-1',
    name: 'MockRule',
    enabled: true,
    kind: 'map_local_mock',
    url_pattern: '*/api/users',
    is_regex: false,
    methods: [],
    target_url: null,
    local_file_path: null,
    mock_port: 9000,
    mock_path_override: null,
    actions: [],
    sort_order: 1,
  })
  await client.captureDeleteRewriteRule('rw-1')
  await client.captureGetLanInfo()

  assert.equal(recorded.length, 119)
  const calledCmds = new Set(recorded.map((r) => r.cmd))
  for (const expectedCmd of Object.values(HOST_IPC_COMMANDS)) {
    assert.ok(calledCmds.has(expectedCmd), `Expected command "${expectedCmd}" to be invoked`)
  }

  // Verify Tauri v2 camelCase parameter keys on critical commands
  const byCmd = (cmd: string) => recorded.find((r) => r.cmd === cmd)?.args ?? {}
  assert.deepEqual(byCmd('capture_probe_upstream_proxy'), { proxyUrl: 'http://127.0.0.1:7890' })
  assert.deepEqual(byCmd('debug_history_clear_returning'), { workspaceId: 'ws-1' })
  assert.deepEqual(byCmd('debug_history_restore'), { records: [sampleHistoryRecord] })
  assert.deepEqual(byCmd('debug_history_delete_batch'), { ids: ['hist-1'] })
  assert.deepEqual(byCmd('workspace_remove'), { workspaceId: 'ws-1' })
  assert.deepEqual(byCmd('workspace_open_in_file_manager'), { workspaceId: 'ws-1' })
  assert.deepEqual(byCmd('set_app_locale'), { locale: 'zh-CN' })
  assert.deepEqual(byCmd('workspace_save_requests'), {
    workspaceId: 'ws-1',
    requests: [],
    requestDirectories: ['orders'],
  })
  assert.deepEqual(byCmd('workspace_preview_csv_asset'), {
    workspaceId: 'ws-1',
    assetKey: 'users_csv',
    maxRows: 20,
  })
  assert.deepEqual(byCmd('workspace_save_csv_asset'), {
    workspaceId: 'ws-1',
    assetKey: 'users_csv',
    filename: 'users.csv',
    content: 'id,name\n1,Alice\n',
  })
  assert.deepEqual(Object.keys(byCmd('workspace_create')).sort(), [
    'defaultPort',
    'name',
    'projectCode',
    'rootPath',
  ])
  assert.deepEqual(byCmd('workspace_inspect_folder'), {
    folderPath: '/tmp/ws',
  })
  assert.deepEqual(byCmd('workspace_set_active_env'), {
    workspaceId: 'ws-1',
    envSlug: 'local-mock',
  })
  assert.deepEqual(byCmd('workspace_set_port_override'), {
    workspaceId: 'ws-1',
    portOverride: 9200,
  })
  assert.deepEqual(byCmd('mock_start'), { workspaceId: 'ws-1', portOverride: 9300 })
  assert.deepEqual(Object.keys(byCmd('sync_compute_plan')).sort(), [
    'includeLocalEnvs',
    'remoteProject',
    'workspaceId',
  ])
  assert.deepEqual(Object.keys(byCmd('sync_push')).sort(), [
    'includeLocalEnvs',
    'projectId',
    'serverUrl',
    'tokenSecretRef',
    'workspaceId',
  ])
  assert.deepEqual(Object.keys(byCmd('sync_commit_resolution')), ['req'])
  assert.deepEqual(byCmd('load_reports_compare'), {
    workspaceId: 'ws-1',
    baselineReportId: 'rep-1',
    candidateReportId: 'rep-2',
  })
  assert.deepEqual(byCmd('set_close_behavior'), { minimizeToTray: true })
  assert.deepEqual(byCmd('save_file'), { defaultName: 'export.json' })
  assert.deepEqual(Object.keys(byCmd('proto_inspect')).sort(), [
    'inlineProtoSources',
    'workspaceId',
  ])

  // Verify streaming Channel callbacks delivered events
  assert.equal(sseEvents.length, 1)
  assert.equal(sseEvents[0].data, 'hello')
  assert.equal(wsFrames.length, 1)
  assert.equal(wsFrames[0].payload, 'pong')
  assert.equal(loadEvents.length, 1)
  assert.equal(loadEvents[0].type, 'started')

  // Verify Tauri event subscriptions & unlisten cleanup
  const trafficReceived: WorkspaceTrafficNotification[] = []
  const reloadReceived: WorkspaceReloadNotification[] = []
  const unlistenTraffic = await client.onMockTraffic((n) => trafficReceived.push(n))
  const unlistenReload = await client.onWorkspaceChanged((n) => reloadReceived.push(n))

  subscribed.get(EVENT_MOCK_TRAFFIC)?.({
    workspace_id: 'ws-1',
    request_count: 1,
    event: {
      id: 'ev-1',
      port: 9000,
      protocol: 'http',
      method: 'GET',
      path: '/orders',
      status_code: 200,
      latency_ms: 4,
      match_source: 'stub',
      matched_api_key: 'GET:/orders',
      matched_example_name: 'Default',
      request_headers: {},
      response_headers: {},
      request_preview: '',
      response_preview: '{}',
      timestamp_utc: '2026-12-07T00:00:00Z',
    },
  })
  subscribed.get(EVENT_WORKSPACE_CHANGED)?.({
    workspace_id: 'ws-1',
    root_path: '/tmp/ws',
    changed_relative_paths: ['apis/orders.api.json'],
    parse_errors: [],
    mock_reloaded: true,
    reloaded_at_utc: '2026-12-07T00:00:00Z',
  })

  assert.equal(trafficReceived.length, 1)
  assert.equal(reloadReceived.length, 1)
  unlistenTraffic()
  unlistenReload()
  assert.equal(unlistened, 2)
})

test('hostError parses DesktopHostError, BilingualError, Error/JSON strings, port conflicts, and secret leaks', () => {
  const hostErr = {
    code: 'desktop.port_in_use',
    message_zh: '本地端口 8787 已被占用，请在工作区设置中更换端口后重试',
    message_en: 'Local port 8787 is already in use; choose another port',
  }
  assert.equal(parseHostError(hostErr).code, 'desktop.port_in_use')
  assert.equal(formatHostError(hostErr, 'zh-CN'), hostErr.message_zh)
  assert.equal(formatHostError(hostErr, 'en-US'), hostErr.message_en)
  assert.equal(isHostErrorCode(hostErr, 'desktop.port_in_use'), true)
  assert.deepEqual(isPortInUseError(hostErr), { port: 8787 })
  assert.equal(isSecretLeakError(hostErr), false)

  // Port extraction from Chinese-only port message & fallback null port
  assert.deepEqual(
    isPortInUseError({
      code: 'desktop.port_in_use',
      message_zh: '端口 18080 已被占用',
      message_en: 'Port unavailable',
    }),
    { port: 18080 },
  )
  assert.deepEqual(
    isPortInUseError({
      code: 'desktop.port_in_use',
      message_zh: '端口占用',
      message_en: 'Already in use',
    }),
    { port: null },
  )
  assert.equal(isPortInUseError(new Error('some unrelated error')), null)

  // Local Mock not running detection
  const baseCtx = {
    hasActiveWorkspace: true,
    mockRunning: false,
    expectedMockPort: 9000,
    requestUrl: 'http://127.0.0.1:9000/api/orders',
  }
  assert.deepEqual(
    detectLocalMockNotRunningError(
      {
        code: 'desktop.mock_not_running',
        message_zh: '当前请求指向本地 Mock 服务（127.0.0.1:9123），但 Mock 服务尚未启动',
        message_en: 'This request targets the local Mock server (127.0.0.1:9123), which is not running.',
      },
      baseCtx,
    ),
    { port: 9123 },
  )
  const rawRefused = (target: string) => ({
    code: 'runner.connect_failed',
    message_zh: `网络连接失败：TCP 连接 \`${target}\` 失败: Connection refused (os error 61)`,
    message_en: `Network connection failed: TCP connect to \`${target}\` failed: Connection refused (os error 61)`,
  })
  assert.deepEqual(detectLocalMockNotRunningError(rawRefused('127.0.0.1:9000'), baseCtx), {
    port: 9000,
  })
  assert.deepEqual(
    detectLocalMockNotRunningError(rawRefused('localhost:9000'), {
      ...baseCtx,
      requestUrl: 'http://localhost:9000/api',
    }),
    { port: 9000 },
  )
  assert.deepEqual(
    detectLocalMockNotRunningError(rawRefused('[::1]:9000'), {
      ...baseCtx,
      requestUrl: 'ws://[::1]:9000/ws',
    }),
    { port: 9000 },
  )
  // Variable URL falls back to port extracted from error text
  assert.deepEqual(
    detectLocalMockNotRunningError(rawRefused('127.0.0.1:9000'), {
      ...baseCtx,
      requestUrl: '${vars.BASE_URL}/api',
    }),
    { port: 9000 },
  )
  // Mismatched port, external host, running mock, and non-refused error do not match
  assert.equal(
    detectLocalMockNotRunningError(rawRefused('127.0.0.1:8080'), {
      ...baseCtx,
      requestUrl: 'http://127.0.0.1:8080/api',
    }),
    null,
  )
  assert.equal(
    detectLocalMockNotRunningError(rawRefused('example.com:9000'), {
      ...baseCtx,
      requestUrl: 'http://example.com:9000/api',
    }),
    null,
  )
  assert.equal(
    detectLocalMockNotRunningError(rawRefused('127.0.0.1:9000'), {
      ...baseCtx,
      mockRunning: true,
    }),
    null,
  )
  assert.equal(
    detectLocalMockNotRunningError(
      {
        code: 'runner.connect_failed',
        message_zh: '网络连接失败：TLS 握手失败',
        message_en: 'Network connection failed: TLS handshake failed',
      },
      baseCtx,
    ),
    null,
  )

  // BilingualError conversion
  const bilingual = {
    code: 'protocol.secret_plaintext_forbidden',
    zh: '检测到明文密钥',
    en: 'Plaintext secret forbidden',
  }
  const parsedBilingual = parseHostError(bilingual)
  assert.equal(parsedBilingual.code, 'protocol.secret_plaintext_forbidden')
  assert.equal(formatHostError(bilingual, 'zh-CN'), '检测到明文密钥')
  assert.equal(formatHostError(bilingual, 'en-US'), 'Plaintext secret forbidden')
  assert.equal(isSecretLeakError(bilingual), true)
  assert.equal(
    isSecretLeakError({
      code: 'protocol.secret_leak_detected',
      message_zh: '泄露',
      message_en: 'Leak',
    }),
    true,
  )

  // JSON-encoded Error message and details formatting
  const jsonWrapped = new Error(
    JSON.stringify({
      code: 'desktop.io_error',
      message_zh: '写入失败',
      message_en: 'Write failed',
      details: 'EACCES',
    }),
  )
  assert.equal(parseHostError(jsonWrapped).code, 'desktop.io_error')
  assert.equal(formatHostError(jsonWrapped, 'en-US'), 'Write failed (EACCES)')

  // Plain string & unknown object fallback
  assert.equal(parseHostError('plain failure').code, 'desktop.unknown_error')
  assert.equal(formatHostError('plain failure', 'zh-CN'), 'plain failure')
  assert.equal(parseHostError(null).message_en, 'Unknown error')
})

test('browser demo fallback adapter supports full workflow without Tauri internals and zero Web Storage secret leaks', async () => {
  assert.equal(isTauriRuntime(), false)

  const storageWrites: string[] = []
  const origLocal = (globalThis as Record<string, unknown>).localStorage
  const origSession = (globalThis as Record<string, unknown>).sessionStorage
  ;(globalThis as Record<string, unknown>).localStorage = {
    setItem: (k: string) => storageWrites.push(`local:${k}`),
    getItem: () => null,
    removeItem: () => {},
  }
  ;(globalThis as Record<string, unknown>).sessionStorage = {
    setItem: (k: string) => storageWrites.push(`session:${k}`),
    getItem: () => null,
    removeItem: () => {},
  }

  try {
    const client = new HostClient()

    // Initial demo workspace exists with 5 protocols
    const initialList = await client.workspaceList()
    assert.equal(initialList.length, 1)
    const demoId = initialList[0].record.id
    const demoSnap = await client.workspaceGetSnapshot(demoId)
    const protocols = new Set(demoSnap.project.apis.map((a) => a.protocol))
    assert.deepEqual(
      Array.from(protocols).sort(),
      ['graphql', 'grpc', 'http', 'sse', 'websocket'],
    )

    // Create, open, update env, save, and search a new workspace
    const created = await client.workspaceCreate('/demo/workspaces', 'payments', 'Payments', 9091)
    assert.equal(created.record.project_code, 'payments')
    assert.equal(created.record.root_path, '/demo/workspaces/Payments')

    const inspectExisting = await client.workspaceInspectFolder('/demo/workspaces/Payments/')
    assert.equal(inspectExisting.status, 'existing_workspace')
    assert.equal(inspectExisting.resolved_path, '/demo/workspaces/Payments')
    assert.equal(inspectExisting.project_code, 'payments')
    assert.equal(inspectExisting.name, 'Payments')
    assert.equal(inspectExisting.default_port, 9091)

    const inspectParent = await client.workspaceInspectFolder('/demo/workspaces')
    assert.equal(inspectParent.status, 'empty_or_new')
    assert.equal(inspectParent.project_code, null)

    const inspectMissing = await client.workspaceInspectFolder('/demo/workspaces/Uncreated')
    assert.equal(inspectMissing.status, 'empty_or_new')
    assert.equal(inspectMissing.resolved_path, '/demo/workspaces/Uncreated')

    const reopened = await client.workspaceOpen('/demo/workspaces')
    assert.equal(reopened.record.id, created.record.id)
    const reopenedDirect = await client.workspaceOpen('/demo/workspaces/Payments')
    assert.equal(reopenedDirect.record.id, created.record.id)

    const billing = await client.workspaceCreate('/demo/workspaces', 'billing', 'Billing', 9092)
    assert.equal(billing.record.root_path, '/demo/workspaces/Billing')
    await assert.rejects(
      () => client.workspaceOpen('/demo/workspaces'),
      (err: unknown) =>
        typeof err === 'object' &&
        err !== null &&
        (err as { code?: string }).code === 'desktop.workspace_selection_ambiguous',
    )

    const nestedCheck = await client.workspaceCreate('/demo/custom/Custom', 'custom', 'Custom', 9093)
    assert.equal(nestedCheck.record.root_path, '/demo/custom/Custom')

    await client.workspaceSetActiveEnv(created.record.id, 'local-mock')
    const updatedProject = structuredClone(created.project)
    updatedProject.project.name = 'Payments Updated'
    const saved = await client.workspaceSave(created.record.id, updatedProject)
    assert.equal(saved.record.name, 'Payments Updated')

    // Saved requests round-trip, search index entry, and secret gate in demo transport
    const savedReqResp = await client.workspaceSaveRequests(
      created.record.id,
      [
        {
          id: 'req-demo-1',
          name: 'Create Payment',
          directory_path: 'payments',
          sort_order: 1,
          protocol: 'http',
          method: 'POST',
          url: 'https://pay.example.com/v1/charges',
          params: [],
          headers: [
            {
              key: 'Authorization',
              value: 'Bearer ${vars.PAY_TOKEN}',
              enabled: true,
              description: '',
            },
          ],
          body_mode: 'json',
          body_text: '{"amount":100}',
          graphql_query: '',
          graphql_variables: '{}',
          graphql_operation_name: '',
          grpc_service: '',
          grpc_method: '',
          grpc_call_type: 'unary',
          grpc_message_json: '{}',
          grpc_metadata: [],
          ws_send_text: '',
          ws_frame_type: 'text',
          assertions: [],
          description: '',
        },
      ],
      ['payments'],
    )
    assert.equal(savedReqResp.requests.length, 1)
    assert.deepEqual(savedReqResp.request_directories, ['payments'])
    const reqSearchHits = await client.workspaceSearch(created.record.id, 'Create Payment', 'http', 10)
    assert.ok(
      reqSearchHits.some((hit) => hit.entity_kind === 'request' && hit.entity_key === 'req-demo-1'),
    )
    await assert.rejects(
      () =>
        client.workspaceSaveRequests(
          created.record.id,
          [
            {
              ...savedReqResp.requests[0],
              headers: [
                { key: 'Authorization', value: 'Bearer raw-secret-value', enabled: true, description: '' },
              ],
            },
          ],
          ['payments'],
        ),
      (err: unknown) =>
        isSecretLeakError(err) &&
        parseHostError(err).code === 'desktop.request_secret_plaintext_forbidden',
    )

    // Secret hygiene hard-gate rejects plaintext secret default_value on save
    const leakyProject = structuredClone(created.project)
    leakyProject.environments[0].variables.push({
      key: 'LEAKED_KEY',
      default_value: 'plaintext-nope',
      is_secret: true,
      description: '',
    })
    await assert.rejects(
      () => client.workspaceSave(created.record.id, leakyProject),
      (err: unknown) => isSecretLeakError(err),
    )

    // Mock start / port conflict detection / stop
    const status1 = await client.mockStart(demoId, 9555)
    assert.equal(status1.running, true)
    assert.equal(status1.port, 9555)
    await assert.rejects(
      () => client.mockStart(created.record.id, 9555),
      (err: unknown) => isPortInUseError(err)?.port === 9555,
    )
    await client.mockStop(demoId)
    assert.equal((await client.mockStatusList()).length, 0)

    // Search & template preview & templatize & schema diff
    const searchHits = await client.workspaceSearch(demoId, 'order', 'http', 10)
    assert.ok(searchHits.length >= 1)
    const rendered = await client.templatePreview({
      template_source: '{"customer":"${faker.name()}","env":"${vars.env}"}',
      context: { env: 'local' },
    })
    assert.deepEqual(rendered, { customer: '张演示', env: 'local' })
    const templatized = await client.matcherTemplatize({
      input: { email: 'alice@example.com' },
    })
    assert.deepEqual(templatized, { email: '${faker.email()}' })
    const diff = await client.matcherSchemaDiff({
      expected: { id: 1, name: 'ok' },
      actual: { id: 'wrong' },
    })
    assert.equal(diff.clean, false)
    assert.equal(diff.diff_count, 2)

    // Streaming SSE, WS, and Load callbacks in browser preview
    const sseEvents: SseReceivedEvent[] = []
    const sseResult = await client.debugExecuteSse({ url: 'http://127.0.0.1:9000/events' }, (e) =>
      sseEvents.push(e),
    )
    assert.equal(sseEvents.length, sseResult.events.length)
    assert.ok(sseEvents.length >= 2)

    const wsFrames: WsFrameMessage[] = []
    const wsResult = await client.debugExecuteWs(
      {
        url: 'ws://127.0.0.1:9000/ws',
        outbound_frames: [{ frame_type: 'text', payload: 'ping' }],
      },
      (f) => wsFrames.push(f),
    )
    assert.equal(wsFrames.length, wsResult.received_frames.length)

    // Interactive WebSocket connect -> send -> disconnect roundtrip in browser demo transport
    const liveEvents: unknown[] = []
    const wsConn = await client.debugWsConnect(
      { session_id: 'demo-ws-1', url: 'ws://127.0.0.1:9000/ws/chat' },
      (ev) => liveEvents.push(ev),
    )
    assert.equal(wsConn.status_code, 101)
    assert.equal(liveEvents.length, 1)
    const sent = await client.debugWsSend({
      session_id: 'demo-ws-1',
      frame: { frame_type: 'text', payload: 'hello-live' },
    })
    assert.equal(sent.payload, 'hello-live')
    assert.equal(liveEvents.length, 2)
    assert.equal(await client.debugWsDisconnect('demo-ws-1'), true)
    assert.equal(liveEvents.length, 3)
    await assert.rejects(
      () =>
        client.debugWsSend({
          session_id: 'demo-ws-1',
          frame: { frame_type: 'text', payload: 'after-close' },
        }),
    )

    const loadEvents: LoadStreamEvent[] = []
    const receipt = await client.loadStart(
      { workspace_id: demoId, plan_id: 'order-baseline' },
      (ev) => loadEvents.push(ev),
    )
    assert.ok(receipt.run_id.length > 0)
    assert.deepEqual(
      loadEvents.map((e) => e.type),
      ['started', 'tick', 'completed'],
    )

    // Demo CSV preview & save roundtrip in browser fallback
    const seededPreview = await client.workspacePreviewCsvAsset(demoId, 'users_csv', 2)
    assert.deepEqual(seededPreview.headers, ['user_id', 'email', 'tier'])
    assert.equal(seededPreview.rows.length, 2)
    assert.equal(seededPreview.truncated, true)

    const savedCsvEntry = await client.workspaceSaveCsvAsset(
      created.record.id,
      'orders_csv',
      'orders.csv',
      'order_id,amount\n"ord,1",99.5\n"ord,2",42.0\n',
    )
    assert.equal(savedCsvEntry.kind, 'dataset_csv')
    assert.equal(savedCsvEntry.relative_path, 'datasets/orders.csv')
    assert.equal(savedCsvEntry.sha256.length, 64)
    const savedProjWithCsv = structuredClone(saved.project)
    savedProjWithCsv.assets_manifest.push(savedCsvEntry)
    await client.workspaceSave(created.record.id, savedProjWithCsv)
    const uploadedPreview = await client.workspacePreviewCsvAsset(created.record.id, 'orders_csv', 20)
    assert.deepEqual(uploadedPreview.headers, ['order_id', 'amount'])
    assert.deepEqual(uploadedPreview.rows, [
      ['ord,1', '99.5'],
      ['ord,2', '42.0'],
    ])
    assert.equal(uploadedPreview.truncated, false)

    // Memory-only credential vault: zero Web Storage writes, zero plaintext returned
    assert.equal(await client.secretHas('demo-scope', 'API_TOKEN'), false)
    await client.secretSet('demo-scope', 'API_TOKEN', 'super-secret-value-123')
    assert.equal(await client.secretHas('demo-scope', 'API_TOKEN'), true)
    assert.deepEqual(await client.secretListKeys('demo-scope'), ['API_TOKEN'])
    await client.secretDelete('demo-scope', 'API_TOKEN')
    assert.equal(await client.secretHas('demo-scope', 'API_TOKEN'), false)
    assert.equal(storageWrites.length, 0, 'Secrets must never be persisted into Web Storage')

    // Demo syncPull, syncCommitResolution (managed_by_server preservation & secret guard)
    const pulledDemo = await client.syncPull(
      demoId,
      'https://sync.simmock.dev/',
      'demo-proj',
      'keychain://simmock/server-sync/demo',
    )
    assert.equal(pulledDemo.project.code, demoSnap.project.project.code)

    const remoteWithManaged = cloneDeepForTest(pulledDemo)
    remoteWithManaged.bank.datasources.push({
      key: 'server_preset_pg',
      name: 'Server Preset PG',
      scope: 'server',
      managed_by_server: true,
      db_type: 'postgres',
      host: 'pg.internal',
      port: 5432,
      database_name: 'prod',
      username: 'ro',
      secret_ref: 'server-preset://bank/server_preset_pg',
      is_enabled: true,
    })
    const mergedWithoutManaged = cloneDeepForTest(pulledDemo)
    mergedWithoutManaged.project.name = 'Committed Demo'
    const committedDemo = await client.syncCommitResolution({
      workspace_id: demoId,
      merged_project: mergedWithoutManaged,
      remote_project: remoteWithManaged,
      acknowledged_entity_keys: ['bank:bank'],
      include_local_envs: false,
    })
    assert.equal(committedDemo.record.name, 'Committed Demo')
    assert.equal(committedDemo.record.remote_server_url, 'https://sync.simmock.dev')
    assert.equal(committedDemo.record.remote_project_id, 'demo-proj')
    const restoredManaged = committedDemo.project.bank.datasources.find(
      (ds) => ds.key === 'server_preset_pg',
    )
    assert.equal(restoredManaged?.managed_by_server, true)
    const hashesObj = JSON.parse(committedDemo.record.last_sync_hashes_json) as Record<
      string,
      string
    >
    assert.ok(typeof hashesObj['bank:bank'] === 'string' && hashesObj['bank:bank'].length > 0)

    const leakyMerged = cloneDeepForTest(pulledDemo)
    leakyMerged.environments[0].variables.push({
      key: 'LEAK_SYNC',
      default_value: 'plaintext-nope',
      is_secret: true,
      description: '',
    })
    await assert.rejects(
      () =>
        client.syncCommitResolution({
          workspace_id: demoId,
          merged_project: leakyMerged,
          remote_project: remoteWithManaged,
          acknowledged_entity_keys: ['env:local-mock'],
          include_local_envs: false,
        }),
      (err: unknown) => isSecretLeakError(err),
    )
  } finally {
    ;(globalThis as Record<string, unknown>).localStorage = origLocal
    ;(globalThis as Record<string, unknown>).sessionStorage = origSession
  }
})

test('dev-desktop.sh and dev-web.sh contain zero legacy Python sidecar paths or env vars', () => {
  const devDesktop = readFileSync(resolve(DESKTOP_ROOT, 'scripts/dev-desktop.sh'), 'utf8')
  const devWeb = readFileSync(resolve(DESKTOP_ROOT, 'scripts/dev-web.sh'), 'utf8')
  const forbidden = ['sidecar', 'packages/simmock-engine', 'uvicorn', 'VITE_SIDECAR', 'SIMMOCK_SIDECAR']
  for (const token of forbidden) {
    assert.ok(!devDesktop.includes(token), `dev-desktop.sh must not reference "${token}"`)
    assert.ok(!devWeb.includes(token), `dev-web.sh must not reference "${token}"`)
  }
})

test('demo debugWsConnect negotiates subprotocol from Sec-WebSocket-Protocol header', async () => {
  const client = new HostClient(createBrowserDemoTransport())
  const res = await client.debugWsConnect(
    {
      session_id: 'ws-subproto-header-test',
      url: 'ws://127.0.0.1:9000/ws/chat',
      headers: { 'Sec-WebSocket-Protocol': 'graphql-ws, json' },
    },
    () => {},
  )
  assert.equal(res.negotiated_subprotocol, 'graphql-ws')
  await client.debugWsDisconnect('ws-subproto-header-test')
})

test('demo transport workspaceRemove deletes entry from workspaceList and workspaceOpenInFileManager validates existence', async () => {
  const client = new HostClient(createBrowserDemoTransport())
  const created = await client.workspaceCreate('/demo/remove-check', 'rm-check', 'Remove Check', 9222)
  await client.mockStart(created.record.id, 9222)
  await client.workspaceOpenInFileManager(created.record.id)

  const before = await client.workspaceList()
  assert.ok(before.some((w) => w.record.id === created.record.id))

  const removed = await client.workspaceRemove(created.record.id)
  assert.equal(removed, true)
  const removedAgain = await client.workspaceRemove(created.record.id)
  assert.equal(removedAgain, false)

  const after = await client.workspaceList()
  assert.equal(after.some((w) => w.record.id === created.record.id), false)
  const runningMocks = await client.mockStatusList()
  assert.equal(runningMocks.some((m) => m.workspace_id === created.record.id), false)

  await assert.rejects(() => client.workspaceOpenInFileManager(created.record.id))
})

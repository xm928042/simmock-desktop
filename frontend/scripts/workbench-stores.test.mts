import assert from 'node:assert/strict'
import test from 'node:test'
import { createPinia, setActivePinia } from 'pinia'

import {
  HOST_IPC_COMMANDS,
  HostClient,
  createBrowserDemoTransport,
  type HostChannelHandle,
  type HostTransport,
} from '../src/services/hostClient.ts'
import { useDebugStore, MAX_STREAM_ITEMS } from '../src/stores/debug.ts'
import { useTabsStore } from '../src/stores/tabs.ts'
import {
  MAX_LIVE_TRAFFIC,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SPLIT_MAX_RATIO,
  SPLIT_MIN_RATIO,
  TRAFFIC_DRAWER_MAX_HEIGHT,
  TRAFFIC_DRAWER_MIN_HEIGHT,
  WORKBENCH_PREFS_STORAGE_KEY,
  useWorkbenchStore,
} from '../src/stores/workbench.ts'
import { useWorkspaceStore } from '../src/stores/workspace.ts'
import { PROJECT_FORMAT } from '../src/types/contracts.ts'
import type { ImportReport, SseReceivedEvent, WsFrameMessage } from '../src/types/host.ts'
import { computeApiKey, createDefaultApiSpec, createKvRow } from '../src/utils/apiDraft.ts'

test('workspace store handles CRUD, secret-leak protection on save, port_in_use conflict, and external reload draft protection', async () => {
  setActivePinia(createPinia())
  const demoTransport = createBrowserDemoTransport()
  let remoteNameOverride: string | null = null

  const transport: HostTransport = {
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      const res = await demoTransport.invoke<T>(cmd, args)
      if (cmd === HOST_IPC_COMMANDS.workspaceGetSnapshot && remoteNameOverride) {
        const snap = res as { project: { project: { name: string } }; record: { name: string } }
        snap.project.project.name = remoteNameOverride
        snap.record.name = remoteNameOverride
      }
      return res
    },
    createChannel: demoTransport.createChannel,
    listen: demoTransport.listen,
  }

  const client = new HostClient(transport)
  const store = useWorkspaceStore()
  store.setClient(client)

  // Initial list + select demo workspace
  const initial = await store.refreshWorkspaces()
  assert.equal(initial.length, 1)
  const demoId = initial[0].record.id
  await store.selectWorkspace(demoId)
  assert.equal(store.activeWorkspaceId, demoId)
  assert.equal(store.isDirty, false)
  assert.ok(store.activeApis.length === 5)

  // Upsert, duplicate, directory CRUD, delete API
  assert.equal(store.addDirectory('billing/invoices'), true)
  assert.equal(store.addDirectory('billing/invoices'), false)
  const customApi = createDefaultApiSpec('http', 'billing/invoices')
  customApi.method = 'POST'
  customApi.path = '/api/invoices'
  customApi.name = 'Create Invoice'
  store.upsertApi(customApi)
  assert.equal(store.isDirty, true)
  assert.ok(store.activeApis.some((a) => computeApiKey(a) === 'http:POST:/api/invoices'))

  const dup = store.duplicateApi('http:POST:/api/invoices')
  assert.ok(dup !== null)
  assert.notEqual(computeApiKey(dup), 'http:POST:/api/invoices')
  assert.equal(store.deleteApi(computeApiKey(dup)), true)
  assert.equal(store.deleteDirectory('billing'), true)
  const movedApi = store.activeApis.find((a) => computeApiKey(a) === 'http:POST:/api/invoices')
  assert.equal(movedApi?.directory_path, '')

  // Merge imported project
  const importReport: ImportReport = {
    format: 'open_api',
    project: {
      format: PROJECT_FORMAT,
      exported_at: '2026-12-07T00:00:00Z',
      project: {
        code: 'imported',
        name: 'Imported',
        description: '',
        faker_locale: 'zh_CN',
        base_path: '',
        default_port: 9000,
        global_headers: {},
        upstream_proxy: null,
      },
      directories: ['imported'],
      environments: [
        {
          slug: 'qa-env',
          name: 'QA',
          scope: 'local',
          is_default: false,
          variables: [],
        },
      ],
      apis: [createDefaultApiSpec('graphql', 'imported')],
      bank: { datasources: [], variables: [], operations: [] },
      scenarios: [],
      load_plans: [],
      assets_manifest: [],
    },
    diagnostics: [],
    skipped_scripts: [],
    stats: {
      directories: 1,
      apis: 1,
      examples: 1,
      environments: 1,
      assets: 0,
      skipped_items: 0,
      skipped_scripts: 0,
    },
  }
  const mergeOutcome = store.mergeImportedProject(importReport)
  assert.equal(mergeOutcome.addedDirectories, 1)
  assert.equal(mergeOutcome.addedEnvironments, 1)
  assert.equal(mergeOutcome.updatedApis, 1) // graphql:POST:/graphql already existed in demo

  // Save workspace succeeds and clears isDirty
  const saved = await store.saveWorkspace()
  assert.ok(saved !== null)
  assert.equal(store.isDirty, false)
  assert.equal(store.lastError, null)

  // Secret plaintext guard on save preserves draft & sets lastError
  store.mutateDraftProject((proj) => {
    proj.environments[0].variables.push({
      key: 'LEAKED_TOKEN',
      default_value: 'smp_plaintext_leak_123',
      is_secret: true,
      description: 'should be blocked',
    })
  })
  assert.equal(store.isDirty, true)
  const blockedSave = await store.saveWorkspace()
  assert.equal(blockedSave, null)
  assert.equal(store.isDirty, true)
  assert.equal(store.lastError?.code, 'protocol.secret_plaintext_forbidden')
  assert.ok(
    store.draftProject?.environments[0].variables.some((v) => v.key === 'LEAKED_TOKEN'),
    'Draft must be preserved when save fails',
  )

  // Clean up offending secret value and save
  store.mutateDraftProject((proj) => {
    proj.environments[0].variables = proj.environments[0].variables.filter(
      (v) => v.key !== 'LEAKED_TOKEN',
    )
  })
  assert.ok((await store.saveWorkspace()) !== null)
  assert.equal(store.isDirty, false)

  // External workspace:changed when !isDirty auto-reloads silently
  remoteNameOverride = 'Reloaded From Disk Cleanly'
  await store.handleExternalWorkspaceChanged({
    workspace_id: demoId,
    root_path: '/demo/simmock-demo',
    changed_relative_paths: ['simmock.project.json'],
    parse_errors: [],
    mock_reloaded: true,
    reloaded_at_utc: '2026-12-07T01:00:00Z',
  })
  assert.equal(store.externalChangeConflict, null)
  assert.equal(store.draftProject?.project.name, 'Reloaded From Disk Cleanly')
  assert.equal(store.isDirty, false)

  // External workspace:changed when isDirty === true MUST NOT overwrite local draft
  store.mutateDraftProject((proj) => {
    proj.project.name = 'Local Unsaved Draft'
  })
  assert.equal(store.isDirty, true)
  remoteNameOverride = 'External Conflicting Edit'
  await store.handleExternalWorkspaceChanged({
    workspace_id: demoId,
    root_path: '/demo/simmock-demo',
    changed_relative_paths: ['simmock.project.json'],
    parse_errors: [],
    mock_reloaded: false,
    reloaded_at_utc: '2026-12-07T01:05:00Z',
  })
  assert.ok(store.externalChangeConflict !== null)
  assert.deepEqual(store.externalChangeConflict.changed_relative_paths, ['simmock.project.json'])
  assert.equal(store.draftProject?.project.name, 'Local Unsaved Draft')

  // Dismissing keeps local draft; accepting reloads disk version
  store.dismissExternalReload()
  assert.equal(store.externalChangeConflict, null)
  assert.equal(store.draftProject?.project.name, 'Local Unsaved Draft')
  assert.equal(store.isDirty, true)

  await store.acceptExternalReload()
  assert.equal(store.draftProject?.project.name, 'External Conflicting Edit')
  assert.equal(store.isDirty, false)
  remoteNameOverride = null

  // Mock start & desktop.port_in_use auto-populates portConflict
  const createdWs = await store.createWorkspace('/demo/second-ws', 'second', 'Second WS', 9444)
  assert.ok(createdWs !== null)
  const startedDemo = await store.startMock(demoId, 9444)
  assert.equal(startedDemo?.running, true)
  assert.equal(startedDemo?.port, 9444)

  const conflicted = await store.startMock(createdWs.record.id, 9444)
  assert.equal(conflicted, null)
  assert.ok(store.portConflict !== null)
  assert.equal(store.portConflict.workspaceId, createdWs.record.id)
  assert.equal(store.portConflict.port, 9444)

  // Resolving port conflict via setPortOverride & retry succeeds
  await store.setPortOverride(9445)
  const retried = await store.startMock(createdWs.record.id)
  assert.equal(retried?.port, 9445)
  assert.equal(store.portConflict, null)

  await store.setActiveEnv('local-mock')
  assert.equal(store.activeEnvSlug, 'local-mock')
  assert.equal(await store.stopMock(demoId), true)
  assert.equal(await store.stopMock(createdWs.record.id), true)

  // Secret key cache holds ONLY key names, NEVER plaintext values
  await store.setSecretValue('env:demo:local-mock', 'STRIPE_KEY', 'sk_live_never_cache_me')
  assert.deepEqual(store.secretKeyCache['env:demo:local-mock'], ['STRIPE_KEY'])
  assert.ok(!JSON.stringify(store.secretKeyCache).includes('sk_live_never_cache_me'))
  await store.deleteSecretValue('env:demo:local-mock', 'STRIPE_KEY')
  assert.deepEqual(store.secretKeyCache['env:demo:local-mock'], [])

  assert.equal(await store.closeWorkspace(createdWs.record.id), true)
  assert.equal(store.activeWorkspaceId, null)
})

test('tabs store manages deduplicated API tabs, quick requests, pinning, dirty state, rename sync, and workspace cleanup', () => {
  setActivePinia(createPinia())
  const tabs = useTabsStore()

  const api1 = createDefaultApiSpec('http', 'orders')
  api1.path = '/api/orders'
  api1.name = 'Orders'
  const api2 = createDefaultApiSpec('graphql', 'graphql')
  api2.name = 'Order GQL'

  const t1 = tabs.openApiTab('ws-1', api1)
  const t1Again = tabs.openApiTab('ws-1', api1)
  assert.equal(t1.id, t1Again.id)
  assert.equal(tabs.tabs.length, 1)

  const t2 = tabs.openApiTab('ws-1', api2)
  const tQuick = tabs.openQuickRequestTab('sse')
  assert.equal(tabs.tabs.length, 3)
  assert.equal(tabs.activeTabId, tQuick.id)
  assert.equal(tQuick.kind, 'quick_request')
  assert.equal(tQuick.protocol, 'sse')

  // Mark dirty & rename sync
  tabs.markTabDirty(t1.id, true)
  assert.equal(tabs.tabs.find((t) => t.id === t1.id)?.dirty, true)
  const renamedApi = { ...api1, method: 'POST', path: '/api/orders/create', name: 'Create Order' }
  tabs.syncTabFromApi('http:GET:/api/orders', renamedApi)
  assert.equal(tabs.tabs[0].apiKey, 'http:POST:/api/orders/create')
  assert.equal(tabs.tabs[0].method, 'POST')
  assert.equal(tabs.tabs[0].title, 'Create Order')

  // Pinning protects tabs from closeOtherTabs and closeAllTabs
  tabs.togglePinTab(t1.id)
  assert.equal(tabs.tabs[0].pinned, true)
  tabs.closeOtherTabs(t2.id)
  assert.deepEqual(
    tabs.tabs.map((t) => t.id),
    [t1.id, t2.id],
  )
  assert.equal(tabs.activeTabId, t2.id)

  tabs.closeAllTabs()
  assert.deepEqual(
    tabs.tabs.map((t) => t.id),
    [t1.id],
  )

  // Closing workspace closes even pinned tabs for that workspace
  tabs.openQuickRequestTab('http')
  tabs.closeWorkspaceTabs('ws-1')
  assert.equal(tabs.tabs.length, 1)
  assert.equal(tabs.tabs[0].kind, 'quick_request')

  tabs.closeAllTabs(true)
  assert.equal(tabs.tabs.length, 0)
  assert.equal(tabs.activeTabId, null)
})

test('workbench store clamps layout dimensions, caps liveTraffic at 500, syncs window theme, and never stores secrets in localStorage', async () => {
  const storageMap = new Map<string, string>()
  const origLocal = (globalThis as Record<string, unknown>).localStorage
  ;(globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storageMap.set(k, v)
    },
    removeItem: (k: string) => {
      storageMap.delete(k)
    },
  }

  try {
    setActivePinia(createPinia())
    const themeCalls: string[] = []
    const client = new HostClient({
      async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
        if (cmd === HOST_IPC_COMMANDS.setWindowThemeBg) {
          themeCalls.push(String(args?.theme ?? ''))
        }
        return undefined as T
      },
    })

    const wb = useWorkbenchStore()
    wb.setClient(client)

    // Layout clamping
    wb.setSidebarWidth(50)
    assert.equal(wb.sidebarWidth, SIDEBAR_MIN_WIDTH)
    wb.setSidebarWidth(999)
    assert.equal(wb.sidebarWidth, SIDEBAR_MAX_WIDTH)

    wb.setSplitRatio(0.05)
    assert.equal(wb.splitRatio, SPLIT_MIN_RATIO)
    wb.setSplitRatio(0.95)
    assert.equal(wb.splitRatio, SPLIT_MAX_RATIO)

    wb.setTrafficDrawerHeight(40)
    assert.equal(wb.trafficDrawerHeight, TRAFFIC_DRAWER_MIN_HEIGHT)
    wb.setTrafficDrawerHeight(900)
    assert.equal(wb.trafficDrawerHeight, TRAFFIC_DRAWER_MAX_HEIGHT)

    // Activity module & theme/locale sync
    wb.setActiveModule('bank')
    assert.equal(wb.activeModule, 'bank')
    await wb.setTheme('light')
    assert.equal(wb.theme, 'light')
    assert.deepEqual(themeCalls, ['light'])

    const seenLocales: string[] = []
    wb.onLocaleChange((loc) => seenLocales.push(loc))
    wb.setLocale('en-US')
    assert.equal(wb.locale, 'en-US')
    assert.deepEqual(seenLocales, ['en-US'])

    // Live traffic bounded ring buffer (550 pushed -> 500 retained, newest first)
    for (let i = 1; i <= 550; i += 1) {
      wb.pushTrafficEvent({
        workspace_id: 'demo-workspace',
        request_count: i,
        event: {
          id: `ev-${i}`,
          port: 9000,
          protocol: 'http',
          method: 'GET',
          path: `/api/item/${i}`,
          status_code: 200,
          latency_ms: 2,
          match_source: 'stub',
          matched_api_key: null,
          matched_example_name: null,
          request_headers: { authorization: 'Bearer super-secret-never-persist' },
          response_headers: {},
          request_preview: '',
          response_preview: '',
          timestamp_utc: '2026-12-07T00:00:00Z',
        },
      })
    }
    assert.equal(wb.liveTraffic.length, MAX_LIVE_TRAFFIC)
    assert.equal(wb.liveTraffic[0].event.id, 'ev-550')
    assert.equal(wb.liveTraffic[MAX_LIVE_TRAFFIC - 1].event.id, 'ev-51')

    wb.clearLiveTraffic()
    assert.equal(wb.liveTraffic.length, 0)

    // Verify localStorage only contains non-sensitive workbench UI prefs
    assert.deepEqual(Array.from(storageMap.keys()), [WORKBENCH_PREFS_STORAGE_KEY])
    const storedRaw = storageMap.get(WORKBENCH_PREFS_STORAGE_KEY) ?? ''
    assert.ok(!storedRaw.includes('super-secret-never-persist'))
    const storedObj = JSON.parse(storedRaw) as Record<string, unknown>
    assert.deepEqual(
      Object.keys(storedObj).sort(),
      [
        'locale',
        'sidebarCollapsed',
        'sidebarWidth',
        'splitDirection',
        'splitRatio',
        'theme',
        'trafficDrawerHeight',
      ],
    )
  } finally {
    ;(globalThis as Record<string, unknown>).localStorage = origLocal
  }
})

test('debug store isolates per-tab state, dispatches all 5 protocols, and bounds SSE/WS streams to 500 items', async () => {
  setActivePinia(createPinia())
  const demoTransport = createBrowserDemoTransport()

  const transport: HostTransport = {
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      if (cmd === HOST_IPC_COMMANDS.debugExecuteSse) {
        const ch = args?.onEvent as HostChannelHandle<SseReceivedEvent>
        for (let i = 1; i <= 600; i += 1) {
          ch.onmessage?.({ event: 'tick', id: String(i), data: `event-${i}`, retry_ms: null })
        }
        return {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          events: [],
          timed_out: false,
          truncated_by_max_events: false,
          total_ms: 42,
        } as T
      }
      if (cmd === HOST_IPC_COMMANDS.debugExecuteWs) {
        const ch = args?.onEvent as HostChannelHandle<WsFrameMessage>
        for (let i = 1; i <= 600; i += 1) {
          ch.onmessage?.({ frame_type: 'text', payload: `frame-${i}` })
        }
        return {
          status_code: 101,
          negotiated_subprotocol: null,
          response_headers: { upgrade: 'websocket' },
          received_frames: [],
          closed_cleanly: true,
          timed_out: false,
          total_ms: 35,
        } as T
      }
      return demoTransport.invoke<T>(cmd, args)
    },
    createChannel: demoTransport.createChannel,
    listen: demoTransport.listen,
  }

  const client = new HostClient(transport)
  const debug = useDebugStore()
  debug.setClient(client)

  // Hydrate HTTP tab + verify URL/Params sync + execute + schemaDiff + templatize
  const httpApi = createDefaultApiSpec('http', 'orders')
  httpApi.path = '/api/orders?page=1'
  const httpState = debug.hydrateFromApi('tab-http', httpApi, 'http://127.0.0.1:9000')
  assert.equal(httpState.url, 'http://127.0.0.1:9000/api/orders?page=1')
  assert.equal(httpState.params.length, 1)
  httpState.params.push(createKvRow('env', '${vars.env}', true))
  debug.syncUrlFromParams('tab-http')
  assert.equal(httpState.url, 'http://127.0.0.1:9000/api/orders?page=1&env=${vars.env}')

  await debug.executeActiveProtocol('tab-http', 'demo-workspace', 'local-mock')
  assert.equal(httpState.running, false)
  assert.equal(httpState.lastError, null)
  assert.equal(httpState.httpResult?.status, 200)

  const diff = await debug.runSchemaDiff('tab-http', { preview: true, missing_field: 'expected' })
  assert.equal(diff?.clean, false)
  assert.ok((diff?.diff_count ?? 0) >= 1)

  const tpl = await debug.runTemplatize('tab-http')
  assert.ok(tpl !== null)

  // Hydrate & execute SSE tab with 600 streamed events -> bounded to 500 latest
  const sseApi = createDefaultApiSpec('sse', 'realtime')
  const sseState = debug.hydrateFromApi('tab-sse', sseApi, 'http://127.0.0.1:9000')
  await debug.executeActiveProtocol('tab-sse', 'demo-workspace', 'local-mock')
  assert.equal(sseState.sseEvents.length, MAX_STREAM_ITEMS)
  assert.equal(sseState.sseEvents[0].data, 'event-101')
  assert.equal(sseState.sseEvents[MAX_STREAM_ITEMS - 1].data, 'event-600')

  // Hydrate & execute WebSocket tab with 600 streamed frames -> bounded to 500 latest
  const wsApi = createDefaultApiSpec('websocket', 'realtime')
  const wsState = debug.hydrateFromApi('tab-ws', wsApi, 'http://127.0.0.1:9000')
  assert.ok(wsState.url.startsWith('ws://127.0.0.1:9000/'))
  wsState.wsSendText = 'ping'
  await debug.executeActiveProtocol('tab-ws', 'demo-workspace', 'local-mock')
  assert.equal(wsState.wsFrames.length, MAX_STREAM_ITEMS)
  assert.equal(wsState.wsFrames[0].payload, 'frame-101')
  assert.equal(wsState.wsFrames[MAX_STREAM_ITEMS - 1].payload, 'frame-600')

  // Hydrate & execute GraphQL + introspection + invalid JSON variables error
  const gqlApi = createDefaultApiSpec('graphql', 'graphql')
  const gqlState = debug.hydrateFromApi('tab-gql', gqlApi, 'http://127.0.0.1:9000')
  await debug.executeActiveProtocol('tab-gql', 'demo-workspace', 'local-mock')
  assert.equal(gqlState.graphqlResult?.status, 200)
  await debug.introspectGraphQl('tab-gql', 'demo-workspace', 'local-mock')
  assert.ok(gqlState.graphqlSchema !== null)
  gqlState.graphqlVariables = '{ invalid json'
  await debug.executeActiveProtocol('tab-gql', 'demo-workspace', 'local-mock')
  assert.equal(gqlState.lastError?.code, 'debug.invalid_json')

  // Hydrate & execute gRPC + protoInspect
  const grpcApi = createDefaultApiSpec('grpc', 'grpc')
  grpcApi.grpc = {
    proto_asset_key: '',
    service: '',
    method_name: '',
    call_type: 'unary',
    use_reflection: false,
  }
  grpcApi.path = ''
  const grpcState = debug.hydrateFromApi('tab-grpc', grpcApi, 'http://127.0.0.1:9000')
  const services = await debug.inspectProto('tab-grpc', 'demo-workspace')
  assert.ok((services?.length ?? 0) >= 1)
  assert.equal(grpcState.grpcService, 'demo.Greeter')
  assert.equal(grpcState.grpcMethod, 'SayHello')
  await debug.executeActiveProtocol('tab-grpc', 'demo-workspace', 'local-mock')
  assert.equal(grpcState.grpcResult?.grpc_status, 0)

  // Verify tab isolation: HTTP tab state remained completely untouched
  assert.equal(debug.getTabState('tab-http')?.httpResult?.status, 200)
  assert.equal(debug.getTabState('tab-http')?.sseEvents.length, 0)

  // Dispose tab cleans up state cleanly
  debug.disposeTabState('tab-sse')
  assert.equal(debug.getTabState('tab-sse'), null)
})

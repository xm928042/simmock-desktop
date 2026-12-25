import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { computed, watchEffect } from 'vue'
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
  SPLIT_DEFAULT_RATIO,
  SPLIT_MAX_RATIO,
  SPLIT_MIN_RATIO,
  TRAFFIC_DRAWER_MAX_HEIGHT,
  TRAFFIC_DRAWER_MIN_HEIGHT,
  WORKBENCH_PREFS_STORAGE_KEY,
  useWorkbenchStore,
} from '../src/stores/workbench.ts'
import { useWorkspaceStore } from '../src/stores/workspace.ts'
import { PROJECT_FORMAT, type ImportReport } from '../src/types/contracts.ts'
import type {
  DebugGraphQlRequest,
  DebugHistoryRecord,
  SseReceivedEvent,
  WsFrameMessage,
} from '../src/types/host.ts'
import { computeApiKey, createDefaultApiSpec, createKvRow } from '../src/utils/apiDraft.ts'
import { buildTabBreadcrumbSegments, placeTabTooltip } from '../src/utils/tabTooltip.ts'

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
    const localeCalls: string[] = []
    const client = new HostClient({
      async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
        if (cmd === HOST_IPC_COMMANDS.setWindowThemeBg) {
          themeCalls.push(String(args?.theme ?? ''))
        }
        if (cmd === HOST_IPC_COMMANDS.setAppLocale) {
          localeCalls.push(String(args?.locale ?? ''))
        }
        return undefined as T
      },
    })

    const wb = useWorkbenchStore()
    wb.setClient(client)
    await wb.hydratePreferences()
    assert.deepEqual(themeCalls, ['dark'])
    assert.deepEqual(localeCalls, ['zh-CN'])
    assert.equal(wb.splitDirection, 'vertical')
    assert.equal(wb.splitDirectionCustomized, false)
    assert.equal(wb.splitRatio, SPLIT_DEFAULT_RATIO)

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
    assert.deepEqual(themeCalls, ['dark', 'light'])

    const seenLocales: string[] = []
    wb.onLocaleChange((loc) => seenLocales.push(loc))
    wb.setLocale('en-US')
    assert.equal(wb.locale, 'en-US')
    assert.deepEqual(seenLocales, ['en-US'])
    assert.deepEqual(localeCalls, ['zh-CN', 'en-US'])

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
        'splitDirectionCustomized',
        'splitRatio',
        'theme',
        'trafficDrawerHeight',
      ],
    )
    assert.equal(storedObj.splitDirection, 'vertical')
    assert.equal(storedObj.splitDirectionCustomized, false)
  } finally {
    ;(globalThis as Record<string, unknown>).localStorage = origLocal
  }
})

test('workbench store upgrades legacy horizontal preference unless explicitly customized, and preserves explicit split toggle', async () => {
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
    // Legacy saved prefs without splitDirectionCustomized should adopt new 'vertical' default
    storageMap.set(
      WORKBENCH_PREFS_STORAGE_KEY,
      JSON.stringify({
        sidebarCollapsed: false,
        sidebarWidth: 276,
        splitDirection: 'horizontal',
        splitRatio: 0.5,
        trafficDrawerHeight: 240,
        theme: 'dark',
        locale: 'zh-CN',
      }),
    )

    setActivePinia(createPinia())
    const wb1 = useWorkbenchStore()
    await wb1.hydratePreferences()
    assert.equal(wb1.splitDirection, 'vertical')
    assert.equal(wb1.splitDirectionCustomized, false)

    // Explicit toggle marks splitDirectionCustomized = true and persists 'horizontal'
    wb1.toggleSplitDirection()
    assert.equal(wb1.splitDirection, 'horizontal')
    assert.equal(wb1.splitDirectionCustomized, true)

    setActivePinia(createPinia())
    const wb2 = useWorkbenchStore()
    await wb2.hydratePreferences()
    assert.equal(wb2.splitDirection, 'horizontal')
    assert.equal(wb2.splitDirectionCustomized, true)

    // Explicit setSplitDirection('vertical') keeps customized true
    wb2.setSplitDirection('vertical')
    assert.equal(wb2.splitDirection, 'vertical')
    assert.equal(wb2.splitDirectionCustomized, true)
  } finally {
    ;(globalThis as Record<string, unknown>).localStorage = origLocal
  }
})

test('debug store manages per-tab responseExpanded defaults, auto-expand triggers, manual toggles, and cloneTabState preservation', async () => {
  setActivePinia(createPinia())
  const debug = useDebugStore()
  debug.setClient(new HostClient(createBrowserDemoTransport()))

  // Default collapsed for new & hydrated tabs
  const sHttp = debug.ensureTabState('exp-http', { protocol: 'http', method: 'GET' })
  sHttp.url = 'http://127.0.0.1:9000/api/users'
  assert.equal(sHttp.responseExpanded, false)

  const apiSpec = createDefaultApiSpec('graphql', '/graphql')
  const sHydrated = debug.hydrateFromApi('exp-gql', apiSpec, 'http://127.0.0.1:9000')
  assert.equal(sHydrated.responseExpanded, false)

  const sSibling = debug.ensureTabState('exp-sibling', { protocol: 'http', method: 'GET' })
  assert.equal(sSibling.responseExpanded, false)

  // executeActiveProtocol auto-expands only the target tab (even immediately while running)
  const execPromise = debug.executeActiveProtocol('exp-http', 'demo-workspace', 'local-mock')
  assert.equal(debug.getTabState('exp-http')?.responseExpanded, true)
  assert.equal(debug.getTabState('exp-sibling')?.responseExpanded, false)
  await execPromise
  assert.equal(debug.getTabState('exp-http')?.responseExpanded, true)

  // Manual toggle & setter only affect target tab
  debug.toggleResponseExpanded('exp-http')
  assert.equal(debug.getTabState('exp-http')?.responseExpanded, false)
  debug.setResponseExpanded('exp-http', true)
  assert.equal(debug.getTabState('exp-http')?.responseExpanded, true)
  assert.equal(debug.getTabState('exp-sibling')?.responseExpanded, false)

  // introspectGraphQl auto-expands target tab
  await debug.introspectGraphQl('exp-gql', 'demo-workspace', 'local-mock')
  assert.equal(debug.getTabState('exp-gql')?.responseExpanded, true)
  assert.equal(debug.getTabState('exp-sibling')?.responseExpanded, false)

  // runSchemaDiff auto-expands target tab even when collapsed first
  debug.setResponseExpanded('exp-http', false)
  await debug.runSchemaDiff('exp-http', { id: 'number' }, true)
  assert.equal(debug.getTabState('exp-http')?.responseExpanded, true)

  // cloneTabState preserves responseExpanded
  const cloned = debug.cloneTabState('exp-http', 'exp-http-cloned')
  assert.equal(cloned?.responseExpanded, true)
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
  assert.equal(sseState.sseStreamEntries.length, MAX_STREAM_ITEMS)
  assert.equal(sseState.sseStreamEntries[0].data, 'event-600')
  assert.equal(sseState.sseStreamEntries[0].seq, 600)
  assert.equal(sseState.sseStreamEntries[MAX_STREAM_ITEMS - 1].data, 'event-101')
  assert.equal(sseState.sseStreamEntries[MAX_STREAM_ITEMS - 1].seq, 101)
  assert.equal(sseState.sseStreamTruncated, true)

  // Hydrate & execute WebSocket tab with 600 streamed frames -> bounded to 500 latest
  const wsApi = createDefaultApiSpec('websocket', 'realtime')
  const wsState = debug.hydrateFromApi('tab-ws', wsApi, 'http://127.0.0.1:9000')
  assert.ok(wsState.url.startsWith('ws://127.0.0.1:9000/'))
  wsState.wsSendText = 'ping'
  await debug.executeActiveProtocol('tab-ws', 'demo-workspace', 'local-mock')
  assert.equal(wsState.wsFrames.length, MAX_STREAM_ITEMS)
  assert.equal(wsState.wsFrames[0].payload, 'frame-101')
  assert.equal(wsState.wsFrames[MAX_STREAM_ITEMS - 1].payload, 'frame-600')
  assert.equal(wsState.wsStreamEntries.length, MAX_STREAM_ITEMS)
  assert.equal(wsState.wsStreamEntries[0].payload, 'frame-600')
  assert.equal(wsState.wsStreamEntries[0].seq, 600)
  assert.equal(wsState.wsStreamEntries[MAX_STREAM_ITEMS - 1].payload, 'frame-101')
  assert.equal(wsState.wsStreamEntries[MAX_STREAM_ITEMS - 1].seq, 101)
  assert.equal(wsState.wsStreamTruncated, true)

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

function createDeferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('regression [P1-1]: handleExternalWorkspaceChanged protects draft edited while snapshot fetch is in flight', async () => {
  setActivePinia(createPinia())
  const demoTransport = createBrowserDemoTransport()
  const pendingSnap = createDeferred<unknown>()
  let interceptNextGetSnapshot = false

  const client = new HostClient({
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      if (cmd === HOST_IPC_COMMANDS.workspaceGetSnapshot && interceptNextGetSnapshot) {
        interceptNextGetSnapshot = false
        return (await pendingSnap.promise) as T
      }
      return demoTransport.invoke<T>(cmd, args)
    },
  })

  const store = useWorkspaceStore()
  store.setClient(client)
  const list = await store.refreshWorkspaces()
  const demoId = list[0].record.id
  await store.selectWorkspace(demoId)
  assert.equal(store.isDirty, false)

  // Fetch baseline snapshot that disk would return later
  const diskSnapshot = await demoTransport.invoke<{
    project: { project: { name: string } }
    record: { name: string }
  }>(HOST_IPC_COMMANDS.workspaceGetSnapshot, { workspaceId: demoId })
  diskSnapshot.project.project.name = 'Disk Updated While Editing'
  diskSnapshot.record.name = 'Disk Updated While Editing'

  // Trigger external reload while clean; pause its workspaceGetSnapshot response
  interceptNextGetSnapshot = true
  const reloadPromise = store.handleExternalWorkspaceChanged({
    workspace_id: demoId,
    root_path: '/demo/simmock-demo',
    changed_relative_paths: ['simmock.project.json'],
    parse_errors: [],
    mock_reloaded: true,
    reloaded_at_utc: '2026-12-07T02:00:00Z',
  })

  // User starts editing before async snapshot resolves
  store.mutateDraftProject((proj) => {
    proj.project.name = 'User Mid-Flight Edit'
  })
  assert.equal(store.isDirty, true)

  // Now disk snapshot finishes arriving
  pendingSnap.resolve(diskSnapshot)
  await reloadPromise

  // Draft MUST remain untouched and externalChangeConflict MUST be flagged
  assert.equal(store.draftProject?.project.name, 'User Mid-Flight Edit')
  assert.equal(store.isDirty, true)
  assert.ok(store.externalChangeConflict !== null)
  assert.deepEqual(store.externalChangeConflict.changed_relative_paths, ['simmock.project.json'])
})

test('regression [P1-2]: slow selectWorkspace A vs fast selectWorkspace B settles on B and saveWorkspace preserves mid-flight edits', async () => {
  setActivePinia(createPinia())
  const demoTransport = createBrowserDemoTransport()
  const wsA = await demoTransport.invoke<{ record: { id: string } }>(
    HOST_IPC_COMMANDS.workspaceCreate,
    { rootPath: '/demo/ws-a', projectCode: 'ws-a', name: 'Workspace A', defaultPort: 9501 },
  )
  const wsB = await demoTransport.invoke<{ record: { id: string } }>(
    HOST_IPC_COMMANDS.workspaceCreate,
    { rootPath: '/demo/ws-b', projectCode: 'ws-b', name: 'Workspace B', defaultPort: 9502 },
  )

  const slowA = createDeferred<unknown>()
  const pendingSave = createDeferred<unknown>()
  let holdA = true
  let holdSave = false

  const client = new HostClient({
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      if (cmd === HOST_IPC_COMMANDS.workspaceGetSnapshot && args?.workspaceId === wsA.record.id && holdA) {
        holdA = false
        return (await slowA.promise) as T
      }
      if (cmd === HOST_IPC_COMMANDS.workspaceSave && holdSave) {
        holdSave = false
        return (await pendingSave.promise) as T
      }
      return demoTransport.invoke<T>(cmd, args)
    },
  })

  const store = useWorkspaceStore()
  store.setClient(client)
  await store.refreshWorkspaces()

  // Start slow select A, then immediately start fast select B
  const pSelectA = store.selectWorkspace(wsA.record.id)
  const pSelectB = store.selectWorkspace(wsB.record.id)

  const resB = await pSelectB
  assert.equal(resB?.record.id, wsB.record.id)
  assert.equal(store.activeWorkspaceId, wsB.record.id)
  assert.equal(store.loading, true, 'loading must remain true while select A is still pending')

  // Late snapshot A finally arrives -> must be discarded without clobbering B
  const snapA = await demoTransport.invoke(HOST_IPC_COMMANDS.workspaceGetSnapshot, {
    workspaceId: wsA.record.id,
  })
  slowA.resolve(snapA)
  const resA = await pSelectA
  assert.equal(resA, null)
  assert.equal(store.activeWorkspaceId, wsB.record.id)
  assert.equal(store.draftProject?.project.name, 'Workspace B')
  assert.equal(store.loading, false)

  // Save concurrency guard: user edits again while saveWorkspace is in flight
  store.mutateDraftProject((proj) => {
    proj.project.name = 'Workspace B Saved V1'
  })
  const savedSnap = await demoTransport.invoke(HOST_IPC_COMMANDS.workspaceSave, {
    workspaceId: wsB.record.id,
    project: store.draftProject,
  })
  holdSave = true
  const savePromise = store.saveWorkspace()
  assert.equal(store.saving, true)

  // User makes another edit before save finishes
  store.mutateDraftProject((proj) => {
    proj.project.name = 'Workspace B Newer Unsaved Edit'
  })

  pendingSave.resolve(savedSnap)
  await savePromise

  assert.equal(store.saving, false)
  assert.equal(store.snapshot?.project.project.name, 'Workspace B Saved V1')
  assert.equal(store.draftProject?.project.name, 'Workspace B Newer Unsaved Edit')
  assert.equal(store.isDirty, true)

  // Close workspace purges matching secretKeyCache entries
  await store.setSecretValue(`env:${wsB.record.id}:local-mock`, 'TOKEN', 'secret-val')
  await store.setSecretValue('env:other-ws:local-mock', 'OTHER', 'other-val')
  assert.deepEqual(store.secretKeyCache[`env:${wsB.record.id}:local-mock`], ['TOKEN'])
  await store.closeWorkspace(wsB.record.id)
  assert.equal(store.secretKeyCache[`env:${wsB.record.id}:local-mock`], undefined)
  assert.deepEqual(store.secretKeyCache['env:other-ws:local-mock'], ['OTHER'])
})

test('regression [P1-3] & [P2-6]: debug store drops stale concurrent HTTP/SSE responses & frames, applies GraphQL params, and guards gRPC/missing sync', async () => {
  setActivePinia(createPinia())
  const sseRun1 = createDeferred<unknown>()
  const sseRun2 = createDeferred<unknown>()
  const httpRun1 = createDeferred<unknown>()
  const httpRun2 = createDeferred<unknown>()
  let sseCallCount = 0
  let httpCallCount = 0
  let sseCh1: HostChannelHandle<SseReceivedEvent> | null = null
  let sseCh2: HostChannelHandle<SseReceivedEvent> | null = null
  const graphqlUrls: string[] = []

  const client = new HostClient({
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      if (cmd === HOST_IPC_COMMANDS.debugExecuteSse) {
        sseCallCount += 1
        const ch = args?.onEvent as HostChannelHandle<SseReceivedEvent>
        if (sseCallCount === 1) {
          sseCh1 = ch
          return (await sseRun1.promise) as T
        }
        sseCh2 = ch
        return (await sseRun2.promise) as T
      }
      if (cmd === HOST_IPC_COMMANDS.debugExecuteHttp) {
        httpCallCount += 1
        if (httpCallCount === 1) {
          return (await httpRun1.promise) as T
        }
        return (await httpRun2.promise) as T
      }
      if (cmd === HOST_IPC_COMMANDS.debugExecuteGraphQl) {
        const req = args?.req as DebugGraphQlRequest
        graphqlUrls.push(req.url)
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          data: { ok: true },
          errors: [],
          extensions: null,
          raw_body: '{"data":{"ok":true}}',
          timings: { dns_ms: 1, tcp_ms: 1, tls_ms: 0, ttfb_ms: 2, download_ms: 1, total_ms: 5 },
        } as T
      }
      return {} as T
    },
    createChannel<T>(onmessage: (event: T) => void): HostChannelHandle<T> {
      return { onmessage }
    },
  })

  const debug = useDebugStore()
  debug.setClient(client)

  // 1) Concurrent SSE requests on same tab: old channel keeps emitting after run 2 starts
  const sseState = debug.hydrateFromApi('tab-race-sse', createDefaultApiSpec('sse'), 'http://127.0.0.1:9000')
  const pSse1 = debug.executeActiveProtocol('tab-race-sse', 'ws-1', 'local-mock')
  await Promise.resolve()
  sseCh1?.onmessage?.({ event: 'old', id: 'old-1', data: 'from-run-1', retry_ms: null })
  assert.equal(sseState.sseEvents.length, 1)

  const pSse2 = debug.executeActiveProtocol('tab-race-sse', 'ws-1', 'local-mock')
  await Promise.resolve()
  // Stale stream emits late event -> MUST be dropped
  sseCh1?.onmessage?.({ event: 'old', id: 'old-2', data: 'stale-late-frame', retry_ms: null })
  sseCh2?.onmessage?.({ event: 'new', id: 'new-1', data: 'from-run-2', retry_ms: null })
  assert.deepEqual(
    sseState.sseEvents.map((e) => e.data),
    ['from-run-2'],
  )

  // Old run finishes first -> MUST NOT reset running=false or overwrite sseResult
  sseRun1.resolve({
    status: 500,
    headers: {},
    events: [{ event: 'old', id: 'old-3', data: 'stale-result', retry_ms: null }],
    timed_out: false,
    truncated_by_max_events: false,
    total_ms: 99,
  })
  await pSse1
  assert.equal(sseState.running, true)
  assert.equal(sseState.sseResult, null)

  // New run completes -> updates sseResult and clears running=false
  sseRun2.resolve({
    status: 200,
    headers: {},
    events: [{ event: 'new', id: 'new-1', data: 'from-run-2', retry_ms: null }],
    timed_out: false,
    truncated_by_max_events: false,
    total_ms: 12,
  })
  await pSse2
  assert.equal(sseState.running, false)
  assert.equal(sseState.sseResult?.status, 200)
  assert.deepEqual(
    sseState.sseEvents.map((e) => e.data),
    ['from-run-2'],
  )

  // 2) Concurrent HTTP requests: run 2 finishes fast, run 1 resolves late -> run 2 response preserved
  const httpState = debug.hydrateFromApi('tab-race-http', createDefaultApiSpec('http'), 'http://127.0.0.1:9000')
  const pHttp1 = debug.executeActiveProtocol('tab-race-http', 'ws-1', 'local-mock')
  const pHttp2 = debug.executeActiveProtocol('tab-race-http', 'ws-1', 'local-mock')
  httpRun2.resolve({
    status: 201,
    final_url: 'http://127.0.0.1:9000/new',
    headers: {},
    body_text: '{"run":2}',
    body_json: { run: 2 },
    body_size_bytes: 9,
    timings: { dns_ms: 1, tcp_ms: 1, tls_ms: 0, ttfb_ms: 1, download_ms: 1, total_ms: 4 },
    assertions: [],
    assertions_passed: true,
  })
  await pHttp2
  assert.equal(httpState.running, false)
  assert.equal(httpState.httpResult?.status, 201)

  httpRun1.resolve({
    status: 503,
    final_url: 'http://127.0.0.1:9000/old',
    headers: {},
    body_text: '{"run":1}',
    body_json: { run: 1 },
    body_size_bytes: 9,
    timings: { dns_ms: 1, tcp_ms: 1, tls_ms: 0, ttfb_ms: 1, download_ms: 1, total_ms: 4 },
    assertions: [],
    assertions_passed: true,
  })
  await pHttp1
  assert.equal(httpState.httpResult?.status, 201)
  assert.deepEqual(httpState.httpResult?.body_json, { run: 2 })

  // 3) GraphQL execute & introspect sync state.params into URL
  const gqlState = debug.hydrateFromApi('tab-gql-params', createDefaultApiSpec('graphql'), 'http://127.0.0.1:9000')
  gqlState.params.push(createKvRow('tenant', '${vars.tenant}', true))
  gqlState.params.push(createKvRow('disabled', 'nope', false))
  await debug.executeActiveProtocol('tab-gql-params', 'ws-1', 'local-mock')
  await debug.introspectGraphQl('tab-gql-params', 'ws-1', 'local-mock')
  assert.deepEqual(graphqlUrls, [
    'http://127.0.0.1:9000/graphql?tenant=${vars.tenant}',
    'http://127.0.0.1:9000/graphql?tenant=${vars.tenant}',
  ])

  // 4) P3: syncParamsFromUrl does not re-create missing tab; syncParamsFromUrl/syncUrlFromParams are no-ops for gRPC
  debug.syncParamsFromUrl('non-existent-tab', 'http://127.0.0.1:9000/a?x=1')
  assert.equal(debug.getTabState('non-existent-tab'), null)
  const grpcState = debug.hydrateFromApi('tab-grpc-noop', createDefaultApiSpec('grpc'), 'http://127.0.0.1:9000')
  grpcState.params.push(createKvRow('ignored', '1', true))
  debug.syncUrlFromParams('tab-grpc-noop')
  debug.syncParamsFromUrl('tab-grpc-noop', 'http://127.0.0.1:9999?foo=bar')
  assert.equal(grpcState.url, 'http://127.0.0.1:9000')
})

test('regression [P2-4] & [P3]: mergeImportedProject merges bank, preserves local stubs/steps, avoids dual default envs, and tabs sync scopes by workspaceId', async () => {
  setActivePinia(createPinia())
  const store = useWorkspaceStore()
  store.setClient(new HostClient(createBrowserDemoTransport()))
  const list = await store.refreshWorkspaces()
  await store.selectWorkspace(list[0].record.id)

  // Add custom local stub, pre_step, and assertion onto existing GET:/api/orders
  store.mutateDraftProject((proj) => {
    proj.directories.push('/orders/') // unnormalized duplicate to verify normalization
    const ordersApi = proj.apis.find((a) => computeApiKey(a) === 'http:GET:/api/orders')!
    ordersApi.examples.push({
      ...ordersApi.examples[0],
      name: 'Local Custom Error Stub',
      status_code: 500,
      is_default: false,
    })
    ordersApi.pre_steps.push({
      id: 'local-pre-1',
      kind: 'set_var',
      var_name: 'trace_id',
      value: 'abc',
      assertions: [],
    })
  })

  const importedOrdersApi = createDefaultApiSpec('http', 'imported-orders')
  importedOrdersApi.method = 'GET'
  importedOrdersApi.path = '/api/orders'
  importedOrdersApi.name = 'List Orders Imported'
  importedOrdersApi.examples = [
    {
      ...importedOrdersApi.examples[0],
      name: 'Default Orders', // collides with existing stub name -> must NOT overwrite local stub
      status_code: 201,
      is_default: true,
    },
    {
      ...importedOrdersApi.examples[0],
      name: 'Imported Empty Page',
      status_code: 200,
      is_default: true, // existing already has a default -> must be normalized to false
    },
  ]

  const report: ImportReport = {
    format: 'native',
    project: {
      format: PROJECT_FORMAT,
      exported_at: '2026-12-07T02:00:00Z',
      project: {
        code: 'ext',
        name: 'External',
        description: '',
        faker_locale: 'zh_CN',
        base_path: '',
        default_port: 9000,
        global_headers: {},
        upstream_proxy: null,
      },
      directories: ['orders', 'payments'],
      environments: [
        {
          slug: 'imported-prod',
          name: 'Imported Prod',
          scope: 'local',
          is_default: true, // workspace already has local-mock as default -> must become false
          variables: [],
        },
      ],
      apis: [importedOrdersApi],
      bank: {
        datasources: [
          {
            key: 'local_sqlite', // already exists -> skipped
            name: 'Duplicate SQLite',
            scope: 'local',
            managed_by_server: false,
            db_type: 'sqlite',
            host: 'dup.db',
            port: null,
            database_name: 'dup',
            username: '',
            secret_ref: null,
            is_enabled: true,
          },
          {
            key: 'orders_pg',
            name: 'Orders PG',
            scope: 'local',
            managed_by_server: false,
            db_type: 'postgres',
            host: '127.0.0.1',
            port: 5432,
            database_name: 'orders',
            username: 'dev',
            secret_ref: null,
            is_enabled: true,
          },
        ],
        variables: [
          {
            key: 'default_currency',
            name: 'Dup Currency',
            scope: 'global',
            api_key: null,
            value: 'USD',
            is_secret: false,
            source: 'manual',
          },
          {
            key: 'tax_rate',
            name: 'Tax Rate',
            scope: 'global',
            api_key: null,
            value: '0.13',
            is_secret: false,
            source: 'manual',
          },
        ],
        operations: [
          {
            key: 'count_orders', // already exists -> skipped
            name: 'Dup Count',
            op_type: 'db_query',
            datasource_key: 'local_sqlite',
            sql_text: 'SELECT 1',
            timeout_ms: 1000,
            is_write: false,
            capture_rules: [],
          },
          {
            key: 'fetch_latest_order',
            name: 'Fetch Latest Order',
            op_type: 'db_query',
            datasource_key: 'orders_pg',
            sql_text: 'SELECT * FROM orders LIMIT 1',
            timeout_ms: 2000,
            is_write: false,
            capture_rules: [],
          },
        ],
      },
      scenarios: [],
      load_plans: [],
      assets_manifest: [],
    },
    diagnostics: [],
    skipped_scripts: [],
    stats: {
      directories: 2,
      apis: 1,
      examples: 2,
      environments: 1,
      assets: 0,
      skipped_items: 0,
      skipped_scripts: 0,
    },
  }

  const outcome = store.mergeImportedProject(report)
  assert.equal(outcome.updatedApis, 1)
  assert.equal(outcome.addedDirectories, 1) // only 'payments'; 'orders' was deduplicated
  assert.equal(outcome.addedEnvironments, 1)
  assert.equal(outcome.addedDataSources, 1)
  assert.equal(outcome.addedBankVariables, 1)
  assert.equal(outcome.addedBankOperations, 1)

  const project = store.draftProject!
  // Single default environment invariant preserved
  assert.equal(project.environments.filter((e) => e.is_default).length, 1)
  assert.equal(project.environments.find((e) => e.slug === 'imported-prod')?.is_default, false)

  // Local Mock Stubs, pre_steps, assertions, and directory_path preserved; new imported stub appended
  const mergedOrders = project.apis.find((a) => computeApiKey(a) === 'http:GET:/api/orders')!
  assert.equal(mergedOrders.directory_path, 'orders')
  assert.equal(mergedOrders.pre_steps.length, 1)
  assert.equal(mergedOrders.assertions.length, 1)
  assert.deepEqual(
    mergedOrders.examples.map((e) => e.name),
    ['Default Orders', 'Local Custom Error Stub', 'Imported Empty Page'],
  )
  assert.equal(mergedOrders.examples[0].status_code, 200)
  assert.equal(mergedOrders.examples.filter((e) => e.is_default).length, 1)

  // Bank merged without overwriting existing entries
  assert.equal(project.bank.datasources.length, 2)
  assert.equal(project.bank.variables.length, 2)
  assert.equal(project.bank.operations.length, 2)
  assert.equal(
    project.bank.variables.find((v) => v.key === 'default_currency')?.value,
    'CNY',
  )

  // P3: syncTabFromApi with workspaceId isolates same-path tabs across workspaces
  const tabs = useTabsStore()
  const sharedApi = createDefaultApiSpec('http', 'orders')
  sharedApi.path = '/api/shared'
  sharedApi.name = 'Shared'
  const tabWs1 = tabs.openApiTab('ws-1', sharedApi)
  const tabWs2 = tabs.openApiTab('ws-2', sharedApi)
  tabs.syncTabFromApi(
    'http:GET:/api/shared',
    { ...sharedApi, name: 'WS1 Renamed', path: '/api/ws1-only' },
    undefined,
    'ws-1',
  )
  assert.equal(tabs.tabs.find((t) => t.id === tabWs1.id)?.title, 'WS1 Renamed')
  assert.equal(tabs.tabs.find((t) => t.id === tabWs2.id)?.title, 'Shared')
})

test('regression [Task3 P1-1]: startMock keeps portConflict intact during in-flight retry and clears only after settlement', async () => {
  setActivePinia(createPinia())
  const demoTransport = createBrowserDemoTransport()
  let gateMockStart = false
  let triggerResolve: (() => void) | null = null
  let failWithPermissionError = false

  const transport: HostTransport = {
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      if (cmd === HOST_IPC_COMMANDS.mockStart && gateMockStart) {
        await new Promise<void>((resolve) => {
          triggerResolve = resolve
        })
        if (failWithPermissionError) {
          throw {
            code: 'desktop.permission_denied',
            message_zh: '无权限绑定该端口',
            message_en: 'Permission denied binding port',
          }
        }
      }
      return demoTransport.invoke<T>(cmd, args)
    },
    createChannel: demoTransport.createChannel,
    listen: demoTransport.listen,
  }

  const store = useWorkspaceStore()
  store.setClient(new HostClient(transport))
  const list = await store.refreshWorkspaces()
  const ws1 = list[0].record.id
  const ws2 = (await store.createWorkspace('/demo/conflict-ws', 'conflict', 'Conflict WS', 9555))!.record.id
  await store.startMock(ws1, 9555)
  assert.equal(await store.startMock(ws2, 9555), null)
  assert.equal(store.portConflict?.port, 9555)

  // In-flight retry: portConflict MUST stay populated until mockStart settles
  gateMockStart = true
  failWithPermissionError = true
  const permRetryPromise = store.startMock(ws2, 9556)
  assert.equal(store.portConflict?.port, 9555)
  ;(triggerResolve as (() => void) | null)?.()
  assert.equal(await permRetryPromise, null)
  assert.equal(store.lastError?.code, 'desktop.permission_denied')
  assert.equal(store.portConflict, null)

  // Re-trigger conflict, then verify successful retry keeps portConflict while pending and clears on resolve
  gateMockStart = false
  failWithPermissionError = false
  assert.equal(await store.startMock(ws2, 9555), null)
  assert.equal(store.portConflict?.port, 9555)

  gateMockStart = true
  const okRetryPromise = store.startMock(ws2, 9556)
  assert.equal(store.portConflict?.port, 9555)
  ;(triggerResolve as (() => void) | null)?.()
  const started = await okRetryPromise
  assert.equal(started?.port, 9556)
  assert.equal(store.portConflict, null)
})

test('regression [Task4 P2-1]: debug.cloneTabState migrates request & response state cleanly and isolates mutations', async () => {
  setActivePinia(createPinia())
  const debug = useDebugStore()
  debug.setClient(new HostClient(createBrowserDemoTransport()))

  assert.equal(debug.cloneTabState('missing-tab', 'dest-tab'), null)

  const src = debug.ensureTabState('quick-1', { protocol: 'http', method: 'POST' })
  src.url = 'http://127.0.0.1:9000/api/orders?page=2'
  src.params = [createKvRow('page', '2', true)]
  src.headers = [createKvRow('X-Trace', 'abc-123', true)]
  src.bodyMode = 'json'
  src.bodyText = '{"item":"book"}'
  await debug.executeActiveProtocol('quick-1', 'demo-workspace', 'local-mock')
  src.running = true // simulate in-flight flag on source

  const cloned = debug.cloneTabState('quick-1', 'api-tab-1')
  assert.ok(cloned !== null)
  assert.equal(cloned.running, false)
  assert.equal(cloned.url, 'http://127.0.0.1:9000/api/orders?page=2')
  assert.equal(cloned.headers[0]?.value, 'abc-123')
  assert.equal(cloned.bodyText, '{"item":"book"}')
  assert.equal(cloned.httpResult?.status, 200)

  // Disposing source tab & mutating cloned state does not interfere
  debug.disposeTabState('quick-1')
  assert.equal(debug.getTabState('quick-1'), null)
  cloned.headers[0].value = 'mutated'
  assert.equal(debug.getTabState('api-tab-1')?.headers[0]?.value, 'mutated')
})

test('regression [Final P1-1]: closeTab, closeOtherTabs, closeAllTabs, and closeWorkspaceTabs trigger onTabsClosed and dispose debug states', async () => {
  setActivePinia(createPinia())
  const tabs = useTabsStore()
  const debug = useDebugStore()

  const pendingHttp = createDeferred<unknown>()
  debug.setClient(
    new HostClient({
      async invoke<T>(cmd: string): Promise<T> {
        if (cmd === HOST_IPC_COMMANDS.debugExecuteHttp) {
          return (await pendingHttp.promise) as T
        }
        return {} as T
      },
    }),
  )

  const closedLog: string[][] = []
  const off = tabs.onTabsClosed((ids) => {
    closedLog.push(ids)
    for (const id of ids) {
      debug.disposeTabState(id)
    }
  })

  // 1) closeTab disposes state AND invalidates in-flight request via requestSeqMap deletion
  const q1 = tabs.openQuickRequestTab('http')
  const q1State = debug.ensureTabState(q1.id, { protocol: 'http', method: 'GET' })
  q1State.url = 'http://127.0.0.1:9000/api/slow'
  const inflightPromise = debug.executeActiveProtocol(q1.id, null, null)
  assert.equal(debug.getTabState(q1.id)?.running, true)

  tabs.closeTab(q1.id)
  assert.deepEqual(closedLog.at(-1), [q1.id])
  assert.equal(debug.getTabState(q1.id), null)

  // Resolving in-flight response after tab close MUST NOT resurrect or mutate closed state
  pendingHttp.resolve({
    status: 200,
    headers: {},
    body_text: '{"stale":true}',
    body_json: { stale: true },
    size_bytes: 14,
    timings: { dns_ms: 0, tcp_ms: 0, tls_ms: 0, ttfb_ms: 1, download_ms: 1, total_ms: 2 },
    assertion_results: [],
  })
  await inflightPromise
  assert.equal(debug.getTabState(q1.id), null)

  // 2) closeOtherTabs disposes non-pinned other tabs only
  const tKeep = tabs.openQuickRequestTab('http')
  const tPinned = tabs.openQuickRequestTab('graphql')
  const tDrop = tabs.openQuickRequestTab('sse')
  tabs.togglePinTab(tPinned.id)
  debug.ensureTabState(tKeep.id)
  debug.ensureTabState(tPinned.id)
  debug.ensureTabState(tDrop.id)

  tabs.closeOtherTabs(tKeep.id)
  assert.deepEqual(closedLog.at(-1), [tDrop.id])
  assert.equal(debug.getTabState(tDrop.id), null)
  assert.ok(debug.getTabState(tKeep.id) !== null)
  assert.ok(debug.getTabState(tPinned.id) !== null)

  // 3) closeAllTabs(false) keeps pinned, closes unpinned; closeAllTabs(true) closes pinned too
  tabs.closeAllTabs(false)
  assert.deepEqual(closedLog.at(-1), [tKeep.id])
  assert.equal(debug.getTabState(tKeep.id), null)
  assert.ok(debug.getTabState(tPinned.id) !== null)

  tabs.closeAllTabs(true)
  assert.deepEqual(closedLog.at(-1), [tPinned.id])
  assert.equal(debug.getTabState(tPinned.id), null)

  // 4) closeWorkspaceTabs closes & disposes all tabs for that workspace only
  const apiA = createDefaultApiSpec('http', 'orders')
  apiA.path = '/api/a'
  const apiB = createDefaultApiSpec('http', 'orders')
  apiB.path = '/api/b'
  const tWsA = tabs.openApiTab('ws-a', apiA)
  const tWsB = tabs.openApiTab('ws-b', apiB)
  const tQuick = tabs.openQuickRequestTab('websocket')
  debug.ensureTabState(tWsA.id)
  debug.ensureTabState(tWsB.id)
  debug.ensureTabState(tQuick.id)

  tabs.closeWorkspaceTabs('ws-a')
  assert.deepEqual(closedLog.at(-1), [tWsA.id])
  assert.equal(debug.getTabState(tWsA.id), null)
  assert.ok(debug.getTabState(tWsB.id) !== null)
  assert.ok(debug.getTabState(tQuick.id) !== null)

  // Unsubscribing stops future callbacks
  const prevCount = closedLog.length
  off()
  tabs.closeAllTabs(true)
  assert.equal(closedLog.length, prevCount)
})

test('regression [Final P1-2]: reconcileWorkspaceApis closes removed API tabs and refreshes surviving tabs on external reload / rollback', async () => {
  setActivePinia(createPinia())
  const demoTransport = createBrowserDemoTransport()
  let externalReloadMode = false

  const client = new HostClient({
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      const res = await demoTransport.invoke<T>(cmd, args)
      if (cmd === HOST_IPC_COMMANDS.workspaceGetSnapshot && externalReloadMode) {
        const snap = res as { project: { apis: Array<{ name: string; path: string; protocol: string }> } }
        // Simulate external disk edit: remove /api/orders, rename /graphql
        snap.project.apis = snap.project.apis.filter((a) => a.path !== '/api/orders')
        const gql = snap.project.apis.find((a) => a.protocol === 'graphql')
        if (gql) {
          gql.name = 'Order GraphQL (Disk Updated)'
        }
      }
      return res
    },
    createChannel: demoTransport.createChannel,
    listen: demoTransport.listen,
  })

  const workspace = useWorkspaceStore()
  const tabs = useTabsStore()
  const debug = useDebugStore()
  workspace.setClient(client)
  debug.setClient(client)

  const off = tabs.onTabsClosed((ids) => {
    for (const id of ids) debug.disposeTabState(id)
  })

  const list = await workspace.refreshWorkspaces()
  const wsId = list[0].record.id
  await workspace.selectWorkspace(wsId)
  const revBefore = workspace.snapshotRevision

  const ordersApi = workspace.activeApis.find((a) => a.path === '/api/orders')!
  const gqlApi = workspace.activeApis.find((a) => a.protocol === 'graphql')!
  const tOrders = tabs.openApiTab(wsId, ordersApi)
  const tGql = tabs.openApiTab(wsId, gqlApi)
  const tQuick = tabs.openQuickRequestTab('http')
  tabs.markTabDirty(tGql.id, true)
  debug.hydrateFromApi(tOrders.id, ordersApi, workspace.activeBaseUrl)
  const staleGqlState = debug.hydrateFromApi(tGql.id, gqlApi, workspace.activeBaseUrl)
  staleGqlState.url = 'http://stale.local/old-graphql'
  debug.ensureTabState(tQuick.id, { protocol: 'http', url: 'http://example.com/quick' })

  // Trigger external reload while clean
  externalReloadMode = true
  await workspace.handleExternalWorkspaceChanged({
    workspace_id: wsId,
    root_path: '/demo/simmock-demo',
    changed_relative_paths: ['apis/orders.json', 'apis/graphql.json'],
    parse_errors: [],
    mock_reloaded: true,
    reloaded_at_utc: '2026-12-07T03:00:00Z',
  })
  assert.ok(workspace.snapshotRevision > revBefore)

  // Reconcile open tabs with refreshed workspace APIs (mirrors App.vue snapshotRevision watcher)
  const result = tabs.reconcileWorkspaceApis(wsId, workspace.activeApis)
  for (const item of result.syncedTabs) {
    debug.hydrateFromApi(item.tabId, item.api, workspace.activeBaseUrl)
  }

  // Deleted API tab MUST be closed & its debug state disposed (no orphan tab)
  assert.deepEqual(result.closedTabIds, [tOrders.id])
  assert.equal(
    tabs.tabs.some((t) => t.id === tOrders.id),
    false,
  )
  assert.equal(debug.getTabState(tOrders.id), null)

  // Surviving API tab MUST have updated title, dirty=false, and re-hydrated debug URL
  const reconciledGqlTab = tabs.tabs.find((t) => t.id === tGql.id)
  assert.equal(reconciledGqlTab?.title, 'Order GraphQL (Disk Updated)')
  assert.equal(reconciledGqlTab?.dirty, false)
  assert.equal(debug.getTabState(tGql.id)?.url, `${workspace.activeBaseUrl}/graphql`)

  // Ephemeral quick request tab MUST remain untouched
  assert.equal(
    tabs.tabs.some((t) => t.id === tQuick.id),
    true,
  )
  assert.equal(debug.getTabState(tQuick.id)?.url, 'http://example.com/quick')

  off()
})

test('regression [Final P2-3]: workbench.hasOpenModal aggregates createWorkspaceModalOpen and all modal states', () => {
  setActivePinia(createPinia())
  const wb = useWorkbenchStore()

  assert.equal(wb.hasOpenModal, false)
  wb.openCreateWorkspaceModal()
  assert.equal(wb.createWorkspaceModalOpen, true)
  assert.equal(wb.hasOpenModal, true)

  wb.closeCreateWorkspaceModal()
  assert.equal(wb.createWorkspaceModalOpen, false)
  assert.equal(wb.hasOpenModal, false)

  wb.setCommandPaletteOpen(true)
  assert.equal(wb.hasOpenModal, true)
  wb.setCommandPaletteOpen(false)
  assert.equal(wb.hasOpenModal, false)

  wb.setSettingsModalOpen(true)
  assert.equal(wb.hasOpenModal, true)
  wb.setSettingsModalOpen(false)
  assert.equal(wb.hasOpenModal, false)
})

test('regression: workspace store draft mutations trigger downstream Vue computed and watchEffect reactively', async () => {
  setActivePinia(createPinia())
  const client = new HostClient(createBrowserDemoTransport())
  const workspace = useWorkspaceStore()
  workspace.setClient(client)

  const list = await workspace.refreshWorkspaces()
  await workspace.selectWorkspace(list[0].record.id)

  const filteredApis = computed(() => workspace.activeApis.map((api) => computeApiKey(api)))
  const boundNewApi = computed(
    () => workspace.activeApis.find((api) => api.path === '/api/reactive-check') ?? null,
  )
  const envSlugs = computed(() => workspace.activeEnvironments.map((env) => env.slug))
  const dsKeys = computed(() => workspace.activeBank.datasources.map((ds) => ds.key))
  const scenarioIds = computed(() => workspace.activeScenarios.map((sc) => sc.id))
  const loadPlanIds = computed(() => workspace.activeLoadPlans.map((lp) => lp.id))

  let apiWatchRuns = 0
  let lastApiCount = 0
  const stopApiWatch = watchEffect(() => {
    apiWatchRuns += 1
    lastApiCount = filteredApis.value.length
  })

  try {
    const initialCount = filteredApis.value.length
    assert.equal(apiWatchRuns, 1)
    assert.equal(lastApiCount, initialCount)
    assert.equal(boundNewApi.value, null)

    const newApi = createDefaultApiSpec('http')
    newApi.path = '/api/reactive-check'
    newApi.name = 'Reactive Check'
    const inserted = workspace.upsertApi(newApi)
    assert.ok(inserted !== null)
    await Promise.resolve()

    assert.equal(filteredApis.value.length, initialCount + 1)
    assert.equal(lastApiCount, initialCount + 1)
    assert.ok(apiWatchRuns >= 2)
    assert.equal(boundNewApi.value?.name, 'Reactive Check')

    assert.equal(workspace.deleteApi(computeApiKey(inserted)), true)
    await Promise.resolve()
    assert.equal(filteredApis.value.length, initialCount)
    assert.equal(lastApiCount, initialCount)
    assert.equal(boundNewApi.value, null)

    const prevEnvLen = envSlugs.value.length
    const envAdded = workspace.upsertEnvironment({
      slug: 'reactive-env',
      name: 'Reactive Env',
      scope: 'local',
      is_default: false,
      variables: [],
    })
    assert.ok(envAdded !== null)
    assert.equal(envSlugs.value.length, prevEnvLen + 1)
    assert.ok(envSlugs.value.includes('reactive-env'))

    const prevDsLen = dsKeys.value.length
    const dsAdded = workspace.upsertDatasource({
      key: 'reactive_pg',
      name: 'Reactive PG',
      scope: 'local',
      managed_by_server: false,
      db_type: 'postgres',
      host: '127.0.0.1',
      port: 5432,
      database_name: 'simmock',
      username: 'postgres',
      is_enabled: true,
    })
    assert.ok(dsAdded !== null)
    assert.equal(dsKeys.value.length, prevDsLen + 1)
    assert.ok(dsKeys.value.includes('reactive_pg'))

    const prevScenarioLen = scenarioIds.value.length
    const scAdded = workspace.upsertScenario({
      id: 'reactive_scenario',
      name: 'Reactive Scenario',
      description: '',
      variables: {},
      setup_steps: [],
      main_steps: [],
      teardown_steps: [],
    })
    assert.ok(scAdded !== null)
    assert.equal(scenarioIds.value.length, prevScenarioLen + 1)
    assert.ok(scenarioIds.value.includes('reactive_scenario'))

    const prevPlanLen = loadPlanIds.value.length
    const lpAdded = workspace.upsertLoadPlan({
      id: 'reactive_load_plan',
      name: 'Reactive Load Plan',
      scenario_id: 'reactive_scenario',
      env_slug: 'local-mock',
      profile: {
        mode: 'fixed_vu',
        vus: 10,
        duration_secs: 5,
        stages: [],
      },
      datasets: [],
      sla_rules: [],
    })
    assert.ok(lpAdded !== null)
    assert.equal(loadPlanIds.value.length, prevPlanLen + 1)
    assert.ok(loadPlanIds.value.includes('reactive_load_plan'))
  } finally {
    stopApiWatch()
  }
})

test('interactive WebSocket connect/send/disconnect maintains newest-first timeline and cleans up on tab close', async () => {
  setActivePinia(createPinia())
  const disconnectedSessions: string[] = []
  const cancelledIds: string[] = []
  const demoTransport = createBrowserDemoTransport()
  const transport: HostTransport = {
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      if (cmd === HOST_IPC_COMMANDS.debugWsDisconnect) {
        disconnectedSessions.push(String(args?.sessionId ?? ''))
      }
      if (cmd === HOST_IPC_COMMANDS.debugCancelRequest) {
        cancelledIds.push(String(args?.requestId ?? ''))
        return true as T
      }
      return demoTransport.invoke<T>(cmd, args)
    },
    createChannel: demoTransport.createChannel,
    listen: demoTransport.listen,
  }

  const debug = useDebugStore()
  debug.setClient(new HostClient(transport))
  const wsApi = createDefaultApiSpec('websocket', 'realtime')
  const state = debug.hydrateFromApi('tab-live-ws', wsApi, 'http://127.0.0.1:9000')

  const ok = await debug.connectWebSocket('tab-live-ws', 'demo-workspace', 'local-mock')
  assert.equal(ok, true)
  assert.equal(state.wsStatus, 'connected')
  assert.equal(state.wsHandshakeInfo?.status_code, 101)
  assert.equal(state.wsStreamEntries[0].dir, 'system')
  assert.equal(state.wsStreamEntries[0].systemKind, 'connected')
  assert.equal(state.wsStreamEntries[1].dir, 'in')
  assert.ok(state.wsStreamEntries[1].payload.includes('connected'))

  state.wsSendText = 'ping-1'
  const sentOk = await debug.sendWebSocketFrame('tab-live-ws', 'demo-workspace', 'local-mock')
  assert.equal(sentOk, true)
  assert.equal(state.wsStreamEntries[0].dir, 'out')
  assert.equal(state.wsStreamEntries[0].payload, 'ping-1')
  assert.equal(state.wsStreamEntries[1].dir, 'in')
  assert.equal(state.wsStreamEntries[1].payload, 'echo:ping-1')
  // Original chronological wsFrames stays oldest-first for mockBridge compatibility.
  assert.equal(state.wsFrames[state.wsFrames.length - 1].payload, 'echo:ping-1')

  await debug.disconnectWebSocket('tab-live-ws')
  assert.equal(state.wsStatus, 'closed')
  assert.equal(state.wsStreamEntries[0].systemKind, 'disconnected')
  assert.equal(disconnectedSessions.length, 1)

  // Closing a tab with an active WS session automatically disconnects it.
  await debug.connectWebSocket('tab-dispose-ws', 'demo-workspace', 'local-mock')
  debug.disposeTabState('tab-dispose-ws')
  assert.equal(disconnectedSessions.length, 2)

  // Closing a tab with an active SSE request cancels it.
  const sseTab = debug.ensureTabState('tab-dispose-sse', { protocol: 'sse' })
  sseTab.activeRequestId = 'sse-active-1'
  debug.disposeTabState('tab-dispose-sse')
  assert.deepEqual(cancelledIds, ['sse-active-1'])
})

test('tabs and debug stores deduplicate history tabs, reuse clean preview tabs, and respect dirty/pinned tabs', () => {
  setActivePinia(createPinia())
  const tabs = useTabsStore()
  const debug = useDebugStore()

  const recA: DebugHistoryRecord = {
    id: 'hist-aaaa1111-0000',
    workspace_id: 'ws-1',
    protocol: 'http',
    method: 'POST',
    url: 'http://localhost:5173/mock/orders?page=1',
    status_code: 500,
    latency_ms: 113.8,
    response_size_bytes: 64,
    request_snapshot_json: JSON.stringify({
      headers: {
        'Content-Type': 'application/json',
        'SimMock-Request-Id': 'req-aaa-111',
        'X-Trace': 'trace-a',
      },
      body_preview: '{"item":"a"}',
    }),
    response_snapshot_json: '{}',
    error_json: null,
    created_at_utc: '2026-12-24T02:00:00Z',
  }

  const recB: DebugHistoryRecord = {
    id: 'hist-bbbb2222-0000',
    workspace_id: 'ws-1',
    protocol: 'http',
    method: 'GET',
    url: 'http://localhost:5173/mock/users',
    status_code: 200,
    latency_ms: 18.2,
    response_size_bytes: 128,
    request_snapshot_json: JSON.stringify({
      headers: {
        'X-Custom': 'user-b',
      },
    }),
    response_snapshot_json: '{}',
    error_json: null,
    created_at_utc: '2026-12-24T02:01:00Z',
  }

  // First click opens a single clean, unpinned history preview tab.
  const openA1 = tabs.openHistoryTab(recA.id, 'http', {
    method: recA.method,
    title: 'localhost:5173/mock/orders?page=1',
    tooltip: 'tip-a',
    workspaceId: 'ws-1',
  })
  assert.equal(openA1.hydratedNeeded, true)
  assert.equal(tabs.tabs.length, 1)
  assert.equal(tabs.activeTabId, openA1.tab.id)
  assert.equal(openA1.tab.dirty, false)
  assert.equal(openA1.tab.pinned, false)
  assert.equal(openA1.tab.historyId, recA.id)

  const stateA = debug.hydrateFromHistory(openA1.tab.id, recA)
  assert.equal(stateA.method, 'POST')
  assert.equal(stateA.bodyMode, 'json')
  assert.equal(stateA.bodyText, '{"item":"a"}')
  assert.deepEqual(
    stateA.headers.map((h) => [h.key, h.value]),
    [
      ['Content-Type', 'application/json'],
      ['X-Trace', 'trace-a'],
    ],
  )
  // Simulate previous execution state & user draft edits on tab A.
  stateA.bodyText = '{"item":"edited"}'
  stateA.httpResult = {
    status: 500,
    final_url: recA.url,
    headers: {},
    set_cookies: [],
    raw_headers: [],
    content_type: 'application/json',
    decompressed_from: null,
    redirect_count: 0,
    body_text: '{}',
    body_base64: null,
    body_json: {},
    body_size_bytes: 2,
    timings: {
      dns_ms: 0,
      connect_ms: 0,
      tls_ms: 0,
      ttfb_ms: 1,
      download_ms: 1,
      total_ms: 2,
    },
    assertions: [],
    assertions_passed: true,
    resolved_request: {
      method: 'POST',
      url: recA.url,
      headers: {},
      body_size_bytes: 0,
      body_preview: '',
    },
    extracted_vars: [],
  }
  stateA.lastError = {
    code: 'debug.timeout',
    message_zh: '超时',
    message_en: 'Timeout',
  }

  // Clicking the same history record again must deduplicate and NOT require re-hydration.
  const openA2 = tabs.openHistoryTab(recA.id, 'http', {
    method: recA.method,
    title: 'localhost:5173/mock/orders?page=1',
    tooltip: 'tip-a-updated',
    workspaceId: 'ws-1',
  })
  assert.equal(openA2.hydratedNeeded, false)
  assert.equal(openA2.tab.id, openA1.tab.id)
  assert.equal(tabs.tabs.length, 1)
  assert.equal(debug.getTabState(openA1.tab.id)?.bodyText, '{"item":"edited"}')

  // Clicking a different history record reuses the clean, unpinned preview tab and resets state.
  const openB = tabs.openHistoryTab(recB.id, 'http', {
    method: recB.method,
    title: 'localhost:5173/mock/users',
    tooltip: 'tip-b',
    workspaceId: 'ws-1',
  })
  assert.equal(openB.hydratedNeeded, true)
  assert.equal(openB.tab.id, openA1.tab.id)
  assert.equal(tabs.tabs.length, 1)
  assert.equal(openB.tab.historyId, recB.id)
  assert.equal(openB.tab.method, 'GET')
  assert.equal(openB.tab.tooltip, 'tip-b')

  const stateB = debug.hydrateFromHistory(openB.tab.id, recB)
  assert.equal(stateB.method, 'GET')
  assert.equal(stateB.url, recB.url)
  assert.equal(stateB.bodyMode, 'none')
  assert.equal(stateB.bodyText, '')
  assert.equal(stateB.httpResult, null)
  assert.equal(stateB.lastError, null)
  assert.deepEqual(
    stateB.headers.map((h) => [h.key, h.value]),
    [['X-Custom', 'user-b']],
  )

  // Dirty history tab is preserved when opening another history entry.
  tabs.markTabDirty(openB.tab.id, true)
  const openA3 = tabs.openHistoryTab(recA.id, 'http', {
    method: recA.method,
    title: 'orders',
    tooltip: 'tip-a',
    workspaceId: 'ws-1',
  })
  assert.equal(openA3.hydratedNeeded, true)
  assert.notEqual(openA3.tab.id, openB.tab.id)
  assert.equal(tabs.tabs.length, 2)

  // Pinned history tab (idempotent pinTab) is also preserved when opening a new history record.
  const recC: DebugHistoryRecord = { ...recB, id: 'hist-cccc3333-0000' }
  tabs.pinTab(openA3.tab.id)
  tabs.pinTab(openA3.tab.id)
  assert.equal(tabs.tabs.find((t) => t.id === openA3.tab.id)?.pinned, true)
  const openC = tabs.openHistoryTab(recC.id, 'http', {
    method: 'GET',
    title: 'users-c',
    workspaceId: 'ws-1',
  })
  assert.equal(openC.hydratedNeeded, true)
  assert.equal(tabs.tabs.length, 3)

  // Clicking recB again deduplicates and activates the existing dirty tab B.
  const openBAgain = tabs.openHistoryTab(recB.id, 'http', {
    method: recB.method,
    title: 'users',
    workspaceId: 'ws-1',
  })
  assert.equal(openBAgain.hydratedNeeded, false)
  assert.equal(openBAgain.tab.id, openB.tab.id)
  assert.equal(tabs.activeTabId, openB.tab.id)
  assert.equal(tabs.tabs.length, 3)
})

test('tabs store renameTab updates title with customTitle and rejects empty or unknown targets', () => {
  setActivePinia(createPinia())
  const tabs = useTabsStore()

  const quick = tabs.openQuickRequestTab('http')
  const originalTitle = quick.title
  assert.equal(quick.customTitle, undefined)

  assert.equal(tabs.renameTab(quick.id, '   '), false)
  assert.equal(quick.title, originalTitle)
  assert.equal(quick.customTitle, undefined)

  assert.equal(tabs.renameTab('missing-tab-id', 'Valid Name'), false)

  assert.equal(tabs.renameTab(quick.id, '  Get Orders Detail  '), true)
  assert.equal(quick.title, 'Get Orders Detail')
  assert.equal(quick.customTitle, true)
})

test('placeTabTooltip positions below by default, clamps horizontally, and flips above near viewport bottom', () => {
  // Normal below-tab placement
  assert.deepEqual(
    placeTabTooltip(
      { left: 120, top: 40, right: 260, bottom: 72, width: 140, height: 32 },
      1280,
      800,
      200,
      36,
    ),
    { left: 120, top: 78 },
  )

  // Right-edge clamping
  assert.deepEqual(
    placeTabTooltip(
      { left: 1180, top: 40, right: 1270, bottom: 72, width: 90, height: 32 },
      1280,
      800,
      300,
      36,
    ),
    { left: 972, top: 78 },
  )

  // Left-edge clamping
  assert.deepEqual(
    placeTabTooltip(
      { left: -24, top: 40, right: 120, bottom: 72, width: 144, height: 32 },
      1280,
      800,
      220,
      36,
    ),
    { left: 8, top: 78 },
  )

  // Bottom-edge flip above
  assert.deepEqual(
    placeTabTooltip(
      { left: 200, top: 740, right: 340, bottom: 772, width: 140, height: 32 },
      1280,
      800,
      220,
      60,
    ),
    { left: 200, top: 674 },
  )
})

test('buildTabBreadcrumbSegments formats folder path, root fallback, quick, and history labels', () => {
  assert.deepEqual(
    buildTabBreadcrumbSegments({
      kind: 'saved_request',
      directoryPath: '',
      rootDirectoryLabel: 'Root Requests',
      quickLabel: 'Quick Request',
      historyLabel: 'History',
    }),
    ['Root Requests'],
  )

  assert.deepEqual(
    buildTabBreadcrumbSegments({
      kind: 'saved_request',
      directoryPath: ' /orders//v2/ ',
      rootDirectoryLabel: 'Root Requests',
      quickLabel: 'Quick Request',
      historyLabel: 'History',
    }),
    ['orders', 'v2'],
  )

  assert.deepEqual(
    buildTabBreadcrumbSegments({
      kind: 'api',
      directoryPath: 'orders\\v2',
      rootDirectoryLabel: 'Root APIs',
      quickLabel: 'Quick Request',
      historyLabel: 'History',
    }),
    ['orders', 'v2'],
  )

  assert.deepEqual(
    buildTabBreadcrumbSegments({
      kind: 'api',
      directoryPath: '   ',
      rootDirectoryLabel: 'Root APIs',
      quickLabel: 'Quick Request',
      historyLabel: 'History',
    }),
    ['Root APIs'],
  )

  assert.deepEqual(
    buildTabBreadcrumbSegments({
      kind: 'quick_request',
      directoryPath: 'ignored/dir',
      rootDirectoryLabel: 'Root Requests',
      hasHistoryId: false,
      quickLabel: 'Quick Request',
      historyLabel: 'History',
    }),
    ['Quick Request'],
  )

  assert.deepEqual(
    buildTabBreadcrumbSegments({
      kind: 'quick_request',
      directoryPath: 'ignored/dir',
      rootDirectoryLabel: 'Root Requests',
      hasHistoryId: true,
      quickLabel: 'Quick Request',
      historyLabel: 'History',
    }),
    ['History'],
  )
})

test('workspace store removeWorkspace removes inactive and active workspaces and prunes secretKeyCache', async () => {
  setActivePinia(createPinia())
  const store = useWorkspaceStore()
  store.setClient(new HostClient(createBrowserDemoTransport()))

  const initialList = await store.refreshWorkspaces()
  const demoId = initialList[0].record.id
  const wsA = await store.createWorkspace('/demo/rm-a', 'rm-a', 'Remove A', 9301)
  const wsB = await store.createWorkspace('/demo/rm-b', 'rm-b', 'Remove B', 9302)
  assert.ok(wsA && wsB)

  // Active workspace is wsB; removing inactive wsA preserves active wsB and removes wsA from list
  await store.setSecretValue(`env:${wsA.record.id}:local-mock`, 'KEY_A', 'val-a')
  await store.setSecretValue(`env:${wsB.record.id}:local-mock`, 'KEY_B', 'val-b')
  assert.equal(await store.removeWorkspace(wsA.record.id), true)
  assert.equal(store.activeWorkspaceId, wsB.record.id)
  assert.equal(store.workspaces.some((w) => w.record.id === wsA.record.id), false)
  assert.equal(store.secretKeyCache[`env:${wsA.record.id}:local-mock`], undefined)
  assert.deepEqual(store.secretKeyCache[`env:${wsB.record.id}:local-mock`], ['KEY_B'])

  // Removing active wsB clears active state, prunes secretKeyCache, and removes wsB from list
  assert.equal(await store.removeWorkspace(wsB.record.id), true)
  assert.equal(store.activeWorkspaceId, null)
  assert.equal(store.snapshot, null)
  assert.equal(store.draftProject, null)
  assert.equal(store.isDirty, false)
  assert.equal(store.workspaces.some((w) => w.record.id === wsB.record.id), false)
  assert.equal(store.secretKeyCache[`env:${wsB.record.id}:local-mock`], undefined)
  assert.ok(store.workspaces.some((w) => w.record.id === demoId))
})

test('TopWorkbenchBar removes standalone open-folder button and exposes reveal-dir, remove, and path tooltip in dropdown', () => {
  const thisDir = dirname(fileURLToPath(import.meta.url))
  const topbarSource = readFileSync(
    resolve(thisDir, '../src/components/workbench/TopWorkbenchBar.vue'),
    'utf8',
  )
  assert.equal(topbarSource.includes('handleOpenFolder'), false)
  assert.equal(topbarSource.includes('handleCloseWorkspace'), false)
  assert.ok(topbarSource.includes('data-testid="ws-reveal-dir-btn"'))
  assert.ok(topbarSource.includes('data-testid="ws-remove-btn"'))
  assert.ok(topbarSource.includes('handleRemoveWorkspace'))
  assert.ok(topbarSource.includes('handleRevealWorkspaceDir'))
  assert.ok(topbarSource.includes('ws-path-tooltip'))
  assert.ok(topbarSource.includes('item.record.root_path'))
})

test('workbench requestConfirm resolves accept/cancel, supersedes stale prompts, and wires all destructive actions', async () => {
  setActivePinia(createPinia())
  const wb = useWorkbenchStore()

  // Accept resolves true and clears modal state
  const p1 = wb.requestConfirm({
    title: 'Delete',
    message: 'Are you sure?',
    detail: 'DELETE /items/1',
    confirmText: 'Delete',
    tone: 'danger',
  })
  assert.equal(wb.hasOpenModal, true)
  assert.equal(wb.confirmDialog?.title, 'Delete')
  assert.equal(wb.confirmDialog?.detail, 'DELETE /items/1')
  assert.equal(wb.confirmDialog?.tone, 'danger')
  wb.resolveConfirm(true)
  assert.equal(await p1, true)
  assert.equal(wb.confirmDialog, null)
  assert.equal(wb.hasOpenModal, false)

  // Cancel resolves false
  const p2 = wb.requestConfirm({ title: 'Clear', message: 'Clear history?' })
  assert.equal(wb.hasOpenModal, true)
  wb.resolveConfirm(false)
  assert.equal(await p2, false)
  assert.equal(wb.confirmDialog, null)

  // Overlapping prompt supersedes previous promise with false
  const pFirst = wb.requestConfirm({ title: 'First', message: 'First prompt' })
  const pSecond = wb.requestConfirm({ title: 'Second', message: 'Second prompt' })
  assert.equal(await pFirst, false)
  assert.equal(wb.confirmDialog?.title, 'Second')
  wb.resolveConfirm(true)
  assert.equal(await pSecond, true)
  assert.equal(wb.hasOpenModal, false)

  // Source wiring checks
  const thisDir = dirname(fileURLToPath(import.meta.url))
  const appSource = readFileSync(resolve(thisDir, '../src/App.vue'), 'utf8')
  const topbarSource = readFileSync(
    resolve(thisDir, '../src/components/workbench/TopWorkbenchBar.vue'),
    'utf8',
  )
  const reqSidebarSource = readFileSync(
    resolve(thisDir, '../src/components/workbench/RequestCollectionSidebar.vue'),
    'utf8',
  )
  const mockSidebarSource = readFileSync(
    resolve(thisDir, '../src/components/mock/MockRoutesSidebar.vue'),
    'utf8',
  )
  assert.ok(appSource.includes('<ConfirmDialogModal />'))
  assert.ok(topbarSource.includes('workbench.requestConfirm('))
  assert.ok(reqSidebarSource.includes('workbench.requestConfirm('))
  assert.ok(reqSidebarSource.includes("formatShortcut('Z')"))
  assert.ok(mockSidebarSource.includes('workbench.requestConfirm('))
  assert.equal(reqSidebarSource.includes('window.confirm('), false)
})

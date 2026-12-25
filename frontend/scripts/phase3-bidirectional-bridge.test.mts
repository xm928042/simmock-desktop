import assert from 'node:assert/strict'
import test from 'node:test'
import { createPinia, setActivePinia } from 'pinia'

import { HostClient, createBrowserDemoTransport } from '../src/services/hostClient.ts'
import { useDebugStore } from '../src/stores/debug.ts'
import { useRequestsStore } from '../src/stores/requests.ts'
import { useTabsStore } from '../src/stores/tabs.ts'
import { useWorkbenchStore } from '../src/stores/workbench.ts'
import { useWorkspaceStore } from '../src/stores/workspace.ts'
import type { ApiSpec, MockTrafficEvent } from '../src/types/host.ts'
import { createDefaultApiSpec, createDefaultExampleStub } from '../src/utils/apiDraft.ts'
import {
  openMockRouteInApiCaller,
  openTrafficItemInApiCaller,
} from '../src/utils/apiCallerLaunch.ts'
import {
  buildDebugRequestFromMockRoute,
  buildDebugRequestFromTrafficItem,
  buildNewMockApiForResponseSave,
  buildStubFromResponseSave,
  buildUniqueStubName,
  computeApiKey,
  extractResponseSnapshot,
  filterHopByHopHeaders,
  findMatchingMockRoute,
  validateMockRoutePath,
} from '../src/utils/mockBridge.ts'

function setupPhase3Stores() {
  setActivePinia(createPinia())
  const client = new HostClient(createBrowserDemoTransport())
  const workspace = useWorkspaceStore()
  const requests = useRequestsStore()
  const tabs = useTabsStore()
  const debug = useDebugStore()
  const workbench = useWorkbenchStore()

  workspace.setClient(client)
  requests.setClient(client)
  debug.setClient(client)

  return { client, workspace, requests, tabs, debug, workbench }
}

test('mockBridge filters hop-by-hop headers, validates paths, and deduplicates stub names', () => {
  const cleaned = filterHopByHopHeaders({
    'Content-Type': 'application/json',
    'Content-Encoding': 'gzip',
    'content-encoding': 'br',
    'Content-Length': '128',
    'Transfer-Encoding': 'chunked',
    Connection: 'keep-alive',
    Host: 'example.com',
    'X-Request-Id': 'req-42',
  })
  assert.deepEqual(cleaned, {
    'Content-Type': 'application/json',
    'X-Request-Id': 'req-42',
  })

  assert.deepEqual(validateMockRoutePath('  '), { valid: false, normalized: '', reason: 'empty' })
  assert.deepEqual(validateMockRoutePath('orders/list'), {
    valid: false,
    normalized: 'orders/list',
    reason: 'invalid',
  })
  assert.deepEqual(validateMockRoutePath('/orders/list?page=1#top'), {
    valid: true,
    normalized: '/orders/list',
  })

  assert.equal(buildUniqueStubName('Recorded 200', ['Other']), 'Recorded 200')
  assert.equal(
    buildUniqueStubName('Recorded 200', ['Recorded 200', 'Recorded 200 2']),
    'Recorded 200 3',
  )
})

test('extractResponseSnapshot and stub/api builders handle all 5 protocols', () => {
  const { debug } = setupPhase3Stores()

  // 1. HTTP JSON + HTTP plain text
  const httpState = debug.ensureTabState('tab-http')
  httpState.protocol = 'http'
  httpState.httpResult = {
    status: 201,
    final_url: 'https://api.example.com/orders',
    headers: { 'Content-Type': 'application/json', 'Content-Length': '19', 'X-Trace': 'ok' },
    body_text: '{"id":101,"ok":true}',
    body_json: { id: 101, ok: true },
    body_size_bytes: 19,
    timings: { dns_ms: 1, tcp_ms: 2, tls_ms: 3, ttfb_ms: 5, download_ms: 1, total_ms: 12 },
    assertions: [],
    assertions_passed: true,
  }
  const httpSnap = extractResponseSnapshot(httpState)
  assert.equal(httpSnap.hasResponse, true)
  assert.equal(httpSnap.statusCode, 201)
  assert.equal(httpSnap.canTemplatize, true)
  assert.deepEqual(httpSnap.headers, { 'Content-Type': 'application/json', 'X-Trace': 'ok' })

  const httpStub = buildStubFromResponseSave({
    protocol: 'http',
    name: 'Templatized 201',
    existingCount: 1,
    isDefault: false,
    snapshot: httpSnap,
    overrideBody: '{"id":"${random_int(1, 999)}","ok":true}',
    templatized: true,
  })
  assert.equal(httpStub.response_format, 'json')
  assert.equal(httpStub.status_code, 201)
  assert.equal(httpStub.is_recorded, true)

  const plainState = debug.ensureTabState('tab-plain')
  plainState.protocol = 'http'
  plainState.httpResult = {
    ...httpState.httpResult,
    body_text: 'pong',
    body_json: null,
  }
  const plainSnap = extractResponseSnapshot(plainState)
  assert.equal(plainSnap.canTemplatize, false)
  const plainStub = buildStubFromResponseSave({
    protocol: 'http',
    name: 'Plain Text',
    existingCount: 0,
    isDefault: true,
    snapshot: plainSnap,
  })
  assert.equal(plainStub.response_format, 'text')
  assert.equal(plainStub.response_body, 'pong')

  // 2. GraphQL
  const gqlState = debug.ensureTabState('tab-gql')
  gqlState.protocol = 'graphql'
  gqlState.graphqlResult = {
    status: 200,
    headers: { 'Content-Type': 'application/json', Connection: 'close' },
    data: { viewer: { name: 'Ada' } },
    errors: [],
    extensions: null,
    raw_body: '{"data":{"viewer":{"name":"Ada"}}}',
    timings: { dns_ms: 1, tcp_ms: 1, tls_ms: 0, ttfb_ms: 4, download_ms: 1, total_ms: 7 },
  }
  const gqlSnap = extractResponseSnapshot(gqlState)
  assert.equal(gqlSnap.canTemplatize, true)
  assert.deepEqual(gqlSnap.headers, { 'Content-Type': 'application/json' })

  // 3. SSE
  const sseState = debug.ensureTabState('tab-sse')
  sseState.protocol = 'sse'
  sseState.sseResult = {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream', 'Transfer-Encoding': 'chunked' },
    events: [{ event: 'tick', id: 'e-1', data: '{"n":1}', retry_ms: null }],
    timed_out: false,
    truncated_by_max_events: false,
    total_ms: 120,
  }
  const sseSnap = extractResponseSnapshot(sseState)
  assert.equal(sseSnap.canTemplatize, false)
  assert.equal(sseSnap.sseEvents?.length, 1)
  assert.equal(sseSnap.sseEvents?.[0]?.event, 'tick')
  const sseStub = buildStubFromResponseSave({
    protocol: 'sse',
    name: 'SSE Flow',
    existingCount: 0,
    isDefault: true,
    snapshot: sseSnap,
  })
  assert.equal(sseStub.sse_events?.length, 1)
  assert.equal(sseStub.sse_events?.[0]?.data, '{"n":1}')

  // 4. WebSocket
  const wsState = debug.ensureTabState('tab-ws')
  wsState.protocol = 'websocket'
  wsState.wsSendText = 'ping'
  wsState.wsFrames = [{ frame_type: 'text', payload: '{"pong":true}' }]
  const wsSnap = extractResponseSnapshot(wsState)
  assert.equal(wsSnap.canTemplatize, false)
  assert.equal(wsSnap.wsRules?.on_message.length, 1)
  assert.equal(wsSnap.wsRules?.on_message[0]?.match_value, 'ping')
  assert.equal(wsSnap.wsRules?.on_message[0]?.replies[0]?.payload, '{"pong":true}')

  // 5. gRPC + new ApiSpec service/method inference
  const grpcState = debug.ensureTabState('tab-grpc')
  grpcState.protocol = 'grpc'
  grpcState.grpcResult = {
    http_status: 200,
    grpc_status: 0,
    grpc_status_name: 'OK',
    grpc_message: null,
    response_headers: { 'content-type': 'application/grpc' },
    response_trailers: { 'grpc-status': '0' },
    response_messages: [{ orderId: '42' }],
    total_ms: 15,
  }
  const grpcSnap = extractResponseSnapshot(grpcState)
  assert.equal(grpcSnap.canTemplatize, true)
  const grpcStub = buildStubFromResponseSave({
    protocol: 'grpc',
    name: 'Default gRPC',
    existingCount: 0,
    isDefault: true,
    snapshot: grpcSnap,
  })
  const grpcApi = buildNewMockApiForResponseSave({
    protocol: 'grpc',
    name: 'GetOrder',
    method: 'POST',
    path: '/orders.OrderService/GetOrder',
    matchType: 'exact',
    directoryPath: 'orders',
    stub: grpcStub,
  })
  assert.equal(grpcApi.grpc?.service, 'orders.OrderService')
  assert.equal(grpcApi.grpc?.method_name, 'GetOrder')
  assert.equal(grpcApi.examples.length, 1)
  assert.equal(grpcApi.examples[0]?.is_default, true)

  const matched = findMatchingMockRoute([grpcApi], 'grpc', 'POST', '/orders.OrderService/GetOrder')
  assert.ok(matched)
})

test('Mock-to-API and Traffic-to-API reverse launch hydrate debug tabs and switch module cleanly', () => {
  const { debug, tabs, workbench } = setupPhase3Stores()

  const api: ApiSpec = createDefaultApiSpec('http', 'orders')
  api.name = 'Create Order'
  api.method = 'POST'
  api.path = '/orders/create'
  const stub = createDefaultExampleStub('http', 0)
  stub.name = 'VIP Case'
  stub.is_default = true
  stub.match_query = { dryRun: { operator: 'equalTo', expected: 'true' } }
  stub.match_headers = {
    'X-Tenant': { operator: 'equalTo', expected: 'acme' },
    'X-Trace': { operator: 'exists' },
    'X-Skip': { operator: 'absent' },
  }
  stub.match_body = {
    '$.customer.id': { operator: 'equalTo', expected: 'u-9' },
  }
  api.examples = [stub]

  const hydrated = buildDebugRequestFromMockRoute(api, 4055, stub)
  assert.equal(hydrated.url, 'http://127.0.0.1:4055/orders/create?dryRun=true')
  assert.equal(hydrated.method, 'POST')
  assert.equal(hydrated.params[0]?.key, 'dryRun')
  assert.equal(hydrated.params[0]?.value, 'true')
  assert.deepEqual(
    hydrated.headers.map((h) => [h.key, h.value]),
    [
      ['X-Tenant', 'acme'],
      ['X-Trace', 'sample'],
    ],
  )
  assert.equal(hydrated.bodyMode, 'json')
  assert.deepEqual(JSON.parse(hydrated.bodyText), { customer: { id: 'u-9' } })

  workbench.setActiveModule('mock_service')
  const quickTab = openMockRouteInApiCaller(api, stub)
  assert.equal(workbench.activeModule, 'api_caller')
  assert.equal(tabs.activeTabId, quickTab.id)
  assert.equal(debug.getTabState(quickTab.id)?.url, 'http://127.0.0.1:9000/orders/create?dryRun=true')

  const trafficEvent: MockTrafficEvent = {
    id: 'tr-1',
    port: 9010,
    protocol: 'http',
    method: 'PUT',
    path: '/orders/42?confirm=yes',
    status_code: 200,
    latency_ms: 8,
    match_source: 'stub',
    matched_api_key: null,
    matched_example_name: null,
    request_headers: {
      Host: '127.0.0.1:9010',
      'X-Actor': 'qa',
      'postman-token': '[REDACTED]',
      'user-agent': 'PostmanRuntime/7.53.0',
    },
    response_headers: {},
    request_preview: '{"status":"shipped"}',
    response_preview: '{"ok":true}',
    timestamp_utc: '2026-12-14T00:00:00Z',
  }
  const builtTraffic = buildDebugRequestFromTrafficItem(trafficEvent, 9010)
  assert.equal(builtTraffic.url, 'http://127.0.0.1:9010/orders/42?confirm=yes')
  assert.deepEqual(
    builtTraffic.headers.map((h) => [h.key, h.value]),
    [
      ['X-Actor', 'qa'],
      ['user-agent', 'SimMock'],
    ],
  )

  const replayTab = openTrafficItemInApiCaller(trafficEvent)
  assert.equal(workbench.activeModule, 'api_caller')
  assert.equal(tabs.activeTabId, replayTab.id)
  assert.equal(debug.getTabState(replayTab.id)?.method, 'PUT')
  assert.equal(debug.getTabState(replayTab.id)?.bodyText, '{"status":"shipped"}')
})

test('end-to-end save-to-mock persistence and requests_only import dirty isolation', async () => {
  const { workspace, requests, workbench, debug } = setupPhase3Stores()
  const list = await workspace.refreshWorkspaces()
  await workspace.selectWorkspace(list[0].record.id)

  // Save a response to a new Mock route and verify persistence + route/stub jump target
  const tabState = debug.ensureTabState('e2e-tab')
  tabState.protocol = 'http'
  tabState.method = 'POST'
  tabState.url = 'https://external.example.com/billing/charge'
  tabState.httpResult = {
    status: 200,
    final_url: 'https://external.example.com/billing/charge',
    headers: { 'Content-Type': 'application/json' },
    body_text: '{"charged":true}',
    body_json: { charged: true },
    body_size_bytes: 16,
    timings: { dns_ms: 1, tcp_ms: 1, tls_ms: 1, ttfb_ms: 2, download_ms: 1, total_ms: 6 },
    assertions: [],
    assertions_passed: true,
  }

  const snap = extractResponseSnapshot(tabState)
  const stub = buildStubFromResponseSave({
    protocol: 'http',
    name: 'Charge Success',
    existingCount: 0,
    isDefault: true,
    snapshot: snap,
  })
  const newApi = buildNewMockApiForResponseSave({
    protocol: 'http',
    name: 'Charge Card',
    method: 'POST',
    path: '/billing/charge',
    matchType: 'exact',
    directoryPath: '',
    stub,
  })

  const upserted = workspace.upsertApi(newApi)
  assert.ok(upserted)
  const savedSnap = await workspace.saveWorkspace()
  assert.ok(savedSnap)
  assert.equal(workspace.apisDirty, false)

  const apiKey = computeApiKey(upserted)
  workbench.selectMockRoute(apiKey, stub.name)
  workbench.setActiveModule('mock_service')
  assert.equal(workbench.selectedMockApiKey, apiKey)
  assert.equal(workbench.selectedMockStubName, 'Charge Success')
  assert.equal(workbench.activeModule, 'mock_service')

  // Verify requests_only import flow only marks requestsDirty without polluting apisDirty
  const copied = requests.copyFromMockApis(workspace.activeApis, workspace.activeBaseUrl)
  assert.ok(copied.length > 0)
  assert.equal(workspace.requestsDirty, true)
  assert.equal(workspace.apisDirty, false)
})

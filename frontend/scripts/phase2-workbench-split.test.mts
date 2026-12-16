import assert from 'node:assert/strict'
import test from 'node:test'
import { createPinia, setActivePinia } from 'pinia'

import { HostClient, createBrowserDemoTransport } from '../src/services/hostClient.ts'
import { useDebugStore } from '../src/stores/debug.ts'
import { useRequestsStore } from '../src/stores/requests.ts'
import { useTabsStore } from '../src/stores/tabs.ts'
import { useWorkbenchStore } from '../src/stores/workbench.ts'
import { useWorkspaceStore } from '../src/stores/workspace.ts'
import type { ProtocolKind, SavedRequestSpec } from '../src/types/host.ts'
import {
  buildLocalMockUrl,
  buildSavedRequestFromDebugState,
  extractUrlPath,
  kvRowsToRequestKvItems,
  requestKvItemsToKvRows,
} from '../src/utils/requestDraft.ts'

function setupPhase2Stores() {
  setActivePinia(createPinia())
  const client = new HostClient(createBrowserDemoTransport())
  const workspace = useWorkspaceStore()
  const requests = useRequestsStore()
  const tabs = useTabsStore()
  const debug = useDebugStore()
  const workbench = useWorkbenchStore()

  workspace.setClient(client)
  requests.setClient(client)

  return { workspace, requests, tabs, debug, workbench }
}

test('requestDraft URL extraction, local mock URL rewrite across protocols, and KV round-trip', () => {
  assert.equal(extractUrlPath('https://api.example.com/orders/list?status=paid#top'), '/orders/list')
  assert.equal(extractUrlPath('ws://127.0.0.1:4010/ws/events?room=alpha'), '/ws/events')
  assert.equal(extractUrlPath('/users/profile?tab=info'), '/users/profile')
  assert.equal(extractUrlPath('   '), null)

  assert.equal(
    buildLocalMockUrl('https://remote.example.com/orders/list?page=2#sec', 'http', 4010),
    'http://127.0.0.1:4010/orders/list?page=2#sec',
  )
  assert.equal(
    buildLocalMockUrl('https://remote.example.com/graphql?op=GetUser', 'graphql', 4020),
    'http://127.0.0.1:4020/graphql?op=GetUser',
  )
  assert.equal(
    buildLocalMockUrl('https://remote.example.com/stream/logs?tail=10', 'sse', 4030),
    'http://127.0.0.1:4030/stream/logs?tail=10',
  )
  assert.equal(
    buildLocalMockUrl('wss://remote.example.com/ws/chat?token=abc', 'websocket', 4040),
    'ws://127.0.0.1:4040/ws/chat?token=abc',
  )
  assert.equal(buildLocalMockUrl('10.0.0.8:50051', 'grpc', 4050), 'http://127.0.0.1:4050')

  // Empty URL falls back to protocol default
  assert.equal(buildLocalMockUrl('', 'http', 4010), 'http://127.0.0.1:4010/api/new-request')
  assert.equal(buildLocalMockUrl('', 'graphql', 4010), 'http://127.0.0.1:4010/graphql')
  assert.equal(buildLocalMockUrl('', 'sse', 4010), 'http://127.0.0.1:4010/events/stream')
  assert.equal(buildLocalMockUrl('', 'websocket', 4010), 'ws://127.0.0.1:4010/ws/channel')
  assert.equal(buildLocalMockUrl('', 'grpc', 4010), 'http://127.0.0.1:4010')

  const rows = [
    { id: 'r1', key: 'X-Trace', value: 'abc', enabled: true, description: 'trace header' },
    { id: 'r2', key: '', value: 'ignored', enabled: true },
    { id: 'r3', key: 'X-Disabled', value: 'off', enabled: false },
  ]
  const items = kvRowsToRequestKvItems(rows)
  assert.deepEqual(items, [
    { key: 'X-Trace', value: 'abc', enabled: true, description: 'trace header' },
    { key: '', value: 'ignored', enabled: true, description: '' },
    { key: 'X-Disabled', value: 'off', enabled: false, description: '' },
  ])
  const roundTripped = requestKvItemsToKvRows(items)
  assert.equal(roundTripped.length, 3)
  assert.equal(roundTripped[0].key, 'X-Trace')
  assert.equal(roundTripped[0].value, 'abc')
  assert.equal(roundTripped[0].enabled, true)
  assert.equal(roundTripped[0].description, 'trace header')
  assert.equal(roundTripped[2].key, 'X-Disabled')
  assert.equal(roundTripped[2].enabled, false)
})

test('tabs request lifecycle, reconciliation, debug hydration across all 5 protocols, and workbench module switching', () => {
  const { requests, tabs, debug, workbench } = setupPhase2Stores()

  // Workbench defaults & module switch
  assert.equal(workbench.activeModule, 'api_caller')
  assert.equal(workbench.selectedMockApiKey, null)
  workbench.selectMockApiKey('GET:/orders')
  assert.equal(workbench.selectedMockApiKey, 'GET:/orders')
  workbench.setActiveModule('mock_service')
  assert.equal(workbench.activeModule, 'mock_service')
  workbench.setActiveModule('api_caller')

  const protocols: ProtocolKind[] = ['http', 'graphql', 'sse', 'websocket', 'grpc']
  const reqs: SavedRequestSpec[] = protocols.map((protocol, idx) => {
    const req = requests.createDefaultSavedRequest(protocol, 'suite')
    req.id = `req-${protocol}-${idx}`
    req.name = `${protocol.toUpperCase()} Request`
    if (protocol === 'http') {
      req.method = 'POST'
      req.url = 'https://api.example.com/orders/create'
      req.body_mode = 'json'
      req.body_text = '{"item":"book"}'
      req.headers = [{ key: 'Content-Type', value: 'application/json', enabled: true, description: '' }]
      req.params = [{ key: 'dryRun', value: 'true', enabled: true, description: '' }]
    } else if (protocol === 'graphql') {
      req.url = 'https://api.example.com/graphql'
      req.graphql_query = 'query Orders { orders { id } }'
      req.graphql_variables = '{"limit":5}'
      req.graphql_operation_name = 'Orders'
    } else if (protocol === 'sse') {
      req.url = 'https://api.example.com/events/stream'
      req.headers = [{ key: 'Accept', value: 'text/event-stream', enabled: true, description: '' }]
    } else if (protocol === 'websocket') {
      req.url = 'ws://127.0.0.1:4010/ws/channel'
      req.ws_send_text = '{"ping":1}'
      req.ws_frame_type = 'text'
    } else if (protocol === 'grpc') {
      req.url = 'http://127.0.0.1:50051'
      req.grpc_service = 'orders.OrderService'
      req.grpc_method = 'GetOrder'
      req.grpc_call_type = 'unary'
      req.grpc_message_json = '{"orderId":"42"}'
      req.grpc_metadata = [{ key: 'x-tenant', value: 'acme', enabled: true, description: '' }]
    }
    return req
  })

  // Open request tabs & deduplication
  const httpTab = tabs.openRequestTab('ws-1', reqs[0])
  assert.equal(httpTab.kind, 'saved_request')
  assert.equal(httpTab.requestId, reqs[0].id)
  const httpTabAgain = tabs.openRequestTab('ws-1', reqs[0])
  assert.equal(httpTabAgain.id, httpTab.id)
  assert.equal(tabs.tabs.length, 1)

  const gqlTab = tabs.openRequestTab('ws-1', reqs[1])
  assert.equal(tabs.tabs.length, 2)
  assert.equal(tabs.activeTabId, gqlTab.id)

  // Hydrate debug state for all 5 protocols
  for (let i = 0; i < reqs.length; i += 1) {
    const tab = tabs.openRequestTab('ws-1', reqs[i])
    const state = debug.hydrateFromSavedRequest(tab.id, reqs[i])
    assert.equal(state.protocol, reqs[i].protocol)
    assert.equal(state.url, reqs[i].url)
    if (reqs[i].protocol === 'http') {
      assert.equal(state.method, 'POST')
      assert.equal(state.bodyMode, 'json')
      assert.equal(state.bodyText, '{"item":"book"}')
      assert.equal(state.headers[0]?.key, 'Content-Type')
      assert.equal(state.params[0]?.key, 'dryRun')
    } else if (reqs[i].protocol === 'graphql') {
      assert.equal(state.graphqlQuery, 'query Orders { orders { id } }')
      assert.equal(state.graphqlVariables, '{"limit":5}')
      assert.equal(state.graphqlOperationName, 'Orders')
    } else if (reqs[i].protocol === 'sse') {
      assert.equal(state.headers[0]?.key, 'Accept')
      assert.equal(state.activeResponseTab, 'stream')
    } else if (reqs[i].protocol === 'websocket') {
      assert.equal(state.wsSendText, '{"ping":1}')
      assert.equal(state.wsFrameType, 'text')
      assert.equal(state.activeResponseTab, 'stream')
    } else if (reqs[i].protocol === 'grpc') {
      assert.equal(state.grpcService, 'orders.OrderService')
      assert.equal(state.grpcMethod, 'GetOrder')
      assert.equal(state.grpcCallType, 'unary')
      assert.equal(state.grpcMessageJson, '{"orderId":"42"}')
      assert.equal(state.grpcMetadata[0]?.key, 'x-tenant')
    }
  }

  // Round-trip buildSavedRequestFromDebugState preserves base without mutating it
  const httpState = debug.hydrateFromSavedRequest(httpTab.id, reqs[0])
  httpState.url = 'https://api.example.com/orders/updated'
  httpState.bodyText = '{"item":"notebook"}'
  const built = buildSavedRequestFromDebugState(reqs[0], httpState, reqs[0].assertions)
  assert.equal(built.url, 'https://api.example.com/orders/updated?dryRun=true')
  assert.equal(built.body_text, '{"item":"notebook"}')
  assert.equal(reqs[0].url, 'https://api.example.com/orders/create')

  // syncTabFromRequest updates tab title & metadata
  const renamedHttp = { ...reqs[0], name: 'Renamed Order Call', method: 'PUT' }
  tabs.syncTabFromRequest(reqs[0].id, renamedHttp, 'ws-1')
  assert.equal(tabs.tabs.find((t) => t.id === httpTab.id)?.title, 'Renamed Order Call')
  assert.equal(tabs.tabs.find((t) => t.id === httpTab.id)?.method, 'PUT')

  // reconcileWorkspaceRequests closes removed requests and reports synced survivors
  const survivors = [renamedHttp, reqs[1]]
  const reconciled = tabs.reconcileWorkspaceRequests('ws-1', survivors)
  assert.equal(reconciled.closedTabIds.length, 3)
  assert.equal(reconciled.syncedTabs.length, 2)
  assert.equal(tabs.tabs.length, 2)
})

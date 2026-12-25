import assert from 'node:assert/strict'
import test from 'node:test'
import { createPinia, setActivePinia } from 'pinia'

import enUS from '../src/i18n/en-US.ts'
import zhCN from '../src/i18n/zh-CN.ts'
import { HostClient, createBrowserDemoTransport } from '../src/services/hostClient.ts'
import { useCaptureStore } from '../src/stores/capture.ts'
import type { CaptureEntryDetail, CaptureEntrySummary } from '../src/types/host.ts'
import {
  CAPTURE_REDACTED_PLACEHOLDER,
  applyQueryRowsToUrl,
  buildCaptureCurl,
  buildCaptureFullUrl,
  buildDebugRequestFromCaptureDetail,
  buildDomainTree,
  buildEndpointBreakpointPattern,
  computeCaptureBodyDiff,
  computeVirtualWindow,
  createDefaultCaptureFilter,
  filterCaptureEntries,
  findEndpointBreakpointRule,
  formatBytesCompact,
  formatHexDump,
  headersRecordToRows,
  isFormUrlEncodedContentType,
  parseFormUrlEncodedRows,
  parsePendingUrlParts,
  parseUrlQueryRows,
  redactCaptureHeaders,
  rowsToHeadersRecord,
  serializeFormUrlEncodedRows,
} from '../src/utils/captureHelpers.ts'

function makeSummary(overrides: Partial<CaptureEntrySummary> = {}): CaptureEntrySummary {
  return {
    id: 'entry-1',
    seq_no: 1,
    scheme: 'https',
    host: 'api.example.com',
    port: 443,
    method: 'POST',
    path: '/orders',
    query_string: 'v=alpha',
    status_code: 200,
    content_type: 'application/json',
    resource_type: 'json',
    tls_state: 'mitm_decrypted',
    is_replay: false,
    intercepted_phase: null,
    error_code: null,
    request_size: 18,
    response_size: 24,
    duration_ms: 42,
    started_at_ms: 1760000000000,
    req_truncated: false,
    resp_truncated: false,
    is_binary: false,
    ...overrides,
  }
}

function makeDetail(overrides: Partial<CaptureEntryDetail> = {}): CaptureEntryDetail {
  const summary = overrides.summary ?? makeSummary()
  return {
    summary,
    reason: 'OK',
    protocol: 'HTTP/1.1',
    client_addr: '127.0.0.1:50000',
    remote_ip: '203.0.113.8',
    upstream_proxy_used: null,
    timing: {
      dns_ms: 2,
      tcp_ms: 8,
      tls_ms: 15,
      ttfb_ms: 12,
      download_ms: 5,
      total_ms: 42,
    },
    request_headers: {
      Authorization: 'Bearer secret-token',
      'Content-Type': 'application/json',
      Host: 'api.example.com',
    },
    response_headers: {
      'Set-Cookie': 'sid=private',
      'Content-Type': 'application/json',
    },
    request_body_preview: '{"sku":"SM-1"}',
    response_body_preview: '{"ok":true}',
    request_body_is_base64: false,
    response_body_is_base64: false,
    error_message: null,
    ...overrides,
  }
}

function flattenLeafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = []
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...flattenLeafKeys(v as Record<string, unknown>, full))
    } else {
      out.push(full)
    }
  }
  return out.sort()
}

test('captureHelpers filter, domain tree, redaction, curl, hex, diff and virtual window', () => {
  const items = [
    makeSummary({ id: '1', seq_no: 1, host: 'api.example.com', path: '/orders', status_code: 200 }),
    makeSummary({
      id: '2',
      seq_no: 2,
      host: 'api.example.com',
      path: '/orders/fail',
      query_string: '',
      status_code: 500,
      is_replay: true,
    }),
    makeSummary({
      id: '3',
      seq_no: 3,
      scheme: 'http',
      host: 'cdn.other.test',
      port: 8080,
      method: 'GET',
      path: '/app.js',
      query_string: '',
      resource_type: 'js',
      tls_state: 'plain_http',
      intercepted_phase: 'request',
    }),
  ]

  assert.equal(buildCaptureFullUrl(items[2]), 'http://cdn.other.test:8080/app.js')

  const f1 = createDefaultCaptureFilter()
  f1.statusGroups = ['5xx']
  f1.onlyReplayed = true
  assert.deepEqual(
    filterCaptureEntries(items, f1).map((i) => i.id),
    ['2'],
  )

  const f2 = createDefaultCaptureFilter()
  f2.keyword = 'fail$'
  f2.isRegex = true
  assert.deepEqual(
    filterCaptureEntries(items, f2).map((i) => i.id),
    ['2'],
  )

  const tree = buildDomainTree(items)
  assert.equal(tree.length, 2)
  assert.equal(tree[0].host, 'api.example.com')
  assert.equal(tree[0].count, 2)
  assert.equal(tree[0].errorCount, 1)

  const detail = makeDetail()
  const redacted = redactCaptureHeaders(detail.request_headers)
  assert.equal(redacted.Authorization, CAPTURE_REDACTED_PLACEHOLDER)
  assert.equal(redacted['Content-Type'], 'application/json')

  const curl = buildCaptureCurl(detail, true)
  assert.ok(curl.includes('<REDACTED>'))
  assert.ok(!curl.includes('secret-token'))

  const rawCurl = buildCaptureCurl(detail, false)
  assert.ok(rawCurl.includes('secret-token'))

  assert.equal(formatBytesCompact(42), '42 B')
  assert.equal(formatBytesCompact(2048), '2.0 KB')
  const hex = formatHexDump('ABC', false)
  assert.ok(hex.includes('41 42 43'))
  assert.ok(hex.includes('|ABC|'))

  const diff = computeCaptureBodyDiff('{"a":1}\n{"b":2}', '{"a":1}\n{"b":3}')
  assert.equal(diff.some((d) => d.kind === 'removed' && d.text.includes('2')), true)
  assert.equal(diff.some((d) => d.kind === 'added' && d.text.includes('3')), true)

  const win = computeVirtualWindow(2000, 280, 560, 28, 8)
  assert.equal(win.totalHeight, 56000)
  assert.equal(win.startIndex, 2)
  assert.equal(win.endIndex, 38)
  assert.equal(win.offsetTop, 56)

  const draft = buildDebugRequestFromCaptureDetail(detail)
  assert.equal(draft.method, 'POST')
  assert.equal(draft.protocol, 'http')
  assert.equal(draft.body, '{"sku":"SM-1"}')
  assert.ok(draft.headers.some((h) => h.key === 'Authorization'))
})

test('useCaptureStore batches entries, trims memory window, and syncs demo transport', async () => {
  setActivePinia(createPinia())
  const client = new HostClient(createBrowserDemoTransport())
  const store = useCaptureStore()
  store.setClient(client)
  await store.hydrate()
  assert.equal(store.status.running, false)
  assert.equal(store.settings.port, 8888)

  await store.toggleProxy()
  assert.equal(store.status.running, true)

  await store.quickUpdatePort(9888)
  assert.equal(store.settings.port, 9888)
  assert.equal(store.status.port, 9888)

  store.settings = { ...store.settings, memory_window_limit: 120 }
  const batch: CaptureEntrySummary[] = []
  for (let i = 1; i <= 150; i += 1) {
    batch.push(makeSummary({ id: `b-${i}`, seq_no: i }))
  }
  store.enqueueEntryBatch(batch)
  store.flushBatchQueue()
  assert.equal(store.entries.length, 120)
  assert.equal(store.entries[0].id, 'b-150')

  await store.clearEntries()
  assert.equal(store.entries.length, 0)
  await store.toggleProxy()
  assert.equal(store.status.running, false)
})

test('capture i18n keys match symmetrically between zh-CN and en-US', () => {
  const zhKeys = flattenLeafKeys(zhCN.capture as unknown as Record<string, unknown>)
  const enKeys = flattenLeafKeys(enUS.capture as unknown as Record<string, unknown>)
  assert.deepEqual(zhKeys, enKeys)
  assert.ok(zhKeys.length >= 120)
})

test('captureHelpers KV editors and endpoint breakpoint matching helpers', () => {
  const rawUrl = 'https://api.example.com/order?id=1&tag=a&tag=b#top'
  const qRows = parseUrlQueryRows(rawUrl)
  assert.equal(qRows.length, 3)
  qRows[0].value = '99'
  qRows[1].enabled = false
  assert.equal(
    applyQueryRowsToUrl(rawUrl, qRows),
    'https://api.example.com/order?id=99&tag=b#top',
  )

  assert.equal(
    isFormUrlEncodedContentType({ 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' }),
    true,
  )
  assert.equal(isFormUrlEncodedContentType({ 'content-type': 'application/json' }), false)

  const formRows = parseFormUrlEncodedRows('user=alice&role=admin')
  formRows[1].value = 'guest'
  assert.equal(serializeFormUrlEncodedRows(formRows), 'user=alice&role=guest')

  const hRows = headersRecordToRows({ 'X-A': '1', 'X-B': '2' })
  hRows[0].enabled = false
  hRows.push({ id: 'h-new', key: 'X-C', value: '3', enabled: true })
  assert.deepEqual(rowsToHeadersRecord(hRows), { 'X-B': '2', 'X-C': '3' })

  const sample = makeSummary({ scheme: 'https', host: 'api.example.com', port: 443, path: '/orders', method: 'POST' })
  assert.equal(buildEndpointBreakpointPattern(sample), 'https://api.example.com/orders*')
  assert.equal(
    findEndpointBreakpointRule(
      [
        {
          id: 'ep-1',
          name: 'POST orders',
          enabled: true,
          url_pattern: 'https://api.example.com/orders*',
          is_regex: false,
          methods: ['POST'],
          break_request: true,
          break_response: false,
          status_filter: null,
          sort_order: 1,
        },
      ],
      sample,
    )?.id,
    'ep-1',
  )

  assert.deepEqual(parsePendingUrlParts('https://api.example.com:8443/pay?id=7'), {
    scheme: 'https',
    host: 'api.example.com:8443',
    pathWithQuery: '/pay?id=7',
  })
})

test('useCaptureStore supports independent send/receive toggles, scope switching, and one-click endpoint intercept', async () => {
  setActivePinia(createPinia())
  const client = new HostClient(createBrowserDemoTransport())
  const store = useCaptureStore()
  store.setClient(client)
  await store.hydrate()

  assert.equal(store.status.breakpoint_scope, 'all')
  assert.equal(store.status.intercept_request_enabled, false)
  assert.equal(store.status.intercept_response_enabled, false)

  await store.toggleInterceptRequest()
  assert.equal(store.status.intercept_request_enabled, true)
  assert.equal(store.status.intercept_response_enabled, false)
  assert.equal(store.status.breakpoints_enabled, true)

  await store.toggleInterceptResponse()
  assert.equal(store.status.intercept_response_enabled, true)

  await store.setBreakpointScope('rules_only')
  assert.equal(store.status.breakpoint_scope, 'rules_only')
  assert.equal(store.settings.breakpoint_scope, 'rules_only')

  const ep = makeSummary({ scheme: 'https', host: 'api.example.com', port: 443, path: '/cart', method: 'POST' })
  const r1 = await store.toggleEndpointIntercept(ep, 'request')
  assert.equal(r1, 'added_req')
  assert.equal(store.breakpoints.length, 1)
  assert.equal(store.breakpoints[0].break_request, true)
  assert.equal(store.breakpoints[0].break_response, false)

  const r2 = await store.toggleEndpointIntercept(ep, 'response')
  assert.equal(r2, 'updated')
  assert.equal(store.breakpoints[0].break_request, true)
  assert.equal(store.breakpoints[0].break_response, true)

  const r3 = await store.toggleEndpointIntercept(ep, 'both')
  assert.equal(r3, 'removed')
  assert.equal(store.breakpoints.length, 0)
})

test('clearEntries resets filter and pending batch queue; deleteEntriesByHost clears matching hostFocus and selection', async () => {
  setActivePinia(createPinia())
  const client = new HostClient(createBrowserDemoTransport())
  const store = useCaptureStore()
  store.setClient(client)
  await store.hydrate()

  store.enqueueEntryBatch([
    makeSummary({ id: 'h-1', seq_no: 1, host: 'api.example.com' }),
    makeSummary({ id: 'h-2', seq_no: 2, host: 'other.example.com' }),
  ])
  store.flushBatchQueue()

  store.filter = {
    keyword: 'foo',
    isRegex: true,
    protocols: ['https'],
    resourceTypes: ['json'],
    methods: ['POST'],
    statusGroups: ['2xx'],
    hostFocus: 'optimizationguide-pa.googleapis.com',
    onlyReplayed: true,
    onlyIntercepted: true,
  }
  // Enqueue an unflushed batch to verify clearEntries cancels/drops it cleanly.
  store.enqueueEntryBatch([makeSummary({ id: 'h-pending', seq_no: 3, host: 'pending.example.com' })])
  await store.clearEntries()
  assert.deepEqual(store.filter, createDefaultCaptureFilter())
  assert.equal(store.entries.length, 0)

  store.enqueueEntryBatch([
    makeSummary({ id: 'd-1', seq_no: 1, host: 'api.example.com' }),
    makeSummary({ id: 'd-2', seq_no: 2, host: 'other.example.com' }),
  ])
  store.flushBatchQueue()
  store.selectedEntryId = 'd-1'
  store.selectedDetail = makeDetail({ summary: makeSummary({ id: 'd-1', seq_no: 1, host: 'api.example.com' }) })
  store.filter = { ...createDefaultCaptureFilter(), hostFocus: 'API.EXAMPLE.COM' }

  await store.deleteEntriesByHost('api.example.com')
  assert.equal(store.filter.hostFocus, null)
  assert.equal(store.selectedEntryId, null)
  assert.equal(store.selectedDetail, null)
  assert.deepEqual(
    store.entries.map((e) => e.id),
    ['d-2'],
  )

  store.filter = { ...createDefaultCaptureFilter(), hostFocus: 'other.example.com' }
  await store.deleteEntriesByHost('api.example.com')
  assert.equal(store.filter.hostFocus, 'other.example.com')

  store.unsubscribeEvents()
})

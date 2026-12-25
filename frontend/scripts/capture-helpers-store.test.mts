import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createPinia, setActivePinia } from 'pinia'

import enUS from '../src/i18n/en-US.ts'
import zhCN from '../src/i18n/zh-CN.ts'
import { HostClient, createBrowserDemoTransport } from '../src/services/hostClient.ts'
import { useCaptureStore } from '../src/stores/capture.ts'
import type { CaptureEntryDetail, CaptureEntrySummary } from '../src/types/host.ts'
import {
  CAPTURE_REDACTED_PLACEHOLDER,
  UNKNOWN_CAPTURE_APP_KEY,
  applyQueryRowsToUrl,
  buildAppTree,
  buildCaptureCurl,
  buildCaptureFullUrl,
  buildCaptureTimingSegments,
  buildDebugRequestFromCaptureDetail,
  buildDomainTree,
  buildEndpointBreakpointPattern,
  canonicalizeCaptureResourceType,
  classifyCaptureResourceType,
  clearAllCaptureFacets,
  clearCaptureFacetCategory,
  computeCaptureBodyDiff,
  computeFacetPopoverPosition,
  computeVirtualWindow,
  countActiveCaptureFacets,
  createDefaultCaptureFilter,
  filterCaptureEntries,
  findEndpointBreakpointRule,
  formatBytesCompact,
  formatCaptureResourceTypeLabel,
  formatCaptureResourceTypeTooltip,
  formatCaptureUndoLabel,
  formatHexDump,
  headersRecordToRows,
  isFormUrlEncodedContentType,
  normalizeCaptureHostKey,
  parseFormUrlEncodedRows,
  parsePendingUrlParts,
  parseUrlQueryRows,
  redactCaptureHeaders,
  resolveAppIconCategory,
  resolveEntryColorMark,
  rowsToHeadersRecord,
  serializeFormUrlEncodedRows,
  toggleCaptureFacetValue,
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

test('buildDomainTree merges entries by normalized host across schemes, ports, and casing', () => {
  const items = [
    makeSummary({
      id: 'dup-1',
      seq_no: 1,
      scheme: 'https',
      host: 'update.googleapis.com',
      port: 443,
      status_code: 200,
    }),
    makeSummary({
      id: 'dup-2',
      seq_no: 2,
      scheme: 'https',
      host: 'update.googleapis.com',
      port: 443,
      status_code: 500,
    }),
    makeSummary({
      id: 'dup-3',
      seq_no: 3,
      scheme: 'http',
      host: 'update.googleapis.com',
      port: 80,
      status_code: 200,
      intercepted_phase: 'request',
    }),
    makeSummary({
      id: 'dup-4',
      seq_no: 4,
      scheme: 'https',
      host: ' Update.GoogleAPIs.com ',
      port: 8443,
      status_code: 200,
    }),
    makeSummary({
      id: 'v6-1',
      seq_no: 5,
      scheme: 'http',
      host: '::1',
      port: 8080,
      status_code: 200,
    }),
  ]

  const tree = buildDomainTree(items)
  assert.equal(tree.length, 2)
  assert.equal(tree[0].key, 'update.googleapis.com')
  assert.equal(tree[0].host, 'update.googleapis.com')
  assert.equal(tree[0].count, 4)
  assert.equal(tree[0].errorCount, 1)
  assert.equal(tree[0].interceptCount, 1)
  assert.deepEqual(tree[0].origins, [
    'http://update.googleapis.com',
    'https://update.googleapis.com',
    'https://update.googleapis.com:8443',
  ])
  assert.equal(tree[1].key, '::1')
  assert.equal(tree[1].host, '::1')
  assert.deepEqual(tree[1].origins, ['http://[::1]:8080'])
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
    colors: ['red'],
    onlyMarked: false,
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

test('resolveEntryColorMark and filterCaptureEntries honor row override over host mark and color filters', () => {
  const items = [
    makeSummary({ id: 'c-1', seq_no: 1, host: 'API.Example.COM', method: 'GET' }),
    makeSummary({ id: 'c-2', seq_no: 2, host: 'api.example.com', method: 'POST' }),
    makeSummary({ id: 'c-3', seq_no: 3, host: 'cdn.other.test', method: 'GET' }),
    makeSummary({ id: 'c-4', seq_no: 4, host: 'plain.test', method: 'GET' }),
  ]

  assert.equal(normalizeCaptureHostKey('  API.Example.COM '), 'api.example.com')

  const colors = {
    hostColors: { 'api.example.com': 'red' as const },
    entryColors: { 'c-2': 'blue' as const, 'c-3': 'green' as const },
  }

  assert.equal(resolveEntryColorMark(items[0], colors), 'red')
  assert.equal(resolveEntryColorMark(items[1], colors), 'blue')
  assert.equal(resolveEntryColorMark(items[2], colors), 'green')
  assert.equal(resolveEntryColorMark(items[3], colors), null)
  assert.equal(resolveEntryColorMark(items[0]), null)

  // Backward compatibility when colors argument is omitted.
  assert.equal(filterCaptureEntries(items, createDefaultCaptureFilter()).length, 4)

  const fSingle = createDefaultCaptureFilter()
  fSingle.colors = ['red']
  assert.deepEqual(
    filterCaptureEntries(items, fSingle, colors).map((i) => i.id),
    ['c-1'],
  )

  const fMulti = createDefaultCaptureFilter()
  fMulti.colors = ['blue', 'green']
  assert.deepEqual(
    filterCaptureEntries(items, fMulti, colors).map((i) => i.id),
    ['c-2', 'c-3'],
  )

  const fCombined = createDefaultCaptureFilter()
  fCombined.colors = ['red', 'blue']
  fCombined.methods = ['POST']
  assert.deepEqual(
    filterCaptureEntries(items, fCombined, colors).map((i) => i.id),
    ['c-2'],
  )

  const fMarked = createDefaultCaptureFilter()
  fMarked.onlyMarked = true
  assert.deepEqual(
    filterCaptureEntries(items, fMarked, colors).map((i) => i.id),
    ['c-1', 'c-2', 'c-3'],
  )
})

test('useCaptureStore manages session color marks, inheritance, filters, pruning, and cleanup', async () => {
  setActivePinia(createPinia())
  const client = new HostClient(createBrowserDemoTransport())
  const store = useCaptureStore()
  store.setClient(client)
  await store.hydrate()

  store.enqueueEntryBatch([
    makeSummary({ id: 'm-1', seq_no: 1, host: 'api.example.com' }),
    makeSummary({ id: 'm-2', seq_no: 2, host: 'API.Example.com' }),
    makeSummary({ id: 'm-3', seq_no: 3, host: 'other.test' }),
  ])
  store.flushBatchQueue()

  // Ignore empty host / entryId.
  store.setHostColor('   ', 'red')
  store.setEntryColor('', 'blue')
  assert.deepEqual(store.hostColors, {})
  assert.deepEqual(store.entryColors, {})

  // Host color applies to existing and newly arriving matching hosts.
  store.setHostColor('API.EXAMPLE.COM', 'amber')
  assert.equal(store.getHostColor('api.example.com'), 'amber')
  assert.equal(store.getEffectiveEntryColor({ id: 'm-1', host: 'api.example.com' }), 'amber')
  assert.equal(store.getEffectiveEntryColor({ id: 'm-2', host: 'API.Example.com' }), 'amber')

  store.enqueueEntryBatch([makeSummary({ id: 'm-4', seq_no: 4, host: 'api.example.com' })])
  store.flushBatchQueue()
  assert.equal(store.getEffectiveEntryColor({ id: 'm-4', host: 'api.example.com' }), 'amber')

  // Row override supersedes host mark and falls back when cleared.
  store.setEntryColor('m-2', 'purple')
  assert.equal(store.getEntryOwnColor('m-2'), 'purple')
  assert.equal(store.getEffectiveEntryColor({ id: 'm-2', host: 'API.Example.com' }), 'purple')

  // Clearing host color preserves row override.
  store.setHostColor('api.example.com', null)
  assert.equal(store.getHostColor('api.example.com'), null)
  assert.equal(store.getEffectiveEntryColor({ id: 'm-1', host: 'api.example.com' }), null)
  assert.equal(store.getEffectiveEntryColor({ id: 'm-2', host: 'API.Example.com' }), 'purple')

  // Re-marking host then clearing row falls back to host mark.
  store.setHostColor('api.example.com', 'green')
  store.setEntryColor('m-2', null)
  assert.equal(store.getEntryOwnColor('m-2'), null)
  assert.equal(store.getEffectiveEntryColor({ id: 'm-2', host: 'API.Example.com' }), 'green')

  // Filter toggles behave cleanly and mutually exclude onlyMarked vs explicit colors.
  store.setEntryColor('m-3', 'red')
  store.toggleFilterColor('red')
  assert.deepEqual(store.filteredEntries.map((e) => e.id), ['m-3'])

  store.toggleOnlyMarkedFilter()
  assert.equal(store.filter.onlyMarked, true)
  assert.deepEqual(store.filter.colors, [])
  assert.equal(store.filteredEntries.length, 4)

  store.toggleFilterColor('green')
  assert.equal(store.filter.onlyMarked, false)
  assert.deepEqual(store.filter.colors, ['green'])
  assert.deepEqual(store.filteredEntries.map((e) => e.id).sort(), ['m-1', 'm-2', 'm-4'])

  store.resetFilter()
  assert.deepEqual(store.filter.colors, [])
  assert.equal(store.filter.onlyMarked, false)

  // deleteEntries cleans deleted entry marks.
  await store.deleteEntries(['m-3'])
  assert.equal(store.getEntryOwnColor('m-3'), null)

  // deleteEntriesByHost cleans host color and all entry marks under that host.
  store.setEntryColor('m-1', 'blue')
  await store.deleteEntriesByHost('API.EXAMPLE.COM')
  assert.equal(store.getHostColor('api.example.com'), null)
  assert.equal(store.getEntryOwnColor('m-1'), null)

  // Window pruning removes evicted entry colors.
  store.settings = { ...store.settings, memory_window_limit: 2 }
  store.enqueueEntryBatch([
    makeSummary({ id: 'p-1', seq_no: 10, host: 'keep.test' }),
    makeSummary({ id: 'p-2', seq_no: 11, host: 'keep.test' }),
  ])
  store.flushBatchQueue()
  store.setEntryColor('p-1', 'cyan')
  store.setEntryColor('p-2', 'blue')
  store.enqueueEntryBatch([makeSummary({ id: 'p-3', seq_no: 12, host: 'keep.test' })])
  store.flushBatchQueue()
  assert.equal(store.entries.length, 2)
  assert.equal(store.getEntryOwnColor('p-1'), null)
  assert.equal(store.getEntryOwnColor('p-2'), 'blue')

  // clearEntries clears both maps and resets filter.
  store.setHostColor('keep.test', 'red')
  store.toggleFilterColor('blue')
  await store.clearEntries()
  assert.deepEqual(store.hostColors, {})
  assert.deepEqual(store.entryColors, {})
  assert.deepEqual(store.filter, createDefaultCaptureFilter())

  // clearAllColorMarks helper + reactive count/hasAnyColorMarks.
  assert.equal(store.colorMarkCount, 0)
  assert.equal(store.hasAnyColorMarks, false)
  assert.equal(store.clearAllColorMarks(), 0)
  store.setHostColor('a.test', 'red')
  assert.equal(store.colorMarkCount, 1)
  assert.equal(store.hasAnyColorMarks, true)
  store.setEntryColor('x-1', 'blue')
  assert.equal(store.colorMarkCount, 2)
  assert.equal(store.hasAnyColorMarks, true)
  store.toggleOnlyMarkedFilter()
  assert.equal(store.clearAllColorMarks(), 2)
  assert.deepEqual(store.hostColors, {})
  assert.deepEqual(store.entryColors, {})
  assert.equal(store.colorMarkCount, 0)
  assert.equal(store.hasAnyColorMarks, false)
  assert.equal(store.filter.onlyMarked, false)

  store.unsubscribeEvents()
})

test('computeVirtualWindow clamps out-of-range scrollTop when list shrinks', () => {
  const clamped = computeVirtualWindow(5, 1200, 420, 28, 8)
  assert.equal(clamped.startIndex, 0)
  assert.equal(clamped.endIndex, 5)
  assert.equal(clamped.offsetTop, 0)
  assert.equal(clamped.totalHeight, 140)
})

test('useCaptureStore supports undo/redo for clear, delete, and deleteByHost while preserving new entries and UI state', async () => {
  setActivePinia(createPinia())
  const client = new HostClient(createBrowserDemoTransport())
  const store = useCaptureStore()
  store.setClient(client)
  await store.hydrate()
  await store.subscribeEvents()

  const makeHar = (urls: string[]) =>
    JSON.stringify({
      log: {
        version: '1.2',
        entries: urls.map((url) => ({
          startedDateTime: new Date().toISOString(),
          time: 12,
          request: { method: 'GET', url, httpVersion: 'HTTP/1.1', headers: [] },
          response: {
            status: 200,
            statusText: 'OK',
            headers: [],
            content: { mimeType: 'application/json', text: '{"ok":true}' },
          },
        })),
      },
    })

  // Mix marked (host + entry) and unmarked entries.
  const imported = await store.importHar(
    makeHar([
      'https://a.example.com/1',
      'https://b.example.com/2',
      'https://unmarked.example.com/3',
    ]),
  )
  assert.ok(imported && imported.length === 3)
  const first = imported.find((e) => e.host === 'a.example.com')!
  const second = imported.find((e) => e.host === 'b.example.com')!
  const unmarked = imported.find((e) => e.host === 'unmarked.example.com')!
  store.setHostColor('a.example.com', 'blue')
  store.setEntryColor(second.id, 'green')
  store.selectedEntryId = first.id
  // Narrow filter to onlyMarked before clearing.
  store.filter = {
    ...createDefaultCaptureFilter(),
    hostFocus: 'a.example.com',
    onlyMarked: true,
  }

  // Clear all -> empty clear ignored -> undo resets filter to show BOTH marked & unmarked entries.
  const clearedCount = await store.clearEntries()
  assert.equal(clearedCount, 3)
  assert.equal(store.entries.length, 0)
  assert.equal(store.canUndo, true)
  assert.equal(store.canRedo, false)
  assert.equal(store.nextUndo?.action_kind, 'clear_all')
  assert.equal(store.nextUndo?.affected_count, 3)
  const clearStepId = store.nextUndo?.step_id
  assert.ok(clearStepId && clearStepId > 0)
  assert.deepEqual(store.filter, createDefaultCaptureFilter())

  const emptyCleared = await store.clearEntries()
  assert.equal(emptyCleared, 0)
  assert.equal(store.canUndo, true)
  assert.equal(store.nextUndo?.affected_count, 3)
  assert.equal(store.nextUndo?.step_id, clearStepId)

  // New entry arriving after clear starts back at seq_no 1 and gets a color mark before undo; in-flight queued entry must survive undo.
  const newer = await store.importHar(makeHar(['https://c.example.com/new']))
  assert.ok(newer && newer.length === 1)
  assert.equal(newer[0].seq_no, 1)
  store.setHostColor('c.example.com', 'red')
  store.setEntryColor(newer[0].id, 'amber')
  const inFlightEntry = makeSummary({ id: 'inflight-99', seq_no: 999, host: 'live.example.com' })
  store.enqueueEntryBatch([inFlightEntry])

  // Unified timeline: undo reverts post-clear color edits first, then reverts clear_all.
  const undoNewEntryColor = await store.undoEntries()
  assert.equal(undoNewEntryColor?.action_kind, 'mark_entry_color')
  assert.equal(store.getEntryOwnColor(newer[0].id), null)
  const undoNewHostColor = await store.undoEntries()
  assert.equal(undoNewHostColor?.action_kind, 'mark_host_color')
  assert.equal(store.getHostColor('c.example.com'), null)

  const undone = await store.undoEntries()
  assert.ok(undone?.performed)
  assert.equal(undone.step_id, clearStepId)
  // 3 restored + 1 newer + 1 in-flight = 5; filter is reset so BOTH marked and unmarked are visible.
  assert.equal(store.entries.length, 5)
  const seqs = store.entries.map((e) => e.seq_no)
  assert.equal(new Set(seqs).size, seqs.length)
  assert.ok(seqs.every((s, idx) => idx === 0 || seqs[idx - 1] > s))
  const shiftedNewer = store.entries.find((e) => e.id === newer[0].id)
  assert.ok(shiftedNewer && shiftedNewer.seq_no > Math.max(first.seq_no, second.seq_no, unmarked.seq_no))
  assert.deepEqual(store.filter, createDefaultCaptureFilter())
  assert.equal(store.filteredEntries.length, 5)
  // Original color marks are restored while undone post-clear marks stay reverted.
  assert.equal(store.getHostColor('a.example.com'), 'blue')
  assert.equal(store.getEntryOwnColor(second.id), 'green')
  assert.equal(store.getEffectiveEntryColor(unmarked), null)
  assert.equal(store.getHostColor('c.example.com'), null)
  assert.equal(store.getEntryOwnColor(newer[0].id), null)
  assert.equal(store.selectedEntryId, first.id)
  assert.equal(store.canRedo, true)

  // Re-applying onlyMarked accurately shows the 2 currently marked rows (first, second).
  store.toggleOnlyMarkedFilter()
  assert.deepEqual(
    store.filteredEntries.map((e) => e.id).sort(),
    [first.id, second.id].sort(),
  )
  store.resetFilter()

  // Redo clear removes only the 3 originally cleared rows; subsequent redos replay post-clear color marks.
  const redone = await store.redoEntries()
  assert.ok(redone?.performed)
  assert.equal(redone.step_id, clearStepId)
  assert.deepEqual(
    store.entries.map((e) => e.id),
    [newer[0].id],
  )
  assert.equal(store.getHostColor('a.example.com'), null)
  assert.equal(store.getEntryOwnColor(second.id), null)
  assert.equal(store.canUndo, true)
  assert.equal(store.canRedo, true)
  assert.equal((await store.redoEntries())?.action_kind, 'mark_host_color')
  assert.equal((await store.redoEntries())?.action_kind, 'mark_entry_color')
  assert.equal(store.getHostColor('c.example.com'), 'red')
  assert.equal(store.getEntryOwnColor(newer[0].id), 'amber')
  assert.equal(store.canRedo, false)

  // Undo back across the 2 color marks and clear_all: step_id lookup restores original marks cleanly.
  assert.equal((await store.undoEntries())?.action_kind, 'mark_entry_color')
  assert.equal((await store.undoEntries())?.action_kind, 'mark_host_color')
  const undoneAgain = await store.undoEntries()
  assert.ok(undoneAgain?.performed)
  assert.equal(undoneAgain.step_id, clearStepId)
  assert.equal(store.entries.length, 4)
  assert.equal(store.filteredEntries.length, 4)
  assert.equal(store.getHostColor('a.example.com'), 'blue')
  assert.equal(store.getEntryOwnColor(second.id), 'green')

  // Multi-step deleteEntries and deleteEntriesByHost undo/redo.
  store.setEntryColor(newer[0].id, 'amber')
  assert.equal(await store.deleteEntries([newer[0].id]), 1)
  assert.equal(await store.deleteEntriesByHost('a.example.com'), 1)
  assert.equal(store.entries.length, 2)

  const undoHost = await store.undoEntries()
  assert.equal(undoHost?.action_kind, 'delete_by_host')
  assert.equal(undoHost?.host, 'a.example.com')
  assert.equal(store.entries.length, 3)
  assert.equal(store.getHostColor('a.example.com'), 'blue')

  const undoSingle = await store.undoEntries()
  assert.equal(undoSingle?.action_kind, 'delete_entries')
  assert.equal(store.entries.length, 4)
  assert.equal(store.getEntryOwnColor(newer[0].id), 'amber')

  // Verify symmetric undo i18n keys between zh-CN and en-US.
  assert.deepEqual(
    flattenLeafKeys(zhCN.undo as unknown as Record<string, unknown>),
    flattenLeafKeys(enUS.undo as unknown as Record<string, unknown>),
  )

  store.unsubscribeEvents()
})

test('Batch 3 helpers: zero-filter fast path, IPv6 guard, pseudo-header curl strip, LCS diff, query hash, single-method BP match', () => {
  const list = [
    makeSummary({ id: 'z1', seq_no: 1, scheme: 'https', host: '::1', port: 8443, path: '/ipv6', query_string: '' }),
    makeSummary({ id: 'z2', seq_no: 2, scheme: 'https', host: '[::1]', port: 8443, path: '/ipv6-b', query_string: '' }),
  ]
  // Zero-filter fast path returns the same array reference.
  assert.equal(filterCaptureEntries(list, createDefaultCaptureFilter()), list)
  assert.equal(buildCaptureFullUrl(list[0]), 'https://[::1]:8443/ipv6')
  assert.equal(buildCaptureFullUrl(list[1]), 'https://[::1]:8443/ipv6-b')

  // Curl strips HTTP/2 pseudo-headers and transfer-encoding, escapes non-token methods.
  const h2Detail = makeDetail({
    summary: makeSummary({ method: "GET'X", scheme: 'https', host: 'api.example.com', port: 443, path: '/h2' }),
    request_headers: {
      ':method': 'GET',
      ':path': '/h2',
      'Transfer-Encoding': 'chunked',
      'X-Ok': '1',
    },
  })
  const curl = buildCaptureCurl(h2Detail, true)
  assert.ok(!curl.includes(':method'))
  assert.ok(!curl.includes('Transfer-Encoding'))
  assert.ok(curl.includes("'GET'\\''X'"))

  // Large Base64 hex dump stays fast and bounded to maxBytes.
  const bigB64 = Buffer.alloc(64 * 1024, 0x41).toString('base64')
  const hex = formatHexDump(bigB64, true, 32)
  assert.equal(hex.split('\n').length, 2)
  assert.ok(hex.includes('|AAAAAAAAAAAAAAAA|'))

  // Real LCS diff handles multi-line insertion without misaligning subsequent identical lines.
  const lcsDiff = computeCaptureBodyDiff('a\nb\nc', 'a\nx\ny\nb\nc')
  assert.deepEqual(
    lcsDiff.map((d) => `${d.kind}:${d.text}`),
    ['same:a', 'added:x', 'added:y', 'same:b', 'same:c'],
  )

  // Query parser ignores '?' appearing after '#' fragment.
  assert.deepEqual(parseUrlQueryRows('/path#frag?not=query'), [])
  assert.equal(
    applyQueryRowsToUrl('/path', [
      { id: '1', key: '  ', value: 'skip', enabled: true },
      { id: '2', key: 'ok', value: '1', enabled: true },
    ]),
    '/path?ok=1',
  )

  // Single-method endpoint breakpoint rule lookup does not match broader all-method rules.
  const sample = makeSummary({ scheme: 'https', host: 'api.example.com', port: 443, path: '/orders', method: 'POST' })
  assert.equal(
    findEndpointBreakpointRule(
      [
        {
          id: 'all-methods',
          name: 'All',
          enabled: true,
          url_pattern: 'https://api.example.com/orders*',
          is_regex: false,
          methods: [],
          break_request: true,
          break_response: false,
          status_filter: null,
          sort_order: 1,
        },
        {
          id: 'multi-methods',
          name: 'Multi',
          enabled: true,
          url_pattern: 'https://api.example.com/orders*',
          is_regex: false,
          methods: ['GET', 'POST'],
          break_request: true,
          break_response: false,
          status_filter: null,
          sort_order: 2,
        },
      ],
      sample,
    ),
    null,
  )
})

test('Batch 3 store & demo transport: replay non-selected diff base, post-delete color precedence, window trim, hideHost clear, HAR error/order', async () => {
  setActivePinia(createPinia())
  const client = new HostClient(createBrowserDemoTransport())
  const store = useCaptureStore()
  store.setClient(client)
  await store.hydrate()

  // Invalid HAR JSON throws clean capture.har_invalid host error.
  const badRes = await store.importHar('{not-json')
  assert.equal(badRes, null)
  assert.equal(store.lastError?.code, 'capture.har_invalid')

  const imported = await store.importHar(
    JSON.stringify({
      log: {
        version: '1.2',
        entries: [
          {
            startedDateTime: new Date().toISOString(),
            time: 10,
            request: { method: 'GET', url: 'https://a.test/1', headers: [] },
            response: { status: 200, statusText: 'OK', headers: [], content: { mimeType: 'application/json', text: '{"n":1}' } },
          },
          {
            startedDateTime: new Date().toISOString(),
            time: 12,
            request: { method: 'GET', url: 'https://b.test/2', headers: [] },
            response: { status: 200, statusText: 'OK', headers: [], content: { mimeType: 'application/json', text: '{"n":2}' } },
          },
        ],
      },
    }),
  )
  assert.ok(imported && imported.length === 2)
  assert.ok(imported[0].seq_no > imported[1].seq_no)

  const [newest, older] = imported
  // Replaying non-selected entry populates compareBaseDetail from source record.
  await store.selectEntry(newest.id)
  const replayed = await store.replayEntry(older.id)
  assert.ok(replayed)
  assert.equal(store.compareBaseDetail?.summary.id, older.id)
  assert.equal(store.selectedDetail?.summary.id, replayed.summary.id)

  // Unified timeline: undoing after a post-delete color edit first reverts the color step,
  // then reverts the deletion while preserving the surviving host color.
  store.setHostColor('a.test', 'blue')
  assert.equal(await store.deleteEntries([older.id]), 1)
  store.setHostColor('a.test', 'purple')
  assert.equal(store.nextUndo?.action_kind, 'mark_host_color')
  const undoColor = await store.undoEntries()
  assert.equal(undoColor?.action_kind, 'mark_host_color')
  assert.equal(store.getHostColor('a.test'), 'blue')
  const undoDel = await store.undoEntries()
  assert.equal(undoDel?.action_kind, 'delete_entries')
  assert.equal(store.getHostColor('a.test'), 'blue')
  assert.equal(store.entries.some((e) => e.id === older.id), true)
  const redoDel = await store.redoEntries()
  assert.equal(redoDel?.action_kind, 'delete_entries')
  assert.equal(store.entries.some((e) => e.id === older.id), false)
  const redoColor = await store.redoEntries()
  assert.equal(redoColor?.action_kind, 'mark_host_color')
  assert.equal(store.getHostColor('a.test'), 'purple')

  // hideHost clears selectedEntryId when the selected row belongs to hidden host.
  await store.selectEntry(store.entries.find((e) => e.host === 'a.test')!.id)
  assert.ok(store.selectedEntryId)
  await store.hideHost('a.test')
  assert.equal(store.selectedEntryId, null)

  // Decreasing memory_window_limit immediately trims in-memory entries.
  await store.updateSettings({ ...store.settings, memory_window_limit: 100 })
  assert.ok(store.entries.length <= 100)

  store.unsubscribeEvents()
})

test('useCaptureStore supports Shift/Ctrl multi-select, batch color marks, batch delete, and undo/redo', async () => {
  setActivePinia(createPinia())
  const client = new HostClient(createBrowserDemoTransport())
  const store = useCaptureStore()
  store.setClient(client)
  await store.hydrate()
  await store.subscribeEvents()

  // Seed 5 ordered entries through HAR import so backend delete/undo/redo operate on real rows.
  const seeded = await store.importHar(
    JSON.stringify({
      log: {
        version: '1.2',
        entries: [1, 2, 3, 4, 5].map((i) => ({
          startedDateTime: new Date().toISOString(),
          time: 10 + i,
          request: { method: 'GET', url: `https://batch-${i % 2 === 0 ? 'even' : 'odd'}.test/item/${i}`, headers: [] },
          response: {
            status: 200,
            statusText: 'OK',
            headers: [],
            content: { mimeType: 'application/json', text: `{"i":${i}}` },
          },
        })),
      },
    }),
  )
  assert.ok(seeded && seeded.length === 5)
  const list = store.filteredEntries.slice(0, 5)
  assert.equal(list.length, 5)
  const [e0, e1, e2, e3, e4] = list

  // Single select sets anchor and selection set.
  await store.selectEntry(e1.id)
  assert.equal(store.selectedCount, 1)
  assert.equal(store.hasMultiSelection, false)
  assert.equal(store.selectionAnchorId, e1.id)
  assert.equal(store.isEntrySelected(e1.id), true)

  // Ctrl/Cmd toggle adds a non-adjacent row and updates anchor & focus.
  await store.toggleSelectEntry(e3.id)
  assert.deepEqual(store.visibleSelectedIds, [e1.id, e3.id])
  assert.equal(store.hasMultiSelection, true)
  assert.equal(store.selectionAnchorId, e3.id)
  assert.equal(store.selectedEntryId, e3.id)

  // Ctrl/Cmd toggle on an existing row removes it and shifts focus cleanly.
  await store.toggleSelectEntry(e3.id)
  assert.deepEqual(store.visibleSelectedIds, [e1.id])
  assert.equal(store.selectedEntryId, e1.id)
  assert.equal(store.selectionAnchorId, e1.id)

  // Shift range forward selects [e1..e3] while preserving anchor at e1.
  await store.selectEntryRange(e3.id, list, false)
  assert.deepEqual([...store.visibleSelectedIds].sort(), [e1.id, e2.id, e3.id].sort())
  assert.equal(store.selectionAnchorId, e1.id)
  assert.equal(store.selectedEntryId, e3.id)

  // Shift range backward from same anchor e1 shrinks/flips to [e0..e1].
  await store.selectEntryRange(e0.id, list, false)
  assert.deepEqual(store.visibleSelectedIds, [e0.id, e1.id])
  assert.equal(store.selectionAnchorId, e1.id)

  // Additive Shift+Ctrl range adds [e1..e4] onto existing selection.
  await store.selectEntryRange(e4.id, list, true)
  assert.deepEqual(store.visibleSelectedIds, [e0.id, e1.id, e2.id, e3.id, e4.id])

  // Select all filtered respects active filter; hidden selected rows are excluded from visibleSelectedIds.
  store.filter = { ...store.filter, hostFocus: 'batch-odd.test' }
  assert.equal(
    store.visibleSelectedIds.every((id) => store.filteredEntries.some((e) => e.id === id)),
    true,
  )
  assert.ok(store.visibleSelectedIds.length > 0 && store.visibleSelectedIds.length < 5)

  store.resetFilter()
  store.clearSelection()
  assert.equal(store.selectedCount, 0)
  assert.equal(store.selectedEntryId, null)
  assert.equal(store.selectionAnchorId, null)

  await store.selectAllFiltered()
  assert.equal(store.selectedCount, store.filteredEntries.length)
  assert.ok(store.selectedEntryId)

  // Batch mark & batch clear on a selected subset.
  const targetIds = [e1.id, e2.id, e3.id]
  assert.equal(store.setEntriesColor(targetIds, 'cyan'), 3)
  assert.equal(store.getEntryOwnColor(e1.id), 'cyan')
  assert.equal(store.getEntryOwnColor(e2.id), 'cyan')
  assert.equal(store.getEntryOwnColor(e3.id), 'cyan')
  assert.equal(store.getEntryOwnColor(e0.id), null)
  assert.equal(store.setEntriesColor(targetIds, null), 3)
  assert.equal(store.getEntryOwnColor(e1.id), null)
  assert.equal(store.getEntryOwnColor(e2.id), null)
  assert.equal(store.getEntryOwnColor(e3.id), null)

  // Re-mark, batch delete, then undo/redo verifies entries + marks + multi-selection restore.
  store.clearSelection()
  await store.selectEntry(e1.id)
  await store.selectEntryRange(e3.id, list, false)
  store.setEntriesColor(targetIds, 'green')
  const removed = await store.deleteEntries(store.visibleSelectedIds)
  assert.equal(removed, 3)
  assert.equal(store.selectedCount, 0)
  assert.equal(store.getEntryOwnColor(e1.id), null)
  assert.equal(store.entries.some((e) => e.id === e2.id), false)

  const undone = await store.undoEntries()
  assert.ok(undone?.performed)
  assert.equal(store.entries.some((e) => e.id === e1.id), true)
  assert.equal(store.entries.some((e) => e.id === e2.id), true)
  assert.equal(store.entries.some((e) => e.id === e3.id), true)
  assert.deepEqual([...store.visibleSelectedIds].sort(), [e1.id, e2.id, e3.id].sort())
  assert.equal(store.getEntryOwnColor(e1.id), 'green')
  assert.equal(store.getEntryOwnColor(e2.id), 'green')
  assert.equal(store.getEntryOwnColor(e3.id), 'green')

  const redone = await store.redoEntries()
  assert.ok(redone?.performed)
  assert.equal(store.selectedCount, 0)
  assert.equal(store.getEntryOwnColor(e1.id), null)
  assert.equal(store.entries.some((e) => e.id === e2.id), false)

  store.unsubscribeEvents()
})

test('useCaptureStore supports undo/redo for color marks, interleaved timeline, no-op guards, and branch invalidation', async () => {
  setActivePinia(createPinia())
  const client = new HostClient(createBrowserDemoTransport())
  const store = useCaptureStore()
  store.setClient(client)
  await store.hydrate()
  await store.subscribeEvents()

  const seeded = await store.importHar(
    JSON.stringify({
      log: {
        version: '1.2',
        entries: [1, 2, 3].map((i) => ({
          startedDateTime: new Date().toISOString(),
          time: 10 + i,
          request: { method: 'GET', url: `https://color-${i}.test/api/${i}`, headers: [] },
          response: {
            status: 200,
            statusText: 'OK',
            headers: [],
            content: { mimeType: 'application/json', text: `{"i":${i}}` },
          },
        })),
      },
    }),
  )
  assert.ok(seeded && seeded.length === 3)
  const [e0, e1, e2] = store.filteredEntries.slice(0, 3)

  // Host mark, single row mark, batch mark, clear all marks (including filter restore).
  store.setHostColor(e0.host, 'amber')
  assert.equal(store.nextUndo?.action_kind, 'mark_host_color')
  store.setEntryColor(e1.id, 'red')
  assert.equal(store.nextUndo?.action_kind, 'mark_entry_color')
  store.setEntriesColor([e1.id, e2.id], 'blue')
  assert.equal(store.nextUndo?.action_kind, 'mark_entries_color')
  assert.equal(store.nextUndo?.affected_count, 2)

  // No-op edits do not push extra undo steps.
  store.setHostColor(e0.host, 'amber')
  store.setEntryColor(e1.id, 'blue')
  store.setEntriesColor([e1.id, e2.id], 'blue')
  store.setEntryColor(e0.id, null)
  assert.equal(store.nextUndo?.action_kind, 'mark_entries_color')

  // Clear all marks captures active color filter so undo restores it cleanly.
  store.toggleFilterColor('blue')
  assert.deepEqual(store.filter.colors, ['blue'])
  assert.equal(store.clearAllColorMarks(), 3)
  assert.equal(store.nextUndo?.action_kind, 'clear_all_marks')
  assert.equal(store.colorMarkCount, 0)
  assert.deepEqual(store.filter.colors, [])

  // No-op clearAllColorMarks does not push a step or wipe redo.
  const u1 = await store.undoEntries()
  assert.equal(u1?.action_kind, 'clear_all_marks')
  assert.equal(store.colorMarkCount, 3)
  assert.deepEqual(store.filter.colors, ['blue'])
  assert.equal(store.canRedo, true)
  const r1 = await store.redoEntries()
  assert.equal(r1?.action_kind, 'clear_all_marks')
  assert.equal(store.colorMarkCount, 0)
  assert.equal(store.clearAllColorMarks(), 0)
  assert.equal(store.canUndo, true)

  // Undo clear -> batch -> single -> host; verify state at every step.
  await store.undoEntries()
  assert.equal(store.getEntryOwnColor(e1.id), 'blue')
  assert.equal(store.getEntryOwnColor(e2.id), 'blue')
  await store.undoEntries()
  assert.equal(store.getEntryOwnColor(e1.id), 'red')
  assert.equal(store.getEntryOwnColor(e2.id), null)
  await store.undoEntries()
  assert.equal(store.getEntryOwnColor(e1.id), null)
  assert.equal(store.getHostColor(e0.host), 'amber')
  await store.undoEntries()
  assert.equal(store.getHostColor(e0.host), null)

  // Interleaved backend delete + color edits + redo branch invalidation.
  assert.equal(await store.deleteEntries([e2.id]), 1)
  store.setEntryColor(e0.id, 'green')
  store.setHostColor(e1.host, 'purple')
  assert.equal((await store.undoEntries())?.action_kind, 'mark_host_color')
  assert.equal(store.getHostColor(e1.host), null)
  assert.equal((await store.undoEntries())?.action_kind, 'mark_entry_color')
  assert.equal(store.getEntryOwnColor(e0.id), null)
  assert.equal((await store.undoEntries())?.action_kind, 'delete_entries')
  assert.equal(store.entries.some((e) => e.id === e2.id), true)
  assert.equal(store.canRedo, true)

  // New color edit after backend undo invalidates stale backend redo branch.
  store.setEntryColor(e0.id, 'cyan')
  assert.equal(store.canRedo, false)
  assert.equal(store.nextRedo, null)
  const blockedRedo = await store.redoEntries()
  assert.equal(blockedRedo?.performed, false)
  assert.equal(store.entries.some((e) => e.id === e2.id), true)
  assert.equal(store.getEntryOwnColor(e0.id), 'cyan')

  // formatCaptureUndoLabel covers all 4 new color undo action kinds in zh-CN & en-US.
  const lookup = (bundle: Record<string, unknown>, key: string, params?: Record<string, string | number>) => {
    let cur: unknown = bundle
    for (const part of key.split('.')) {
      cur = (cur as Record<string, unknown>)[part]
    }
    let text = String(cur)
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replace(`{${k}}`, String(v))
      }
    }
    return text
  }
  const zhT = (k: string, p?: Record<string, string | number>) => lookup(zhCN as unknown as Record<string, unknown>, k, p)
  const enT = (k: string, p?: Record<string, string | number>) => lookup(enUS as unknown as Record<string, unknown>, k, p)
  assert.equal(formatCaptureUndoLabel({ action_kind: 'mark_host_color', affected_count: 1, host: 'api.test' }, zhT), '标记域名 api.test 颜色')
  assert.equal(formatCaptureUndoLabel({ action_kind: 'mark_entry_color', affected_count: 1, host: null }, enT), 'Mark row color')
  assert.equal(formatCaptureUndoLabel({ action_kind: 'mark_entries_color', affected_count: 4, host: null }, zhT), '批量标记颜色（4 条）')
  assert.equal(formatCaptureUndoLabel({ action_kind: 'clear_all_marks', affected_count: 6, host: null }, enT), 'Clear all color marks (6)')

  store.unsubscribeEvents()
})

test('useCaptureStore supports Shift/Ctrl multi-host focus, batch host color undo, hideHosts, and deleteEntriesByHosts', async () => {
  setActivePinia(createPinia())
  const client = new HostClient(createBrowserDemoTransport())
  const store = useCaptureStore()
  store.setClient(client)
  await store.hydrate()
  await store.subscribeEvents()

  const hosts = ['h1.test', 'h2.test', 'h3.test', 'h4.test']
  const seeded = await store.importHar(
    JSON.stringify({
      log: {
        version: '1.2',
        entries: hosts.map((host, i) => ({
          startedDateTime: new Date().toISOString(),
          time: 10 + i,
          request: { method: 'GET', url: `https://${host}/p/${i}`, headers: [] },
          response: {
            status: 200,
            statusText: 'OK',
            headers: [],
            content: { mimeType: 'application/json', text: `{"h":"${host}"}` },
          },
        })),
      },
    }),
  )
  assert.ok(seeded && seeded.length === 4)

  // Backward-compatible filterCaptureEntries with single hostFocus and multi hostFocusList.
  const allFour = store.entries.filter((e) => hosts.includes(e.host))
  assert.equal(
    filterCaptureEntries(allFour, { ...createDefaultCaptureFilter(), hostFocus: 'H1.TEST' }).length,
    1,
  )
  assert.equal(
    filterCaptureEntries(allFour, { ...createDefaultCaptureFilter(), hostFocusList: ['h1.test', 'h3.test'] }).length,
    2,
  )

  // Single select, toggle, Shift range forward/backward, and additive range.
  store.selectHost('h2.test')
  assert.deepEqual(store.focusedHosts, ['h2.test'])
  assert.equal(store.filter.hostFocus, 'h2.test')
  assert.equal(store.hasMultiHostFocus, false)

  store.toggleFocusHost('h4.test')
  assert.deepEqual(store.focusedHosts, ['h2.test', 'h4.test'])
  assert.equal(store.filter.hostFocus, null)
  assert.equal(store.hasMultiHostFocus, true)
  assert.equal(
    store.filteredEntries.every((e) => e.host === 'h2.test' || e.host === 'h4.test'),
    true,
  )

  // Clicking same single host deselects; toggle off removes cleanly.
  store.toggleFocusHost('h4.test')
  assert.deepEqual(store.focusedHosts, ['h2.test'])
  store.selectHost('h2.test')
  assert.deepEqual(store.focusedHosts, [])

  store.selectHost('h2.test')
  store.selectHostRange('h4.test', hosts, false)
  assert.deepEqual(store.focusedHosts, ['h2.test', 'h3.test', 'h4.test'])
  assert.equal(store.hostSelectionAnchor, 'h2.test')

  store.selectHostRange('h1.test', hosts, false)
  assert.deepEqual(store.focusedHosts, ['h1.test', 'h2.test'])

  store.selectHostRange('h4.test', hosts, true)
  assert.deepEqual(store.focusedHosts, ['h1.test', 'h2.test', 'h3.test', 'h4.test'])

  // Batch host color mark & clear integrated into unified undo/redo timeline.
  assert.equal(store.setHostsColor(['h1.test', 'h3.test'], 'purple'), 2)
  assert.equal(store.getHostColor('h1.test'), 'purple')
  assert.equal(store.getHostColor('h3.test'), 'purple')
  assert.equal(store.nextUndo?.action_kind, 'mark_hosts_color')
  assert.equal((await store.undoEntries())?.action_kind, 'mark_hosts_color')
  assert.equal(store.getHostColor('h1.test'), null)
  assert.equal(store.getHostColor('h3.test'), null)
  assert.equal((await store.redoEntries())?.action_kind, 'mark_hosts_color')
  assert.equal(store.getHostColor('h1.test'), 'purple')
  assert.equal(store.getHostColor('h3.test'), 'purple')

  // Batch hideHosts hides multiple hosts and keeps surviving focused hosts intact.
  assert.equal(await store.hideHosts(['h4.test']), true)
  assert.deepEqual(store.focusedHosts, ['h1.test', 'h2.test', 'h3.test'])
  assert.equal(store.domainTree.some((n) => n.host === 'h4.test'), false)

  // Batch deleteEntriesByHosts removes all rows + host colors in ONE undoable step.
  const removed = await store.deleteEntriesByHosts(['h1.test', 'h3.test'])
  assert.equal(removed, 2)
  assert.equal(store.getHostColor('h1.test'), null)
  assert.equal(store.getHostColor('h3.test'), null)
  assert.deepEqual(store.focusedHosts, ['h2.test'])
  assert.equal(store.entries.some((e) => e.host === 'h1.test' || e.host === 'h3.test'), false)

  const undoneDel = await store.undoEntries()
  assert.ok(undoneDel?.performed)
  assert.equal(store.entries.some((e) => e.host === 'h1.test'), true)
  assert.equal(store.entries.some((e) => e.host === 'h3.test'), true)
  assert.equal(store.getHostColor('h1.test'), 'purple')
  assert.equal(store.getHostColor('h3.test'), 'purple')

  // formatCaptureUndoLabel supports mark_hosts_color in both locales.
  const lookup = (bundle: Record<string, unknown>, key: string, params?: Record<string, string | number>) => {
    let cur: unknown = bundle
    for (const part of key.split('.')) {
      cur = (cur as Record<string, unknown>)[part]
    }
    let text = String(cur)
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replace(`{${k}}`, String(v))
      }
    }
    return text
  }
  const zhT = (k: string, p?: Record<string, string | number>) => lookup(zhCN as unknown as Record<string, unknown>, k, p)
  const enT = (k: string, p?: Record<string, string | number>) => lookup(enUS as unknown as Record<string, unknown>, k, p)
  assert.equal(
    formatCaptureUndoLabel({ action_kind: 'mark_hosts_color', affected_count: 3, host: null }, zhT),
    '批量标记域名颜色（3 个）',
  )
  assert.equal(
    formatCaptureUndoLabel({ action_kind: 'mark_hosts_color', affected_count: 3, host: null }, enT),
    'Batch mark host colors (3)',
  )

  store.unsubscribeEvents()
})

test('buildCaptureTimingSegments fills overhead waits to 100% and avoids stale N-segment labels', () => {
  const labels = {
    dns: zhCN.capture.inspector.timingDns,
    tcp: zhCN.capture.inspector.timingTcp,
    tls: zhCN.capture.inspector.timingTls,
    ttfb: zhCN.capture.inspector.timingTtfb,
    download: zhCN.capture.inspector.timingDownload,
    overhead: zhCN.capture.inspector.timingOverhead,
  }

  // 1. Long breakpoint/proxy wait (e.g. #480 in screenshot)
  const held = buildCaptureTimingSegments(
    {
      dns_ms: 24.4,
      tcp_ms: 4.7,
      tls_ms: 308.6,
      ttfb_ms: 322.6,
      download_ms: 442.8,
      total_ms: 127700,
    },
    labels,
  )
  assert.equal(held.length, 6)
  const overheadSeg = held.find((s) => s.key === 'overhead')
  assert.ok(overheadSeg)
  assert.ok(Math.abs(overheadSeg.ms - 126596.9) < 0.01)
  assert.ok(Math.abs(held.reduce((sum, s) => sum + s.pct, 0) - 100) < 1e-6)

  // 2. Normal passthrough request (delta < 0.05ms or equal)
  const exact = buildCaptureTimingSegments(
    { dns_ms: 2, tcp_ms: 8, tls_ms: 15, ttfb_ms: 12, download_ms: 5, total_ms: 42 },
    labels,
  )
  assert.equal(exact.length, 5)
  assert.ok(Math.abs(exact.reduce((sum, s) => sum + s.pct, 0) - 100) < 1e-6)

  const tinyDelta = buildCaptureTimingSegments(
    { dns_ms: 2, tcp_ms: 8, tls_ms: 15, ttfb_ms: 12, download_ms: 5, total_ms: 42.03 },
    labels,
  )
  assert.equal(tinyDelta.length, 5)
  assert.ok(Math.abs(tinyDelta.reduce((sum, s) => sum + s.pct, 0) - 100) < 1e-6)

  // 3. Local file mapping / MockReply (all 5 network phases zero, total_ms > 0)
  const localOnly = buildCaptureTimingSegments(
    { dns_ms: 0, tcp_ms: 0, tls_ms: 0, ttfb_ms: 0, download_ms: 0, total_ms: 3.5 },
    labels,
  )
  assert.equal(localOnly.length, 6)
  assert.equal(localOnly[5].key, 'overhead')
  assert.equal(localOnly[5].ms, 3.5)
  assert.equal(localOnly[5].pct, 100)

  // 4. Floating-point overshoot where 5-phase sum > total_ms
  const overshoot = buildCaptureTimingSegments(
    { dns_ms: 10, tcp_ms: 10, tls_ms: 10, ttfb_ms: 10, download_ms: 10.5, total_ms: 50 },
    labels,
  )
  assert.equal(overshoot.length, 5)
  assert.equal(overshoot.some((s) => s.ms < 0 || s.pct < 0), false)
  assert.ok(Math.abs(overshoot.reduce((sum, s) => sum + s.pct, 0) - 100) < 1e-6)

  // 5. All zero & null fallback
  assert.deepEqual(buildCaptureTimingSegments(null, labels), [])
  const zeroed = buildCaptureTimingSegments(
    { dns_ms: 0, tcp_ms: 0, tls_ms: 0, ttfb_ms: 0, download_ms: 0, total_ms: 0 },
    labels,
  )
  assert.equal(zeroed.length, 5)
  assert.equal(zeroed.every((s) => Number.isFinite(s.pct) && s.pct === 0), true)

  // 6. i18n title & overhead labels
  assert.equal(zhCN.capture.inspector.timingTitle, '时间分布')
  assert.equal(zhCN.capture.inspector.selectPrompt.includes('时间分布'), true)
  assert.equal(zhCN.capture.inspector.selectPrompt.includes('五段'), false)
  assert.equal(zhCN.capture.inspector.selectPromptVertical.includes('从上方选择'), true)
  assert.equal(zhCN.capture.inspector.selectPromptVertical.includes('时间分布'), true)
  assert.equal(zhCN.capture.inspector.selectPromptVertical.includes('左侧'), false)
  assert.equal(zhCN.capture.inspector.selectPromptVertical.includes('五段'), false)
  assert.equal(enUS.capture.inspector.selectPromptVertical.includes('above'), true)
  assert.equal(enUS.capture.inspector.selectPromptVertical.includes('left'), false)
  assert.ok(zhCN.capture.inspector.timingOverhead.length > 0)
  assert.ok(enUS.capture.inspector.timingOverhead.length > 0)
})

test('capture facet helpers: toggle, clear, count, multi-select filtering, and popover positioning', async () => {
  // 1. toggleCaptureFacetValue: add, toggle off, ignore blank, immutability
  const base = createDefaultCaptureFilter()
  const withHttp = toggleCaptureFacetValue(base, 'protocols', 'http')
  assert.deepEqual(base.protocols, [])
  assert.deepEqual(withHttp.protocols, ['http'])
  const withBoth = toggleCaptureFacetValue(withHttp, 'protocols', 'https')
  assert.deepEqual(withBoth.protocols, ['http', 'https'])
  const withoutHttp = toggleCaptureFacetValue(withBoth, 'protocols', 'http')
  assert.deepEqual(withoutHttp.protocols, ['https'])
  assert.equal(toggleCaptureFacetValue(withoutHttp, 'protocols', '   '), withoutHttp)

  // 2. clearCaptureFacetCategory and clearAllCaptureFacets preserve non-facet filters
  const richFilter = {
    ...createDefaultCaptureFilter(),
    keyword: '/api',
    isRegex: true,
    protocols: ['http', 'https'],
    resourceTypes: ['json'],
    statusGroups: ['4xx', '5xx'],
    methods: ['GET', 'POST'],
    onlyReplayed: true,
    onlyIntercepted: true,
    colors: ['red' as const],
  }
  assert.equal(countActiveCaptureFacets(richFilter), 7)

  const clearedCat = clearCaptureFacetCategory(richFilter, 'methods')
  assert.deepEqual(clearedCat.methods, [])
  assert.deepEqual(clearedCat.protocols, ['http', 'https'])
  assert.equal(countActiveCaptureFacets(clearedCat), 5)
  assert.equal(clearCaptureFacetCategory(clearedCat, 'methods'), clearedCat)

  const clearedAll = clearAllCaptureFacets(richFilter)
  assert.equal(countActiveCaptureFacets(clearedAll), 0)
  assert.equal(clearedAll.keyword, '/api')
  assert.equal(clearedAll.isRegex, true)
  assert.equal(clearedAll.onlyReplayed, true)
  assert.equal(clearedAll.onlyIntercepted, true)
  assert.deepEqual(clearedAll.colors, ['red'])
  assert.equal(clearAllCaptureFacets(clearedAll), clearedAll)

  // 3. Multi-select filterCaptureEntries: same-category OR, cross-category AND
  const entries = [
    makeSummary({ id: 'e1', scheme: 'http', method: 'GET', status_code: 200, resource_type: 'json' }),
    makeSummary({ id: 'e2', scheme: 'https', method: 'POST', status_code: 404, resource_type: 'json' }),
    makeSummary({ id: 'e3', scheme: 'https', method: 'DELETE', status_code: 500, resource_type: 'json' }),
    makeSummary({ id: 'e4', scheme: 'ws', method: 'GET', status_code: null, error_code: 'CONN_ERR', resource_type: 'ws' }),
    makeSummary({ id: 'e5', scheme: 'http', method: 'POST', status_code: 502, resource_type: 'html' }),
  ]

  const multiProto = { ...createDefaultCaptureFilter(), protocols: ['http', 'https'] }
  assert.deepEqual(
    filterCaptureEntries(entries, multiProto).map((e) => e.id),
    ['e1', 'e2', 'e3', 'e5'],
  )

  const multiStatus = { ...createDefaultCaptureFilter(), statusGroups: ['4xx', '5xx', 'err'] }
  assert.deepEqual(
    filterCaptureEntries(entries, multiStatus).map((e) => e.id),
    ['e2', 'e3', 'e4', 'e5'],
  )

  const combined = {
    ...createDefaultCaptureFilter(),
    protocols: ['http', 'https'],
    methods: ['GET', 'POST'],
    statusGroups: ['4xx', '5xx'],
    resourceTypes: ['json', 'html'],
  }
  assert.deepEqual(
    filterCaptureEntries(entries, combined).map((e) => e.id),
    ['e2', 'e5'],
  )

  // 4. computeFacetPopoverPosition: bottom default, right clamp, flip top near bottom edge
  const posNormal = computeFacetPopoverPosition(
    { left: 40, top: 80, bottom: 106, width: 28 },
    { width: 1280, height: 800 },
    { width: 320, height: 300 },
  )
  assert.deepEqual(posNormal, { left: 40, top: 110, placement: 'bottom' })

  const posClampedRight = computeFacetPopoverPosition(
    { left: 1180, top: 80, bottom: 106, width: 28 },
    { width: 1280, height: 800 },
    { width: 320, height: 300 },
  )
  assert.equal(posClampedRight.left, 952)
  assert.equal(posClampedRight.placement, 'bottom')

  const posFlippedTop = computeFacetPopoverPosition(
    { left: 40, top: 680, bottom: 706, width: 28 },
    { width: 1280, height: 760 },
    { width: 320, height: 300 },
  )
  assert.deepEqual(posFlippedTop, { left: 40, top: 376, placement: 'top' })

  const posCentered = computeFacetPopoverPosition(
    { left: 200, top: 80, bottom: 106, width: 92 },
    { width: 1280, height: 800 },
    { width: 304, height: 230 },
    { align: 'center' },
  )
  assert.deepEqual(posCentered, { left: 94, top: 110, placement: 'bottom' })

  const posCenteredClampedLeft = computeFacetPopoverPosition(
    { left: 20, top: 80, bottom: 106, width: 80 },
    { width: 1280, height: 800 },
    { width: 304, height: 230 },
    { align: 'center' },
  )
  assert.equal(posCenteredClampedLeft.left, 8)
  assert.equal(posCenteredClampedLeft.placement, 'bottom')

  const posCenteredClampedRight = computeFacetPopoverPosition(
    { left: 1180, top: 80, bottom: 106, width: 80 },
    { width: 1280, height: 800 },
    { width: 304, height: 230 },
    { align: 'center' },
  )
  assert.equal(posCenteredClampedRight.left, 968)
  assert.equal(posCenteredClampedRight.placement, 'bottom')

  // 5. useCaptureStore facet actions + resetFilter integration
  setActivePinia(createPinia())
  const store = useCaptureStore()
  store.filter = { ...createDefaultCaptureFilter(), keyword: 'orders', isRegex: true }
  store.toggleFilterFacet('methods', 'GET')
  store.toggleFilterFacet('methods', 'POST')
  store.toggleFilterFacet('statusGroups', '4xx')
  assert.deepEqual(store.filter.methods, ['GET', 'POST'])
  assert.deepEqual(store.filter.statusGroups, ['4xx'])

  store.toggleFilterFacet('methods', 'GET')
  assert.deepEqual(store.filter.methods, ['POST'])

  store.clearFilterFacet('methods')
  assert.deepEqual(store.filter.methods, [])
  assert.deepEqual(store.filter.statusGroups, ['4xx'])

  store.toggleFilterFacet('protocols', 'https')
  store.clearAllFilterFacets()
  assert.equal(countActiveCaptureFacets(store.filter), 0)
  assert.equal(store.filter.keyword, 'orders')
  assert.equal(store.filter.isRegex, true)

  store.toggleFilterFacet('protocols', 'http')
  store.resetFilter()
  assert.equal(countActiveCaptureFacets(store.filter), 0)
  assert.equal(store.filter.keyword, '')
})

test('useCaptureStore tracks readiness banner dismissals and resets on relevant state changes', () => {
  setActivePinia(createPinia())
  const store = useCaptureStore()

  // 1. sysProxyOffBannerDismissed
  store.status = {
    ...store.status,
    running: true,
    system_proxy_enabled: false,
    https_mitm_active: false,
    sys_proxy_override_interface: null,
  }
  assert.equal(store.sysProxyOffBannerDismissed, false)
  store.dismissSysProxyOffBanner()
  assert.equal(store.sysProxyOffBannerDismissed, true)

  // Unrelated status updates must preserve dismissal
  store.status = { ...store.status, total_captured: 42, recording_paused: true }
  assert.equal(store.sysProxyOffBannerDismissed, true)

  // Enabling system proxy resets dismissal
  store.status = { ...store.status, system_proxy_enabled: true }
  assert.equal(store.sysProxyOffBannerDismissed, false)

  // Stopping proxy also resets dismissal
  store.status = { ...store.status, system_proxy_enabled: false }
  store.dismissSysProxyOffBanner()
  assert.equal(store.sysProxyOffBannerDismissed, true)
  store.status = { ...store.status, running: false }
  assert.equal(store.sysProxyOffBannerDismissed, false)

  // 2. httpOnlyBannerDismissed
  store.status = { ...store.status, running: true, https_mitm_active: false }
  assert.equal(store.httpOnlyBannerDismissed, false)
  store.dismissHttpOnlyBanner()
  assert.equal(store.httpOnlyBannerDismissed, true)

  store.status = { ...store.status, total_captured: 100, recording_paused: false }
  assert.equal(store.httpOnlyBannerDismissed, true)

  // Changing decrypt mode resets dismissal
  store.settings = { ...store.settings, https_decrypt_mode: 'http_only' }
  assert.equal(store.httpOnlyBannerDismissed, false)

  // Activating MITM resets dismissal
  store.dismissHttpOnlyBanner()
  assert.equal(store.httpOnlyBannerDismissed, true)
  store.status = { ...store.status, https_mitm_active: true }
  assert.equal(store.httpOnlyBannerDismissed, false)

  // Stopping proxy resets dismissal
  store.status = { ...store.status, https_mitm_active: false }
  store.dismissHttpOnlyBanner()
  assert.equal(store.httpOnlyBannerDismissed, true)
  store.status = { ...store.status, running: false }
  assert.equal(store.httpOnlyBannerDismissed, false)

  // 3. tunBannerDismissed
  store.status = {
    ...store.status,
    running: true,
    system_proxy_enabled: true,
    sys_proxy_override_interface: 'utun4',
  }
  assert.equal(store.tunBannerDismissed, false)
  store.dismissTunBanner()
  assert.equal(store.tunBannerDismissed, true)

  store.status = { ...store.status, total_captured: 200, recording_paused: true }
  assert.equal(store.tunBannerDismissed, true)

  // Switching override interface resets dismissal
  store.status = { ...store.status, sys_proxy_override_interface: 'utun5' }
  assert.equal(store.tunBannerDismissed, false)

  // Clearing override interface resets dismissal
  store.dismissTunBanner()
  assert.equal(store.tunBannerDismissed, true)
  store.status = { ...store.status, sys_proxy_override_interface: null }
  assert.equal(store.tunBannerDismissed, false)

  // Disabling system proxy resets dismissal
  store.status = { ...store.status, sys_proxy_override_interface: 'utun4' }
  store.dismissTunBanner()
  assert.equal(store.tunBannerDismissed, true)
  store.status = { ...store.status, system_proxy_enabled: false }
  assert.equal(store.tunBannerDismissed, false)
})

test('capture app tree grouping, AND filter, bookmarks, hidden apps, and deleteByApp undo', async () => {
  const entries: CaptureEntrySummary[] = [
    makeSummary({
      id: 'a1',
      seq_no: 1,
      host: 'api.alpha.test',
      client_app_id: 'com.google.Chrome',
      client_app_name: 'Google Chrome',
      client_pid: 1001,
      client_app_kind: 'local_app',
      status_code: 200,
    }),
    makeSummary({
      id: 'a2',
      seq_no: 2,
      host: 'auth.alpha.test',
      client_app_id: 'com.google.Chrome',
      client_app_name: 'Google Chrome',
      client_pid: 1001,
      client_app_kind: 'local_app',
      status_code: 500,
    }),
    makeSummary({
      id: 'a3',
      seq_no: 3,
      host: 'api.alpha.test',
      client_app_id: 'com.todesktop.cursor',
      client_app_name: 'Cursor',
      client_pid: 2002,
      client_app_kind: 'local_app',
      status_code: 200,
    }),
    makeSummary({
      id: 'a4',
      seq_no: 4,
      host: 'mobile.test',
      client_app_id: 'remote:192.168.1.23',
      client_app_name: '192.168.1.23',
      client_pid: null,
      client_app_kind: 'remote_device',
      status_code: 200,
    }),
    makeSummary({
      id: 'a5',
      seq_no: 5,
      host: 'legacy.test',
      status_code: 404,
    }),
    makeSummary({
      id: 'a6',
      seq_no: 6,
      host: 'api.alpha.test',
      client_app_id: 'simmock:replay',
      client_app_name: 'SimMock',
      client_app_kind: 'replay',
      is_replay: true,
      status_code: 200,
    }),
  ]

  const tree = buildAppTree(entries, 'Unknown')
  assert.equal(tree.length, 5)
  // Local/replay apps must come first (Chrome count 2), then remote_device, then unknown last.
  assert.equal(tree[0].key, 'com.google.Chrome')
  assert.equal(tree[0].count, 2)
  assert.equal(tree[0].errorCount, 1)
  assert.equal(tree[0].iconCategory, 'browser')
  assert.deepEqual(
    tree[0].hosts.map((h) => h.host).sort(),
    ['api.alpha.test', 'auth.alpha.test'],
  )
  assert.equal(tree[3].kind, 'remote_device')
  assert.equal(tree[3].iconCategory, 'remote')
  assert.equal(tree[4].key, UNKNOWN_CAPTURE_APP_KEY)
  assert.equal(tree[4].kind, 'unknown')
  assert.equal(tree[4].iconCategory, 'unknown')

  assert.equal(resolveAppIconCategory('com.microsoft.VSCode', 'VS Code', 'local_app'), 'editor')
  assert.equal(resolveAppIconCategory('exe:curl', 'curl', 'local_app'), 'terminal')
  assert.equal(resolveAppIconCategory('app:postman', 'Postman', 'local_app'), 'api_tool')
  assert.equal(resolveAppIconCategory('simmock:replay', 'SimMock', 'replay'), 'replay')

  // Combined appFocus + hostFocus AND filtering.
  const andFiltered = filterCaptureEntries(entries, {
    ...createDefaultCaptureFilter(),
    appFocus: 'com.google.chrome',
    appFocusList: ['com.google.chrome'],
    hostFocus: 'api.alpha.test',
    hostFocusList: ['api.alpha.test'],
  })
  assert.deepEqual(
    andFiltered.map((e) => e.id),
    ['a1'],
  )

  // Store integration with browser demo transport.
  setActivePinia(createPinia())
  const store = useCaptureStore()
  const transport = createBrowserDemoTransport()
  const client = new HostClient(transport)
  store.setClient(client)
  await store.hydrate()
  store.entries = [...entries]

  store.setTreeViewMode('app')
  assert.equal(store.treeViewMode, 'app')
  store.setBookmarksExpanded(false)
  assert.equal(store.bookmarksExpanded, false)

  // App focus + drill-down + range select.
  store.selectApp('com.google.Chrome')
  assert.equal(store.filteredEntries.length, 2)
  store.focusAppAndHost('com.google.Chrome', 'auth.alpha.test')
  assert.equal(store.activeBookmarkKey, null)
  assert.deepEqual(
    store.filteredEntries.map((e) => e.id),
    ['a2'],
  )
  // Clicking parent app exits child-host drill-down cleanly.
  store.selectApp('com.google.Chrome')
  assert.deepEqual(store.focusedApps, ['com.google.Chrome'])
  assert.deepEqual(store.focusedHosts, [])
  store.selectAppRange(
    'remote:192.168.1.23',
    tree.map((n) => n.key),
  )
  assert.ok(store.isAppFocused('com.google.Chrome'))
  assert.ok(store.isAppFocused('remote:192.168.1.23'))
  // Selecting a host clears opposite app focus cleanly.
  store.selectHost('api.alpha.test')
  assert.deepEqual(store.focusedApps, [])
  assert.deepEqual(store.focusedHosts, ['api.alpha.test'])
  // Selecting an app after selecting a host clears focusedHosts and activates the app directly.
  store.selectApp('com.google.Chrome')
  assert.deepEqual(store.focusedApps, ['com.google.Chrome'])
  assert.deepEqual(store.focusedHosts, [])
  assert.equal(store.activeBookmarkKey, null)
  store.resetFilter()
  assert.equal(store.focusedApps.length, 0)
  assert.equal(store.focusedHosts.length, 0)

  // Bookmarks pin / unpin / activate (exclusive highlight + toggle off).
  assert.equal(await store.togglePinHost('api.alpha.test'), true)
  assert.equal(await store.togglePinApp('com.google.Chrome', 'Google Chrome'), true)
  assert.equal(store.pinnedBookmarks.length, 2)
  assert.equal(store.isHostPinned('api.alpha.test'), true)
  assert.equal(store.isAppPinned('com.google.chrome'), true)
  store.activateBookmark(store.pinnedBookmarks[1])
  assert.deepEqual(store.focusedApps, ['com.google.Chrome'])
  assert.deepEqual(store.focusedHosts, [])
  assert.equal(store.isBookmarkSelected(store.pinnedBookmarks[1]), true)
  // Second click toggles bookmark off.
  store.activateBookmark(store.pinnedBookmarks[1])
  assert.equal(store.activeBookmarkKey, null)
  assert.deepEqual(store.focusedApps, [])
  // Reactivate then drill into child host clears bookmark ownership.
  store.activateBookmark(store.pinnedBookmarks[1])
  assert.equal(store.isBookmarkSelected(store.pinnedBookmarks[1]), true)
  store.focusAppAndHost('com.google.Chrome', 'auth.alpha.test')
  assert.equal(store.isBookmarkSelected(store.pinnedBookmarks[1]), false)
  store.clearAllScopeFocus()
  assert.equal(await store.removePinnedBookmark('host', 'api.alpha.test'), true)
  assert.equal(store.pinnedBookmarks.length, 1)

  // Hide / unhide apps.
  assert.equal(await store.hideApp('com.todesktop.cursor'), true)
  assert.equal(store.filteredEntries.some((e) => e.id === 'a3'), false)
  assert.equal(await store.unhideApp('com.todesktop.cursor'), true)
  assert.equal(store.filteredEntries.some((e) => e.id === 'a3'), true)

  // deleteEntriesByApp with demo transport.
  const delCount = await store.deleteEntriesByApp('com.google.Chrome')
  assert.equal(typeof delCount, 'number')
  assert.equal(store.entries.some((e) => e.client_app_id === 'com.google.Chrome'), false)

  const capturePaneSource = readFileSync(
    new URL('../src/components/capture/TrafficCaptureWorkbenchPane.vue', import.meta.url),
    'utf8',
  )
  assert.match(capturePaneSource, /\.tree-node\.is-active \.tree-app-icon,/)
  assert.match(capturePaneSource, /\.tree-node\.is-active \.tree-expand-btn/)
  assert.match(capturePaneSource, /\.tree-app-group--muted \.tree-app-node\.is-active/)
  const captureStoreSource = readFileSync(
    new URL('../src/stores/capture.ts', import.meta.url),
    'utf8',
  )
  assert.match(captureStoreSource, /acceptHMRUpdate\(useCaptureStore,\s*import\.meta\.hot\)/)
})

test('capture resource type canonicalization, labels, tooltips, and legacy filter matching', () => {
  assert.equal(canonicalizeCaptureResourceType('json', 'application/json'), 'xhr')
  assert.equal(canonicalizeCaptureResourceType('fetch', ''), 'xhr')
  assert.equal(canonicalizeCaptureResourceType('html', 'text/html'), 'doc')
  assert.equal(canonicalizeCaptureResourceType('image', 'image/png'), 'img')
  assert.equal(canonicalizeCaptureResourceType('bin', 'application/octet-stream'), 'other')
  assert.equal(canonicalizeCaptureResourceType('other', 'tunnel'), 'tunnel')
  assert.equal(canonicalizeCaptureResourceType('other', 'text/plain'), 'other')

  assert.equal(formatCaptureResourceTypeLabel('xhr', 'application/json'), 'fetch/xhr')
  assert.equal(formatCaptureResourceTypeLabel('json', 'application/json'), 'fetch/xhr')
  assert.equal(formatCaptureResourceTypeLabel('other', 'tunnel'), 'tunnel')
  assert.equal(formatCaptureResourceTypeLabel('media', 'video/mp4'), 'media')

  assert.equal(
    formatCaptureResourceTypeTooltip('xhr', 'application/json; charset=utf-8'),
    'fetch/xhr · application/json; charset=utf-8',
  )
  assert.equal(formatCaptureResourceTypeTooltip('font', ''), 'font')

  assert.equal(
    classifyCaptureResourceType('GET', '/events', { 'Sec-Fetch-Dest': 'empty' }, 'text/event-stream'),
    'sse',
  )
  assert.equal(
    classifyCaptureResourceType('GET', '/api/v', { 'Sec-Fetch-Dest': 'empty' }, 'text/plain'),
    'xhr',
  )
  assert.equal(
    classifyCaptureResourceType('GET', '/clip.mp4', {}, 'video/mp4'),
    'media',
  )
  assert.equal(
    classifyCaptureResourceType('GET', '/a', {}, 'text/plain', 'fetch'),
    'xhr',
  )

  const rows = [
    makeSummary({ id: 'r-xhr', resource_type: 'xhr', content_type: 'text/plain' }),
    makeSummary({ id: 'r-json', resource_type: 'json', content_type: 'application/json' }),
    makeSummary({ id: 'r-doc', resource_type: 'doc', content_type: 'text/html' }),
    makeSummary({ id: 'r-html', resource_type: 'html', content_type: 'text/html' }),
    makeSummary({ id: 'r-tunnel', resource_type: 'other', content_type: 'tunnel' }),
    makeSummary({ id: 'r-bin', resource_type: 'bin', content_type: 'application/octet-stream' }),
  ]

  assert.deepEqual(
    filterCaptureEntries(rows, { ...createDefaultCaptureFilter(), resourceTypes: ['xhr'] }).map(
      (r) => r.id,
    ),
    ['r-xhr', 'r-json'],
  )
  assert.deepEqual(
    filterCaptureEntries(rows, { ...createDefaultCaptureFilter(), resourceTypes: ['doc'] }).map(
      (r) => r.id,
    ),
    ['r-doc', 'r-html'],
  )
  assert.deepEqual(
    filterCaptureEntries(rows, { ...createDefaultCaptureFilter(), resourceTypes: ['tunnel'] }).map(
      (r) => r.id,
    ),
    ['r-tunnel'],
  )
  assert.deepEqual(
    filterCaptureEntries(rows, { ...createDefaultCaptureFilter(), resourceTypes: ['other'] }).map(
      (r) => r.id,
    ),
    ['r-bin'],
  )
})

test('useCaptureStore supports upstream proxy probing, one-click direct recovery, and banner dismiss reset', async () => {
  setActivePinia(createPinia())
  const store = useCaptureStore()
  const transport = createBrowserDemoTransport()
  const client = new HostClient(transport)
  store.setClient(client)
  await store.hydrate()

  store.status = {
    ...store.status,
    active_upstream_proxy: 'http://127.0.0.1:9001',
    upstream_proxy_error: 'TCP connect failed for 127.0.0.1:9001: Connection refused',
  }
  store.dismissUpstreamErrorBanner()
  assert.equal(store.upstreamErrorBannerDismissed, true)

  // A new error string or upstream proxy resets dismissal.
  store.status = {
    ...store.status,
    upstream_proxy_error: 'TCP connect timed out for 127.0.0.1:9001',
  }
  assert.equal(store.upstreamErrorBannerDismissed, false)

  const probe = await store.probeUpstreamProxy('http://127.0.0.1:7890')
  assert.equal(probe.proxy_url, 'http://127.0.0.1:7890')
  assert.equal(probe.reachable, true)
  assert.equal(probe.error, null)

  store.dismissUpstreamErrorBanner()
  const switched = await store.switchUpstreamToDirect()
  assert.equal(switched, true)
  assert.equal(store.settings.upstream_proxy_mode, 'direct')
  assert.equal(store.upstreamErrorBannerDismissed, false)

  const paneSrc = readFileSync(
    new URL('../src/components/capture/TrafficCaptureWorkbenchPane.vue', import.meta.url),
    'utf8',
  )
  assert.match(paneSrc, /data-testid="capture-upstream-error-banner"/)
  assert.match(paneSrc, /data-testid="capture-upstream-direct-btn"/)
})

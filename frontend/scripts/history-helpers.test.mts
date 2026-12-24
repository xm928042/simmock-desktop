import assert from 'node:assert/strict'
import test from 'node:test'

import type { DebugHistoryRecord, SavedRequestSpec } from '../src/types/host.ts'
import {
  buildHistoryTabTitle,
  buildHistoryTooltip,
  formatHistoryFullTime,
  formatHistoryShortId,
  formatHistoryTime,
  inferBodyModeFromContentType,
  isMaskedSecretPlaceholder,
  parseHistorySnapshot,
} from '../src/utils/historyHelpers.ts'
import {
  buildCollectionHoverSummary,
  formatCompactBytes,
  parseHistoryErrorSummary,
  placeSidebarHoverCard,
} from '../src/utils/sidebarHoverCard.ts'

function makeRec(overrides: Partial<DebugHistoryRecord> = {}): DebugHistoryRecord {
  return {
    id: 'hist-12345678-90ab-cdef-1234-567890abcdef',
    workspace_id: 'ws-1',
    protocol: 'http',
    method: 'POST',
    url: 'http://localhost:5173/mock/orders',
    status_code: 200,
    latency_ms: 113.8,
    response_size_bytes: 256,
    request_snapshot_json: '{}',
    response_snapshot_json: '{}',
    error_json: null,
    created_at_utc: '2026-12-24T02:05:09.000Z',
    ...overrides,
  }
}

test('parseHistorySnapshot extracts requestId by priority, ignores redacted placeholders, and keeps replay headers clean', () => {
  const rec1 = makeRec({
    request_snapshot_json: JSON.stringify({
      request_id: 'top-level-id',
      headers: {
        Host: 'localhost:5173',
        'Content-Length': '42',
        'Content-Type': 'application/json',
        'simmock-request-id': '550e8400-e29b-41d4-a716-446655440000',
        'X-Request-Id': 'x-req-fallback',
        'Request-Id': 'req-fallback',
        Authorization: '[REDACTED]',
        'X-Custom': 'hello',
      },
      body_preview: '{"ok":true}',
    }),
  })
  const snap1 = parseHistorySnapshot(rec1)
  assert.equal(snap1.requestId, '550e8400-e29b-41d4-a716-446655440000')
  assert.equal(snap1.contentType, 'application/json')
  assert.equal(snap1.bodyPreview, '{"ok":true}')
  assert.deepEqual(snap1.headers, [
    ['Content-Type', 'application/json'],
    ['X-Request-Id', 'x-req-fallback'],
    ['Request-Id', 'req-fallback'],
    ['X-Custom', 'hello'],
  ])

  // Redacted SimMock-Request-Id falls through to X-Request-Id
  const rec2 = makeRec({
    request_snapshot_json: JSON.stringify({
      headers: {
        'SimMock-Request-Id': '[REDACTED]',
        'x-request-id': '  x-id-99887766  ',
      },
    }),
  })
  assert.equal(parseHistorySnapshot(rec2).requestId, 'x-id-99887766')

  // Missing header IDs fall through to Request-Id then top-level request_id
  const rec3 = makeRec({
    request_snapshot_json: JSON.stringify({
      request_id: 'dbg-abcdef12-0000',
      headers: {
        'Request-Id': '   ',
      },
    }),
  })
  assert.equal(parseHistorySnapshot(rec3).requestId, 'dbg-abcdef12-0000')

  // Corrupted JSON degrades safely
  const rec4 = makeRec({ request_snapshot_json: '{bad json' })
  assert.deepEqual(parseHistorySnapshot(rec4), {
    headers: [],
    bodyPreview: '',
    contentType: '',
    requestId: null,
  })
})

test('formatHistoryShortId prefers requestId, strips prefixes, defaults to 6 chars, and falls back to rec.id', () => {
  assert.equal(
    formatHistoryShortId({ id: 'hist-aaaaaaaa-bbbb' }, '550e8400-e29b-41d4-a716-446655440000'),
    '550e84',
  )
  assert.equal(
    formatHistoryShortId({ id: 'hist-aaaaaaaa-bbbb' }, '550e8400-e29b-41d4-a716-446655440000', 8),
    '550e8400',
  )
  assert.equal(
    formatHistoryShortId({ id: 'hist-aaaaaaaa-bbbb' }, 'dbg-fedcba98-7654'),
    'fedcba',
  )
  assert.equal(
    formatHistoryShortId({ id: 'hist-12345678-90ab-cdef' }, null),
    '123456',
  )
  assert.equal(formatHistoryShortId({ id: '' }, null), '')
})

test('formatHistoryTime and formatHistoryFullTime format valid local timestamps and handle invalid input', () => {
  const local = new Date(2026, 11, 24, 9, 4, 7)
  const iso = local.toISOString()

  assert.equal(formatHistoryTime(iso, 'today'), '09:04:07')
  assert.equal(formatHistoryTime(iso, 'yesterday'), '09:04:07')
  assert.equal(formatHistoryTime(iso, 'earlier'), '12-24 09:04:07')
  assert.equal(formatHistoryFullTime(iso), '2026-12-24 09:04:07')

  assert.equal(formatHistoryTime('not-a-date', 'today'), '')
  assert.equal(formatHistoryFullTime('not-a-date'), 'not-a-date')
})

test('buildHistoryTooltip builds multi-line tooltips for ok and failed history records', () => {
  const local = new Date(2026, 11, 24, 10, 15, 30)
  const iso = local.toISOString()
  const okRec = makeRec({ created_at_utc: iso, status_code: 500, latency_ms: 113.8 })
  const okTip = buildHistoryTooltip(okRec, 'req-uuid-1234', (ms) => `${ms.toFixed(1)} ms`)
  assert.equal(
    okTip,
    [
      'POST http://localhost:5173/mock/orders',
      '500 · 113.8 ms · 2026-12-24 10:15:30',
      'Request ID: req-uuid-1234',
    ].join('\n'),
  )

  const errRec = makeRec({
    created_at_utc: iso,
    status_code: null,
    latency_ms: null,
  })
  const errTip = buildHistoryTooltip(errRec, null, (ms) => `${ms} ms`)
  assert.equal(
    errTip,
    [
      'POST http://localhost:5173/mock/orders',
      'ERR · 2026-12-24 10:15:30',
      `Request ID: ${errRec.id}`,
    ].join('\n'),
  )
})

test('historyHelpers preserves masking, content-type inference, and tab title rules', () => {
  assert.equal(isMaskedSecretPlaceholder('[REDACTED]'), true)
  assert.equal(isMaskedSecretPlaceholder('prefix-[REDACTED]-suffix'), true)
  assert.equal(isMaskedSecretPlaceholder('***'), true)
  assert.equal(isMaskedSecretPlaceholder('••••••'), true)
  assert.equal(isMaskedSecretPlaceholder('plain-value'), false)

  assert.equal(inferBodyModeFromContentType('Application/JSON; charset=utf-8'), 'json')
  assert.equal(inferBodyModeFromContentType('text/xml'), 'xml')
  assert.equal(inferBodyModeFromContentType('text/html'), 'html')
  assert.equal(inferBodyModeFromContentType('text/plain'), 'text')
  assert.equal(inferBodyModeFromContentType('application/octet-stream'), 'raw')

  assert.equal(
    buildHistoryTabTitle({ method: 'POST', url: 'https://api.example.com/api/orders' }),
    'api.example.com/api/orders',
  )
  assert.equal(
    buildHistoryTabTitle({ method: 'GET', url: 'http://localhost:5173/a/b/c/d/e/f/g/h/i/j/k' }).length,
    36,
  )
  assert.equal(buildHistoryTabTitle({ method: 'DELETE', url: '' }), 'DELETE')
})

test('placeSidebarHoverCard anchors right of sidebar, flips on narrow right space, and clamps bottom', () => {
  const normal = placeSidebarHoverCard(
    { left: 52, right: 320, top: 180, bottom: 224 },
    328,
    1280,
    800,
    340,
    168,
  )
  assert.deepEqual(normal, { left: 336, top: 176 })

  // Near right edge with room on left -> flips left
  const flipped = placeSidebarHoverCard(
    { left: 900, right: 1180, top: 100, bottom: 140 },
    1180,
    1280,
    800,
    340,
    168,
  )
  assert.deepEqual(flipped, { left: 552, top: 96 })

  // Near bottom -> clamps within bottom margin
  const clampedBottom = placeSidebarHoverCard(
    { left: 52, right: 320, top: 760, bottom: 790 },
    320,
    1280,
    800,
    340,
    200,
  )
  assert.deepEqual(clampedBottom, { left: 328, top: 590 })

  // Extremely narrow viewport -> clamps to left margin
  const clampedLeft = placeSidebarHoverCard(
    { left: 20, right: 200, top: 4, bottom: 30 },
    200,
    300,
    600,
    340,
    168,
  )
  assert.deepEqual(clampedLeft, { left: 8, top: 8 })
})

test('parseHistoryErrorSummary handles locale selection, fallbacks, and invalid JSON', () => {
  const errJson = JSON.stringify({
    code: 'debug.timeout',
    message_zh: '请求超时',
    message_en: 'Request timed out',
  })
  assert.equal(parseHistoryErrorSummary(errJson, 'zh-CN'), '请求超时')
  assert.equal(parseHistoryErrorSummary(errJson, 'en-US'), 'Request timed out')

  assert.equal(
    parseHistoryErrorSummary(JSON.stringify({ code: 'debug.fail', message_en: 'Boom' }), 'zh-CN'),
    'Boom',
  )
  assert.equal(
    parseHistoryErrorSummary(JSON.stringify({ code: 'debug.only_code' }), 'en-US'),
    'debug.only_code',
  )
  assert.equal(parseHistoryErrorSummary('', 'zh-CN'), null)
  assert.equal(parseHistoryErrorSummary('{bad json', 'zh-CN'), null)
  assert.equal(parseHistoryErrorSummary(null, 'en-US'), null)
})

test('formatCompactBytes formats bytes, KB, MB, and ignores invalid values', () => {
  assert.equal(formatCompactBytes(null), null)
  assert.equal(formatCompactBytes(undefined), null)
  assert.equal(formatCompactBytes(-5), null)
  assert.equal(formatCompactBytes(0), '0 B')
  assert.equal(formatCompactBytes(512), '512 B')
  assert.equal(formatCompactBytes(2048), '2.0 KB')
  assert.equal(formatCompactBytes(1024 * 1024 * 1.5), '1.50 MB')
})

test('buildCollectionHoverSummary formats HTTP and gRPC targets plus enabled config chips', () => {
  const baseReq: SavedRequestSpec = {
    id: 'req-1',
    name: 'Create Order',
    directory_path: 'orders',
    sort_order: 0,
    protocol: 'http',
    method: 'POST',
    url: 'http://localhost:5173/mock/orders',
    params: [
      { key: 'page', value: '1', enabled: true, description: '' },
      { key: 'disabled', value: '2', enabled: false, description: '' },
    ],
    headers: [{ key: 'X-App', value: 'demo', enabled: true, description: '' }],
    body_mode: 'json',
    body_text: '{}',
    auth: { kind: 'bearer', bearer_token: 'tok' },
    assertions: [{ kind: 'status', operator: 'eq', expected: 200, path: '', description: '' }],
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
  }

  assert.deepEqual(buildCollectionHoverSummary(baseReq), {
    urlText: 'http://localhost:5173/mock/orders',
    configChips: ['Params 1', 'Headers 1', 'Body json', 'Auth bearer', 'Assertions 1'],
  })

  assert.deepEqual(
    buildCollectionHoverSummary(baseReq, {
      params: '参数',
      headers: '请求头',
      body: '请求体',
      auth: '鉴权',
      assertions: '断言',
    }),
    {
      urlText: 'http://localhost:5173/mock/orders',
      configChips: ['参数 1', '请求头 1', '请求体 json', '鉴权 bearer', '断言 1'],
    },
  )

  const grpcReq: SavedRequestSpec = {
    ...baseReq,
    protocol: 'grpc',
    url: 'http://127.0.0.1:9000',
    params: [],
    headers: [],
    body_mode: 'none',
    auth: { kind: 'none' },
    assertions: [],
    grpc_service: 'demo.Greeter',
    grpc_method: 'SayHello',
  }
  assert.deepEqual(buildCollectionHoverSummary(grpcReq), {
    urlText: 'http://127.0.0.1:9000 · demo.Greeter/SayHello',
    configChips: [],
  })
})

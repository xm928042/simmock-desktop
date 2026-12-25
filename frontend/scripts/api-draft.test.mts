import assert from 'node:assert/strict'
import test from 'node:test'
import { createI18n } from 'vue-i18n'

import { PROJECT_FORMAT, type ImportReport, type ProtocolKind, type ScenarioStepKind } from '../src/types/contracts.ts'
import {
  allowedMethodsForProtocol,
  applyQueryParamsToUrl,
  cloneValue,
  computeApiKey,
  createDefaultApiSpec,
  createDefaultAssertion,
  createDefaultExampleStub,
  createDefaultScenarioStep,
  createKvRow,
  headersRecordFromKvRows,
  inferCompactSchema,
  isApiSpecEqual,
  isValidMockPort,
  normalizeMethodForProtocol,
  parseQueryParamsFromUrl,
  protocolDisplayBadge,
  reconcileHeaderKvRows,
  summarizeImportReport,
} from '../src/utils/apiDraft.ts'
import { parseHostError } from '../src/utils/hostError.ts'
import zhCN from '../src/i18n/zh-CN.ts'
import enUS from '../src/i18n/en-US.ts'

function collectLeafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = []
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v as Record<string, unknown>, path))
    } else {
      keys.push(path)
    }
  }
  return keys.sort()
}

function getByPath(obj: Record<string, unknown>, dottedPath: string): unknown {
  return dottedPath.split('.').reduce<unknown>((acc, seg) => {
    if (acc && typeof acc === 'object' && seg in (acc as Record<string, unknown>)) {
      return (acc as Record<string, unknown>)[seg]
    }
    return undefined
  }, obj)
}

test('computeApiKey aligns with Rust protocol:METHOD:path semantics across all 5 protocols', () => {
  assert.equal(
    computeApiKey({ protocol: 'http', method: 'get', path: '/api/users' }),
    'http:GET:/api/users',
  )
  assert.equal(
    computeApiKey({ protocol: 'graphql', method: 'post', path: '/graphql' }),
    'graphql:POST:/graphql',
  )
  assert.equal(
    computeApiKey({ protocol: 'sse', method: '', path: '/events/orders' }),
    'sse::/events/orders',
  )
  assert.equal(
    computeApiKey({ protocol: 'sse', method: 'get', path: '/events/orders' }),
    'sse:GET:/events/orders',
  )
  assert.equal(
    computeApiKey({ protocol: 'websocket', method: 'GET', path: '/ws/chat' }),
    'websocket:GET:/ws/chat',
  )
  assert.equal(
    computeApiKey({ protocol: 'grpc', method: 'POST', path: '/pkg.Svc/Method' }),
    'grpc:POST:/pkg.Svc/Method',
  )
})

test('URL <-> Query Params bidirectional sync handles templates, relative paths, duplicates, hashes, and special chars', () => {
  // Relative path with template placeholders and duplicate keys
  const parsedRelative = parseQueryParamsFromUrl(
    '/api/orders?page=1&status={{env}}&token=${vars.auth_token}&tag=alpha&tag=beta#summary',
  )
  assert.deepEqual(
    parsedRelative.map((r) => ({ key: r.key, value: r.value, enabled: r.enabled })),
    [
      { key: 'page', value: '1', enabled: true },
      { key: 'status', value: '{{env}}', enabled: true },
      { key: 'token', value: '${vars.auth_token}', enabled: true },
      { key: 'tag', value: 'alpha', enabled: true },
      { key: 'tag', value: 'beta', enabled: true },
    ],
  )

  // Malformed percent encoding and + spaces do not throw
  const parsedSpecial = parseQueryParamsFromUrl(
    '${vars.BASE_URL}/search?q=hello+world&pct=100%&zh=%E4%B8%AD%E6%96%87&flag',
  )
  assert.deepEqual(
    parsedSpecial.map((r) => ({ key: r.key, value: r.value })),
    [
      { key: 'q', value: 'hello world' },
      { key: 'pct', value: '100%' },
      { key: 'zh', value: '中文' },
      { key: 'flag', value: '' },
    ],
  )

  // Fragment containing ? is NOT treated as a query string
  assert.deepEqual(parseQueryParamsFromUrl('https://example.com/docs#section?not=query'), [])

  // applyQueryParamsToUrl preserves scheme/host/path/hash and template placeholders while filtering disabled/blank rows
  const rows = [
    createKvRow('token', '${vars.token}', true),
    createKvRow('env', '{{stage}}', true),
    createKvRow('disabled_key', 'skip-me', false),
    createKvRow('   ', 'blank-key', true),
    createKvRow('q', 'a b&c=d', true),
    createKvRow('tag', '1', true),
    createKvRow('tag', '2', true),
  ]
  const rebuilt = applyQueryParamsToUrl('${vars.BASE_URL}/api/orders?old=9#top', rows)
  assert.equal(
    rebuilt,
    '${vars.BASE_URL}/api/orders?token=${vars.token}&env={{stage}}&q=a%20b%26c%3Dd&tag=1&tag=2#top',
  )

  // Round-trip back to rows matches enabled non-empty keys losslessly
  const roundTripped = parseQueryParamsFromUrl(rebuilt)
  assert.deepEqual(
    roundTripped.map((r) => ({ key: r.key, value: r.value })),
    [
      { key: 'token', value: '${vars.token}' },
      { key: 'env', value: '{{stage}}' },
      { key: 'q', value: 'a b&c=d' },
      { key: 'tag', value: '1' },
      { key: 'tag', value: '2' },
    ],
  )

  // Removing all active rows strips dangling ? while preserving hash
  assert.equal(
    applyQueryParamsToUrl('/api/orders?page=1#frag', [createKvRow('page', '1', false)]),
    '/api/orders#frag',
  )
})

test('five-protocol default factories, scenario steps, assertions, cloneValue, and isApiSpecEqual', () => {
  const protocols: ProtocolKind[] = ['http', 'graphql', 'sse', 'websocket', 'grpc']
  for (const proto of protocols) {
    const api = createDefaultApiSpec(proto, '/orders/core/')
    assert.equal(api.protocol, proto)
    assert.equal(api.directory_path, 'orders/core')
    assert.equal(api.examples.length, 1)
    assert.equal(api.examples[0].is_default, true)

    const secondStub = createDefaultExampleStub(proto, 1)
    assert.equal(secondStub.is_default, false)
    assert.equal(secondStub.name, 'Stub 2')
    assert.equal(secondStub.sort_order, 2)

    if (proto === 'sse') {
      assert.ok((api.examples[0].sse_events?.length ?? 0) >= 1)
    }
    if (proto === 'websocket') {
      assert.equal(api.examples[0].status_code, 101)
      assert.ok(api.examples[0].ws_rules !== null)
    }
    if (proto === 'grpc') {
      assert.ok(api.grpc !== null)
      assert.equal(api.grpc?.call_type, 'unary')
    }
  }

  const stepKinds: ScenarioStepKind[] = ['api_call', 'bank_op', 'set_var', 'delay']
  const stepIds = new Set<string>()
  for (const kind of stepKinds) {
    const step = createDefaultScenarioStep(kind)
    assert.equal(step.kind, kind)
    assert.ok(!stepIds.has(step.id))
    stepIds.add(step.id)
  }

  const assertion = createDefaultAssertion()
  assert.deepEqual(assertion, { target: 'status', operator: 'equalTo', expected: 200 })

  // cloneValue deep-copies without sharing references & isApiSpecEqual is key-order invariant
  const original = createDefaultApiSpec('http', 'orders')
  const cloned = cloneValue(original)
  assert.equal(isApiSpecEqual(original, cloned), true)
  cloned.examples[0].response_headers = {
    'x-extra': '1',
    'content-type': 'application/json',
  }
  original.examples[0].response_headers = {
    'content-type': 'application/json',
    'x-extra': '1',
  }
  assert.equal(isApiSpecEqual(original, cloned), true)

  cloned.name = 'Modified Name'
  assert.equal(isApiSpecEqual(original, cloned), false)
  assert.equal(original.name, 'New HTTP Request')
})

test('summarizeImportReport aggregates Postman pm.* skipped scripts and diagnostics', () => {
  const report: ImportReport = {
    format: 'postman_collection',
    project: {
      format: PROJECT_FORMAT,
      exported_at: '2026-12-07T00:00:00Z',
      project: {
        code: 'migrated',
        name: 'Migrated Collection',
        description: '',
        faker_locale: 'zh_CN',
        base_path: '',
        default_port: 9000,
        global_headers: {},
        upstream_proxy: null,
      },
      directories: ['auth', 'orders'],
      environments: [],
      apis: [createDefaultApiSpec('http', 'auth'), createDefaultApiSpec('http', 'orders')],
      bank: { datasources: [], variables: [], operations: [] },
      scenarios: [],
      load_plans: [],
      assets_manifest: [],
    },
    diagnostics: [
      {
        severity: 'warning',
        code: 'import.postman_script_skipped',
        message_zh: '已跳过 pm.test 脚本',
        message_en: 'Skipped pm.test script',
        location: 'auth/Login',
      },
      {
        severity: 'info',
        code: 'import.env_normalized',
        message_zh: '变量已规范化',
        message_en: 'Variables normalized',
        location: null,
      },
    ],
    skipped_scripts: [
      {
        api_name: 'Login',
        event: 'test',
        script: 'pm.environment.set("token", pm.response.json().token)',
        suggestion_zh: '请使用 Post Steps 的 extract 规则提取 token',
        suggestion_en: 'Use Post Steps extract rule to capture token',
      },
      {
        api_name: 'Login',
        event: 'prerequest',
        script: 'pm.variables.set("nonce", Date.now())',
        suggestion_zh: '请使用 Pre Steps set_var 步骤设置变量',
        suggestion_en: 'Use Pre Steps set_var step to assign variables',
      },
    ],
    stats: {
      directories: 2,
      apis: 2,
      examples: 2,
      environments: 0,
      assets: 0,
      skipped_items: 1,
      skipped_scripts: 2,
    },
  }

  const summary = summarizeImportReport(report)
  assert.equal(summary.format, 'postman_collection')
  assert.equal(summary.totalApis, 2)
  assert.equal(summary.totalExamples, 2)
  assert.equal(summary.skippedItemsCount, 1)
  assert.equal(summary.skippedScriptsCount, 2)
  assert.equal(summary.hasSkippedScripts, true)
  assert.equal(summary.hasWarnings, true)
  assert.equal(summary.warningCount, 1)
  assert.equal(summary.infoCount, 1)
  assert.equal(summary.skippedScriptsByApi['Login']?.length, 2)
})

test('protocolDisplayBadge returns compact labels and semantic tones for all protocols & HTTP methods', () => {
  assert.deepEqual(protocolDisplayBadge('http', 'GET'), { label: 'GET', tone: 'get', protocol: 'http' })
  assert.deepEqual(protocolDisplayBadge('http', 'post'), { label: 'POST', tone: 'post', protocol: 'http' })
  assert.deepEqual(protocolDisplayBadge('http', 'PUT'), { label: 'PUT', tone: 'put', protocol: 'http' })
  assert.deepEqual(protocolDisplayBadge('http', 'DELETE'), { label: 'DEL', tone: 'delete', protocol: 'http' })
  assert.deepEqual(protocolDisplayBadge('http', 'OPTIONS'), { label: 'OPT', tone: 'options', protocol: 'http' })
  assert.deepEqual(protocolDisplayBadge('graphql', 'POST'), { label: 'GQL', tone: 'graphql', protocol: 'graphql' })
  assert.deepEqual(protocolDisplayBadge('sse', 'GET'), { label: 'SSE', tone: 'sse', protocol: 'sse' })
  assert.deepEqual(protocolDisplayBadge('websocket', 'GET'), { label: 'WS', tone: 'websocket', protocol: 'websocket' })
  assert.deepEqual(protocolDisplayBadge('grpc', 'POST'), { label: 'gRPC', tone: 'grpc', protocol: 'grpc' })
})

test('isValidMockPort enforces 0 (auto-assign) or unprivileged range 1024..65535', () => {
  assert.equal(isValidMockPort(0), true)
  assert.equal(isValidMockPort(1024), true)
  assert.equal(isValidMockPort(9000), true)
  assert.equal(isValidMockPort(65535), true)
  assert.equal(isValidMockPort(-1), false)
  assert.equal(isValidMockPort(80), false)
  assert.equal(isValidMockPort(443), false)
  assert.equal(isValidMockPort(1023), false)
  assert.equal(isValidMockPort(65536), false)
  assert.equal(isValidMockPort(9000.5), false)
  assert.equal(isValidMockPort(Number.NaN), false)
})

test('zh-CN and en-US i18n dictionaries have 100% symmetrical keys and non-empty translations', () => {
  const zhKeys = collectLeafKeys(zhCN as unknown as Record<string, unknown>)
  const enKeys = collectLeafKeys(enUS as unknown as Record<string, unknown>)

  const missingInEn = zhKeys.filter((k) => !enKeys.includes(k))
  const missingInZh = enKeys.filter((k) => !zhKeys.includes(k))
  assert.deepEqual(missingInEn, [], `Keys present in zh-CN but missing in en-US: ${missingInEn.join(', ')}`)
  assert.deepEqual(missingInZh, [], `Keys present in en-US but missing in zh-CN: ${missingInZh.join(', ')}`)

  // Verify new namespaces exist alongside preserved legacy keys
  const requiredPrefixes = [
    'workbench.',
    'api.',
    'mock.',
    'importExport.',
    'parseErrors.',
    'settings.',
    'topbar.',
    'editor.',
    'modals.',
  ]
  for (const prefix of requiredPrefixes) {
    assert.ok(
      zhKeys.some((k) => k.startsWith(prefix)),
      `Expected i18n namespace "${prefix}" to exist`,
    )
  }

  for (const key of zhKeys) {
    const zhVal = getByPath(zhCN as unknown as Record<string, unknown>, key)
    const enVal = getByPath(enUS as unknown as Record<string, unknown>, key)
    assert.equal(typeof zhVal, 'string', `zh-CN.${key} must be a string`)
    assert.equal(typeof enVal, 'string', `en-US.${key} must be a string`)
    assert.ok((zhVal as string).trim().length > 0, `zh-CN.${key} must be non-empty`)
    assert.ok((enVal as string).trim().length > 0, `en-US.${key} must be non-empty`)
  }
})

test('parseHostError handles empty fields in JSON-encoded BilingualError and DesktopHostError payloads', () => {
  const emptyBilingualJson = JSON.stringify({ code: '', zh: '', en: 'Only EN' })
  const parsed1 = parseHostError(new Error(emptyBilingualJson))
  assert.equal(parsed1.code, 'desktop.unknown_error')
  assert.equal(parsed1.message_en, 'Only EN')
  assert.equal(parsed1.message_zh, 'Only EN')

  const fullyEmptyJson = JSON.stringify({ code: '  ', zh: ' ', en: '' })
  const parsed2 = parseHostError(fullyEmptyJson)
  assert.equal(parsed2.code, 'desktop.unknown_error')
  assert.equal(parsed2.message_zh, '发生未知错误')
  assert.equal(parsed2.message_en, 'Unknown error')
})

test('inferCompactSchema derives simmock-matcher compact schema from concrete JSON samples', () => {
  const sample = {
    code: 0,
    amount: 199.5,
    status: 'PAID',
    kind: 'object',
    active: true,
    note: null,
    empty: [],
    tags: ['vip', 'fast'],
    items: [
      { id: 'ORD-1', price: 10 },
      { id: 'ORD-2', price: 20.5 },
    ],
    heteroObjects: [{ id: 1 }, { id: 2, extra: 'x' }],
    mixed: [1, 'two'],
  }

  assert.deepEqual(inferCompactSchema(sample), {
    code: 'number',
    amount: 'number',
    status: 'string',
    // Concrete sample string "object" must infer as "string" unless preserveCompactKeywords is enabled.
    kind: 'string',
    active: 'boolean',
    note: 'null',
    empty: [],
    tags: ['string'],
    items: [{ id: 'string', price: 'number' }],
    heteroObjects: ['object'],
    mixed: ['any'],
  })

  // Preserving compact keywords when user mixes schema keywords with concrete sample values
  assert.deepEqual(
    inferCompactSchema(
      { id: 'integer', meta: 'any', label: 'hello', score: 42 },
      { preserveCompactKeywords: true },
    ),
    { id: 'integer', meta: 'any', label: 'string', score: 'number' },
  )

  // Depth guard halts recursion safely with "any"
  assert.deepEqual(inferCompactSchema({ a: { b: { c: 1 } } }, { maxDepth: 2 }), {
    a: { b: 'any' },
  })
})

test('all zh-CN and en-US i18n messages compile without vue-i18n SyntaxError and render literal placeholders', () => {
  const bundles: Array<['zh-CN' | 'en-US', Record<string, unknown>]> = [
    ['zh-CN', zhCN as unknown as Record<string, unknown>],
    ['en-US', enUS as unknown as Record<string, unknown>],
  ]

  for (const [locale, messages] of bundles) {
    const instance = createI18n({
      legacy: false,
      locale,
      messages: { [locale]: messages },
    })
    const keys = collectLeafKeys(messages)
    for (const key of keys) {
      const rendered = instance.global.t(key)
      assert.equal(typeof rendered, 'string', `${locale}.${key} should render to string`)
      assert.ok(rendered.length > 0, `${locale}.${key} should render non-empty`)
    }

    assert.ok(instance.global.t('api.secretVarHint').includes('${vars.KEY}'))
    assert.ok(instance.global.t('api.valuePlaceholder').includes('${vars.*}'))
    assert.ok(instance.global.t('matchOps.valuePlaceholder').includes('${vars.global.*}'))
    assert.ok(instance.global.t('bank.opSqlHint').includes('{{ vars.key }}'))
    assert.equal(instance.global.t('scenarios.stepOverrideBodyPlaceholder'), '{"orderId": "{{ vars.order_id }}"}')
    assert.ok(instance.global.t('load.csvContentPlaceholder').includes('alice@example.com'))
  }
})

test('headersRecordFromKvRows and reconcileHeaderKvRows preserve row IDs and draft rows across edits', () => {
  const ct = createKvRow('content-type', 'application/json', true)
  const disabled = createKvRow('x-disabled', 'off', false)
  const blankDraft = createKvRow('', '${vars.TOKEN}', true)
  const current = [ct, disabled, blankDraft]

  assert.deepEqual(headersRecordFromKvRows(current), {
    'content-type': 'application/json',
  })

  // Self-edit echoing identical enabled record returns the exact same array reference and IDs.
  const same = reconcileHeaderKvRows(current, { 'content-type': 'application/json' }, false)
  assert.equal(same, current)
  assert.equal(same[2]?.id, blankDraft.id)

  // External update (e.g. Content-Type field edit) reuses existing row ID for matching trimmed keys.
  const updated = reconcileHeaderKvRows(
    current,
    { 'content-type': 'application/xml', 'x-trace': '1' },
    false,
  )
  assert.equal(updated.length, 2)
  assert.equal(updated[0]?.id, ct.id)
  assert.equal(updated[0]?.value, 'application/xml')
  assert.equal(updated[1]?.key, 'x-trace')
  assert.notEqual(updated[1]?.id, ct.id)

  // Switching stub (reset=true) generates fresh row IDs.
  const resetRows = reconcileHeaderKvRows(updated, { 'content-type': 'application/xml' }, true)
  assert.equal(resetRows.length, 1)
  assert.notEqual(resetRows[0]?.id, ct.id)
})

test('allowedMethodsForProtocol and normalizeMethodForProtocol restrict SSE to GET and POST', () => {
  assert.deepEqual(allowedMethodsForProtocol('sse'), ['GET', 'POST'])
  assert.deepEqual(allowedMethodsForProtocol('http'), [
    'GET',
    'POST',
    'PUT',
    'PATCH',
    'DELETE',
    'HEAD',
    'OPTIONS',
  ])
  assert.deepEqual(allowedMethodsForProtocol('graphql'), ['POST', 'GET'])
  assert.deepEqual(allowedMethodsForProtocol('websocket'), ['GET'])
  assert.deepEqual(allowedMethodsForProtocol('grpc'), ['POST'])

  assert.equal(normalizeMethodForProtocol('sse', 'get'), 'GET')
  assert.equal(normalizeMethodForProtocol('sse', 'POST'), 'POST')
  assert.equal(normalizeMethodForProtocol('sse', 'post'), 'POST')
  for (const invalid of ['PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', '', '   ', null, undefined]) {
    assert.equal(
      normalizeMethodForProtocol('sse', invalid),
      'GET',
      `expected SSE method ${String(invalid)} to fall back to GET`,
    )
  }
  assert.equal(normalizeMethodForProtocol('http', 'delete'), 'DELETE')
  assert.equal(normalizeMethodForProtocol('graphql', 'PUT'), 'POST')
})

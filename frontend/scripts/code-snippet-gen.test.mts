import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  CODE_SNIPPET_TARGETS,
  DEFAULT_CODE_SNIPPET_OPTIONS,
  buildSnippetVariableContext,
  filterSnippetTargets,
  generateCodeSnippet,
  getDefaultTargetIdForProtocol,
  getSnippetTargetsForProtocol,
  normalizeSnippetRequest,
  protocolToSnippetGroup,
  type SnippetRequestState,
  type SnippetVariableContext,
} from '../src/utils/codeSnippetGen.ts'
import {
  CODE_SNIPPET_PREFS_STORAGE_KEY,
  createDefaultCodeSnippetPrefs,
  loadCodeSnippetPrefs,
  saveCodeSnippetPrefs,
} from '../src/utils/codeSnippetPrefs.ts'
import {
  createDefaultAuthSpec,
  createDefaultSettingsSpec,
} from '../src/utils/httpDebugHelpers.ts'
import type { RequestBodyMode, SimMockProjectEnvelope } from '../src/types/host.ts'

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeBaseState(overrides: Partial<SnippetRequestState> = {}): SnippetRequestState {
  return {
    url: 'https://api.example.com/orders/:id',
    method: 'POST',
    protocol: 'http',
    params: [{ id: 'p1', key: 'expand', value: 'items', enabled: true }],
    pathParams: [{ id: 'pp1', key: 'id', value: '42', enabled: true }],
    headers: [{ id: 'h1', key: 'X-Trace-Id', value: 'trace-abc', enabled: true }],
    disabledAutoHeaders: [],
    bodyMode: 'json',
    bodyText: '{"name":"book","note":"hello"}',
    multipartFields: [],
    binaryFilePath: '',
    auth: createDefaultAuthSpec(),
    settings: createDefaultSettingsSpec(),
    graphqlQuery: 'query GetOrder($id: ID!) { order(id: $id) { id status } }',
    graphqlVariables: '{"id":"42"}',
    graphqlOperationName: 'GetOrder',
    grpcService: 'orders.OrderService',
    grpcMethod: 'GetOrder',
    grpcCallType: 'unary',
    grpcMessageJson: '{"order_id":"42"}',
    grpcMetadata: [{ id: 'gm1', key: 'x-tenant', value: 'acme', enabled: true }],
    wsSendText: '{"type":"ping","text":"你好"}',
    wsFrameType: 'text',
    ...overrides,
  }
}

test('target catalog counts (51 total, 40 HTTP Postman superset), unique ids, and search filtering', () => {
  assert.equal(CODE_SNIPPET_TARGETS.length, 51)
  const ids = new Set(CODE_SNIPPET_TARGETS.map((t) => t.id))
  assert.equal(ids.size, 51, 'All target IDs must be unique')

  assert.equal(protocolToSnippetGroup('http'), 'http')
  assert.equal(protocolToSnippetGroup('graphql'), 'http')
  assert.equal(protocolToSnippetGroup('sse'), 'http')
  assert.equal(protocolToSnippetGroup('websocket'), 'websocket')
  assert.equal(protocolToSnippetGroup('grpc'), 'grpc')

  const httpTargets = getSnippetTargetsForProtocol('http')
  const wsTargets = getSnippetTargetsForProtocol('websocket')
  const grpcTargets = getSnippetTargetsForProtocol('grpc')
  assert.equal(httpTargets.length, 40)
  assert.equal(wsTargets.length, 6)
  assert.equal(grpcTargets.length, 5)

  // All Postman screenshot targets must exist
  for (const requiredId of [
    'js_jquery',
    'node_request',
    'node_unirest',
    'ocaml_cohttp',
    'php_http_request2',
    'php_pecl_http',
    'r_rcurl',
  ]) {
    assert.ok(ids.has(requiredId), `Missing Postman parity target: ${requiredId}`)
  }

  assert.equal(getDefaultTargetIdForProtocol('http'), 'curl_bash')
  assert.equal(getDefaultTargetIdForProtocol('graphql'), 'curl_bash')
  assert.equal(getDefaultTargetIdForProtocol('sse'), 'curl_bash')
  assert.equal(getDefaultTargetIdForProtocol('websocket'), 'ws_websocat')
  assert.equal(getDefaultTargetIdForProtocol('grpc'), 'grpc_grpcurl')

  assert.equal(filterSnippetTargets(httpTargets, '').length, 40)
  assert.ok(filterSnippetTargets(httpTargets, 'PYTHON').some((t) => t.id === 'python_requests'))
  assert.ok(filterSnippetTargets(httpTargets, 'okhttp').some((t) => t.id === 'java_okhttp'))
  assert.ok(filterSnippetTargets(httpTargets, 'okhttp').some((t) => t.id === 'kotlin_okhttp'))
  assert.ok(filterSnippetTargets(httpTargets, 'jquery').some((t) => t.id === 'js_jquery'))
  assert.ok(filterSnippetTargets(httpTargets, 'ocaml').some((t) => t.id === 'ocaml_cohttp'))
  assert.ok(filterSnippetTargets(httpTargets, 'pecl').some((t) => t.id === 'php_pecl_http'))
  assert.equal(filterSnippetTargets(httpTargets, 'nonexistent-client-xyz').length, 0)
})

test('all 51 targets generate non-empty code with expected URL and call structures', () => {
  const httpState = makeBaseState()
  const wsState = makeBaseState({
    protocol: 'websocket',
    url: 'wss://ws.example.com/chat',
    method: 'GET',
  })
  const grpcState = makeBaseState({
    protocol: 'grpc',
    url: 'http://127.0.0.1:50051',
    method: 'POST',
  })

  for (const target of CODE_SNIPPET_TARGETS) {
    const state =
      target.protocolGroup === 'websocket'
        ? wsState
        : target.protocolGroup === 'grpc'
          ? grpcState
          : httpState
    const res = generateCodeSnippet(state, target.id)
    assert.equal(res.target.id, target.id)
    assert.equal(res.warningKey, null)
    assert.ok(res.code.trim().length > 20, `Target ${target.id} produced too-short output`)
    assert.equal(/\bv[123]\b/.test(res.code), false, `Target ${target.id} leaked version token`)
    if (target.protocolGroup === 'http') {
      assert.ok(
        res.code.includes('/orders/42') && res.code.includes('expand=items'),
        `Target ${target.id} missing substituted URL: ${res.code}`,
      )
      assert.ok(
        res.code.includes('X-Trace-Id') && res.code.includes('trace-abc'),
        `Target ${target.id} missing header`,
      )
    } else if (target.protocolGroup === 'websocket') {
      assert.ok(res.code.includes('wss://ws.example.com/chat'), `WS target ${target.id} missing URL`)
    } else {
      assert.ok(res.code.includes('127.0.0.1:50051'), `gRPC target ${target.id} missing endpoint`)
      assert.ok(
        res.code.includes('orders.OrderService/GetOrder'),
        `gRPC target ${target.id} missing full method`,
      )
    }
  }
})

test('full matrix: 40 HTTP targets x 6 methods x 5 body modes produce valid payloads and respect method semantics', () => {
  const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'] as const
  const bodyModes: RequestBodyMode[] = ['none', 'json', 'urlencoded', 'multipart', 'binary']
  const httpTargets = getSnippetTargetsForProtocol('http')

  const multipartExpectTargets = [
    'curl_bash',
    'curl_cmd',
    'curl_powershell',
    'httpie',
    'powershell_restmethod',
    'python_requests',
    'python_httpx',
    'python_http_client',
    'java_okhttp',
    'java_httpclient',
    'java_unirest',
    'js_fetch',
    'js_jquery',
    'js_xhr',
    'node_fetch',
    'node_axios',
    'node_native',
    'node_request',
    'node_unirest',
    'ts_fetch',
    'go_native',
    'rust_reqwest',
    'php_curl',
    'php_guzzle',
    'php_http_request2',
    'php_pecl_http',
    'csharp_httpclient',
    'csharp_restsharp',
    'kotlin_okhttp',
    'swift_urlsession',
    'objc_nsurlsession',
    'ruby_net_http',
    'dart_http',
    'dart_dio',
    'c_libcurl',
    'r_httr',
    'http_raw',
  ]

  const binaryExpectTargets = [
    'curl_bash',
    'curl_cmd',
    'curl_powershell',
    'httpie',
    'wget',
    'powershell_restmethod',
    'python_requests',
    'python_httpx',
    'python_http_client',
    'java_okhttp',
    'java_httpclient',
    'java_unirest',
    'node_fetch',
    'node_axios',
    'node_native',
    'node_request',
    'go_native',
    'rust_reqwest',
    'php_curl',
    'php_guzzle',
    'php_http_request2',
    'php_pecl_http',
    'csharp_httpclient',
    'csharp_restsharp',
    'kotlin_okhttp',
    'swift_urlsession',
    'objc_nsurlsession',
    'ruby_net_http',
    'dart_http',
    'dart_dio',
    'c_libcurl',
    'r_httr',
  ]

  for (const target of httpTargets) {
    for (const method of methods) {
      for (const bodyMode of bodyModes) {
        const state = makeBaseState({
          method,
          bodyMode,
          bodyText:
            bodyMode === 'json'
              ? '{"hello":"world"}'
              : bodyMode === 'urlencoded'
                ? 'alpha=1&beta=two'
                : '',
          multipartFields:
            bodyMode === 'multipart'
              ? [
                  {
                    key: 'meta',
                    field_type: 'text',
                    value: 'val-1',
                    file_path: '',
                    content_type: '',
                    enabled: true,
                  },
                  {
                    key: 'upload',
                    field_type: 'file',
                    value: '',
                    file_path: '/tmp/demo.txt',
                    content_type: 'text/plain',
                    enabled: true,
                  },
                ]
              : [],
          binaryFilePath: bodyMode === 'binary' ? '/tmp/demo.bin' : '',
          headers: [
            { id: 'h1', key: 'X-Trace-Id', value: 'trace-abc', enabled: true },
            { id: 'h2', key: 'Host', value: 'override.example.com', enabled: true },
            { id: 'h3', key: 'Connection', value: 'keep-alive', enabled: true },
          ],
        })
        const res = generateCodeSnippet(state, target.id)
        assert.ok(res.code.length > 0, `${target.id} ${method} ${bodyMode} empty`)
        assert.equal(res.code.includes('[object Object]'), false, `${target.id} ${method} ${bodyMode} leaked object`)
        assert.equal(res.code.includes('NaN'), false, `${target.id} ${method} ${bodyMode} leaked NaN`)

        // GET / HEAD must never emit body payloads
        if (method === 'GET' || method === 'HEAD') {
          if (['js_fetch', 'node_fetch', 'ts_fetch'].includes(target.id)) {
            assert.equal(
              /^\s*body:/m.test(res.code),
              false,
              `${target.id} must not attach body on ${method}`,
            )
          }
          if (target.id === 'curl_bash' || target.id === 'curl_cmd' || target.id === 'curl_powershell') {
            assert.equal(res.code.includes('--data-raw'), false)
            assert.equal(res.code.includes('-F '), false)
          }
        }

        // HEAD uses --head / CURLOPT_NOBODY
        if (method === 'HEAD') {
          if (target.id === 'curl_bash' || target.id === 'curl_cmd' || target.id === 'curl_powershell') {
            assert.ok(res.code.includes('--head'), `${target.id} HEAD must use --head`)
          }
          if (target.id === 'c_libcurl') {
            assert.ok(res.code.includes('CURLOPT_NOBODY, 1L'), 'c_libcurl HEAD must set CURLOPT_NOBODY')
          }
        }

        // OkHttp must not pass null on POST/PUT/PATCH with none body
        if (bodyMode === 'none' && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
          if (target.id === 'java_okhttp') {
            assert.ok(res.code.includes('RequestBody.create(new byte[0], null)'))
          }
          if (target.id === 'kotlin_okhttp') {
            assert.ok(res.code.includes('ByteArray(0).toRequestBody(null)'))
          }
        }

        // JDK HttpClient must filter restricted headers
        if (target.id === 'java_httpclient') {
          assert.equal(res.code.includes('.header("Host"'), false)
          assert.equal(res.code.includes('.header("Connection"'), false)
        }

        // Multipart & Binary completeness checks on POST
        if (method === 'POST' && bodyMode === 'multipart' && multipartExpectTargets.includes(target.id)) {
          assert.ok(
            res.code.includes('upload') && res.code.includes('demo.txt'),
            `${target.id} POST multipart missing file field/path`,
          )
        }
        if (method === 'POST' && bodyMode === 'binary' && binaryExpectTargets.includes(target.id)) {
          assert.ok(res.code.includes('demo.bin'), `${target.id} POST binary missing file path`)
        }
      }
    }
  }
})

test('environment variable resolution: nested 3-layer, cycles, scopes, precedence, secrets, and toggle', () => {
  const varCtx: SnippetVariableContext = {
    envVars: {
      BASE_URL: 'http://127.0.0.1:9000',
      ORDER_ID: 'ord-77',
      HDR_KEY: 'X-Env-Header',
      SHARED: 'from-env',
      LAYER_A: '${vars.LAYER_B}/end',
      LAYER_B: '${vars.LAYER_C}/mid',
      LAYER_C: 'start',
      CYCLE_X: '${vars.CYCLE_Y}',
      CYCLE_Y: '${vars.CYCLE_X}',
      ACCIDENTAL_SK: 'sk-leaked-in-env-var-12345',
      BIN_PATH: '/tmp/env-file.bin',
    },
    globalVars: {
      TENANT: 'acme-global',
      SHARED: 'from-global',
      GQL_ID: 'gql-99',
    },
    interfaceVars: {
      TRACE: 'if-trace-01',
      SHARED: 'from-interface',
    },
    secretKeys: new Set(['API_KEY', 'GLOBAL_SECRET', 'global.GLOBAL_SECRET']),
  }

  const state = makeBaseState({
    url: '${vars.BASE_URL}/orders/:id',
    pathParams: [{ id: 'pp1', key: 'id', value: '${vars.ORDER_ID}', enabled: true }],
    params: [
      { id: 'p1', key: 'shared', value: '${vars.SHARED}', enabled: true },
      { id: 'p2', key: 'chain', value: '${vars.LAYER_A}', enabled: true },
      { id: 'p3', key: 'cycle', value: '${vars.CYCLE_X}', enabled: true },
      { id: 'p4', key: 'missing', value: '${vars.MISSING}', enabled: true },
      { id: 'p5', key: 'fn', value: '${uuid()}', enabled: true },
    ],
    headers: [
      { id: 'h1', key: '${vars.HDR_KEY}', value: '${vars.global.TENANT}', enabled: true },
      { id: 'h2', key: 'X-If-Trace', value: '${vars.interface.TRACE}', enabled: true },
      { id: 'h3', key: 'X-Secret-Ref', value: '${vars.API_KEY}', enabled: true },
      { id: 'h4', key: 'Authorization', value: 'Bearer ${vars.ACCIDENTAL_SK}', enabled: true },
    ],
    bodyMode: 'json',
    bodyText: '{"chain":"${vars.LAYER_A}","tenant":"${vars.global.TENANT}","sec":"${secrets.DB_PASS}"}',
  })

  // resolveVariables = true (default)
  const resolved = generateCodeSnippet(state, 'curl_bash', { resolveVariables: true }, varCtx)
  assert.ok(resolved.resolvedVarCount >= 8)
  assert.equal(resolved.hasMaskedSecrets, true)
  assert.ok(resolved.code.includes('http://127.0.0.1:9000/orders/ord-77'))
  assert.ok(resolved.code.includes('shared=from-env'), 'envVars must take precedence over global/interface')
  assert.ok(resolved.code.includes('start/mid/end'), '3-layer nested var expansion must resolve')
  assert.ok(resolved.code.includes('${vars.CYCLE_X}') || resolved.code.includes('${vars.CYCLE_Y}'), 'cycle must stop safely')
  assert.ok(resolved.code.includes('${vars.MISSING}') || resolved.code.includes('%24%7Bvars.MISSING%7D'))
  assert.ok(resolved.code.includes('${uuid()}') || resolved.code.includes('%24%7Buuid()%7D'))
  assert.ok(resolved.code.includes('X-Env-Header: acme-global'))
  assert.ok(resolved.code.includes('X-If-Trace: if-trace-01'))
  assert.ok(resolved.code.includes('X-Secret-Ref: ${SECRET_VALUE}'))
  assert.ok(resolved.code.includes('Authorization: Bearer ${SECRET_VALUE}'))
  assert.equal(resolved.code.includes('sk-leaked-in-env-var-12345'), false, 'secondary masking must block leaked sk- from env var')
  assert.ok(resolved.code.includes('"sec":"${SECRET_VALUE}"'))

  // resolveVariables = false preserves ${vars.*} but STILL masks secrets
  const unresolved = generateCodeSnippet(state, 'curl_bash', { resolveVariables: false }, varCtx)
  assert.equal(unresolved.resolvedVarCount, 0)
  assert.equal(unresolved.hasMaskedSecrets, true)
  assert.ok(unresolved.code.includes('${vars.BASE_URL}'))
  assert.ok(unresolved.code.includes('${vars.global.TENANT}'))
  assert.ok(unresolved.code.includes('${SECRET_VALUE}'))

  // GraphQL, WebSocket, and gRPC resolve variables too
  const gql = generateCodeSnippet(
    makeBaseState({
      protocol: 'graphql',
      url: '${vars.BASE_URL}/graphql',
      graphqlVariables: '{"id":"${vars.global.GQL_ID}"}',
    }),
    'curl_bash',
    { resolveVariables: true },
    varCtx,
  )
  assert.ok(gql.code.includes('http://127.0.0.1:9000/graphql'))
  assert.ok(gql.code.includes('gql-99'))

  const ws = generateCodeSnippet(
    makeBaseState({
      protocol: 'websocket',
      url: 'ws://127.0.0.1:9000/${vars.ORDER_ID}',
      wsSendText: '{"tenant":"${vars.global.TENANT}"}',
    }),
    'ws_websocat',
    { resolveVariables: true },
    varCtx,
  )
  assert.ok(ws.code.includes('ws://127.0.0.1:9000/ord-77'))
  assert.ok(ws.code.includes('acme-global'))

  const grpc = generateCodeSnippet(
    makeBaseState({
      protocol: 'grpc',
      url: '${vars.BASE_URL}',
      grpcMessageJson: '{"id":"${vars.ORDER_ID}"}',
      grpcMetadata: [
        { id: 'gm1', key: 'x-tenant', value: '${vars.global.TENANT}', enabled: true },
        { id: 'gm2', key: 'x-key', value: '${vars.global.GLOBAL_SECRET}', enabled: true },
      ],
    }),
    'grpc_grpcurl',
    { resolveVariables: true },
    varCtx,
  )
  assert.ok(grpc.code.includes('127.0.0.1:9000'))
  assert.ok(grpc.code.includes('ord-77'))
  assert.ok(grpc.code.includes('acme-global'))
  assert.ok(grpc.code.includes('x-key: ${SECRET_VALUE}'))

  // buildSnippetVariableContext must never expose secret default values
  const mockProject = {
    environments: [
      {
        slug: 'dev',
        name: 'Dev',
        scope: 'local',
        is_default: true,
        variables: [
          { key: 'BASE_URL', default_value: 'http://127.0.0.1:9000', is_secret: false },
          { key: 'API_KEY', default_value: 'DO_NOT_EXPOSE', is_secret: true },
        ],
      },
    ],
    bank: {
      datasources: [],
      operations: [],
      variables: [
        {
          scope: 'global',
          name: 'TENANT',
          key: 'TENANT',
          value: 'acme',
          is_secret: false,
        },
        {
          scope: 'global',
          name: 'BANK_SECRET',
          key: 'BANK_SECRET',
          value: 'DO_NOT_EXPOSE_BANK',
          is_secret: true,
        },
      ],
    },
    apis: [],
    directories: [],
    scenarios: [],
    load_plans: [],
    assets_manifest: [],
    project: { name: 'Demo', code: 'demo', default_port: 9000 },
  } as unknown as SimMockProjectEnvelope
  const built = buildSnippetVariableContext(mockProject, 'dev', { 'env/dev': ['EXTRA_KEY'] })
  assert.equal(built.envVars.BASE_URL, 'http://127.0.0.1:9000')
  assert.equal(built.envVars.API_KEY, undefined)
  assert.equal(built.secretKeys.has('API_KEY'), true)
  assert.equal(built.secretKeys.has('EXTRA_KEY'), true)
  assert.equal(built.globalVars.TENANT, 'acme')
  assert.equal(built.globalVars.BANK_SECRET, undefined)
  assert.equal(built.secretKeys.has('BANK_SECRET'), true)
})

test('mandatory secret masking prevents plaintext leakage across all targets', () => {
  const secretJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0'
  const secretSk = 'sk-super-secret-plaintext-key-999'
  const secretRef = '${secrets.PROD_API_KEY}'
  const secretPass = 'P@ssw0rdUltraLongSecretValue12345'

  const httpState = makeBaseState({
    headers: [
      { id: 'h1', key: 'Authorization', value: `Bearer ${secretJwt}`, enabled: true },
      { id: 'h2', key: 'X-Api-Key', value: secretRef, enabled: true },
      { id: 'h3', key: 'Cookie', value: `sid=${secretSk}; theme=dark`, enabled: true },
    ],
    auth: {
      kind: 'api_key',
      token: '',
      username: '',
      password: '',
      api_key_name: 'api_token',
      api_key_value: secretSk,
      api_key_in: 'query',
    },
  })

  for (const target of getSnippetTargetsForProtocol('http')) {
    const res = generateCodeSnippet(httpState, target.id)
    assert.equal(res.hasMaskedSecrets, true, `Expected masked flag on ${target.id}`)
    assert.equal(res.code.includes(secretJwt), false, `JWT leaked in ${target.id}`)
    assert.equal(res.code.includes(secretSk), false, `sk- leaked in ${target.id}`)
    assert.equal(res.code.includes(secretRef), false, `secret ref leaked in ${target.id}`)
    assert.ok(res.code.includes('${SECRET_VALUE}'), `Placeholder missing in ${target.id}`)
  }

  // Basic auth password masking
  const basicRes = generateCodeSnippet(
    makeBaseState({
      auth: {
        kind: 'basic',
        token: '',
        username: 'alice',
        password: secretPass,
        api_key_name: 'X-API-Key',
        api_key_value: '',
        api_key_in: 'header',
      },
    }),
    'curl_bash',
  )
  assert.equal(basicRes.hasMaskedSecrets, true)
  assert.equal(basicRes.code.includes(secretPass), false)
  assert.ok(basicRes.code.includes('alice:${SECRET_VALUE}'))

  // Bearer auth masking
  const bearerRes = generateCodeSnippet(
    makeBaseState({
      auth: {
        kind: 'bearer',
        token: secretSk,
        username: '',
        password: '',
        api_key_name: 'X-API-Key',
        api_key_value: '',
        api_key_in: 'header',
      },
    }),
    'js_fetch',
  )
  assert.equal(bearerRes.hasMaskedSecrets, true)
  assert.equal(bearerRes.code.includes(secretSk), false)
  assert.ok(bearerRes.code.includes('Bearer ${SECRET_VALUE}'))

  // gRPC metadata masking
  const grpcState = makeBaseState({
    protocol: 'grpc',
    url: 'https://grpc.example.com',
    grpcMetadata: [
      { id: 'gm1', key: 'authorization', value: `Bearer ${secretJwt}`, enabled: true },
      { id: 'gm2', key: 'x-api-key', value: secretRef, enabled: true },
    ],
  })
  for (const target of getSnippetTargetsForProtocol('grpc')) {
    const res = generateCodeSnippet(grpcState, target.id)
    assert.equal(res.hasMaskedSecrets, true, `gRPC ${target.id} should mask metadata`)
    assert.equal(res.code.includes(secretJwt), false, `gRPC JWT leaked in ${target.id}`)
    assert.equal(res.code.includes(secretRef), false, `gRPC ref leaked in ${target.id}`)
  }
})

test('path params, query params, and special character escaping', () => {
  const tricky = `O'Brien "quoted" \\ slash\nline2 你好世界`
  const state = makeBaseState({
    url: 'https://api.example.com/users/{uid}/notes/:nid',
    pathParams: [
      { id: 'p1', key: 'uid', value: 'u/1', enabled: true },
      { id: 'p2', key: 'nid', value: '99', enabled: true },
    ],
    params: [{ id: 'q1', key: 'tag', value: '中文', enabled: true }],
    bodyMode: 'text',
    bodyText: tricky,
  })
  const norm = normalizeSnippetRequest(state)
  assert.ok(norm.url.includes('/users/u%2F1/notes/99'))
  assert.ok(norm.url.includes('tag='))

  const bash = generateCodeSnippet(state, 'curl_bash').code
  assert.ok(bash.includes("'\\''"), 'POSIX single-quote escaping must escape single quote')

  const cmd = generateCodeSnippet(state, 'curl_cmd').code
  assert.ok(cmd.includes('\\"quoted\\"'), 'CMD escaping must escape double quotes')

  const ps = generateCodeSnippet(state, 'curl_powershell').code
  assert.ok(ps.includes("''"), 'PowerShell single-quote escaping must double single quotes')

  const py = generateCodeSnippet(state, 'python_requests').code
  assert.ok(py.includes('\\"quoted\\"') && py.includes('\\\\') && py.includes('\\n'))
  assert.ok(py.includes('你好世界'))
})

test('GraphQL, SSE, WebSocket, and gRPC protocol specifics', () => {
  const gql = generateCodeSnippet(
    makeBaseState({
      protocol: 'graphql',
      url: 'https://api.example.com/graphql',
      method: 'GET',
      bodyMode: 'none',
    }),
    'curl_bash',
  )
  assert.ok(gql.code.includes('-X POST'))
  assert.ok(gql.code.includes('GetOrder'))
  assert.ok(gql.code.includes('application/json'))
  assert.ok(gql.code.includes('"variables"'))

  const sse = generateCodeSnippet(
    makeBaseState({
      protocol: 'sse',
      url: 'https://api.example.com/events',
      method: 'GET',
      bodyMode: 'none',
    }),
    'curl_bash',
  )
  assert.ok(sse.code.includes(' -N '), 'SSE cURL must disable buffering with -N')
  assert.ok(sse.code.includes('Accept: text/event-stream'))

  const ws = generateCodeSnippet(
    makeBaseState({
      protocol: 'websocket',
      url: 'wss://ws.example.com/stream',
      headers: [{ id: 'h1', key: 'Sec-WebSocket-Protocol', value: 'chat', enabled: true }],
    }),
    'ws_websocat',
  )
  assert.ok(ws.code.includes('websocat'))
  assert.ok(ws.code.includes('Sec-WebSocket-Protocol: chat'))
  assert.ok(ws.code.includes('你好'))

  const grpcPlain = generateCodeSnippet(
    makeBaseState({ protocol: 'grpc', url: 'http://127.0.0.1:50051' }),
    'grpc_grpcurl',
  )
  assert.ok(grpcPlain.code.includes('-plaintext'))

  const grpcTls = generateCodeSnippet(
    makeBaseState({ protocol: 'grpc', url: 'https://grpc.example.com:443' }),
    'grpc_grpcurl',
  )
  assert.equal(grpcTls.code.includes('-plaintext'), false)
})

test('options control multiline, indent, redirects, timeout, auto headers, trimBody, and resolveVariables', () => {
  const state = makeBaseState({
    bodyMode: 'text',
    bodyText: '   padded body   ',
    settings: { ...createDefaultSettingsSpec(), follow_redirects: true, timeout_ms: 15000 },
  })

  const singleLine = generateCodeSnippet(state, 'curl_bash', {
    ...DEFAULT_CODE_SNIPPET_OPTIONS,
    multiline: false,
    followRedirects: false,
    includeTimeout: false,
    includeAutoHeaders: false,
    trimBody: false,
  }).code
  assert.equal(singleLine.includes('\n'), false)
  assert.equal(singleLine.includes('--location'), false)
  assert.equal(singleLine.includes('--max-time'), false)
  assert.equal(singleLine.includes('User-Agent: SimMock/1.0.0'), false)
  assert.ok(singleLine.includes('   padded body   '))

  const fourSpaces = generateCodeSnippet(state, 'python_requests', {
    indent: '4spaces',
    trimBody: true,
  }).code
  assert.ok(fourSpaces.includes('\n    "X-Trace-Id"'))
  assert.ok(fourSpaces.includes('payload = "padded body"'))

  const tabIndent = generateCodeSnippet(state, 'python_requests', { indent: 'tab' }).code
  assert.ok(tabIndent.includes('\n\t"X-Trace-Id"'))
})

test('empty URL uses placeholder address with warningKey and invalid target falls back', () => {
  const emptyHttp = generateCodeSnippet(makeBaseState({ url: '   ' }), 'curl_bash')
  assert.equal(emptyHttp.warningKey, 'api.codeSnippetEmptyUrlHint')
  assert.ok(emptyHttp.code.includes('http://127.0.0.1:9000/api/example'))

  const emptyWs = generateCodeSnippet(
    makeBaseState({ protocol: 'websocket', url: '' }),
    'python_requests',
  )
  assert.equal(emptyWs.warningKey, 'api.codeSnippetEmptyUrlHint')
  assert.equal(emptyWs.target.id, 'ws_websocat')
  assert.ok(emptyWs.code.includes('ws://127.0.0.1:9000/ws/channel'))

  const emptyGrpc = generateCodeSnippet(makeBaseState({ protocol: 'grpc', url: '' }), 'curl_bash')
  assert.equal(emptyGrpc.warningKey, 'api.codeSnippetEmptyUrlHint')
  assert.equal(emptyGrpc.target.id, 'grpc_grpcurl')
  assert.ok(emptyGrpc.code.includes('127.0.0.1:50051'))
})

test('codeSnippetPrefs round-trips resolveVariables, recovers from corrupted JSON, and rejects invalid target ids', () => {
  const store = new Map<string, string>()
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v)
    },
  }

  const prefs = createDefaultCodeSnippetPrefs()
  prefs.selectedTargetByGroup.http = 'python_httpx'
  prefs.selectedTargetByGroup.websocket = 'ws_go'
  prefs.selectedTargetByGroup.grpc = 'grpc_python'
  prefs.options.indent = '4spaces'
  prefs.options.multiline = false
  prefs.options.resolveVariables = false
  prefs.wordWrap = 'off'
  saveCodeSnippetPrefs(prefs, mockStorage)

  const loaded = loadCodeSnippetPrefs(mockStorage)
  assert.deepEqual(loaded, prefs)

  store.set(CODE_SNIPPET_PREFS_STORAGE_KEY, '{broken json')
  assert.deepEqual(loadCodeSnippetPrefs(mockStorage), createDefaultCodeSnippetPrefs())

  store.set(
    CODE_SNIPPET_PREFS_STORAGE_KEY,
    JSON.stringify({
      selectedTargetByGroup: {
        http: 'grpc_grpcurl',
        websocket: 'unknown_id',
        grpc: 'curl_bash',
      },
      options: { indent: 'invalid', multiline: 'yes', resolveVariables: 'nope' },
      wordWrap: 'invalid',
    }),
  )
  assert.deepEqual(loadCodeSnippetPrefs(mockStorage), createDefaultCodeSnippetPrefs())
})

test('UI wiring: single split button and response-pane code snippet tab', () => {
  const topBar = fs.readFileSync(
    path.join(frontendRoot, 'src/components/workbench/TopWorkbenchBar.vue'),
    'utf8',
  )
  const apiPane = fs.readFileSync(
    path.join(frontendRoot, 'src/components/api/ApiWorkbenchPane.vue'),
    'utf8',
  )
  const tabStrip = fs.readFileSync(
    path.join(frontendRoot, 'src/components/workbench/WorkbenchTabStrip.vue'),
    'utf8',
  )
  const respPane = fs.readFileSync(
    path.join(frontendRoot, 'src/components/api/ResponseInspectorPane.vue'),
    'utf8',
  )
  assert.equal(topBar.includes('toggleSplitDirection'), false)
  assert.equal(apiPane.includes('toggleSplitDirection'), false)
  assert.equal((tabStrip.match(/toggleSplitDirection/g) ?? []).length, 1)
  assert.equal(apiPane.includes('copy-curl-btn'), false)
  assert.equal(apiPane.includes('handleCopyCurl'), false)
  assert.ok(respPane.includes('response-tab-code-snippet'))
  assert.ok(respPane.includes('CodeSnippetPane'))
})

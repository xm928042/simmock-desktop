import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import {
  generateCodeSnippet,
  type SnippetRequestState,
  type SnippetVariableContext,
} from '../src/utils/codeSnippetGen.ts'
import {
  createDefaultAuthSpec,
  createDefaultSettingsSpec,
} from '../src/utils/httpDebugHelpers.ts'

const execFileAsync = promisify(execFile)

interface EchoRecord {
  method: string
  url: string
  pathname: string
  query: Record<string, string>
  headers: Record<string, string>
  bodyText: string
  bodyBytes: Buffer
  bodySha256: string
}

async function hasCmd(cmd: string): Promise<boolean> {
  try {
    await execFileAsync('which', [cmd])
    return true
  } catch {
    return false
  }
}

async function hasPythonModule(mod: string): Promise<boolean> {
  try {
    await execFileAsync('python3', ['-c', `import ${mod}`])
    return true
  } catch {
    return false
  }
}

function makeBaseState(overrides: Partial<SnippetRequestState> = {}): SnippetRequestState {
  return {
    url: '${vars.BASE_URL}/echo/:id',
    method: 'GET',
    protocol: 'http',
    params: [{ id: 'p1', key: 'tag', value: '${vars.TAG}', enabled: true }],
    pathParams: [{ id: 'pp1', key: 'id', value: '${vars.ORDER_ID}', enabled: true }],
    headers: [
      { id: 'h1', key: '${vars.HDR_KEY}', value: '${vars.global.TENANT}', enabled: true },
      { id: 'h2', key: 'X-Trace', value: '${vars.CHAIN}', enabled: true },
    ],
    disabledAutoHeaders: [],
    bodyMode: 'none',
    bodyText: '',
    multipartFields: [],
    binaryFilePath: '',
    auth: createDefaultAuthSpec(),
    settings: { ...createDefaultSettingsSpec(), timeout_ms: 8000, follow_redirects: true },
    graphqlQuery: 'query Ping($id: ID!) { ping(id: $id) }',
    graphqlVariables: '{"id":"${vars.ORDER_ID}"}',
    graphqlOperationName: 'Ping',
    grpcService: 'demo.EchoService',
    grpcMethod: 'Echo',
    grpcCallType: 'unary',
    grpcMessageJson: '{"msg":"${vars.TAG}"}',
    grpcMetadata: [{ id: 'gm1', key: 'x-tenant', value: '${vars.global.TENANT}', enabled: true }],
    wsSendText: '{"hello":"${vars.TAG}"}',
    wsFrameType: 'text',
    ...overrides,
  }
}

function makeVarCtx(baseUrl: string): SnippetVariableContext {
  return {
    envVars: {
      BASE_URL: baseUrl,
      ORDER_ID: 'ord-42',
      TAG: 'alpha',
      HDR_KEY: 'X-Env-Custom',
      CHAIN: '${vars.MID}/c',
      MID: '${vars.LEAF}/b',
      LEAF: 'a',
    },
    globalVars: {
      TENANT: 'simmock-corp',
    },
    interfaceVars: {},
    secretKeys: new Set(['TOP_SECRET']),
  }
}

test('real local Echo Server runtime matrix across installed toolchains', async (t) => {
  const received: EchoRecord[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const bodyBytes = Buffer.concat(chunks)
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
      const query: Record<string, string> = {}
      parsed.searchParams.forEach((v, k) => {
        query[k] = v
      })
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(req.headers)) {
        headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : (v ?? '')
      }
      const record: EchoRecord = {
        method: req.method ?? '',
        url: req.url ?? '/',
        pathname: parsed.pathname,
        query,
        headers,
        bodyText: bodyBytes.toString('utf8'),
        bodyBytes,
        bodySha256: crypto.createHash('sha256').update(bodyBytes).digest('hex'),
      }
      received.push(record)

      if (parsed.pathname === '/redirect') {
        res.statusCode = 302
        res.setHeader('Location', '/echo/redirected')
        res.end('redirecting')
        return
      }
      if (parsed.pathname === '/sse') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'text/event-stream')
        res.end('event: tick\ndata: one\n\nevent: tick\ndata: two\n\n')
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      if (req.method === 'HEAD') {
        res.end()
        return
      }
      res.end(
        JSON.stringify({
          ok: true,
          method: record.method,
          pathname: record.pathname,
          query: record.query,
        }),
      )
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const baseUrl = `http://127.0.0.1:${address.port}`
  const varCtx = makeVarCtx(baseUrl)

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'simmock-snippet-rt-'))
  const sampleTxtPath = path.join(tmpDir, 'sample.txt')
  const sampleTxtContent = '你好 multipart 文件内容!'
  fs.writeFileSync(sampleTxtPath, sampleTxtContent, 'utf8')

  const sampleBinPath = path.join(tmpDir, 'sample.bin')
  const sampleBinBytes = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0x42, 0x43])
  const sampleBinSha = crypto.createHash('sha256').update(sampleBinBytes).digest('hex')
  fs.writeFileSync(sampleBinPath, sampleBinBytes)

  const trickyJson = JSON.stringify({
    msg: `O'Brien "quoted" \\ slash\n你好世界`,
    num: 123,
  })

  function lastRecord(): EchoRecord {
    const rec = received[received.length - 1]
    assert.ok(rec, 'Echo server did not receive any request')
    return rec
  }

  function assertCommonHeadersAndVars(rec: EchoRecord): void {
    assert.equal(rec.headers['x-env-custom'], 'simmock-corp')
    assert.equal(rec.headers['x-trace'], 'a/b/c')
  }

  try {
    // 1. bash + curl
    await t.test('curl_bash live execution matrix', async () => {
      assert.equal(await hasCmd('curl'), true)
      assert.equal(await hasCmd('bash'), true)

      const cases: Array<{
        name: string
        state: SnippetRequestState
        check: (rec: EchoRecord, stdout: string) => void
      }> = [
        {
          name: 'GET with env vars + path + query + leftover body ignored',
          state: makeBaseState({ method: 'GET', bodyMode: 'json', bodyText: '{"ignored":true}' }),
          check: (rec) => {
            assert.equal(rec.method, 'GET')
            assert.equal(rec.pathname, '/echo/ord-42')
            assert.equal(rec.query.tag, 'alpha')
            assert.equal(rec.bodyBytes.length, 0)
            assertCommonHeadersAndVars(rec)
          },
        },
        {
          name: 'POST JSON with quotes, backslash, newline, Chinese',
          state: makeBaseState({ method: 'POST', bodyMode: 'json', bodyText: trickyJson }),
          check: (rec) => {
            assert.equal(rec.method, 'POST')
            assert.deepEqual(JSON.parse(rec.bodyText), JSON.parse(trickyJson))
            assertCommonHeadersAndVars(rec)
          },
        },
        {
          name: 'PUT urlencoded',
          state: makeBaseState({ method: 'PUT', bodyMode: 'urlencoded', bodyText: 'a=1&b=hello+world' }),
          check: (rec) => {
            assert.equal(rec.method, 'PUT')
            const sp = new URLSearchParams(rec.bodyText)
            assert.equal(sp.get('a'), '1')
            assert.equal(sp.get('b'), 'hello world')
            assertCommonHeadersAndVars(rec)
          },
        },
        {
          name: 'PATCH text',
          state: makeBaseState({ method: 'PATCH', bodyMode: 'text', bodyText: 'patch body 你好' }),
          check: (rec) => {
            assert.equal(rec.method, 'PATCH')
            assert.equal(rec.bodyText, 'patch body 你好')
          },
        },
        {
          name: 'DELETE none',
          state: makeBaseState({ method: 'DELETE', bodyMode: 'none' }),
          check: (rec) => assert.equal(rec.method, 'DELETE'),
        },
        {
          name: 'HEAD none (must not hang)',
          state: makeBaseState({ method: 'HEAD', bodyMode: 'none' }),
          check: (rec) => assert.equal(rec.method, 'HEAD'),
        },
        {
          name: 'POST multipart text + file',
          state: makeBaseState({
            method: 'POST',
            bodyMode: 'multipart',
            multipartFields: [
              { key: 'note', field_type: 'text', value: 'hello-mp', file_path: '', content_type: '', enabled: true },
              { key: 'file', field_type: 'file', value: '', file_path: sampleTxtPath, content_type: 'text/plain', enabled: true },
            ],
          }),
          check: (rec) => {
            assert.equal(rec.method, 'POST')
            assert.ok((rec.headers['content-type'] ?? '').includes('multipart/form-data'))
            assert.ok(rec.bodyText.includes('hello-mp'))
            assert.ok(rec.bodyText.includes(sampleTxtContent))
          },
        },
        {
          name: 'POST binary file exact sha256',
          state: makeBaseState({ method: 'POST', bodyMode: 'binary', binaryFilePath: sampleBinPath }),
          check: (rec) => {
            assert.equal(rec.method, 'POST')
            assert.equal(rec.bodySha256, sampleBinSha)
          },
        },
        {
          name: 'GraphQL POST with env var in variables',
          state: makeBaseState({ protocol: 'graphql', url: '${vars.BASE_URL}/graphql', method: 'GET' }),
          check: (rec) => {
            assert.equal(rec.method, 'POST')
            assert.equal(rec.pathname, '/graphql')
            const parsed = JSON.parse(rec.bodyText) as { operationName: string; variables: { id: string } }
            assert.equal(parsed.operationName, 'Ping')
            assert.equal(parsed.variables.id, 'ord-42')
          },
        },
        {
          name: 'SSE stream receives events',
          state: makeBaseState({ protocol: 'sse', url: '${vars.BASE_URL}/sse', method: 'GET' }),
          check: (rec, stdout) => {
            assert.equal(rec.headers.accept, 'text/event-stream')
            assert.ok(stdout.includes('data: one'))
            assert.ok(stdout.includes('data: two'))
          },
        },
        {
          name: 'Redirect follow=true lands on target',
          state: makeBaseState({ url: '${vars.BASE_URL}/redirect', method: 'GET', params: [] }),
          check: (rec) => {
            assert.equal(rec.pathname, '/echo/redirected')
          },
        },
      ]

      for (const tc of cases) {
        const snippet = generateCodeSnippet(tc.state, 'curl_bash', { resolveVariables: true }, varCtx)
        const { stdout } = await execFileAsync('bash', ['-c', snippet.code], { timeout: 5000 })
        tc.check(lastRecord(), stdout)
      }

      // Redirect follow=false stays on /redirect
      const noFollowCount = received.length
      const noFollowSnippet = generateCodeSnippet(
        makeBaseState({ url: '${vars.BASE_URL}/redirect', method: 'GET', params: [] }),
        'curl_bash',
        { resolveVariables: true, followRedirects: false },
        varCtx,
      )
      await execFileAsync('bash', ['-c', noFollowSnippet.code], { timeout: 5000 })
      assert.equal(received.length, noFollowCount + 1)
      assert.equal(lastRecord().pathname, '/redirect')
    })

    // 2. Python (python_http_client live + py_compile for others + live requests/httpx if installed)
    await t.test('python live execution & syntax check', async () => {
      assert.equal(await hasCmd('python3'), true)
      const cases = [
        {
          name: 'GET',
          state: makeBaseState({ method: 'GET', bodyMode: 'json', bodyText: '{"ignored":true}' }),
          check: (rec: EchoRecord) => {
            assert.equal(rec.method, 'GET')
            assert.equal(rec.pathname, '/echo/ord-42')
            assert.equal(rec.query.tag, 'alpha')
            assertCommonHeadersAndVars(rec)
          },
        },
        {
          name: 'POST JSON',
          state: makeBaseState({ method: 'POST', bodyMode: 'json', bodyText: trickyJson }),
          check: (rec: EchoRecord) => assert.deepEqual(JSON.parse(rec.bodyText), JSON.parse(trickyJson)),
        },
        {
          name: 'PUT urlencoded',
          state: makeBaseState({ method: 'PUT', bodyMode: 'urlencoded', bodyText: 'a=1&b=hello+world' }),
          check: (rec: EchoRecord) => assert.equal(rec.bodyText, 'a=1&b=hello+world'),
        },
        {
          name: 'PATCH text UTF-8',
          state: makeBaseState({ method: 'PATCH', bodyMode: 'text', bodyText: '中文补丁' }),
          check: (rec: EchoRecord) => assert.equal(rec.bodyText, '中文补丁'),
        },
        {
          name: 'DELETE none',
          state: makeBaseState({ method: 'DELETE', bodyMode: 'none' }),
          check: (rec: EchoRecord) => assert.equal(rec.method, 'DELETE'),
        },
        {
          name: 'HEAD none',
          state: makeBaseState({ method: 'HEAD', bodyMode: 'none' }),
          check: (rec: EchoRecord) => assert.equal(rec.method, 'HEAD'),
        },
        {
          name: 'POST multipart file',
          state: makeBaseState({
            method: 'POST',
            bodyMode: 'multipart',
            multipartFields: [
              { key: 'note', field_type: 'text', value: 'py-mp', file_path: '', content_type: '', enabled: true },
              { key: 'file', field_type: 'file', value: '', file_path: sampleTxtPath, content_type: 'text/plain', enabled: true },
            ],
          }),
          check: (rec: EchoRecord) => {
            assert.ok(rec.bodyText.includes('py-mp'))
            assert.ok(rec.bodyText.includes(sampleTxtContent))
          },
        },
        {
          name: 'POST binary',
          state: makeBaseState({ method: 'POST', bodyMode: 'binary', binaryFilePath: sampleBinPath }),
          check: (rec: EchoRecord) => assert.equal(rec.bodySha256, sampleBinSha),
        },
        {
          name: 'GraphQL',
          state: makeBaseState({ protocol: 'graphql', url: '${vars.BASE_URL}/graphql' }),
          check: (rec: EchoRecord) => assert.equal(rec.pathname, '/graphql'),
        },
      ]

      const canRequests = await hasPythonModule('requests')
      const canHttpx = await hasPythonModule('httpx')
      t.diagnostic(`python_http_client=live, requests=${canRequests ? 'live' : 'py_compile'}, httpx=${canHttpx ? 'live' : 'py_compile'}`)

      for (const tc of cases) {
        const pyFile = path.join(tmpDir, 'client.py')
        const httpClientCode = generateCodeSnippet(tc.state, 'python_http_client', { resolveVariables: true }, varCtx).code
        fs.writeFileSync(pyFile, httpClientCode, 'utf8')
        await execFileAsync('python3', [pyFile], { timeout: 8000 })
        tc.check(lastRecord())

        if (canRequests) {
          fs.writeFileSync(pyFile, generateCodeSnippet(tc.state, 'python_requests', { resolveVariables: true }, varCtx).code, 'utf8')
          await execFileAsync('python3', [pyFile], { timeout: 8000 })
          tc.check(lastRecord())
        }
        if (canHttpx) {
          fs.writeFileSync(pyFile, generateCodeSnippet(tc.state, 'python_httpx', { resolveVariables: true }, varCtx).code, 'utf8')
          await execFileAsync('python3', [pyFile], { timeout: 8000 })
          tc.check(lastRecord())
        }
      }

      // Syntax check remaining Python targets
      for (const id of ['python_requests', 'python_httpx', 'ws_python', 'grpc_python']) {
        const state =
          id === 'ws_python'
            ? makeBaseState({ protocol: 'websocket', url: 'ws://127.0.0.1:9000/ws' })
            : id === 'grpc_python'
              ? makeBaseState({ protocol: 'grpc', url: 'http://127.0.0.1:50051' })
              : makeBaseState({ method: 'POST', bodyMode: 'json', bodyText: trickyJson })
        const f = path.join(tmpDir, `${id}.py`)
        fs.writeFileSync(f, generateCodeSnippet(state, id, { resolveVariables: true }, varCtx).code, 'utf8')
        await execFileAsync('python3', ['-m', 'py_compile', f], { timeout: 5000 })
      }
    })

    // 3. Node.js (node_fetch & node_native live + node --check for all other JS/Node targets)
    await t.test('node_fetch & node_native live execution + JS syntax checks', async () => {
      const nodeCases = [
        {
          name: 'GET with leftover bodyText',
          state: makeBaseState({ method: 'GET', bodyMode: 'json', bodyText: '{"ignored":true}' }),
          check: (rec: EchoRecord) => {
            assert.equal(rec.method, 'GET')
            assert.equal(rec.pathname, '/echo/ord-42')
            assert.equal(rec.bodyBytes.length, 0)
            assertCommonHeadersAndVars(rec)
          },
        },
        {
          name: 'POST JSON',
          state: makeBaseState({ method: 'POST', bodyMode: 'json', bodyText: trickyJson }),
          check: (rec: EchoRecord) => assert.deepEqual(JSON.parse(rec.bodyText), JSON.parse(trickyJson)),
        },
        {
          name: 'PUT urlencoded',
          state: makeBaseState({ method: 'PUT', bodyMode: 'urlencoded', bodyText: 'a=1&b=hello+world' }),
          check: (rec: EchoRecord) => assert.ok(rec.bodyText.includes('a=1') && rec.bodyText.includes('hello')),
        },
        {
          name: 'PATCH text',
          state: makeBaseState({ method: 'PATCH', bodyMode: 'text', bodyText: 'node patch 你好' }),
          check: (rec: EchoRecord) => assert.equal(rec.bodyText, 'node patch 你好'),
        },
        {
          name: 'DELETE none',
          state: makeBaseState({ method: 'DELETE', bodyMode: 'none' }),
          check: (rec: EchoRecord) => assert.equal(rec.method, 'DELETE'),
        },
        {
          name: 'HEAD none',
          state: makeBaseState({ method: 'HEAD', bodyMode: 'none' }),
          check: (rec: EchoRecord) => assert.equal(rec.method, 'HEAD'),
        },
        {
          name: 'POST multipart file',
          state: makeBaseState({
            method: 'POST',
            bodyMode: 'multipart',
            multipartFields: [
              { key: 'note', field_type: 'text', value: 'node-mp', file_path: '', content_type: '', enabled: true },
              { key: 'file', field_type: 'file', value: '', file_path: sampleTxtPath, content_type: 'text/plain', enabled: true },
            ],
          }),
          check: (rec: EchoRecord) => {
            assert.ok(rec.bodyText.includes('node-mp'))
            assert.ok(rec.bodyText.includes(sampleTxtContent))
          },
        },
        {
          name: 'POST binary',
          state: makeBaseState({ method: 'POST', bodyMode: 'binary', binaryFilePath: sampleBinPath }),
          check: (rec: EchoRecord) => assert.equal(rec.bodySha256, sampleBinSha),
        },
        {
          name: 'GraphQL',
          state: makeBaseState({ protocol: 'graphql', url: '${vars.BASE_URL}/graphql' }),
          check: (rec: EchoRecord) => assert.equal(rec.pathname, '/graphql'),
        },
      ]

      for (const targetId of ['node_fetch', 'node_native'] as const) {
        for (const tc of nodeCases) {
          const mjsFile = path.join(tmpDir, `${targetId}.mjs`)
          fs.writeFileSync(
            mjsFile,
            generateCodeSnippet(tc.state, targetId, { resolveVariables: true }, varCtx).code,
            'utf8',
          )
          await execFileAsync('node', [mjsFile], { timeout: 8000 })
          tc.check(lastRecord())
        }
      }

      // Syntax check all other JS/Node targets
      for (const id of [
        'js_fetch',
        'js_jquery',
        'js_xhr',
        'node_axios',
        'node_request',
        'node_unirest',
        'ws_js',
        'ws_node',
        'grpc_node',
      ]) {
        const isCommonJs = id === 'node_request' || id === 'node_unirest'
        const state =
          id.startsWith('ws_')
            ? makeBaseState({ protocol: 'websocket', url: 'ws://127.0.0.1:9000/ws' })
            : id.startsWith('grpc_')
              ? makeBaseState({ protocol: 'grpc', url: 'http://127.0.0.1:50051' })
              : makeBaseState({ method: 'POST', bodyMode: 'json', bodyText: trickyJson })
        const f = path.join(tmpDir, `${id}.${isCommonJs ? 'cjs' : 'mjs'}`)
        fs.writeFileSync(f, generateCodeSnippet(state, id, { resolveVariables: true }, varCtx).code, 'utf8')
        await execFileAsync('node', ['--check', f], { timeout: 5000 })
      }
    })

    // 4. Go (go_native live)
    if (await hasCmd('go')) {
      await t.test('go_native live execution matrix', async () => {
        const goCases = [
          {
            state: makeBaseState({ method: 'GET' }),
            check: (rec: EchoRecord) => {
              assert.equal(rec.method, 'GET')
              assert.equal(rec.pathname, '/echo/ord-42')
              assertCommonHeadersAndVars(rec)
            },
          },
          {
            state: makeBaseState({ method: 'POST', bodyMode: 'json', bodyText: trickyJson }),
            check: (rec: EchoRecord) => assert.deepEqual(JSON.parse(rec.bodyText), JSON.parse(trickyJson)),
          },
          {
            state: makeBaseState({ method: 'PUT', bodyMode: 'urlencoded', bodyText: 'a=1&b=two' }),
            check: (rec: EchoRecord) => assert.equal(rec.bodyText, 'a=1&b=two'),
          },
          {
            state: makeBaseState({ method: 'DELETE', bodyMode: 'none' }),
            check: (rec: EchoRecord) => assert.equal(rec.method, 'DELETE'),
          },
          {
            state: makeBaseState({ method: 'HEAD', bodyMode: 'none' }),
            check: (rec: EchoRecord) => assert.equal(rec.method, 'HEAD'),
          },
          {
            state: makeBaseState({
              method: 'POST',
              bodyMode: 'multipart',
              multipartFields: [
                { key: 'note', field_type: 'text', value: 'go-mp', file_path: '', content_type: '', enabled: true },
                { key: 'file', field_type: 'file', value: '', file_path: sampleTxtPath, content_type: 'text/plain', enabled: true },
              ],
            }),
            check: (rec: EchoRecord) => {
              assert.ok(rec.bodyText.includes('go-mp'))
              assert.ok(rec.bodyText.includes(sampleTxtContent))
            },
          },
          {
            state: makeBaseState({ method: 'POST', bodyMode: 'binary', binaryFilePath: sampleBinPath }),
            check: (rec: EchoRecord) => assert.equal(rec.bodySha256, sampleBinSha),
          },
          {
            state: makeBaseState({ protocol: 'graphql', url: '${vars.BASE_URL}/graphql' }),
            check: (rec: EchoRecord) => assert.equal(rec.pathname, '/graphql'),
          },
        ]
        const goFile = path.join(tmpDir, 'main.go')
        for (const tc of goCases) {
          fs.writeFileSync(goFile, generateCodeSnippet(tc.state, 'go_native', { resolveVariables: true }, varCtx).code, 'utf8')
          await execFileAsync('go', ['run', goFile], { timeout: 20000 })
          tc.check(lastRecord())
        }
      })
    }

    // 5. Java (java_httpclient live compile + run, requires JDK 11+)
    if ((await hasCmd('javac')) && (await hasCmd('java'))) {
      let javacMajor = 0
      try {
        const res = await execFileAsync('javac', ['-version'], { timeout: 5000 })
        const verOut = `${res.stdout} ${res.stderr}`
        const m = verOut.match(/javac\s+(?:1\.)?(\d+)/)
        if (m?.[1]) javacMajor = Number(m[1])
      } catch {
        javacMajor = 0
      }
      if (javacMajor > 0 && javacMajor < 11) {
        await t.test('java_httpclient live compile & execution matrix', { skip: `JDK ${javacMajor} detected; java.net.http.HttpClient requires JDK 11+` }, () => {})
      } else {
      await t.test('java_httpclient live compile & execution matrix', async () => {
        const javaCases = [
          {
            state: makeBaseState({
              method: 'GET',
              headers: [
                { id: 'h1', key: '${vars.HDR_KEY}', value: '${vars.global.TENANT}', enabled: true },
                { id: 'h2', key: 'X-Trace', value: '${vars.CHAIN}', enabled: true },
                { id: 'h3', key: 'Host', value: 'blocked.example.com', enabled: true },
                { id: 'h4', key: 'Connection', value: 'keep-alive', enabled: true },
              ],
            }),
            check: (rec: EchoRecord) => {
              assert.equal(rec.method, 'GET')
              assert.equal(rec.pathname, '/echo/ord-42')
              assertCommonHeadersAndVars(rec)
            },
          },
          {
            state: makeBaseState({ method: 'POST', bodyMode: 'json', bodyText: trickyJson }),
            check: (rec: EchoRecord) => assert.deepEqual(JSON.parse(rec.bodyText), JSON.parse(trickyJson)),
          },
          {
            state: makeBaseState({ method: 'PUT', bodyMode: 'urlencoded', bodyText: 'a=1&b=two' }),
            check: (rec: EchoRecord) => assert.equal(rec.bodyText, 'a=1&b=two'),
          },
          {
            state: makeBaseState({ method: 'DELETE', bodyMode: 'none' }),
            check: (rec: EchoRecord) => assert.equal(rec.method, 'DELETE'),
          },
          {
            state: makeBaseState({ method: 'HEAD', bodyMode: 'none' }),
            check: (rec: EchoRecord) => assert.equal(rec.method, 'HEAD'),
          },
          {
            state: makeBaseState({
              method: 'POST',
              bodyMode: 'multipart',
              multipartFields: [
                { key: 'note', field_type: 'text', value: 'java-mp', file_path: '', content_type: '', enabled: true },
                { key: 'file', field_type: 'file', value: '', file_path: sampleTxtPath, content_type: 'text/plain', enabled: true },
              ],
            }),
            check: (rec: EchoRecord) => {
              assert.ok(rec.bodyText.includes('java-mp'))
              assert.ok(rec.bodyText.includes(sampleTxtContent))
            },
          },
          {
            state: makeBaseState({ method: 'POST', bodyMode: 'binary', binaryFilePath: sampleBinPath }),
            check: (rec: EchoRecord) => assert.equal(rec.bodySha256, sampleBinSha),
          },
          {
            state: makeBaseState({ protocol: 'graphql', url: '${vars.BASE_URL}/graphql' }),
            check: (rec: EchoRecord) => assert.equal(rec.pathname, '/graphql'),
          },
        ]
        const javaFile = path.join(tmpDir, 'Main.java')
        for (const tc of javaCases) {
          fs.writeFileSync(javaFile, generateCodeSnippet(tc.state, 'java_httpclient', { resolveVariables: true }, varCtx).code, 'utf8')
          await execFileAsync('javac', [javaFile], { timeout: 15000 })
          await execFileAsync('java', ['-cp', tmpDir, 'Main'], { timeout: 10000 })
          tc.check(lastRecord())
        }
      })
      }
    }

    // 6. Ruby (ruby_net_http live)
    if (await hasCmd('ruby')) {
      await t.test('ruby_net_http live execution matrix', async () => {
        const rbCases = [
          {
            state: makeBaseState({ method: 'GET' }),
            check: (rec: EchoRecord) => {
              assert.equal(rec.method, 'GET')
              assertCommonHeadersAndVars(rec)
            },
          },
          {
            state: makeBaseState({ method: 'POST', bodyMode: 'json', bodyText: trickyJson }),
            check: (rec: EchoRecord) => assert.deepEqual(JSON.parse(rec.bodyText), JSON.parse(trickyJson)),
          },
          {
            state: makeBaseState({ method: 'PUT', bodyMode: 'urlencoded', bodyText: 'a=1&b=two' }),
            check: (rec: EchoRecord) => assert.equal(rec.bodyText, 'a=1&b=two'),
          },
          {
            state: makeBaseState({ method: 'PATCH', bodyMode: 'text', bodyText: 'ruby patch' }),
            check: (rec: EchoRecord) => assert.equal(rec.bodyText, 'ruby patch'),
          },
          {
            state: makeBaseState({ method: 'DELETE', bodyMode: 'none' }),
            check: (rec: EchoRecord) => assert.equal(rec.method, 'DELETE'),
          },
          {
            state: makeBaseState({ method: 'HEAD', bodyMode: 'none' }),
            check: (rec: EchoRecord) => assert.equal(rec.method, 'HEAD'),
          },
          {
            state: makeBaseState({
              method: 'POST',
              bodyMode: 'multipart',
              multipartFields: [
                { key: 'note', field_type: 'text', value: 'rb-mp', file_path: '', content_type: '', enabled: true },
                { key: 'file', field_type: 'file', value: '', file_path: sampleTxtPath, content_type: 'text/plain', enabled: true },
              ],
            }),
            check: (rec: EchoRecord) => {
              assert.ok(rec.bodyText.includes('rb-mp'))
              assert.ok(rec.bodyText.includes(sampleTxtContent))
            },
          },
          {
            state: makeBaseState({ method: 'POST', bodyMode: 'binary', binaryFilePath: sampleBinPath }),
            check: (rec: EchoRecord) => assert.equal(rec.bodySha256, sampleBinSha),
          },
        ]
        const rbFile = path.join(tmpDir, 'client.rb')
        for (const tc of rbCases) {
          fs.writeFileSync(rbFile, generateCodeSnippet(tc.state, 'ruby_net_http', { resolveVariables: true }, varCtx).code, 'utf8')
          await execFileAsync('ruby', [rbFile], { timeout: 8000 })
          tc.check(lastRecord())
        }
      })
    }

    // 7. C libcurl (clang -lcurl live compile + run)
    if (await hasCmd('clang')) {
      await t.test('c_libcurl live compile & execution matrix', async () => {
        const cCases = [
          {
            state: makeBaseState({ method: 'GET' }),
            check: (rec: EchoRecord) => {
              assert.equal(rec.method, 'GET')
              assertCommonHeadersAndVars(rec)
            },
          },
          {
            state: makeBaseState({ method: 'POST', bodyMode: 'json', bodyText: trickyJson }),
            check: (rec: EchoRecord) => assert.deepEqual(JSON.parse(rec.bodyText), JSON.parse(trickyJson)),
          },
          {
            state: makeBaseState({ method: 'PUT', bodyMode: 'urlencoded', bodyText: 'a=1&b=two' }),
            check: (rec: EchoRecord) => assert.equal(rec.bodyText, 'a=1&b=two'),
          },
          {
            state: makeBaseState({ method: 'DELETE', bodyMode: 'none' }),
            check: (rec: EchoRecord) => assert.equal(rec.method, 'DELETE'),
          },
          {
            state: makeBaseState({ method: 'HEAD', bodyMode: 'none' }),
            check: (rec: EchoRecord) => assert.equal(rec.method, 'HEAD'),
          },
          {
            state: makeBaseState({
              method: 'POST',
              bodyMode: 'multipart',
              multipartFields: [
                { key: 'note', field_type: 'text', value: 'c-mp', file_path: '', content_type: '', enabled: true },
                { key: 'file', field_type: 'file', value: '', file_path: sampleTxtPath, content_type: 'text/plain', enabled: true },
              ],
            }),
            check: (rec: EchoRecord) => {
              assert.ok(rec.bodyText.includes('c-mp'))
              assert.ok(rec.bodyText.includes(sampleTxtContent))
            },
          },
          {
            state: makeBaseState({ method: 'POST', bodyMode: 'binary', binaryFilePath: sampleBinPath }),
            check: (rec: EchoRecord) => assert.equal(rec.bodySha256, sampleBinSha),
          },
        ]
        const cFile = path.join(tmpDir, 'client.c')
        const cBin = path.join(tmpDir, 'client_bin')
        for (const tc of cCases) {
          fs.writeFileSync(cFile, generateCodeSnippet(tc.state, 'c_libcurl', { resolveVariables: true }, varCtx).code, 'utf8')
          await execFileAsync('clang', ['-Wall', '-Wextra', cFile, '-lcurl', '-o', cBin], { timeout: 15000 })
          await execFileAsync(cBin, [], { timeout: 8000 })
          tc.check(lastRecord())
        }
      })
    }

    // 8. Swift URLSession (swiftc live compile + run)
    if (await hasCmd('swiftc')) {
      await t.test('swift_urlsession live compile & execution matrix', async () => {
        const swiftCases = [
          {
            state: makeBaseState({ method: 'GET' }),
            check: (rec: EchoRecord) => {
              assert.equal(rec.method, 'GET')
              assertCommonHeadersAndVars(rec)
            },
          },
          {
            state: makeBaseState({ method: 'POST', bodyMode: 'json', bodyText: trickyJson }),
            check: (rec: EchoRecord) => assert.deepEqual(JSON.parse(rec.bodyText), JSON.parse(trickyJson)),
          },
          {
            state: makeBaseState({ method: 'PUT', bodyMode: 'urlencoded', bodyText: 'a=1&b=two' }),
            check: (rec: EchoRecord) => assert.equal(rec.bodyText, 'a=1&b=two'),
          },
          {
            state: makeBaseState({
              method: 'POST',
              bodyMode: 'multipart',
              multipartFields: [
                { key: 'note', field_type: 'text', value: 'swift-mp', file_path: '', content_type: '', enabled: true },
                { key: 'file', field_type: 'file', value: '', file_path: sampleTxtPath, content_type: 'text/plain', enabled: true },
              ],
            }),
            check: (rec: EchoRecord) => {
              assert.ok(rec.bodyText.includes('swift-mp'))
              assert.ok(rec.bodyText.includes(sampleTxtContent))
            },
          },
          {
            state: makeBaseState({ method: 'POST', bodyMode: 'binary', binaryFilePath: sampleBinPath }),
            check: (rec: EchoRecord) => assert.equal(rec.bodySha256, sampleBinSha),
          },
        ]
        const swiftFile = path.join(tmpDir, 'client.swift')
        const swiftBin = path.join(tmpDir, 'swift_bin')
        for (const tc of swiftCases) {
          fs.writeFileSync(swiftFile, generateCodeSnippet(tc.state, 'swift_urlsession', { resolveVariables: true }, varCtx).code, 'utf8')
          await execFileAsync('swiftc', [swiftFile, '-o', swiftBin], { timeout: 30000 })
          await execFileAsync(swiftBin, [], { timeout: 10000 })
          tc.check(lastRecord())
        }
      })
    }

    // 9. Rust reqwest (syntax/parse verification via rustc — only missing external crate reqwest allowed)
    if (await hasCmd('rustc')) {
      await t.test('rust_reqwest parse check (zero syntax errors)', async () => {
        const rsFile = path.join(tmpDir, 'main.rs')
        const rsCode = generateCodeSnippet(
          makeBaseState({
            method: 'POST',
            bodyMode: 'multipart',
            multipartFields: [
              { key: 'note', field_type: 'text', value: 'rs-mp', file_path: '', content_type: '', enabled: true },
              { key: 'file', field_type: 'file', value: '', file_path: sampleTxtPath, content_type: 'text/plain', enabled: true },
            ],
          }),
          'rust_reqwest',
          { resolveVariables: true },
          varCtx,
        ).code
        fs.writeFileSync(rsFile, rsCode, 'utf8')
        try {
          await execFileAsync('rustc', ['--edition=2021', '--emit=metadata', '-o', path.join(tmpDir, 'rs.rmeta'), rsFile], { timeout: 15000 })
        } catch (err: unknown) {
          const stderr = (err as { stderr?: string }).stderr ?? ''
          assert.equal(
            /expected |unexpected token|unclosed delimiter/i.test(stderr),
            false,
            `Rust snippet has syntax error:\n${stderr}`,
          )
          assert.ok(
            stderr.includes('reqwest') || stderr.includes('tokio'),
            `Unexpected rustc failure:\n${stderr}`,
          )
        }
      })
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

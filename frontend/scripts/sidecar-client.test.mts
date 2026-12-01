import assert from 'node:assert/strict'
import test from 'node:test'

import {
  clearMemoryConnectionOverride,
  setMemoryConnectionOverride,
  getSidecarConnection,
  waitForSidecarReady,
} from '../src/services/desktopBridge.ts'
import { PortConflictError, SidecarClient } from '../src/services/sidecarClient.ts'

test('desktopBridge keeps token in memory only and never touches web storage', async () => {
  const writes: string[] = []
  const origLocal = (globalThis as Record<string, unknown>).localStorage
  const origSession = (globalThis as Record<string, unknown>).sessionStorage
  ;(globalThis as Record<string, unknown>).localStorage = {
    setItem: (k: string) => writes.push(`local:${k}`),
    getItem: () => null,
    removeItem: () => {},
  }
  ;(globalThis as Record<string, unknown>).sessionStorage = {
    setItem: (k: string) => writes.push(`session:${k}`),
    getItem: () => null,
    removeItem: () => {},
  }

  try {
    setMemoryConnectionOverride({
      port: 19001,
      token: 'mem-secret-token-123',
      status: 'running',
    })
    const conn = await getSidecarConnection()
    assert.equal(conn.port, 19001)
    assert.equal(conn.token, 'mem-secret-token-123')
    assert.equal(writes.length, 0)
  } finally {
    clearMemoryConnectionOverride()
    ;(globalThis as Record<string, unknown>).localStorage = origLocal
    ;(globalThis as Record<string, unknown>).sessionStorage = origSession
  }
})

test('SidecarClient sends X-Sidecar-Token header without exposing token in URLs', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString()
    calls.push({ url, init })
    return new Response(JSON.stringify({ items: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  const client = new SidecarClient({
    getConnection: async () => ({
      port: 18999,
      token: 'hdr-secret-999',
      status: 'running',
    }),
    fetchFn: fakeFetch,
  })

  const data = await client.listWorkspaces()
  assert.deepEqual(data.items, [])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'http://127.0.0.1:18999/api/control/workspaces')
  assert.ok(!calls[0].url.includes('hdr-secret-999'))
  const headers = new Headers(calls[0].init?.headers)
  assert.equal(headers.get('X-Sidecar-Token'), 'hdr-secret-999')
})

test('SidecarClient throws typed PortConflictError on HTTP 409 PORT_IN_USE', async () => {
  const fakeFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        detail: {
          error: 'PORT_IN_USE',
          port: 3000,
          suggested_port: 3001,
          message: 'Port 3000 is occupied',
        },
      }),
      { status: 409, headers: { 'Content-Type': 'application/json' } },
    )

  const client = new SidecarClient({
    getConnection: async () => ({ port: 18999, token: 'tok', status: 'running' }),
    fetchFn: fakeFetch,
  })

  await assert.rejects(
    () => client.startWorkspace(1),
    (err: unknown) => {
      assert.ok(err instanceof PortConflictError)
      assert.equal(err.port, 3000)
      assert.equal(err.suggestedPort, 3001)
      return true
    },
  )
})

test('SidecarClient obtains one-time SSE ticket and never places X-Sidecar-Token in stream URL', async () => {
  const sseUrls: string[] = []
  const fakeFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.toString()
    if (url.endsWith('/api/control/sse-ticket')) {
      return new Response(JSON.stringify({ ticket: 'one-time-ticket-abc' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  }

  class FakeEventSource {
    url: string
    constructor(url: string) {
      this.url = url
      sseUrls.push(url)
    }
    close() {}
  }

  const client = new SidecarClient({
    getConnection: async () => ({ port: 18999, token: 'super-secret-tok', status: 'running' }),
    fetchFn: fakeFetch,
    eventSourceFactory: (url) => new FakeEventSource(url) as unknown as EventSource,
  })

  const es = await client.openTrafficStream()
  assert.ok(es)
  assert.equal(sseUrls.length, 1)
  assert.equal(
    sseUrls[0],
    'http://127.0.0.1:18999/api/control/traffic/stream?ticket=one-time-ticket-abc',
  )
  assert.ok(!sseUrls[0].includes('super-secret-tok'))
})

test('waitForSidecarReady polls past starting state and fails fast on error status', async () => {
  let calls = 0
  const conn = await waitForSidecarReady({
    timeoutMs: 2000,
    pollMs: 10,
    getConn: async () => {
      calls += 1
      if (calls < 3) return { port: 0, token: '', status: 'starting', last_error: null }
      return { port: 19123, token: 'ready-tok', status: 'running', last_error: null }
    },
  })
  assert.equal(calls, 3)
  assert.equal(conn.port, 19123)

  await assert.rejects(
    () =>
      waitForSidecarReady({
        timeoutMs: 500,
        pollMs: 10,
        getConn: async () => ({
          port: 0,
          token: '',
          status: 'error',
          last_error: 'Sidecar crashed at boot',
        }),
      }),
    /Sidecar crashed at boot/,
  )
})

test('SidecarClient normalizes examples/response_headers/parse_errors and sends wire fields on updateStub', async () => {
  let capturedStubBody: Record<string, unknown> | null = null
  const client = new SidecarClient({
    getConnection: async () => ({ port: 18999, token: 'tok', status: 'running' }),
    fetchFn: async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/tree')) {
        return new Response(
          JSON.stringify({
            project: { name: 'Demo', code: 'demo' },
            directories: ['', 'orders'],
            apis: [
              {
                slug: 'get-orders',
                name: 'List Orders',
                method: 'get',
                path: '/orders',
                examples: [
                  {
                    slug: '01-default',
                    name: 'Default',
                    is_default: true,
                    status_code: 200,
                    response_headers: { 'X-Custom': 'yes' },
                    response_delay: 42,
                    response_format: 'json',
                    response_body: '{"orders":[]}',
                  },
                ],
              },
            ],
            parse_errors: [{ file_path: 'broken.json', error: 'Unexpected EOF' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/stubs/') && init?.method === 'PUT') {
        capturedStubBody = JSON.parse(String(init.body))
        return new Response(JSON.stringify(capturedStubBody), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      throw new Error(`Unexpected url: ${url}`)
    },
  })

  const tree = await client.getWorkspaceTree(1)
  assert.equal(tree.apis.length, 1)
  assert.equal(tree.apis[0].method, 'GET')
  assert.equal(tree.apis[0].stubs.length, 1)
  assert.deepEqual(tree.apis[0].stubs[0].headers, { 'X-Custom': 'yes' })
  assert.equal(tree.apis[0].stubs[0].delay_ms, 42)
  assert.equal(tree.apis[0].stubs[0].response_body, '{"orders":[]}')
  assert.deepEqual(tree.parse_errors, [{ file: 'broken.json', message: 'Unexpected EOF' }])

  await client.updateStub(1, 'get-orders', '01-default', {
    name: 'Updated',
    headers: { 'X-Saved': '1' },
    delay_ms: 15,
    response_body: '{"ok":true}',
  })
  assert.deepEqual((capturedStubBody as any).response_headers, { 'X-Saved': '1' })
  assert.equal((capturedStubBody as any).response_delay, 15)
})

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  clearMemoryConnectionOverride,
  setMemoryConnectionOverride,
  getSidecarConnection,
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

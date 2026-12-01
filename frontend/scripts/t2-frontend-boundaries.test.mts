import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createPinia, setActivePinia } from 'pinia'

import { PortConflictError, SidecarApiError, SidecarClient } from '../src/services/sidecarClient.ts'
import { useEditorDraftStore } from '../src/stores/editorDraft.ts'
import { clampDrawerHeight, clampSidebarWidth, computeVisibleServices } from '../src/stores/layout.ts'
import { buildCurlCommand, nextBackoffMs, useTrafficStore } from '../src/stores/traffic.ts'
import { persistEnvironmentWithSecrets } from '../src/utils/envSecrets.ts'
import { clearMemorySecretsFallback, deleteSecret, listSecretKeys, setSecret } from '../src/services/desktopBridge.ts'
import zhCN from '../src/i18n/zh-CN.ts'
import enUS from '../src/i18n/en-US.ts'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function walkVue(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkVue(p))
    else if (entry.name.endsWith('.vue')) out.push(p)
  }
  return out
}

test('T2-1: zero unsafe v-html directives in Vue components', () => {
  const files = walkVue(path.join(rootDir, 'src'))
  assert.ok(files.length >= 10)
  for (const f of files) {
    const content = fs.readFileSync(f, 'utf8')
    assert.equal(/\bv-html\b/.test(content), false, `Unsafe v-html found in ${path.relative(rootDir, f)}`)
  }
})

test('T2-2: SidecarClient malformed error body is truncated safely and never echoes tokens', async () => {
  const hugeErr = 'E'.repeat(1000)
  const client = new SidecarClient({
    getConnection: async () => ({ port: 19999, token: 'top-secret-tok', status: 'running' }),
    fetchFn: async () => new Response(hugeErr, { status: 500 }),
  })
  await assert.rejects(
    () => client.listWorkspaces(),
    (err: unknown) => {
      assert.ok(err instanceof SidecarApiError)
      assert.ok(err.message.length <= 300)
      assert.ok(!err.message.includes('top-secret-tok'))
      return true
    },
  )
})

test('T2-3: 409 non-PORT_IN_USE payload throws SidecarApiError cleanly rather than crashing', async () => {
  const client = new SidecarClient({
    getConnection: async () => ({ port: 19999, token: 'tok', status: 'running' }),
    fetchFn: async () => new Response(JSON.stringify({ detail: 'generic conflict' }), { status: 409 }),
  })
  await assert.rejects(
    () => client.startWorkspace(1),
    (err: unknown) => {
      assert.ok(!(err instanceof PortConflictError))
      assert.ok(err instanceof SidecarApiError)
      assert.equal(err.status, 409)
      return true
    },
  )
})

test('T2-4: dirty draft handles triple external reload race without losing user edit', () => {
  setActivePinia(createPinia())
  const store = useEditorDraftStore()
  store.loadFromApi({
    slug: 's1',
    name: 'S1',
    method: 'POST',
    path: '/orders',
    stubs: [{ slug: 'default', name: 'Default', is_default: true, status_code: 200, response_body: '{"v":0}' }],
  })
  store.updateBody('{"v":"user-wip"}')
  store.onWorkspaceReloaded({
    slug: 's1',
    name: 'S1',
    method: 'POST',
    path: '/orders',
    stubs: [{ slug: 'default', name: 'Default', is_default: true, status_code: 200, response_body: '{"v":1}' }],
  })
  store.onWorkspaceReloaded({
    slug: 's1',
    name: 'S1',
    method: 'POST',
    path: '/orders',
    stubs: [{ slug: 'default', name: 'Default', is_default: true, status_code: 200, response_body: '{"v":2}' }],
  })
  assert.equal(store.draft?.responseBody, '{"v":"user-wip"}')
  assert.equal(store.pendingExternalChange?.stubs[0]?.response_body, '{"v":2}')
})

test('T2-5: extreme resize values clamp within tier bounds and overflow preserves active item', () => {
  assert.equal(clampSidebarWidth(-999, 'compact'), 180)
  assert.equal(clampSidebarWidth(9999, 'ultrawide'), 420)
  assert.equal(clampDrawerHeight(-50, 900), 140)
  assert.equal(clampDrawerHeight(9999, 680), 272)

  const list = [10, 20, 30, 40].map((id) => ({ id }))
  const split = computeVisibleServices(list, 'compact', 40)
  assert.deepEqual(split.visible.map((x) => x.id), [40])
  assert.equal(split.overflow.length, 3)
})

test('T2-6: traffic ring buffer burst and buildCurlCommand single-quote escaping', () => {
  setActivePinia(createPinia())
  const store = useTrafficStore()
  for (let i = 0; i < 620; i++) {
    store.pushEvent({
      workspace_id: 1,
      method: 'GET',
      path: `/r/${i}`,
      status_code: 200,
      match_source: 'exact',
      latency_ms: 1,
    })
  }
  assert.equal(store.events.length, 500)
  assert.equal(nextBackoffMs(99), 30000)

  const curl = buildCurlCommand({
    workspace_id: 1,
    method: 'POST',
    path: "/test'quote",
    request_body: "{'a':'b'}",
    status_code: 200,
    match_source: 'exact',
    latency_ms: 1,
  })
  assert.ok(curl.includes("'\"'\"'"))
})

test('T2-7: special-char unicode secrets stay isolated from exported project JSON', async () => {
  clearMemorySecretsFallback()
  const rawSecret = `sec-"quoted"-'sq'-中文-\n-🔑`
  const res = await persistEnvironmentWithSecrets({
    workspaceCode: 'ws-1',
    env: { id: 'prod', name: 'Prod', variables: { ENV: 'prod' }, secret_keys: [] },
    secretValues: { TOKEN: rawSecret },
    bridge: { setSecret, deleteSecret, listSecretKeys },
  })
  const dumped = JSON.stringify(res.sanitizedEnv)
  assert.ok(!dumped.includes('quoted'))
  assert.ok(!dumped.includes('中文'))
  assert.deepEqual(res.sanitizedEnv.secret_keys, ['TOKEN'])
  clearMemorySecretsFallback()
})

function collectLeafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = []
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v as Record<string, unknown>, full))
    } else {
      keys.push(full)
    }
  }
  return keys.sort()
}

test('T2-8: zh-CN and en-US i18n dictionaries maintain 100% recursive key parity', () => {
  const zhKeys = collectLeafKeys(zhCN as unknown as Record<string, unknown>)
  const enKeys = collectLeafKeys(enUS as unknown as Record<string, unknown>)
  assert.deepEqual(zhKeys, enKeys)
  assert.ok(zhKeys.length >= 90)
})

test('T2-9: data-tauri-drag-region never wraps clickable service buttons in TopServiceBar.vue', () => {
  const topbar = fs.readFileSync(path.join(rootDir, 'src', 'components', 'TopServiceBar.vue'), 'utf8')
  assert.equal(/<div[^>]*class="bar-left"[^>]*data-tauri-drag-region/.test(topbar), false)
  assert.ok(/data-tauri-drag-region/.test(topbar))
})

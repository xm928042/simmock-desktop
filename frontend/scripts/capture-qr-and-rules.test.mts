import test from 'node:test'
import assert from 'node:assert/strict'
import { setActivePinia, createPinia } from 'pinia'
import { encodeQrSvg } from '../src/utils/qrSvg.ts'
import { useCaptureStore } from '../src/stores/capture.ts'
import { HostClient, createBrowserDemoTransport } from '../src/services/hostClient.ts'

test('encodeQrSvg produces valid matrix with finder and timing patterns for LAN cert URLs', () => {
  const shortUrl = 'http://192.168.1.24:8888/cert'
  const qr = encodeQrSvg(shortUrl, 2)
  assert.ok(qr.version >= 2 && qr.version <= 6)
  assert.equal(qr.size, 17 + 4 * qr.version)
  assert.equal(qr.viewBoxSize, qr.size + 4)
  assert.equal(qr.modules.length, qr.size)
  assert.ok(qr.svgPath.startsWith('M') && qr.svgPath.includes('h1v1h-1z'))

  // Top-left 7x7 finder outer border must be dark, inner ring light, 3x3 center dark.
  for (let i = 0; i < 7; i += 1) {
    assert.equal(qr.modules[0][i], true)
    assert.equal(qr.modules[6][i], true)
    assert.equal(qr.modules[i][0], true)
    assert.equal(qr.modules[i][6], true)
  }
  assert.equal(qr.modules[1][1], false)
  assert.equal(qr.modules[3][3], true)

  // Timing patterns alternate on row 6 and col 6 between finder separators.
  for (let i = 8; i < qr.size - 8; i += 1) {
    assert.equal(qr.modules[6][i], i % 2 === 0)
    assert.equal(qr.modules[i][6], i % 2 === 0)
  }

  // Mandatory dark module at (size - 8, 8).
  assert.equal(qr.modules[qr.size - 8][8], true)

  // Oversized payload fails cleanly rather than looping or silently truncating.
  assert.throws(() => encodeQrSvg('x'.repeat(200)), /exceeds supported 106-byte limit/)
})

test('capture store manages rewrite rules, LAN info, throttling, and hidden_hosts filtering', async () => {
  setActivePinia(createPinia())
  const store = useCaptureStore()
  const demo = new HostClient(createBrowserDemoTransport())
  store.setClient(demo)

  await store.hydrate()
  assert.deepEqual(store.rewriteRules, [])

  const saved = await store.saveRewriteRule({
    id: 'rw-demo-1',
    name: 'Mock Users',
    enabled: true,
    kind: 'map_local_mock',
    url_pattern: '*/api/users',
    is_regex: false,
    methods: ['GET'],
    target_url: null,
    local_file_path: null,
    mock_port: 9000,
    mock_path_override: null,
    actions: [],
    sort_order: 1,
  })
  assert.equal(saved, true)
  assert.equal(store.rewriteRules.length, 1)

  const lan = await store.refreshLanInfo()
  assert.ok(lan !== null && lan.cert_download_url.endsWith('/ca.crt'))

  const throttleOk = await store.setThrottleProfile('regular3g')
  assert.equal(throttleOk, true)
  assert.equal(store.settings.throttle_profile, 'regular3g')

  store.enqueueEntryBatch([
    {
      id: 'keep-1',
      seq_no: 1,
      scheme: 'https',
      host: 'api.app.test',
      port: 443,
      method: 'GET',
      path: '/orders',
      query_string: '',
      status_code: 200,
      content_type: 'application/json',
      resource_type: 'json',
      tls_state: 'mitm_decrypted',
      is_replay: false,
      intercepted_phase: null,
      error_code: null,
      request_size: 0,
      response_size: 42,
      duration_ms: 15,
      started_at_ms: Date.now(),
      req_truncated: false,
      resp_truncated: false,
      is_binary: false,
      matched_rule: 'Mock Users',
      ws_frame_count: 0,
    },
    {
      id: 'noise-1',
      seq_no: 2,
      scheme: 'https',
      host: 'telemetry.noise.test',
      port: 443,
      method: 'POST',
      path: '/beacon',
      query_string: '',
      status_code: 204,
      content_type: 'text/plain',
      resource_type: 'other',
      tls_state: 'mitm_decrypted',
      is_replay: false,
      intercepted_phase: null,
      error_code: null,
      request_size: 10,
      response_size: 0,
      duration_ms: 8,
      started_at_ms: Date.now(),
      req_truncated: false,
      resp_truncated: false,
      is_binary: false,
      matched_rule: null,
      ws_frame_count: 0,
    },
  ])
  store.flushBatchQueue()
  assert.equal(store.filteredEntries.length, 2)

  await store.hideHost('TELEMETRY.NOISE.TEST')
  assert.equal(store.filteredEntries.length, 1)
  assert.equal(store.filteredEntries[0].id, 'keep-1')
  assert.equal(store.domainTree.length, 1)

  await store.unhideHost('telemetry.noise.test')
  assert.equal(store.filteredEntries.length, 2)

  await store.hideHost('telemetry.noise.test')
  assert.equal(store.filteredEntries.length, 1)
  await store.clearHiddenHosts()
  assert.equal(store.filteredEntries.length, 2)

  await store.deleteRewriteRule('rw-demo-1')
  assert.equal(store.rewriteRules.length, 0)
  store.unsubscribeEvents()
})

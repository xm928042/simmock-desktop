import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setActivePinia, createPinia } from 'pinia'
import { encodeQrSvg } from '../src/utils/qrSvg.ts'
import {
  formatCustomThrottleCompactSummary,
  formatCustomThrottleSummary,
  parseCustomThrottleDraft,
} from '../src/utils/captureHelpers.ts'
import {
  CAPTURE_DEFAULT_SPLIT_LAYOUT,
  CAPTURE_UI_PREFS_STORAGE_KEY,
  useCaptureStore,
} from '../src/stores/capture.ts'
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

test('TrafficCaptureWorkbenchPane collapses domain tree grid track in horizontal, vertical, and narrow layouts', () => {
  const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const vueSource = fs.readFileSync(
    path.join(frontendRoot, 'src', 'components', 'capture', 'TrafficCaptureWorkbenchPane.vue'),
    'utf8',
  )

  assert.match(
    vueSource,
    /class="cap-main"\s+:class="\[`is-\$\{capture\.splitLayout\}`,\s*\{\s*'is-tree-hidden':\s*!capture\.showDomainTree\s*\}\]"/,
  )
  assert.match(vueSource, /data-testid="capture-tree-slot"/)
  assert.match(vueSource, /:inert="!capture\.showDomainTree \|\| undefined"/)
  assert.match(vueSource, /class="cap-tree-slot-inner"\s+data-sm-motion-preserve/)
  assert.match(
    vueSource,
    /\.cap-main\s*\{[\s\S]*grid-template-columns:\s*auto minmax\(380px,\s*1\.32fr\) minmax\(360px,\s*0\.88fr\);/,
  )
  assert.match(
    vueSource,
    /\.cap-main\.is-vertical\s*\{[\s\S]*grid-template-columns:\s*auto 1fr;/,
  )
  assert.match(
    vueSource,
    /\.cap-main\.is-vertical\s+\.cap-tree-slot\s*\{\s*grid-row:\s*1 \/ 3;\s*\}/,
  )
  assert.match(
    vueSource,
    /\.cap-tree-slot\.is-collapsed\s*\{\s*width:\s*0;/,
  )
  assert.match(
    vueSource,
    /\.cap-tree-slot\.is-animating\s*\{\s*transition:\s*width\s+240ms/,
  )
  assert.match(
    vueSource,
    /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.cap-tree-slot/,
  )
  assert.match(
    vueSource,
    /@container capture-shell \(max-width:\s*880px\)\s*\{\s*\.cap-main,\s*\.cap-main\.is-tree-hidden,\s*\.cap-main\.is-vertical,\s*\.cap-main\.is-vertical\.is-tree-hidden\s*\{\s*grid-template-columns:\s*1fr;/,
  )
  assert.match(
    vueSource,
    /@container capture-shell \(max-width:\s*880px\)[\s\S]*?\.cap-tree-slot,\s*\.cap-tree\s*\{\s*display:\s*none;\s*\}/,
  )
  const railSource = fs.readFileSync(
    path.join(frontendRoot, 'src', 'components', 'workbench', 'ActivityRail.vue'),
    'utf8',
  )
  const appSource = fs.readFileSync(path.join(frontendRoot, 'src', 'App.vue'), 'utf8')
  assert.match(railSource, /capture\.toggleDomainTree\(\)/)
  assert.match(appSource, /workbench\.activeModule === 'traffic_capture'/)
  assert.match(vueSource, /@click="capture\.toggleSplitLayout\(\)"/)
  const inspectorHeadMatch = /<div\s+class="cap-inspector-head"[^>]*>([\s\S]*?)<\/div>/.exec(
    vueSource,
  )
  assert.ok(inspectorHeadMatch, 'Expected .cap-inspector-head block')
  assert.match(inspectorHeadMatch[1], /data-testid="capture-split-layout-btn"/)
  const toolbarMatch = /<header\s+class="cap-toolbar">([\s\S]*?)<\/header>/.exec(vueSource)
  assert.ok(toolbarMatch, 'Expected <header class="cap-toolbar"> block')
  assert.equal(toolbarMatch[1].includes('capture-split-layout-btn'), false)
  assert.match(
    vueSource,
    /v-if="capture\.splitLayout === 'vertical'">\{\{ t\('capture\.inspector\.selectPromptVertical'\) \}\}<\/p>/,
  )
  assert.match(
    vueSource,
    /class="insp-placeholder--horizontal">\{\{ t\('capture\.inspector\.selectPrompt'\) \}\}<\/p>/,
  )
  assert.match(
    vueSource,
    /class="insp-placeholder--stacked">\{\{ t\('capture\.inspector\.selectPromptVertical'\) \}\}<\/p>/,
  )
  assert.match(
    vueSource,
    /\.insp-placeholder--stacked\s*\{\s*display:\s*none;\s*\}/,
  )
  assert.match(
    vueSource,
    /@container capture-shell \(max-width:\s*880px\)[\s\S]*?\.insp-placeholder--horizontal\s*\{\s*display:\s*none;\s*\}\s*\.insp-placeholder--stacked\s*\{\s*display:\s*block;\s*\}/,
  )
  assert.match(vueSource, /cap-split-icon-swap/)
  assert.match(vueSource, /cap-insp-stage/)
  assert.match(vueSource, /data-dock-stage/)
  assert.match(vueSource, /transform-origin:\s*100%\s+100%;/)
  assert.match(vueSource, /\.cap-inspector\.is-dock-animating/)
  assert.match(
    vueSource,
    /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.cap-split-icon-swap__layer[\s\S]*?\.cap-insp-stage-enter-active/,
  )
})

test('capture store defaults to vertical bottom layout and persists splitLayout & showDomainTree across restarts', () => {
  const storageMap = new Map<string, string>()
  const origLocal = (globalThis as Record<string, unknown>).localStorage
  ;(globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storageMap.set(k, v)
    },
    removeItem: (k: string) => {
      storageMap.delete(k)
    },
  }

  try {
    assert.equal(CAPTURE_DEFAULT_SPLIT_LAYOUT, 'vertical')

    // 1. Clean storage defaults to vertical (bottom) and visible domain tree
    setActivePinia(createPinia())
    const store1 = useCaptureStore()
    assert.equal(store1.splitLayout, 'vertical')
    assert.equal(store1.showDomainTree, true)

    // 2. Toggle/set actions persist strictly allowlisted keys only
    store1.toggleSplitLayout()
    assert.equal(store1.splitLayout, 'horizontal')
    store1.toggleDomainTree()
    assert.equal(store1.showDomainTree, false)

    assert.deepEqual(Array.from(storageMap.keys()), [CAPTURE_UI_PREFS_STORAGE_KEY])
    const saved = JSON.parse(storageMap.get(CAPTURE_UI_PREFS_STORAGE_KEY) ?? '{}') as Record<
      string,
      unknown
    >
    assert.deepEqual(Object.keys(saved).sort(), [
      'bookmarksExpanded',
      'showDomainTree',
      'splitLayout',
      'treeViewMode',
    ])
    assert.equal(saved.splitLayout, 'horizontal')
    assert.equal(saved.showDomainTree, false)
    assert.equal(saved.treeViewMode, 'host')
    assert.equal(saved.bookmarksExpanded, true)

    // 3. Fresh Pinia instance restores saved layout & domain tree state
    setActivePinia(createPinia())
    const store2 = useCaptureStore()
    assert.equal(store2.splitLayout, 'horizontal')
    assert.equal(store2.showDomainTree, false)

    store2.setSplitLayout('vertical')
    store2.setShowDomainTree(true)
    setActivePinia(createPinia())
    const store3 = useCaptureStore()
    assert.equal(store3.splitLayout, 'vertical')
    assert.equal(store3.showDomainTree, true)

    // 4. Corrupted JSON / invalid enum & types fall back safely
    storageMap.set(CAPTURE_UI_PREFS_STORAGE_KEY, '{not valid json')
    setActivePinia(createPinia())
    const store4 = useCaptureStore()
    assert.equal(store4.splitLayout, 'vertical')
    assert.equal(store4.showDomainTree, true)

    storageMap.set(
      CAPTURE_UI_PREFS_STORAGE_KEY,
      JSON.stringify({ splitLayout: 'diagonal', showDomainTree: 'no', extra: 'ignore' }),
    )
    setActivePinia(createPinia())
    const store5 = useCaptureStore()
    assert.equal(store5.splitLayout, 'vertical')
    assert.equal(store5.showDomainTree, true)

    // 5. Throwing localStorage implementation does not throw
    ;(globalThis as Record<string, unknown>).localStorage = {
      getItem: () => {
        throw new Error('storage blocked')
      },
      setItem: () => {
        throw new Error('storage blocked')
      },
    }
    setActivePinia(createPinia())
    const store6 = useCaptureStore()
    assert.equal(store6.splitLayout, 'vertical')
    assert.equal(store6.showDomainTree, true)
    assert.doesNotThrow(() => {
      store6.toggleSplitLayout()
      store6.toggleDomainTree()
    })
    assert.equal(store6.splitLayout, 'horizontal')
    assert.equal(store6.showDomainTree, false)
  } finally {
    ;(globalThis as Record<string, unknown>).localStorage = origLocal
  }
})

test('TrafficCaptureWorkbenchPane toolbar switches expose active styles, tooltips, aria-pressed, and i18n keys', () => {
  const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const vueSource = fs.readFileSync(
    path.join(frontendRoot, 'src', 'components', 'capture', 'TrafficCaptureWorkbenchPane.vue'),
    'utf8',
  )
  const zhSource = fs.readFileSync(path.join(frontendRoot, 'src', 'i18n', 'zh-CN.ts'), 'utf8')
  const enSource = fs.readFileSync(path.join(frontendRoot, 'src', 'i18n', 'en-US.ts'), 'utf8')

  const railSource = fs.readFileSync(
    path.join(frontendRoot, 'src', 'components', 'workbench', 'ActivityRail.vue'),
    'utf8',
  )

  const toolbarMatch = /<header\s+class="cap-toolbar">([\s\S]*?)<\/header>/.exec(vueSource)
  assert.ok(toolbarMatch, 'Expected <header class="cap-toolbar"> block')
  const toolbarHtml = toolbarMatch[1]

  const toggleTestIds = [
    'capture-recording-btn',
    'capture-auto-scroll-btn',
    'capture-sys-proxy-btn',
    'capture-https-mode-btn',
    'capture-intercept-req-btn',
    'capture-intercept-resp-btn',
  ]
  for (const testId of toggleTestIds) {
    const tagMatch = new RegExp(`<button\\b[^>]*data-testid="${testId}"[^>]*>`, 's').exec(toolbarHtml)
    assert.ok(tagMatch, `Expected toolbar button with data-testid="${testId}"`)
    assert.match(tagMatch[0], /:aria-pressed="/, `${testId} must bind :aria-pressed`)
    assert.match(tagMatch[0], /:title="/, `${testId} must bind :title`)
  }
  assert.equal(toolbarHtml.includes('capture-toggle-tree-btn'), false)
  assert.equal(toolbarHtml.includes('capture-split-layout-btn'), false)

  const railSidebarMatch = /<button\b[^>]*data-testid="rail-sidebar-toggle-btn"[^>]*>/s.exec(
    railSource,
  )
  assert.ok(railSidebarMatch, 'Expected rail-sidebar-toggle-btn in ActivityRail.vue')
  assert.match(railSidebarMatch[0], /:aria-pressed="/, 'rail-sidebar-toggle-btn must bind :aria-pressed')
  const railSidebarIdx = railSource.indexOf('data-testid="rail-sidebar-toggle-btn"')
  const railThemeIdx = railSource.indexOf('@click="handleToggleTheme"')
  assert.ok(
    railSidebarIdx > 0 && railThemeIdx > railSidebarIdx,
    'rail-sidebar-toggle-btn must appear above the theme toggle button',
  )

  // Keep icons aligned with top-prepended capture entries.
  assert.match(vueSource, /\bArrowUpToLine\b/)
  assert.equal(/\bArrowDownToLine\b/.test(vueSource), false)

  for (const selector of [
    '.cap-chip.is-active',
    '.cap-chip.is-ok',
    '.cap-chip.is-warn',
    '.cap-inspector-head',
    '.cap-split-btn',
    '.cap-status-dot',
  ]) {
    assert.ok(vueSource.includes(`${selector} {`), `Expected style rule for ${selector}`)
  }

  const requiredI18nKeys = [
    'startProxyTip',
    'stopProxyTip',
    'portTooltip',
    'systemProxyOnTip',
    'systemProxyOffTip',
    'caBadgeTip',
    'clientToolsBtn',
    'clientToolsTip',
    'launchBrowserDesc',
    'launchTerminalDesc',
    'mobileQrDesc',
    'mobileQrTip',
    'pauseRecordingTip',
    'resumeRecordingTip',
    'pauseRecordingIdleTip',
    'harShort',
    'harMenuTip',
    'toggleTreeShowTip',
    'toggleTreeHideTip',
    'paneTitle',
    'paneTitleBreakpoint',
    'breakpointScopeTip',
    'breakpointRulesTip',
    'rewriteRulesTip',
    'throttleTip',
    'resumeAllTip',
    'autoScrollOnTip',
    'autoScrollOffTip',
    'clearAllTip',
    'clearAllEmptyTip',
    'regexToggleTip',
    'protocolFilterTip',
    'typeFilterTip',
    'statusFilterTip',
    'methodFilterTip',
    'onlyReplayedTip',
    'onlyInterceptedTip',
    'hostFocusTip',
    'hiddenHostsTip',
    'resetTip',
  ]
  for (const key of requiredI18nKeys) {
    assert.match(zhSource, new RegExp(`\\b${key}:`), `Missing zh-CN i18n key: ${key}`)
    assert.match(enSource, new RegExp(`\\b${key}:`), `Missing en-US i18n key: ${key}`)
  }
})

test('TrafficCaptureWorkbenchPane merges contiguous selected domain tree nodes without inner borders', () => {
  const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const vueSource = fs.readFileSync(
    path.join(frontendRoot, 'src', 'components', 'capture', 'TrafficCaptureWorkbenchPane.vue'),
    'utf8',
  )

  assert.match(vueSource, /function isHostContiguousTop\(/)
  assert.match(vueSource, /function isHostContiguousBottom\(/)
  assert.match(vueSource, /'is-sel-cont-top': isHostContiguousTop\(node\.host, idx\)/)
  assert.match(vueSource, /'is-sel-cont-bottom': isHostContiguousBottom\(node\.host, idx\)/)

  assert.match(
    vueSource,
    /\.tree-node\.is-active\.is-sel-cont-bottom[\s\S]*?border-bottom-width:\s*0;[\s\S]*?border-bottom-left-radius:\s*0;[\s\S]*?border-bottom-right-radius:\s*0;/,
  )
  assert.match(
    vueSource,
    /\.tree-node\.is-active\.is-sel-cont-top[\s\S]*?border-top-width:\s*0;[\s\S]*?border-top-left-radius:\s*0;[\s\S]*?border-top-right-radius:\s*0;/,
  )
})

test('parseCustomThrottleDraft and formatCustomThrottleSummary validate bounds and format summaries', () => {
  assert.deepEqual(
    parseCustomThrottleDraft({ latencyMs: '', downloadKbps: '  ', uploadKbps: '0' }),
    { ok: true, value: { latencyMs: 0, downloadKbps: 0, uploadKbps: 0 } },
  )
  assert.deepEqual(
    parseCustomThrottleDraft({ latencyMs: '10000', downloadKbps: '100000', uploadKbps: '500' }),
    { ok: true, value: { latencyMs: 10000, downloadKbps: 100000, uploadKbps: 500 } },
  )
  assert.deepEqual(
    parseCustomThrottleDraft({ latencyMs: '10001', downloadKbps: '0', uploadKbps: '0' }),
    { ok: false, error: 'invalid_latency' },
  )
  assert.deepEqual(
    parseCustomThrottleDraft({ latencyMs: '-1', downloadKbps: '0', uploadKbps: '0' }),
    { ok: false, error: 'invalid_latency' },
  )
  assert.deepEqual(
    parseCustomThrottleDraft({ latencyMs: '12.5', downloadKbps: '0', uploadKbps: '0' }),
    { ok: false, error: 'invalid_latency' },
  )
  assert.deepEqual(
    parseCustomThrottleDraft({ latencyMs: '0', downloadKbps: '100001', uploadKbps: '0' }),
    { ok: false, error: 'invalid_download' },
  )
  assert.deepEqual(
    parseCustomThrottleDraft({ latencyMs: '0', downloadKbps: 'abc', uploadKbps: '0' }),
    { ok: false, error: 'invalid_download' },
  )
  assert.deepEqual(
    parseCustomThrottleDraft({ latencyMs: '0', downloadKbps: '0', uploadKbps: '100001' }),
    { ok: false, error: 'invalid_upload' },
  )

  assert.equal(
    formatCustomThrottleSummary({ latencyMs: 0, downloadKbps: 0, uploadKbps: 0 }),
    '',
  )
  assert.equal(
    formatCustomThrottleSummary({ latencyMs: 250, downloadKbps: 0, uploadKbps: 0 }),
    '250ms',
  )
  assert.equal(
    formatCustomThrottleSummary({ latencyMs: 120, downloadKbps: 750, uploadKbps: 250 }),
    '120ms · ↓750KB/s · ↑250KB/s',
  )
  assert.equal(
    formatCustomThrottleSummary({ latencyMs: 10000, downloadKbps: 100000, uploadKbps: 100000 }),
    '10000ms · ↓100000KB/s · ↑100000KB/s',
  )

  assert.equal(
    formatCustomThrottleCompactSummary({ latencyMs: 0, downloadKbps: 0, uploadKbps: 0 }),
    '',
  )
  assert.equal(
    formatCustomThrottleCompactSummary({ latencyMs: 250, downloadKbps: 0, uploadKbps: 0 }),
    '250ms',
  )
  assert.equal(
    formatCustomThrottleCompactSummary({ latencyMs: 0, downloadKbps: 100000, uploadKbps: 0 }),
    '↓100000KB/s',
  )
  assert.equal(
    formatCustomThrottleCompactSummary({ latencyMs: 0, downloadKbps: 0, uploadKbps: 100000 }),
    '↑100000KB/s',
  )
  assert.equal(
    formatCustomThrottleCompactSummary({ latencyMs: 10000, downloadKbps: 100000, uploadKbps: 100000 }),
    '10000ms · ↓100000/↑100000KB/s',
  )
})

test('capture store setCustomThrottle persists custom profile and clamps bounds atomically', async () => {
  setActivePinia(createPinia())
  const store = useCaptureStore()
  const demo = new HostClient(createBrowserDemoTransport())
  store.setClient(demo)
  await store.hydrate()

  const ok = await store.setCustomThrottle({
    latencyMs: 250,
    downloadKbps: 500,
    uploadKbps: 120,
  })
  assert.equal(ok, true)
  assert.equal(store.settings.throttle_profile, 'custom')
  assert.equal(store.settings.throttle_latency_ms, 250)
  assert.equal(store.settings.throttle_download_kbps, 500)
  assert.equal(store.settings.throttle_upload_kbps, 120)

  const clampedOk = await store.setCustomThrottle({
    latencyMs: 99999,
    downloadKbps: -5,
    uploadKbps: 999999,
  })
  assert.equal(clampedOk, true)
  assert.equal(store.settings.throttle_profile, 'custom')
  assert.equal(store.settings.throttle_latency_ms, 10000)
  assert.equal(store.settings.throttle_download_kbps, 0)
  assert.equal(store.settings.throttle_upload_kbps, 100000)
})

test('CaptureThrottlePopover is wired into TrafficCaptureWorkbenchPane with bilingual i18n keys', () => {
  const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const paneSource = fs.readFileSync(
    path.join(frontendRoot, 'src', 'components', 'capture', 'TrafficCaptureWorkbenchPane.vue'),
    'utf8',
  )
  const popoverSource = fs.readFileSync(
    path.join(frontendRoot, 'src', 'components', 'capture', 'CaptureThrottlePopover.vue'),
    'utf8',
  )
  const settingsSource = fs.readFileSync(
    path.join(frontendRoot, 'src', 'components', 'modals', 'SettingsModal.vue'),
    'utf8',
  )
  const zhSource = fs.readFileSync(path.join(frontendRoot, 'src', 'i18n', 'zh-CN.ts'), 'utf8')
  const enSource = fs.readFileSync(path.join(frontendRoot, 'src', 'i18n', 'en-US.ts'), 'utf8')

  assert.match(paneSource, /import CaptureThrottlePopover from '\.\/CaptureThrottlePopover\.vue'/)
  assert.match(paneSource, /<CaptureThrottlePopover[\s\S]*?@apply-custom="handleApplyCustomThrottle"/)
  assert.doesNotMatch(paneSource, /throttle-select/)
  assert.match(popoverSource, /data-testid="capture-throttle-trigger"/)
  assert.match(popoverSource, /data-testid="capture-throttle-popover"/)
  assert.match(popoverSource, /data-testid="capture-throttle-custom-form"/)
  assert.match(popoverSource, /data-testid="capture-throttle-latency-input"/)
  assert.match(popoverSource, /data-testid="capture-throttle-down-input"/)
  assert.match(popoverSource, /data-testid="capture-throttle-up-input"/)
  assert.match(popoverSource, /data-testid="capture-throttle-apply-btn"/)
  assert.match(popoverSource, /<Teleport to="body">/)
  assert.match(popoverSource, /align:\s*'center'/)
  assert.match(popoverSource, /bottom center/)
  assert.match(popoverSource, /top center/)
  assert.match(popoverSource, /throttle-divider/)
  assert.match(popoverSource, /throttle-option-check/)
  assert.match(settingsSource, /capture\.settings\.throttleCustomOnlyHint/)

  for (const key of [
    'throttlePanelLabel',
    'throttleCustomShort',
    'throttleCustomConfigure',
    'throttleCustomTitle',
    'throttleLatencyShort',
    'throttleDownShort',
    'throttleUpShort',
    'throttleCustomHint',
    'throttleCustomReset',
    'throttleCustomApply',
    'throttleCustomCancel',
    'throttleInvalidLatency',
    'throttleInvalidDownload',
    'throttleInvalidUpload',
    'throttleCustomApplied',
    'throttleCustomOnlyHint',
  ]) {
    assert.match(zhSource, new RegExp(`\\b${key}:`), `Missing zh-CN key: ${key}`)
    assert.match(enSource, new RegExp(`\\b${key}:`), `Missing en-US key: ${key}`)
  }
})

test('TrafficCaptureWorkbenchPane app column keeps flex layout without .truncate display collision', () => {
  const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const paneSource = fs.readFileSync(
    path.join(frontendRoot, 'src', 'components', 'capture', 'TrafficCaptureWorkbenchPane.vue'),
    'utf8',
  )

  const classMatches = [...paneSource.matchAll(/class="([^"]*)"/g)]
  for (const match of classMatches) {
    const tokens = match[1].split(/\s+/).filter(Boolean)
    assert.ok(
      !(tokens.includes('col-app') && tokens.includes('truncate')),
      `Element must not combine col-app and truncate classes: class="${match[1]}"`,
    )
  }

  assert.match(
    paneSource,
    /<span class="col-app" :title="rowAppLabel\(row\)">\s*<component :is="rowAppIcon\(row\)" :size="11" class="col-app-icon" aria-hidden="true" \/>\s*<span class="col-app-label truncate">\{\{ rowAppLabel\(row\) \}\}<\/span>\s*<\/span>/,
  )

  const colAppRule = paneSource.match(/^\.col-app\s*\{([^}]*)\}/m)
  assert.ok(colAppRule, 'Expected standalone .col-app CSS rule')
  assert.match(colAppRule[1], /display:\s*flex;/)
  assert.match(colAppRule[1], /align-items:\s*center;/)
  assert.match(colAppRule[1], /overflow:\s*hidden;/)

  const capRowColAppRule = paneSource.match(/^\.cap-row\s+\.col-app\s*\{([^}]*)\}/m)
  assert.ok(capRowColAppRule, 'Expected .cap-row .col-app CSS rule')
  assert.doesNotMatch(capRowColAppRule[1], /display\s*:/)
})

test('TrafficCaptureWorkbenchPane inspector actions stay single-row with grouped break and overflow menus', () => {
  const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const paneSource = fs.readFileSync(
    path.join(frontendRoot, 'src', 'components', 'capture', 'TrafficCaptureWorkbenchPane.vue'),
    'utf8',
  )
  const zhSource = fs.readFileSync(path.join(frontendRoot, 'src', 'i18n', 'zh-CN.ts'), 'utf8')
  const enSource = fs.readFileSync(path.join(frontendRoot, 'src', 'i18n', 'en-US.ts'), 'utf8')

  const inspActionsRule = paneSource.match(/^\.insp-actions\s*\{([^}]*)\}/m)
  assert.ok(inspActionsRule, 'Expected .insp-actions CSS rule')
  assert.match(inspActionsRule[1], /flex-wrap:\s*nowrap;/)

  const copyCurlMatch = /<button\b[^>]*data-testid="capture-insp-copy-curl-btn"[^>]*>/s.exec(paneSource)
  assert.ok(copyCurlMatch, 'Expected capture-insp-copy-curl-btn in inspector head')
  assert.match(copyCurlMatch[0], /:aria-label="/)

  const interceptMenuMatch =
    /<button\b(?:[^>"]|"[^"]*")*data-testid="capture-insp-intercept-menu-btn"(?:[^>"]|"[^"]*")*>/s.exec(
      paneSource,
    )
  assert.ok(interceptMenuMatch, 'Expected capture-insp-intercept-menu-btn')
  assert.match(interceptMenuMatch[0], /aria-haspopup="menu"/)
  assert.match(interceptMenuMatch[0], /:aria-expanded="interceptMenuOpen"/)

  const moreBtnMatch = /<button\b[^>]*data-testid="capture-insp-more-btn"[^>]*>/s.exec(paneSource)
  assert.ok(moreBtnMatch, 'Expected capture-insp-more-btn')
  assert.match(moreBtnMatch[0], /:aria-label="/)
  assert.match(moreBtnMatch[0], /aria-haspopup="menu"/)
  assert.match(moreBtnMatch[0], /:aria-expanded="moreActionsMenuOpen"/)

  for (const testId of [
    'capture-insp-intercept-req-btn',
    'capture-insp-intercept-resp-btn',
    'capture-map-local-mock-btn',
  ]) {
    assert.ok(paneSource.includes(`data-testid="${testId}"`), `Expected retained testid ${testId}`)
  }

  for (const key of [
    'interceptMenu',
    'interceptMenuTip',
    'interceptGroupTitle',
    'moreActions',
    'moreGroupAsset',
    'moreGroupExport',
  ]) {
    assert.match(zhSource, new RegExp(`\\b${key}:`), `Missing zh-CN key: ${key}`)
    assert.match(enSource, new RegExp(`\\b${key}:`), `Missing en-US key: ${key}`)
  }
})

function computeGridMinWidth(gridTemplateColumns: string, gapPx: number, paddingXPx: number): number {
  const tracks = gridTemplateColumns.trim().match(/minmax\([^)]+\)|[^\s]+/g) ?? []
  assert.ok(tracks.length > 0, `Expected non-empty grid-template-columns: "${gridTemplateColumns}"`)
  let trackSum = 0
  for (const track of tracks) {
    const minmaxMatch = track.match(/^minmax\(\s*(\d+(?:\.\d+)?)px\s*,/)
    if (minmaxMatch) {
      trackSum += Number(minmaxMatch[1])
      continue
    }
    const fixedMatch = track.match(/^(\d+(?:\.\d+)?)px$/)
    assert.ok(fixedMatch, `Unsupported grid track format: "${track}"`)
    trackSum += Number(fixedMatch[1])
  }
  return trackSum + (tracks.length - 1) * gapPx + paddingXPx * 2
}

test('TrafficCaptureWorkbenchPane table head, rows, and virtual spacer share synced min-width >= grid track sum across breakpoints', () => {
  const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const paneSource = fs.readFileSync(
    path.join(frontendRoot, 'src', 'components', 'capture', 'TrafficCaptureWorkbenchPane.vue'),
    'utf8',
  )

  const tablePaneMatch = paneSource.match(/^\.cap-table-pane\s*\{([^}]*)\}/m)
  assert.ok(tablePaneMatch, 'Expected base .cap-table-pane CSS rule')

  const headRowMatch = paneSource.match(/^\.cap-table-head,\s*\.cap-row\s*\{([^}]*)\}/m)
  assert.ok(headRowMatch, 'Expected base .cap-table-head, .cap-row CSS rule')
  assert.match(headRowMatch[1], /\bwidth:\s*100%;/)
  assert.match(headRowMatch[1], /\bmin-width:\s*var\(--cap-table-min-width\);/)

  const gapMatch = headRowMatch[1].match(/\bgap:\s*(\d+(?:\.\d+)?)px;/)
  const padMatch = headRowMatch[1].match(/\bpadding:\s*0\s+(\d+(?:\.\d+)?)px;/)
  assert.ok(gapMatch, 'Expected gap in px on .cap-table-head, .cap-row')
  assert.ok(padMatch, 'Expected horizontal padding in px on .cap-table-head, .cap-row')
  const gapPx = Number(gapMatch[1])
  const paddingXPx = Number(padMatch[1])

  const spacerMatch = paneSource.match(/^\.virtual-spacer\s*\{([^}]*)\}/m)
  assert.ok(spacerMatch, 'Expected .virtual-spacer CSS rule')
  assert.match(spacerMatch[1], /\bwidth:\s*100%;/)
  assert.match(spacerMatch[1], /\bmin-width:\s*var\(--cap-table-min-width\);/)

  const extractContainerBlock = (header: string): string => {
    const startIdx = paneSource.indexOf(header)
    assert.ok(startIdx >= 0, `Expected container query block: ${header}`)
    const braceOpen = paneSource.indexOf('{', startIdx)
    let depth = 0
    for (let i = braceOpen; i < paneSource.length; i += 1) {
      if (paneSource[i] === '{') depth += 1
      else if (paneSource[i] === '}') {
        depth -= 1
        if (depth === 0) return paneSource.slice(braceOpen + 1, i)
      }
    }
    throw new Error(`Unclosed container query block: ${header}`)
  }

  const verifyScope = (label: string, paneBlock: string, gridBlock: string) => {
    const minVarMatch = paneBlock.match(/--cap-table-min-width:\s*(\d+(?:\.\d+)?)px;/)
    assert.ok(minVarMatch, `Expected --cap-table-min-width in ${label}`)
    const declaredMin = Number(minVarMatch[1])

    const colsMatch = gridBlock.match(/grid-template-columns:\s*([^;]+);/)
    assert.ok(colsMatch, `Expected grid-template-columns in ${label}`)
    const computedMin = computeGridMinWidth(colsMatch[1], gapPx, paddingXPx)

    assert.ok(
      declaredMin >= computedMin,
      `${label}: --cap-table-min-width (${declaredMin}px) must be >= grid minimum width (${computedMin}px)`,
    )
    assert.doesNotMatch(
      gridBlock,
      /\bmin-width:\s*0\s*;/,
      `${label}: .cap-table-head, .cap-row must not override min-width to 0`,
    )
  }

  verifyScope('default (>=1200px)', tablePaneMatch[1], headRowMatch[1])

  const narrowBlock = extractContainerBlock('@container capture-shell (max-width: 880px)')
  const narrowPane = narrowBlock.match(/\.cap-table-pane\s*\{([^}]*)\}/)
  const narrowGrid = narrowBlock.match(/\.cap-table-head,\s*\.cap-row\s*\{([^}]*)\}/)
  assert.ok(narrowPane && narrowGrid, 'Expected .cap-table-pane and .cap-table-head, .cap-row in <=880px block')
  verifyScope('<=880px', narrowPane[1], narrowGrid[1])

  const midBlock = extractContainerBlock('@container capture-shell (min-width: 881px) and (max-width: 1199px)')
  const midPane = midBlock.match(/\.cap-table-pane\s*\{([^}]*)\}/)
  const midGrid = midBlock.match(/\.cap-table-head,\s*\.cap-row\s*\{([^}]*)\}/)
  assert.ok(midPane && midGrid, 'Expected .cap-table-pane and .cap-table-head, .cap-row in 881..1199px block')
  verifyScope('881..1199px', midPane[1], midGrid[1])

  const heldSelectedRule = paneSource.match(/^\.cap-row\.is-held\.is-selected,\s*\.cap-row\.is-held\.is-selected:hover\s*\{([^}]*)\}/m)
  assert.ok(heldSelectedRule, 'Expected .cap-row.is-held.is-selected rule')
  assert.match(heldSelectedRule[1], /inset\s+-1px\s+0\s+0\s+var\(--sm-warning-border\)/)

  const pendingSelectedRule = paneSource.match(/^\.cap-row--pending\.is-selected,\s*\.cap-row--pending\.is-selected:hover\s*\{([^}]*)\}/m)
  assert.ok(pendingSelectedRule, 'Expected .cap-row--pending.is-selected rule')
  assert.match(pendingSelectedRule[1], /inset\s+-1px\s+0\s+0\s+var\(--sm-warning-border\)/)
})

import { computed, ref, shallowRef } from 'vue'
import { defineStore } from 'pinia'
import { hostClient, type HostClient } from '../services/hostClient.ts'
import type {
  BreakpointScope,
  CaInfo,
  CaTrustState,
  CaptureBreakpointRule,
  CaptureEntryDetail,
  CaptureEntrySummary,
  CaptureLanInfo,
  CaptureRewriteRule,
  CaptureSettings,
  CaptureStatus,
  DesktopHostError,
  InterceptResolution,
  PendingIntercept,
  ReplayAdvancedReport,
  ReplayAdvancedRequest,
  ThrottleProfile,
  UnlistenFn,
} from '../types/host.ts'
import {
  buildDomainTree,
  buildEndpointBreakpointPattern,
  createDefaultCaptureFilter,
  filterCaptureEntries,
  findEndpointBreakpointRule,
  type CaptureClientFilter,
  type CaptureDomainNode,
} from '../utils/captureHelpers.ts'
import { parseHostError } from '../utils/hostError.ts'

const BATCH_FLUSH_MS = 50

const DEFAULT_SETTINGS: CaptureSettings = {
  port: 8888,
  bind_host: '127.0.0.1',
  auto_system_proxy: false,
  capture_loopback: false,
  upstream_proxy_mode: 'auto_follow_original',
  manual_upstream_proxy: null,
  https_decrypt_mode: 'all',
  decrypt_whitelist: [],
  decrypt_blacklist: [],
  bypass_domains: ['localhost', '127.0.0.1', '::1', '*.local'],
  allow_insecure_upstream: false,
  auto_bypass_https_when_ca_untrusted: true,
  breakpoint_timeout_secs: 120,
  breakpoint_max_body_bytes: 4 * 1024 * 1024,
  replay_skip_breakpoints: true,
  breakpoint_scope: 'all',
  breakpoint_skip_static_assets: false,
  memory_window_limit: 2000,
  sqlite_max_entries: 10000,
  body_preview_max_bytes: 2 * 1024 * 1024,
  clear_on_exit: false,
  redact_sensitive_on_export: true,
  throttle_profile: 'off',
  throttle_latency_ms: 0,
  throttle_download_kbps: 0,
  throttle_upload_kbps: 0,
  hidden_hosts: [],
}

const DEFAULT_STATUS: CaptureStatus = {
  running: false,
  port: 8888,
  bind_host: '127.0.0.1',
  recording_paused: false,
  system_proxy_enabled: false,
  active_upstream_proxy: null,
  breakpoints_enabled: false,
  intercept_request_enabled: false,
  intercept_response_enabled: false,
  breakpoint_scope: 'all',
  pending_intercept_count: 0,
  stale_proxy_snapshot: null,
  total_captured: 0,
  dropped_samples: 0,
  ca_trust_state: 'not_exported',
  https_mitm_active: false,
  sys_proxy_override_interface: null,
}

export const useCaptureStore = defineStore('capture', () => {
  let client: HostClient = hostClient
  let detailSeq = 0
  let batchTimer: ReturnType<typeof setTimeout> | null = null
  let pendingBatchQueue: CaptureEntrySummary[] = []
  let unlistenFns: UnlistenFn[] = []
  let subscribed = false

  // Shallow array ref avoids recursive Vue Proxy overhead on 2,000+ live rows.
  const entries = shallowRef<CaptureEntrySummary[]>([])
  const status = ref<CaptureStatus>({ ...DEFAULT_STATUS })
  const settings = ref<CaptureSettings>({ ...DEFAULT_SETTINGS })
  const caInfo = ref<CaInfo | null>(null)
  const breakpoints = ref<CaptureBreakpointRule[]>([])
  const rewriteRules = ref<CaptureRewriteRule[]>([])
  const lanInfo = ref<CaptureLanInfo | null>(null)
  const pendingIntercepts = ref<PendingIntercept[]>([])
  const selectedEntryId = ref<string | null>(null)
  const selectedDetail = shallowRef<CaptureEntryDetail | null>(null)
  const compareBaseDetail = shallowRef<CaptureEntryDetail | null>(null)
  const lastReplayReport = ref<ReplayAdvancedReport | null>(null)
  const filter = ref<CaptureClientFilter>(createDefaultCaptureFilter())

  const autoScroll = ref<boolean>(true)
  const splitLayout = ref<'horizontal' | 'vertical'>('horizontal')
  const showDomainTree = ref<boolean>(true)
  const certGuideOpen = ref<boolean>(false)
  const breakpointRulesModalOpen = ref<boolean>(false)
  const rewriteRulesModalOpen = ref<boolean>(false)
  const mobileQrModalOpen = ref<boolean>(false)
  const activeInterceptId = ref<string | null>(null)

  const loading = ref<boolean>(false)
  const busy = ref<boolean>(false)
  const lastError = ref<DesktopHostError | null>(null)
  const notice = ref<{ tone: 'success' | 'warning' | 'danger'; text: string } | null>(null)

  const hiddenHostSet = computed<Set<string>>(
    () => new Set((settings.value.hidden_hosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean)),
  )

  const visibleEntries = computed<CaptureEntrySummary[]>(() => {
    const hidden = hiddenHostSet.value
    if (hidden.size === 0) return entries.value
    return entries.value.filter((e) => !hidden.has(e.host.toLowerCase()))
  })

  const filteredEntries = computed<CaptureEntrySummary[]>(() =>
    filterCaptureEntries(visibleEntries.value, filter.value),
  )

  const domainTree = computed<CaptureDomainNode[]>(() => buildDomainTree(visibleEntries.value))

  const selectedSummary = computed<CaptureEntrySummary | null>(() => {
    if (!selectedEntryId.value) return null
    return entries.value.find((e) => e.id === selectedEntryId.value) ?? null
  })

  const activeIntercept = computed<PendingIntercept | null>(() => {
    if (pendingIntercepts.value.length === 0) return null
    if (activeInterceptId.value) {
      const match = pendingIntercepts.value.find((i) => i.intercept_id === activeInterceptId.value)
      if (match) return match
    }
    return pendingIntercepts.value[0]
  })

  function setClient(customClient: HostClient): void {
    client = customClient
  }

  function clearError(): void {
    lastError.value = null
  }

  function setNotice(tone: 'success' | 'warning' | 'danger', text: string): void {
    notice.value = { tone, text }
  }

  function clearNotice(): void {
    notice.value = null
  }

  function flushBatchQueue(): void {
    if (batchTimer !== null) {
      clearTimeout(batchTimer)
      batchTimer = null
    }
    if (pendingBatchQueue.length === 0) return
    const incoming = pendingBatchQueue
    pendingBatchQueue = []
    const existingIds = new Set(entries.value.map((e) => e.id))
    const uniqueNew: CaptureEntrySummary[] = []
    for (let i = incoming.length - 1; i >= 0; i -= 1) {
      const item = incoming[i]
      if (!existingIds.has(item.id)) {
        existingIds.add(item.id)
        uniqueNew.push(item)
      }
    }
    if (uniqueNew.length === 0) return
    const limit = settings.value.memory_window_limit || 2000
    const merged = [...uniqueNew, ...entries.value]
    if (merged.length > limit) {
      merged.length = limit
    }
    entries.value = merged
    status.value = {
      ...status.value,
      total_captured: Math.max(status.value.total_captured + uniqueNew.length, merged.length),
    }
  }

  function enqueueEntryBatch(batch: CaptureEntrySummary[]): void {
    if (batch.length === 0) return
    pendingBatchQueue.push(...batch)
    if (batchTimer === null) {
      batchTimer = setTimeout(flushBatchQueue, BATCH_FLUSH_MS)
    }
  }

  async function refreshPendingIntercepts(): Promise<void> {
    try {
      const list = await client.captureListPendingIntercepts()
      pendingIntercepts.value = list
      if (list.length === 0) {
        activeInterceptId.value = null
      } else if (!activeInterceptId.value || !list.some((i) => i.intercept_id === activeInterceptId.value)) {
        activeInterceptId.value = list[0].intercept_id
      }
    } catch {
      // Non-fatal in preview or teardown.
    }
  }

  async function hydrate(): Promise<void> {
    loading.value = true
    lastError.value = null
    try {
      const [st, cfg, rules, rwRules, list, ca] = await Promise.all([
        client.captureGetStatus(),
        client.captureGetSettings(),
        client.captureListBreakpoints(),
        client.captureListRewriteRules(),
        client.captureListEntries({ limit: settings.value.memory_window_limit }),
        client.captureGetCaInfo().catch(() => null),
      ])
      status.value = st
      settings.value = cfg
      breakpoints.value = rules
      rewriteRules.value = rwRules
      entries.value = list
      if (ca) caInfo.value = ca
      await refreshPendingIntercepts()
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
    } finally {
      loading.value = false
    }
  }

  async function subscribeEvents(): Promise<void> {
    if (subscribed) return
    subscribed = true
    const [u1, u2, u3] = await Promise.all([
      client.onCaptureEntryBatch((batch) => enqueueEntryBatch(batch)),
      client.onCaptureStatusChanged((nextStatus) => {
        status.value = nextStatus
      }),
      client.onCaptureInterceptPending(() => {
        void refreshPendingIntercepts()
      }),
    ])
    unlistenFns = [u1, u2, u3]
  }

  function unsubscribeEvents(): void {
    for (const fn of unlistenFns) {
      try {
        fn()
      } catch {
        // Ignore teardown error.
      }
    }
    unlistenFns = []
    subscribed = false
    if (batchTimer !== null) {
      clearTimeout(batchTimer)
      batchTimer = null
    }
  }

  async function toggleProxy(): Promise<boolean> {
    busy.value = true
    lastError.value = null
    try {
      status.value = status.value.running
        ? await client.captureStop()
        : await client.captureStart()
      return true
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return false
    } finally {
      busy.value = false
    }
  }

  async function toggleRecording(): Promise<boolean> {
    lastError.value = null
    try {
      status.value = await client.capturePauseRecording(!status.value.recording_paused)
      return true
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return false
    }
  }

  async function setSystemProxy(enabled: boolean): Promise<boolean> {
    busy.value = true
    lastError.value = null
    try {
      status.value = await client.captureSetSystemProxy(enabled)
      return true
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return false
    } finally {
      busy.value = false
    }
  }

  async function updateSettings(next: CaptureSettings): Promise<boolean> {
    busy.value = true
    lastError.value = null
    try {
      status.value = await client.captureUpdateSettings(next)
      settings.value = await client.captureGetSettings()
      return true
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return false
    } finally {
      busy.value = false
    }
  }

  async function quickUpdatePort(nextPort: number): Promise<boolean> {
    return updateSettings({ ...settings.value, port: nextPort })
  }

  async function detectUpstreamProxy(): Promise<string | null> {
    try {
      const detected = await client.captureDetectUpstreamProxy()
      status.value = await client.captureGetStatus()
      return detected
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return null
    }
  }

  async function restoreStaleProxy(): Promise<boolean> {
    busy.value = true
    lastError.value = null
    try {
      status.value = await client.captureRestoreStaleProxy()
      return true
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return false
    } finally {
      busy.value = false
    }
  }

  async function dismissStaleProxy(): Promise<boolean> {
    try {
      status.value = await client.captureDismissStaleProxy()
      return true
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return false
    }
  }

  async function refreshCaInfo(): Promise<CaInfo | null> {
    try {
      const info = await client.captureGetCaInfo()
      caInfo.value = info
      return info
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return null
    }
  }

  async function checkCaTrust(): Promise<CaTrustState> {
    const state = await client.captureCheckCaTrust()
    status.value = { ...status.value, ca_trust_state: state }
    if (caInfo.value) {
      caInfo.value = { ...caInfo.value, trust_state: state }
    }
    return state
  }

  async function regenerateCa(): Promise<CaInfo | null> {
    busy.value = true
    lastError.value = null
    try {
      const info = await client.captureRegenerateCa()
      caInfo.value = info
      status.value = { ...status.value, ca_trust_state: info.trust_state }
      return info
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return null
    } finally {
      busy.value = false
    }
  }

  async function exportCa(destPath: string): Promise<CaInfo | null> {
    lastError.value = null
    try {
      const info = await client.captureExportCa(destPath)
      caInfo.value = info
      return info
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return null
    }
  }

  async function addDomainRule(
    listKind: 'whitelist' | 'blacklist' | 'bypass',
    pattern: string,
  ): Promise<boolean> {
    lastError.value = null
    try {
      settings.value = await client.captureAddDomainRule(listKind, pattern)
      return true
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return false
    }
  }

  async function removeDomainRule(
    listKind: 'whitelist' | 'blacklist' | 'bypass',
    pattern: string,
  ): Promise<boolean> {
    lastError.value = null
    try {
      settings.value = await client.captureRemoveDomainRule(listKind, pattern)
      return true
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return false
    }
  }

  async function setBreakpointsEnabled(enabled: boolean): Promise<boolean> {
    lastError.value = null
    try {
      status.value = await client.captureSetBreakpointsEnabled(enabled)
      if (!enabled) {
        pendingIntercepts.value = []
        activeInterceptId.value = null
      }
      return true
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return false
    }
  }

  async function setInterceptModes(
    interceptRequest: boolean,
    interceptResponse: boolean,
    scope?: BreakpointScope,
  ): Promise<boolean> {
    lastError.value = null
    try {
      status.value = await client.captureSetInterceptModes(
        interceptRequest,
        interceptResponse,
        scope ?? null,
      )
      if (scope) {
        settings.value = { ...settings.value, breakpoint_scope: scope }
      }
      if (!interceptRequest && !interceptResponse) {
        pendingIntercepts.value = []
        activeInterceptId.value = null
      } else {
        await refreshPendingIntercepts()
      }
      return true
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return false
    }
  }

  async function toggleInterceptRequest(): Promise<boolean> {
    return setInterceptModes(
      !status.value.intercept_request_enabled,
      status.value.intercept_response_enabled,
    )
  }

  async function toggleInterceptResponse(): Promise<boolean> {
    return setInterceptModes(
      status.value.intercept_request_enabled,
      !status.value.intercept_response_enabled,
    )
  }

  async function setBreakpointScope(scope: BreakpointScope): Promise<boolean> {
    return setInterceptModes(
      status.value.intercept_request_enabled,
      status.value.intercept_response_enabled,
      scope,
    )
  }

  async function toggleEndpointIntercept(
    entry: CaptureEntrySummary,
    target: 'request' | 'response' | 'both',
  ): Promise<'added_req' | 'added_resp' | 'added_both' | 'updated' | 'removed' | null> {
    const existing = findEndpointBreakpointRule(breakpoints.value, entry)
    let nextReq = existing?.break_request ?? false
    let nextResp = existing?.break_response ?? false

    if (target === 'request') {
      nextReq = !(existing?.enabled && existing.break_request)
    } else if (target === 'response') {
      nextResp = !(existing?.enabled && existing.break_response)
    } else {
      const bothOn = Boolean(existing?.enabled && existing.break_request && existing.break_response)
      nextReq = !bothOn
      nextResp = !bothOn
    }

    if (!nextReq && !nextResp) {
      if (existing) {
        const ok = await deleteBreakpoint(existing.id)
        if (!ok) return null
      }
      return 'removed'
    }

    const pattern = buildEndpointBreakpointPattern(entry)
    const method = entry.method.trim().toUpperCase()
    const rule: CaptureBreakpointRule = {
      id: existing?.id ?? `bp-ep-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: `${method} ${entry.host}${entry.path || '/'}`,
      enabled: true,
      url_pattern: pattern,
      is_regex: false,
      methods: [method],
      break_request: nextReq,
      break_response: nextResp,
      status_filter: existing?.status_filter ?? null,
      sort_order: existing?.sort_order ?? 1,
    }
    const saved = await saveBreakpoint(rule)
    if (!saved) return null

    const wantReq = status.value.intercept_request_enabled || nextReq
    const wantResp = status.value.intercept_response_enabled || nextResp
    await setInterceptModes(wantReq, wantResp, 'rules_only')

    if (existing) return 'updated'
    if (nextReq && nextResp) return 'added_both'
    return nextReq ? 'added_req' : 'added_resp'
  }

  async function saveBreakpoint(rule: CaptureBreakpointRule): Promise<boolean> {
    lastError.value = null
    try {
      breakpoints.value = await client.captureSaveBreakpoint(rule)
      return true
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return false
    }
  }

  async function deleteBreakpoint(id: string): Promise<boolean> {
    lastError.value = null
    try {
      breakpoints.value = await client.captureDeleteBreakpoint(id)
      return true
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return false
    }
  }

  async function saveRewriteRule(rule: CaptureRewriteRule): Promise<boolean> {
    lastError.value = null
    try {
      rewriteRules.value = await client.captureSaveRewriteRule(rule)
      return true
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return false
    }
  }

  async function deleteRewriteRule(id: string): Promise<boolean> {
    lastError.value = null
    try {
      rewriteRules.value = await client.captureDeleteRewriteRule(id)
      return true
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return false
    }
  }

  async function refreshLanInfo(): Promise<CaptureLanInfo | null> {
    try {
      const info = await client.captureGetLanInfo()
      lanInfo.value = info
      return info
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return null
    }
  }

  async function setThrottleProfile(profile: ThrottleProfile): Promise<boolean> {
    return updateSettings({
      ...settings.value,
      throttle_profile: profile,
    })
  }

  async function hideHost(host: string): Promise<boolean> {
    const normalized = host.trim().toLowerCase()
    if (!normalized) return false
    const current = settings.value.hidden_hosts ?? []
    if (current.some((h) => h.trim().toLowerCase() === normalized)) {
      return true
    }
    const ok = await updateSettings({
      ...settings.value,
      hidden_hosts: [...current, normalized],
    })
    if (ok && filter.value.hostFocus?.toLowerCase() === normalized) {
      filter.value.hostFocus = null
    }
    return ok
  }

  async function unhideHost(host: string): Promise<boolean> {
    const normalized = host.trim().toLowerCase()
    const current = settings.value.hidden_hosts ?? []
    return updateSettings({
      ...settings.value,
      hidden_hosts: current.filter((h) => h.trim().toLowerCase() !== normalized),
    })
  }

  async function clearHiddenHosts(): Promise<boolean> {
    return updateSettings({
      ...settings.value,
      hidden_hosts: [],
    })
  }

  async function resolveIntercept(
    interceptId: string,
    resolution: InterceptResolution,
  ): Promise<boolean> {
    lastError.value = null
    try {
      await client.captureResolveIntercept(interceptId, resolution)
      await refreshPendingIntercepts()
      return true
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return false
    }
  }

  async function resumeAllIntercepts(): Promise<number> {
    try {
      const released = await client.captureResumeAllIntercepts()
      pendingIntercepts.value = []
      activeInterceptId.value = null
      status.value = { ...status.value, pending_intercept_count: 0 }
      return released
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return 0
    }
  }

  async function selectEntry(id: string | null): Promise<void> {
    selectedEntryId.value = id
    const seq = ++detailSeq
    if (!id) {
      selectedDetail.value = null
      return
    }
    try {
      const detail = await client.captureGetEntryDetail(id)
      if (seq !== detailSeq) return
      selectedDetail.value = detail
    } catch (err: unknown) {
      if (seq !== detailSeq) return
      lastError.value = parseHostError(err)
    }
  }

  async function replayEntry(entryId: string, skipBreakpoints?: boolean): Promise<CaptureEntryDetail | null> {
    busy.value = true
    lastError.value = null
    try {
      if (selectedDetail.value?.summary.id === entryId) {
        compareBaseDetail.value = selectedDetail.value
      }
      const skip = skipBreakpoints ?? settings.value.replay_skip_breakpoints
      const replayed = await client.captureReplayEntry(entryId, skip)
      enqueueEntryBatch([replayed.summary])
      flushBatchQueue()
      selectedEntryId.value = replayed.summary.id
      selectedDetail.value = replayed
      return replayed
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return null
    } finally {
      busy.value = false
    }
  }

  async function replayAdvanced(req: ReplayAdvancedRequest): Promise<ReplayAdvancedReport | null> {
    busy.value = true
    lastError.value = null
    try {
      const report = await client.captureReplayAdvanced(req)
      lastReplayReport.value = report
      return report
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return null
    } finally {
      busy.value = false
    }
  }

  async function deleteEntries(ids: string[]): Promise<number> {
    if (ids.length === 0) return 0
    try {
      const removed = await client.captureDeleteEntries(ids)
      const idSet = new Set(ids)
      entries.value = entries.value.filter((e) => !idSet.has(e.id))
      if (selectedEntryId.value && idSet.has(selectedEntryId.value)) {
        selectedEntryId.value = null
        selectedDetail.value = null
      }
      return removed
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return 0
    }
  }

  async function deleteEntriesByHost(host: string): Promise<number> {
    try {
      const removed = await client.captureDeleteEntriesByHost(host)
      const lower = host.toLowerCase()
      const selectedWasDeleted = selectedSummary.value?.host.toLowerCase() === lower
      entries.value = entries.value.filter((e) => e.host.toLowerCase() !== lower)
      if (selectedWasDeleted) {
        detailSeq += 1
        selectedEntryId.value = null
        selectedDetail.value = null
      }
      if (filter.value.hostFocus?.toLowerCase() === lower) {
        filter.value.hostFocus = null
      }
      return removed
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return 0
    }
  }

  async function clearEntries(): Promise<number> {
    try {
      const removed = await client.captureClearEntries()
      if (batchTimer !== null) {
        clearTimeout(batchTimer)
        batchTimer = null
      }
      detailSeq += 1
      entries.value = []
      pendingBatchQueue = []
      selectedEntryId.value = null
      selectedDetail.value = null
      compareBaseDetail.value = null
      lastReplayReport.value = null
      status.value = { ...status.value, total_captured: 0 }
      resetFilter()
      return removed
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return 0
    }
  }

  async function exportHar(
    ids: string[] | null,
    redactSensitive?: boolean,
  ): Promise<string | null> {
    lastError.value = null
    try {
      const redact = redactSensitive ?? settings.value.redact_sensitive_on_export
      return await client.captureExportHar(ids, null, redact)
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return null
    }
  }

  async function importHar(harJson: string): Promise<CaptureEntrySummary[] | null> {
    lastError.value = null
    try {
      const imported = await client.captureImportHar(harJson)
      if (imported.length > 0) {
        enqueueEntryBatch(imported)
        flushBatchQueue()
      }
      return imported
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return null
    }
  }

  async function launchCaptureBrowser(): Promise<string | null> {
    busy.value = true
    lastError.value = null
    try {
      const name = await client.captureLaunchBrowser()
      status.value = await client.captureGetStatus()
      return name
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return null
    } finally {
      busy.value = false
    }
  }

  async function launchCaptureTerminal(): Promise<string | null> {
    busy.value = true
    lastError.value = null
    try {
      const name = await client.captureLaunchTerminal()
      status.value = await client.captureGetStatus()
      return name
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return null
    } finally {
      busy.value = false
    }
  }

  function resetFilter(): void {
    filter.value = createDefaultCaptureFilter()
  }

  return {
    entries,
    filteredEntries,
    domainTree,
    status,
    settings,
    caInfo,
    breakpoints,
    rewriteRules,
    lanInfo,
    pendingIntercepts,
    activeIntercept,
    activeInterceptId,
    selectedEntryId,
    selectedSummary,
    selectedDetail,
    compareBaseDetail,
    lastReplayReport,
    filter,
    autoScroll,
    splitLayout,
    showDomainTree,
    certGuideOpen,
    breakpointRulesModalOpen,
    rewriteRulesModalOpen,
    mobileQrModalOpen,
    loading,
    busy,
    lastError,
    notice,
    setClient,
    clearError,
    setNotice,
    clearNotice,
    enqueueEntryBatch,
    flushBatchQueue,
    hydrate,
    subscribeEvents,
    unsubscribeEvents,
    refreshPendingIntercepts,
    toggleProxy,
    toggleRecording,
    setSystemProxy,
    updateSettings,
    quickUpdatePort,
    detectUpstreamProxy,
    restoreStaleProxy,
    dismissStaleProxy,
    refreshCaInfo,
    checkCaTrust,
    regenerateCa,
    exportCa,
    addDomainRule,
    removeDomainRule,
    setBreakpointsEnabled,
    setInterceptModes,
    toggleInterceptRequest,
    toggleInterceptResponse,
    setBreakpointScope,
    toggleEndpointIntercept,
    saveBreakpoint,
    deleteBreakpoint,
    saveRewriteRule,
    deleteRewriteRule,
    refreshLanInfo,
    setThrottleProfile,
    hideHost,
    unhideHost,
    clearHiddenHosts,
    resolveIntercept,
    resumeAllIntercepts,
    selectEntry,
    replayEntry,
    replayAdvanced,
    deleteEntries,
    deleteEntriesByHost,
    clearEntries,
    exportHar,
    importHar,
    launchCaptureBrowser,
    launchCaptureTerminal,
    resetFilter,
  }
})

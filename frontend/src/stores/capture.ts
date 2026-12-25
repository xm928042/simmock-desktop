import { computed, ref, shallowRef, watch } from 'vue'
import { acceptHMRUpdate, defineStore } from 'pinia'
import { hostClient, type HostClient } from '../services/hostClient.ts'
import type {
  BreakpointScope,
  CaInfo,
  CaTrustState,
  CaptureBookmark,
  CaptureBookmarkKind,
  CaptureBreakpointRule,
  CaptureEntryDetail,
  CaptureEntrySummary,
  CaptureLanInfo,
  CaptureRewriteRule,
  CaptureSettings,
  CaptureStatus,
  CaptureUndoMeta,
  CaptureUndoResult,
  DesktopHostError,
  InterceptResolution,
  PendingIntercept,
  ReplayAdvancedReport,
  ReplayAdvancedRequest,
  ThrottleProfile,
  UnlistenFn,
  UpstreamProxyProbeResult,
} from '../types/host.ts'
import {
  UNKNOWN_CAPTURE_APP_KEY,
  buildAppTree,
  buildDomainTree,
  buildEndpointBreakpointPattern,
  clearAllCaptureFacets,
  clearCaptureFacetCategory,
  createDefaultCaptureFilter,
  filterCaptureEntries,
  findEndpointBreakpointRule,
  normalizeCaptureAppKey,
  normalizeCaptureHostKey,
  resolveEntryAppKey,
  resolveEntryColorMark,
  toggleCaptureFacetValue,
  type CaptureAppNode,
  type CaptureClientFilter,
  type CaptureColorMark,
  type CaptureDomainNode,
  type CaptureFacetKey,
} from '../utils/captureHelpers.ts'
import { parseHostError } from '../utils/hostError.ts'

const BATCH_FLUSH_MS = 50
const UI_UNDO_META_LIMIT = 40
const MAX_COLOR_UNDO_STEPS = 50

export type CaptureSplitLayout = 'horizontal' | 'vertical'
export type CaptureTreeViewMode = 'host' | 'app'
export const CAPTURE_UI_PREFS_STORAGE_KEY = 'simmock.capture.uiPrefs'
export const CAPTURE_DEFAULT_SPLIT_LAYOUT: CaptureSplitLayout = 'vertical'

interface PersistedCaptureUiPrefs {
  splitLayout: CaptureSplitLayout
  showDomainTree: boolean
  treeViewMode: CaptureTreeViewMode
  bookmarksExpanded: boolean
}

function readPersistedCaptureUiPrefs(): Partial<PersistedCaptureUiPrefs> {
  try {
    if (typeof localStorage === 'undefined') return {}
    const raw = localStorage.getItem(CAPTURE_UI_PREFS_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const obj = parsed as Record<string, unknown>
    const out: Partial<PersistedCaptureUiPrefs> = {}
    if (obj.splitLayout === 'horizontal' || obj.splitLayout === 'vertical') {
      out.splitLayout = obj.splitLayout
    }
    if (typeof obj.showDomainTree === 'boolean') {
      out.showDomainTree = obj.showDomainTree
    }
    if (obj.treeViewMode === 'host' || obj.treeViewMode === 'app') {
      out.treeViewMode = obj.treeViewMode
    }
    if (typeof obj.bookmarksExpanded === 'boolean') {
      out.bookmarksExpanded = obj.bookmarksExpanded
    }
    return out
  } catch {
    return {}
  }
}

function writePersistedCaptureUiPrefs(prefs: PersistedCaptureUiPrefs): void {
  try {
    if (typeof localStorage === 'undefined') return
    // Allowlist strictly non-sensitive capture UI layout prefs only; never persist traffic or secrets.
    const safePayload: PersistedCaptureUiPrefs = {
      splitLayout: prefs.splitLayout === 'horizontal' ? 'horizontal' : 'vertical',
      showDomainTree: Boolean(prefs.showDomainTree),
      treeViewMode: prefs.treeViewMode === 'app' ? 'app' : 'host',
      bookmarksExpanded: Boolean(prefs.bookmarksExpanded),
    }
    localStorage.setItem(CAPTURE_UI_PREFS_STORAGE_KEY, JSON.stringify(safePayload))
  } catch {
    // Ignore restricted WebView / headless storage errors.
  }
}

interface CaptureUiUndoMeta {
  prevSelectedId: string | null
  prevSelectedIds: string[]
  prevSelectionAnchorId: string | null
  prevHostColors: Record<string, CaptureColorMark>
  prevEntryColors: Record<string, CaptureColorMark>
}

interface CaptureColorSnapshot {
  hostColors: Record<string, CaptureColorMark>
  entryColors: Record<string, CaptureColorMark>
  filterColors: CaptureColorMark[]
  filterOnlyMarked: boolean
}

type CaptureTimelineEntry =
  | { kind: 'backend'; meta: CaptureUndoMeta }
  | {
      kind: 'color'
      meta: CaptureUndoMeta
      before: CaptureColorSnapshot
      after: CaptureColorSnapshot
      restoreFilterOnToggle: boolean
    }

function mergeInFlightQueue(
  base: CaptureEntrySummary[],
  inFlight: CaptureEntrySummary[],
  limit: number,
): CaptureEntrySummary[] {
  if (inFlight.length === 0) {
    return base.length > limit ? base.slice(0, limit) : base
  }
  const byId = new Map<string, CaptureEntrySummary>()
  for (const item of base) {
    byId.set(item.id, item)
  }
  for (const item of inFlight) {
    if (!byId.has(item.id)) {
      byId.set(item.id, item)
    }
  }
  const merged = [...byId.values()].sort((a, b) => b.seq_no - a.seq_no)
  return merged.length > limit ? merged.slice(0, limit) : merged
}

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
  identify_client_app: true,
  hidden_apps: [],
  pinned_bookmarks: [],
}

const DEFAULT_STATUS: CaptureStatus = {
  running: false,
  port: 8888,
  bind_host: '127.0.0.1',
  recording_paused: false,
  system_proxy_enabled: false,
  active_upstream_proxy: null,
  upstream_proxy_error: null,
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
  can_undo: false,
  can_redo: false,
  next_undo: null,
  next_redo: null,
}

export const useCaptureStore = defineStore('capture', () => {
  let client: HostClient = hostClient
  let detailSeq = 0
  let batchTimer: ReturnType<typeof setTimeout> | null = null
  let pendingBatchQueue: CaptureEntrySummary[] = []
  let unlistenFns: UnlistenFn[] = []
  let subscribed = false
  let subscribeGen = 0
  let entryIdSet = new Set<string>()

  function rebuildEntryIdSet(list: CaptureEntrySummary[]): void {
    const next = new Set<string>()
    for (const item of list) {
      next.add(item.id)
    }
    entryIdSet = next
  }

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
  const selectedEntryIds = shallowRef<Set<string>>(new Set())
  const selectionAnchorId = ref<string | null>(null)
  const selectedDetail = shallowRef<CaptureEntryDetail | null>(null)
  const compareBaseDetail = shallowRef<CaptureEntryDetail | null>(null)
  const lastReplayReport = ref<ReplayAdvancedReport | null>(null)
  const filter = ref<CaptureClientFilter>(createDefaultCaptureFilter())
  // Session-only in-memory color marks (intentionally cleared on app restart).
  const hostColors = ref<Record<string, CaptureColorMark>>({})
  const entryColors = ref<Record<string, CaptureColorMark>>({})

  const initialUiPrefs = readPersistedCaptureUiPrefs()
  const autoScroll = ref<boolean>(true)
  const splitLayout = ref<CaptureSplitLayout>(
    initialUiPrefs.splitLayout ?? CAPTURE_DEFAULT_SPLIT_LAYOUT,
  )
  const showDomainTree = ref<boolean>(initialUiPrefs.showDomainTree ?? true)
  const treeViewMode = ref<CaptureTreeViewMode>(initialUiPrefs.treeViewMode ?? 'host')
  const bookmarksExpanded = ref<boolean>(initialUiPrefs.bookmarksExpanded ?? true)
  const expandedAppKeys = ref<Set<string>>(new Set())

  function persistUiPrefs(): void {
    writePersistedCaptureUiPrefs({
      splitLayout: splitLayout.value,
      showDomainTree: showDomainTree.value,
      treeViewMode: treeViewMode.value,
      bookmarksExpanded: bookmarksExpanded.value,
    })
  }

  function setTreeViewMode(mode: CaptureTreeViewMode): void {
    treeViewMode.value = mode
    persistUiPrefs()
  }

  function setBookmarksExpanded(expanded: boolean): void {
    bookmarksExpanded.value = expanded
    persistUiPrefs()
  }

  function toggleBookmarksExpanded(): void {
    setBookmarksExpanded(!bookmarksExpanded.value)
  }

  function setSplitLayout(layout: CaptureSplitLayout): void {
    splitLayout.value = layout
    persistUiPrefs()
  }

  function toggleSplitLayout(): void {
    setSplitLayout(splitLayout.value === 'horizontal' ? 'vertical' : 'horizontal')
  }

  function setShowDomainTree(visible: boolean): void {
    showDomainTree.value = visible
    persistUiPrefs()
  }

  function toggleDomainTree(visible?: boolean): void {
    setShowDomainTree(typeof visible === 'boolean' ? visible : !showDomainTree.value)
  }
  const certGuideOpen = ref<boolean>(false)
  const breakpointRulesModalOpen = ref<boolean>(false)
  const rewriteRulesModalOpen = ref<boolean>(false)
  const mobileQrModalOpen = ref<boolean>(false)
  const activeInterceptId = ref<string | null>(null)
  const tunBannerDismissed = ref<boolean>(false)
  const sysProxyOffBannerDismissed = ref<boolean>(false)
  const httpOnlyBannerDismissed = ref<boolean>(false)
  const upstreamErrorBannerDismissed = ref<boolean>(false)

  function dismissTunBanner(): void {
    tunBannerDismissed.value = true
  }

  function dismissSysProxyOffBanner(): void {
    sysProxyOffBannerDismissed.value = true
  }

  function dismissHttpOnlyBanner(): void {
    httpOnlyBannerDismissed.value = true
  }

  function dismissUpstreamErrorBanner(): void {
    upstreamErrorBannerDismissed.value = true
  }

  watch(
    () => [status.value.active_upstream_proxy, status.value.upstream_proxy_error ?? null] as const,
    ([proxy, err], [prevProxy, prevErr]) => {
      if (!proxy || !err || proxy !== prevProxy || err !== prevErr) {
        upstreamErrorBannerDismissed.value = false
      }
    },
    { flush: 'sync' },
  )

  watch(
    () => [status.value.system_proxy_enabled, status.value.sys_proxy_override_interface] as const,
    ([sysProxyEnabled, iface], [, prevIface]) => {
      if (!sysProxyEnabled || !iface || iface !== prevIface) {
        tunBannerDismissed.value = false
      }
    },
    { flush: 'sync' },
  )

  watch(
    () => [status.value.running, status.value.system_proxy_enabled] as const,
    ([running, sysProxyEnabled]) => {
      if (!running || sysProxyEnabled) {
        sysProxyOffBannerDismissed.value = false
      }
    },
    { flush: 'sync' },
  )

  watch(
    () => [status.value.running, status.value.https_mitm_active, settings.value.https_decrypt_mode] as const,
    ([running, mitmActive, decryptMode], [, , prevDecryptMode]) => {
      if (!running || mitmActive || decryptMode !== prevDecryptMode) {
        httpOnlyBannerDismissed.value = false
      }
    },
    { flush: 'sync' },
  )

  const loading = ref<boolean>(false)
  const busy = ref<boolean>(false)
  const undoBusy = ref<boolean>(false)
  const mutationSeq = ref<number>(0)
  const lastError = ref<DesktopHostError | null>(null)
  const notice = ref<{ tone: 'success' | 'warning' | 'danger'; text: string } | null>(null)

  const uiUndoMetaByStepId = new Map<number, CaptureUiUndoMeta>()
  const undoTimeline = ref<CaptureTimelineEntry[]>([])
  const redoTimeline = ref<CaptureTimelineEntry[]>([])
  const colorBranchInvalidatedBackendRedo = ref<boolean>(false)

  const canUndo = computed<boolean>(
    () => undoTimeline.value.length > 0 || Boolean(status.value.can_undo),
  )
  const canRedo = computed<boolean>(
    () =>
      redoTimeline.value.length > 0 ||
      (!colorBranchInvalidatedBackendRedo.value && Boolean(status.value.can_redo)),
  )
  const nextUndo = computed<CaptureUndoMeta | null>(() => {
    if (undoTimeline.value.length > 0) {
      return undoTimeline.value[undoTimeline.value.length - 1].meta
    }
    return status.value.next_undo ?? null
  })
  const nextRedo = computed<CaptureUndoMeta | null>(() => {
    if (redoTimeline.value.length > 0) {
      return redoTimeline.value[redoTimeline.value.length - 1].meta
    }
    if (colorBranchInvalidatedBackendRedo.value) return null
    return status.value.next_redo ?? null
  })
  const colorMarkCount = computed<number>(
    () => Object.keys(hostColors.value).length + Object.keys(entryColors.value).length,
  )
  const hasAnyColorMarks = computed<boolean>(() => colorMarkCount.value > 0)
  const hasOpenModal = computed<boolean>(
    () =>
      certGuideOpen.value ||
      breakpointRulesModalOpen.value ||
      rewriteRulesModalOpen.value ||
      mobileQrModalOpen.value,
  )

  function captureUiUndoMeta(): CaptureUiUndoMeta {
    return {
      prevSelectedId: selectedEntryId.value,
      prevSelectedIds: Array.from(selectedEntryIds.value),
      prevSelectionAnchorId: selectionAnchorId.value,
      prevHostColors: { ...hostColors.value },
      prevEntryColors: { ...entryColors.value },
    }
  }

  function recordUiUndoMeta(stepId: number, meta: CaptureUiUndoMeta): void {
    uiUndoMetaByStepId.delete(stepId)
    uiUndoMetaByStepId.set(stepId, meta)
    while (uiUndoMetaByStepId.size > UI_UNDO_META_LIMIT) {
      const oldestKey = uiUndoMetaByStepId.keys().next().value
      if (oldestKey === undefined) break
      uiUndoMetaByStepId.delete(oldestKey)
    }
  }

  function captureColorSnapshot(): CaptureColorSnapshot {
    return {
      hostColors: { ...hostColors.value },
      entryColors: { ...entryColors.value },
      filterColors: [...filter.value.colors],
      filterOnlyMarked: filter.value.onlyMarked,
    }
  }

  function applyColorSnapshot(snap: CaptureColorSnapshot, restoreFilter: boolean): void {
    hostColors.value = { ...snap.hostColors }
    if (entryIdSet.size > 0) {
      const nextEntryColors: Record<string, CaptureColorMark> = {}
      for (const [id, mark] of Object.entries(snap.entryColors)) {
        if (entryIdSet.has(id)) {
          nextEntryColors[id] = mark
        }
      }
      entryColors.value = nextEntryColors
    } else {
      entryColors.value = { ...snap.entryColors }
    }
    if (restoreFilter) {
      filter.value = {
        ...filter.value,
        colors: [...snap.filterColors],
        onlyMarked: snap.filterOnlyMarked,
      }
    }
  }

  function pushColorUndoStep(
    meta: CaptureUndoMeta,
    before: CaptureColorSnapshot,
    after: CaptureColorSnapshot,
    restoreFilterOnToggle = false,
  ): void {
    const next = [
      ...undoTimeline.value,
      {
        kind: 'color' as const,
        meta,
        before,
        after,
        restoreFilterOnToggle,
      },
    ]
    let colorCount = 0
    for (const item of next) {
      if (item.kind === 'color') colorCount += 1
    }
    while (colorCount > MAX_COLOR_UNDO_STEPS) {
      const oldestColorIdx = next.findIndex((item) => item.kind === 'color')
      if (oldestColorIdx < 0) break
      next.splice(oldestColorIdx, 1)
      colorCount -= 1
    }
    undoTimeline.value = next
    redoTimeline.value = []
    if (status.value.can_redo) {
      colorBranchInvalidatedBackendRedo.value = true
    }
  }

  function pushBackendUndoStep(meta: CaptureUndoMeta): void {
    undoTimeline.value = [...undoTimeline.value, { kind: 'backend', meta }]
    redoTimeline.value = []
    colorBranchInvalidatedBackendRedo.value = false
  }

  async function syncMutationUndoStatus(
    prevMeta: CaptureUiUndoMeta,
    fallbackMeta: CaptureUndoMeta,
    fallbackTotalCaptured: number,
  ): Promise<void> {
    mutationSeq.value += 1
    try {
      const latestStatus = await client.captureGetStatus()
      status.value = latestStatus
      const stepId = latestStatus.next_undo?.step_id
      if (stepId != null && stepId > 0) {
        recordUiUndoMeta(stepId, prevMeta)
        pushBackendUndoStep(latestStatus.next_undo!)
        return
      }
    } catch {
      // Fallback to optimistic status when transport omits captureGetStatus.
    }
    status.value = {
      ...status.value,
      total_captured: fallbackTotalCaptured,
      can_undo: true,
      can_redo: false,
      next_undo: fallbackMeta,
      next_redo: null,
    }
    pushBackendUndoStep(fallbackMeta)
  }

  const hiddenHostSet = computed<Set<string>>(
    () => new Set((settings.value.hidden_hosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean)),
  )

  const hiddenAppSet = computed<Set<string>>(
    () => new Set((settings.value.hidden_apps ?? []).map((a) => normalizeCaptureAppKey(a)).filter(Boolean)),
  )

  const visibleEntries = computed<CaptureEntrySummary[]>(() => {
    const hiddenHosts = hiddenHostSet.value
    const hiddenApps = hiddenAppSet.value
    if (hiddenHosts.size === 0 && hiddenApps.size === 0) return entries.value
    return entries.value.filter((e) => {
      if (hiddenHosts.size > 0 && hiddenHosts.has(normalizeCaptureHostKey(e.host))) return false
      if (hiddenApps.size > 0 && hiddenApps.has(normalizeCaptureAppKey(resolveEntryAppKey(e)))) {
        return false
      }
      return true
    })
  })

  const filteredEntries = computed<CaptureEntrySummary[]>(() =>
    filterCaptureEntries(visibleEntries.value, filter.value, {
      hostColors: hostColors.value,
      entryColors: entryColors.value,
    }),
  )

  const visibleSelectedIds = computed<string[]>(() =>
    filteredEntries.value
      .filter((e) => selectedEntryIds.value.has(e.id))
      .map((e) => e.id),
  )

  const selectedCount = computed<number>(() => visibleSelectedIds.value.length)

  const hasMultiSelection = computed<boolean>(() => visibleSelectedIds.value.length > 1)

  const hostSelectionAnchor = ref<string | null>(null)

  const focusedHosts = computed<string[]>(() => {
    const out: string[] = []
    const seen = new Set<string>()
    for (const h of filter.value.hostFocusList ?? []) {
      const key = normalizeCaptureHostKey(h)
      if (!key || seen.has(key)) continue
      seen.add(key)
      out.push(h)
    }
    if (filter.value.hostFocus) {
      const key = normalizeCaptureHostKey(filter.value.hostFocus)
      if (key && !seen.has(key)) {
        seen.add(key)
        out.push(filter.value.hostFocus)
      }
    }
    return out
  })

  const hasMultiHostFocus = computed<boolean>(() => focusedHosts.value.length > 1)

  function applyFocusedHosts(hosts: string[]): void {
    const deduped: string[] = []
    const seen = new Set<string>()
    for (const h of hosts) {
      const key = normalizeCaptureHostKey(h)
      if (!key || seen.has(key)) continue
      seen.add(key)
      deduped.push(h)
    }
    filter.value = {
      ...filter.value,
      hostFocus: deduped.length === 1 ? deduped[0] : null,
      hostFocusList: deduped,
    }
  }

  function removeFocusedHostKeys(hostKeys: Iterable<string>): void {
    const removeSet = new Set<string>()
    for (const raw of hostKeys) {
      const key = normalizeCaptureHostKey(raw)
      if (key) removeSet.add(key)
    }
    if (removeSet.size === 0) return
    const current = focusedHosts.value
    const next = current.filter((h) => !removeSet.has(normalizeCaptureHostKey(h)))
    if (next.length !== current.length) {
      applyFocusedHosts(next)
    }
    if (
      hostSelectionAnchor.value &&
      removeSet.has(normalizeCaptureHostKey(hostSelectionAnchor.value))
    ) {
      hostSelectionAnchor.value = next.length > 0 ? next[next.length - 1] : null
    }
  }

  function isHostFocused(host: string): boolean {
    const key = normalizeCaptureHostKey(host)
    if (!key) return false
    return focusedHosts.value.some((h) => normalizeCaptureHostKey(h) === key)
  }

  const activeBookmarkKey = ref<string | null>(null)

  function bookmarkCanonicalKey(kind: CaptureBookmarkKind, key: string): string {
    const norm = kind === 'host' ? normalizeCaptureHostKey(key) : normalizeCaptureAppKey(key)
    return `${kind}:${norm}`
  }

  function clearAllScopeFocus(): void {
    activeBookmarkKey.value = null
    applyFocusedHosts([])
    hostSelectionAnchor.value = null
    applyFocusedApps([])
    appSelectionAnchor.value = null
  }

  function selectHost(host: string | null): void {
    if (!host) {
      clearHostFocus()
      return
    }
    const key = normalizeCaptureHostKey(host)
    if (!key) return
    const current = focusedHosts.value
    if (
      !activeBookmarkKey.value &&
      focusedApps.value.length === 0 &&
      current.length === 1 &&
      normalizeCaptureHostKey(current[0]) === key
    ) {
      clearHostFocus()
      return
    }
    activeBookmarkKey.value = null
    applyFocusedApps([])
    appSelectionAnchor.value = null
    applyFocusedHosts([host])
    hostSelectionAnchor.value = host
  }

  function focusHostOnly(host: string): void {
    const key = normalizeCaptureHostKey(host)
    if (!key) return
    activeBookmarkKey.value = null
    applyFocusedApps([])
    appSelectionAnchor.value = null
    applyFocusedHosts([host])
    hostSelectionAnchor.value = host
  }

  function toggleFocusHost(host: string): void {
    const key = normalizeCaptureHostKey(host)
    if (!key) return
    activeBookmarkKey.value = null
    applyFocusedApps([])
    appSelectionAnchor.value = null
    const current = focusedHosts.value
    if (current.some((h) => normalizeCaptureHostKey(h) === key)) {
      const next = current.filter((h) => normalizeCaptureHostKey(h) !== key)
      applyFocusedHosts(next)
      if (
        hostSelectionAnchor.value &&
        normalizeCaptureHostKey(hostSelectionAnchor.value) === key
      ) {
        hostSelectionAnchor.value = next.length > 0 ? next[next.length - 1] : null
      }
      return
    }
    applyFocusedHosts([...current, host])
    hostSelectionAnchor.value = host
  }

  function selectHostRange(
    targetHost: string,
    orderedHosts: string[],
    additive = false,
  ): void {
    const targetKey = normalizeCaptureHostKey(targetHost)
    if (!targetKey) return
    activeBookmarkKey.value = null
    applyFocusedApps([])
    appSelectionAnchor.value = null
    const anchor =
      hostSelectionAnchor.value ??
      focusedHosts.value[focusedHosts.value.length - 1] ??
      null
    const anchorKey = anchor ? normalizeCaptureHostKey(anchor) : ''
    const targetIdx = orderedHosts.findIndex((h) => normalizeCaptureHostKey(h) === targetKey)
    const anchorIdx = anchorKey
      ? orderedHosts.findIndex((h) => normalizeCaptureHostKey(h) === anchorKey)
      : -1
    if (targetIdx < 0 || anchorIdx < 0) {
      focusHostOnly(targetHost)
      return
    }
    const lo = Math.min(anchorIdx, targetIdx)
    const hi = Math.max(anchorIdx, targetIdx)
    const base = additive ? [...focusedHosts.value] : []
    applyFocusedHosts([...base, ...orderedHosts.slice(lo, hi + 1)])
    if (!hostSelectionAnchor.value) {
      hostSelectionAnchor.value = orderedHosts[anchorIdx]
    }
  }

  function clearHostFocus(): void {
    activeBookmarkKey.value = null
    applyFocusedHosts([])
    hostSelectionAnchor.value = null
  }

  const appSelectionAnchor = ref<string | null>(null)

  const focusedApps = computed<string[]>(() => {
    const out: string[] = []
    const seen = new Set<string>()
    for (const a of filter.value.appFocusList ?? []) {
      const key = normalizeCaptureAppKey(a)
      if (!key || seen.has(key)) continue
      seen.add(key)
      out.push(a)
    }
    if (filter.value.appFocus) {
      const key = normalizeCaptureAppKey(filter.value.appFocus)
      if (key && !seen.has(key)) {
        seen.add(key)
        out.push(filter.value.appFocus)
      }
    }
    return out
  })

  const hasMultiAppFocus = computed<boolean>(() => focusedApps.value.length > 1)

  function applyFocusedApps(apps: string[]): void {
    const deduped: string[] = []
    const seen = new Set<string>()
    for (const a of apps) {
      const key = normalizeCaptureAppKey(a)
      if (!key || seen.has(key)) continue
      seen.add(key)
      deduped.push(a)
    }
    filter.value = {
      ...filter.value,
      appFocus: deduped.length === 1 ? deduped[0] : null,
      appFocusList: deduped,
    }
  }

  function removeFocusedAppKeys(appKeys: Iterable<string>): void {
    const removeSet = new Set<string>()
    for (const raw of appKeys) {
      const key = normalizeCaptureAppKey(raw)
      if (key) removeSet.add(key)
    }
    if (removeSet.size === 0) return
    const current = focusedApps.value
    const next = current.filter((a) => !removeSet.has(normalizeCaptureAppKey(a)))
    if (next.length !== current.length) {
      applyFocusedApps(next)
    }
    if (
      appSelectionAnchor.value &&
      removeSet.has(normalizeCaptureAppKey(appSelectionAnchor.value))
    ) {
      appSelectionAnchor.value = next.length > 0 ? next[next.length - 1] : null
    }
  }

  function isAppFocused(appKey: string): boolean {
    const key = normalizeCaptureAppKey(appKey)
    if (!key) return false
    return focusedApps.value.some((a) => normalizeCaptureAppKey(a) === key)
  }

  function selectApp(appKey: string | null): void {
    if (!appKey) {
      clearAppFocus()
      return
    }
    const key = normalizeCaptureAppKey(appKey)
    if (!key) return
    const current = focusedApps.value
    if (
      !activeBookmarkKey.value &&
      focusedHosts.value.length === 0 &&
      current.length === 1 &&
      normalizeCaptureAppKey(current[0]) === key
    ) {
      clearAppFocus()
      return
    }
    activeBookmarkKey.value = null
    applyFocusedHosts([])
    hostSelectionAnchor.value = null
    applyFocusedApps([appKey])
    appSelectionAnchor.value = appKey
  }

  function focusAppOnly(appKey: string): void {
    const key = normalizeCaptureAppKey(appKey)
    if (!key) return
    activeBookmarkKey.value = null
    applyFocusedHosts([])
    hostSelectionAnchor.value = null
    applyFocusedApps([appKey])
    appSelectionAnchor.value = appKey
  }

  function toggleFocusApp(appKey: string): void {
    const key = normalizeCaptureAppKey(appKey)
    if (!key) return
    activeBookmarkKey.value = null
    applyFocusedHosts([])
    hostSelectionAnchor.value = null
    const current = focusedApps.value
    if (current.some((a) => normalizeCaptureAppKey(a) === key)) {
      const next = current.filter((a) => normalizeCaptureAppKey(a) !== key)
      applyFocusedApps(next)
      if (
        appSelectionAnchor.value &&
        normalizeCaptureAppKey(appSelectionAnchor.value) === key
      ) {
        appSelectionAnchor.value = next.length > 0 ? next[next.length - 1] : null
      }
      return
    }
    applyFocusedApps([...current, appKey])
    appSelectionAnchor.value = appKey
  }

  function selectAppRange(
    targetApp: string,
    orderedApps: string[],
    additive = false,
  ): void {
    const targetKey = normalizeCaptureAppKey(targetApp)
    if (!targetKey) return
    activeBookmarkKey.value = null
    applyFocusedHosts([])
    hostSelectionAnchor.value = null
    const anchor =
      appSelectionAnchor.value ??
      focusedApps.value[focusedApps.value.length - 1] ??
      null
    const anchorKey = anchor ? normalizeCaptureAppKey(anchor) : ''
    const targetIdx = orderedApps.findIndex((a) => normalizeCaptureAppKey(a) === targetKey)
    const anchorIdx = anchorKey
      ? orderedApps.findIndex((a) => normalizeCaptureAppKey(a) === anchorKey)
      : -1
    if (targetIdx < 0 || anchorIdx < 0) {
      focusAppOnly(targetApp)
      return
    }
    const lo = Math.min(anchorIdx, targetIdx)
    const hi = Math.max(anchorIdx, targetIdx)
    const base = additive ? [...focusedApps.value] : []
    applyFocusedApps([...base, ...orderedApps.slice(lo, hi + 1)])
    if (!appSelectionAnchor.value) {
      appSelectionAnchor.value = orderedApps[anchorIdx]
    }
  }

  function clearAppFocus(): void {
    activeBookmarkKey.value = null
    applyFocusedApps([])
    appSelectionAnchor.value = null
  }

  function focusAppAndHost(appKey: string, host: string): void {
    const appNorm = normalizeCaptureAppKey(appKey)
    const hostNorm = normalizeCaptureHostKey(host)
    if (!appNorm || !hostNorm) return
    if (
      !activeBookmarkKey.value &&
      focusedApps.value.length === 1 &&
      focusedHosts.value.length === 1 &&
      normalizeCaptureAppKey(focusedApps.value[0]) === appNorm &&
      normalizeCaptureHostKey(focusedHosts.value[0]) === hostNorm
    ) {
      clearAllScopeFocus()
      return
    }
    activeBookmarkKey.value = null
    applyFocusedApps([appKey])
    applyFocusedHosts([host])
    appSelectionAnchor.value = appKey
    hostSelectionAnchor.value = host
  }

  function isAppExpanded(appKey: string): boolean {
    return expandedAppKeys.value.has(normalizeCaptureAppKey(appKey))
  }

  function setAppExpanded(appKey: string, expanded: boolean): void {
    const key = normalizeCaptureAppKey(appKey)
    if (!key) return
    const next = new Set(expandedAppKeys.value)
    if (expanded) {
      next.add(key)
    } else {
      next.delete(key)
    }
    expandedAppKeys.value = next
  }

  function toggleAppExpanded(appKey: string): void {
    setAppExpanded(appKey, !isAppExpanded(appKey))
  }

  const pinnedBookmarks = computed<CaptureBookmark[]>(() => settings.value.pinned_bookmarks ?? [])

  function isBookmarkPinned(kind: CaptureBookmarkKind, key: string): boolean {
    const norm = kind === 'host' ? normalizeCaptureHostKey(key) : normalizeCaptureAppKey(key)
    if (!norm) return false
    return pinnedBookmarks.value.some((bm) => {
      if (bm.kind !== kind) return false
      const bmNorm = kind === 'host' ? normalizeCaptureHostKey(bm.key) : normalizeCaptureAppKey(bm.key)
      return bmNorm === norm
    })
  }

  function isHostPinned(host: string): boolean {
    return isBookmarkPinned('host', host)
  }

  function isAppPinned(appKey: string): boolean {
    return isBookmarkPinned('app', appKey)
  }

  async function togglePinBookmark(
    kind: CaptureBookmarkKind,
    key: string,
    label: string,
  ): Promise<boolean> {
    const trimmedKey = key.trim()
    const norm = kind === 'host' ? normalizeCaptureHostKey(trimmedKey) : normalizeCaptureAppKey(trimmedKey)
    if (!norm) return false
    const current = settings.value.pinned_bookmarks ?? []
    const existingIdx = current.findIndex((bm) => {
      if (bm.kind !== kind) return false
      const bmNorm = kind === 'host' ? normalizeCaptureHostKey(bm.key) : normalizeCaptureAppKey(bm.key)
      return bmNorm === norm
    })
    const next =
      existingIdx >= 0
        ? current.filter((_, i) => i !== existingIdx)
        : [
            ...current,
            {
              kind,
              key: trimmedKey,
              label: label.trim() || trimmedKey,
            },
          ].slice(0, 100)
    return updateSettings({
      ...settings.value,
      pinned_bookmarks: next,
    })
  }

  async function togglePinHost(host: string): Promise<boolean> {
    return togglePinBookmark('host', host, host)
  }

  async function togglePinApp(appKey: string, label: string): Promise<boolean> {
    return togglePinBookmark('app', appKey, label)
  }

  async function removePinnedBookmark(kind: CaptureBookmarkKind, key: string): Promise<boolean> {
    const norm = kind === 'host' ? normalizeCaptureHostKey(key) : normalizeCaptureAppKey(key)
    const removedKey = bookmarkCanonicalKey(kind, key)
    const current = settings.value.pinned_bookmarks ?? []
    const next = current.filter((bm) => {
      if (bm.kind !== kind) return true
      const bmNorm = kind === 'host' ? normalizeCaptureHostKey(bm.key) : normalizeCaptureAppKey(bm.key)
      return bmNorm !== norm
    })
    const ok = await updateSettings({
      ...settings.value,
      pinned_bookmarks: next,
    })
    if (ok && activeBookmarkKey.value === removedKey) {
      activeBookmarkKey.value = null
    }
    return ok
  }

  function isBookmarkSelected(bm: CaptureBookmark): boolean {
    return activeBookmarkKey.value === bookmarkCanonicalKey(bm.kind, bm.key)
  }

  function activateBookmark(bm: CaptureBookmark): void {
    const bmKey = bookmarkCanonicalKey(bm.kind, bm.key)
    if (activeBookmarkKey.value === bmKey) {
      clearAllScopeFocus()
      return
    }
    activeBookmarkKey.value = bmKey
    if (bm.kind === 'host') {
      applyFocusedApps([])
      appSelectionAnchor.value = null
      applyFocusedHosts([bm.key])
      hostSelectionAnchor.value = bm.key
    } else {
      applyFocusedHosts([])
      hostSelectionAnchor.value = null
      applyFocusedApps([bm.key])
      appSelectionAnchor.value = bm.key
    }
  }

  function pruneSelectionToSet(allowedIds: Set<string>): void {
    const current = selectedEntryIds.value
    if (current.size > 0) {
      let changed = false
      const next = new Set<string>()
      for (const id of current) {
        if (allowedIds.has(id)) {
          next.add(id)
        } else {
          changed = true
        }
      }
      if (changed) {
        selectedEntryIds.value = next
      }
    }
    if (selectionAnchorId.value && !allowedIds.has(selectionAnchorId.value)) {
      selectionAnchorId.value = null
    }
    if (selectedEntryId.value && !allowedIds.has(selectedEntryId.value)) {
      detailSeq += 1
      selectedEntryId.value = null
      selectedDetail.value = null
    }
  }

  function removeIdsFromSelection(removedIds: Iterable<string>): void {
    const current = selectedEntryIds.value
    let next: Set<string> | null = null
    let anchorRemoved = false
    let focusRemoved = false
    for (const id of removedIds) {
      if (current.has(id)) {
        if (!next) next = new Set(current)
        next.delete(id)
      }
      if (selectionAnchorId.value === id) anchorRemoved = true
      if (selectedEntryId.value === id) focusRemoved = true
    }
    if (next) {
      selectedEntryIds.value = next
    }
    if (anchorRemoved) {
      selectionAnchorId.value = null
    }
    if (focusRemoved) {
      detailSeq += 1
      selectedEntryId.value = null
      selectedDetail.value = null
    }
  }

  const domainTree = computed<CaptureDomainNode[]>(() => buildDomainTree(visibleEntries.value))
  const appTree = computed<CaptureAppNode[]>(() => buildAppTree(visibleEntries.value))
  const appDisplayNameMap = computed<Record<string, string>>(() => {
    const map: Record<string, string> = {}
    for (const bm of pinnedBookmarks.value) {
      if (bm.kind === 'app') {
        map[normalizeCaptureAppKey(bm.key)] = bm.label
      }
    }
    for (const node of appTree.value) {
      map[normalizeCaptureAppKey(node.key)] = node.label
    }
    return map
  })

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
    const uniqueNew: CaptureEntrySummary[] = []
    for (let i = incoming.length - 1; i >= 0; i -= 1) {
      const item = incoming[i]
      if (!entryIdSet.has(item.id)) {
        entryIdSet.add(item.id)
        uniqueNew.push(item)
      }
    }
    if (uniqueNew.length === 0) return
    const limit = settings.value.memory_window_limit || 2000
    const merged = [...uniqueNew, ...entries.value]
    if (merged.length > limit) {
      merged.length = limit
      rebuildEntryIdSet(merged)
      const currentEntryColors = entryColors.value
      const currentKeys = Object.keys(currentEntryColors)
      if (currentKeys.length > 0) {
        let pruned = false
        const nextColors: Record<string, CaptureColorMark> = {}
        for (const id of currentKeys) {
          if (entryIdSet.has(id)) {
            nextColors[id] = currentEntryColors[id]
          } else {
            pruned = true
          }
        }
        if (pruned) {
          entryColors.value = nextColors
        }
      }
      pruneSelectionToSet(entryIdSet)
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
      const [st, cfg, rules, rwRules, ca] = await Promise.all([
        client.captureGetStatus(),
        client.captureGetSettings(),
        client.captureListBreakpoints(),
        client.captureListRewriteRules(),
        client.captureGetCaInfo().catch(() => null),
      ])
      status.value = st
      settings.value = cfg
      breakpoints.value = rules
      rewriteRules.value = rwRules
      if (ca) caInfo.value = ca
      const list = await client.captureListEntries({ limit: cfg.memory_window_limit })
      const inFlight = pendingBatchQueue
      pendingBatchQueue = []
      if (batchTimer !== null) {
        clearTimeout(batchTimer)
        batchTimer = null
      }
      const merged = mergeInFlightQueue(list, inFlight, cfg.memory_window_limit || 2000)
      entries.value = merged
      rebuildEntryIdSet(merged)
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
    const gen = ++subscribeGen
    const fns = await Promise.all([
      client.onCaptureEntryBatch((batch) => enqueueEntryBatch(batch)),
      client.onCaptureStatusChanged((nextStatus) => {
        status.value = nextStatus
        if (!nextStatus.running || nextStatus.pending_intercept_count === 0) {
          pendingIntercepts.value = []
          activeInterceptId.value = null
        }
      }),
      client.onCaptureInterceptPending(() => {
        void refreshPendingIntercepts()
      }),
    ])
    if (gen !== subscribeGen || !subscribed) {
      for (const fn of fns) {
        try {
          fn()
        } catch {
          // Ignore teardown error.
        }
      }
      return
    }
    unlistenFns = fns
  }

  function unsubscribeEvents(): void {
    subscribeGen += 1
    for (const fn of unlistenFns) {
      try {
        fn()
      } catch {
        // Ignore teardown error.
      }
    }
    unlistenFns = []
    subscribed = false
    pendingBatchQueue = []
    if (batchTimer !== null) {
      clearTimeout(batchTimer)
      batchTimer = null
    }
  }

  async function toggleProxy(): Promise<boolean> {
    busy.value = true
    lastError.value = null
    try {
      const next = status.value.running
        ? await client.captureStop()
        : await client.captureStart()
      status.value = next
      if (!next.running) {
        pendingIntercepts.value = []
        activeInterceptId.value = null
      }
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
      const persisted = await client.captureGetSettings()
      settings.value = persisted
      const limit = persisted.memory_window_limit || 2000
      if (entries.value.length > limit) {
        const trimmed = entries.value.slice(0, limit)
        entries.value = trimmed
        rebuildEntryIdSet(trimmed)
        pruneSelectionToSet(entryIdSet)
      }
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

  async function probeUpstreamProxy(proxyUrl?: string | null): Promise<UpstreamProxyProbeResult> {
    const res = await client.captureProbeUpstreamProxy(proxyUrl)
    if (proxyUrl == null) {
      status.value = await client.captureGetStatus()
    }
    return res
  }

  async function switchUpstreamToDirect(): Promise<boolean> {
    const ok = await updateSettings({ ...settings.value, upstream_proxy_mode: 'direct' })
    if (ok) {
      upstreamErrorBannerDismissed.value = false
    }
    return ok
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
    try {
      const state = await client.captureCheckCaTrust()
      status.value = { ...status.value, ca_trust_state: state }
      if (caInfo.value) {
        caInfo.value = { ...caInfo.value, trust_state: state }
      }
      return state
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return status.value.ca_trust_state
    }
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

  async function setCustomThrottle(params: {
    latencyMs: number
    downloadKbps: number
    uploadKbps: number
  }): Promise<boolean> {
    const clamp = (raw: number, max: number): number => {
      const n = Math.round(Number(raw))
      if (!Number.isFinite(n) || n < 0) return 0
      return Math.min(max, n)
    }
    return updateSettings({
      ...settings.value,
      throttle_profile: 'custom',
      throttle_latency_ms: clamp(params.latencyMs, 10_000),
      throttle_download_kbps: clamp(params.downloadKbps, 100_000),
      throttle_upload_kbps: clamp(params.uploadKbps, 100_000),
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
    if (ok) {
      removeFocusedHostKeys([normalized])
      const hiddenIds = entries.value
        .filter((e) => e.host.toLowerCase() === normalized)
        .map((e) => e.id)
      if (hiddenIds.length > 0) {
        removeIdsFromSelection(hiddenIds)
      }
      if (selectedSummary.value?.host.toLowerCase() === normalized) {
        detailSeq += 1
        selectedEntryId.value = null
        selectedDetail.value = null
      }
    }
    return ok
  }

  async function hideHosts(hosts: string[]): Promise<boolean> {
    const toHide: string[] = []
    const hideSet = new Set<string>()
    for (const raw of hosts) {
      const norm = normalizeCaptureHostKey(raw)
      if (!norm || hideSet.has(norm)) continue
      hideSet.add(norm)
      toHide.push(norm)
    }
    if (toHide.length === 0) return false
    const current = settings.value.hidden_hosts ?? []
    const existingSet = new Set(current.map((h) => normalizeCaptureHostKey(h)).filter(Boolean))
    const merged = [...current]
    let added = false
    for (const h of toHide) {
      if (!existingSet.has(h)) {
        existingSet.add(h)
        merged.push(h)
        added = true
      }
    }
    const ok = added
      ? await updateSettings({ ...settings.value, hidden_hosts: merged })
      : true
    if (ok) {
      removeFocusedHostKeys(toHide)
      const hiddenIds = entries.value
        .filter((e) => hideSet.has(normalizeCaptureHostKey(e.host)))
        .map((e) => e.id)
      if (hiddenIds.length > 0) {
        removeIdsFromSelection(hiddenIds)
      }
      if (selectedSummary.value && hideSet.has(normalizeCaptureHostKey(selectedSummary.value.host))) {
        detailSeq += 1
        selectedEntryId.value = null
        selectedDetail.value = null
      }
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

  async function hideApps(appKeys: string[]): Promise<boolean> {
    const toHide: string[] = []
    const hideSet = new Set<string>()
    for (const raw of appKeys) {
      const norm = normalizeCaptureAppKey(raw)
      if (!norm || hideSet.has(norm)) continue
      hideSet.add(norm)
      toHide.push(raw.trim() || UNKNOWN_CAPTURE_APP_KEY)
    }
    if (toHide.length === 0) return false
    const current = settings.value.hidden_apps ?? []
    const existingSet = new Set(current.map((a) => normalizeCaptureAppKey(a)).filter(Boolean))
    const merged = [...current]
    let added = false
    for (const raw of toHide) {
      const norm = normalizeCaptureAppKey(raw)
      if (!existingSet.has(norm)) {
        existingSet.add(norm)
        merged.push(raw)
        added = true
      }
    }
    const ok = added
      ? await updateSettings({ ...settings.value, hidden_apps: merged.slice(0, 200) })
      : true
    if (ok) {
      removeFocusedAppKeys(hideSet)
      const hiddenIds = entries.value
        .filter((e) => hideSet.has(normalizeCaptureAppKey(resolveEntryAppKey(e))))
        .map((e) => e.id)
      if (hiddenIds.length > 0) {
        removeIdsFromSelection(hiddenIds)
      }
      if (
        selectedSummary.value &&
        hideSet.has(normalizeCaptureAppKey(resolveEntryAppKey(selectedSummary.value)))
      ) {
        detailSeq += 1
        selectedEntryId.value = null
        selectedDetail.value = null
      }
    }
    return ok
  }

  async function hideApp(appKey: string): Promise<boolean> {
    return hideApps([appKey])
  }

  async function unhideApp(appKey: string): Promise<boolean> {
    const norm = normalizeCaptureAppKey(appKey)
    const current = settings.value.hidden_apps ?? []
    return updateSettings({
      ...settings.value,
      hidden_apps: current.filter((a) => normalizeCaptureAppKey(a) !== norm),
    })
  }

  async function clearHiddenApps(): Promise<boolean> {
    return updateSettings({
      ...settings.value,
      hidden_apps: [],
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

  async function loadFocusedEntryDetail(id: string | null): Promise<void> {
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

  function isEntrySelected(entryId: string): boolean {
    return selectedEntryIds.value.has(entryId)
  }

  async function selectEntry(id: string | null): Promise<void> {
    selectedEntryIds.value = id ? new Set([id]) : new Set()
    selectionAnchorId.value = id
    await loadFocusedEntryDetail(id)
  }

  async function toggleSelectEntry(id: string): Promise<void> {
    const next = new Set(selectedEntryIds.value)
    if (next.has(id)) {
      next.delete(id)
      selectedEntryIds.value = next
      if (selectedEntryId.value === id) {
        const remaining = Array.from(next)
        const nextFocus = remaining.length > 0 ? remaining[remaining.length - 1] : null
        if (selectionAnchorId.value === id) {
          selectionAnchorId.value = nextFocus
        }
        await loadFocusedEntryDetail(nextFocus)
      } else if (selectionAnchorId.value === id) {
        selectionAnchorId.value = selectedEntryId.value
      }
      return
    }
    next.add(id)
    selectedEntryIds.value = next
    selectionAnchorId.value = id
    await loadFocusedEntryDetail(id)
  }

  async function selectEntryRange(
    targetId: string,
    orderedEntries?: CaptureEntrySummary[],
    additive = false,
  ): Promise<void> {
    const list = orderedEntries ?? filteredEntries.value
    const anchorId = selectionAnchorId.value ?? selectedEntryId.value
    const targetIdx = list.findIndex((e) => e.id === targetId)
    const anchorIdx = anchorId ? list.findIndex((e) => e.id === anchorId) : -1
    if (targetIdx < 0 || anchorIdx < 0) {
      await selectEntry(targetId)
      return
    }
    const lo = Math.min(anchorIdx, targetIdx)
    const hi = Math.max(anchorIdx, targetIdx)
    const next = additive ? new Set(selectedEntryIds.value) : new Set<string>()
    for (let i = lo; i <= hi; i += 1) {
      next.add(list[i].id)
    }
    selectedEntryIds.value = next
    if (!selectionAnchorId.value) {
      selectionAnchorId.value = list[anchorIdx].id
    }
    await loadFocusedEntryDetail(targetId)
  }

  async function selectAllFiltered(): Promise<void> {
    const list = filteredEntries.value
    if (list.length === 0) return
    const next = new Set(list.map((e) => e.id))
    selectedEntryIds.value = next
    if (!selectedEntryId.value || !next.has(selectedEntryId.value)) {
      const firstId = list[0].id
      selectionAnchorId.value = firstId
      await loadFocusedEntryDetail(firstId)
    } else if (!selectionAnchorId.value || !next.has(selectionAnchorId.value)) {
      selectionAnchorId.value = selectedEntryId.value
    }
  }

  function clearSelection(): void {
    detailSeq += 1
    selectedEntryIds.value = new Set()
    selectionAnchorId.value = null
    selectedEntryId.value = null
    selectedDetail.value = null
  }

  async function replayEntry(entryId: string, skipBreakpoints?: boolean): Promise<CaptureEntryDetail | null> {
    busy.value = true
    lastError.value = null
    try {
      if (selectedDetail.value?.summary.id === entryId) {
        compareBaseDetail.value = selectedDetail.value
      } else {
        try {
          const base = await client.captureGetEntryDetail(entryId)
          if (base) compareBaseDetail.value = base
        } catch {
          // Non-fatal if source detail cannot be fetched for diff.
        }
      }
      const skip = skipBreakpoints ?? settings.value.replay_skip_breakpoints
      const replayed = await client.captureReplayEntry(entryId, skip)
      enqueueEntryBatch([replayed.summary])
      flushBatchQueue()
      detailSeq += 1
      selectedEntryId.value = replayed.summary.id
      selectedEntryIds.value = new Set([replayed.summary.id])
      selectionAnchorId.value = replayed.summary.id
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

  async function deleteEntries(
    ids: string[],
    options?: { clearHostKeys?: string[] },
  ): Promise<number> {
    if (ids.length === 0 || undoBusy.value) return 0
    const prevMeta = captureUiUndoMeta()
    try {
      const removed = await client.captureDeleteEntries(ids)
      const idSet = new Set(ids)
      const remaining = entries.value.filter((e) => !idSet.has(e.id))
      entries.value = remaining
      rebuildEntryIdSet(remaining)
      if (pendingBatchQueue.length > 0) {
        pendingBatchQueue = pendingBatchQueue.filter((e) => !idSet.has(e.id))
      }
      if (options?.clearHostKeys?.length) {
        const hostKeySet = new Set(
          options.clearHostKeys.map((h) => normalizeCaptureHostKey(h)).filter(Boolean),
        )
        if (hostKeySet.size > 0 && Object.keys(hostColors.value).length > 0) {
          const nextHostColors = { ...hostColors.value }
          let hostChanged = false
          for (const key of hostKeySet) {
            if (key in nextHostColors) {
              delete nextHostColors[key]
              hostChanged = true
            }
          }
          if (hostChanged) hostColors.value = nextHostColors
        }
        removeFocusedHostKeys(hostKeySet)
      }
      if (Object.keys(entryColors.value).length > 0) {
        const nextColors = { ...entryColors.value }
        let changed = false
        for (const id of ids) {
          if (id in nextColors) {
            delete nextColors[id]
            changed = true
          }
        }
        if (changed) entryColors.value = nextColors
      }
      removeIdsFromSelection(ids)
      if (compareBaseDetail.value && idSet.has(compareBaseDetail.value.summary.id)) {
        compareBaseDetail.value = null
      }
      if (removed > 0) {
        await syncMutationUndoStatus(
          prevMeta,
          {
            action_kind: 'delete_entries',
            affected_count: Number(removed),
            host: null,
          },
          Math.max(0, status.value.total_captured - Number(removed)),
        )
      }
      return removed
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return 0
    }
  }

  async function deleteEntriesByHost(host: string): Promise<number> {
    const trimmedHost = host.trim()
    if (!trimmedHost || undoBusy.value) return 0
    const prevMeta = captureUiUndoMeta()
    try {
      const removed = await client.captureDeleteEntriesByHost(trimmedHost)
      const lower = normalizeCaptureHostKey(trimmedHost)
      const selectedWasDeleted = selectedSummary.value?.host.toLowerCase() === lower
      const removedIds: string[] = []
      const remaining: CaptureEntrySummary[] = []
      for (const e of entries.value) {
        if (normalizeCaptureHostKey(e.host) === lower) {
          removedIds.push(e.id)
        } else {
          remaining.push(e)
        }
      }
      entries.value = remaining
      rebuildEntryIdSet(remaining)
      if (pendingBatchQueue.length > 0) {
        pendingBatchQueue = pendingBatchQueue.filter((e) => normalizeCaptureHostKey(e.host) !== lower)
      }
      if (lower in hostColors.value) {
        const nextHostColors = { ...hostColors.value }
        delete nextHostColors[lower]
        hostColors.value = nextHostColors
      }
      if (removedIds.length > 0 && Object.keys(entryColors.value).length > 0) {
        const nextEntryColors = { ...entryColors.value }
        let changed = false
        for (const id of removedIds) {
          if (id in nextEntryColors) {
            delete nextEntryColors[id]
            changed = true
          }
        }
        if (changed) entryColors.value = nextEntryColors
      }
      if (removedIds.length > 0) {
        removeIdsFromSelection(removedIds)
      }
      if (selectedWasDeleted) {
        detailSeq += 1
        selectedEntryId.value = null
        selectedDetail.value = null
      }
      if (
        compareBaseDetail.value &&
        normalizeCaptureHostKey(compareBaseDetail.value.summary.host) === lower
      ) {
        compareBaseDetail.value = null
      }
      removeFocusedHostKeys([lower])
      if (removed > 0) {
        await syncMutationUndoStatus(
          prevMeta,
          {
            action_kind: 'delete_by_host',
            affected_count: Number(removed),
            host: trimmedHost,
          },
          Math.max(0, status.value.total_captured - Number(removed)),
        )
      }
      return removed
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return 0
    }
  }

  async function deleteEntriesByHosts(hosts: string[]): Promise<number> {
    const deduped: string[] = []
    const keySet = new Set<string>()
    for (const raw of hosts) {
      const key = normalizeCaptureHostKey(raw)
      if (!key || keySet.has(key)) continue
      keySet.add(key)
      deduped.push(raw.trim())
    }
    if (deduped.length === 0 || undoBusy.value) return 0
    if (deduped.length === 1) {
      return deleteEntriesByHost(deduped[0])
    }
    const matchingIds = entries.value
      .filter((e) => keySet.has(normalizeCaptureHostKey(e.host)))
      .map((e) => e.id)
    if (matchingIds.length === 0) {
      if (Object.keys(hostColors.value).length > 0) {
        const nextHostColors = { ...hostColors.value }
        let changed = false
        for (const key of keySet) {
          if (key in nextHostColors) {
            delete nextHostColors[key]
            changed = true
          }
        }
        if (changed) hostColors.value = nextHostColors
      }
      removeFocusedHostKeys(keySet)
      return 0
    }
    return deleteEntries(matchingIds, { clearHostKeys: Array.from(keySet) })
  }

  async function deleteEntriesByApp(appKey: string): Promise<number> {
    const trimmed = appKey.trim() || UNKNOWN_CAPTURE_APP_KEY
    if (undoBusy.value) return 0
    const prevMeta = captureUiUndoMeta()
    try {
      const removed = await client.captureDeleteEntriesByApp(trimmed)
      const norm = normalizeCaptureAppKey(trimmed)
      const selectedWasDeleted =
        Boolean(selectedSummary.value) &&
        normalizeCaptureAppKey(resolveEntryAppKey(selectedSummary.value!)) === norm
      const removedIds: string[] = []
      const remaining: CaptureEntrySummary[] = []
      for (const e of entries.value) {
        if (normalizeCaptureAppKey(resolveEntryAppKey(e)) === norm) {
          removedIds.push(e.id)
        } else {
          remaining.push(e)
        }
      }
      entries.value = remaining
      rebuildEntryIdSet(remaining)
      if (pendingBatchQueue.length > 0) {
        pendingBatchQueue = pendingBatchQueue.filter(
          (e) => normalizeCaptureAppKey(resolveEntryAppKey(e)) !== norm,
        )
      }
      if (removedIds.length > 0 && Object.keys(entryColors.value).length > 0) {
        const nextEntryColors = { ...entryColors.value }
        let changed = false
        for (const id of removedIds) {
          if (id in nextEntryColors) {
            delete nextEntryColors[id]
            changed = true
          }
        }
        if (changed) entryColors.value = nextEntryColors
      }
      if (removedIds.length > 0) {
        removeIdsFromSelection(removedIds)
      }
      if (selectedWasDeleted) {
        detailSeq += 1
        selectedEntryId.value = null
        selectedDetail.value = null
      }
      if (
        compareBaseDetail.value &&
        normalizeCaptureAppKey(resolveEntryAppKey(compareBaseDetail.value.summary)) === norm
      ) {
        compareBaseDetail.value = null
      }
      removeFocusedAppKeys([norm])
      if (removed > 0) {
        await syncMutationUndoStatus(
          prevMeta,
          {
            action_kind: 'delete_by_app',
            affected_count: Number(removed),
            host: trimmed,
          },
          Math.max(0, status.value.total_captured - Number(removed)),
        )
      }
      return removed
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return 0
    }
  }

  async function deleteEntriesByApps(appKeys: string[]): Promise<number> {
    const deduped: string[] = []
    const keySet = new Set<string>()
    for (const raw of appKeys) {
      const trimmed = raw.trim() || UNKNOWN_CAPTURE_APP_KEY
      const key = normalizeCaptureAppKey(trimmed)
      if (!key || keySet.has(key)) continue
      keySet.add(key)
      deduped.push(trimmed)
    }
    if (deduped.length === 0 || undoBusy.value) return 0
    if (deduped.length === 1) {
      return deleteEntriesByApp(deduped[0])
    }
    const matchingIds = entries.value
      .filter((e) => keySet.has(normalizeCaptureAppKey(resolveEntryAppKey(e))))
      .map((e) => e.id)
    if (matchingIds.length === 0) {
      removeFocusedAppKeys(keySet)
      return 0
    }
    const removed = await deleteEntries(matchingIds)
    removeFocusedAppKeys(keySet)
    return removed
  }

  async function clearEntries(): Promise<number> {
    if (undoBusy.value) return 0
    const prevMeta = captureUiUndoMeta()
    try {
      const removed = await client.captureClearEntries()
      if (batchTimer !== null) {
        clearTimeout(batchTimer)
        batchTimer = null
      }
      detailSeq += 1
      entries.value = []
      entryIdSet = new Set<string>()
      pendingBatchQueue = []
      hostColors.value = {}
      entryColors.value = {}
      selectedEntryIds.value = new Set()
      selectionAnchorId.value = null
      selectedEntryId.value = null
      selectedDetail.value = null
      compareBaseDetail.value = null
      lastReplayReport.value = null
      if (removed > 0) {
        await syncMutationUndoStatus(
          prevMeta,
          {
            action_kind: 'clear_all',
            affected_count: Number(removed),
            host: null,
          },
          0,
        )
      } else {
        status.value = { ...status.value, total_captured: 0 }
      }
      resetFilter()
      return removed
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return 0
    }
  }

  async function undoEntries(): Promise<CaptureUndoResult | null> {
    if (undoBusy.value) return null
    const top = undoTimeline.value[undoTimeline.value.length - 1]
    if (top?.kind === 'color') {
      undoTimeline.value = undoTimeline.value.slice(0, -1)
      redoTimeline.value = [...redoTimeline.value, top]
      applyColorSnapshot(top.before, top.restoreFilterOnToggle)
      clearNotice()
      return {
        performed: true,
        step_id: null,
        action_kind: top.meta.action_kind,
        affected_count: top.meta.affected_count,
        host: top.meta.host,
        entries: entries.value,
        total_captured: status.value.total_captured,
        can_undo: canUndo.value,
        can_redo: canRedo.value,
        next_undo: nextUndo.value,
        next_redo: nextRedo.value,
      }
    }
    undoBusy.value = true
    lastError.value = null
    try {
      const res = await client.captureUndoEntries()
      status.value = {
        ...status.value,
        total_captured: res.total_captured,
        can_undo: res.can_undo,
        can_redo: res.can_redo,
        next_undo: res.next_undo,
        next_redo: res.next_redo,
      }
      if (!res.performed) {
        return {
          ...res,
          can_undo: canUndo.value,
          can_redo: canRedo.value,
          next_undo: nextUndo.value,
          next_redo: nextRedo.value,
        }
      }

      if (undoTimeline.value[undoTimeline.value.length - 1]?.kind === 'backend') {
        undoTimeline.value = undoTimeline.value.slice(0, -1)
      }
      if (res.action_kind) {
        redoTimeline.value = [
          ...redoTimeline.value,
          {
            kind: 'backend',
            meta: {
              step_id: res.step_id ?? undefined,
              action_kind: res.action_kind,
              affected_count: res.affected_count,
              host: res.host,
            },
          },
        ]
      }
      colorBranchInvalidatedBackendRedo.value = false

      if (batchTimer !== null) {
        clearTimeout(batchTimer)
        batchTimer = null
      }
      const inFlight = pendingBatchQueue
      pendingBatchQueue = []
      const limit = settings.value.memory_window_limit || 2000
      const merged = mergeInFlightQueue(res.entries, inFlight, limit)
      detailSeq += 1
      entries.value = merged
      rebuildEntryIdSet(merged)
      if (compareBaseDetail.value) {
        const updated = merged.find((e) => e.id === compareBaseDetail.value?.summary.id)
        if (updated && updated.seq_no !== compareBaseDetail.value.summary.seq_no) {
          compareBaseDetail.value = {
            ...compareBaseDetail.value,
            summary: { ...compareBaseDetail.value.summary, seq_no: updated.seq_no },
          }
        }
      }
      if (selectedDetail.value) {
        const updated = merged.find((e) => e.id === selectedDetail.value?.summary.id)
        if (updated && updated.seq_no !== selectedDetail.value.summary.seq_no) {
          selectedDetail.value = {
            ...selectedDetail.value,
            summary: { ...selectedDetail.value.summary, seq_no: updated.seq_no },
          }
        }
      }
      status.value = {
        ...status.value,
        total_captured: Math.max(res.total_captured, merged.length),
      }
      clearNotice()

      const meta = res.step_id != null ? uiUndoMetaByStepId.get(res.step_id) : undefined
      if (meta) {
        // Live user edits made after delete take precedence over the pre-delete snapshot.
        hostColors.value = { ...meta.prevHostColors, ...hostColors.value }
        entryColors.value = { ...meta.prevEntryColors, ...entryColors.value }
        const aliveIds = new Set(merged.map((e) => e.id))
        const restoredIds = meta.prevSelectedIds.filter((id) => aliveIds.has(id))
        const restoredFocus =
          meta.prevSelectedId && aliveIds.has(meta.prevSelectedId)
            ? meta.prevSelectedId
            : restoredIds[restoredIds.length - 1] ?? null
        if (restoredIds.length > 0) {
          selectedEntryIds.value = new Set(restoredIds)
        } else if (restoredFocus) {
          selectedEntryIds.value = new Set([restoredFocus])
        }
        if (meta.prevSelectionAnchorId && aliveIds.has(meta.prevSelectionAnchorId)) {
          selectionAnchorId.value = meta.prevSelectionAnchorId
        } else {
          selectionAnchorId.value = restoredFocus
        }
        if (restoredFocus) {
          void loadFocusedEntryDetail(restoredFocus)
        }
      }
      if (res.action_kind === 'clear_all') {
        // Always show all restored entries (both marked and unmarked) after undoing clear-all.
        resetFilter()
      }
      return {
        ...res,
        can_undo: canUndo.value,
        can_redo: canRedo.value,
        next_undo: nextUndo.value,
        next_redo: nextRedo.value,
      }
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return null
    } finally {
      undoBusy.value = false
    }
  }

  async function redoEntries(): Promise<CaptureUndoResult | null> {
    if (undoBusy.value) return null
    const top = redoTimeline.value[redoTimeline.value.length - 1]
    if (top?.kind === 'color') {
      redoTimeline.value = redoTimeline.value.slice(0, -1)
      undoTimeline.value = [...undoTimeline.value, top]
      applyColorSnapshot(top.after, top.restoreFilterOnToggle)
      clearNotice()
      return {
        performed: true,
        step_id: null,
        action_kind: top.meta.action_kind,
        affected_count: top.meta.affected_count,
        host: top.meta.host,
        entries: entries.value,
        total_captured: status.value.total_captured,
        can_undo: canUndo.value,
        can_redo: canRedo.value,
        next_undo: nextUndo.value,
        next_redo: nextRedo.value,
      }
    }
    if (redoTimeline.value.length === 0 && colorBranchInvalidatedBackendRedo.value) {
      return {
        performed: false,
        step_id: null,
        action_kind: null,
        affected_count: 0,
        host: null,
        entries: entries.value,
        total_captured: status.value.total_captured,
        can_undo: canUndo.value,
        can_redo: false,
        next_undo: nextUndo.value,
        next_redo: null,
      }
    }
    undoBusy.value = true
    lastError.value = null
    try {
      const res = await client.captureRedoEntries()
      status.value = {
        ...status.value,
        total_captured: res.total_captured,
        can_undo: res.can_undo,
        can_redo: res.can_redo,
        next_undo: res.next_undo,
        next_redo: res.next_redo,
      }
      if (!res.performed) {
        return {
          ...res,
          can_undo: canUndo.value,
          can_redo: canRedo.value,
          next_undo: nextUndo.value,
          next_redo: nextRedo.value,
        }
      }

      if (redoTimeline.value[redoTimeline.value.length - 1]?.kind === 'backend') {
        redoTimeline.value = redoTimeline.value.slice(0, -1)
      }
      if (res.action_kind) {
        undoTimeline.value = [
          ...undoTimeline.value,
          {
            kind: 'backend',
            meta: {
              step_id: res.step_id ?? undefined,
              action_kind: res.action_kind,
              affected_count: res.affected_count,
              host: res.host,
            },
          },
        ]
      }

      if (batchTimer !== null) {
        clearTimeout(batchTimer)
        batchTimer = null
      }
      const inFlight = pendingBatchQueue
      pendingBatchQueue = []
      const limit = settings.value.memory_window_limit || 2000
      const merged = mergeInFlightQueue(res.entries, inFlight, limit)
      detailSeq += 1
      entries.value = merged
      rebuildEntryIdSet(merged)
      status.value = {
        ...status.value,
        total_captured: Math.max(res.total_captured, merged.length),
      }
      clearNotice()

      const aliveIds = new Set(merged.map((e) => e.id))
      const aliveHosts = new Set(merged.map((e) => normalizeCaptureHostKey(e.host)))
      if (res.action_kind === 'clear_all') {
        if (Object.keys(hostColors.value).length > 0) {
          const nextHostColors: Record<string, CaptureColorMark> = {}
          let changed = false
          for (const [h, color] of Object.entries(hostColors.value)) {
            if (aliveHosts.has(h)) {
              nextHostColors[h] = color
            } else {
              changed = true
            }
          }
          if (changed) hostColors.value = nextHostColors
        }
        if (merged.length === 0) {
          resetFilter()
        }
      } else if (res.action_kind === 'delete_by_host' && res.host) {
        const lower = normalizeCaptureHostKey(res.host)
        if (lower in hostColors.value && !aliveHosts.has(lower)) {
          const nextHostColors = { ...hostColors.value }
          delete nextHostColors[lower]
          hostColors.value = nextHostColors
        }
        removeFocusedHostKeys([lower])
      }
      if (Object.keys(entryColors.value).length > 0) {
        const nextColors: Record<string, CaptureColorMark> = {}
        let changed = false
        for (const [id, color] of Object.entries(entryColors.value)) {
          if (aliveIds.has(id)) {
            nextColors[id] = color
          } else {
            changed = true
          }
        }
        if (changed) entryColors.value = nextColors
      }
      pruneSelectionToSet(aliveIds)
      return {
        ...res,
        can_undo: canUndo.value,
        can_redo: canRedo.value,
        next_undo: nextUndo.value,
        next_redo: nextRedo.value,
      }
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return null
    } finally {
      undoBusy.value = false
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

  function getHostColor(host: string): CaptureColorMark | null {
    const key = normalizeCaptureHostKey(host)
    if (!key) return null
    return hostColors.value[key] ?? null
  }

  function getEntryOwnColor(entryId: string): CaptureColorMark | null {
    if (!entryId) return null
    return entryColors.value[entryId] ?? null
  }

  function getEffectiveEntryColor(
    entry: Pick<CaptureEntrySummary, 'id' | 'host'>,
  ): CaptureColorMark | null {
    return resolveEntryColorMark(entry, {
      hostColors: hostColors.value,
      entryColors: entryColors.value,
    })
  }

  function setHostColor(host: string, color: CaptureColorMark | null): void {
    const key = normalizeCaptureHostKey(host)
    if (!key) return
    const changed =
      color === null ? key in hostColors.value : hostColors.value[key] !== color
    if (!changed) return
    const before = captureColorSnapshot()
    const next = { ...hostColors.value }
    if (color === null) {
      delete next[key]
    } else {
      next[key] = color
    }
    hostColors.value = next
    const after = captureColorSnapshot()
    pushColorUndoStep(
      {
        action_kind: 'mark_host_color',
        affected_count: 1,
        host: key,
      },
      before,
      after,
      false,
    )
  }

  function setHostsColor(hosts: string[], color: CaptureColorMark | null): number {
    if (hosts.length === 0) return 0
    const next = { ...hostColors.value }
    const seen = new Set<string>()
    let affected = 0
    let changedCount = 0
    for (const raw of hosts) {
      const key = normalizeCaptureHostKey(raw)
      if (!key || seen.has(key)) continue
      seen.add(key)
      if (color === null) {
        if (key in next) {
          delete next[key]
          affected += 1
          changedCount += 1
        }
      } else {
        affected += 1
        if (next[key] !== color) {
          next[key] = color
          changedCount += 1
        }
      }
    }
    if (changedCount > 0) {
      const before = captureColorSnapshot()
      hostColors.value = next
      const after = captureColorSnapshot()
      pushColorUndoStep(
        {
          action_kind: 'mark_hosts_color',
          affected_count: changedCount,
          host: null,
        },
        before,
        after,
        false,
      )
    }
    return affected
  }

  function setEntryColor(entryId: string, color: CaptureColorMark | null): void {
    if (!entryId) return
    const changed =
      color === null ? entryId in entryColors.value : entryColors.value[entryId] !== color
    if (!changed) return
    const before = captureColorSnapshot()
    const next = { ...entryColors.value }
    if (color === null) {
      delete next[entryId]
    } else {
      next[entryId] = color
    }
    entryColors.value = next
    const after = captureColorSnapshot()
    pushColorUndoStep(
      {
        action_kind: 'mark_entry_color',
        affected_count: 1,
        host: null,
      },
      before,
      after,
      false,
    )
  }

  function setEntriesColor(entryIds: string[], color: CaptureColorMark | null): number {
    if (entryIds.length === 0) return 0
    const next = { ...entryColors.value }
    const seen = new Set<string>()
    let affected = 0
    let changedCount = 0
    for (const rawId of entryIds) {
      if (!rawId || seen.has(rawId)) continue
      seen.add(rawId)
      if (color === null) {
        if (rawId in next) {
          delete next[rawId]
          affected += 1
          changedCount += 1
        }
      } else {
        affected += 1
        if (next[rawId] !== color) {
          next[rawId] = color
          changedCount += 1
        }
      }
    }
    if (changedCount > 0) {
      const before = captureColorSnapshot()
      entryColors.value = next
      const after = captureColorSnapshot()
      pushColorUndoStep(
        {
          action_kind: 'mark_entries_color',
          affected_count: changedCount,
          host: null,
        },
        before,
        after,
        false,
      )
    }
    return affected
  }

  function toggleFilterColor(color: CaptureColorMark): void {
    const current = filter.value.colors
    if (current.includes(color)) {
      filter.value = {
        ...filter.value,
        colors: current.filter((c) => c !== color),
      }
      return
    }
    filter.value = {
      ...filter.value,
      colors: [...current, color],
      onlyMarked: false,
    }
  }

  function toggleOnlyMarkedFilter(): void {
    const next = !filter.value.onlyMarked
    filter.value = {
      ...filter.value,
      onlyMarked: next,
      colors: next ? [] : filter.value.colors,
    }
  }

  function clearAllColorMarks(): number {
    const cleared = colorMarkCount.value
    if (cleared === 0) {
      filter.value = {
        ...filter.value,
        colors: [],
        onlyMarked: false,
      }
      return 0
    }
    const before = captureColorSnapshot()
    hostColors.value = {}
    entryColors.value = {}
    filter.value = {
      ...filter.value,
      colors: [],
      onlyMarked: false,
    }
    const after = captureColorSnapshot()
    pushColorUndoStep(
      {
        action_kind: 'clear_all_marks',
        affected_count: cleared,
        host: null,
      },
      before,
      after,
      true,
    )
    return cleared
  }

  function toggleFilterFacet(key: CaptureFacetKey, value: string): void {
    filter.value = toggleCaptureFacetValue(filter.value, key, value)
  }

  function clearFilterFacet(key: CaptureFacetKey): void {
    filter.value = clearCaptureFacetCategory(filter.value, key)
  }

  function clearAllFilterFacets(): void {
    filter.value = clearAllCaptureFacets(filter.value)
  }

  function resetFilter(): void {
    filter.value = createDefaultCaptureFilter()
    activeBookmarkKey.value = null
    hostSelectionAnchor.value = null
    appSelectionAnchor.value = null
  }

  return {
    entries,
    filteredEntries,
    domainTree,
    appTree,
    appDisplayNameMap,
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
    selectedEntryIds,
    selectionAnchorId,
    visibleSelectedIds,
    selectedCount,
    hasMultiSelection,
    hostSelectionAnchor,
    focusedHosts,
    hasMultiHostFocus,
    appSelectionAnchor,
    focusedApps,
    hasMultiAppFocus,
    expandedAppKeys,
    pinnedBookmarks,
    activeBookmarkKey,
    selectedSummary,
    selectedDetail,
    compareBaseDetail,
    lastReplayReport,
    filter,
    hostColors,
    entryColors,
    colorMarkCount,
    hasAnyColorMarks,
    autoScroll,
    splitLayout,
    showDomainTree,
    treeViewMode,
    bookmarksExpanded,
    setSplitLayout,
    toggleSplitLayout,
    setShowDomainTree,
    toggleDomainTree,
    setTreeViewMode,
    setBookmarksExpanded,
    toggleBookmarksExpanded,
    certGuideOpen,
    breakpointRulesModalOpen,
    rewriteRulesModalOpen,
    mobileQrModalOpen,
    tunBannerDismissed,
    sysProxyOffBannerDismissed,
    httpOnlyBannerDismissed,
    upstreamErrorBannerDismissed,
    dismissTunBanner,
    dismissSysProxyOffBanner,
    dismissHttpOnlyBanner,
    dismissUpstreamErrorBanner,
    loading,
    busy,
    undoBusy,
    mutationSeq,
    canUndo,
    canRedo,
    nextUndo,
    nextRedo,
    hasOpenModal,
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
    probeUpstreamProxy,
    switchUpstreamToDirect,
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
    setCustomThrottle,
    hideHost,
    hideHosts,
    unhideHost,
    clearHiddenHosts,
    hideApp,
    hideApps,
    unhideApp,
    clearHiddenApps,
    resolveIntercept,
    resumeAllIntercepts,
    isHostFocused,
    selectHost,
    focusHostOnly,
    toggleFocusHost,
    selectHostRange,
    clearHostFocus,
    isAppFocused,
    selectApp,
    focusAppOnly,
    toggleFocusApp,
    selectAppRange,
    clearAppFocus,
    clearAllScopeFocus,
    focusAppAndHost,
    isAppExpanded,
    setAppExpanded,
    toggleAppExpanded,
    isHostPinned,
    isAppPinned,
    isBookmarkSelected,
    togglePinHost,
    togglePinApp,
    removePinnedBookmark,
    activateBookmark,
    isEntrySelected,
    selectEntry,
    toggleSelectEntry,
    selectEntryRange,
    selectAllFiltered,
    clearSelection,
    replayEntry,
    replayAdvanced,
    deleteEntries,
    deleteEntriesByHost,
    deleteEntriesByHosts,
    deleteEntriesByApp,
    deleteEntriesByApps,
    clearEntries,
    undoEntries,
    redoEntries,
    exportHar,
    importHar,
    launchCaptureBrowser,
    launchCaptureTerminal,
    getHostColor,
    getEntryOwnColor,
    getEffectiveEntryColor,
    setHostColor,
    setHostsColor,
    setEntryColor,
    setEntriesColor,
    toggleFilterColor,
    toggleOnlyMarkedFilter,
    clearAllColorMarks,
    toggleFilterFacet,
    clearFilterFacet,
    clearAllFilterFacets,
    resetFilter,
  }
})

if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(useCaptureStore, import.meta.hot))
}

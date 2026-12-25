<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  AlertTriangle,
  AppWindow,
  ArrowDownLeft,
  ArrowUpRight,
  ArrowUpToLine,
  Ban,
  Bookmark,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Columns2,
  Copy,
  Database,
  Eraser,
  ExternalLink,
  FileJson,
  Globe,
  HelpCircle,
  Link2,
  Lock,
  MoreHorizontal,
  Pause,
  PauseCircle,
  Pin,
  Play,
  Plug,
  Radar,
  Repeat,
  RotateCcw,
  Rows2,
  Scissors,
  Send,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  ShieldQuestion,
  Shuffle,
  Smartphone,
  Square,
  Tag,
  Terminal,
  Trash2,
  Upload,
  X,
  Zap,
} from 'lucide-vue-next'
import CaptureBreakpointPanel from './CaptureBreakpointPanel.vue'
import CaptureBreakpointRulesModal from './CaptureBreakpointRulesModal.vue'
import CaptureFacetFilterPopover from './CaptureFacetFilterPopover.vue'
import CaptureMobileQrModal from './CaptureMobileQrModal.vue'
import CaptureRewriteRulesModal from './CaptureRewriteRulesModal.vue'
import CaptureThrottlePopover from './CaptureThrottlePopover.vue'
import SmSelect from '../common/SmSelect.vue'
import { hostClient } from '../../services/hostClient.ts'
import { useCaptureStore } from '../../stores/capture.ts'
import { useRequestsStore } from '../../stores/requests.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type {
  BreakpointScope,
  CaptureBookmark,
  CaptureEntryDetail,
  CaptureEntrySummary,
  ExampleStub,
  PendingIntercept,
  ProtocolKind,
} from '../../types/host.ts'
import { openCaptureEntryInApiCaller } from '../../utils/apiCallerLaunch.ts'
import {
  computeApiKey,
  createDefaultApiSpec,
  createDefaultExampleStub,
} from '../../utils/apiDraft.ts'
import {
  CAPTURE_COLOR_MARKS,
  UNKNOWN_CAPTURE_APP_KEY,
  buildCaptureCurl,
  buildCaptureFullUrl,
  buildCaptureTimingSegments,
  buildEndpointBreakpointPattern,
  computeCaptureBodyDiff,
  computeVirtualWindow,
  findEndpointBreakpointRule,
  formatBytesCompact,
  formatHexDump,
  normalizeCaptureAppKey,
  normalizeCaptureHostKey,
  parsePendingUrlParts,
  redactCaptureHeaders,
  resolveAppIconCategory,
  resolveEntryAppKey,
  resolveEntryAppKind,
  resolveEntryAppLabel,
  type CaptureAppIconCategory,
  type CaptureAppNode,
  type CaptureColorMark,
  type CustomThrottleValues,
} from '../../utils/captureHelpers.ts'
import {
  computeContextMenuPosition,
  measureMenuNaturalSize,
} from '../../utils/contextMenu.ts'
import { formatDurationMs } from '../../utils/durationFormat.ts'
import { formatHostError } from '../../utils/hostError.ts'
import { prettyJsonLossless } from '../../utils/jsonPretty.ts'
import { httpMethodTone, type SmSelectOption } from '../../utils/selectMenu.ts'
import { formatShortcut } from '../../utils/shortcut.ts'

const ROW_HEIGHT = 28
const MAX_PRETTY_CHARS = 200_000

const { t } = useI18n()
const capture = useCaptureStore()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()
const requests = useRequestsStore()

type InspectorTab = 'overview' | 'request' | 'response' | 'ws' | 'diff'
type SubTab = 'headers' | 'query' | 'cookies' | 'body'
type BodyView = 'pretty' | 'raw' | 'hex' | 'image'

const inspectorTab = ref<InspectorTab>('overview')
const reqSubTab = ref<SubTab>('body')
const respSubTab = ref<SubTab>('body')
const reqBodyView = ref<BodyView>('pretty')
const respBodyView = ref<BodyView>('pretty')
const showingBreakpointView = ref(false)

const portPopoverOpen = ref(false)
const portInput = ref(String(capture.settings.port))
const portError = ref('')
const clientToolsMenuOpen = ref(false)
const harMenuOpen = ref(false)
const replayMenuOpen = ref(false)
const interceptMenuOpen = ref(false)
const moreActionsMenuOpen = ref(false)
const hiddenHostsMenuOpen = ref(false)
const hiddenAppsMenuOpen = ref(false)
const colorFilterMenuOpen = ref(false)
const facetFilterPopoverOpen = ref(false)
const throttlePopoverOpen = ref(false)

const hasActiveColorFilter = computed(
  () => capture.filter.colors.length > 0 || capture.filter.onlyMarked,
)
const replayCount = ref(5)
const replayConcurrency = ref(1)
const replayIntervalMs = ref(0)
const replaySkipBp = ref(true)
const treeFilter = ref('')
const needWorkspaceModalOpen = ref(false)

const filterInputRef = ref<HTMLInputElement | null>(null)
const listScrollRef = ref<HTMLElement | null>(null)
const scrollTop = ref(0)
const viewportHeight = ref(420)

interface ContextMenuState {
  anchorX: number
  anchorY: number
  x: number
  y: number
  maxWidth: number
  maxHeight: number
  kind: 'row' | 'blank' | 'host' | 'app' | 'bookmark'
  entry?: CaptureEntrySummary
  host?: string
  appKey?: string
  appLabel?: string
  bookmark?: CaptureBookmark
}

const contextMenu = ref<ContextMenuState | null>(null)
const contextMenuRef = ref<HTMLElement | null>(null)

const nowTickMs = ref(Date.now())
let noticeTimer: ReturnType<typeof setTimeout> | null = null
let pendingTickTimer: ReturnType<typeof setInterval> | null = null
let resizeObserver: ResizeObserver | null = null
let lastSeenInterceptIds = new Set<string>()

watch(
  () => capture.notice,
  (val) => {
    if (!val) return
    if (noticeTimer) clearTimeout(noticeTimer)
    noticeTimer = setTimeout(() => {
      capture.clearNotice()
    }, 3200)
  },
)

watch(
  () => capture.settings.port,
  (p) => {
    portInput.value = String(p)
  },
)

watch(
  () => capture.pendingIntercepts.map((item) => item.intercept_id).join(','),
  () => {
    const list = capture.pendingIntercepts
    const currentIds = new Set(list.map((i) => i.intercept_id))
    let hasNew = false
    let firstNewId: string | null = null
    for (const item of list) {
      if (!lastSeenInterceptIds.has(item.intercept_id)) {
        hasNew = true
        if (!firstNewId) firstNewId = item.intercept_id
      }
    }
    lastSeenInterceptIds = currentIds
    if (list.length === 0) {
      showingBreakpointView.value = false
      return
    }
    // Preserve the user's active draft if it is still suspended; only focus new item when none is active.
    if (!capture.activeInterceptId || !currentIds.has(capture.activeInterceptId)) {
      capture.activeInterceptId = firstNewId ?? list[0].intercept_id
    }
    if (hasNew) {
      showingBreakpointView.value = true
    }
  },
  { immediate: true },
)

const enabledBreakpointRuleCount = computed(
  () => capture.breakpoints.filter((r) => r.enabled).length,
)
const enabledReqBreakpointCount = computed(
  () => capture.breakpoints.filter((r) => r.enabled && r.break_request).length,
)
const enabledRespBreakpointCount = computed(
  () => capture.breakpoints.filter((r) => r.enabled && r.break_response).length,
)

const breakpointScopeOptions = computed<SmSelectOption[]>(() => [
  { value: 'all', label: t('capture.toolbar.scopeAll') },
  {
    value: 'rules_only',
    label: t('capture.toolbar.scopeRulesOnly', { n: enabledBreakpointRuleCount.value }),
  },
])

const activeEndpointBpRule = computed(() => {
  const s = activeDetail.value?.summary
  if (!s) return null
  return findEndpointBreakpointRule(capture.breakpoints, s)
})

const activeEndpointBpReq = computed(() =>
  Boolean(activeEndpointBpRule.value?.enabled && activeEndpointBpRule.value.break_request),
)
const activeEndpointBpResp = computed(() =>
  Boolean(activeEndpointBpRule.value?.enabled && activeEndpointBpRule.value.break_response),
)
const activeEndpointBpCount = computed(
  () => Number(activeEndpointBpReq.value) + Number(activeEndpointBpResp.value),
)

const contextMenuEndpointBpRule = computed(() => {
  const entry = contextMenu.value?.entry
  if (!entry) return null
  return findEndpointBreakpointRule(capture.breakpoints, entry)
})

const endpointBpBadgeMap = computed<Map<string, string>>(() => {
  const map = new Map<string, string>()
  for (const rule of capture.breakpoints) {
    if (!rule.enabled || rule.is_regex || rule.methods.length !== 1) continue
    const method = rule.methods[0].trim().toUpperCase()
    const key = `${method}|${rule.url_pattern.trim().toLowerCase()}`
    if (rule.break_request && rule.break_response) {
      map.set(key, t('capture.table.epBothBadge'))
    } else if (rule.break_request) {
      map.set(key, t('capture.table.epReqBadge'))
    } else if (rule.break_response) {
      map.set(key, t('capture.table.epRespBadge'))
    }
  }
  return map
})

function rowEndpointBpBadge(row: CaptureEntrySummary): string {
  const map = endpointBpBadgeMap.value
  if (map.size === 0) return ''
  const key = `${row.method.trim().toUpperCase()}|${buildEndpointBreakpointPattern(row).toLowerCase()}`
  return map.get(key) ?? ''
}

function pendingCountdownSecs(item: PendingIntercept): number {
  const deadline = item.created_at_ms + item.timeout_secs * 1000
  return Math.max(0, Math.ceil((deadline - nowTickMs.value) / 1000))
}

function handleFocusPending(interceptId?: string): void {
  if (interceptId) {
    capture.activeInterceptId = interceptId
  } else if (!capture.activeInterceptId && capture.pendingIntercepts.length > 0) {
    capture.activeInterceptId = capture.pendingIntercepts[0].intercept_id
  }
  showingBreakpointView.value = true
}

async function handleToggleInterceptRequest(): Promise<void> {
  const next = !capture.status.intercept_request_enabled
  const ok = await capture.toggleInterceptRequest()
  if (!ok && capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
    return
  }
  if (
    next &&
    capture.status.breakpoint_scope === 'rules_only' &&
    enabledReqBreakpointCount.value === 0
  ) {
    capture.setNotice(
      'warning',
      t('capture.toast.interceptEmptyRulesWarn', {
        phase: t('capture.toast.interceptPhaseReqName'),
      }),
    )
  }
}

async function handleToggleInterceptResponse(): Promise<void> {
  const next = !capture.status.intercept_response_enabled
  const ok = await capture.toggleInterceptResponse()
  if (!ok && capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
    return
  }
  if (
    next &&
    capture.status.breakpoint_scope === 'rules_only' &&
    enabledRespBreakpointCount.value === 0
  ) {
    capture.setNotice(
      'warning',
      t('capture.toast.interceptEmptyRulesWarn', {
        phase: t('capture.toast.interceptPhaseRespName'),
      }),
    )
  }
}

async function handleBreakpointScopeChange(nextRaw: string): Promise<void> {
  const next: BreakpointScope = nextRaw === 'rules_only' ? 'rules_only' : 'all'
  const ok = await capture.setBreakpointScope(next)
  if (!ok && capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
    return
  }
  capture.setNotice(
    'success',
    next === 'all'
      ? t('capture.toast.interceptScopeAll')
      : t('capture.toast.interceptScopeRules'),
  )
}

async function handleToggleEndpointIntercept(
  entry: CaptureEntrySummary,
  target: 'request' | 'response' | 'both',
): Promise<void> {
  const result = await capture.toggleEndpointIntercept(entry, target)
  if (!result) {
    if (capture.lastError) {
      capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
    }
    return
  }
  const toastMap = {
    added_req: 'capture.toast.endpointInterceptAddedReq',
    added_resp: 'capture.toast.endpointInterceptAddedResp',
    added_both: 'capture.toast.endpointInterceptAddedBoth',
    updated: 'capture.toast.endpointInterceptUpdated',
    removed: 'capture.toast.endpointInterceptRemoved',
  } as const
  capture.setNotice('success', t(toastMap[result]))
}

const showEmptyOnboarding = computed(
  () =>
    capture.entries.length === 0 &&
    !capture.status.running &&
    capture.pendingIntercepts.length === 0,
)

const enabledRewriteCount = computed<number>(
  () => capture.rewriteRules.filter((r) => r.enabled).length,
)

const hiddenHosts = computed<string[]>(() => capture.settings.hidden_hosts ?? [])
const hiddenApps = computed<string[]>(() => capture.settings.hidden_apps ?? [])

const filteredAppTree = computed<CaptureAppNode[]>(() => {
  const q = treeFilter.value.trim().toLowerCase()
  const base = capture.appTree.map((node) => ({
    ...node,
    label:
      node.kind === 'unknown'
        ? t('capture.app.unknown')
        : node.kind === 'replay'
          ? t('capture.app.replay')
          : node.label,
  }))
  if (!q) return base
  const out: CaptureAppNode[] = []
  for (const node of base) {
    const labelMatch =
      node.label.toLowerCase().includes(q) || node.key.toLowerCase().includes(q)
    const matchedHosts = node.hosts.filter((h) => h.host.toLowerCase().includes(q))
    if (labelMatch) {
      out.push(node)
    } else if (matchedHosts.length > 0) {
      out.push({ ...node, hosts: matchedHosts })
    }
  }
  return out
})

const localAppNodes = computed<CaptureAppNode[]>(() =>
  filteredAppTree.value.filter((n) => n.kind === 'local_app' || n.kind === 'replay'),
)

const remoteOrUnknownAppNodes = computed<CaptureAppNode[]>(() =>
  filteredAppTree.value.filter((n) => n.kind === 'remote_device' || n.kind === 'unknown'),
)

const visibleFocusedApps = computed<string[]>(() =>
  filteredAppTree.value
    .filter((node) => capture.isAppFocused(node.key))
    .map((node) => node.key),
)

const contextMenuIsMultiApp = computed<boolean>(() => {
  const menu = contextMenu.value
  return Boolean(
    menu?.kind === 'app' &&
      menu.appKey &&
      visibleFocusedApps.value.length > 1 &&
      capture.isAppFocused(menu.appKey),
  )
})

function appIconComponent(category: CaptureAppIconCategory) {
  switch (category) {
    case 'browser':
      return Globe
    case 'editor':
      return Code2
    case 'terminal':
      return Terminal
    case 'api_tool':
      return Send
    case 'replay':
      return Repeat
    case 'remote':
      return Smartphone
    case 'unknown':
      return HelpCircle
    default:
      return AppWindow
  }
}

function rowAppLabel(row: CaptureEntrySummary): string {
  const kind = resolveEntryAppKind(row)
  if (kind === 'unknown') return t('capture.app.unknown')
  if (kind === 'replay') return 'SimMock'
  return resolveEntryAppLabel(row, t('capture.app.unknown'))
}

function rowAppIcon(row: CaptureEntrySummary) {
  const appKey = resolveEntryAppKey(row)
  const kind = resolveEntryAppKind(row)
  const label = rowAppLabel(row)
  return appIconComponent(resolveAppIconCategory(appKey, label, kind))
}

function appFocusLabel(appKey: string): string {
  const norm = normalizeCaptureAppKey(appKey)
  if (norm === UNKNOWN_CAPTURE_APP_KEY) return t('capture.app.unknown')
  if (norm === 'simmock:replay') return t('capture.app.replay')
  return capture.appDisplayNameMap[norm] ?? appKey
}

const hasScopeFocus = computed<boolean>(
  () => capture.focusedApps.length > 0 || capture.focusedHosts.length > 0,
)

const scopeFocusIcon = computed(() => {
  if (capture.focusedApps.length > 0) return AppWindow
  if (capture.focusedHosts.length > 0) return Globe
  return capture.treeViewMode === 'app' ? AppWindow : Globe
})

const scopeFocusLabel = computed<string>(() => {
  const appCount = capture.focusedApps.length
  const hostCount = capture.focusedHosts.length
  if (appCount === 0 && hostCount === 0) {
    return t('capture.tree.allTraffic')
  }
  const appText =
    appCount === 1
      ? appFocusLabel(capture.focusedApps[0])
      : appCount > 1
        ? t('capture.filter.multiAppFocusLabel', { n: appCount })
        : ''
  const hostText =
    hostCount === 1
      ? capture.focusedHosts[0]
      : hostCount > 1
        ? t('capture.filter.multiHostFocusLabel', { n: hostCount })
        : ''
  if (appText && hostText) return `${appText} / ${hostText}`
  return appText || hostText
})

const scopeFocusTitle = computed<string>(() => {
  const appCount = capture.focusedApps.length
  const hostCount = capture.focusedHosts.length
  if (appCount === 0 && hostCount === 0) {
    return t('capture.filter.scopeFocusEmptyTip')
  }
  if (appCount > 0 && hostCount > 0) {
    return t('capture.filter.scopeBothFocusTip', {
      apps: capture.focusedApps.map(appFocusLabel).join(', '),
      hosts: capture.focusedHosts.join(', '),
    })
  }
  if (appCount > 0) {
    return appCount === 1
      ? t('capture.filter.appFocusTip', { app: appFocusLabel(capture.focusedApps[0]) })
      : t('capture.filter.multiAppFocusTip', {
          apps: capture.focusedApps.map(appFocusLabel).join(', '),
        })
  }
  return hostCount === 1
    ? t('capture.filter.hostFocusTip', { host: capture.focusedHosts[0] })
    : t('capture.filter.multiHostFocusTip', { hosts: capture.focusedHosts.join(', ') })
})

function clearScopeFocus(): void {
  capture.clearAllScopeFocus()
}

function bookmarkIcon(bm: CaptureBookmark) {
  if (bm.kind === 'host') return Globe
  const norm = normalizeCaptureAppKey(bm.key)
  if (norm === UNKNOWN_CAPTURE_APP_KEY) return HelpCircle
  if (norm === 'simmock:replay') return Repeat
  if (norm.startsWith('remote:')) return Smartphone
  return appIconComponent(resolveAppIconCategory(bm.key, bm.label, 'local_app'))
}

function bookmarkCount(bm: CaptureBookmark): number {
  if (bm.kind === 'host') {
    const norm = normalizeCaptureHostKey(bm.key)
    const found = capture.domainTree.find((d) => normalizeCaptureHostKey(d.host) === norm)
    return found?.count ?? 0
  }
  const norm = normalizeCaptureAppKey(bm.key)
  const found = capture.appTree.find((a) => normalizeCaptureAppKey(a.key) === norm)
  return found?.count ?? 0
}

function isBookmarkActive(bm: CaptureBookmark): boolean {
  return capture.isBookmarkSelected(bm)
}

function isHostNodeActive(host: string): boolean {
  return !capture.activeBookmarkKey && capture.isHostFocused(host)
}

function isAppDirectActive(appKey: string): boolean {
  return !capture.activeBookmarkKey && capture.isAppFocused(appKey) && capture.focusedHosts.length === 0
}

function isAppAncestorActive(appKey: string): boolean {
  return !capture.activeBookmarkKey && capture.isAppFocused(appKey) && capture.focusedHosts.length > 0
}

function isAppChildActive(appKey: string, host: string): boolean {
  return (
    !capture.activeBookmarkKey &&
    capture.isAppFocused(appKey) &&
    capture.isHostFocused(host)
  )
}

function shouldShowAppHosts(node: CaptureAppNode): boolean {
  if (treeFilter.value.trim().length > 0 && node.hosts.length > 0) return true
  return capture.isAppExpanded(node.key)
}

function isAppContiguousTop(appKey: string, idx: number, list: CaptureAppNode[]): boolean {
  if (!isAppDirectActive(appKey)) return false
  const prev = list[idx - 1]
  if (!prev || !isAppDirectActive(prev.key)) return false
  return !(prev.hosts.length > 0 && shouldShowAppHosts(prev))
}

function isAppContiguousBottom(appKey: string, idx: number, list: CaptureAppNode[]): boolean {
  if (!isAppDirectActive(appKey)) return false
  const curr = list[idx]
  if (!curr || (curr.hosts.length > 0 && shouldShowAppHosts(curr))) return false
  const next = list[idx + 1]
  return Boolean(next && isAppDirectActive(next.key))
}

function handleTreeTabKeydown(event: KeyboardEvent): void {
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault()
    capture.setTreeViewMode(capture.treeViewMode === 'host' ? 'app' : 'host')
  }
}

function handleAppNodeClick(event: MouseEvent, node: CaptureAppNode): void {
  if (event.shiftKey) {
    event.preventDefault()
    window.getSelection?.()?.removeAllRanges()
    capture.selectAppRange(
      node.key,
      filteredAppTree.value.map((n) => n.key),
      event.metaKey || event.ctrlKey,
    )
    return
  }
  if (event.metaKey || event.ctrlKey) {
    event.preventDefault()
    capture.toggleFocusApp(node.key)
    return
  }
  capture.selectApp(node.key)
}

function handleAppNodeKeydown(event: KeyboardEvent, node: CaptureAppNode): void {
  if (event.key === 'ArrowRight') {
    event.preventDefault()
    capture.setAppExpanded(node.key, true)
  } else if (event.key === 'ArrowLeft') {
    event.preventDefault()
    capture.setAppExpanded(node.key, false)
  }
}

async function handleTogglePinHost(host: string): Promise<void> {
  const wasPinned = capture.isHostPinned(host)
  const ok = await capture.togglePinHost(host)
  closeMenus()
  if (ok) {
    capture.setNotice(
      'success',
      t(wasPinned ? 'capture.toast.bookmarkUnpinned' : 'capture.toast.bookmarkPinned', {
        label: host,
      }),
    )
  } else if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
  }
}

async function handleTogglePinApp(appKey: string, label: string): Promise<void> {
  const wasPinned = capture.isAppPinned(appKey)
  const ok = await capture.togglePinApp(appKey, label)
  closeMenus()
  if (ok) {
    capture.setNotice(
      'success',
      t(wasPinned ? 'capture.toast.bookmarkUnpinned' : 'capture.toast.bookmarkPinned', {
        label,
      }),
    )
  } else if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
  }
}

async function handleRemoveBookmark(bm: CaptureBookmark): Promise<void> {
  const ok = await capture.removePinnedBookmark(bm.kind, bm.key)
  closeMenus()
  if (ok) {
    capture.setNotice('success', t('capture.toast.bookmarkUnpinned', { label: bm.label }))
  }
}

async function handleHideApp(appKey: string, label: string): Promise<void> {
  closeMenus()
  const ok = await capture.hideApp(appKey)
  if (ok) {
    capture.setNotice('success', t('capture.toast.appHidden', { app: label }))
  } else if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
  }
}

async function handleHideApps(appKeys: string[]): Promise<void> {
  closeMenus()
  const ok = await capture.hideApps(appKeys)
  if (ok) {
    capture.setNotice('success', t('capture.toast.appsHidden', { n: appKeys.length }))
  } else if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
  }
}

async function handleUnhideApp(appKey: string): Promise<void> {
  const ok = await capture.unhideApp(appKey)
  if (ok) {
    capture.setNotice('success', t('capture.toast.appUnhidden', { app: appFocusLabel(appKey) }))
  } else if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
  }
}

async function handleClearHiddenApps(): Promise<void> {
  hiddenAppsMenuOpen.value = false
  const ok = await capture.clearHiddenApps()
  if (ok) {
    capture.setNotice('success', t('capture.toast.hiddenAppsCleared'))
  } else if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
  }
}

async function handleDeleteEntriesByApps(appKeys: string[]): Promise<void> {
  closeMenus()
  if (appKeys.length === 0) return
  const removed = await capture.deleteEntriesByApps(appKeys)
  if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
    return
  }
  if (removed > 0) {
    capture.setNotice(
      'success',
      t('capture.toast.deletedCountUndoable', { n: removed, shortcut: formatShortcut('Z') }),
    )
  }
}

function detailAppSummaryText(detail: CaptureEntryDetail): string {
  const kind = resolveEntryAppKind(detail.summary)
  const label =
    kind === 'unknown'
      ? t('capture.app.unknown')
      : kind === 'replay'
        ? t('capture.app.replay')
        : resolveEntryAppLabel(detail.summary, t('capture.app.unknown'))
  const parts = [label]
  if (detail.summary.client_pid) {
    parts.push(t('capture.app.pidLabel', { pid: detail.summary.client_pid }))
  } else if (kind === 'remote_device') {
    parts.push(t('capture.app.remoteDevice'))
  }
  return parts.join(' · ')
}

const activeWsFrames = computed(() => activeDetail.value?.ws_frames ?? [])
const showWsTab = computed<boolean>(
  () =>
    activeWsFrames.value.length > 0 ||
    activeDetail.value?.summary.resource_type === 'ws' ||
    activeDetail.value?.summary.scheme === 'ws' ||
    activeDetail.value?.summary.scheme === 'wss',
)

const caBadgeLabel = computed(() => {
  const s = capture.status.ca_trust_state
  if (s === 'trusted') return t('capture.toolbar.caBadgeTrusted')
  if (s === 'untrusted') return t('capture.toolbar.caBadgeUntrusted')
  if (s === 'not_exported') return t('capture.toolbar.caBadgeNotExported')
  return t('capture.toolbar.caBadgeUnknown')
})

const caBadgeTone = computed(() => {
  const s = capture.status.ca_trust_state
  if (s === 'trusted') return 'is-ok'
  if (s === 'untrusted') return 'is-warn'
  return 'is-muted'
})

const recordingBtnDisabled = computed(
  () => capture.busy || (!capture.status.running && !capture.status.recording_paused),
)

const recordingBtnTooltip = computed(() => {
  if (!capture.status.running && !capture.status.recording_paused) {
    return t('capture.toolbar.pauseRecordingIdleTip')
  }
  return capture.status.recording_paused
    ? t('capture.toolbar.resumeRecordingTip')
    : t('capture.toolbar.pauseRecordingTip')
})

const filteredDomainTree = computed(() => {
  const q = treeFilter.value.trim().toLowerCase()
  if (!q) return capture.domainTree
  return capture.domainTree.filter((node) => node.host.toLowerCase().includes(q))
})

const virtualWin = computed(() => {
  const listOffset = ROW_HEIGHT + capture.pendingIntercepts.length * ROW_HEIGHT
  return computeVirtualWindow(
    capture.filteredEntries.length,
    Math.max(0, scrollTop.value - listOffset),
    viewportHeight.value,
    ROW_HEIGHT,
    8,
  )
})

const visibleRows = computed(() =>
  capture.filteredEntries.slice(virtualWin.value.startIndex, virtualWin.value.endIndex),
)

const activeDetail = computed(() => capture.selectedDetail)

const requestQueryPairs = computed(() => {
  const qs = activeDetail.value?.summary.query_string ?? ''
  if (!qs) return []
  return Array.from(new URLSearchParams(qs).entries())
})

const requestCookies = computed(() => parseCookiesFromHeaders(activeDetail.value?.request_headers ?? {}, 'cookie'))
const responseCookies = computed(() => parseCookiesFromHeaders(activeDetail.value?.response_headers ?? {}, 'set-cookie'))

const formattedReqBody = computed(() => {
  if (inspectorTab.value !== 'request' || reqSubTab.value !== 'body') return ''
  const d = activeDetail.value
  if (!d || !d.request_body_preview) return ''
  if (reqBodyView.value === 'hex') return formatHexDump(d.request_body_preview, d.request_body_is_base64)
  if (d.request_body_is_base64) return d.request_body_preview
  if (reqBodyView.value === 'pretty' && d.request_body_preview.length <= MAX_PRETTY_CHARS) {
    return prettyJsonLossless(d.request_body_preview) ?? d.request_body_preview
  }
  return d.request_body_preview
})

const formattedRespBody = computed(() => {
  if (inspectorTab.value !== 'response' || respSubTab.value !== 'body') return ''
  const d = activeDetail.value
  if (!d || !d.response_body_preview) return ''
  if (respBodyView.value === 'hex') return formatHexDump(d.response_body_preview, d.response_body_is_base64)
  if (d.response_body_is_base64) return d.response_body_preview
  if (respBodyView.value === 'pretty' && d.response_body_preview.length <= MAX_PRETTY_CHARS) {
    return prettyJsonLossless(d.response_body_preview) ?? d.response_body_preview
  }
  return d.response_body_preview
})

const safeImageDataUrl = computed(() => {
  const d = activeDetail.value
  if (!d || !d.response_body_is_base64 || !d.response_body_preview) return null
  const ct = d.summary.content_type.split(';')[0].trim().toLowerCase()
  if (['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(ct)) {
    return `data:${ct};base64,${d.response_body_preview}`
  }
  return null
})

const timingSegments = computed(() =>
  buildCaptureTimingSegments(activeDetail.value?.timing, {
    dns: t('capture.inspector.timingDns'),
    tcp: t('capture.inspector.timingTcp'),
    tls: t('capture.inspector.timingTls'),
    ttfb: t('capture.inspector.timingTtfb'),
    download: t('capture.inspector.timingDownload'),
    overhead: t('capture.inspector.timingOverhead'),
  }),
)

const diffLines = computed(() => {
  if (inspectorTab.value !== 'diff') return []
  if (!capture.compareBaseDetail || !activeDetail.value) return []
  return computeCaptureBodyDiff(
    capture.compareBaseDetail.response_body_preview,
    activeDetail.value.response_body_preview,
  )
})

const hasDiffChanges = computed(() => diffLines.value.some((l) => l.kind !== 'same'))

watch(showWsTab, (visible) => {
  if (!visible && inspectorTab.value === 'ws') {
    inspectorTab.value = 'overview'
  }
})

function parseCookiesFromHeaders(headers: Record<string, string>, targetKey: string): Array<[string, string]> {
  const raw = Object.entries(headers).find(([k]) => k.toLowerCase() === targetKey)?.[1]
  if (!raw) return []
  if (targetKey === 'set-cookie') {
    return raw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const firstPart = line.split(';')[0]?.trim() ?? ''
        const idx = firstPart.indexOf('=')
        return idx >= 0 ? [firstPart.slice(0, idx), firstPart.slice(idx + 1)] : [firstPart, '']
      })
  }
  return raw
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const idx = part.indexOf('=')
      return idx >= 0 ? [part.slice(0, idx), part.slice(idx + 1)] : [part, '']
    })
}

function formatStartTime(ms: number): string {
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

function tlsStateTip(state: CaptureEntrySummary['tls_state']): string {
  if (state === 'mitm_decrypted') return t('capture.table.tlsDecryptedTip')
  if (state === 'bypass_tunnel') return t('capture.table.tlsBypassTip')
  if (state === 'tls_failed') return t('capture.table.tlsFailedTip')
  return t('capture.table.plainHttpTip')
}

function statusChipClass(row: CaptureEntrySummary): string {
  if (row.intercepted_phase && row.status_code === null) return 'code--hold'
  if (row.error_code || row.status_code === null) return 'code--err'
  if (row.status_code >= 500) return 'code--5xx'
  if (row.status_code >= 400) return 'code--4xx'
  if (row.status_code >= 300) return 'code--3xx'
  return 'code--2xx'
}

function methodChipStyle(method: string): string {
  const tone = httpMethodTone(method)
  if (tone === 'get') return 'm--get'
  if (tone === 'post') return 'm--post'
  if (tone === 'put') return 'm--put'
  if (tone === 'delete') return 'm--delete'
  if (tone === 'patch') return 'm--patch'
  return 'm--other'
}

function onListScroll(): void {
  if (!listScrollRef.value) return
  scrollTop.value = listScrollRef.value.scrollTop
}

async function handleToggleProxy(): Promise<void> {
  const ok = await capture.toggleProxy()
  if (!ok && capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
    return
  }
  capture.setNotice(
    'success',
    capture.status.running
      ? t('capture.toast.proxyStarted', { host: capture.status.bind_host, port: capture.status.port })
      : t('capture.toast.proxyStopped'),
  )
}

async function handleApplyQuickPort(): Promise<void> {
  portError.value = ''
  const parsed = Number(portInput.value.trim())
  if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
    portError.value = t('capture.toast.invalidPort')
    return
  }
  const ok = await capture.quickUpdatePort(parsed)
  if (!ok && capture.lastError) {
    portError.value = formatHostError(capture.lastError, workbench.locale)
    return
  }
  portPopoverOpen.value = false
  capture.setNotice('success', t('capture.toast.portUpdated', { port: parsed }))
}

async function handleToggleSystemProxy(): Promise<void> {
  const next = !capture.status.system_proxy_enabled
  const ok = await capture.setSystemProxy(next)
  if (!ok && capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
    return
  }
  capture.setNotice('success', next ? t('capture.toast.sysProxyEnabled') : t('capture.toast.sysProxyRestored'))
}

async function handleStartAndEnableSystemProxy(): Promise<void> {
  const ok = await capture.setSystemProxy(true)
  if (!ok && capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
    return
  }
  capture.setNotice('success', t('capture.toast.sysProxyEnabled'))
}

async function handleToggleHttpsDecryptMode(): Promise<void> {
  const nextMode = capture.settings.https_decrypt_mode === 'http_only' ? 'all' : 'http_only'
  const ok = await capture.updateSettings({
    ...capture.settings,
    https_decrypt_mode: nextMode,
  })
  if (!ok && capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
    return
  }
  capture.setNotice(
    'success',
    nextMode === 'http_only' ? t('capture.toast.httpsModeHttpOnly') : t('capture.toast.httpsModeAll'),
  )
}

async function handleToggleCaptureLoopback(): Promise<void> {
  const next = !capture.settings.capture_loopback
  const ok = await capture.updateSettings({
    ...capture.settings,
    capture_loopback: next,
  })
  if (!ok && capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
    return
  }
  capture.setNotice(
    'success',
    next ? t('capture.toast.loopbackToggledOn') : t('capture.toast.loopbackToggledOff'),
  )
}

async function handleCopyTerminalProxyCmd(): Promise<void> {
  const proxyUrl = `http://${capture.status.bind_host}:${capture.status.port}`
  const cmd = `export HTTP_PROXY=${proxyUrl} HTTPS_PROXY=${proxyUrl} http_proxy=${proxyUrl} https_proxy=${proxyUrl}`
  await copyText(cmd, 'capture.toast.envCmdCopied')
}

async function handleLaunchCaptureBrowser(): Promise<void> {
  const name = await capture.launchCaptureBrowser()
  if (!name && capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
    return
  }
  capture.setNotice('success', t('capture.toast.browserLaunched', { name: name ?? 'Browser' }))
}

async function handleLaunchCaptureTerminal(): Promise<void> {
  const name = await capture.launchCaptureTerminal()
  if (!name && capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
    return
  }
  capture.setNotice('success', t('capture.toast.terminalLaunched', { name: name ?? 'Terminal' }))
}

async function handleRecheckCaTrust(): Promise<void> {
  await capture.checkCaTrust()
}

async function handleSwitchUpstreamToDirect(): Promise<void> {
  const ok = await capture.switchUpstreamToDirect()
  if (!ok && capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
    return
  }
  capture.setNotice('success', t('capture.toast.switchedToDirect'))
}

async function handleRedetectUpstream(): Promise<void> {
  const found = await capture.detectUpstreamProxy()
  if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
    return
  }
  if (!found) {
    capture.setNotice('success', t('capture.toast.upstreamClearedDirect'))
    return
  }
  try {
    const probe = await capture.probeUpstreamProxy(null)
    if (probe.reachable) {
      capture.setNotice('success', t('capture.sysProxy.detectedUpstream', { proxy: found }))
    } else {
      capture.setNotice('warning', t('capture.toast.upstreamStillUnreachable', { proxy: found }))
    }
  } catch (err: unknown) {
    capture.setNotice('warning', formatHostError(err, workbench.locale))
  }
}

async function handleSelectRow(entry: CaptureEntrySummary): Promise<void> {
  showingBreakpointView.value = false
  await capture.selectEntry(entry.id)
}

function handleRowMouseDown(event: MouseEvent): void {
  if (event.shiftKey || event.metaKey || event.ctrlKey) {
    event.preventDefault()
    if (event.shiftKey) {
      window.getSelection?.()?.removeAllRanges()
    }
  }
}

function handleRowClick(event: MouseEvent, entry: CaptureEntrySummary): void {
  showingBreakpointView.value = false
  if (event.shiftKey) {
    event.preventDefault()
    window.getSelection?.()?.removeAllRanges()
    void capture.selectEntryRange(entry.id, capture.filteredEntries, event.metaKey || event.ctrlKey)
    return
  }
  if (event.metaKey || event.ctrlKey) {
    event.preventDefault()
    void capture.toggleSelectEntry(entry.id)
    return
  }
  void capture.selectEntry(entry.id)
}

function scrollRowIntoView(index: number): void {
  const el = listScrollRef.value
  if (!el || index < 0) return
  const headOffset = ROW_HEIGHT + capture.pendingIntercepts.length * ROW_HEIGHT
  const rowTop = headOffset + index * ROW_HEIGHT
  const rowBottom = rowTop + ROW_HEIGHT
  const viewTop = el.scrollTop + headOffset
  const viewBottom = el.scrollTop + (el.clientHeight || viewportHeight.value)
  if (rowTop < viewTop) {
    const nextTop = Math.max(0, rowTop - headOffset)
    el.scrollTop = nextTop
    scrollTop.value = nextTop
  } else if (rowBottom > viewBottom) {
    const nextTop = Math.max(0, rowBottom - (el.clientHeight || viewportHeight.value))
    el.scrollTop = nextTop
    scrollTop.value = nextTop
  }
}

async function handleBypassHost(host: string): Promise<void> {
  const ok = await capture.addDomainRule('blacklist', host)
  if (ok) {
    capture.setNotice('success', t('capture.toast.bypassAdded', { host }))
  } else if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
  }
}

async function handleWhitelistHost(host: string): Promise<void> {
  const ok = await capture.addDomainRule('whitelist', host)
  if (ok) {
    capture.setNotice('success', t('capture.toast.whitelistAdded', { host }))
  } else if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
  }
}

async function handleClearAll(): Promise<void> {
  const removed = await capture.clearEntries()
  if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
    return
  }
  treeFilter.value = ''
  scrollTop.value = 0
  if (listScrollRef.value) listScrollRef.value.scrollTop = 0
  capture.setNotice(
    'success',
    removed > 0
      ? t('capture.toast.clearedCountUndoable', { n: removed, shortcut: formatShortcut('Z') })
      : t('capture.toast.clearedCount', { n: 0 }),
  )
}

async function handleExportHar(redact: boolean): Promise<void> {
  harMenuOpen.value = false
  const har = await capture.exportHar(null, redact)
  if (!har) {
    if (capture.lastError) {
      capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
    }
    return
  }
  downloadTextFile('simmock-capture.har', har)
  capture.setNotice('success', t('capture.toast.harExported'))
}

async function handleExportIdsHar(ids: string[]): Promise<void> {
  const har = await capture.exportHar(ids, capture.settings.redact_sensitive_on_export)
  if (!har) {
    if (capture.lastError) {
      capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
    }
    return
  }
  downloadTextFile('simmock-capture-selected.har', har)
  capture.setNotice('success', t('capture.toast.harExported'))
}

async function handleImportHarFile(event: Event): Promise<void> {
  harMenuOpen.value = false
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  const text = await file.text()
  const imported = await capture.importHar(text)
  input.value = ''
  if (imported) {
    capture.setNotice('success', t('capture.toast.harImported', { n: imported.length }))
  } else if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
  }
}

function downloadTextFile(filename: string, text: string): void {
  const blob = new Blob([text], { type: 'application/json;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

async function ensureEntryDetail(entryId?: string): Promise<CaptureEntryDetail | null> {
  const targetId = entryId ?? activeDetail.value?.summary.id
  if (!targetId) return null
  if (activeDetail.value?.summary.id === targetId) return activeDetail.value
  await capture.selectEntry(targetId)
  return capture.selectedDetail?.summary.id === targetId ? capture.selectedDetail : null
}

async function handleEditAndReplay(entryId?: string): Promise<void> {
  const d = await ensureEntryDetail(entryId)
  if (!d) return
  openCaptureEntryInApiCaller(d)
  capture.setNotice('success', t('capture.toast.sentToDebugger'))
}

async function handleReplayOnce(entryId?: string): Promise<void> {
  replayMenuOpen.value = false
  const targetId = entryId ?? activeDetail.value?.summary.id
  if (!targetId) return
  const res = await capture.replayEntry(targetId)
  if (res) {
    capture.setNotice('success', t('capture.toast.replayCompleted', { status: res.summary.status_code ?? 'ERR' }))
  } else if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
  }
}

async function handleRunAdvancedReplay(): Promise<void> {
  const targetId = activeDetail.value?.summary.id
  if (!targetId) return
  const report = await capture.replayAdvanced({
    entry_id: targetId,
    count: Math.min(100, Math.max(1, Math.round(replayCount.value || 1))),
    concurrency: Math.min(10, Math.max(1, Math.round(replayConcurrency.value || 1))),
    interval_ms: Math.min(10000, Math.max(0, Math.round(replayIntervalMs.value || 0))),
    skip_breakpoints: replaySkipBp.value,
  })
  if (report) {
    replayMenuOpen.value = false
    capture.setNotice(
      'success',
      t('capture.replay.reportSummary', {
        total: report.total,
        ok: report.succeeded,
        fail: report.failed,
        avg: report.avg_ms.toFixed(1),
        min: report.min_ms.toFixed(1),
        p95: report.p95_ms.toFixed(1),
        max: report.max_ms.toFixed(1),
      }),
    )
  } else if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
  }
}

async function handleSaveAsRequest(entryId?: string): Promise<void> {
  const d = await ensureEntryDetail(entryId)
  if (!d) return
  if (!workspace.activeWorkspaceId) {
    needWorkspaceModalOpen.value = true
    return
  }
  const proto: ProtocolKind =
    d.summary.resource_type === 'sse'
      ? 'sse'
      : d.summary.resource_type === 'ws'
        ? 'websocket'
        : 'http'
  const draft = requests.createDefaultSavedRequest(proto, '')
  const reqHeaders = capture.settings.redact_sensitive_on_export
    ? redactCaptureHeaders(d.request_headers)
    : d.request_headers
  draft.name = `${d.summary.method} ${d.summary.path || '/'}`
  draft.method = d.summary.method.toUpperCase()
  draft.url = buildCaptureFullUrl(d.summary)
  draft.headers = Object.entries(reqHeaders)
    .filter(([k]) => !k.startsWith(':') && !['host', 'content-length'].includes(k.toLowerCase()))
    .map(([key, value]) => ({ key, value, enabled: true, description: '' }))
  if (!d.request_body_is_base64 && d.request_body_preview) {
    draft.body_mode = 'raw'
    draft.body_text = d.request_body_preview
  }
  requests.upsertRequest(draft)
  const saved = await requests.saveRequests()
  if (!saved && requests.lastError) {
    capture.setNotice('danger', formatHostError(requests.lastError, workbench.locale))
    return
  }
  capture.setNotice('success', t('capture.contextMenu.saveAsRequest'))
}

const HOP_BY_HOP_MOCK_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
])

async function handleSaveAsMock(entryId?: string): Promise<boolean> {
  const d = await ensureEntryDetail(entryId)
  if (!d) return false
  if (!workspace.activeWorkspaceId) {
    needWorkspaceModalOpen.value = true
    return false
  }
  const baseHeaders = capture.settings.redact_sensitive_on_export
    ? redactCaptureHeaders(d.response_headers)
    : d.response_headers
  const respHeaders: Record<string, string> = {}
  for (const [k, v] of Object.entries(baseHeaders)) {
    if (!HOP_BY_HOP_MOCK_HEADERS.has(k.toLowerCase())) {
      respHeaders[k] = v
    }
  }
  const method = d.summary.method.toUpperCase()
  const path = d.summary.path || '/'
  const apiKey = computeApiKey({ protocol: 'http', method, path })

  let formattedBody = d.response_body_preview
  let isJson = false
  if (!d.response_body_is_base64 && d.response_body_preview) {
    try {
      const parsed = JSON.parse(d.response_body_preview)
      formattedBody = JSON.stringify(parsed, null, 2)
      isJson = true
    } catch {
      formattedBody = d.response_body_preview
    }
  }
  const baseStubName = `captured-${d.summary.status_code ?? 200}`

  workspace.mutateDraftProject((project) => {
    const existing = project.apis.find((api) => computeApiKey(api) === apiKey)
    let stubName = baseStubName
    if (existing) {
      const taken = new Set(existing.examples.map((ex) => ex.name))
      let seq = 2
      while (taken.has(stubName)) {
        stubName = `${baseStubName}-${seq}`
        seq += 1
      }
      const stub: ExampleStub = {
        ...createDefaultExampleStub('http', existing.examples.length + 1),
        name: stubName,
        status_code: d.summary.status_code ?? 200,
        response_headers: respHeaders,
        response_body: formattedBody,
        response_format: isJson ? 'json' : 'text',
        is_recorded: true,
        is_default: existing.examples.length === 0,
        sort_order: existing.examples.length + 1,
      }
      existing.examples.push(stub)
    } else {
      const stub: ExampleStub = {
        ...createDefaultExampleStub('http', 1),
        name: stubName,
        status_code: d.summary.status_code ?? 200,
        response_headers: respHeaders,
        response_body: formattedBody,
        response_format: isJson ? 'json' : 'text',
        is_recorded: true,
        is_default: true,
        sort_order: 1,
      }
      const nextApi = createDefaultApiSpec('http')
      nextApi.method = method
      nextApi.path = path
      nextApi.name = `${method} ${path}`
      nextApi.examples = [stub]
      project.apis.push(nextApi)
    }
  })
  const saved = await workspace.saveWorkspace()
  if (!saved && workspace.lastError) {
    capture.setNotice('danger', formatHostError(workspace.lastError, workbench.locale))
    return false
  }
  workbench.selectMockApiKey(apiKey)
  if (d.response_body_is_base64) {
    capture.setNotice('warning', t('capture.inspector.binaryNotice'))
  } else {
    capture.setNotice('success', t('capture.contextMenu.saveAsMock'))
  }
  return true
}

async function handleMapToLocalMock(entryId?: string): Promise<void> {
  const d = await ensureEntryDetail(entryId)
  if (!d) return
  if (!workspace.activeWorkspaceId) {
    needWorkspaceModalOpen.value = true
    return
  }
  const savedOk = await handleSaveAsMock(d.summary.id)
  if (!savedOk) return
  let mockPort = workspace.activeMockStatus?.running ? workspace.activeMockStatus.port : 0
  if (!mockPort) {
    const started = await workspace.startMock()
    mockPort = started?.running ? started.port : 0
  }
  if (!mockPort || mockPort < 1024) {
    if (workspace.lastError) {
      capture.setNotice('danger', formatHostError(workspace.lastError, workbench.locale))
    } else {
      capture.setNotice('danger', t('capture.toast.invalidPort'))
    }
    return
  }
  const method = d.summary.method.toUpperCase()
  const path = d.summary.path || '/'
  const pattern = `*://${d.summary.host}${path}*`
  const ok = await capture.saveRewriteRule({
    id: `rw-mock-${Date.now()}`,
    name: `${method} ${d.summary.host}${path}`,
    enabled: true,
    kind: 'map_local_mock',
    url_pattern: pattern,
    is_regex: false,
    methods: [method],
    target_url: null,
    local_file_path: null,
    mock_port: mockPort,
    mock_path_override: path,
    actions: [],
    sort_order: 1,
  })
  if (ok) {
    capture.setNotice('success', t('capture.toast.mappedToLocalMock', { port: mockPort }))
  } else if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
  }
}

async function handleHideHost(host: string): Promise<void> {
  const ok = await capture.hideHost(host)
  if (ok) {
    capture.setNotice('success', t('capture.toast.hostHidden', { host }))
  } else if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
  }
}

async function handleUnhideHost(host: string): Promise<void> {
  const ok = await capture.unhideHost(host)
  if (ok) {
    capture.setNotice('success', t('capture.toast.hostUnhidden', { host }))
  } else if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
  }
}

async function handleClearHiddenHosts(): Promise<void> {
  hiddenHostsMenuOpen.value = false
  const ok = await capture.clearHiddenHosts()
  if (ok) {
    capture.setNotice('success', t('capture.toast.hiddenCleared'))
  } else if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
  }
}

async function handleThrottlePresetSelect(
  next: 'off' | 'fast4g' | 'regular3g' | 'slow3g' | 'high_latency',
): Promise<void> {
  const ok = await capture.setThrottleProfile(next)
  if (!ok && capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
  }
}

async function handleApplyCustomThrottle(values: CustomThrottleValues): Promise<void> {
  const ok = await capture.setCustomThrottle(values)
  if (ok) {
    capture.setNotice('success', t('capture.toast.throttleCustomApplied'))
  } else if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
  }
}

async function copyText(value: string, toastKey: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value)
    capture.setNotice('success', t(toastKey))
  } catch {
    // Non-fatal in headless preview.
  }
}

async function handleCopyCurl(entryId?: string): Promise<void> {
  const d = await ensureEntryDetail(entryId)
  if (!d) return
  const curl = buildCaptureCurl(d, capture.settings.redact_sensitive_on_export)
  await copyText(curl, 'capture.toast.curlCopied')
}

function colorMarkLabel(color: CaptureColorMark): string {
  return t(`capture.colors.${color}`)
}

function rowEffectiveColor(row: CaptureEntrySummary): CaptureColorMark | null {
  return capture.getEffectiveEntryColor(row)
}

function hostColorClass(host: string): string {
  const c = capture.getHostColor(host)
  return c ? `is-mark-${c}` : ''
}

function rowColorClass(row: CaptureEntrySummary): string {
  const c = rowEffectiveColor(row)
  return c ? `is-mark-${c}` : ''
}

function isRowContiguousTop(row: CaptureEntrySummary, localIdx: number): boolean {
  if (!capture.isEntrySelected(row.id)) return false
  const absIdx = virtualWin.value.startIndex + localIdx
  if (absIdx <= 0) return false
  const prev = capture.filteredEntries[absIdx - 1]
  return Boolean(prev && capture.isEntrySelected(prev.id))
}

function isRowContiguousBottom(row: CaptureEntrySummary, localIdx: number): boolean {
  if (!capture.isEntrySelected(row.id)) return false
  const absIdx = virtualWin.value.startIndex + localIdx
  const next = capture.filteredEntries[absIdx + 1]
  return Boolean(next && capture.isEntrySelected(next.id))
}

function isHostContiguousTop(host: string, idx: number): boolean {
  if (!isHostNodeActive(host) || idx <= 0) return false
  const prev = filteredDomainTree.value[idx - 1]
  return Boolean(prev && isHostNodeActive(prev.host))
}

function isHostContiguousBottom(host: string, idx: number): boolean {
  if (!isHostNodeActive(host)) return false
  const next = filteredDomainTree.value[idx + 1]
  return Boolean(next && isHostNodeActive(next.host))
}

function pendingHostColor(url: string): CaptureColorMark | null {
  const rawHost = parsePendingUrlParts(url).host.trim()
  if (!rawHost) return null
  const hostOnly = rawHost.startsWith('[')
    ? rawHost.slice(1, rawHost.indexOf(']') > 0 ? rawHost.indexOf(']') : rawHost.length)
    : rawHost.split(':')[0]
  return capture.getHostColor(hostOnly)
}

function isFilterColorActive(color: CaptureColorMark): boolean {
  return capture.filter.colors.includes(color)
}

function handleMarkHostColor(host: string, color: CaptureColorMark | null): void {
  const current = capture.getHostColor(host)
  capture.setHostColor(host, color !== null && current === color ? null : color)
  closeMenus()
}

const visibleFocusedHosts = computed<string[]>(() =>
  capture.domainTree
    .filter((node) => capture.isHostFocused(node.host))
    .map((node) => node.host),
)

const batchSharedHostColor = computed<CaptureColorMark | null>(() => {
  const hosts = visibleFocusedHosts.value
  if (hosts.length === 0) return null
  const first = capture.getHostColor(hosts[0])
  if (!first) return null
  for (let i = 1; i < hosts.length; i += 1) {
    if (capture.getHostColor(hosts[i]) !== first) return null
  }
  return first
})

const batchHasAnyHostColor = computed<boolean>(() =>
  visibleFocusedHosts.value.some((host) => capture.getHostColor(host) !== null),
)

const contextMenuIsMultiHost = computed<boolean>(() => {
  const menu = contextMenu.value
  return Boolean(
    menu?.kind === 'host' &&
      menu.host &&
      visibleFocusedHosts.value.length > 1 &&
      capture.isHostFocused(menu.host),
  )
})

function handleHostNodeClick(event: MouseEvent, host: string): void {
  if (event.shiftKey) {
    event.preventDefault()
    window.getSelection?.()?.removeAllRanges()
    const orderedHosts = filteredDomainTree.value.map((n) => n.host)
    capture.selectHostRange(host, orderedHosts, event.metaKey || event.ctrlKey)
    return
  }
  if (event.metaKey || event.ctrlKey) {
    event.preventDefault()
    capture.toggleFocusHost(host)
    return
  }
  capture.selectHost(host)
}

function handleBatchMarkHosts(hosts: string[], color: CaptureColorMark | null): void {
  if (hosts.length === 0) {
    closeMenus()
    return
  }
  const allSame = color !== null && hosts.every((h) => capture.getHostColor(h) === color)
  const nextColor = allSame ? null : color
  const affected = capture.setHostsColor(hosts, nextColor)
  closeMenus()
  if (affected > 0) {
    capture.setNotice(
      'success',
      nextColor === null
        ? t('capture.toast.batchHostsMarksCleared', { n: affected, shortcut: formatShortcut('Z') })
        : t('capture.toast.batchHostsMarked', { n: affected, shortcut: formatShortcut('Z') }),
    )
  }
}

async function handleHideHosts(hosts: string[]): Promise<void> {
  closeMenus()
  if (hosts.length === 0) return
  const ok = await capture.hideHosts(hosts)
  if (ok) {
    capture.setNotice('success', t('capture.toast.hostsHidden', { n: hosts.length }))
  } else if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
  }
}

async function handleDeleteEntriesByHosts(hosts: string[]): Promise<void> {
  closeMenus()
  if (hosts.length === 0) return
  const removed = await capture.deleteEntriesByHosts(hosts)
  if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
    return
  }
  if (removed > 0) {
    capture.setNotice(
      'success',
      t('capture.toast.deletedCountUndoable', { n: removed, shortcut: formatShortcut('Z') }),
    )
  }
}

const visibleSelectedIds = computed<string[]>(() => capture.visibleSelectedIds)
const batchSharedOwnColor = computed<CaptureColorMark | null>(() => {
  const ids = visibleSelectedIds.value
  if (ids.length === 0) return null
  const first = capture.getEntryOwnColor(ids[0])
  if (!first) return null
  for (let i = 1; i < ids.length; i += 1) {
    if (capture.getEntryOwnColor(ids[i]) !== first) return null
  }
  return first
})
const batchHasAnyOwnColor = computed<boolean>(() =>
  visibleSelectedIds.value.some((id) => capture.getEntryOwnColor(id) !== null),
)
const contextMenuIsMulti = computed<boolean>(() => {
  const menu = contextMenu.value
  return Boolean(
    menu?.kind === 'row' &&
      menu.entry &&
      visibleSelectedIds.value.length > 1 &&
      capture.isEntrySelected(menu.entry.id),
  )
})

function handleMarkEntryColor(entryId: string, color: CaptureColorMark | null): void {
  const current = capture.getEntryOwnColor(entryId)
  capture.setEntryColor(entryId, color !== null && current === color ? null : color)
  closeMenus()
}

function handleBatchMarkEntries(ids: string[], color: CaptureColorMark | null): void {
  if (ids.length === 0) {
    closeMenus()
    return
  }
  const allSame = color !== null && ids.every((id) => capture.getEntryOwnColor(id) === color)
  const nextColor = allSame ? null : color
  const affected = capture.setEntriesColor(ids, nextColor)
  closeMenus()
  if (affected > 0) {
    capture.setNotice(
      'success',
      nextColor === null
        ? t('capture.toast.batchMarksCleared', { n: affected, shortcut: formatShortcut('Z') })
        : t('capture.toast.batchMarkedCount', { n: affected, shortcut: formatShortcut('Z') }),
    )
  }
}

async function handleDeleteEntries(ids: string[]): Promise<void> {
  if (ids.length === 0) {
    closeMenus()
    return
  }
  closeMenus()
  const removed = await capture.deleteEntries(ids)
  if (capture.lastError) {
    capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
    return
  }
  if (removed > 0) {
    capture.setNotice(
      'success',
      t('capture.toast.deletedCountUndoable', { n: removed, shortcut: formatShortcut('Z') }),
    )
  }
}

function handleClearAllColorMarks(): void {
  const cleared = capture.clearAllColorMarks()
  closeMenus()
  if (cleared > 0) {
    capture.setNotice(
      'success',
      t('capture.toast.allMarksCleared', { shortcut: formatShortcut('Z') }),
    )
  }
}

function repositionContextMenu(): void {
  const menu = contextMenu.value
  const el = contextMenuRef.value
  if (!menu || !el) return
  const { width, height } = measureMenuNaturalSize(el)
  const pos = computeContextMenuPosition(
    { x: menu.anchorX, y: menu.anchorY },
    {
      menuWidth: width,
      menuHeight: height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      padding: 8,
    },
  )
  menu.x = pos.left
  menu.y = pos.top
  menu.maxWidth = pos.maxWidth
  menu.maxHeight = pos.maxHeight
}

function openContextMenuAt(
  anchorX: number,
  anchorY: number,
  estWidth: number,
  estHeight: number,
  payload: Pick<ContextMenuState, 'kind' | 'entry' | 'host' | 'appKey' | 'appLabel' | 'bookmark'>,
): void {
  facetFilterPopoverOpen.value = false
  const pos = computeContextMenuPosition(
    { x: anchorX, y: anchorY },
    {
      menuWidth: estWidth,
      menuHeight: estHeight,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      padding: 8,
    },
  )
  contextMenu.value = {
    anchorX,
    anchorY,
    x: pos.left,
    y: pos.top,
    maxWidth: pos.maxWidth,
    maxHeight: pos.maxHeight,
    ...payload,
  }
  void nextTick(() => repositionContextMenu())
}

function handleWindowContextMenuCapture(event: MouseEvent): void {
  if (!contextMenu.value) return
  const target = event.target as Node | null
  if (target && contextMenuRef.value?.contains(target)) return
  closeMenus()
}

function openRowContextMenu(event: MouseEvent, entry: CaptureEntrySummary): void {
  event.preventDefault()
  event.stopPropagation()
  if (!capture.isEntrySelected(entry.id)) {
    void handleSelectRow(entry)
  }
  const isMulti = visibleSelectedIds.value.length > 1 && capture.isEntrySelected(entry.id)
  openContextMenuAt(
    event.clientX,
    event.clientY,
    isMulti ? 240 : 260,
    isMulti ? 240 : 640,
    { kind: 'row', entry },
  )
}

function openBlankContextMenu(event: MouseEvent): void {
  event.preventDefault()
  openContextMenuAt(event.clientX, event.clientY, 220, 260, { kind: 'blank' })
}

function openHostContextMenu(event: MouseEvent, host: string): void {
  event.preventDefault()
  event.stopPropagation()
  openContextMenuAt(event.clientX, event.clientY, 240, 380, { kind: 'host', host })
}

function openAppContextMenu(event: MouseEvent, node: CaptureAppNode): void {
  event.preventDefault()
  event.stopPropagation()
  openContextMenuAt(event.clientX, event.clientY, 240, 260, {
    kind: 'app',
    appKey: node.key,
    appLabel: node.label,
  })
}

function openBookmarkContextMenu(event: MouseEvent, bookmark: CaptureBookmark): void {
  event.preventDefault()
  event.stopPropagation()
  openContextMenuAt(event.clientX, event.clientY, 200, 120, {
    kind: 'bookmark',
    bookmark,
  })
}

function closeMenus(): void {
  contextMenu.value = null
  portPopoverOpen.value = false
  clientToolsMenuOpen.value = false
  harMenuOpen.value = false
  replayMenuOpen.value = false
  interceptMenuOpen.value = false
  moreActionsMenuOpen.value = false
  hiddenHostsMenuOpen.value = false
  hiddenAppsMenuOpen.value = false
  colorFilterMenuOpen.value = false
  facetFilterPopoverOpen.value = false
  throttlePopoverOpen.value = false
}

function toggleInspectorPopover(name: 'replay' | 'intercept' | 'more'): void {
  const nextOpen =
    name === 'replay'
      ? !replayMenuOpen.value
      : name === 'intercept'
        ? !interceptMenuOpen.value
        : !moreActionsMenuOpen.value
  replayMenuOpen.value = name === 'replay' && nextOpen
  interceptMenuOpen.value = name === 'intercept' && nextOpen
  moreActionsMenuOpen.value = name === 'more' && nextOpen
  if (nextOpen) {
    contextMenu.value = null
    portPopoverOpen.value = false
    clientToolsMenuOpen.value = false
    harMenuOpen.value = false
    hiddenHostsMenuOpen.value = false
    hiddenAppsMenuOpen.value = false
    colorFilterMenuOpen.value = false
    facetFilterPopoverOpen.value = false
    throttlePopoverOpen.value = false
  }
}

function handlePopoverMenuKeyDown(event: KeyboardEvent): void {
  const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End']
  if (!keys.includes(event.key)) return
  const menu = event.currentTarget as HTMLElement | null
  if (!menu) return
  const items = Array.from(
    menu.querySelectorAll<HTMLElement>(
      '[role="menuitem"]:not([disabled]), [role="menuitemcheckbox"]:not([disabled])',
    ),
  )
  if (items.length === 0) return
  event.preventDefault()
  const active = document.activeElement as HTMLElement | null
  const currentIdx = active ? items.indexOf(active) : -1
  let nextIdx = 0
  if (event.key === 'Home') {
    nextIdx = 0
  } else if (event.key === 'End') {
    nextIdx = items.length - 1
  } else if (event.key === 'ArrowDown') {
    nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % items.length
  } else if (event.key === 'ArrowUp') {
    nextIdx = currentIdx <= 0 ? items.length - 1 : currentIdx - 1
  }
  items[nextIdx]?.focus()
}

function toggleToolbarPopover(
  name: 'port' | 'clientTools' | 'har' | 'hiddenHosts' | 'hiddenApps' | 'colorFilter',
): void {
  const nextOpen =
    name === 'port'
      ? !portPopoverOpen.value
      : name === 'clientTools'
        ? !clientToolsMenuOpen.value
        : name === 'har'
          ? !harMenuOpen.value
          : name === 'hiddenHosts'
            ? !hiddenHostsMenuOpen.value
            : name === 'hiddenApps'
              ? !hiddenAppsMenuOpen.value
              : !colorFilterMenuOpen.value
  portPopoverOpen.value = name === 'port' && nextOpen
  clientToolsMenuOpen.value = name === 'clientTools' && nextOpen
  harMenuOpen.value = name === 'har' && nextOpen
  hiddenHostsMenuOpen.value = name === 'hiddenHosts' && nextOpen
  hiddenAppsMenuOpen.value = name === 'hiddenApps' && nextOpen
  colorFilterMenuOpen.value = name === 'colorFilter' && nextOpen
  if (nextOpen) {
    contextMenu.value = null
    replayMenuOpen.value = false
    interceptMenuOpen.value = false
    moreActionsMenuOpen.value = false
    facetFilterPopoverOpen.value = false
    throttlePopoverOpen.value = false
  }
}

async function addBreakpointFor(pattern: string): Promise<void> {
  closeMenus()
  const ok = await capture.saveBreakpoint({
    id: `bp-${Date.now()}`,
    name: pattern,
    enabled: true,
    url_pattern: pattern,
    is_regex: false,
    methods: [],
    break_request: true,
    break_response: false,
    status_filter: null,
    sort_order: 1,
  })
  if (!ok) {
    if (capture.lastError) {
      capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
    }
    return
  }
  await capture.setBreakpointsEnabled(true)
  capture.breakpointRulesModalOpen = true
}

function handleKeyDown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    const hadOverlay =
      Boolean(contextMenu.value) ||
      portPopoverOpen.value ||
      harMenuOpen.value ||
      replayMenuOpen.value ||
      interceptMenuOpen.value ||
      moreActionsMenuOpen.value ||
      hiddenHostsMenuOpen.value ||
      hiddenAppsMenuOpen.value ||
      facetFilterPopoverOpen.value ||
      throttlePopoverOpen.value ||
      needWorkspaceModalOpen.value
    closeMenus()
    needWorkspaceModalOpen.value = false
    if (!hadOverlay && capture.hasMultiSelection) {
      capture.clearSelection()
    }
    return
  }
  if (capture.hasOpenModal || workbench.hasOpenModal || needWorkspaceModalOpen.value) {
    return
  }
  const mod = event.metaKey || event.ctrlKey
  if (mod && event.key.toLowerCase() === 'f') {
    event.preventDefault()
    filterInputRef.value?.focus()
    return
  }
  if (mod && event.shiftKey && event.key.toLowerCase() === 'x') {
    event.preventDefault()
    void handleClearAll()
    return
  }
  if (showingBreakpointView.value && capture.activeIntercept) {
    return
  }
  const target = event.target as HTMLElement | null
  const tag = target?.tagName
  const inEditableOrInspector =
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    tag === 'BUTTON' ||
    tag === 'A' ||
    Boolean(target?.isContentEditable) ||
    Boolean(target?.closest?.('.monaco-editor')) ||
    Boolean(target?.closest?.('.cap-inspector'))
  if (!capture.filteredEntries.length || inEditableOrInspector) {
    return
  }
  if (mod && event.key.toLowerCase() === 'a') {
    event.preventDefault()
    void capture.selectAllFiltered()
    return
  }
  if (event.key === 'Delete' || event.key === 'Backspace') {
    if (visibleSelectedIds.value.length > 0) {
      event.preventDefault()
      void handleDeleteEntries(visibleSelectedIds.value)
    }
    return
  }
  const list = capture.filteredEntries
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    const curIdx = list.findIndex((e) => e.id === capture.selectedEntryId)
    const nextIdx =
      event.key === 'ArrowDown'
        ? Math.min(list.length - 1, curIdx + 1)
        : Math.max(0, curIdx <= 0 ? 0 : curIdx - 1)
    if (event.shiftKey) {
      void capture.selectEntryRange(list[nextIdx].id, list, false)
    } else {
      void handleSelectRow(list[nextIdx])
    }
    scrollRowIntoView(nextIdx)
  } else if (event.key === 'Enter' && activeDetail.value) {
    event.preventDefault()
    void handleEditAndReplay()
  }
}

watch(
  listScrollRef,
  (el) => {
    resizeObserver?.disconnect()
    resizeObserver = null
    if (!el) return
    viewportHeight.value = el.clientHeight || 420
    scrollTop.value = el.scrollTop
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (listScrollRef.value) {
          viewportHeight.value = listScrollRef.value.clientHeight || 420
        }
      })
      resizeObserver.observe(el)
    }
  },
  { flush: 'post', immediate: true },
)

let prevFilteredLen = 0
let prevFirstFilteredId: string | null = null

watch(
  () => capture.filteredEntries,
  (list) => {
    const el = listScrollRef.value
    const len = list.length
    const firstId = list[0]?.id ?? null
    const prepended = len > prevFilteredLen && prevFirstFilteredId !== null && firstId !== prevFirstFilteredId
    const addedCount = prepended ? len - prevFilteredLen : 0

    if (prepended && addedCount > 0) {
      if (capture.autoScroll) {
        scrollTop.value = 0
        if (el) el.scrollTop = 0
      } else if (scrollTop.value > 0) {
        const nextTop = scrollTop.value + addedCount * ROW_HEIGHT
        scrollTop.value = nextTop
        if (el) el.scrollTop = nextTop
      }
    }

    const listOffset = ROW_HEIGHT + capture.pendingIntercepts.length * ROW_HEIGHT
    const maxScroll = Math.max(0, len * ROW_HEIGHT + listOffset - viewportHeight.value)
    if (scrollTop.value > maxScroll) {
      scrollTop.value = maxScroll
      if (el) el.scrollTop = maxScroll
    }
    prevFilteredLen = len
    prevFirstFilteredId = firstId
  },
  { flush: 'post' },
)

function startPendingTickTimer(): void {
  if (pendingTickTimer !== null) return
  nowTickMs.value = Date.now()
  pendingTickTimer = setInterval(() => {
    nowTickMs.value = Date.now()
  }, 1000)
}

function stopPendingTickTimer(): void {
  if (pendingTickTimer !== null) {
    clearInterval(pendingTickTimer)
    pendingTickTimer = null
  }
}

watch(
  () => capture.pendingIntercepts.length > 0,
  (hasPending) => {
    if (hasPending) startPendingTickTimer()
    else stopPendingTickTimer()
  },
  { immediate: true },
)

onMounted(() => {
  document.addEventListener('click', closeMenus)
  document.addEventListener('keydown', handleKeyDown)
  window.addEventListener('resize', repositionContextMenu)
  window.addEventListener('blur', closeMenus)
  window.addEventListener('contextmenu', handleWindowContextMenuCapture, true)
})

const TREE_ANIMATION_FALLBACK_MS = 300
const TREE_REDUCED_FALLBACK_MS = 140
const treeAnimating = ref(false)
let treeAnimTimer: ReturnType<typeof setTimeout> | null = null

const capMainRef = ref<HTMLElement | null>(null)
const treeSlotRef = ref<HTMLElement | null>(null)
const inspectorPaneRef = ref<HTMLElement | null>(null)
const inspBodyRef = ref<HTMLElement | null>(null)
const dockStage = ref<'floating' | null>(null)
const dockOverlaySize = ref<{ width: number; height: number } | null>(null)
const dockAnimating = computed(() => dockStage.value !== null)
const dockInspectorStyle = computed<Record<string, string> | undefined>(() => {
  if (dockStage.value !== 'floating' || !dockOverlaySize.value) return undefined
  return {
    width: `${dockOverlaySize.value.width}px`,
    height: `${dockOverlaySize.value.height}px`,
  }
})
let dockAnimSeq = 0
let dockRetractAnim: Animation | null = null
let splitInspectorAnim: Animation | null = null
let inspBodyAnim: Animation | null = null

function computeTargetInspectorSize(layout: 'horizontal' | 'vertical'): {
  width: number
  height: number
} {
  const mainEl = capMainRef.value
  const mainW = mainEl?.clientWidth ?? 1024
  const mainH = mainEl?.clientHeight ?? 620
  const treeW = treeSlotRef.value?.getBoundingClientRect().width ?? 0
  const contentW = Math.max(0, mainW - treeW)
  if (layout === 'vertical') {
    return { width: contentW, height: Math.max(200, mainH / 2) }
  }
  return {
    width: contentW >= 900 ? contentW * 0.4 : 360,
    height: mainH,
  }
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

function cancelInspectorAnimations(): void {
  dockAnimSeq += 1
  dockRetractAnim?.cancel()
  dockRetractAnim = null
  splitInspectorAnim?.cancel()
  splitInspectorAnim = null
  dockStage.value = null
  dockOverlaySize.value = null
  inspBodyAnim?.cancel()
  inspBodyAnim = null
}

function clearTreeAnimTimer(): void {
  if (treeAnimTimer !== null) {
    clearTimeout(treeAnimTimer)
    treeAnimTimer = null
  }
}

function handleTreeTransitionEnd(event: TransitionEvent): void {
  if (event.target !== event.currentTarget || event.propertyName !== 'width') return
  clearTreeAnimTimer()
  treeAnimating.value = false
}

watch(
  () => capture.selectedEntryId,
  () => {
    replayMenuOpen.value = false
    interceptMenuOpen.value = false
    moreActionsMenuOpen.value = false
  },
)

watch(
  () => capture.showDomainTree,
  (visible) => {
    if (dockStage.value !== null) {
      cancelInspectorAnimations()
    }
    if (!visible) closeMenus()
    clearTreeAnimTimer()
    treeAnimating.value = true
    const fallbackMs = prefersReducedMotion()
      ? TREE_REDUCED_FALLBACK_MS
      : TREE_ANIMATION_FALLBACK_MS
    treeAnimTimer = setTimeout(() => {
      treeAnimTimer = null
      treeAnimating.value = false
    }, fallbackMs)
  },
)

watch(
  () => capture.splitLayout,
  async (nextLayout) => {
    const seq = ++dockAnimSeq
    const inspEl = inspectorPaneRef.value
    const mainWidth = capMainRef.value?.clientWidth ?? 1280

    if (!inspEl || typeof inspEl.animate !== 'function' || mainWidth <= 880) {
      dockRetractAnim?.cancel()
      dockRetractAnim = null
      splitInspectorAnim?.cancel()
      splitInspectorAnim = null
      dockStage.value = null
      dockOverlaySize.value = null
      return
    }

    if (prefersReducedMotion()) {
      dockRetractAnim?.cancel()
      dockRetractAnim = null
      splitInspectorAnim?.cancel()
      splitInspectorAnim = null
      dockStage.value = null
      dockOverlaySize.value = null
      await nextTick()
      if (seq !== dockAnimSeq) return
      splitInspectorAnim = inspEl.animate(
        [{ opacity: 0.75 }, { opacity: 1 }],
        { duration: 120, easing: 'ease' },
      )
      try {
        await splitInspectorAnim.finished
      } catch {
        return
      }
      if (seq === dockAnimSeq) splitInspectorAnim = null
      return
    }

    const wasFloating = dockStage.value === 'floating'
    let startTransform = 'translate3d(0, 0, 0) scale(1, 1)'
    let startOpacity = 1
    let startRadius = '0px'

    if (wasFloating) {
      const currentStyle = getComputedStyle(inspEl)
      if (currentStyle.transform && currentStyle.transform !== 'none') {
        startTransform = currentStyle.transform
      }
      const parsedOpacity = Number(currentStyle.opacity)
      if (Number.isFinite(parsedOpacity)) {
        startOpacity = parsedOpacity
      }
      startRadius = currentStyle.borderRadius || '0px'
      dockRetractAnim?.cancel()
      dockRetractAnim = null
      splitInspectorAnim?.cancel()
      splitInspectorAnim = null
    } else {
      const firstRect = inspEl.getBoundingClientRect()
      dockRetractAnim?.cancel()
      dockRetractAnim = null
      splitInspectorAnim?.cancel()
      splitInspectorAnim = null
      dockOverlaySize.value = { width: firstRect.width, height: firstRect.height }
      dockStage.value = 'floating'
      await nextTick()
      if (seq !== dockAnimSeq) return
    }

    // Phase 1: Retract deliberately into the shared bottom-right corner pivot over full-bleed table.
    dockRetractAnim = inspEl.animate(
      [
        { transform: startTransform, opacity: startOpacity, borderRadius: startRadius },
        {
          offset: 0.72,
          transform: 'translate3d(-10px, -10px, 0) scale(0.32, 0.28)',
          opacity: 0.92,
          borderRadius: '14px',
        },
        {
          transform: 'translate3d(-12px, -12px, 0) scale(0.12, 0.12)',
          opacity: 0,
          borderRadius: '20px',
        },
      ],
      { duration: 240, easing: 'cubic-bezier(0.4, 0, 0.85, 0.55)', fill: 'forwards' },
    )
    try {
      await dockRetractAnim.finished
    } catch {
      return
    }
    if (seq !== dockAnimSeq) return

    // Midpoint resize while invisible: match exact target CSS Grid slot dimensions.
    dockOverlaySize.value = computeTargetInspectorSize(nextLayout)
    await nextTick()
    if (seq !== dockAnimSeq) return

    // Phase 2: Expand smoothly from the bottom-right corner into the target docked slot.
    splitInspectorAnim = inspEl.animate(
      [
        {
          transform: 'translate3d(-12px, -12px, 0) scale(0.12, 0.12)',
          opacity: 0,
          borderRadius: '20px',
        },
        {
          offset: 0.24,
          transform: 'translate3d(-6px, -6px, 0) scale(0.44, 0.40)',
          opacity: 0.96,
          borderRadius: '12px',
        },
        {
          transform: 'translate3d(0, 0, 0) scale(1, 1)',
          opacity: 1,
          borderRadius: '0px',
        },
      ],
      { duration: 340, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' },
    )
    // Cancel phase-1 fill only after phase-2 animation takes over to prevent flash frames.
    dockRetractAnim?.cancel()
    dockRetractAnim = null

    try {
      await splitInspectorAnim.finished
    } catch {
      return
    }
    if (seq !== dockAnimSeq) return
    splitInspectorAnim = null
    dockStage.value = null
    dockOverlaySize.value = null
  },
)

watch(
  [() => activeDetail.value?.summary.id ?? null, inspectorTab, reqSubTab, respSubTab],
  async ([nextId], [prevId]) => {
    if (!nextId || !prevId || showingBreakpointView.value) return
    await nextTick()
    const bodyEl = inspBodyRef.value
    if (!bodyEl || typeof bodyEl.animate !== 'function') return
    inspBodyAnim?.cancel()
    if (prefersReducedMotion()) {
      inspBodyAnim = bodyEl.animate(
        [{ opacity: 0.72 }, { opacity: 1 }],
        { duration: 100, easing: 'ease' },
      )
      return
    }
    inspBodyAnim = bodyEl.animate(
      [
        { opacity: 0.45, transform: 'translateY(4px)' },
        { opacity: 1, transform: 'translateY(0)' },
      ],
      { duration: 150, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' },
    )
  },
)

onBeforeUnmount(() => {
  document.removeEventListener('click', closeMenus)
  document.removeEventListener('keydown', handleKeyDown)
  window.removeEventListener('resize', repositionContextMenu)
  window.removeEventListener('blur', closeMenus)
  window.removeEventListener('contextmenu', handleWindowContextMenuCapture, true)
  resizeObserver?.disconnect()
  if (noticeTimer) clearTimeout(noticeTimer)
  clearTreeAnimTimer()
  cancelInspectorAnimations()
  stopPendingTickTimer()
})
</script>

<template>
  <section class="capture-shell" data-testid="traffic-capture-workbench">
    <!-- Leftover Crash Proxy Recovery Banner -->
    <div v-if="capture.status.stale_proxy_snapshot" class="stale-banner" role="alert">
      <div class="stale-copy">
        <AlertTriangle :size="15" aria-hidden="true" />
        <div class="stale-text">
          <strong>{{ t('capture.sysProxy.staleBannerTitle') }}</strong>
          <span>
            {{
              t('capture.sysProxy.staleBannerDesc', {
                port: capture.status.stale_proxy_snapshot.captured_port,
                scope: capture.status.stale_proxy_snapshot.service_or_scope,
              })
            }}
          </span>
        </div>
      </div>
      <div class="stale-actions">
        <button type="button" class="sm-btn sm-btn--primary sm-btn--sm" @click="capture.restoreStaleProxy()">
          {{ t('capture.sysProxy.restoreNow') }}
        </button>
        <button type="button" class="sm-btn sm-btn--ghost sm-btn--sm" @click="capture.dismissStaleProxy()">
          {{ t('capture.sysProxy.dismissStale') }}
        </button>
      </div>
    </div>

    <!-- Layer 1: Primary Control Bar (2 structured rows) -->
    <header class="cap-toolbar">
      <div class="cap-toolbar-row">
        <button
          type="button"
          class="cap-chip capture-power-btn"
          :class="capture.status.running ? 'is-running' : 'is-stopped'"
          :disabled="capture.busy"
          :title="
            capture.status.running
              ? t('capture.toolbar.stopProxyTip')
              : t('capture.toolbar.startProxyTip', { port: capture.status.port })
          "
          data-testid="capture-toggle-btn"
          @click="handleToggleProxy"
        >
          <Square
            v-if="capture.status.running"
            :size="10"
            class="power-icon power-icon--stop"
            aria-hidden="true"
          />
          <Play
            v-else
            :size="11"
            class="power-icon power-icon--start"
            aria-hidden="true"
          />
          <span>{{ capture.status.running ? t('capture.toolbar.stopProxy') : t('capture.toolbar.startProxy') }}</span>
        </button>

        <button
          type="button"
          class="cap-chip"
          :class="{ 'is-warn': capture.status.recording_paused }"
          :disabled="recordingBtnDisabled"
          :aria-pressed="capture.status.recording_paused"
          :title="recordingBtnTooltip"
          data-testid="capture-recording-btn"
          @click="capture.toggleRecording()"
        >
          <span class="cap-status-dot" aria-hidden="true" />
          <Play v-if="capture.status.recording_paused" :size="12" aria-hidden="true" />
          <Pause v-else :size="12" aria-hidden="true" />
          <span>
            {{
              capture.status.recording_paused
                ? t('capture.toolbar.resumeRecording')
                : t('capture.toolbar.pauseRecording')
            }}
          </span>
        </button>

        <div class="popover-anchor">
          <button
            type="button"
            class="cap-chip sm-mono"
            :class="{
              'is-active': portPopoverOpen,
              'is-danger': Boolean(capture.status.active_upstream_proxy && capture.status.upstream_proxy_error),
            }"
            :aria-expanded="portPopoverOpen"
            :title="t('capture.toolbar.portTooltip', { port: capture.status.port })"
            data-testid="capture-port-chip"
            @click.stop="toggleToolbarPopover('port')"
          >
            <span>:{{ capture.status.port }}</span>
            <ChevronDown :size="11" class="cap-chevron" aria-hidden="true" />
          </button>
          <div v-if="portPopoverOpen" class="cap-popover" @click.stop>
            <div class="popover-title">{{ t('capture.toolbar.portPopoverTitle') }}</div>
            <p class="popover-hint">{{ t('capture.toolbar.portPopoverHint') }}</p>
            <div class="popover-row">
              <input
                v-model="portInput"
                type="number"
                min="1024"
                max="65535"
                class="sm-input sm-mono port-input"
                @keydown.enter.prevent="handleApplyQuickPort"
              />
              <button type="button" class="sm-btn sm-btn--primary sm-btn--sm" @click="handleApplyQuickPort">
                {{ t('capture.toolbar.applyPort') }}
              </button>
            </div>
            <p v-if="portError" class="popover-error">{{ portError }}</p>
            <p class="popover-hint">{{ t('capture.toolbar.portRebindNote') }}</p>
            <div
              class="popover-upstream sm-mono"
              :class="{ 'is-danger': Boolean(capture.status.active_upstream_proxy && capture.status.upstream_proxy_error) }"
            >
              <Link2 :size="11" aria-hidden="true" />
              <span>
                {{
                  capture.status.active_upstream_proxy
                    ? t('capture.toolbar.upstreamChainLabel', { proxy: capture.status.active_upstream_proxy })
                    : t('capture.toolbar.upstreamChainDirect')
                }}
              </span>
            </div>
            <div
              v-if="capture.status.active_upstream_proxy && capture.status.upstream_proxy_error"
              class="popover-upstream-alert"
              role="alert"
            >
              <span>{{ t('capture.toolbar.upstreamUnreachableShort') }}</span>
              <button
                type="button"
                class="sm-btn sm-btn--primary sm-btn--sm"
                :disabled="capture.busy"
                @click="portPopoverOpen = false; handleSwitchUpstreamToDirect()"
              >
                {{ t('capture.guide.switchDirectBtn') }}
              </button>
            </div>
            <button
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--sm popover-link"
              @click="portPopoverOpen = false; workbench.openSettingsModal('capture')"
            >
              {{ t('capture.toolbar.openFullSettings') }}
            </button>
          </div>
        </div>

        <span class="bar-sep" aria-hidden="true" />

        <button
          type="button"
          class="cap-chip"
          :class="{ 'is-ok': capture.status.system_proxy_enabled }"
          :disabled="capture.busy"
          :aria-pressed="capture.status.system_proxy_enabled"
          :title="
            capture.status.system_proxy_enabled
              ? t('capture.toolbar.systemProxyOnTip')
              : t('capture.toolbar.systemProxyOffTip')
          "
          data-testid="capture-sys-proxy-btn"
          @click="handleToggleSystemProxy"
        >
          <span class="cap-status-dot" aria-hidden="true" />
          <Globe :size="12" aria-hidden="true" />
          <span>{{ t('capture.toolbar.systemProxy') }}</span>
        </button>

        <button
          type="button"
          class="cap-chip"
          :class="caBadgeTone"
          :title="t('capture.toolbar.caBadgeTip')"
          data-testid="capture-ca-btn"
          @click="capture.certGuideOpen = true"
        >
          <ShieldCheck v-if="caBadgeTone === 'is-ok'" :size="12" aria-hidden="true" />
          <ShieldAlert v-else-if="caBadgeTone === 'is-warn'" :size="12" aria-hidden="true" />
          <ShieldQuestion v-else :size="12" aria-hidden="true" />
          <span>{{ caBadgeLabel }}</span>
        </button>

        <button
          type="button"
          class="cap-chip"
          :class="{ 'is-ok': capture.settings.https_decrypt_mode !== 'http_only' }"
          :disabled="capture.busy"
          :aria-pressed="capture.settings.https_decrypt_mode !== 'http_only'"
          :title="t('capture.guide.httpsToggleTip')"
          data-testid="capture-https-mode-btn"
          @click="handleToggleHttpsDecryptMode"
        >
          <Lock v-if="capture.settings.https_decrypt_mode !== 'http_only'" :size="12" aria-hidden="true" />
          <ShieldOff v-else :size="12" aria-hidden="true" />
          <span>
            {{
              capture.settings.https_decrypt_mode !== 'http_only'
                ? t('capture.guide.httpsToggleOn')
                : t('capture.guide.httpsToggleOff')
            }}
          </span>
        </button>

        <span class="bar-sep" aria-hidden="true" />

        <div class="popover-anchor">
          <button
            type="button"
            class="cap-chip"
            :class="{ 'is-active': clientToolsMenuOpen }"
            :aria-expanded="clientToolsMenuOpen"
            :title="t('capture.toolbar.clientToolsTip')"
            data-testid="capture-client-tools-btn"
            @click.stop="toggleToolbarPopover('clientTools')"
          >
            <Plug :size="12" aria-hidden="true" />
            <span>{{ t('capture.toolbar.clientToolsBtn') }}</span>
            <ChevronDown :size="11" class="cap-chevron" aria-hidden="true" />
          </button>
          <div v-if="clientToolsMenuOpen" class="cap-popover cap-popover--tools" @click.stop>
            <button
              type="button"
              class="menu-item menu-item--rich"
              :disabled="capture.busy"
              :title="t('capture.toolbar.launchBrowserTip')"
              data-testid="capture-launch-browser-btn"
              @click="closeMenus(); handleLaunchCaptureBrowser()"
            >
              <ExternalLink :size="14" class="menu-item-icon" aria-hidden="true" />
              <span class="menu-item-body">
                <span class="menu-item-title">{{ t('capture.toolbar.launchBrowser') }}</span>
                <span class="menu-item-desc">{{ t('capture.toolbar.launchBrowserDesc') }}</span>
              </span>
            </button>
            <button
              type="button"
              class="menu-item menu-item--rich"
              :disabled="capture.busy"
              :title="t('capture.toolbar.launchTerminalTip')"
              data-testid="capture-launch-terminal-btn"
              @click="closeMenus(); handleLaunchCaptureTerminal()"
            >
              <Terminal :size="14" class="menu-item-icon" aria-hidden="true" />
              <span class="menu-item-body">
                <span class="menu-item-title">{{ t('capture.toolbar.launchTerminal') }}</span>
                <span class="menu-item-desc">{{ t('capture.toolbar.launchTerminalDesc') }}</span>
              </span>
            </button>
            <button
              type="button"
              class="menu-item menu-item--rich"
              :title="t('capture.toolbar.mobileQrTip')"
              data-testid="capture-mobile-qr-btn"
              @click="closeMenus(); capture.mobileQrModalOpen = true"
            >
              <Smartphone :size="14" class="menu-item-icon" aria-hidden="true" />
              <span class="menu-item-body">
                <span class="menu-item-title">{{ t('capture.toolbar.mobileQr') }}</span>
                <span class="menu-item-desc">{{ t('capture.toolbar.mobileQrDesc') }}</span>
              </span>
            </button>
          </div>
        </div>

        <div class="toolbar-spacer" />

        <div class="popover-anchor">
          <button
            type="button"
            class="cap-chip"
            :class="{ 'is-active': harMenuOpen }"
            :aria-expanded="harMenuOpen"
            :title="t('capture.toolbar.harMenuTip')"
            @click.stop="toggleToolbarPopover('har')"
          >
            <FileJson :size="12" aria-hidden="true" />
            <span>{{ t('capture.toolbar.harShort') }}</span>
            <ChevronDown :size="11" class="cap-chevron" aria-hidden="true" />
          </button>
          <div v-if="harMenuOpen" class="cap-popover cap-popover--right" @click.stop>
            <button type="button" class="menu-item" @click="handleExportHar(true)">
              {{ t('capture.toolbar.exportHar') }}
            </button>
            <button type="button" class="menu-item" @click="handleExportHar(false)">
              {{ t('capture.toolbar.exportHarRaw') }}
            </button>
            <label class="menu-item file-label">
              <Upload :size="12" aria-hidden="true" />
              <span>{{ t('capture.toolbar.importHar') }}</span>
              <input type="file" accept=".har,.json" hidden @change="handleImportHarFile" />
            </label>
          </div>
        </div>
      </div>

      <div class="cap-toolbar-row cap-toolbar-row--sub">
        <button
          type="button"
          class="cap-chip"
          :class="{ 'is-warn': capture.status.intercept_request_enabled }"
          :aria-pressed="capture.status.intercept_request_enabled"
          :title="t('capture.toolbar.interceptReqTip')"
          data-testid="capture-intercept-req-btn"
          @click="handleToggleInterceptRequest"
        >
          <span class="cap-status-dot" aria-hidden="true" />
          <ArrowUpRight :size="12" aria-hidden="true" />
          <span>{{ t('capture.toolbar.interceptReq') }}</span>
        </button>

        <button
          type="button"
          class="cap-chip"
          :class="{ 'is-warn': capture.status.intercept_response_enabled }"
          :aria-pressed="capture.status.intercept_response_enabled"
          :title="t('capture.toolbar.interceptRespTip')"
          data-testid="capture-intercept-resp-btn"
          @click="handleToggleInterceptResponse"
        >
          <span class="cap-status-dot" aria-hidden="true" />
          <ArrowDownLeft :size="12" aria-hidden="true" />
          <span>{{ t('capture.toolbar.interceptResp') }}</span>
        </button>

        <SmSelect
          class="scope-select"
          :model-value="capture.status.breakpoint_scope"
          :options="breakpointScopeOptions"
          :menu-min-width="150"
          :title="t('capture.toolbar.breakpointScopeTip')"
          data-testid="capture-bp-scope-select"
          @change="handleBreakpointScopeChange"
        />

        <button
          type="button"
          class="cap-chip"
          :class="{ 'is-active': enabledBreakpointRuleCount > 0 }"
          :title="t('capture.toolbar.breakpointRulesTip')"
          @click="capture.breakpointRulesModalOpen = true"
        >
          <span>{{ t('capture.toolbar.breakpointRules') }}</span>
          <span v-if="enabledBreakpointRuleCount > 0" class="cap-badge sm-mono">
            {{ enabledBreakpointRuleCount }}
          </span>
        </button>

        <span class="bar-sep" aria-hidden="true" />

        <button
          type="button"
          class="cap-chip"
          :class="{ 'is-active': enabledRewriteCount > 0 }"
          :title="t('capture.toolbar.rewriteRulesTip')"
          data-testid="capture-rewrite-rules-btn"
          @click="capture.rewriteRulesModalOpen = true"
        >
          <Shuffle :size="12" aria-hidden="true" />
          <span>{{ t('capture.toolbar.rewriteRules') }}</span>
          <span v-if="enabledRewriteCount > 0" class="cap-badge sm-mono">
            {{ enabledRewriteCount }}
          </span>
        </button>

        <CaptureThrottlePopover
          v-model:open="throttlePopoverOpen"
          :profile="capture.settings.throttle_profile"
          :latency-ms="capture.settings.throttle_latency_ms"
          :download-kbps="capture.settings.throttle_download_kbps"
          :upload-kbps="capture.settings.throttle_upload_kbps"
          :disabled="capture.busy"
          @open-request="closeMenus"
          @select-preset="handleThrottlePresetSelect"
          @apply-custom="handleApplyCustomThrottle"
        />

        <div class="toolbar-spacer" />

        <template v-if="capture.pendingIntercepts.length > 0">
          <button
            type="button"
            class="cap-chip is-warn pending-focus-chip"
            :title="t('capture.toolbar.pendingFocusTip')"
            data-testid="capture-pending-focus-btn"
            @click="handleFocusPending()"
          >
            <PauseCircle :size="12" aria-hidden="true" />
            <span>{{ t('capture.toolbar.pendingFocusBtn', { n: capture.pendingIntercepts.length }) }}</span>
          </button>

          <button
            type="button"
            class="sm-btn sm-btn--sm resume-all-btn"
            :title="t('capture.toolbar.resumeAllTip', { n: capture.pendingIntercepts.length })"
            @click="capture.resumeAllIntercepts()"
          >
            {{ t('capture.toolbar.resumeAll', { n: capture.pendingIntercepts.length }) }}
          </button>

          <span class="bar-sep" aria-hidden="true" />
        </template>

        <button
          type="button"
          class="cap-chip"
          :class="{ 'is-active': capture.autoScroll }"
          :aria-pressed="capture.autoScroll"
          :title="
            capture.autoScroll
              ? t('capture.toolbar.autoScrollOnTip')
              : t('capture.toolbar.autoScrollOffTip')
          "
          data-testid="capture-auto-scroll-btn"
          @click="capture.autoScroll = !capture.autoScroll"
        >
          <span class="cap-status-dot" aria-hidden="true" />
          <ArrowUpToLine :size="12" aria-hidden="true" />
          <span>{{ t('capture.toolbar.autoScroll') }}</span>
        </button>

        <button
          type="button"
          class="cap-chip cap-chip--danger"
          :disabled="capture.entries.length === 0"
          :title="
            capture.entries.length === 0
              ? t('capture.toolbar.clearAllEmptyTip')
              : t('capture.toolbar.clearAllTip')
          "
          data-testid="capture-clear-all-btn"
          @click="handleClearAll"
        >
          <Trash2 :size="12" aria-hidden="true" />
          <span>{{ t('capture.toolbar.clearAll') }}</span>
        </button>
      </div>
    </header>

    <!-- Layer 2: Multi-Dimensional Filter Bar (flex-wrap safe) -->
    <div class="cap-filter-bar">
      <div class="filter-search-wrap">
        <CaptureFacetFilterPopover
          v-model:open="facetFilterPopoverOpen"
          :protocols="capture.filter.protocols"
          :resource-types="capture.filter.resourceTypes"
          :status-groups="capture.filter.statusGroups"
          :methods="capture.filter.methods"
          @open-request="closeMenus"
          @toggle-option="capture.toggleFilterFacet"
          @clear-category="capture.clearFilterFacet"
          @clear-all="capture.clearAllFilterFacets"
        />
        <input
          ref="filterInputRef"
          v-model="capture.filter.keyword"
          type="text"
          class="filter-input"
          :placeholder="t('capture.filter.placeholder')"
          :aria-label="t('capture.filter.placeholder')"
        />
      </div>

      <button
        type="button"
        class="cap-chip"
        :class="{ 'is-active': capture.filter.isRegex }"
        :aria-pressed="capture.filter.isRegex"
        :title="t('capture.filter.regexToggleTip')"
        @click="capture.filter.isRegex = !capture.filter.isRegex"
      >
        {{ t('capture.filter.regexToggle') }}
      </button>

      <div class="popover-anchor">
        <button
          type="button"
          class="cap-chip"
          :class="{ 'is-active': hasActiveColorFilter || colorFilterMenuOpen }"
          :aria-expanded="colorFilterMenuOpen"
          :aria-label="t('capture.filter.colorFilterLabel')"
          :title="t('capture.filter.colorFilterLabel')"
          data-testid="capture-color-filter-trigger"
          @click.stop="toggleToolbarPopover('colorFilter')"
        >
          <span
            v-if="capture.filter.colors.length > 0"
            class="color-trigger-dots"
            aria-hidden="true"
          >
            <span
              v-for="c in capture.filter.colors"
              :key="c"
              class="color-mini-dot"
              :class="`swatch--${c}`"
            />
          </span>
          <Tag v-else :size="11" aria-hidden="true" />
          <span>{{ t('capture.filter.colorFilterBtn') }}</span>
          <span
            v-if="capture.filter.onlyMarked && capture.filter.colors.length === 0"
            class="cap-badge"
          >
            {{ t('capture.filter.onlyMarked') }}
          </span>
          <ChevronDown :size="11" class="cap-chevron" aria-hidden="true" />
        </button>

        <div
          v-if="colorFilterMenuOpen"
          class="cap-popover color-filter-popover"
          @click.stop
        >
          <div class="popover-title">{{ t('capture.filter.colorFilterLabel') }}</div>
          <div
            class="color-popover-swatches"
            role="group"
            :aria-label="t('capture.filter.colorFilterLabel')"
          >
            <button
              v-for="c in CAPTURE_COLOR_MARKS"
              :key="c"
              type="button"
              class="color-filter-dot"
              :class="[`swatch--${c}`, { 'is-active': isFilterColorActive(c) }]"
              :data-testid="`capture-color-filter-${c}`"
              :aria-pressed="isFilterColorActive(c)"
              :aria-label="t('capture.filter.filterColorTip', { color: colorMarkLabel(c) })"
              :title="t('capture.filter.filterColorTip', { color: colorMarkLabel(c) })"
              @click="capture.toggleFilterColor(c)"
            >
              <Check v-if="isFilterColorActive(c)" :size="10" class="swatch-check" aria-hidden="true" />
            </button>
          </div>

          <div class="popover-divider" />

          <button
            type="button"
            class="menu-item color-popover-item"
            :class="{ 'is-selected': capture.filter.onlyMarked }"
            data-testid="capture-filter-only-marked"
            :aria-pressed="capture.filter.onlyMarked"
            :title="t('capture.filter.onlyMarkedTip')"
            @click="capture.toggleOnlyMarkedFilter()"
          >
            <span class="color-popover-item-label">
              <Tag :size="12" aria-hidden="true" />
              <span>{{ t('capture.filter.onlyMarked') }}</span>
            </span>
            <Check
              v-if="capture.filter.onlyMarked"
              :size="12"
              class="color-popover-check"
              aria-hidden="true"
            />
          </button>

          <button
            type="button"
            class="menu-item menu-item--danger color-popover-item"
            data-testid="capture-clear-all-marks"
            :disabled="!capture.hasAnyColorMarks"
            :aria-label="
              capture.hasAnyColorMarks
                ? t('capture.filter.clearAllMarksTip', { n: capture.colorMarkCount })
                : t('capture.filter.clearAllMarksEmptyTip')
            "
            :title="
              capture.hasAnyColorMarks
                ? t('capture.filter.clearAllMarksTip', { n: capture.colorMarkCount })
                : t('capture.filter.clearAllMarksEmptyTip')
            "
            @click="handleClearAllColorMarks"
          >
            <span class="color-popover-item-label">
              <Eraser :size="12" aria-hidden="true" />
              <span>{{ t('capture.filter.clearAllMarks') }}</span>
            </span>
            <span v-if="capture.hasAnyColorMarks" class="color-clear-count sm-tabular">
              {{ capture.colorMarkCount }}
            </span>
          </button>
        </div>
      </div>

      <button
        type="button"
        class="cap-chip"
        :class="{ 'is-active': capture.filter.onlyReplayed }"
        :aria-pressed="capture.filter.onlyReplayed"
        :title="t('capture.filter.onlyReplayedTip')"
        @click="capture.filter.onlyReplayed = !capture.filter.onlyReplayed"
      >
        {{ t('capture.filter.onlyReplayed') }}
      </button>

      <button
        type="button"
        class="cap-chip"
        :class="{ 'is-warn': capture.filter.onlyIntercepted }"
        :aria-pressed="capture.filter.onlyIntercepted"
        :title="t('capture.filter.onlyInterceptedTip')"
        @click="capture.filter.onlyIntercepted = !capture.filter.onlyIntercepted"
      >
        {{ t('capture.filter.onlyIntercepted') }}
      </button>

      <button
        type="button"
        class="cap-chip host-focus-chip"
        :class="{ 'is-active': hasScopeFocus }"
        :disabled="!hasScopeFocus"
        data-testid="capture-scope-focus-chip"
        :title="scopeFocusTitle"
        @click="clearScopeFocus()"
      >
        <component :is="scopeFocusIcon" :size="11" class="host-focus-icon" aria-hidden="true" />
        <span class="host-focus-label">{{ scopeFocusLabel }}</span>
        <X v-if="hasScopeFocus" :size="11" class="host-focus-clear" aria-hidden="true" />
      </button>

      <div v-if="hiddenHosts.length > 0" class="popover-anchor">
        <button
          type="button"
          class="cap-chip is-warn"
          :aria-expanded="hiddenHostsMenuOpen"
          :title="t('capture.filter.hiddenHostsTip', { n: hiddenHosts.length })"
          @click.stop="toggleToolbarPopover('hiddenHosts')"
        >
          <span>{{ t('capture.filter.hiddenHostsBtn', { n: hiddenHosts.length }) }}</span>
        </button>
        <div v-if="hiddenHostsMenuOpen" class="cap-popover cap-popover--wide" @click.stop>
          <div class="popover-title">{{ t('capture.filter.hiddenHostsTitle') }}</div>
          <div v-for="host in hiddenHosts" :key="host" class="hidden-host-row">
            <span class="sm-mono truncate">{{ host }}</span>
            <button type="button" class="sm-btn sm-btn--ghost sm-btn--sm" @click="handleUnhideHost(host)">
              {{ t('capture.filter.unhideBtn') }}
            </button>
          </div>
          <div class="popover-divider" />
          <button type="button" class="menu-item" @click="handleClearHiddenHosts">
            {{ t('capture.filter.clearHiddenBtn') }}
          </button>
        </div>
      </div>

      <div v-if="hiddenApps.length > 0" class="popover-anchor">
        <button
          type="button"
          class="cap-chip is-warn"
          :aria-expanded="hiddenAppsMenuOpen"
          :title="t('capture.filter.hiddenAppsTip', { n: hiddenApps.length })"
          data-testid="capture-hidden-apps-btn"
          @click.stop="toggleToolbarPopover('hiddenApps')"
        >
          <span>{{ t('capture.filter.hiddenAppsBtn', { n: hiddenApps.length }) }}</span>
        </button>
        <div v-if="hiddenAppsMenuOpen" class="cap-popover cap-popover--wide" @click.stop>
          <div class="popover-title">{{ t('capture.filter.hiddenAppsTitle') }}</div>
          <div v-for="appKey in hiddenApps" :key="appKey" class="hidden-host-row">
            <span class="sm-mono truncate">{{ appFocusLabel(appKey) }}</span>
            <button type="button" class="sm-btn sm-btn--ghost sm-btn--sm" @click="handleUnhideApp(appKey)">
              {{ t('capture.filter.unhideBtn') }}
            </button>
          </div>
          <div class="popover-divider" />
          <button type="button" class="menu-item" @click="handleClearHiddenApps">
            {{ t('capture.filter.clearHiddenAppsBtn') }}
          </button>
        </div>
      </div>

      <span class="filter-count sm-tabular">
        {{ t('capture.filter.matchCount', { shown: capture.filteredEntries.length, total: capture.entries.length }) }}
      </span>

      <button
        type="button"
        class="cap-chip"
        :title="t('capture.filter.resetTip')"
        @click="capture.resetFilter()"
      >
        <RotateCcw :size="12" aria-hidden="true" />
        <span>{{ t('capture.filter.reset') }}</span>
      </button>
    </div>

    <!-- Actionable Capture Readiness Banners -->
    <div
      v-if="capture.status.active_upstream_proxy && capture.status.upstream_proxy_error && !capture.upstreamErrorBannerDismissed"
      class="guide-banner guide-banner--danger"
      role="alert"
      data-testid="capture-upstream-error-banner"
    >
      <div class="guide-copy">
        <AlertTriangle :size="14" aria-hidden="true" />
        <div class="guide-text">
          <strong>
            {{ t('capture.guide.upstreamErrorTitle', { proxy: capture.status.active_upstream_proxy }) }}
          </strong>
          <span>
            {{ t('capture.guide.upstreamErrorDesc', { detail: capture.status.upstream_proxy_error }) }}
          </span>
        </div>
      </div>
      <div class="guide-actions">
        <button
          type="button"
          class="sm-btn sm-btn--primary sm-btn--sm"
          :disabled="capture.busy"
          data-testid="capture-upstream-direct-btn"
          @click="handleSwitchUpstreamToDirect"
        >
          <span>{{ t('capture.guide.switchDirectBtn') }}</span>
        </button>
        <button
          v-if="capture.settings.upstream_proxy_mode !== 'manual'"
          type="button"
          class="sm-btn sm-btn--sm"
          :disabled="capture.busy"
          @click="handleRedetectUpstream"
        >
          <RotateCcw :size="12" aria-hidden="true" />
          <span>{{ t('capture.guide.redetectUpstreamBtn') }}</span>
        </button>
        <button
          type="button"
          class="sm-btn sm-btn--sm"
          @click="workbench.openSettingsModal('capture')"
        >
          <span>{{ t('capture.guide.openProxySettingsBtn') }}</span>
        </button>
        <button
          type="button"
          class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
          :aria-label="t('capture.guide.dismissBannerBtn')"
          :title="t('capture.guide.dismissBannerBtn')"
          @click="capture.dismissUpstreamErrorBanner()"
        >
          <X :size="12" aria-hidden="true" />
        </button>
      </div>
    </div>

    <div
      v-if="capture.status.system_proxy_enabled && capture.status.sys_proxy_override_interface && !capture.tunBannerDismissed"
      class="guide-banner guide-banner--warn"
      role="alert"
      data-testid="capture-tun-override-banner"
    >
      <div class="guide-copy">
        <AlertTriangle :size="14" aria-hidden="true" />
        <div class="guide-text">
          <strong>
            {{ t('capture.guide.tunOverrideTitle', { iface: capture.status.sys_proxy_override_interface }) }}
          </strong>
          <span>{{ t('capture.guide.tunOverrideDesc') }}</span>
        </div>
      </div>
      <div class="guide-actions">
        <button type="button" class="sm-btn sm-btn--sm" :disabled="capture.busy" @click="handleLaunchCaptureBrowser">
          <ExternalLink :size="12" aria-hidden="true" />
          <span>{{ t('capture.guide.launchBrowserNowBtn') }}</span>
        </button>
        <button type="button" class="sm-btn sm-btn--sm" :disabled="capture.busy" @click="handleLaunchCaptureTerminal">
          <Terminal :size="12" aria-hidden="true" />
          <span>{{ t('capture.guide.launchTerminalNowBtn') }}</span>
        </button>
        <button
          type="button"
          class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
          :aria-label="t('capture.guide.dismissBannerBtn')"
          :title="t('capture.guide.dismissBannerBtn')"
          data-testid="capture-tun-override-dismiss-btn"
          @click="capture.dismissTunBanner()"
        >
          <X :size="12" aria-hidden="true" />
        </button>
      </div>
    </div>

    <div
      v-if="capture.status.running && !capture.status.system_proxy_enabled && !capture.sysProxyOffBannerDismissed"
      class="guide-banner guide-banner--info"
      role="status"
      data-testid="capture-sysproxy-off-banner"
    >
      <div class="guide-copy">
        <Globe :size="13" aria-hidden="true" />
        <div class="guide-text">
          <strong>{{ t('capture.guide.sysProxyOffTitle', { host: capture.status.bind_host, port: capture.status.port }) }}</strong>
          <span>{{ t('capture.guide.sysProxyOffDesc') }}</span>
        </div>
      </div>
      <div class="guide-actions">
        <button type="button" class="sm-btn sm-btn--primary sm-btn--sm" :disabled="capture.busy" @click="handleStartAndEnableSystemProxy">
          {{ t('capture.guide.enableSysProxyBtn') }}
        </button>
        <button type="button" class="sm-btn sm-btn--sm" :disabled="capture.busy" @click="handleLaunchCaptureBrowser">
          {{ t('capture.guide.launchBrowserNowBtn') }}
        </button>
        <button type="button" class="sm-btn sm-btn--ghost sm-btn--sm" @click="handleCopyTerminalProxyCmd">
          {{ t('capture.guide.copyEnvBtn') }}
        </button>
        <button
          type="button"
          class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
          :aria-label="t('capture.guide.dismissBannerBtn')"
          :title="t('capture.guide.dismissBannerBtn')"
          data-testid="capture-sysproxy-off-dismiss-btn"
          @click="capture.dismissSysProxyOffBanner()"
        >
          <X :size="12" aria-hidden="true" />
        </button>
      </div>
    </div>

    <div
      v-if="capture.status.running && !capture.status.https_mitm_active && !capture.httpOnlyBannerDismissed"
      class="guide-banner guide-banner--warn"
      role="status"
      data-testid="capture-http-only-banner"
    >
      <div class="guide-copy">
        <ShieldAlert :size="13" aria-hidden="true" />
        <div class="guide-text">
          <strong>
            {{
              capture.settings.https_decrypt_mode === 'http_only'
                ? t('capture.guide.httpOnlyManualTitle')
                : t('capture.guide.httpOnlyTitle')
            }}
          </strong>
          <span>
            {{
              capture.settings.https_decrypt_mode === 'http_only'
                ? t('capture.guide.httpOnlyManualDesc')
                : t('capture.guide.httpOnlyDesc')
            }}
          </span>
        </div>
      </div>
      <div class="guide-actions">
        <button
          v-if="capture.settings.https_decrypt_mode !== 'http_only'"
          type="button"
          class="sm-btn sm-btn--sm"
          @click="capture.certGuideOpen = true"
        >
          {{ t('capture.guide.openCertGuideBtn') }}
        </button>
        <button
          v-if="capture.settings.https_decrypt_mode !== 'http_only'"
          type="button"
          class="sm-btn sm-btn--ghost sm-btn--sm"
          @click="handleRecheckCaTrust"
        >
          {{ t('capture.guide.recheckTrustBtn') }}
        </button>
        <button
          type="button"
          class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
          :aria-label="t('capture.guide.dismissBannerBtn')"
          :title="t('capture.guide.dismissBannerBtn')"
          data-testid="capture-http-only-dismiss-btn"
          @click="capture.dismissHttpOnlyBanner()"
        >
          <X :size="12" aria-hidden="true" />
        </button>
      </div>
    </div>

    <!-- Empty Onboarding View -->
    <div v-if="showEmptyOnboarding" class="cap-empty-wrap sm-scroll">
      <div class="cap-empty-card">
        <div class="empty-head">
          <Radar :size="20" class="empty-icon" aria-hidden="true" />
          <h2 class="empty-title">{{ t('capture.empty.title') }}</h2>
        </div>
        <p class="empty-sub">{{ t('capture.empty.subtitle') }}</p>

        <div class="empty-step">
          <div>
            <div class="step-title">{{ t('capture.empty.step1Title') }}</div>
            <div class="step-desc">{{ t('capture.empty.step1Desc', { port: capture.status.port }) }}</div>
          </div>
          <button type="button" class="sm-btn sm-btn--primary sm-btn--sm" :disabled="capture.busy" @click="handleStartAndEnableSystemProxy">
            {{ t('capture.empty.step1Btn') }}
          </button>
        </div>

        <div class="empty-step">
          <div>
            <div class="step-title">{{ t('capture.empty.step2Title') }}</div>
            <div class="step-desc">{{ t('capture.empty.step2Desc') }}</div>
          </div>
          <button type="button" class="sm-btn sm-btn--sm" @click="capture.certGuideOpen = true">
            {{ t('capture.cert.exportBtn') }}
          </button>
        </div>

        <div class="empty-step">
          <div>
            <div class="step-title">{{ t('capture.empty.step3Title') }}</div>
            <div class="step-desc">{{ t('capture.empty.step3Desc') }}</div>
          </div>
          <div class="empty-step-actions">
            <button type="button" class="sm-btn sm-btn--sm" :disabled="capture.busy" @click="handleLaunchCaptureBrowser">
              {{ t('capture.toolbar.launchBrowser') }}
            </button>
            <button type="button" class="sm-btn sm-btn--sm" :disabled="capture.busy" @click="handleLaunchCaptureTerminal">
              {{ t('capture.toolbar.launchTerminal') }}
            </button>
            <button type="button" class="sm-btn sm-btn--ghost sm-btn--sm" :disabled="capture.busy" @click="handleToggleCaptureLoopback">
              {{
                capture.settings.capture_loopback
                  ? t('capture.empty.disableLoopbackBtn')
                  : t('capture.empty.enableLoopbackBtn')
              }}
            </button>
          </div>
        </div>

        <p class="empty-note">{{ t('capture.empty.vpnHint') }}</p>
        <p class="empty-note">{{ t('capture.empty.noWorkspaceNote') }}</p>

        <label class="sm-btn sm-btn--ghost sm-btn--sm import-empty-btn">
          <Upload :size="12" aria-hidden="true" />
          <span>{{ t('capture.empty.importHarHint') }}</span>
          <input type="file" accept=".har,.json" hidden @change="handleImportHarFile" />
        </label>
      </div>
    </div>

    <!-- Layer 3: Domain Tree + Virtualized Sequence Table + Inspector / Breakpoint Editor -->
    <div
      v-else
      ref="capMainRef"
      class="cap-main"
      :class="[`is-${capture.splitLayout}`, { 'is-tree-hidden': !capture.showDomainTree }]"
      :data-dock-stage="dockStage ?? undefined"
    >
      <div
        ref="treeSlotRef"
        class="cap-tree-slot"
        :class="{
          'is-collapsed': !capture.showDomainTree,
          'is-animating': treeAnimating,
        }"
        :inert="!capture.showDomainTree || undefined"
        :aria-hidden="!capture.showDomainTree ? 'true' : undefined"
        data-testid="capture-tree-slot"
        data-sm-motion-preserve
        @transitionend="handleTreeTransitionEnd"
      >
        <div class="cap-tree-slot-inner" data-sm-motion-preserve>
          <aside class="cap-tree sm-scroll">
        <div
          class="tree-segmented"
          role="tablist"
          :aria-label="t('capture.tree.title')"
          @keydown="handleTreeTabKeydown"
        >
          <button
            type="button"
            role="tab"
            class="tree-seg-btn"
            :class="{ 'is-active': capture.treeViewMode === 'host' }"
            :aria-selected="capture.treeViewMode === 'host'"
            data-testid="capture-tree-tab-host"
            @click="capture.setTreeViewMode('host')"
          >
            <Globe :size="12" aria-hidden="true" />
            <span>{{ t('capture.tree.tabHosts') }}</span>
            <span class="tree-seg-count sm-tabular">{{ capture.domainTree.length }}</span>
            <span
              v-if="capture.treeViewMode !== 'host' && capture.focusedHosts.length > 0 && capture.focusedApps.length === 0"
              class="tree-seg-dot"
              aria-hidden="true"
            />
          </button>
          <button
            type="button"
            role="tab"
            class="tree-seg-btn"
            :class="{ 'is-active': capture.treeViewMode === 'app' }"
            :aria-selected="capture.treeViewMode === 'app'"
            data-testid="capture-tree-tab-app"
            @click="capture.setTreeViewMode('app')"
          >
            <AppWindow :size="12" aria-hidden="true" />
            <span>{{ t('capture.tree.tabApps') }}</span>
            <span class="tree-seg-count sm-tabular">{{ capture.appTree.length }}</span>
            <span
              v-if="capture.treeViewMode !== 'app' && capture.focusedApps.length > 0"
              class="tree-seg-dot"
              aria-hidden="true"
            />
          </button>
        </div>

        <input
          v-model="treeFilter"
          type="text"
          class="sm-input tree-search"
          :placeholder="
            capture.treeViewMode === 'app'
              ? t('capture.tree.filterAppsPlaceholder')
              : t('capture.tree.filterPlaceholder')
          "
        />

        <section
          v-if="capture.pinnedBookmarks.length > 0"
          class="tree-bookmarks"
          data-testid="capture-bookmarks-section"
        >
          <button
            type="button"
            class="tree-section-toggle"
            :aria-expanded="capture.bookmarksExpanded"
            @click="capture.toggleBookmarksExpanded()"
          >
            <ChevronDown v-if="capture.bookmarksExpanded" :size="12" aria-hidden="true" />
            <ChevronRight v-else :size="12" aria-hidden="true" />
            <Bookmark :size="11" aria-hidden="true" />
            <span>{{ t('capture.tree.bookmarksTitle') }}</span>
            <span class="tree-count sm-mono">{{ capture.pinnedBookmarks.length }}</span>
          </button>
          <div v-if="capture.bookmarksExpanded" class="tree-bookmark-list">
            <div
              v-for="bm in capture.pinnedBookmarks"
              :key="`${bm.kind}:${bm.key}`"
              class="tree-node tree-bookmark-row"
              :class="{ 'is-active': isBookmarkActive(bm) }"
              data-testid="capture-bookmark-item"
              role="button"
              tabindex="0"
              @click="capture.activateBookmark(bm)"
              @keydown.enter.prevent="capture.activateBookmark(bm)"
              @keydown.space.prevent="capture.activateBookmark(bm)"
              @contextmenu="openBookmarkContextMenu($event, bm)"
            >
              <component :is="bookmarkIcon(bm)" :size="12" class="tree-app-icon" aria-hidden="true" />
              <span class="truncate tree-host" :title="bm.key">{{ bm.label }}</span>
              <span class="tree-badges tree-badges--action">
                <span class="tree-count sm-mono">{{ bookmarkCount(bm) }}</span>
                <button
                  type="button"
                  class="tree-pin-action"
                  :aria-label="t('capture.tree.bookmarkUnpinTip')"
                  :title="t('capture.tree.bookmarkUnpinTip')"
                  @click.stop="handleRemoveBookmark(bm)"
                >
                  <X :size="10" aria-hidden="true" />
                </button>
              </span>
            </div>
          </div>
        </section>

        <template v-if="capture.treeViewMode === 'host'">
          <button
            type="button"
            class="tree-node"
            :class="{ 'is-active': !hasScopeFocus }"
            @click="clearScopeFocus()"
          >
            <span class="truncate">{{ t('capture.tree.allTraffic') }}</span>
            <span class="tree-count sm-mono">{{ capture.entries.length }}</span>
          </button>

          <div v-if="filteredDomainTree.length === 0" class="tree-empty">
            {{ t('capture.tree.empty') }}
          </div>

          <div
            v-for="(node, idx) in filteredDomainTree"
            :key="node.key"
            class="tree-node tree-node--interactive"
            :class="[
              hostColorClass(node.host),
              {
                'is-active': isHostNodeActive(node.host),
                'is-sel-cont-top': isHostContiguousTop(node.host, idx),
                'is-sel-cont-bottom': isHostContiguousBottom(node.host, idx),
              },
            ]"
            role="button"
            tabindex="0"
            :aria-current="isHostNodeActive(node.host) ? 'true' : undefined"
            @mousedown="handleRowMouseDown($event)"
            @click="handleHostNodeClick($event, node.host)"
            @keydown.enter.prevent="capture.selectHost(node.host)"
            @keydown.space.prevent="capture.selectHost(node.host)"
            @contextmenu="openHostContextMenu($event, node.host)"
          >
            <span
              v-if="capture.getHostColor(node.host)"
              class="mark-dot"
              :class="`mark-dot--${capture.getHostColor(node.host)}`"
              aria-hidden="true"
            />
            <span class="truncate sm-mono tree-host" :title="node.origins.length > 0 ? node.origins.join(', ') : node.host">{{ node.host }}</span>
            <span class="tree-badges tree-badges--action">
              <button
                type="button"
                class="tree-pin-action"
                :class="{ 'is-pinned': capture.isHostPinned(node.host) }"
                :aria-label="
                  capture.isHostPinned(node.host)
                    ? t('capture.tree.bookmarkUnpinTip')
                    : t('capture.tree.bookmarkPinTip')
                "
                :title="
                  capture.isHostPinned(node.host)
                    ? t('capture.tree.bookmarkUnpinTip')
                    : t('capture.tree.bookmarkPinTip')
                "
                @click.stop="handleTogglePinHost(node.host)"
              >
                <Pin :size="10" aria-hidden="true" />
              </button>
              <span class="tree-count sm-mono">{{ node.count }}</span>
            </span>
          </div>
        </template>

        <template v-else>
          <button
            type="button"
            class="tree-node"
            :class="{ 'is-active': !hasScopeFocus }"
            @click="clearScopeFocus()"
          >
            <span class="truncate">{{ t('capture.tree.allTraffic') }}</span>
            <span class="tree-count sm-mono">{{ capture.entries.length }}</span>
          </button>

          <div v-if="filteredAppTree.length === 0" class="tree-empty">
            {{ t('capture.tree.emptyApps') }}
          </div>

          <div
            v-for="(node, idx) in localAppNodes"
            :key="node.key"
            class="tree-app-group"
          >
            <div
              class="tree-node tree-node--interactive tree-app-node"
              :class="{
                'is-active': isAppDirectActive(node.key),
                'is-ancestor-active': isAppAncestorActive(node.key),
                'is-sel-cont-top': isAppContiguousTop(node.key, idx, localAppNodes),
                'is-sel-cont-bottom': isAppContiguousBottom(node.key, idx, localAppNodes),
              }"
              data-testid="capture-app-node"
              role="button"
              tabindex="0"
              :aria-expanded="node.hosts.length > 0 ? shouldShowAppHosts(node) : undefined"
              :aria-current="isAppDirectActive(node.key) ? 'true' : undefined"
              @mousedown="handleRowMouseDown($event)"
              @click="handleAppNodeClick($event, node)"
              @keydown="handleAppNodeKeydown($event, node)"
              @keydown.enter.prevent="capture.selectApp(node.key)"
              @keydown.space.prevent="capture.selectApp(node.key)"
              @contextmenu="openAppContextMenu($event, node)"
            >
              <button
                type="button"
                class="tree-expand-btn"
                :aria-label="shouldShowAppHosts(node) ? 'Collapse' : 'Expand'"
                @click.stop="capture.toggleAppExpanded(node.key)"
              >
                <ChevronDown v-if="shouldShowAppHosts(node)" :size="11" aria-hidden="true" />
                <ChevronRight v-else :size="11" aria-hidden="true" />
              </button>
              <component :is="appIconComponent(node.iconCategory)" :size="12" class="tree-app-icon" aria-hidden="true" />
              <span class="truncate tree-host" :title="`${node.label} (${node.key})`">{{ node.label }}</span>
              <span class="tree-badges tree-badges--action">
                <button
                  type="button"
                  class="tree-pin-action"
                  :class="{ 'is-pinned': capture.isAppPinned(node.key) }"
                  :aria-label="
                    capture.isAppPinned(node.key)
                      ? t('capture.tree.bookmarkUnpinTip')
                      : t('capture.tree.bookmarkPinTip')
                  "
                  :title="
                    capture.isAppPinned(node.key)
                      ? t('capture.tree.bookmarkUnpinTip')
                      : t('capture.tree.bookmarkPinTip')
                  "
                  @click.stop="handleTogglePinApp(node.key, node.label)"
                >
                  <Pin :size="10" aria-hidden="true" />
                </button>
                <span class="tree-count sm-mono">{{ node.count }}</span>
              </span>
            </div>
            <div v-if="shouldShowAppHosts(node)" class="tree-app-children">
              <button
                v-for="child in node.hosts"
                :key="`${node.key}::${child.host}`"
                type="button"
                class="tree-node tree-child-node"
                :class="{
                  'is-active': isAppChildActive(node.key, child.host),
                }"
                data-testid="capture-app-host-child"
                @click="capture.focusAppAndHost(node.key, child.host)"
              >
                <span
                  v-if="capture.getHostColor(child.host)"
                  class="mark-dot"
                  :class="`mark-dot--${capture.getHostColor(child.host)}`"
                  aria-hidden="true"
                />
                <span class="truncate sm-mono tree-host" :title="child.host">{{ child.host }}</span>
                <span class="tree-badges">
                  <span class="tree-count sm-mono">{{ child.count }}</span>
                </span>
              </button>
            </div>
          </div>

          <div
            v-if="localAppNodes.length > 0 && remoteOrUnknownAppNodes.length > 0"
            class="tree-group-divider"
            role="separator"
          />

          <div
            v-for="(node, idx) in remoteOrUnknownAppNodes"
            :key="node.key"
            class="tree-app-group tree-app-group--muted"
          >
            <div
              class="tree-node tree-node--interactive tree-app-node"
              :class="{
                'is-active': isAppDirectActive(node.key),
                'is-ancestor-active': isAppAncestorActive(node.key),
                'is-sel-cont-top': isAppContiguousTop(node.key, idx, remoteOrUnknownAppNodes),
                'is-sel-cont-bottom': isAppContiguousBottom(node.key, idx, remoteOrUnknownAppNodes),
              }"
              data-testid="capture-app-node"
              role="button"
              tabindex="0"
              :aria-expanded="node.hosts.length > 0 ? shouldShowAppHosts(node) : undefined"
              :aria-current="isAppDirectActive(node.key) ? 'true' : undefined"
              @mousedown="handleRowMouseDown($event)"
              @click="handleAppNodeClick($event, node)"
              @keydown="handleAppNodeKeydown($event, node)"
              @keydown.enter.prevent="capture.selectApp(node.key)"
              @keydown.space.prevent="capture.selectApp(node.key)"
              @contextmenu="openAppContextMenu($event, node)"
            >
              <button
                type="button"
                class="tree-expand-btn"
                :aria-label="shouldShowAppHosts(node) ? 'Collapse' : 'Expand'"
                @click.stop="capture.toggleAppExpanded(node.key)"
              >
                <ChevronDown v-if="shouldShowAppHosts(node)" :size="11" aria-hidden="true" />
                <ChevronRight v-else :size="11" aria-hidden="true" />
              </button>
              <component :is="appIconComponent(node.iconCategory)" :size="12" class="tree-app-icon" aria-hidden="true" />
              <span class="truncate tree-host" :title="`${node.label} (${node.key})`">{{ node.label }}</span>
              <span class="tree-badges">
                <span class="tree-count sm-mono">{{ node.count }}</span>
              </span>
            </div>
            <div v-if="shouldShowAppHosts(node)" class="tree-app-children">
              <button
                v-for="child in node.hosts"
                :key="`${node.key}::${child.host}`"
                type="button"
                class="tree-node tree-child-node"
                :class="{
                  'is-active': isAppChildActive(node.key, child.host),
                }"
                data-testid="capture-app-host-child"
                @click="capture.focusAppAndHost(node.key, child.host)"
              >
                <span
                  v-if="capture.getHostColor(child.host)"
                  class="mark-dot"
                  :class="`mark-dot--${capture.getHostColor(child.host)}`"
                  aria-hidden="true"
                />
                <span class="truncate sm-mono tree-host" :title="child.host">{{ child.host }}</span>
                <span class="tree-badges">
                  <span class="tree-count sm-mono">{{ child.count }}</span>
                </span>
              </button>
            </div>
          </div>
        </template>
          </aside>
        </div>
      </div>

      <!-- Virtualized Traffic Table -->
      <div class="cap-table-pane" @contextmenu="openBlankContextMenu">
        <div ref="listScrollRef" class="cap-table-scroll sm-scroll" @scroll="onListScroll">
          <div class="cap-table-head">
            <span class="col-idx" :title="t('capture.table.colIndexTip')">{{ t('capture.table.colIndex') }}</span>
            <span class="col-sec" :title="t('capture.table.colSecurityTip')">{{ t('capture.table.colSecurity') }}</span>
            <span class="col-method">{{ t('capture.table.colMethod') }}</span>
            <span class="col-code">{{ t('capture.table.colStatus') }}</span>
            <span class="col-app">{{ t('capture.table.colApp') }}</span>
            <span class="col-host">{{ t('capture.table.colHost') }}</span>
            <span class="col-path">{{ t('capture.table.colPath') }}</span>
            <span class="col-type">{{ t('capture.table.colType') }}</span>
            <span class="col-size">{{ t('capture.table.colSize') }}</span>
            <span class="col-time">{{ t('capture.table.colTime') }}</span>
            <span class="col-start">{{ t('capture.table.colStart') }}</span>
          </div>

          <div
            v-for="item in capture.pendingIntercepts"
            :key="item.intercept_id"
            class="cap-row cap-row--pending"
            :class="{
              'is-selected':
                showingBreakpointView && capture.activeIntercept?.intercept_id === item.intercept_id,
            }"
            :aria-selected="showingBreakpointView && capture.activeIntercept?.intercept_id === item.intercept_id"
            :style="{ height: `${ROW_HEIGHT}px` }"
            data-testid="capture-pending-row"
            @click="handleFocusPending(item.intercept_id)"
          >
            <span class="col-idx sm-mono">
              <PauseCircle :size="12" class="pending-row-icon" aria-hidden="true" />
            </span>
            <span
              class="col-sec"
              :title="
                item.phase === 'request'
                  ? t('capture.breakpoint.phaseTagReq')
                  : t('capture.breakpoint.phaseTagResp')
              "
            >
              <ArrowUpRight v-if="item.phase === 'request'" :size="12" class="pending-row-icon" aria-hidden="true" />
              <ArrowDownLeft v-else :size="12" class="pending-row-icon" aria-hidden="true" />
            </span>
            <span class="col-method">
              <span class="method-chip sm-mono" :class="methodChipStyle(item.method)">
                {{ item.method }}
              </span>
            </span>
            <span class="col-code">
              <span class="code-chip sm-mono code--hold">
                {{
                  item.phase === 'request'
                    ? t('capture.table.pendingReqStatus')
                    : t('capture.table.pendingRespStatus')
                }}
              </span>
            </span>
            <span class="col-app sm-mono">—</span>
            <span class="col-host sm-mono truncate" :title="item.url">
              <span
                v-if="pendingHostColor(item.url)"
                class="row-mark-dot"
                :class="`mark-dot--${pendingHostColor(item.url)}`"
                aria-hidden="true"
              />
              {{ parsePendingUrlParts(item.url).host }}
            </span>
            <span class="col-path sm-mono truncate" :title="item.url">
              {{ parsePendingUrlParts(item.url).pathWithQuery }}
            </span>
            <span class="col-type sm-mono truncate">
              {{
                item.phase === 'request'
                  ? t('capture.breakpoint.phaseTagReq')
                  : t('capture.breakpoint.phaseTagResp')
              }}
            </span>
            <span class="col-size sm-mono">—</span>
            <span class="col-time sm-mono pending-row-timer">
              {{ t('capture.table.pendingCountdown', { s: pendingCountdownSecs(item) }) }}
            </span>
            <span class="col-start sm-mono">{{ formatStartTime(item.created_at_ms) }}</span>
          </div>

          <div v-if="capture.filteredEntries.length === 0 && capture.pendingIntercepts.length === 0" class="table-empty">
            {{ t('capture.table.noMatches') }}
          </div>
          <div
            v-else
            class="virtual-spacer"
            :style="{ height: `${virtualWin.totalHeight}px` }"
          >
            <div
              class="virtual-slice"
              :style="{ transform: `translateY(${virtualWin.offsetTop}px)` }"
            >
              <div
                v-for="(row, localIdx) in visibleRows"
                :key="row.id"
                v-memo="[row.id, row.status_code, row.error_code, row.tls_state, row.intercepted_phase, row.duration_ms, row.response_size, row.resp_truncated, row.is_replay, row.matched_rule, row.ws_frame_count, row.client_app_id, row.id === capture.selectedEntryId, capture.isEntrySelected(row.id), isRowContiguousTop(row, localIdx), isRowContiguousBottom(row, localIdx), rowEffectiveColor(row), rowEndpointBpBadge(row), workbench.locale]"
                class="cap-row"
                :class="[
                  rowColorClass(row),
                  {
                    'is-selected': capture.isEntrySelected(row.id),
                    'is-sel-cont-top': isRowContiguousTop(row, localIdx),
                    'is-sel-cont-bottom': isRowContiguousBottom(row, localIdx),
                    'is-focus-row': row.id === capture.selectedEntryId,
                    'is-tls-failed': row.tls_state === 'tls_failed',
                    'is-held': row.intercepted_phase !== null && row.status_code === null,
                  },
                ]"
                :aria-selected="capture.isEntrySelected(row.id)"
                :style="{ height: `${ROW_HEIGHT}px` }"
                @mousedown="handleRowMouseDown($event)"
                @click="handleRowClick($event, row)"
                @contextmenu="openRowContextMenu($event, row)"
              >
                <span class="col-idx sm-mono">{{ row.seq_no }}</span>
                <span class="col-sec" :title="tlsStateTip(row.tls_state)">
                  <Lock v-if="row.tls_state === 'mitm_decrypted'" :size="12" class="tls-ok" :aria-label="t('capture.table.tlsDecryptedTip')" />
                  <ShieldOff v-else-if="row.tls_state === 'bypass_tunnel'" :size="12" class="tls-muted" :aria-label="t('capture.table.tlsBypassTip')" />
                  <ShieldAlert v-else-if="row.tls_state === 'tls_failed'" :size="12" class="tls-err" :aria-label="t('capture.table.tlsFailedTip')" />
                  <Globe v-else :size="12" class="tls-http" :aria-label="t('capture.table.plainHttpTip')" />
                </span>
                <span class="col-method">
                  <span class="method-chip sm-mono" :class="methodChipStyle(row.method)">
                    {{ row.method }}
                  </span>
                </span>
                <span class="col-code">
                  <span class="code-chip sm-mono" :class="statusChipClass(row)">
                    {{
                      row.intercepted_phase && row.status_code === null
                        ? t('capture.table.holdStatus')
                        : row.status_code ?? t('capture.table.errorStatus')
                    }}
                  </span>
                </span>
                <span class="col-app" :title="rowAppLabel(row)">
                  <component :is="rowAppIcon(row)" :size="11" class="col-app-icon" aria-hidden="true" />
                  <span class="col-app-label truncate">{{ rowAppLabel(row) }}</span>
                </span>
                <span class="col-host sm-mono truncate" :title="row.host">
                  <span
                    v-if="rowEffectiveColor(row)"
                    class="row-mark-dot"
                    :class="`mark-dot--${rowEffectiveColor(row)}`"
                    aria-hidden="true"
                  />
                  {{ row.host }}
                  <span v-if="row.is_replay" class="inline-tag">{{ t('capture.table.replayBadge') }}</span>
                  <span v-if="rowEndpointBpBadge(row)" class="inline-tag inline-tag--bp">{{ rowEndpointBpBadge(row) }}</span>
                  <span v-if="row.matched_rule" class="inline-tag inline-tag--rule" :title="row.matched_rule">{{ t('capture.table.matchedRuleBadge') }}</span>
                  <span v-if="(row.ws_frame_count ?? 0) > 0" class="inline-tag">{{ t('capture.table.wsFrameCountBadge', { n: row.ws_frame_count }) }}</span>
                </span>
                <span class="col-path sm-mono truncate" :title="buildCaptureFullUrl(row)">
                  {{ row.path }}{{ row.query_string ? `?${row.query_string}` : '' }}
                </span>
                <span class="col-type sm-mono truncate">{{ row.resource_type }}</span>
                <span class="col-size sm-mono">
                  <button
                    v-if="row.tls_state === 'tls_failed'"
                    type="button"
                    class="bypass-inline-btn"
                    @click.stop="handleBypassHost(row.host)"
                  >
                    {{ t('capture.table.bypassAction') }}
                  </button>
                  <template v-else>
                    <Scissors v-if="row.resp_truncated" :size="10" class="trunc-icon" aria-hidden="true" />
                    {{ formatBytesCompact(row.response_size) }}
                  </template>
                </span>
                <span class="col-time sm-mono">{{ formatDurationMs(row.duration_ms) }}</span>
                <span class="col-start sm-mono">{{ formatStartTime(row.started_at_ms) }}</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Right Inspector / Breakpoint Panel -->
      <div
        ref="inspectorPaneRef"
        class="cap-inspector"
        :class="{ 'is-dock-animating': dockAnimating }"
        :style="dockInspectorStyle"
      >
        <div class="cap-inspector-head" data-testid="capture-inspector-head">
          <span class="cap-inspector-title">
            {{
              showingBreakpointView && capture.activeIntercept
                ? t('capture.inspector.paneTitleBreakpoint')
                : t('capture.inspector.paneTitle')
            }}
          </span>
          <div class="cap-inspector-head-actions">
            <button
              v-if="activeDetail && !(showingBreakpointView && capture.activeIntercept)"
              type="button"
              class="cap-head-icon-btn"
              :title="t('capture.inspector.copyCurl')"
              :aria-label="t('capture.inspector.copyCurl')"
              data-testid="capture-insp-copy-curl-btn"
              @click="handleCopyCurl()"
            >
              <Copy :size="12" aria-hidden="true" />
            </button>
            <span
              v-if="activeDetail && !(showingBreakpointView && capture.activeIntercept)"
              class="cap-head-sep"
              aria-hidden="true"
            />
            <button
              type="button"
              class="cap-split-btn"
              :title="
                capture.splitLayout === 'horizontal'
                  ? t('capture.toolbar.splitVertical')
                  : t('capture.toolbar.splitHorizontal')
              "
              :aria-label="
                capture.splitLayout === 'horizontal'
                  ? t('capture.toolbar.splitVertical')
                  : t('capture.toolbar.splitHorizontal')
              "
              data-testid="capture-split-layout-btn"
              @click="capture.toggleSplitLayout()"
            >
              <span class="cap-split-icon-swap" aria-hidden="true">
                <span
                  class="cap-split-icon-swap__layer cap-split-icon-swap__layer--rows"
                  :class="{ 'is-visible': capture.splitLayout === 'horizontal' }"
                  data-sm-motion-preserve
                >
                  <Rows2 :size="13" />
                </span>
                <span
                  class="cap-split-icon-swap__layer cap-split-icon-swap__layer--cols"
                  :class="{ 'is-visible': capture.splitLayout !== 'horizontal' }"
                  data-sm-motion-preserve
                >
                  <Columns2 :size="13" />
                </span>
              </span>
            </button>
          </div>
        </div>

        <Transition name="cap-insp-stage" mode="out-in">
          <CaptureBreakpointPanel
            v-if="showingBreakpointView && capture.activeIntercept"
            key="breakpoint"
          />

          <div v-else-if="activeDetail" key="detail" class="cap-inspector-detail">
          <div class="insp-actions">
            <button type="button" class="sm-btn sm-btn--sm" @click="handleEditAndReplay()">
              <Send :size="12" aria-hidden="true" />
              <span>{{ t('capture.inspector.editAndReplay') }}</span>
            </button>

            <div class="popover-anchor">
              <button
                type="button"
                class="sm-btn sm-btn--sm"
                aria-haspopup="menu"
                :aria-expanded="replayMenuOpen"
                @click.stop="toggleInspectorPopover('replay')"
              >
                <Repeat :size="12" aria-hidden="true" />
                <span>{{ t('capture.inspector.replayMenu') }}</span>
                <ChevronDown :size="11" class="cap-chevron" aria-hidden="true" />
              </button>
              <div v-if="replayMenuOpen" class="cap-popover cap-popover--wide" @click.stop>
                <button type="button" class="menu-item" @click="handleReplayOnce()">
                  {{ t('capture.inspector.replayOnce') }}
                </button>
                <div class="popover-divider" />
                <div class="popover-title">{{ t('capture.replay.advancedTitle') }}</div>
                <label class="pop-field">
                  <span>{{ t('capture.replay.countLabel') }}</span>
                  <input v-model.number="replayCount" type="number" min="1" max="100" class="sm-input sm-mono pop-num" />
                </label>
                <label class="pop-field">
                  <span>{{ t('capture.replay.concurrencyLabel') }}</span>
                  <input v-model.number="replayConcurrency" type="number" min="1" max="10" class="sm-input sm-mono pop-num" />
                </label>
                <label class="pop-field">
                  <span>{{ t('capture.replay.intervalLabel') }}</span>
                  <input v-model.number="replayIntervalMs" type="number" min="0" max="10000" class="sm-input sm-mono pop-num" />
                </label>
                <label class="pop-check">
                  <input v-model="replaySkipBp" type="checkbox" />
                  <span>{{ t('capture.replay.skipBreakpointsLabel') }}</span>
                </label>
                <button type="button" class="sm-btn sm-btn--primary sm-btn--sm" :disabled="capture.busy" @click="handleRunAdvancedReplay">
                  {{ capture.busy ? t('capture.replay.runningBtn') : t('capture.replay.startBtn') }}
                </button>
              </div>
            </div>

            <div class="popover-anchor">
              <button
                type="button"
                class="sm-btn sm-btn--sm"
                :class="{ 'is-bp-active': activeEndpointBpCount > 0 }"
                :title="t('capture.inspector.interceptMenuTip')"
                aria-haspopup="menu"
                :aria-expanded="interceptMenuOpen"
                data-testid="capture-insp-intercept-menu-btn"
                @click.stop="toggleInspectorPopover('intercept')"
              >
                <PauseCircle :size="12" aria-hidden="true" />
                <span>{{ t('capture.inspector.interceptMenu') }}</span>
                <span v-if="activeEndpointBpCount > 0" class="insp-bp-badge sm-mono">
                  {{ activeEndpointBpCount }}
                </span>
                <ChevronDown :size="11" class="cap-chevron" aria-hidden="true" />
              </button>
              <div
                v-if="interceptMenuOpen"
                class="cap-popover cap-popover--right cap-popover--menu"
                role="menu"
                @click.stop
                @keydown="handlePopoverMenuKeyDown"
              >
                <div class="insp-menu-group-label">{{ t('capture.inspector.interceptGroupTitle') }}</div>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  :aria-checked="activeEndpointBpReq"
                  class="menu-item insp-menu-check-item"
                  :class="{ 'is-checked': activeEndpointBpReq }"
                  data-testid="capture-insp-intercept-req-btn"
                  @click="handleToggleEndpointIntercept(activeDetail.summary, 'request')"
                >
                  <ArrowUpRight :size="13" aria-hidden="true" />
                  <span>
                    {{
                      activeEndpointBpReq
                        ? t('capture.inspector.interceptReqActiveBtn')
                        : t('capture.inspector.interceptReqBtn')
                    }}
                  </span>
                  <Check v-if="activeEndpointBpReq" :size="12" class="insp-menu-check-icon" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  :aria-checked="activeEndpointBpResp"
                  class="menu-item insp-menu-check-item"
                  :class="{ 'is-checked': activeEndpointBpResp }"
                  data-testid="capture-insp-intercept-resp-btn"
                  @click="handleToggleEndpointIntercept(activeDetail.summary, 'response')"
                >
                  <ArrowDownLeft :size="13" aria-hidden="true" />
                  <span>
                    {{
                      activeEndpointBpResp
                        ? t('capture.inspector.interceptRespActiveBtn')
                        : t('capture.inspector.interceptRespBtn')
                    }}
                  </span>
                  <Check v-if="activeEndpointBpResp" :size="12" class="insp-menu-check-icon" aria-hidden="true" />
                </button>
              </div>
            </div>

            <div class="popover-anchor insp-actions-more">
              <button
                type="button"
                class="sm-btn sm-btn--sm insp-more-btn"
                :title="t('capture.inspector.moreActions')"
                :aria-label="t('capture.inspector.moreActions')"
                aria-haspopup="menu"
                :aria-expanded="moreActionsMenuOpen"
                data-testid="capture-insp-more-btn"
                @click.stop="toggleInspectorPopover('more')"
              >
                <MoreHorizontal :size="14" aria-hidden="true" />
              </button>
              <div
                v-if="moreActionsMenuOpen"
                class="cap-popover cap-popover--right cap-popover--menu"
                role="menu"
                @click.stop
                @keydown="handlePopoverMenuKeyDown"
              >
                <div class="insp-menu-group-label">{{ t('capture.inspector.moreGroupAsset') }}</div>
                <button
                  type="button"
                  role="menuitem"
                  class="menu-item"
                  @click="moreActionsMenuOpen = false; handleSaveAsRequest()"
                >
                  <Database :size="13" aria-hidden="true" />
                  <span>{{ t('capture.inspector.saveAsRequest') }}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  class="menu-item"
                  @click="moreActionsMenuOpen = false; handleSaveAsMock()"
                >
                  <ShieldCheck :size="13" aria-hidden="true" />
                  <span>{{ t('capture.inspector.saveAsMock') }}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  class="menu-item"
                  data-testid="capture-map-local-mock-btn"
                  @click="moreActionsMenuOpen = false; handleMapToLocalMock()"
                >
                  <Zap :size="13" aria-hidden="true" />
                  <span>{{ t('capture.inspector.mapToLocalMock') }}</span>
                </button>
                <div class="popover-divider" />
                <div class="insp-menu-group-label">{{ t('capture.inspector.moreGroupExport') }}</div>
                <button
                  type="button"
                  role="menuitem"
                  class="menu-item"
                  @click="moreActionsMenuOpen = false; handleCopyCurl()"
                >
                  <Copy :size="13" aria-hidden="true" />
                  <span>{{ t('capture.inspector.copyCurl') }}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  class="menu-item"
                  @click="moreActionsMenuOpen = false; copyText(buildCaptureFullUrl(activeDetail.summary), 'capture.toast.urlCopied')"
                >
                  <Link2 :size="13" aria-hidden="true" />
                  <span>{{ t('capture.inspector.copyUrl') }}</span>
                </button>
              </div>
            </div>
          </div>

          <div class="insp-tabs" role="tablist">
            <button type="button" role="tab" class="insp-tab" :class="{ 'is-active': inspectorTab === 'overview' }" @click="inspectorTab = 'overview'">
              {{ t('capture.inspector.tabOverview') }}
            </button>
            <button type="button" role="tab" class="insp-tab" :class="{ 'is-active': inspectorTab === 'request' }" @click="inspectorTab = 'request'">
              {{ t('capture.inspector.tabRequest') }}
            </button>
            <button type="button" role="tab" class="insp-tab" :class="{ 'is-active': inspectorTab === 'response' }" @click="inspectorTab = 'response'">
              {{ t('capture.inspector.tabResponse') }}
            </button>
            <button
              v-if="showWsTab"
              type="button"
              role="tab"
              class="insp-tab"
              :class="{ 'is-active': inspectorTab === 'ws' }"
              @click="inspectorTab = 'ws'"
            >
              {{ t('capture.inspector.tabWsFrames') }} ({{ activeWsFrames.length }})
            </button>
            <button type="button" role="tab" class="insp-tab" :class="{ 'is-active': inspectorTab === 'diff' }" @click="inspectorTab = 'diff'">
              {{ t('capture.inspector.tabDiff') }}
            </button>
          </div>

          <div ref="inspBodyRef" class="insp-body sm-scroll">
            <template v-if="inspectorTab === 'overview'">
              <div class="meta-grid">
                <div class="meta-row">
                  <span class="meta-k">{{ t('capture.inspector.fieldUrl') }}</span>
                  <span class="meta-v sm-mono break-all">{{ buildCaptureFullUrl(activeDetail.summary) }}</span>
                </div>
                <div class="meta-row">
                  <span class="meta-k">{{ t('capture.inspector.fieldStatus') }}</span>
                  <span class="meta-v sm-mono">{{ activeDetail.summary.status_code ?? t('capture.table.errorStatus') }} {{ activeDetail.reason }}</span>
                </div>
                <div class="meta-row">
                  <span class="meta-k">{{ t('capture.inspector.fieldProtocol') }}</span>
                  <span class="meta-v sm-mono">{{ activeDetail.protocol }}</span>
                </div>
                <div class="meta-row">
                  <span class="meta-k">{{ t('capture.inspector.fieldTls') }}</span>
                  <span class="meta-v">{{ activeDetail.summary.tls_state }}</span>
                </div>
                <div class="meta-row">
                  <span class="meta-k">{{ t('capture.inspector.fieldRemoteIp') }}</span>
                  <span class="meta-v sm-mono">{{ activeDetail.remote_ip || '—' }}</span>
                </div>
                <div class="meta-row">
                  <span class="meta-k">{{ t('capture.app.metaLabel') }}</span>
                  <span class="meta-v">{{ detailAppSummaryText(activeDetail) }}</span>
                </div>
                <div class="meta-row">
                  <span class="meta-k">{{ t('capture.inspector.fieldClient') }}</span>
                  <span class="meta-v sm-mono">{{ activeDetail.client_addr || '—' }}</span>
                </div>
                <div v-if="activeDetail.upstream_proxy_used" class="meta-row">
                  <span class="meta-k">{{ t('capture.inspector.fieldUpstreamProxy') }}</span>
                  <span class="meta-v sm-mono">{{ activeDetail.upstream_proxy_used }}</span>
                </div>
                <div class="meta-row">
                  <span class="meta-k">{{ t('capture.inspector.fieldDuration') }}</span>
                  <span class="meta-v sm-mono">{{ formatDurationMs(activeDetail.summary.duration_ms) }}</span>
                </div>
                <div v-if="activeDetail.error_message" class="meta-row">
                  <span class="meta-k">{{ t('capture.inspector.fieldError') }}</span>
                  <span class="meta-v meta-err">{{ activeDetail.error_message }}</span>
                </div>
              </div>

              <div
                v-if="activeDetail.summary.error_code === 'capture.upstream_proxy_failed'"
                class="insp-upstream-hint"
                role="alert"
              >
                <div class="insp-upstream-hint-head">
                  <AlertTriangle :size="13" aria-hidden="true" />
                  <strong>{{ t('capture.inspector.upstreamProxyFailedBadge') }}</strong>
                </div>
                <p class="insp-upstream-hint-desc">{{ t('capture.inspector.upstreamProxyFailedHint') }}</p>
                <div class="insp-upstream-hint-actions">
                  <button
                    type="button"
                    class="sm-btn sm-btn--primary sm-btn--sm"
                    :disabled="capture.busy"
                    @click="handleSwitchUpstreamToDirect"
                  >
                    {{ t('capture.guide.switchDirectBtn') }}
                  </button>
                  <button
                    type="button"
                    class="sm-btn sm-btn--sm"
                    @click="workbench.openSettingsModal('capture')"
                  >
                    {{ t('capture.guide.openProxySettingsBtn') }}
                  </button>
                </div>
              </div>

              <div class="timing-card">
                <div class="timing-title">{{ t('capture.inspector.timingTitle') }}</div>
                <div class="timing-bar">
                  <span
                    v-for="seg in timingSegments"
                    :key="seg.key"
                    class="timing-seg"
                    :class="`seg-${seg.key}`"
                    :style="{ width: `${Math.max(seg.pct, seg.ms > 0 ? 2 : 0)}%` }"
                    :title="`${seg.label}: ${formatDurationMs(seg.ms)}`"
                  />
                </div>
                <div class="timing-legend">
                  <span v-for="seg in timingSegments" :key="seg.key" class="timing-leg-item">
                    <span class="leg-dot" :class="`seg-${seg.key}`" aria-hidden="true" />
                    <span>{{ seg.label }} <span class="sm-mono-num">{{ formatDurationMs(seg.ms) }}</span></span>
                  </span>
                </div>
              </div>
            </template>

            <template v-else-if="inspectorTab === 'request'">
              <div class="sub-tabs">
                <button v-for="st in (['headers', 'query', 'cookies', 'body'] as SubTab[])" :key="st" type="button" class="sub-tab" :class="{ 'is-active': reqSubTab === st }" @click="reqSubTab = st">
                  {{
                    st === 'headers'
                      ? t('capture.inspector.subTabHeaders')
                      : st === 'query'
                        ? t('capture.inspector.subTabQuery')
                        : st === 'cookies'
                          ? t('capture.inspector.subTabCookies')
                          : t('capture.inspector.subTabBody')
                  }}
                </button>
              </div>
              <div v-if="reqSubTab === 'headers'" class="kv-list">
                <div v-if="Object.keys(activeDetail.request_headers).length === 0" class="insp-empty">{{ t('capture.inspector.noHeaders') }}</div>
                <div v-for="(val, key) in activeDetail.request_headers" :key="key" class="kv-row sm-mono">
                  <span class="kv-k">{{ key }}</span>
                  <span class="kv-v">{{ val }}</span>
                </div>
              </div>
              <div v-else-if="reqSubTab === 'query'" class="kv-list">
                <div v-if="requestQueryPairs.length === 0" class="insp-empty">{{ t('capture.inspector.noQuery') }}</div>
                <div v-for="([k, v], idx) in requestQueryPairs" :key="`${k}-${idx}`" class="kv-row sm-mono">
                  <span class="kv-k">{{ k }}</span>
                  <span class="kv-v">{{ v }}</span>
                </div>
              </div>
              <div v-else-if="reqSubTab === 'cookies'" class="kv-list">
                <div v-if="requestCookies.length === 0" class="insp-empty">{{ t('capture.inspector.noCookies') }}</div>
                <div v-for="([k, v], idx) in requestCookies" :key="`${k}-${idx}`" class="kv-row sm-mono">
                  <span class="kv-k">{{ k }}</span>
                  <span class="kv-v">{{ v }}</span>
                </div>
              </div>
              <div v-else class="payload-box">
                <div class="payload-toolbar">
                  <button v-for="m in (['pretty', 'raw', 'hex'] as BodyView[])" :key="m" type="button" class="cap-chip" :class="{ 'is-ok': reqBodyView === m }" @click="reqBodyView = m">
                    {{ m === 'pretty' ? t('capture.inspector.viewPretty') : m === 'raw' ? t('capture.inspector.viewRaw') : t('capture.inspector.viewHex') }}
                  </button>
                  <button type="button" class="sm-btn sm-btn--ghost sm-btn--sm copy-btn" @click="copyText(activeDetail.request_body_preview, 'capture.toast.bodyCopied')">
                    <Copy :size="11" />
                    <span>{{ t('capture.inspector.copyBody') }}</span>
                  </button>
                </div>
                <div v-if="!formattedReqBody" class="insp-empty">{{ t('capture.inspector.emptyBody') }}</div>
                <pre v-else class="code-pre sm-mono">{{ formattedReqBody }}</pre>
              </div>
            </template>

            <template v-else-if="inspectorTab === 'response'">
              <div class="sub-tabs">
                <button v-for="st in (['headers', 'cookies', 'body'] as SubTab[])" :key="st" type="button" class="sub-tab" :class="{ 'is-active': respSubTab === st }" @click="respSubTab = st">
                  {{
                    st === 'headers'
                      ? t('capture.inspector.subTabHeaders')
                      : st === 'cookies'
                        ? t('capture.inspector.subTabCookies')
                        : t('capture.inspector.subTabBody')
                  }}
                </button>
              </div>
              <div v-if="respSubTab === 'headers'" class="kv-list">
                <div v-if="Object.keys(activeDetail.response_headers).length === 0" class="insp-empty">{{ t('capture.inspector.noHeaders') }}</div>
                <div v-for="(val, key) in activeDetail.response_headers" :key="key" class="kv-row sm-mono">
                  <span class="kv-k">{{ key }}</span>
                  <span class="kv-v">{{ val }}</span>
                </div>
              </div>
              <div v-else-if="respSubTab === 'cookies'" class="kv-list">
                <div v-if="responseCookies.length === 0" class="insp-empty">{{ t('capture.inspector.noCookies') }}</div>
                <div v-for="([k, v], idx) in responseCookies" :key="`${k}-${idx}`" class="kv-row sm-mono">
                  <span class="kv-k">{{ k }}</span>
                  <span class="kv-v">{{ v }}</span>
                </div>
              </div>
              <div v-else class="payload-box">
                <div v-if="activeDetail.summary.resp_truncated" class="sm-alert sm-alert--warning">
                  <span>{{ t('capture.inspector.truncatedNotice') }}</span>
                </div>
                <div v-if="activeDetail.response_body_preview.length > MAX_PRETTY_CHARS" class="sm-alert sm-alert--info">
                  <span>{{ t('capture.inspector.largeBodyNotice') }}</span>
                </div>
                <div class="payload-toolbar">
                  <button v-for="m in (['pretty', 'raw', 'hex', 'image'] as BodyView[])" :key="m" type="button" class="cap-chip" :class="{ 'is-ok': respBodyView === m }" @click="respBodyView = m">
                    {{
                      m === 'pretty'
                        ? t('capture.inspector.viewPretty')
                        : m === 'raw'
                          ? t('capture.inspector.viewRaw')
                          : m === 'hex'
                            ? t('capture.inspector.viewHex')
                            : t('capture.inspector.viewImage')
                    }}
                  </button>
                  <button type="button" class="sm-btn sm-btn--ghost sm-btn--sm copy-btn" @click="copyText(activeDetail.response_body_preview, 'capture.toast.bodyCopied')">
                    <Copy :size="11" />
                    <span>{{ t('capture.inspector.copyBody') }}</span>
                  </button>
                </div>
                <img v-if="respBodyView === 'image' && safeImageDataUrl" :src="safeImageDataUrl" class="img-preview" alt="captured image" />
                <div v-else-if="respBodyView === 'image'" class="insp-empty">{{ t('capture.inspector.binaryNotice') }}</div>
                <div v-else-if="!formattedRespBody" class="insp-empty">{{ t('capture.inspector.emptyBody') }}</div>
                <pre v-else class="code-pre sm-mono">{{ formattedRespBody }}</pre>
              </div>
            </template>

            <template v-else-if="inspectorTab === 'ws'">
              <div v-if="activeWsFrames.length === 0" class="insp-empty">
                {{ t('capture.inspector.wsEmpty') }}
              </div>
              <div v-else class="ws-frames-list sm-mono">
                <div class="ws-frame-head">
                  <span>{{ t('capture.inspector.wsSeq') }}</span>
                  <span>{{ t('capture.inspector.wsDirection') }}</span>
                  <span>{{ t('capture.inspector.wsOpcode') }}</span>
                  <span>{{ t('capture.inspector.wsSize') }}</span>
                  <span>{{ t('capture.inspector.wsTime') }}</span>
                  <span>{{ t('capture.inspector.wsPayload') }}</span>
                </div>
                <div v-for="frame in activeWsFrames" :key="frame.seq" class="ws-frame-row">
                  <span>{{ frame.seq }}</span>
                  <span :class="frame.direction === 'send' ? 'ws-dir-send' : 'ws-dir-recv'">
                    {{ frame.direction === 'send' ? t('capture.inspector.wsSend') : t('capture.inspector.wsRecv') }}
                  </span>
                  <span>{{ frame.opcode }}</span>
                  <span>{{ formatBytesCompact(frame.size_bytes) }}</span>
                  <span>{{ formatStartTime(frame.timestamp_ms) }}</span>
                  <span class="ws-payload truncate" :title="frame.payload_preview">{{ frame.payload_preview || '—' }}</span>
                </div>
              </div>
            </template>

            <template v-else>
              <div v-if="!capture.compareBaseDetail" class="insp-empty">{{ t('capture.inspector.diffEmpty') }}</div>
              <template v-else>
                <div class="diff-head sm-mono">
                  {{ t('capture.inspector.diffHeader', { base: capture.compareBaseDetail.summary.seq_no, current: activeDetail.summary.seq_no }) }}
                </div>
                <div v-if="!hasDiffChanges" class="sm-alert sm-alert--success">
                  <span>{{ t('capture.inspector.diffClean') }}</span>
                </div>
                <div v-else class="diff-lines sm-mono">
                  <div v-for="(line, idx) in diffLines" :key="idx" class="diff-line" :class="`diff--${line.kind}`">
                    <span class="diff-ln">{{ line.leftLine ?? '' }}</span>
                    <span class="diff-ln">{{ line.rightLine ?? '' }}</span>
                    <span class="diff-sign">{{ line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' ' }}</span>
                    <span class="diff-txt">{{ line.text }}</span>
                  </div>
                </div>
              </template>
            </template>
          </div>
          </div>

          <div v-else key="placeholder" class="insp-placeholder">
            <p v-if="capture.splitLayout === 'vertical'">{{ t('capture.inspector.selectPromptVertical') }}</p>
            <template v-else>
              <p class="insp-placeholder--horizontal">{{ t('capture.inspector.selectPrompt') }}</p>
              <p class="insp-placeholder--stacked">{{ t('capture.inspector.selectPromptVertical') }}</p>
            </template>
          </div>
        </Transition>
      </div>
    </div>

    <!-- Context Menu -->
    <Teleport to="body">
      <div
        v-if="contextMenu"
        ref="contextMenuRef"
        class="cap-context-menu"
        :style="{
          left: `${contextMenu.x}px`,
          top: `${contextMenu.y}px`,
          maxWidth: `${contextMenu.maxWidth}px`,
          maxHeight: `${contextMenu.maxHeight}px`,
        }"
        role="menu"
        @click.stop
      >
        <template v-if="contextMenu.kind === 'row' && contextMenu.entry && contextMenuIsMulti">
          <div class="menu-color-section">
            <div class="menu-color-head">
              <span class="menu-color-title">
                {{ t('capture.contextMenu.markBatchColor', { n: visibleSelectedIds.length }) }}
              </span>
            </div>
            <div class="menu-color-swatches">
              <button
                v-for="c in CAPTURE_COLOR_MARKS"
                :key="c"
                type="button"
                class="color-swatch-btn"
                :class="[`swatch--${c}`, { 'is-active': batchSharedOwnColor === c }]"
                :data-testid="`capture-row-batch-mark-${c}`"
                :aria-label="colorMarkLabel(c)"
                :title="colorMarkLabel(c)"
                @click="handleBatchMarkEntries(visibleSelectedIds, c)"
              >
                <Check
                  v-if="batchSharedOwnColor === c"
                  :size="10"
                  class="swatch-check"
                  aria-hidden="true"
                />
              </button>
              <button
                type="button"
                class="color-clear-btn"
                data-testid="capture-row-batch-mark-clear"
                :disabled="!batchHasAnyOwnColor"
                :aria-label="t('capture.colors.clearSelected')"
                :title="t('capture.colors.clearSelected')"
                @click="handleBatchMarkEntries(visibleSelectedIds, null)"
              >
                <Ban :size="12" aria-hidden="true" />
              </button>
            </div>
          </div>
          <button
            v-if="capture.hasAnyColorMarks"
            type="button"
            class="menu-item"
            data-testid="capture-row-clear-all-marks"
            @click="handleClearAllColorMarks"
          >
            {{ t('capture.contextMenu.clearAllMarks') }}
          </button>
          <div class="popover-divider" />
          <button type="button" class="menu-item" @click="handleExportIdsHar(visibleSelectedIds); closeMenus()">
            {{ t('capture.contextMenu.exportBatchHar', { n: visibleSelectedIds.length }) }}
          </button>
          <button type="button" class="menu-item" @click="capture.clearSelection(); closeMenus()">
            {{ t('capture.contextMenu.cancelSelection') }}
          </button>
          <div class="popover-divider" />
          <button
            type="button"
            class="menu-item menu-item--danger"
            data-testid="capture-row-batch-delete"
            @click="handleDeleteEntries(visibleSelectedIds)"
          >
            {{ t('capture.contextMenu.deleteBatchEntries', { n: visibleSelectedIds.length }) }}
          </button>
        </template>

        <template v-else-if="contextMenu.kind === 'row' && contextMenu.entry">
          <div class="menu-color-section">
            <div class="menu-color-head">
              <span class="menu-color-title">{{ t('capture.contextMenu.markEntryColor') }}</span>
              <span
                v-if="!capture.getEntryOwnColor(contextMenu.entry.id) && capture.getHostColor(contextMenu.entry.host)"
                class="menu-color-hint"
              >
                {{ t('capture.colors.inheritedHint') }}
              </span>
            </div>
            <div class="menu-color-swatches">
              <button
                v-for="c in CAPTURE_COLOR_MARKS"
                :key="c"
                type="button"
                class="color-swatch-btn"
                :class="[
                  `swatch--${c}`,
                  {
                    'is-active': capture.getEntryOwnColor(contextMenu.entry.id) === c,
                    'is-inherited':
                      !capture.getEntryOwnColor(contextMenu.entry.id) &&
                      capture.getHostColor(contextMenu.entry.host) === c,
                  },
                ]"
                :data-testid="`capture-row-mark-${c}`"
                :aria-label="colorMarkLabel(c)"
                :title="colorMarkLabel(c)"
                @click="handleMarkEntryColor(contextMenu.entry.id, c)"
              >
                <Check
                  v-if="capture.getEntryOwnColor(contextMenu.entry.id) === c"
                  :size="10"
                  class="swatch-check"
                  aria-hidden="true"
                />
              </button>
              <button
                type="button"
                class="color-clear-btn"
                data-testid="capture-row-mark-clear"
                :disabled="!capture.getEntryOwnColor(contextMenu.entry.id)"
                :aria-label="t('capture.colors.clearOwn')"
                :title="t('capture.colors.clearOwn')"
                @click="handleMarkEntryColor(contextMenu.entry.id, null)"
              >
                <Ban :size="12" aria-hidden="true" />
              </button>
            </div>
          </div>
          <button
            v-if="capture.hasAnyColorMarks"
            type="button"
            class="menu-item"
            data-testid="capture-row-clear-all-marks"
            @click="handleClearAllColorMarks"
          >
            {{ t('capture.contextMenu.clearAllMarks') }}
          </button>
          <div class="popover-divider" />
          <button type="button" class="menu-item" @click="handleEditAndReplay(contextMenu.entry.id); closeMenus()">{{ t('capture.contextMenu.editAndReplay') }}</button>
          <button type="button" class="menu-item" @click="handleReplayOnce(contextMenu.entry.id); closeMenus()">{{ t('capture.contextMenu.replayOnce') }}</button>
          <div class="popover-divider" />
          <button type="button" class="menu-item" @click="handleSaveAsRequest(contextMenu.entry.id); closeMenus()">{{ t('capture.contextMenu.saveAsRequest') }}</button>
          <button type="button" class="menu-item" @click="handleSaveAsMock(contextMenu.entry.id); closeMenus()">{{ t('capture.contextMenu.saveAsMock') }}</button>
          <button type="button" class="menu-item" @click="handleMapToLocalMock(contextMenu.entry.id); closeMenus()">{{ t('capture.contextMenu.mapToLocalMock') }}</button>
          <div class="popover-divider" />
          <button type="button" class="menu-item" @click="copyText(buildCaptureFullUrl(contextMenu.entry), 'capture.toast.urlCopied'); closeMenus()">{{ t('capture.contextMenu.copyUrl') }}</button>
          <button type="button" class="menu-item" @click="handleCopyCurl(contextMenu.entry.id); closeMenus()">{{ t('capture.contextMenu.copyCurl') }}</button>
          <button type="button" class="menu-item" @click="handleExportIdsHar([contextMenu.entry.id]); closeMenus()">{{ t('capture.contextMenu.exportSelectedHar') }}</button>
          <div class="popover-divider" />
          <button type="button" class="menu-item" @click="capture.focusHostOnly(contextMenu.entry.host); closeMenus()">{{ t('capture.contextMenu.focusHost') }}</button>
          <button
            type="button"
            class="menu-item"
            @click="capture.focusAppOnly(resolveEntryAppKey(contextMenu.entry)); closeMenus()"
          >
            {{ t('capture.contextMenu.focusApp') }}
          </button>
          <button type="button" class="menu-item" @click="handleTogglePinHost(contextMenu.entry.host)">
            {{
              capture.isHostPinned(contextMenu.entry.host)
                ? t('capture.contextMenu.unpinHostBookmark')
                : t('capture.contextMenu.pinHostBookmark')
            }}
          </button>
          <button type="button" class="menu-item" @click="handleHideHost(contextMenu.entry.host); closeMenus()">{{ t('capture.contextMenu.hideHost') }}</button>
          <button type="button" class="menu-item" @click="handleToggleEndpointIntercept(contextMenu.entry, 'request'); closeMenus()">
            {{
              contextMenuEndpointBpRule?.enabled && contextMenuEndpointBpRule.break_request
                ? t('capture.contextMenu.cancelInterceptThisReq')
                : t('capture.contextMenu.interceptThisReq')
            }}
          </button>
          <button type="button" class="menu-item" @click="handleToggleEndpointIntercept(contextMenu.entry, 'response'); closeMenus()">
            {{
              contextMenuEndpointBpRule?.enabled && contextMenuEndpointBpRule.break_response
                ? t('capture.contextMenu.cancelInterceptThisResp')
                : t('capture.contextMenu.interceptThisResp')
            }}
          </button>
          <button type="button" class="menu-item" @click="handleToggleEndpointIntercept(contextMenu.entry, 'both'); closeMenus()">
            {{
              contextMenuEndpointBpRule?.enabled &&
              contextMenuEndpointBpRule.break_request &&
              contextMenuEndpointBpRule.break_response
                ? t('capture.contextMenu.cancelInterceptThisBoth')
                : t('capture.contextMenu.interceptThisBoth')
            }}
          </button>
          <button type="button" class="menu-item" @click="closeMenus(); capture.breakpointRulesModalOpen = true">{{ t('capture.contextMenu.manageBreakpointRules') }}</button>
          <button type="button" class="menu-item" @click="addBreakpointFor(`*${contextMenu.entry.path}*`)">{{ t('capture.contextMenu.addBreakpointForUrl') }}</button>
          <button type="button" class="menu-item" @click="handleBypassHost(contextMenu.entry.host); closeMenus()">{{ t('capture.contextMenu.addBypassHost') }}</button>
          <button type="button" class="menu-item" @click="handleWhitelistHost(contextMenu.entry.host); closeMenus()">{{ t('capture.contextMenu.addWhitelistHost') }}</button>
          <div class="popover-divider" />
          <button type="button" class="menu-item menu-item--danger" @click="handleDeleteEntries([contextMenu.entry.id])">{{ t('capture.contextMenu.deleteEntry') }}</button>
        </template>

        <template v-else-if="contextMenu.kind === 'host' && contextMenu.host && contextMenuIsMultiHost">
          <div class="menu-color-section">
            <div class="menu-color-head">
              <span class="menu-color-title">
                {{ t('capture.contextMenu.markBatchHostColor', { n: visibleFocusedHosts.length }) }}
              </span>
            </div>
            <div class="menu-color-swatches">
              <button
                v-for="c in CAPTURE_COLOR_MARKS"
                :key="c"
                type="button"
                class="color-swatch-btn"
                :class="[`swatch--${c}`, { 'is-active': batchSharedHostColor === c }]"
                :data-testid="`capture-host-batch-mark-${c}`"
                :aria-label="colorMarkLabel(c)"
                :title="colorMarkLabel(c)"
                @click="handleBatchMarkHosts(visibleFocusedHosts, c)"
              >
                <Check
                  v-if="batchSharedHostColor === c"
                  :size="10"
                  class="swatch-check"
                  aria-hidden="true"
                />
              </button>
              <button
                type="button"
                class="color-clear-btn"
                data-testid="capture-host-batch-mark-clear"
                :disabled="!batchHasAnyHostColor"
                :aria-label="t('capture.colors.clearSelected')"
                :title="t('capture.colors.clearSelected')"
                @click="handleBatchMarkHosts(visibleFocusedHosts, null)"
              >
                <Ban :size="12" aria-hidden="true" />
              </button>
            </div>
          </div>
          <button
            v-if="capture.hasAnyColorMarks"
            type="button"
            class="menu-item"
            data-testid="capture-host-clear-all-marks"
            @click="handleClearAllColorMarks"
          >
            {{ t('capture.contextMenu.clearAllMarks') }}
          </button>
          <div class="popover-divider" />
          <button type="button" class="menu-item" @click="capture.clearHostFocus(); closeMenus()">
            {{ t('capture.contextMenu.clearHostFocus') }}
          </button>
          <button
            type="button"
            class="menu-item"
            data-testid="capture-host-batch-hide"
            @click="handleHideHosts(visibleFocusedHosts)"
          >
            {{ t('capture.contextMenu.hideBatchHosts', { n: visibleFocusedHosts.length }) }}
          </button>
          <div class="popover-divider" />
          <button
            type="button"
            class="menu-item menu-item--danger"
            data-testid="capture-host-batch-delete"
            @click="handleDeleteEntriesByHosts(visibleFocusedHosts)"
          >
            {{ t('capture.contextMenu.deleteBatchHostEntries', { n: visibleFocusedHosts.length }) }}
          </button>
        </template>

        <template v-else-if="contextMenu.kind === 'host' && contextMenu.host">
          <div class="menu-color-section">
            <div class="menu-color-head">
              <span class="menu-color-title">{{ t('capture.contextMenu.markHostColor') }}</span>
            </div>
            <div class="menu-color-swatches">
              <button
                v-for="c in CAPTURE_COLOR_MARKS"
                :key="c"
                type="button"
                class="color-swatch-btn"
                :class="[`swatch--${c}`, { 'is-active': capture.getHostColor(contextMenu.host) === c }]"
                :data-testid="`capture-host-mark-${c}`"
                :aria-label="colorMarkLabel(c)"
                :title="colorMarkLabel(c)"
                @click="handleMarkHostColor(contextMenu.host, c)"
              >
                <Check
                  v-if="capture.getHostColor(contextMenu.host) === c"
                  :size="10"
                  class="swatch-check"
                  aria-hidden="true"
                />
              </button>
              <button
                type="button"
                class="color-clear-btn"
                data-testid="capture-host-mark-clear"
                :disabled="!capture.getHostColor(contextMenu.host)"
                :aria-label="t('capture.colors.clear')"
                :title="t('capture.colors.clear')"
                @click="handleMarkHostColor(contextMenu.host, null)"
              >
                <Ban :size="12" aria-hidden="true" />
              </button>
            </div>
          </div>
          <button
            v-if="capture.hasAnyColorMarks"
            type="button"
            class="menu-item"
            data-testid="capture-host-clear-all-marks"
            @click="handleClearAllColorMarks"
          >
            {{ t('capture.contextMenu.clearAllMarks') }}
          </button>
          <div class="popover-divider" />
          <button type="button" class="menu-item" @click="capture.focusHostOnly(contextMenu.host); closeMenus()">{{ t('capture.contextMenu.focusHost') }}</button>
          <button type="button" class="menu-item" @click="handleTogglePinHost(contextMenu.host)">
            {{
              capture.isHostPinned(contextMenu.host)
                ? t('capture.contextMenu.unpinHostBookmark')
                : t('capture.contextMenu.pinHostBookmark')
            }}
          </button>
          <button type="button" class="menu-item" @click="capture.clearHostFocus(); closeMenus()">{{ t('capture.contextMenu.clearHostFocus') }}</button>
          <button type="button" class="menu-item" @click="handleHideHost(contextMenu.host); closeMenus()">{{ t('capture.contextMenu.hideHost') }}</button>
          <div class="popover-divider" />
          <button type="button" class="menu-item" @click="handleBypassHost(contextMenu.host); closeMenus()">{{ t('capture.contextMenu.addBypassHost') }}</button>
          <button type="button" class="menu-item" @click="handleWhitelistHost(contextMenu.host); closeMenus()">{{ t('capture.contextMenu.addWhitelistHost') }}</button>
          <button type="button" class="menu-item" @click="addBreakpointFor(`*${contextMenu.host}*`)">{{ t('capture.contextMenu.addBreakpointForHost') }}</button>
          <div class="popover-divider" />
          <button type="button" class="menu-item menu-item--danger" @click="capture.deleteEntriesByHost(contextMenu.host); closeMenus()">{{ t('capture.contextMenu.deleteHostEntries') }}</button>
        </template>

        <template v-else-if="contextMenu.kind === 'app' && contextMenu.appKey && contextMenuIsMultiApp">
          <button type="button" class="menu-item" @click="capture.clearAppFocus(); closeMenus()">
            {{ t('capture.contextMenu.clearAppFocus') }}
          </button>
          <button
            type="button"
            class="menu-item"
            data-testid="capture-app-batch-hide"
            @click="handleHideApps(visibleFocusedApps)"
          >
            {{ t('capture.contextMenu.hideBatchApps', { n: visibleFocusedApps.length }) }}
          </button>
          <div class="popover-divider" />
          <button
            type="button"
            class="menu-item menu-item--danger"
            data-testid="capture-app-batch-delete"
            @click="handleDeleteEntriesByApps(visibleFocusedApps)"
          >
            {{ t('capture.contextMenu.deleteBatchAppEntries', { n: visibleFocusedApps.length }) }}
          </button>
        </template>

        <template v-else-if="contextMenu.kind === 'app' && contextMenu.appKey">
          <button type="button" class="menu-item" @click="capture.focusAppOnly(contextMenu.appKey); closeMenus()">
            {{ t('capture.contextMenu.focusApp') }}
          </button>
          <button
            type="button"
            class="menu-item"
            @click="handleTogglePinApp(contextMenu.appKey, contextMenu.appLabel || appFocusLabel(contextMenu.appKey))"
          >
            {{
              capture.isAppPinned(contextMenu.appKey)
                ? t('capture.contextMenu.unpinAppBookmark')
                : t('capture.contextMenu.pinAppBookmark')
            }}
          </button>
          <button type="button" class="menu-item" @click="capture.clearAppFocus(); closeMenus()">
            {{ t('capture.contextMenu.clearAppFocus') }}
          </button>
          <button
            type="button"
            class="menu-item"
            @click="handleHideApp(contextMenu.appKey, contextMenu.appLabel || appFocusLabel(contextMenu.appKey))"
          >
            {{ t('capture.contextMenu.hideApp') }}
          </button>
          <div class="popover-divider" />
          <button
            type="button"
            class="menu-item menu-item--danger"
            @click="handleDeleteEntriesByApps([contextMenu.appKey])"
          >
            {{ t('capture.contextMenu.deleteAppEntries') }}
          </button>
        </template>

        <template v-else-if="contextMenu.kind === 'bookmark' && contextMenu.bookmark">
          <button type="button" class="menu-item" @click="capture.activateBookmark(contextMenu.bookmark); closeMenus()">
            {{ t('capture.contextMenu.activateBookmark') }}
          </button>
          <button type="button" class="menu-item menu-item--danger" @click="handleRemoveBookmark(contextMenu.bookmark)">
            {{ t('capture.contextMenu.removeBookmark') }}
          </button>
        </template>

        <template v-else>
          <button type="button" class="menu-item" @click="handleToggleProxy(); closeMenus()">
            {{ capture.status.running ? t('capture.toolbar.stopProxy') : t('capture.toolbar.startProxy') }}
          </button>
          <button type="button" class="menu-item" @click="handleToggleSystemProxy(); closeMenus()">{{ t('capture.toolbar.systemProxy') }}</button>
          <button type="button" class="menu-item" @click="capture.toggleRecording(); closeMenus()">
            {{ capture.status.recording_paused ? t('capture.toolbar.resumeRecording') : t('capture.toolbar.pauseRecording') }}
          </button>
          <button type="button" class="menu-item" @click="capture.setBreakpointsEnabled(!capture.status.breakpoints_enabled); closeMenus()">{{ t('capture.toolbar.breakpoints') }}</button>
          <div class="popover-divider" />
          <button
            type="button"
            class="menu-item"
            data-testid="capture-blank-clear-all-marks"
            :disabled="!capture.hasAnyColorMarks"
            @click="handleClearAllColorMarks"
          >
            {{ t('capture.contextMenu.clearAllMarks') }}
          </button>
          <button type="button" class="menu-item" @click="handleClearAll(); closeMenus()">{{ t('capture.toolbar.clearAll') }}</button>
          <button type="button" class="menu-item" @click="workbench.openSettingsModal('capture'); closeMenus()">{{ t('capture.toolbar.openSettings') }}</button>
        </template>
      </div>
    </Teleport>

    <!-- No-Workspace Guide Dialog -->
    <Teleport to="body">
      <div v-if="needWorkspaceModalOpen" class="sm-modal-backdrop" @mousedown.self="needWorkspaceModalOpen = false">
        <div class="sm-modal-card need-ws-card">
          <div class="sm-modal-header">
            <h2 class="sm-modal-title">{{ t('capture.empty.needWorkspaceTitle') }}</h2>
          </div>
          <div class="sm-modal-body need-ws-body">
            <p>{{ t('capture.empty.needWorkspaceDesc') }}</p>
            <div class="need-ws-actions">
              <button type="button" class="sm-btn sm-btn--primary sm-btn--sm" @click="needWorkspaceModalOpen = false; workbench.openCreateWorkspaceModal()">
                {{ t('workbench.workspaceCreate') }}
              </button>
              <button type="button" class="sm-btn sm-btn--sm" @click="needWorkspaceModalOpen = false">
                {{ t('modals.cancel') }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- Live Atomic Toast -->
    <div v-if="capture.notice" class="cap-toast" :class="`toast--${capture.notice.tone}`" role="status" aria-atomic="true">
      {{ capture.notice.text }}
    </div>

    <CaptureBreakpointRulesModal />
    <CaptureRewriteRulesModal />
    <CaptureMobileQrModal />
  </section>
</template>

<style scoped>
.capture-shell {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  height: 100%;
  background: var(--sm-bg-canvas);
  container-type: inline-size;
  container-name: capture-shell;
}

.stale-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 12px;
  background: var(--sm-warning-soft);
  border-bottom: 1px solid var(--sm-warning-border);
  color: var(--sm-warning);
  font-size: 12px;
  flex-shrink: 0;
}

.stale-copy,
.stale-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.stale-text {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.cap-toolbar {
  display: flex;
  flex-direction: column;
  background: var(--sm-bg-surface);
  border-bottom: 1px solid var(--sm-border);
  flex-shrink: 0;
}

.cap-toolbar-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-height: 34px;
  padding: 4px 10px;
}

.cap-toolbar-row--sub {
  min-height: 32px;
  padding: 4px 10px;
  background: var(--sm-bg-canvas);
  border-top: 1px solid var(--sm-border-subtle);
}

.bar-sep {
  width: 1px;
  height: 16px;
  background: var(--sm-border);
  flex-shrink: 0;
}

.toolbar-spacer {
  flex: 1 1 auto;
}

.cap-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 8px;
  border-radius: var(--sm-radius-sm);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-surface);
  color: var(--sm-text-secondary);
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
  transition:
    background 150ms var(--sm-ease-out),
    border-color 150ms var(--sm-ease-out),
    color 150ms var(--sm-ease-out);
}

.cap-chip:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.cap-chip:hover:not(:disabled) {
  background: var(--sm-bg-subtle);
  border-color: var(--sm-border-strong);
  color: var(--sm-text-primary);
}

.cap-chip.is-ok {
  border-color: var(--sm-border-strong);
  background: var(--sm-bg-surface);
  font-weight: 500;
}

.cap-chip.is-ok:hover:not(:disabled) {
  border-color: var(--sm-border-strong);
  background: var(--sm-bg-subtle);
  color: var(--sm-text-primary);
}

.cap-chip.is-ok > svg:not(.cap-chevron) {
  color: var(--sm-success-dot);
}

.cap-chip.is-active {
  border-color: var(--sm-border-strong);
  background: var(--sm-bg-subtle);
}

.cap-chip.is-active:hover:not(:disabled) {
  border-color: var(--sm-border-strong);
  background: var(--sm-bg-subtle);
  color: var(--sm-text-primary);
}

.cap-chip.is-active > svg:not(.cap-chevron) {
  color: var(--sm-primary);
}

.cap-chip.is-warn {
  border-color: var(--sm-border-strong);
  background: var(--sm-bg-subtle);
}

.cap-chip.is-warn:hover:not(:disabled) {
  border-color: var(--sm-border-strong);
  background: var(--sm-bg-subtle);
  color: var(--sm-text-primary);
}

.cap-chip.is-warn > svg:not(.cap-chevron) {
  color: var(--sm-warning-dot);
}

.cap-chip.is-danger {
  border-color: var(--sm-danger-border);
  background: var(--sm-danger-soft);
  color: var(--sm-danger);
}

.cap-chip.is-danger > svg:not(.cap-chevron) {
  color: var(--sm-danger-dot);
}

.cap-chip--danger:hover:not(:disabled) {
  border-color: var(--sm-danger-border);
  background: var(--sm-danger-soft);
  color: var(--sm-danger);
}

.capture-power-btn {
  border-color: var(--sm-border-strong);
  background: var(--sm-bg-surface);
  color: var(--sm-text-primary);
  font-weight: 600;
}

.capture-power-btn.is-running .power-icon--stop {
  color: var(--sm-danger-dot);
  fill: var(--sm-danger-dot);
}

.capture-power-btn.is-running:hover:not(:disabled) {
  border-color: var(--sm-danger-border);
  background: var(--sm-danger-soft);
  color: var(--sm-danger);
}

.capture-power-btn.is-stopped .power-icon--start {
  color: var(--sm-primary);
  fill: var(--sm-primary);
}

.cap-status-dot {
  width: 6px;
  height: 6px;
  border-radius: var(--sm-radius-pill);
  background: var(--sm-border-strong);
  flex-shrink: 0;
  transition: background 150ms var(--sm-ease-out);
}

.cap-chip.is-ok .cap-status-dot {
  background: var(--sm-success-dot);
}

.cap-chip.is-active .cap-status-dot {
  background: var(--sm-primary);
}

.cap-chip.is-warn .cap-status-dot {
  background: var(--sm-warning-dot);
}

.cap-chevron {
  opacity: 0.65;
  flex-shrink: 0;
}

.cap-badge {
  padding: 0 5px;
  border-radius: var(--sm-radius-pill);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-canvas);
  color: var(--sm-text-secondary);
  font-size: 10px;
  font-weight: 600;
}

.resume-all-btn {
  background: var(--sm-bg-surface);
  border-color: var(--sm-border-strong);
  color: var(--sm-text-primary);
}

.resume-all-btn:hover:not(:disabled) {
  background: var(--sm-warning-soft);
  border-color: var(--sm-warning-border);
  color: var(--sm-warning);
}

.popover-anchor {
  position: relative;
}

.cap-popover {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  z-index: var(--sm-z-popover);
  min-width: 240px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px;
  border-radius: var(--sm-radius-lg);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-elevated);
  box-shadow: var(--sm-shadow-popover);
}

.cap-popover--right {
  left: auto;
  right: 0;
  min-width: 200px;
}

.cap-popover--wide {
  min-width: 260px;
}

.cap-popover--tools {
  min-width: 264px;
}

.popover-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-text-primary);
}

.popover-hint {
  margin: 0;
  font-size: 11px;
  color: var(--sm-text-muted);
}

.popover-row {
  display: flex;
  gap: 6px;
}

.port-input {
  width: 96px;
}

.popover-error {
  margin: 0;
  font-size: 11px;
  color: var(--sm-danger);
}

.popover-upstream {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--sm-text-secondary);
}

.popover-upstream.is-danger {
  color: var(--sm-danger);
}

.popover-upstream-alert {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: var(--sm-radius-sm);
  border: 1px solid var(--sm-danger-border);
  background: var(--sm-danger-soft);
  color: var(--sm-danger);
  font-size: 11px;
}

.popover-link {
  justify-content: flex-start;
}

.popover-divider {
  height: 1px;
  margin: 3px 0;
  background: var(--sm-border-subtle);
}

.menu-item {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 5px 8px;
  border: 0;
  border-radius: var(--sm-radius-sm);
  background: transparent;
  color: var(--sm-text-regular);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.menu-item:hover:not(:disabled) {
  background: var(--sm-bg-subtle);
  color: var(--sm-text-primary);
}

.menu-item:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.menu-item--danger:hover:not(:disabled) {
  background: var(--sm-danger-soft);
  color: var(--sm-danger);
}

.menu-item--rich {
  align-items: flex-start;
  gap: 8px;
  padding: 7px 8px;
}

.menu-item-icon {
  margin-top: 2px;
  color: var(--sm-text-secondary);
  flex-shrink: 0;
}

.menu-item--rich:hover:not(:disabled) .menu-item-icon {
  color: var(--sm-primary);
}

.menu-item-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.menu-item-title {
  font-size: 12px;
  font-weight: 500;
  color: var(--sm-text-primary);
  line-height: 1.3;
}

.menu-item-desc {
  font-size: 11px;
  color: var(--sm-text-muted);
  line-height: 1.35;
  white-space: normal;
}

.pop-field {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  color: var(--sm-text-secondary);
}

.pop-num {
  width: 80px;
  height: 24px;
}

.pop-check {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--sm-text-regular);
}

.pop-check input {
  accent-color: var(--sm-primary);
}

.cap-filter-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  background: var(--sm-bg-subtle);
  border-bottom: 1px solid var(--sm-border);
  flex-shrink: 0;
}

.filter-search-wrap {
  display: flex;
  align-items: stretch;
  flex: 1 1 220px;
  min-width: 180px;
  height: 26px;
  border: 1px solid var(--sm-border);
  border-radius: var(--sm-radius-sm);
  background: var(--sm-bg-surface);
  transition:
    border-color 150ms var(--sm-ease-out),
    box-shadow 150ms var(--sm-ease-out);
}

.filter-search-wrap:hover {
  border-color: var(--sm-border-strong);
}

.filter-search-wrap:focus-within {
  border-color: var(--sm-primary);
  box-shadow: 0 0 0 2px var(--sm-primary-soft);
}

.filter-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 100%;
  padding: 0 8px;
  border: 0;
  background: transparent;
  color: var(--sm-text-primary);
  font-size: 12.5px;
  outline: none;
}

.filter-input::placeholder {
  color: var(--sm-text-muted);
}

.host-focus-chip {
  width: 176px;
  flex: 0 0 176px;
  justify-content: flex-start;
}

.host-focus-chip:disabled {
  opacity: 1;
  background: var(--sm-bg-canvas);
  border-color: var(--sm-border);
  color: var(--sm-text-muted);
  cursor: default;
}

.host-focus-icon,
.host-focus-clear {
  flex-shrink: 0;
}

.host-focus-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}

.filter-count {
  min-width: 108px;
  text-align: right;
  flex-shrink: 0;
  font-size: 11px;
  color: var(--sm-text-muted);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.cap-empty-wrap {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  overflow-y: auto;
}

.cap-empty-card {
  width: min(600px, 100%);
  padding: 20px 22px;
  border-radius: var(--sm-radius-lg);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-surface);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.empty-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.empty-icon {
  color: var(--sm-primary);
}

.empty-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--sm-text-primary);
}

.empty-sub,
.empty-note {
  margin: 0;
  font-size: 12px;
  color: var(--sm-text-secondary);
}

.empty-step {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-radius: var(--sm-radius-md);
  border: 1px solid var(--sm-border-subtle);
  background: var(--sm-bg-canvas);
}

.step-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--sm-text-primary);
}

.step-desc {
  font-size: 11.5px;
  color: var(--sm-text-muted);
}

.import-empty-btn {
  align-self: flex-start;
}

.empty-step-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.guide-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 12px;
  font-size: 12px;
  border-bottom: 1px solid var(--sm-border);
  flex-shrink: 0;
}

.guide-banner--info {
  background: var(--sm-bg-subtle);
  box-shadow: inset 3px 0 0 var(--sm-primary);
  color: var(--sm-text-primary);
}

.guide-banner--info .guide-copy > svg {
  color: var(--sm-primary);
  flex-shrink: 0;
}

.guide-banner--warn {
  background: var(--sm-bg-subtle);
  box-shadow: inset 3px 0 0 var(--sm-warning-dot);
  color: var(--sm-text-primary);
}

.guide-banner--warn .guide-copy > svg {
  color: var(--sm-warning-dot);
  flex-shrink: 0;
}

.guide-banner--danger {
  background: var(--sm-danger-soft);
  border-bottom-color: var(--sm-danger-border);
  box-shadow: inset 3px 0 0 var(--sm-danger-dot);
  color: var(--sm-danger);
}

.guide-banner--danger .guide-copy > svg {
  color: var(--sm-danger-dot);
  flex-shrink: 0;
}

.guide-copy {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.guide-text {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}

.guide-text strong {
  font-weight: 600;
}

.guide-text span {
  font-size: 11.5px;
  color: var(--sm-text-secondary);
}

.guide-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.cap-main {
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: grid;
  grid-template-columns: auto minmax(380px, 1.32fr) minmax(360px, 0.88fr);
  background: var(--sm-bg-canvas);
  overflow: hidden;
}

.cap-main[data-dock-stage='floating'] .cap-table-pane {
  grid-column: 2 / -1;
  grid-row: 1 / -1;
  border-right: 0;
  border-bottom: 0;
}

.cap-main.is-vertical {
  grid-template-columns: auto 1fr;
  grid-template-rows: minmax(180px, 1fr) minmax(200px, 1fr);
}

.cap-main.is-vertical .cap-tree-slot {
  grid-row: 1 / 3;
}

.cap-tree-slot {
  width: 204px;
  min-width: 0;
  min-height: 0;
  height: 100%;
  overflow: hidden;
}

.cap-tree-slot-inner {
  width: 204px;
  height: 100%;
  min-height: 0;
  display: flex;
  opacity: 1;
  transform: none;
}

.cap-tree-slot.is-animating {
  transition: width 240ms var(--sm-ease-drawer, cubic-bezier(0.32, 0.72, 0, 1));
}

.cap-tree-slot.is-animating .cap-tree-slot-inner {
  transition:
    transform 240ms var(--sm-ease-drawer, cubic-bezier(0.32, 0.72, 0, 1)),
    opacity 200ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.cap-tree-slot.is-collapsed {
  width: 0;
  pointer-events: none;
}

.cap-tree-slot.is-collapsed .cap-tree-slot-inner {
  opacity: 0;
  transform: translateX(-14px);
}

.cap-tree-slot.is-collapsed.is-animating {
  transition-duration: 200ms;
}

.cap-tree-slot.is-collapsed.is-animating .cap-tree-slot-inner {
  transition:
    transform 200ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    opacity 150ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.cap-tree-slot.is-collapsed:not(.is-animating) {
  visibility: hidden;
}

.cap-tree {
  width: 204px;
  height: 100%;
  min-height: 0;
  border-right: 1px solid var(--sm-border);
  background: var(--sm-bg-surface);
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px;
  overflow-y: auto;
  scrollbar-gutter: stable;
  -webkit-user-select: none;
  user-select: none;
}

@media (prefers-reduced-motion: reduce) {
  .cap-tree-slot,
  .cap-tree-slot.is-animating,
  .cap-tree-slot.is-collapsed.is-animating {
    transition: none !important;
  }

  .cap-tree-slot-inner,
  .cap-tree-slot.is-animating .cap-tree-slot-inner,
  .cap-tree-slot.is-collapsed.is-animating .cap-tree-slot-inner,
  .cap-split-icon-swap__layer,
  .cap-insp-stage-enter-active,
  .cap-insp-stage-leave-active {
    transform: none !important;
    transition: opacity 120ms ease !important;
  }
}

.tree-segmented {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 2px;
  padding: 2px;
  border-radius: var(--sm-radius-sm);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-subtle);
  flex-shrink: 0;
}

.tree-seg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 22px;
  padding: 0 4px;
  border: 0;
  border-radius: var(--sm-radius-sm);
  background: transparent;
  color: var(--sm-text-secondary);
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}

.tree-seg-btn:hover {
  color: var(--sm-text-primary);
}

.tree-seg-btn.is-active {
  background: var(--sm-bg-surface);
  color: var(--sm-text-primary);
  font-weight: 600;
}

.tree-seg-count {
  font-size: 10.5px;
  color: var(--sm-text-muted);
}

.tree-seg-dot {
  width: 5px;
  height: 5px;
  border-radius: var(--sm-radius-pill);
  background: var(--sm-primary);
  flex-shrink: 0;
}

.tree-bookmarks {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-bottom: 4px;
  border-bottom: 1px solid var(--sm-border-subtle);
  flex-shrink: 0;
}

.tree-section-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 4px;
  border: 0;
  background: transparent;
  color: var(--sm-text-muted);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}

.tree-section-toggle:hover {
  color: var(--sm-text-primary);
}

.tree-bookmark-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.tree-node--interactive,
.tree-bookmark-row {
  cursor: pointer;
}

.tree-app-group {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.tree-app-group--muted .tree-app-node {
  color: var(--sm-text-muted);
}

.tree-app-node.is-ancestor-active {
  background: transparent;
  border-color: transparent;
  color: var(--sm-text-primary);
  font-weight: 500;
}

.tree-app-node.is-ancestor-active .tree-app-icon,
.tree-app-node.is-ancestor-active .tree-count {
  color: var(--sm-primary);
}

.tree-app-icon {
  flex-shrink: 0;
  color: var(--sm-text-secondary);
}

.tree-expand-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  padding: 0;
  border: 0;
  border-radius: var(--sm-radius-sm);
  background: transparent;
  color: var(--sm-text-muted);
  flex-shrink: 0;
  cursor: pointer;
}

.tree-expand-btn:hover {
  background: var(--sm-bg-subtle);
  color: var(--sm-text-primary);
}

.tree-pin-action {
  position: absolute;
  right: 0;
  top: 50%;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  padding: 0;
  border: 0;
  border-radius: var(--sm-radius-sm);
  background: transparent;
  color: var(--sm-text-muted);
  opacity: 0;
  pointer-events: none;
  cursor: pointer;
  transition:
    opacity 0.12s ease,
    background-color 0.12s ease,
    color 0.12s ease;
}

.tree-pin-action:hover {
  background: var(--sm-primary-soft);
  color: var(--sm-text-primary);
}

.tree-node:hover .tree-badges--action .tree-count,
.tree-badges--action:has(.tree-pin-action:focus-visible) .tree-count {
  opacity: 0;
  visibility: hidden;
}

.tree-node:hover .tree-badges--action .tree-pin-action,
.tree-badges--action .tree-pin-action:focus-visible {
  opacity: 1;
  pointer-events: auto;
}

.tree-pin-action.is-pinned,
.tree-pin-action.is-pinned:hover {
  color: var(--sm-primary);
}

.tree-app-children {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding-left: 16px;
}

.tree-child-node {
  padding-top: 2px;
  padding-bottom: 2px;
  font-size: 11.5px;
}

.tree-group-divider {
  height: 1px;
  margin: 4px 2px;
  background: var(--sm-border-subtle);
  flex-shrink: 0;
}

.col-app {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  overflow: hidden;
}

.cap-row .col-app {
  color: var(--sm-text-secondary);
}

.col-app-icon {
  flex-shrink: 0;
  color: var(--sm-text-muted);
}

.col-app-label {
  flex: 1 1 auto;
  min-width: 0;
}

.tree-head {
  font-size: 11px;
  font-weight: 600;
  color: var(--sm-text-muted);
  text-transform: uppercase;
}

.tree-search {
  height: 26px;
  margin-bottom: 4px;
}

.tree-node {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-shrink: 0;
  padding: 3px 5px;
  border: 1px solid transparent;
  border-radius: var(--sm-radius-sm);
  background: transparent;
  color: var(--sm-text-regular);
  font-size: 12px;
  text-align: left;
  -webkit-user-select: none;
  user-select: none;
}

.tree-node:hover {
  background: var(--sm-bg-subtle);
}

.tree-node.is-mark-red { background: var(--sm-mark-red-bg); }
.tree-node.is-mark-red:hover { background: var(--sm-mark-red-bg-hover); }
.tree-node.is-mark-amber { background: var(--sm-mark-amber-bg); }
.tree-node.is-mark-amber:hover { background: var(--sm-mark-amber-bg-hover); }
.tree-node.is-mark-green { background: var(--sm-mark-green-bg); }
.tree-node.is-mark-green:hover { background: var(--sm-mark-green-bg-hover); }
.tree-node.is-mark-cyan { background: var(--sm-mark-cyan-bg); }
.tree-node.is-mark-cyan:hover { background: var(--sm-mark-cyan-bg-hover); }
.tree-node.is-mark-blue { background: var(--sm-mark-blue-bg); }
.tree-node.is-mark-blue:hover { background: var(--sm-mark-blue-bg-hover); }
.tree-node.is-mark-purple { background: var(--sm-mark-purple-bg); }
.tree-node.is-mark-purple:hover { background: var(--sm-mark-purple-bg-hover); }

.tree-node.is-active,
.tree-node.is-active:hover {
  position: relative;
  z-index: 1;
  background: var(--sm-row-selected-bg);
  color: var(--sm-text-primary);
  font-weight: 600;
  border-color: var(--sm-row-selected-border);
  border-left: 3px solid var(--sm-primary);
  padding-left: 3px;
}

.tree-node.is-active.is-sel-cont-bottom,
.tree-node.is-active.is-sel-cont-bottom:hover {
  border-bottom-width: 0;
  border-bottom-left-radius: 0;
  border-bottom-right-radius: 0;
  padding-bottom: 6px;
  margin-bottom: -2px;
}

.tree-node.is-active.is-sel-cont-top,
.tree-node.is-active.is-sel-cont-top:hover {
  border-top-width: 0;
  border-top-left-radius: 0;
  border-top-right-radius: 0;
  padding-top: 6px;
  margin-top: -2px;
}

.tree-node.is-active .tree-count {
  color: var(--sm-primary);
  font-weight: 600;
}

.tree-node.is-active .tree-app-icon,
.tree-node.is-active .tree-expand-btn {
  color: var(--sm-primary);
}

.tree-node.is-active .tree-expand-btn:hover {
  background: var(--sm-primary-soft);
  color: var(--sm-text-primary);
}

.tree-app-group--muted .tree-app-node.is-active,
.tree-app-group--muted .tree-app-node.is-active:hover {
  color: var(--sm-text-primary);
}

.tree-node.is-active .mark-dot {
  width: 8px;
  height: 8px;
  box-shadow: 0 0 0 1.5px var(--sm-row-selected-halo);
}

.tree-host {
  min-width: 0;
  flex: 1 1 auto;
}

.tree-badges {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  flex-shrink: 0;
}

.tree-badges--action {
  position: relative;
  min-width: 16px;
}

.tree-count {
  font-size: 11px;
  color: var(--sm-text-muted);
}

.tree-empty {
  padding: 12px 4px;
  font-size: 11.5px;
  color: var(--sm-text-muted);
  text-align: center;
}

.cap-table-pane {
  --cap-table-min-width: 844px;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  border-right: 1px solid var(--sm-border);
  background: var(--sm-bg-surface);
  -webkit-user-select: none;
  user-select: none;
}

.cap-main.is-vertical .cap-table-pane {
  border-right: 0;
  border-bottom: 1px solid var(--sm-border);
}

.cap-table-head,
.cap-row {
  display: grid;
  grid-template-columns: 40px 24px 54px 54px 96px minmax(112px, 0.85fr) minmax(128px, 1.2fr) 76px 58px 62px 64px;
  align-items: center;
  gap: 6px;
  padding: 0 8px;
  width: 100%;
  min-width: var(--cap-table-min-width);
  box-sizing: border-box;
  -webkit-user-select: none;
  user-select: none;
}

.cap-table-head {
  position: sticky;
  top: 0;
  z-index: 2;
  height: 26px;
  border-bottom: 1px solid var(--sm-border);
  background: var(--sm-bg-canvas);
  color: var(--sm-text-muted);
  font-size: 11px;
  font-weight: 600;
  flex-shrink: 0;
}

.cap-table-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  scrollbar-gutter: stable;
}

.virtual-spacer {
  position: relative;
  width: 100%;
  min-width: var(--cap-table-min-width);
}

.virtual-slice {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
}

.truncate {
  display: block;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cap-row {
  font-size: 12px;
  border-bottom: 0;
  box-shadow: inset 0 -1px 0 var(--sm-border-subtle);
  cursor: pointer;
}

.cap-row:hover {
  background: var(--sm-bg-subtle);
}

.cap-row.is-mark-red {
  background: var(--sm-mark-red-bg);
  box-shadow: inset 3px 0 0 var(--sm-mark-red-dot), inset 0 -1px 0 var(--sm-border-subtle);
}
.cap-row.is-mark-red:not(.is-selected):not(.is-held):hover { background: var(--sm-mark-red-bg-hover); }

.cap-row.is-mark-amber {
  background: var(--sm-mark-amber-bg);
  box-shadow: inset 3px 0 0 var(--sm-mark-amber-dot), inset 0 -1px 0 var(--sm-border-subtle);
}
.cap-row.is-mark-amber:not(.is-selected):not(.is-held):hover { background: var(--sm-mark-amber-bg-hover); }

.cap-row.is-mark-green {
  background: var(--sm-mark-green-bg);
  box-shadow: inset 3px 0 0 var(--sm-mark-green-dot), inset 0 -1px 0 var(--sm-border-subtle);
}
.cap-row.is-mark-green:not(.is-selected):not(.is-held):hover { background: var(--sm-mark-green-bg-hover); }

.cap-row.is-mark-cyan {
  background: var(--sm-mark-cyan-bg);
  box-shadow: inset 3px 0 0 var(--sm-mark-cyan-dot), inset 0 -1px 0 var(--sm-border-subtle);
}
.cap-row.is-mark-cyan:not(.is-selected):not(.is-held):hover { background: var(--sm-mark-cyan-bg-hover); }

.cap-row.is-mark-blue {
  background: var(--sm-mark-blue-bg);
  box-shadow: inset 3px 0 0 var(--sm-mark-blue-dot), inset 0 -1px 0 var(--sm-border-subtle);
}
.cap-row.is-mark-blue:not(.is-selected):not(.is-held):hover { background: var(--sm-mark-blue-bg-hover); }

.cap-row.is-mark-purple {
  background: var(--sm-mark-purple-bg);
  box-shadow: inset 3px 0 0 var(--sm-mark-purple-dot), inset 0 -1px 0 var(--sm-border-subtle);
}
.cap-row.is-mark-purple:not(.is-selected):not(.is-held):hover { background: var(--sm-mark-purple-bg-hover); }

.cap-row.is-selected,
.cap-row.is-selected:hover {
  --_sel-accent: var(--sm-primary);
  position: relative;
  z-index: 1;
  background: var(--sm-row-selected-bg);
  color: var(--sm-text-primary);
  box-shadow:
    inset 4px 0 0 var(--_sel-accent),
    inset -1px 0 0 var(--sm-row-selected-border),
    inset 0 1px 0 var(--sm-row-selected-border),
    inset 0 -1px 0 var(--sm-row-selected-border);
}

.cap-row.is-selected.is-sel-cont-bottom:not(.is-sel-cont-top),
.cap-row.is-selected.is-sel-cont-bottom:not(.is-sel-cont-top):hover {
  box-shadow:
    inset 4px 0 0 var(--_sel-accent),
    inset -1px 0 0 var(--sm-row-selected-border),
    inset 0 1px 0 var(--sm-row-selected-border);
}

.cap-row.is-selected.is-sel-cont-top.is-sel-cont-bottom,
.cap-row.is-selected.is-sel-cont-top.is-sel-cont-bottom:hover {
  box-shadow:
    inset 4px 0 0 var(--_sel-accent),
    inset -1px 0 0 var(--sm-row-selected-border);
}

.cap-row.is-selected.is-sel-cont-top:not(.is-sel-cont-bottom),
.cap-row.is-selected.is-sel-cont-top:not(.is-sel-cont-bottom):hover {
  box-shadow:
    inset 4px 0 0 var(--_sel-accent),
    inset -1px 0 0 var(--sm-row-selected-border),
    inset 0 -1px 0 var(--sm-row-selected-border);
}

.cap-row.is-selected .col-idx {
  color: var(--sm-primary);
  font-weight: 700;
}

.cap-row.is-selected .col-host,
.cap-row.is-selected .col-path {
  color: var(--sm-text-primary);
  font-weight: 600;
}

.cap-row.is-selected .col-app,
.cap-row.is-selected .col-type,
.cap-row.is-selected .col-size,
.cap-row.is-selected .col-time,
.cap-row.is-selected .col-start {
  color: var(--sm-text-regular);
}

.cap-row.is-selected .row-mark-dot {
  width: 8px;
  height: 8px;
  box-shadow: 0 0 0 1.5px var(--sm-row-selected-halo);
}

.cap-row.is-tls-failed {
  box-shadow: inset 2px 0 0 var(--sm-danger-dot), inset 0 -1px 0 var(--sm-border-subtle);
}

.cap-row.is-tls-failed.is-selected,
.cap-row.is-tls-failed.is-selected:hover {
  --_sel-accent: var(--sm-danger-dot);
}

.cap-row.is-held {
  background: var(--sm-bg-surface);
  box-shadow: inset 2px 0 0 var(--sm-warning-dot), inset 0 -1px 0 var(--sm-border-subtle);
}

.cap-row.is-held.is-selected,
.cap-row.is-held.is-selected:hover {
  position: relative;
  z-index: 1;
  background: var(--sm-warning-soft);
  box-shadow:
    inset 4px 0 0 var(--sm-warning-dot),
    inset -1px 0 0 var(--sm-warning-border),
    inset 0 1px 0 var(--sm-warning-border),
    inset 0 -1px 0 var(--sm-warning-border);
}

.color-filter-popover {
  min-width: 196px;
}

.color-trigger-dots {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.color-mini-dot {
  width: 7px;
  height: 7px;
  border-radius: var(--sm-radius-pill);
  flex-shrink: 0;
}

.color-popover-swatches {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 2px 2px 4px;
}

.color-filter-dot {
  width: 18px;
  height: 18px;
  padding: 0;
  border-radius: var(--sm-radius-pill);
  border: 1px solid transparent;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: transform 0.12s var(--sm-ease-out), box-shadow 0.12s var(--sm-ease-out);
}

.color-filter-dot:hover {
  transform: scale(1.1);
}

.color-filter-dot.is-active {
  box-shadow: 0 0 0 1.5px var(--sm-bg-elevated), 0 0 0 3px var(--sm-text-primary);
}

.color-popover-item {
  justify-content: space-between;
}

.color-popover-item.is-selected {
  background: var(--sm-bg-subtle);
  color: var(--sm-text-primary);
  font-weight: 600;
}

.color-popover-item-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.color-popover-check {
  color: var(--sm-primary);
  flex-shrink: 0;
}

.color-clear-count {
  min-width: 14px;
  height: 14px;
  padding: 0 4px;
  border-radius: var(--sm-radius-pill);
  background: var(--sm-bg-subtle);
  color: var(--sm-text-secondary);
  font-size: 10px;
  line-height: 14px;
  text-align: center;
}

.menu-item--danger:hover:not(:disabled) .color-clear-count {
  background: var(--sm-danger-border);
  color: var(--sm-danger);
}

.mark-dot,
.row-mark-dot {
  width: 7px;
  height: 7px;
  border-radius: var(--sm-radius-pill);
  flex-shrink: 0;
}

.row-mark-dot {
  display: inline-block;
  margin-right: 4px;
  vertical-align: middle;
}

.mark-dot--red, .swatch--red { background: var(--sm-mark-red-dot); }
.mark-dot--amber, .swatch--amber { background: var(--sm-mark-amber-dot); }
.mark-dot--green, .swatch--green { background: var(--sm-mark-green-dot); }
.mark-dot--cyan, .swatch--cyan { background: var(--sm-mark-cyan-dot); }
.mark-dot--blue, .swatch--blue { background: var(--sm-mark-blue-dot); }
.mark-dot--purple, .swatch--purple { background: var(--sm-mark-purple-dot); }

.swatch-check {
  color: var(--sm-on-primary);
}

.swatch--amber .swatch-check {
  color: var(--sm-mark-amber-check);
}

.menu-color-section {
  padding: 4px 8px 6px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.menu-color-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.menu-color-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--sm-text-muted);
}

.menu-color-hint {
  font-size: 10px;
  color: var(--sm-text-muted);
}

.menu-color-swatches {
  display: flex;
  align-items: center;
  gap: 6px;
}

.color-swatch-btn {
  width: 18px;
  height: 18px;
  padding: 0;
  border-radius: var(--sm-radius-pill);
  border: 1px solid transparent;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: transform 0.12s var(--sm-ease-out), box-shadow 0.12s var(--sm-ease-out);
}

.color-swatch-btn:hover {
  transform: scale(1.12);
}

.color-swatch-btn.is-active {
  box-shadow: 0 0 0 2px var(--sm-bg-elevated), 0 0 0 3.5px var(--sm-text-primary);
}

.color-swatch-btn.is-inherited {
  outline: 1.5px dashed var(--sm-text-secondary);
  outline-offset: 2px;
}

.color-clear-btn {
  width: 18px;
  height: 18px;
  padding: 0;
  margin-left: auto;
  border-radius: var(--sm-radius-pill);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-surface);
  color: var(--sm-text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.color-clear-btn:hover:not(:disabled) {
  background: var(--sm-bg-subtle);
  color: var(--sm-text-primary);
}

.col-idx,
.col-size,
.col-time,
.col-start {
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.col-sec,
.col-method,
.col-code {
  text-align: center;
}

.tls-ok { color: var(--sm-success); }
.tls-muted { color: var(--sm-text-muted); }
.tls-err { color: var(--sm-danger); }
.tls-http { color: var(--sm-text-secondary); }

.method-chip {
  display: inline-block;
  padding: 1px 5px;
  border-radius: var(--sm-radius-sm);
  font-size: 10.5px;
  font-weight: 600;
  white-space: nowrap;
}

.m--get { color: var(--sm-method-get-fg); background: var(--sm-method-get-bg); }
.m--post { color: var(--sm-method-post-fg); background: var(--sm-method-post-bg); }
.m--put { color: var(--sm-method-put-fg); background: var(--sm-method-put-bg); }
.m--delete { color: var(--sm-method-delete-fg); background: var(--sm-method-delete-bg); }
.m--patch { color: var(--sm-method-patch-fg); background: var(--sm-method-patch-bg); }
.m--other { color: var(--sm-method-other-fg); background: var(--sm-method-other-bg); }

.code-chip {
  display: inline-block;
  padding: 1px 5px;
  border-radius: var(--sm-radius-sm);
  font-size: 10.5px;
  font-weight: 600;
  white-space: nowrap;
  line-height: 1.3;
}

.code--2xx { color: var(--sm-success); background: var(--sm-success-soft); }
.code--3xx { color: var(--sm-primary); background: var(--sm-primary-soft); }
.code--4xx { color: var(--sm-warning); background: var(--sm-warning-soft); }
.code--5xx, .code--err { color: var(--sm-danger); background: var(--sm-danger-soft); }
.code--hold {
  color: var(--sm-warning);
  background: var(--sm-warning-soft);
  border: 1px solid var(--sm-warning-border);
}

.inline-tag {
  margin-left: 4px;
  padding: 0 4px;
  border-radius: var(--sm-radius-sm);
  background: var(--sm-primary-soft);
  color: var(--sm-primary);
  font-size: 10px;
}

.bypass-inline-btn {
  padding: 1px 6px;
  border-radius: var(--sm-radius-sm);
  border: 1px solid var(--sm-danger-border);
  background: var(--sm-danger-soft);
  color: var(--sm-danger);
  font-size: 10.5px;
}

.insp-upstream-hint {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border-radius: var(--sm-radius-sm);
  border: 1px solid var(--sm-danger-border);
  background: var(--sm-danger-soft);
  color: var(--sm-danger);
  font-size: 12px;
}

.insp-upstream-hint-head {
  display: flex;
  align-items: center;
  gap: 6px;
}

.insp-upstream-hint-desc {
  margin: 0;
  color: var(--sm-text-primary);
  font-size: 11.5px;
  line-height: 1.45;
}

.insp-upstream-hint-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.trunc-icon {
  color: var(--sm-warning);
  margin-right: 2px;
}

.table-empty,
.insp-empty,
.insp-placeholder {
  padding: 24px 14px;
  text-align: center;
  font-size: 12px;
  color: var(--sm-text-muted);
}

.insp-placeholder--stacked {
  display: none;
}

.cap-inspector {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--sm-bg-surface);
  overflow: hidden;
  transform-origin: 100% 100%;
}

.cap-inspector.is-dock-animating {
  position: absolute;
  right: 0;
  bottom: 0;
  z-index: 6;
  border-left: 1px solid var(--sm-border-strong);
  border-top: 1px solid var(--sm-border-strong);
  box-shadow: var(--sm-shadow-modal);
}

.cap-inspector-detail {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.cap-inspector-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  height: 26px;
  padding: 0 6px 0 10px;
  border-bottom: 1px solid var(--sm-border);
  background: var(--sm-bg-canvas);
  color: var(--sm-text-muted);
  font-size: 11px;
  font-weight: 600;
  flex-shrink: 0;
  box-sizing: border-box;
  -webkit-user-select: none;
  user-select: none;
}

.cap-inspector-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cap-inspector-head-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.cap-head-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 20px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--sm-radius-sm);
  background: transparent;
  color: var(--sm-text-secondary);
  cursor: pointer;
  flex-shrink: 0;
  transition:
    background 150ms var(--sm-ease-out),
    border-color 150ms var(--sm-ease-out),
    color 150ms var(--sm-ease-out);
}

.cap-head-icon-btn:hover:not(:disabled) {
  background: var(--sm-bg-subtle);
  border-color: var(--sm-border);
  color: var(--sm-text-primary);
}

.cap-head-icon-btn:focus-visible {
  outline: none;
  border-color: var(--sm-primary);
  box-shadow: 0 0 0 2px var(--sm-primary-soft);
}

.cap-head-sep {
  width: 1px;
  height: 12px;
  margin: 0 2px;
  background: var(--sm-border);
  flex-shrink: 0;
}

.cap-split-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 20px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--sm-radius-sm);
  background: transparent;
  color: var(--sm-text-secondary);
  cursor: pointer;
  flex-shrink: 0;
  transition:
    background 150ms var(--sm-ease-out),
    border-color 150ms var(--sm-ease-out),
    color 150ms var(--sm-ease-out);
}

.cap-split-btn:hover:not(:disabled) {
  background: var(--sm-bg-subtle);
  border-color: var(--sm-border);
  color: var(--sm-text-primary);
}

.cap-split-btn:focus-visible {
  outline: none;
  border-color: var(--sm-primary);
  box-shadow: 0 0 0 2px var(--sm-primary-soft);
}

.cap-split-icon-swap {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
}

.cap-split-icon-swap__layer {
  position: absolute;
  inset: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  opacity: 0;
  transition:
    transform 360ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    opacity 260ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.cap-split-icon-swap__layer--rows {
  transform: rotate(-90deg) scale(0.6);
}

.cap-split-icon-swap__layer--cols {
  transform: rotate(90deg) scale(0.6);
}

.cap-split-icon-swap__layer.is-visible {
  opacity: 1;
  transform: rotate(0deg) scale(1);
}

.cap-insp-stage-enter-active {
  transition:
    opacity 180ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform 180ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.cap-insp-stage-leave-active {
  transition:
    opacity 110ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform 110ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.cap-insp-stage-enter-from {
  opacity: 0;
  transform: translateY(6px);
}

.cap-insp-stage-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}

.insp-actions {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--sm-border);
  background: var(--sm-bg-canvas);
  flex-shrink: 0;
}

.insp-actions > .sm-btn,
.insp-actions > .popover-anchor {
  flex-shrink: 0;
  white-space: nowrap;
}

.insp-actions-more {
  margin-left: auto;
}

.insp-more-btn {
  padding: 0 6px;
}

.insp-bp-badge {
  min-width: 15px;
  height: 15px;
  padding: 0 4px;
  border-radius: var(--sm-radius-pill);
  background: var(--sm-warning-soft);
  color: var(--sm-warning);
  font-size: 10px;
  line-height: 15px;
  text-align: center;
  font-weight: 600;
}

.cap-popover--menu {
  min-width: 192px;
  padding: 6px;
  gap: 2px;
}

.insp-menu-group-label {
  padding: 3px 8px 2px;
  font-size: 10px;
  font-weight: 600;
  color: var(--sm-text-muted);
  -webkit-user-select: none;
  user-select: none;
}

.insp-menu-check-item {
  justify-content: flex-start;
  white-space: nowrap;
}

.insp-menu-check-item.is-checked {
  color: var(--sm-text-primary);
  font-weight: 600;
}

.insp-menu-check-icon {
  margin-left: auto;
  color: var(--sm-warning);
  flex-shrink: 0;
}

.insp-tabs,
.sub-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 0 10px;
  border-bottom: 1px solid var(--sm-border);
  flex-shrink: 0;
}

.insp-tab,
.sub-tab {
  padding: 6px 10px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--sm-text-secondary);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  transition:
    color 150ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    border-color 150ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    background-color 150ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.insp-tab.is-active,
.sub-tab.is-active {
  color: var(--sm-primary);
  border-bottom-color: var(--sm-primary);
}

.insp-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.meta-grid,
.kv-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.meta-row,
.kv-row {
  display: grid;
  grid-template-columns: 110px 1fr;
  gap: 8px;
  padding: 3px 6px;
  border-radius: var(--sm-radius-sm);
  font-size: 12px;
}

.kv-row:nth-child(odd) {
  background: var(--sm-bg-subtle);
}

.meta-k,
.kv-k {
  color: var(--sm-text-secondary);
  word-break: break-word;
}

.meta-v,
.kv-v {
  color: var(--sm-text-primary);
  word-break: break-all;
}

.meta-err {
  color: var(--sm-danger);
}

.break-all {
  word-break: break-all;
}

.timing-card {
  padding: 10px;
  border-radius: var(--sm-radius-md);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-canvas);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.timing-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-text-primary);
}

.timing-bar {
  display: flex;
  height: 10px;
  width: 100%;
  border-radius: var(--sm-radius-pill);
  overflow: hidden;
  background: var(--sm-bg-subtle);
}

.timing-seg {
  display: block;
  height: 100%;
  min-width: 0;
}

.seg-dns { background: var(--sm-text-muted); }
.seg-tcp { background: var(--sm-warning-dot); }
.seg-tls { background: var(--sm-method-patch-fg); }
.seg-ttfb { background: var(--sm-primary); }
.seg-download { background: var(--sm-success-dot); }
.seg-overhead { background: var(--sm-timing-overhead); }

.timing-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 12px;
  font-size: 11px;
  color: var(--sm-text-secondary);
}

.timing-leg-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.leg-dot {
  width: 8px;
  height: 8px;
  border-radius: var(--sm-radius-pill);
}

.payload-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.payload-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
}

.copy-btn {
  margin-left: auto;
}

.code-pre {
  margin: 0;
  padding: 10px;
  border-radius: var(--sm-radius-md);
  border: 1px solid var(--sm-code-border);
  background: var(--sm-code-bg);
  color: var(--sm-code-text);
  font-size: 12px;
  line-height: 1.5;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
}

.img-preview {
  max-width: 100%;
  max-height: 360px;
  object-fit: contain;
  border-radius: var(--sm-radius-md);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-canvas);
}

.diff-head {
  font-size: 11.5px;
  color: var(--sm-text-secondary);
}

.diff-lines {
  border: 1px solid var(--sm-code-border);
  border-radius: var(--sm-radius-md);
  background: var(--sm-code-bg);
  overflow: auto;
  font-size: 11.5px;
}

.diff-line {
  display: grid;
  grid-template-columns: 36px 36px 16px 1fr;
  gap: 4px;
  padding: 1px 6px;
}

.diff--added { background: var(--sm-success-soft); color: var(--sm-success); }
.diff--removed { background: var(--sm-danger-soft); color: var(--sm-danger); }
.diff-ln { text-align: right; color: var(--sm-code-line-no); }
.diff-txt { white-space: pre-wrap; word-break: break-all; }

.cap-context-menu {
  position: fixed;
  z-index: calc(var(--sm-z-menubar) + 5);
  min-width: 200px;
  max-width: calc(100vw - 16px);
  max-height: calc(100vh - 16px);
  overflow-x: hidden;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  padding: 5px;
  border-radius: var(--sm-radius-lg);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-elevated);
  box-shadow: var(--sm-shadow-popover);
}

.cap-context-menu > * {
  flex-shrink: 0;
}

.cap-context-menu .menu-item {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.need-ws-card {
  width: min(440px, 92vw);
}

.need-ws-body {
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.need-ws-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.cap-toast {
  position: fixed;
  right: 16px;
  bottom: 36px;
  z-index: var(--sm-z-toast);
  padding: 7px 12px;
  border-radius: var(--sm-radius-md);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-elevated);
  box-shadow: var(--sm-shadow-popover);
  font-size: 12px;
  color: var(--sm-text-primary);
}

.toast--success { border-color: var(--sm-success-border); color: var(--sm-success); }
.toast--warning { border-color: var(--sm-warning-border); color: var(--sm-warning); }
.toast--danger { border-color: var(--sm-danger-border); color: var(--sm-danger); }

.inline-tag--rule {
  border-color: var(--sm-primary);
  color: var(--sm-primary);
  background: var(--sm-primary-soft);
}

.hidden-host-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 2px 6px;
  font-size: 11px;
}

.ws-frames-list {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--sm-border);
  border-radius: var(--sm-radius-md);
  overflow: hidden;
  font-size: 11px;
}

.ws-frame-head,
.ws-frame-row {
  display: grid;
  grid-template-columns: 40px 56px 64px 56px 64px minmax(100px, 1fr);
  gap: 8px;
  align-items: center;
  padding: 5px 8px;
  border-bottom: 1px solid var(--sm-border);
}

.ws-frame-head {
  background: var(--sm-bg-subtle);
  font-weight: 600;
  color: var(--sm-text-secondary);
}

.ws-frame-row:last-child {
  border-bottom: 0;
}

.ws-dir-send {
  color: var(--sm-primary);
  font-weight: 600;
}

.ws-dir-recv {
  color: var(--sm-success);
  font-weight: 600;
}

.ws-payload {
  min-width: 0;
  color: var(--sm-text-primary);
}

.scope-select {
  width: 118px;
  height: 24px;
  color: var(--sm-text-secondary);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1;
  flex-shrink: 0;
}

.scope-select:hover:not(:disabled),
.scope-select.is-open {
  color: var(--sm-text-primary);
}

.cap-chip.is-warn.pending-focus-chip {
  border-color: var(--sm-warning-border);
  background: var(--sm-warning-soft);
  color: var(--sm-warning);
  font-weight: 600;
}

.cap-chip.is-warn.pending-focus-chip:hover:not(:disabled) {
  border-color: var(--sm-warning-dot);
  background: var(--sm-warning-soft);
  color: var(--sm-warning);
}

.cap-row--pending {
  background: var(--sm-bg-surface);
  border-bottom: 1px solid var(--sm-border-subtle);
  box-shadow: inset 2px 0 0 var(--sm-warning-dot);
  color: var(--sm-text-primary);
  cursor: pointer;
}

.cap-row--pending:hover {
  background: var(--sm-bg-subtle);
}

.cap-row--pending.is-selected,
.cap-row--pending.is-selected:hover {
  position: relative;
  z-index: 1;
  background: var(--sm-warning-soft);
  box-shadow:
    inset 4px 0 0 var(--sm-warning-dot),
    inset -1px 0 0 var(--sm-warning-border),
    inset 0 1px 0 var(--sm-warning-border),
    inset 0 -1px 0 var(--sm-warning-border);
}

.pending-row-icon {
  color: var(--sm-warning-dot);
}

.pending-row-timer {
  color: var(--sm-warning);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}

.inline-tag--bp {
  margin-left: 4px;
  padding: 0 4px;
  border-radius: var(--sm-radius-sm);
  border: 1px solid var(--sm-warning-border);
  background: var(--sm-warning-soft);
  color: var(--sm-warning);
  font-size: 10px;
}

.is-bp-active {
  border-color: var(--sm-border-strong);
  background: var(--sm-bg-subtle);
  color: var(--sm-text-primary);
  font-weight: 600;
}

.is-bp-active > svg:not(.cap-chevron) {
  color: var(--sm-warning-dot);
}

@container capture-shell (max-width: 880px) {
  .cap-main,
  .cap-main.is-tree-hidden,
  .cap-main.is-vertical,
  .cap-main.is-vertical.is-tree-hidden {
    grid-template-columns: 1fr;
    grid-template-rows: minmax(180px, 1fr) minmax(200px, 1fr);
  }
  .cap-tree-slot,
  .cap-tree {
    display: none;
  }
  .cap-table-pane {
    --cap-table-min-width: 500px;
    border-right: 0;
    border-bottom: 1px solid var(--sm-border);
  }
  .cap-table-head,
  .cap-row {
    grid-template-columns: 44px 24px 54px 54px minmax(100px, 1fr) minmax(110px, 1fr) 62px;
  }
  .col-app,
  .col-type,
  .col-size,
  .col-start {
    display: none;
  }
  .insp-placeholder--horizontal {
    display: none;
  }
  .insp-placeholder--stacked {
    display: block;
  }
}

@container capture-shell (min-width: 881px) and (max-width: 1199px) {
  .col-app,
  .col-start {
    display: none;
  }
  .cap-table-pane {
    --cap-table-min-width: 652px;
  }
  .cap-table-head,
  .cap-row {
    grid-template-columns: 40px 24px 54px 54px minmax(100px, 0.8fr) minmax(120px, 1.2fr) 76px 58px 62px;
  }
}
</style>

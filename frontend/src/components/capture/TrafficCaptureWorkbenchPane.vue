<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowDownToLine,
  ArrowUpRight,
  Columns2,
  Copy,
  Database,
  ExternalLink,
  FileJson,
  Filter,
  Globe,
  Link2,
  Lock,
  Pause,
  PauseCircle,
  Play,
  Radar,
  Repeat,
  RotateCcw,
  Rows2,
  Scissors,
  Send,
  Settings,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  ShieldQuestion,
  Shuffle,
  Smartphone,
  Square,
  Terminal,
  Trash2,
  Upload,
  Zap,
} from 'lucide-vue-next'
import CaptureBreakpointPanel from './CaptureBreakpointPanel.vue'
import CaptureBreakpointRulesModal from './CaptureBreakpointRulesModal.vue'
import CaptureCertGuideModal from './CaptureCertGuideModal.vue'
import CaptureMobileQrModal from './CaptureMobileQrModal.vue'
import CaptureRewriteRulesModal from './CaptureRewriteRulesModal.vue'
import SmSelect from '../common/SmSelect.vue'
import { hostClient } from '../../services/hostClient.ts'
import { useCaptureStore } from '../../stores/capture.ts'
import { useRequestsStore } from '../../stores/requests.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type {
  BreakpointScope,
  CaptureEntrySummary,
  ExampleStub,
  PendingIntercept,
  ProtocolKind,
  ThrottleProfile,
} from '../../types/host.ts'
import { openCaptureEntryInApiCaller } from '../../utils/apiCallerLaunch.ts'
import {
  computeApiKey,
  createDefaultApiSpec,
  createDefaultExampleStub,
} from '../../utils/apiDraft.ts'
import {
  buildCaptureCurl,
  buildCaptureFullUrl,
  computeCaptureBodyDiff,
  computeVirtualWindow,
  findEndpointBreakpointRule,
  formatBytesCompact,
  formatHexDump,
  parsePendingUrlParts,
  redactCaptureHeaders,
} from '../../utils/captureHelpers.ts'
import { formatDurationMs } from '../../utils/durationFormat.ts'
import { formatHostError } from '../../utils/hostError.ts'
import { prettyJsonLossless } from '../../utils/jsonPretty.ts'
import { httpMethodTone, type SmSelectOption } from '../../utils/selectMenu.ts'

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
const harMenuOpen = ref(false)
const replayMenuOpen = ref(false)
const hiddenHostsMenuOpen = ref(false)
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
  x: number
  y: number
  kind: 'row' | 'blank' | 'host'
  entry?: CaptureEntrySummary
  host?: string
}

const contextMenu = ref<ContextMenuState | null>(null)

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
    let newestNew: PendingIntercept | null = null
    for (const item of list) {
      if (!lastSeenInterceptIds.has(item.intercept_id)) {
        newestNew = item
      }
    }
    lastSeenInterceptIds = currentIds
    if (newestNew) {
      capture.activeInterceptId = newestNew.intercept_id
      showingBreakpointView.value = true
    } else if (list.length === 0) {
      showingBreakpointView.value = false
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

const contextMenuEndpointBpRule = computed(() => {
  const entry = contextMenu.value?.entry
  if (!entry) return null
  return findEndpointBreakpointRule(capture.breakpoints, entry)
})

function rowEndpointBpBadge(row: CaptureEntrySummary): string {
  const rule = findEndpointBreakpointRule(capture.breakpoints, row)
  if (!rule || !rule.enabled) return ''
  if (rule.break_request && rule.break_response) return t('capture.table.epBothBadge')
  if (rule.break_request) return t('capture.table.epReqBadge')
  if (rule.break_response) return t('capture.table.epRespBadge')
  return ''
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

const protocolFilterOptions = computed<SmSelectOption[]>(() => [
  { value: '', label: t('capture.filter.allProtocols') },
  { value: 'http', label: 'HTTP' },
  { value: 'https', label: 'HTTPS' },
  { value: 'ws', label: 'WS' },
  { value: 'wss', label: 'WSS' },
])

const typeFilterOptions = computed<SmSelectOption[]>(() => [
  { value: '', label: t('capture.filter.allTypes') },
  { value: 'json', label: 'JSON' },
  { value: 'html', label: 'HTML' },
  { value: 'js', label: 'JS' },
  { value: 'css', label: 'CSS' },
  { value: 'img', label: 'IMG' },
  { value: 'sse', label: 'SSE' },
  { value: 'ws', label: 'WS' },
  { value: 'bin', label: 'BIN' },
])

const statusFilterOptions = computed<SmSelectOption[]>(() => [
  { value: '', label: t('capture.filter.allStatuses') },
  { value: '2xx', label: '2xx', tone: 'success' },
  { value: '3xx', label: '3xx', tone: 'accent' },
  { value: '4xx', label: '4xx', tone: 'warning' },
  { value: '5xx', label: '5xx', tone: 'danger' },
  { value: 'err', label: t('capture.table.errorStatus'), tone: 'danger' },
])

const methodFilterOptions = computed<SmSelectOption[]>(() => [
  { value: '', label: t('capture.filter.allMethods') },
  ...['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'CONNECT'].map((m) => ({
    value: m,
    label: m,
    tone: httpMethodTone(m),
  })),
])

const throttleOptions = computed<SmSelectOption[]>(() => [
  { value: 'off', label: t('capture.toolbar.throttleOff') },
  { value: 'fast4g', label: t('capture.toolbar.throttleFast4g') },
  { value: 'regular3g', label: t('capture.toolbar.throttleRegular3g') },
  { value: 'slow3g', label: t('capture.toolbar.throttleSlow3g') },
  { value: 'high_latency', label: t('capture.toolbar.throttleHighLatency') },
  { value: 'custom', label: t('capture.toolbar.throttleCustom') },
])

const enabledRewriteCount = computed<number>(
  () => capture.rewriteRules.filter((r) => r.enabled).length,
)

const hiddenHosts = computed<string[]>(() => capture.settings.hidden_hosts ?? [])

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

const filteredDomainTree = computed(() => {
  const q = treeFilter.value.trim().toLowerCase()
  if (!q) return capture.domainTree
  return capture.domainTree.filter((node) => node.host.toLowerCase().includes(q))
})

const virtualWin = computed(() =>
  computeVirtualWindow(
    capture.filteredEntries.length,
    scrollTop.value,
    viewportHeight.value,
    ROW_HEIGHT,
    8,
  ),
)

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

const timingSegments = computed(() => {
  const tm = activeDetail.value?.timing
  if (!tm) return []
  const total = Math.max(tm.total_ms, 0.1)
  return [
    { key: 'dns', label: t('capture.inspector.timingDns'), ms: tm.dns_ms, pct: Math.min(100, (tm.dns_ms / total) * 100) },
    { key: 'tcp', label: t('capture.inspector.timingTcp'), ms: tm.tcp_ms, pct: Math.min(100, (tm.tcp_ms / total) * 100) },
    { key: 'tls', label: t('capture.inspector.timingTls'), ms: tm.tls_ms, pct: Math.min(100, (tm.tls_ms / total) * 100) },
    { key: 'ttfb', label: t('capture.inspector.timingTtfb'), ms: tm.ttfb_ms, pct: Math.min(100, (tm.ttfb_ms / total) * 100) },
    { key: 'download', label: t('capture.inspector.timingDownload'), ms: tm.download_ms, pct: Math.min(100, (tm.download_ms / total) * 100) },
  ]
})

const diffLines = computed(() => {
  if (!capture.compareBaseDetail || !activeDetail.value) return []
  return computeCaptureBodyDiff(
    capture.compareBaseDetail.response_body_preview,
    activeDetail.value.response_body_preview,
  )
})

const hasDiffChanges = computed(() => diffLines.value.some((l) => l.kind !== 'same'))

function parseCookiesFromHeaders(headers: Record<string, string>, targetKey: string): Array<[string, string]> {
  const raw = Object.entries(headers).find(([k]) => k.toLowerCase() === targetKey)?.[1]
  if (!raw) return []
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

function updateSingleSelectFilter(key: 'protocols' | 'resourceTypes' | 'statusGroups' | 'methods', val: string): void {
  capture.filter = {
    ...capture.filter,
    [key]: val ? [val] : [],
  }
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

async function handleSelectRow(entry: CaptureEntrySummary): Promise<void> {
  showingBreakpointView.value = false
  await capture.selectEntry(entry.id)
}

async function handleBypassHost(host: string): Promise<void> {
  const ok = await capture.addDomainRule('blacklist', host)
  if (ok) {
    capture.setNotice('success', t('capture.toast.bypassAdded', { host }))
  }
}

async function handleWhitelistHost(host: string): Promise<void> {
  const ok = await capture.addDomainRule('whitelist', host)
  if (ok) {
    capture.setNotice('success', t('capture.toast.whitelistAdded', { host }))
  }
}

async function handleClearAll(): Promise<void> {
  const removed = await capture.clearEntries()
  treeFilter.value = ''
  scrollTop.value = 0
  if (listScrollRef.value) listScrollRef.value.scrollTop = 0
  capture.setNotice('success', t('capture.toast.clearedCount', { n: removed }))
}

async function handleExportHar(redact: boolean): Promise<void> {
  harMenuOpen.value = false
  const har = await capture.exportHar(null, redact)
  if (!har) return
  downloadTextFile('simmock-capture.har', har)
  capture.setNotice('success', t('capture.toast.harExported'))
}

async function handleExportIdsHar(ids: string[]): Promise<void> {
  const har = await capture.exportHar(ids, capture.settings.redact_sensitive_on_export)
  if (!har) return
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

function handleEditAndReplay(): void {
  if (!activeDetail.value) return
  openCaptureEntryInApiCaller(activeDetail.value)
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
  }
}

function handleSaveAsRequest(): void {
  const d = activeDetail.value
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
    .filter(([k]) => !['host', 'content-length'].includes(k.toLowerCase()))
    .map(([key, value]) => ({ key, value, enabled: true, description: '' }))
  if (!d.request_body_is_base64 && d.request_body_preview) {
    draft.body_mode = 'raw'
    draft.body_text = d.request_body_preview
  }
  requests.upsertRequest(draft)
  capture.setNotice('success', t('capture.contextMenu.saveAsRequest'))
}

function handleSaveAsMock(): void {
  const d = activeDetail.value
  if (!d) return
  if (!workspace.activeWorkspaceId) {
    needWorkspaceModalOpen.value = true
    return
  }
  const respHeaders = capture.settings.redact_sensitive_on_export
    ? redactCaptureHeaders(d.response_headers)
    : d.response_headers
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
  const stub: ExampleStub = {
    ...createDefaultExampleStub('http', 1),
    name: `captured-${d.summary.status_code ?? 200}`,
    status_code: d.summary.status_code ?? 200,
    response_headers: respHeaders,
    response_body: formattedBody,
    response_format: isJson ? 'json' : 'text',
    is_recorded: true,
    is_default: false,
    sort_order: 100,
  }

  workspace.mutateDraftProject((project) => {
    const existing = project.apis.find((api) => computeApiKey(api) === apiKey)
    if (existing) {
      existing.examples.push(stub)
    } else {
      const nextApi = createDefaultApiSpec('http')
      nextApi.method = method
      nextApi.path = path
      nextApi.name = `${method} ${path}`
      nextApi.examples = [stub]
      project.apis.push(nextApi)
    }
  })
  workbench.selectMockApiKey(apiKey)
  capture.setNotice('success', t('capture.contextMenu.saveAsMock'))
}

async function handleMapToLocalMock(): Promise<void> {
  const d = activeDetail.value
  if (!d) return
  if (!workspace.activeWorkspaceId) {
    needWorkspaceModalOpen.value = true
    return
  }
  handleSaveAsMock()
  let mockPort = workspace.activeMockStatus?.running ? workspace.activeMockStatus.port : 0
  if (!mockPort) {
    const started = await workspace.startMock()
    mockPort = started?.port ?? workspace.effectivePort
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
  }
}

async function handleUnhideHost(host: string): Promise<void> {
  const ok = await capture.unhideHost(host)
  if (ok) {
    capture.setNotice('success', t('capture.toast.hostUnhidden', { host }))
  }
}

async function handleClearHiddenHosts(): Promise<void> {
  hiddenHostsMenuOpen.value = false
  const ok = await capture.clearHiddenHosts()
  if (ok) {
    capture.setNotice('success', t('capture.toast.hiddenCleared'))
  }
}

async function handleThrottleChange(next: string): Promise<void> {
  await capture.setThrottleProfile(next as ThrottleProfile)
}

async function copyText(value: string, toastKey: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value)
    capture.setNotice('success', t(toastKey))
  } catch {
    // Non-fatal in headless preview.
  }
}

async function handleCopyCurl(): Promise<void> {
  if (!activeDetail.value) return
  const curl = buildCaptureCurl(activeDetail.value, capture.settings.redact_sensitive_on_export)
  await copyText(curl, 'capture.toast.curlCopied')
}

function openRowContextMenu(event: MouseEvent, entry: CaptureEntrySummary): void {
  event.preventDefault()
  event.stopPropagation()
  void handleSelectRow(entry)
  contextMenu.value = { x: Math.min(event.clientX, window.innerWidth - 220), y: Math.min(event.clientY, window.innerHeight - 300), kind: 'row', entry }
}

function openBlankContextMenu(event: MouseEvent): void {
  event.preventDefault()
  contextMenu.value = { x: Math.min(event.clientX, window.innerWidth - 210), y: Math.min(event.clientY, window.innerHeight - 250), kind: 'blank' }
}

function openHostContextMenu(event: MouseEvent, host: string): void {
  event.preventDefault()
  event.stopPropagation()
  contextMenu.value = { x: Math.min(event.clientX, window.innerWidth - 220), y: Math.min(event.clientY, window.innerHeight - 220), kind: 'host', host }
}

function closeMenus(): void {
  contextMenu.value = null
}

async function addBreakpointFor(pattern: string): Promise<void> {
  closeMenus()
  await capture.saveBreakpoint({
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
  await capture.setBreakpointsEnabled(true)
  capture.breakpointRulesModalOpen = true
}

function handleKeyDown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    contextMenu.value = null
    portPopoverOpen.value = false
    harMenuOpen.value = false
    replayMenuOpen.value = false
    hiddenHostsMenuOpen.value = false
    needWorkspaceModalOpen.value = false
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
  const list = capture.filteredEntries
  if (list.length === 0 || (event.target as HTMLElement)?.tagName === 'INPUT' || (event.target as HTMLElement)?.tagName === 'TEXTAREA') {
    return
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    const curIdx = list.findIndex((e) => e.id === capture.selectedEntryId)
    const nextIdx =
      event.key === 'ArrowDown'
        ? Math.min(list.length - 1, curIdx + 1)
        : Math.max(0, curIdx <= 0 ? 0 : curIdx - 1)
    void handleSelectRow(list[nextIdx])
  } else if (event.key === 'Enter' && activeDetail.value) {
    event.preventDefault()
    handleEditAndReplay()
  }
}

onMounted(() => {
  document.addEventListener('click', closeMenus)
  document.addEventListener('keydown', handleKeyDown)
  pendingTickTimer = setInterval(() => {
    if (capture.pendingIntercepts.length > 0) {
      nowTickMs.value = Date.now()
    }
  }, 1000)
  if (listScrollRef.value) {
    viewportHeight.value = listScrollRef.value.clientHeight || 420
    resizeObserver = new ResizeObserver(() => {
      if (listScrollRef.value) {
        viewportHeight.value = listScrollRef.value.clientHeight || 420
      }
    })
    resizeObserver.observe(listScrollRef.value)
  }
})

onBeforeUnmount(() => {
  document.removeEventListener('click', closeMenus)
  document.removeEventListener('keydown', handleKeyDown)
  resizeObserver?.disconnect()
  if (noticeTimer) clearTimeout(noticeTimer)
  if (pendingTickTimer) clearInterval(pendingTickTimer)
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

    <!-- Layer 1: Primary Control Bar -->
    <header class="cap-toolbar">
      <button
        type="button"
        class="sm-btn sm-btn--sm"
        :class="capture.status.running ? 'sm-btn--danger' : 'sm-btn--primary'"
        :disabled="capture.busy"
        data-testid="capture-toggle-btn"
        @click="handleToggleProxy"
      >
        <Square v-if="capture.status.running" :size="11" />
        <Play v-else :size="11" />
        <span>{{ capture.status.running ? t('capture.toolbar.stopProxy') : t('capture.toolbar.startProxy') }}</span>
      </button>

      <div class="popover-anchor">
        <button
          type="button"
          class="cap-chip sm-mono"
          :title="t('capture.toolbar.portTooltip')"
          data-testid="capture-port-chip"
          @click.stop="portPopoverOpen = !portPopoverOpen"
        >
          <span>:{{ capture.status.port }}</span>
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
          <div class="popover-upstream sm-mono">
            <Link2 :size="11" aria-hidden="true" />
            <span>
              {{
                capture.status.active_upstream_proxy
                  ? t('capture.toolbar.upstreamChainLabel', { proxy: capture.status.active_upstream_proxy })
                  : t('capture.toolbar.upstreamChainDirect')
              }}
            </span>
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
        data-testid="capture-sys-proxy-btn"
        @click="handleToggleSystemProxy"
      >
        <Globe :size="12" aria-hidden="true" />
        <span>{{ t('capture.toolbar.systemProxy') }}</span>
      </button>

      <button
        type="button"
        class="cap-chip"
        :class="caBadgeTone"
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

      <button
        type="button"
        class="cap-chip"
        :disabled="capture.busy"
        :title="t('capture.toolbar.launchBrowserTip')"
        data-testid="capture-launch-browser-btn"
        @click="handleLaunchCaptureBrowser"
      >
        <ExternalLink :size="12" aria-hidden="true" />
        <span>{{ t('capture.toolbar.launchBrowser') }}</span>
      </button>

      <button
        type="button"
        class="cap-chip"
        :disabled="capture.busy"
        :title="t('capture.toolbar.launchTerminalTip')"
        data-testid="capture-launch-terminal-btn"
        @click="handleLaunchCaptureTerminal"
      >
        <Terminal :size="12" aria-hidden="true" />
        <span>{{ t('capture.toolbar.launchTerminal') }}</span>
      </button>

      <span class="bar-sep" aria-hidden="true" />

      <button
        type="button"
        class="cap-chip"
        :class="{ 'is-warn': capture.status.intercept_request_enabled }"
        :title="t('capture.toolbar.interceptReqTip')"
        data-testid="capture-intercept-req-btn"
        @click="handleToggleInterceptRequest"
      >
        <ArrowUpRight :size="12" aria-hidden="true" />
        <span>{{ t('capture.toolbar.interceptReq') }}</span>
      </button>

      <button
        type="button"
        class="cap-chip"
        :class="{ 'is-warn': capture.status.intercept_response_enabled }"
        :title="t('capture.toolbar.interceptRespTip')"
        data-testid="capture-intercept-resp-btn"
        @click="handleToggleInterceptResponse"
      >
        <ArrowDownLeft :size="12" aria-hidden="true" />
        <span>{{ t('capture.toolbar.interceptResp') }}</span>
      </button>

      <SmSelect
        class="scope-select"
        :model-value="capture.status.breakpoint_scope"
        :options="breakpointScopeOptions"
        :menu-min-width="150"
        data-testid="capture-bp-scope-select"
        @change="handleBreakpointScopeChange"
      />

      <button
        type="button"
        class="sm-btn sm-btn--ghost sm-btn--sm"
        @click="capture.breakpointRulesModalOpen = true"
      >
        <span>{{ t('capture.toolbar.breakpointRules') }}</span>
        <span v-if="enabledBreakpointRuleCount > 0" class="cap-badge sm-mono">
          {{ enabledBreakpointRuleCount }}
        </span>
      </button>

      <button
        v-if="capture.pendingIntercepts.length > 0"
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
        class="sm-btn sm-btn--ghost sm-btn--sm"
        data-testid="capture-rewrite-rules-btn"
        @click="capture.rewriteRulesModalOpen = true"
      >
        <Shuffle :size="12" aria-hidden="true" />
        <span>{{ t('capture.toolbar.rewriteRules') }}</span>
        <span v-if="enabledRewriteCount > 0" class="cap-badge sm-mono">
          {{ enabledRewriteCount }}
        </span>
      </button>

      <SmSelect
        class="throttle-select"
        :model-value="capture.settings.throttle_profile"
        :options="throttleOptions"
        :menu-min-width="140"
        :title="t('capture.toolbar.throttleLabel')"
        @change="handleThrottleChange"
      />

      <button
        type="button"
        class="sm-btn sm-btn--ghost sm-btn--sm"
        data-testid="capture-mobile-qr-btn"
        @click="capture.mobileQrModalOpen = true"
      >
        <Smartphone :size="12" aria-hidden="true" />
        <span>{{ t('capture.toolbar.mobileQr') }}</span>
      </button>

      <button
        v-if="capture.pendingIntercepts.length > 0"
        type="button"
        class="sm-btn sm-btn--sm resume-all-btn"
        @click="capture.resumeAllIntercepts()"
      >
        {{ t('capture.toolbar.resumeAll', { n: capture.pendingIntercepts.length }) }}
      </button>

      <div class="toolbar-spacer" />

      <button
        type="button"
        class="sm-btn sm-btn--ghost sm-btn--sm"
        :class="{ 'is-active': capture.status.recording_paused }"
        @click="capture.toggleRecording()"
      >
        <Play v-if="capture.status.recording_paused" :size="12" />
        <Pause v-else :size="12" />
        <span>
          {{
            capture.status.recording_paused
              ? t('capture.toolbar.resumeRecording')
              : t('capture.toolbar.pauseRecording')
          }}
        </span>
      </button>

      <button
        type="button"
        class="sm-btn sm-btn--ghost sm-btn--sm"
        :class="{ 'is-active': capture.autoScroll }"
        @click="capture.autoScroll = !capture.autoScroll"
      >
        <ArrowDownToLine :size="12" />
        <span>{{ t('capture.toolbar.autoScroll') }}</span>
      </button>

      <button type="button" class="sm-btn sm-btn--ghost sm-btn--sm" @click="handleClearAll">
        <Trash2 :size="12" />
        <span>{{ t('capture.toolbar.clearAll') }}</span>
      </button>

      <div class="popover-anchor">
        <button type="button" class="sm-btn sm-btn--ghost sm-btn--sm" @click.stop="harMenuOpen = !harMenuOpen">
          <FileJson :size="12" />
          <span>{{ t('capture.toolbar.harMenu') }}</span>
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

      <button
        type="button"
        class="sm-btn sm-btn--ghost sm-btn--sm"
        :class="{ 'is-active': capture.showDomainTree }"
        @click="capture.showDomainTree = !capture.showDomainTree"
      >
        {{ t('capture.toolbar.toggleTree') }}
      </button>

      <button
        type="button"
        class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
        :title="capture.splitLayout === 'horizontal' ? t('capture.toolbar.splitVertical') : t('capture.toolbar.splitHorizontal')"
        :aria-label="capture.splitLayout === 'horizontal' ? t('capture.toolbar.splitVertical') : t('capture.toolbar.splitHorizontal')"
        @click="capture.splitLayout = capture.splitLayout === 'horizontal' ? 'vertical' : 'horizontal'"
      >
        <Rows2 v-if="capture.splitLayout === 'horizontal'" :size="14" />
        <Columns2 v-else :size="14" />
      </button>

      <button
        type="button"
        class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
        :title="t('capture.toolbar.openSettings')"
        :aria-label="t('capture.toolbar.openSettings')"
        @click="workbench.openSettingsModal('capture')"
      >
        <Settings :size="14" />
      </button>
    </header>

    <!-- Layer 2: Multi-Dimensional Filter Bar (flex-wrap safe) -->
    <div class="cap-filter-bar">
      <div class="filter-search-wrap">
        <Filter :size="12" class="filter-icon" aria-hidden="true" />
        <input
          ref="filterInputRef"
          v-model="capture.filter.keyword"
          type="text"
          class="sm-input sm-mono filter-input"
          :placeholder="t('capture.filter.placeholder')"
        />
      </div>

      <button
        type="button"
        class="cap-chip"
        :class="{ 'is-ok': capture.filter.isRegex }"
        @click="capture.filter.isRegex = !capture.filter.isRegex"
      >
        {{ t('capture.filter.regexToggle') }}
      </button>

      <SmSelect
        class="filter-select"
        :model-value="capture.filter.protocols[0] ?? ''"
        :options="protocolFilterOptions"
        :menu-min-width="120"
        @change="updateSingleSelectFilter('protocols', $event)"
      />
      <SmSelect
        class="filter-select"
        :model-value="capture.filter.resourceTypes[0] ?? ''"
        :options="typeFilterOptions"
        :menu-min-width="110"
        @change="updateSingleSelectFilter('resourceTypes', $event)"
      />
      <SmSelect
        class="filter-select"
        :model-value="capture.filter.statusGroups[0] ?? ''"
        :options="statusFilterOptions"
        :menu-min-width="110"
        @change="updateSingleSelectFilter('statusGroups', $event)"
      />
      <SmSelect
        class="filter-select"
        :model-value="capture.filter.methods[0] ?? ''"
        :options="methodFilterOptions"
        :menu-min-width="120"
        @change="updateSingleSelectFilter('methods', $event)"
      />

      <button
        type="button"
        class="cap-chip"
        :class="{ 'is-ok': capture.filter.onlyReplayed }"
        @click="capture.filter.onlyReplayed = !capture.filter.onlyReplayed"
      >
        {{ t('capture.filter.onlyReplayed') }}
      </button>

      <button
        type="button"
        class="cap-chip"
        :class="{ 'is-warn': capture.filter.onlyIntercepted }"
        @click="capture.filter.onlyIntercepted = !capture.filter.onlyIntercepted"
      >
        {{ t('capture.filter.onlyIntercepted') }}
      </button>

      <button
        v-if="capture.filter.hostFocus"
        type="button"
        class="cap-chip is-ok"
        @click="capture.filter.hostFocus = null"
      >
        <span>{{ capture.filter.hostFocus }}</span>
        <span>×</span>
      </button>

      <div v-if="hiddenHosts.length > 0" class="popover-anchor">
        <button
          type="button"
          class="cap-chip is-warn"
          @click.stop="hiddenHostsMenuOpen = !hiddenHostsMenuOpen"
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

      <span class="filter-count sm-mono">
        {{ t('capture.filter.matchCount', { shown: capture.filteredEntries.length, total: capture.entries.length }) }}
      </span>

      <button type="button" class="sm-btn sm-btn--ghost sm-btn--sm" @click="capture.resetFilter()">
        <RotateCcw :size="12" />
        <span>{{ t('capture.filter.reset') }}</span>
      </button>
    </div>

    <!-- Actionable Capture Readiness Banners -->
    <div
      v-if="capture.status.system_proxy_enabled && capture.status.sys_proxy_override_interface"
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
        <button type="button" class="sm-btn sm-btn--primary sm-btn--sm" :disabled="capture.busy" @click="handleLaunchCaptureBrowser">
          <ExternalLink :size="12" aria-hidden="true" />
          <span>{{ t('capture.guide.launchBrowserNowBtn') }}</span>
        </button>
        <button type="button" class="sm-btn sm-btn--sm" :disabled="capture.busy" @click="handleLaunchCaptureTerminal">
          <Terminal :size="12" aria-hidden="true" />
          <span>{{ t('capture.guide.launchTerminalNowBtn') }}</span>
        </button>
      </div>
    </div>

    <div
      v-if="capture.status.running && !capture.status.system_proxy_enabled"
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
      </div>
    </div>

    <div
      v-if="capture.status.running && !capture.status.https_mitm_active"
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
    <div v-else class="cap-main" :class="`is-${capture.splitLayout}`">
      <aside v-if="capture.showDomainTree" class="cap-tree sm-scroll">
        <div class="tree-head">
          <span class="tree-title">{{ t('capture.tree.title') }}</span>
        </div>
        <input
          v-model="treeFilter"
          type="text"
          class="sm-input tree-search"
          :placeholder="t('capture.tree.filterPlaceholder')"
        />
        <button
          type="button"
          class="tree-node"
          :class="{ 'is-active': !capture.filter.hostFocus }"
          @click="capture.filter.hostFocus = null"
        >
          <span class="truncate">{{ t('capture.tree.allHosts') }}</span>
          <span class="tree-count sm-mono">{{ capture.entries.length }}</span>
        </button>

        <div v-if="filteredDomainTree.length === 0" class="tree-empty">
          {{ t('capture.tree.empty') }}
        </div>

        <button
          v-for="node in filteredDomainTree"
          :key="node.key"
          type="button"
          class="tree-node"
          :class="{ 'is-active': capture.filter.hostFocus === node.host }"
          @click="capture.filter.hostFocus = capture.filter.hostFocus === node.host ? null : node.host"
          @contextmenu="openHostContextMenu($event, node.host)"
        >
          <span class="truncate sm-mono tree-host" :title="node.key">{{ node.host }}</span>
          <span class="tree-badges">
            <span v-if="node.errorCount > 0" class="tree-err sm-mono">{{ node.errorCount }}</span>
            <span class="tree-count sm-mono">{{ node.count }}</span>
          </span>
        </button>
      </aside>

      <!-- Virtualized Traffic Table -->
      <div class="cap-table-pane" @contextmenu="openBlankContextMenu">
        <div ref="listScrollRef" class="cap-table-scroll sm-scroll" @scroll="onListScroll">
          <div class="cap-table-head sm-mono">
            <span class="col-idx">{{ t('capture.table.colIndex') }}</span>
            <span class="col-sec">{{ t('capture.table.colSecurity') }}</span>
            <span class="col-method">{{ t('capture.table.colMethod') }}</span>
            <span class="col-code">{{ t('capture.table.colStatus') }}</span>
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
            :style="{ height: `${ROW_HEIGHT}px` }"
            data-testid="capture-pending-row"
            @click="handleFocusPending(item.intercept_id)"
          >
            <span class="col-idx sm-mono">
              <PauseCircle :size="12" class="pending-row-icon" aria-hidden="true" />
            </span>
            <span class="col-sec">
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
            <span class="col-host sm-mono truncate" :title="item.url">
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
                v-for="row in visibleRows"
                :key="row.id"
                v-memo="[row.id, row.status_code, row.tls_state, row.intercepted_phase, row.duration_ms, row.matched_rule, row.ws_frame_count, row.id === capture.selectedEntryId]"
                class="cap-row"
                :class="{
                  'is-selected': row.id === capture.selectedEntryId,
                  'is-tls-failed': row.tls_state === 'tls_failed',
                  'is-held': row.intercepted_phase !== null && row.status_code === null,
                }"
                :style="{ height: `${ROW_HEIGHT}px` }"
                @click="handleSelectRow(row)"
                @contextmenu="openRowContextMenu($event, row)"
              >
                <span class="col-idx sm-mono">{{ row.seq_no }}</span>
                <span class="col-sec">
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
                <span class="col-host sm-mono truncate" :title="row.host">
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
      <div class="cap-inspector">
        <CaptureBreakpointPanel v-if="showingBreakpointView && capture.activeIntercept" />

        <template v-else-if="activeDetail">
          <div class="insp-actions">
            <button type="button" class="sm-btn sm-btn--primary sm-btn--sm" @click="handleEditAndReplay">
              <Send :size="12" />
              <span>{{ t('capture.inspector.editAndReplay') }}</span>
            </button>

            <div class="popover-anchor">
              <button type="button" class="sm-btn sm-btn--sm" @click.stop="replayMenuOpen = !replayMenuOpen">
                <Repeat :size="12" />
                <span>{{ t('capture.inspector.replayMenu') }}</span>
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

            <button type="button" class="sm-btn sm-btn--sm" @click="handleSaveAsRequest">
              <Database :size="12" />
              <span>{{ t('capture.inspector.saveAsRequest') }}</span>
            </button>

            <button type="button" class="sm-btn sm-btn--sm" @click="handleSaveAsMock">
              <ShieldCheck :size="12" />
              <span>{{ t('capture.inspector.saveAsMock') }}</span>
            </button>

            <button
              type="button"
              class="sm-btn sm-btn--sm"
              :class="{ 'is-bp-active': Boolean(activeEndpointBpRule?.enabled && activeEndpointBpRule.break_request) }"
              data-testid="capture-insp-intercept-req-btn"
              @click="handleToggleEndpointIntercept(activeDetail.summary, 'request')"
            >
              <ArrowUpRight :size="12" />
              <span>
                {{
                  activeEndpointBpRule?.enabled && activeEndpointBpRule.break_request
                    ? t('capture.inspector.interceptReqActiveBtn')
                    : t('capture.inspector.interceptReqBtn')
                }}
              </span>
            </button>

            <button
              type="button"
              class="sm-btn sm-btn--sm"
              :class="{ 'is-bp-active': Boolean(activeEndpointBpRule?.enabled && activeEndpointBpRule.break_response) }"
              data-testid="capture-insp-intercept-resp-btn"
              @click="handleToggleEndpointIntercept(activeDetail.summary, 'response')"
            >
              <ArrowDownLeft :size="12" />
              <span>
                {{
                  activeEndpointBpRule?.enabled && activeEndpointBpRule.break_response
                    ? t('capture.inspector.interceptRespActiveBtn')
                    : t('capture.inspector.interceptRespBtn')
                }}
              </span>
            </button>

            <button
              type="button"
              class="sm-btn sm-btn--sm map-mock-btn"
              data-testid="capture-map-local-mock-btn"
              @click="handleMapToLocalMock"
            >
              <Zap :size="12" />
              <span>{{ t('capture.inspector.mapToLocalMock') }}</span>
            </button>

            <button type="button" class="sm-btn sm-btn--ghost sm-btn--sm" @click="handleCopyCurl">
              <Copy :size="12" />
              <span>{{ t('capture.inspector.copyCurl') }}</span>
            </button>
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

          <div class="insp-body sm-scroll">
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

              <div class="timing-card">
                <div class="timing-title">{{ t('capture.inspector.timingTitle') }}</div>
                <div class="timing-bar">
                  <span
                    v-for="seg in timingSegments"
                    :key="seg.key"
                    class="timing-seg"
                    :class="`seg-${seg.key}`"
                    :style="{ width: `${Math.max(seg.pct, seg.ms > 0 ? 2 : 0)}%` }"
                    :title="`${seg.label}: ${seg.ms.toFixed(1)} ms`"
                  />
                </div>
                <div class="timing-legend">
                  <span v-for="seg in timingSegments" :key="seg.key" class="timing-leg-item sm-mono">
                    <span class="leg-dot" :class="`seg-${seg.key}`" aria-hidden="true" />
                    <span>{{ seg.label }} {{ seg.ms.toFixed(1) }} ms</span>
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
        </template>

        <div v-else class="insp-placeholder">
          <p>{{ t('capture.inspector.selectPrompt') }}</p>
        </div>
      </div>
    </div>

    <!-- Context Menu -->
    <Teleport to="body">
      <div
        v-if="contextMenu"
        class="cap-context-menu"
        :style="{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }"
        role="menu"
        @click.stop
      >
        <template v-if="contextMenu.kind === 'row' && contextMenu.entry">
          <button type="button" class="menu-item" @click="closeMenus(); handleEditAndReplay()">{{ t('capture.contextMenu.editAndReplay') }}</button>
          <button type="button" class="menu-item" @click="handleReplayOnce(contextMenu.entry.id); closeMenus()">{{ t('capture.contextMenu.replayOnce') }}</button>
          <div class="popover-divider" />
          <button type="button" class="menu-item" @click="closeMenus(); handleSaveAsRequest()">{{ t('capture.contextMenu.saveAsRequest') }}</button>
          <button type="button" class="menu-item" @click="closeMenus(); handleSaveAsMock()">{{ t('capture.contextMenu.saveAsMock') }}</button>
          <button type="button" class="menu-item" @click="closeMenus(); handleMapToLocalMock()">{{ t('capture.contextMenu.mapToLocalMock') }}</button>
          <div class="popover-divider" />
          <button type="button" class="menu-item" @click="copyText(buildCaptureFullUrl(contextMenu.entry), 'capture.toast.urlCopied'); closeMenus()">{{ t('capture.contextMenu.copyUrl') }}</button>
          <button type="button" class="menu-item" @click="closeMenus(); handleCopyCurl()">{{ t('capture.contextMenu.copyCurl') }}</button>
          <button type="button" class="menu-item" @click="handleExportIdsHar([contextMenu.entry.id]); closeMenus()">{{ t('capture.contextMenu.exportSelectedHar') }}</button>
          <div class="popover-divider" />
          <button type="button" class="menu-item" @click="capture.filter.hostFocus = contextMenu.entry.host; closeMenus()">{{ t('capture.contextMenu.focusHost') }}</button>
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
          <button type="button" class="menu-item menu-item--danger" @click="capture.deleteEntries([contextMenu.entry.id]); closeMenus()">{{ t('capture.contextMenu.deleteEntry') }}</button>
        </template>

        <template v-else-if="contextMenu.kind === 'host' && contextMenu.host">
          <button type="button" class="menu-item" @click="capture.filter.hostFocus = contextMenu.host; closeMenus()">{{ t('capture.contextMenu.focusHost') }}</button>
          <button type="button" class="menu-item" @click="capture.filter.hostFocus = null; closeMenus()">{{ t('capture.contextMenu.clearHostFocus') }}</button>
          <button type="button" class="menu-item" @click="handleHideHost(contextMenu.host); closeMenus()">{{ t('capture.contextMenu.hideHost') }}</button>
          <div class="popover-divider" />
          <button type="button" class="menu-item" @click="handleBypassHost(contextMenu.host); closeMenus()">{{ t('capture.contextMenu.addBypassHost') }}</button>
          <button type="button" class="menu-item" @click="handleWhitelistHost(contextMenu.host); closeMenus()">{{ t('capture.contextMenu.addWhitelistHost') }}</button>
          <button type="button" class="menu-item" @click="addBreakpointFor(`*${contextMenu.host}*`)">{{ t('capture.contextMenu.addBreakpointForHost') }}</button>
          <div class="popover-divider" />
          <button type="button" class="menu-item menu-item--danger" @click="capture.deleteEntriesByHost(contextMenu.host); closeMenus()">{{ t('capture.contextMenu.deleteHostEntries') }}</button>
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

    <CaptureCertGuideModal />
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
  border-bottom: 1px solid var(--sm-warning);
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
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-height: 36px;
  padding: 4px 10px;
  background: var(--sm-bg-surface);
  border-bottom: 1px solid var(--sm-border);
  flex-shrink: 0;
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
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border-radius: var(--sm-radius-pill);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-canvas);
  color: var(--sm-text-secondary);
  font-size: 11.5px;
  white-space: nowrap;
  flex-shrink: 0;
}

.cap-chip.is-ok {
  border-color: var(--sm-success-border);
  background: var(--sm-success-soft);
  color: var(--sm-success);
}

.cap-chip.is-warn {
  border-color: var(--sm-warning);
  background: var(--sm-warning-soft);
  color: var(--sm-warning);
}

.cap-badge {
  padding: 0 5px;
  border-radius: var(--sm-radius-pill);
  background: var(--sm-warning);
  color: var(--sm-on-primary);
  font-size: 10px;
  font-weight: 700;
}

.resume-all-btn {
  background: var(--sm-warning-soft);
  border-color: var(--sm-warning);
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

.menu-item:hover {
  background: var(--sm-bg-subtle);
  color: var(--sm-text-primary);
}

.menu-item--danger:hover {
  background: var(--sm-danger-soft);
  color: var(--sm-danger);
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
  position: relative;
  display: flex;
  align-items: center;
  flex: 1 1 200px;
  min-width: 160px;
}

.filter-icon {
  position: absolute;
  left: 8px;
  color: var(--sm-text-muted);
  pointer-events: none;
}

.filter-input {
  width: 100%;
  height: 26px;
  padding-left: 26px;
}

.filter-select {
  min-width: 96px;
  height: 26px;
}

.filter-count {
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
  background: var(--sm-primary-soft);
  color: var(--sm-text-primary);
}

.guide-banner--warn {
  background: var(--sm-warning-soft);
  color: var(--sm-text-primary);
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
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: grid;
  grid-template-columns: auto minmax(380px, 1.32fr) minmax(360px, 0.88fr);
  overflow: hidden;
}

.cap-main.is-vertical {
  grid-template-columns: auto 1fr;
  grid-template-rows: minmax(180px, 1fr) minmax(200px, 1fr);
}

.cap-main.is-vertical .cap-tree {
  grid-row: 1 / 3;
}

.cap-tree {
  width: 176px;
  min-height: 0;
  border-right: 1px solid var(--sm-border);
  background: var(--sm-bg-surface);
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px;
  overflow-y: auto;
  scrollbar-gutter: stable;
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
  padding: 4px 6px;
  border: 0;
  border-radius: var(--sm-radius-sm);
  background: transparent;
  color: var(--sm-text-regular);
  font-size: 12px;
  text-align: left;
}

.tree-node:hover {
  background: var(--sm-bg-subtle);
}

.tree-node.is-active {
  background: var(--sm-primary-soft);
  color: var(--sm-primary);
}

.tree-host {
  min-width: 0;
  flex: 1 1 auto;
}

.tree-badges {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.tree-count {
  font-size: 11px;
  color: var(--sm-text-muted);
}

.tree-err {
  font-size: 10px;
  padding: 0 4px;
  border-radius: var(--sm-radius-pill);
  background: var(--sm-danger-soft);
  color: var(--sm-danger);
}

.tree-empty {
  padding: 12px 4px;
  font-size: 11.5px;
  color: var(--sm-text-muted);
  text-align: center;
}

.cap-table-pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  border-right: 1px solid var(--sm-border);
  background: var(--sm-bg-surface);
}

.cap-main.is-vertical .cap-table-pane {
  border-right: 0;
  border-bottom: 1px solid var(--sm-border);
}

.cap-table-head,
.cap-row {
  display: grid;
  grid-template-columns: 46px 28px 60px 50px minmax(120px, 0.85fr) minmax(140px, 1.25fr) 52px 62px 58px 66px;
  align-items: center;
  gap: 8px;
  padding: 0 8px;
  min-width: 744px;
  box-sizing: border-box;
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
  min-width: 744px;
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
  border-bottom: 1px solid var(--sm-border-subtle);
  cursor: pointer;
}

.cap-row:hover {
  background: var(--sm-bg-subtle);
}

.cap-row.is-selected {
  background: var(--sm-primary-soft);
  box-shadow: inset 2px 0 0 var(--sm-primary);
}

.cap-row.is-tls-failed {
  box-shadow: inset 2px 0 0 var(--sm-danger-dot);
}

.cap-row.is-held {
  background: var(--sm-warning-soft);
  box-shadow: inset 2px 0 0 var(--sm-warning-dot);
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
}

.code--2xx { color: var(--sm-success); background: var(--sm-success-soft); }
.code--3xx { color: var(--sm-primary); background: var(--sm-primary-soft); }
.code--4xx { color: var(--sm-warning); background: var(--sm-warning-soft); }
.code--5xx, .code--err { color: var(--sm-danger); background: var(--sm-danger-soft); }
.code--hold { color: var(--sm-warning); background: var(--sm-warning-soft); }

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
  border: 1px solid var(--sm-danger);
  background: var(--sm-danger-soft);
  color: var(--sm-danger);
  font-size: 10.5px;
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

.cap-inspector {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--sm-bg-surface);
  overflow: hidden;
}

.insp-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--sm-border);
  background: var(--sm-bg-canvas);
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
}

.seg-dns { background: var(--sm-text-muted); }
.seg-tcp { background: var(--sm-warning-dot); }
.seg-tls { background: var(--sm-method-patch-fg); }
.seg-ttfb { background: var(--sm-primary); }
.seg-download { background: var(--sm-success-dot); }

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
  z-index: var(--sm-z-popover);
  min-width: 200px;
  display: flex;
  flex-direction: column;
  padding: 5px;
  border-radius: var(--sm-radius-lg);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-elevated);
  box-shadow: var(--sm-shadow-popover);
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
.toast--warning { border-color: var(--sm-warning); color: var(--sm-warning); }
.toast--danger { border-color: var(--sm-danger); color: var(--sm-danger); }

.throttle-select {
  width: 112px;
}

.inline-tag--rule {
  border-color: var(--sm-primary);
  color: var(--sm-primary);
  background: var(--sm-primary-soft);
}

.map-mock-btn {
  border-color: var(--sm-primary);
  color: var(--sm-primary);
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
  flex-shrink: 0;
}

.pending-focus-chip {
  font-weight: 600;
}

.cap-row--pending {
  background: var(--sm-warning-soft);
  border-bottom: 1px solid var(--sm-warning);
  color: var(--sm-text-primary);
  cursor: pointer;
}

.cap-row--pending.is-selected {
  box-shadow: inset 3px 0 0 var(--sm-warning);
}

.pending-row-icon {
  color: var(--sm-warning);
}

.pending-row-timer {
  color: var(--sm-warning);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.inline-tag--bp {
  margin-left: 4px;
  padding: 0 4px;
  border-radius: var(--sm-radius-sm);
  border: 1px solid var(--sm-warning);
  background: var(--sm-warning-soft);
  color: var(--sm-warning);
  font-size: 10px;
}

.is-bp-active {
  border-color: var(--sm-warning);
  background: var(--sm-warning-soft);
  color: var(--sm-warning);
}

@container capture-shell (max-width: 880px) {
  .cap-main {
    grid-template-columns: 1fr;
    grid-template-rows: minmax(180px, 1fr) minmax(200px, 1fr);
  }
  .cap-tree {
    display: none;
  }
  .cap-table-pane {
    border-right: 0;
    border-bottom: 1px solid var(--sm-border);
  }
  .cap-table-head,
  .cap-row {
    grid-template-columns: 44px 24px 58px 48px minmax(100px, 1fr) minmax(110px, 1fr) 54px;
  }
  .col-type,
  .col-size,
  .col-start {
    display: none;
  }
}

@container capture-shell (min-width: 881px) and (max-width: 1199px) {
  .col-start {
    display: none;
  }
  .cap-table-head,
  .cap-row {
    grid-template-columns: 46px 26px 62px 50px minmax(100px, 0.8fr) minmax(120px, 1.2fr) 50px 58px 56px;
  }
}
</style>

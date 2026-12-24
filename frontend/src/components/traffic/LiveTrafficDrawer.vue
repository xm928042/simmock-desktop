<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Database,
  ExternalLink,
  GitCompare,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  Trash2,
  Wand2,
  X,
  XCircle,
} from 'lucide-vue-next'
import { useTabsStore } from '../../stores/tabs.ts'
import { useTrafficStore } from '../../stores/traffic.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type {
  ApiSpec,
  ExampleStub,
  JsonValue,
  MockMatchSource,
  ProtocolKind,
  RequestLogFilter,
  SchemaDiffKind,
} from '../../types/host.ts'
import {
  cloneValue,
  computeApiKey,
  createDefaultApiSpec,
  defaultMethodForProtocol,
  inferCompactSchema,
  parseQueryParamsFromUrl,
  protocolDisplayBadge,
} from '../../utils/apiDraft.ts'
import { openTrafficItemInApiCaller } from '../../utils/apiCallerLaunch.ts'
import { formatDurationMs } from '../../utils/durationFormat.ts'
import { formatHostError } from '../../utils/hostError.ts'
import { prettyJsonLossless } from '../../utils/jsonPretty.ts'
import { protocolTone, type SmSelectOption } from '../../utils/selectMenu.ts'
import SmSelect from '../common/SmSelect.vue'
import {
  buildStubFromTraffic,
  buildTrafficCurl,
  buildUniqueId,
  filterTrafficItems,
  type TrafficRecordItem,
  type TrafficStatusGroup,
} from '../../utils/loadDraft.ts'

type TrafficSourceMode = 'live' | 'persisted'
type InspectorTab = 'overview' | 'request' | 'response' | 'schema_diff'
type BodyViewMode = 'pretty' | 'raw'

const MAX_PRETTY_CHARS = 200_000

const { t } = useI18n()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()
const traffic = useTrafficStore()
const tabs = useTabsStore()

const sourceMode = ref<TrafficSourceMode>('live')
const protocolFilter = ref<ProtocolKind | 'all'>('all')
const sourceFilter = ref<MockMatchSource | 'all'>('all')
const statusFilter = ref<TrafficStatusGroup>('all')

const protocolFilterOptions = computed<SmSelectOption[]>(() => [
  { value: 'all', label: t('traffic.filterAllProtocols') },
  { value: 'http', label: t('api.protocolHttp'), tone: protocolTone('http') },
  { value: 'graphql', label: t('api.protocolGraphql'), tone: protocolTone('graphql') },
  { value: 'sse', label: t('api.protocolSse'), tone: protocolTone('sse') },
  { value: 'websocket', label: t('api.protocolWebsocket'), tone: protocolTone('websocket') },
  { value: 'grpc', label: t('api.protocolGrpc'), tone: protocolTone('grpc') },
])

const sourceFilterOptions = computed<SmSelectOption[]>(() => [
  { value: 'all', label: t('traffic.filterAllSources') },
  { value: 'stub', label: t('workbench.trafficSourceStub') },
  { value: 'proxy', label: t('workbench.trafficSourceProxy') },
  { value: 'miss', label: t('workbench.trafficSourceMiss') },
])

const statusFilterOptions = computed<SmSelectOption[]>(() => [
  { value: 'all', label: t('traffic.filterAllStatuses') },
  { value: '2xx', label: t('traffic.filterStatus2xx'), tone: 'success' },
  { value: '3xx', label: t('traffic.filterStatus3xx'), tone: 'accent' },
  { value: '4xx', label: t('traffic.filterStatus4xx'), tone: 'warning' },
  { value: '5xx', label: t('traffic.filterStatus5xx'), tone: 'danger' },
])

const expectedSourceOptions = computed<SmSelectOption[]>(() => [
  ...(matchedApi.value?.examples ?? []).map((stub, idx) => ({
    value: `stub:${idx}`,
    label: `Stub: ${stub.name} (${stub.status_code})`,
  })),
  { value: '__manual__', label: t('traffic.schemaDiffManualJson') },
])
const searchQuery = ref('')

const selectedItemId = ref<string | null>(null)
const inspectorTab = ref<InspectorTab>('overview')
const requestBodyMode = ref<BodyViewMode>('pretty')
const responseBodyMode = ref<BodyViewMode>('pretty')

const copiedCurl = ref(false)
const copiedPayloadTarget = ref<'request' | 'response' | null>(null)
const manualCurlFallback = ref('')
const actionNotice = shallowRef<{
  tone: 'success' | 'danger'
  text: string
  api?: ApiSpec
} | null>(null)

// Schema Diff state
const expectedSourceKey = ref('__manual__')
const manualExpectedJson = ref('{\n  \n}')
const reportExtraFields = ref(true)
const autoInferManualSchema = ref(true)
const schemaDiffValidationError = ref('')

let copiedCurlTimer: ReturnType<typeof setTimeout> | null = null
let copiedPayloadTimer: ReturnType<typeof setTimeout> | null = null
let noticeTimer: ReturnType<typeof setTimeout> | null = null
let persistedSearchDebounce: ReturnType<typeof setTimeout> | null = null
let templatizeOpSeq = 0
let schemaDiffOpSeq = 0
let isUnmounted = false

function normalizeProtocol(raw: string): ProtocolKind {
  const lower = raw.trim().toLowerCase()
  if (lower === 'graphql' || lower === 'sse' || lower === 'websocket' || lower === 'grpc') {
    return lower
  }
  return 'http'
}

function normalizeMatchSource(raw: string): MockMatchSource {
  const lower = raw.trim().toLowerCase()
  if (lower === 'stub' || lower === 'proxy') return lower
  return 'miss'
}

function stripQueryAndOrigin(rawPath: string): string {
  let pathOnly = rawPath.trim()
  if (/^https?:\/\//i.test(pathOnly)) {
    const schemeEnd = pathOnly.indexOf('://')
    const slashAfterHost = pathOnly.indexOf('/', schemeEnd + 3)
    pathOnly = slashAfterHost >= 0 ? pathOnly.slice(slashAfterHost) : '/'
  }
  const hashIdx = pathOnly.indexOf('#')
  if (hashIdx >= 0) pathOnly = pathOnly.slice(0, hashIdx)
  const qIdx = pathOnly.indexOf('?')
  if (qIdx >= 0) pathOnly = pathOnly.slice(0, qIdx)
  if (!pathOnly) return '/'
  return pathOnly.startsWith('/') ? pathOnly : `/${pathOnly}`
}

function lookupHeaderCaseInsensitive(
  headers: Record<string, string> | undefined,
  candidates: readonly string[],
): string | null {
  if (!headers) return null
  const entries = Object.entries(headers)
  for (const name of candidates) {
    const lowerTarget = name.toLowerCase()
    const match = entries.find(([k, v]) => k.toLowerCase() === lowerTarget && v.trim().length > 0)
    if (match) return match[1].trim()
  }
  return null
}

function tryParseJsonText(raw: string): JsonValue | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed) as JsonValue
  } catch {
    return null
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function showNotice(tone: 'success' | 'danger', text: string, api?: ApiSpec): void {
  if (isUnmounted) return
  actionNotice.value = { tone, text, api }
  if (noticeTimer) clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => {
    actionNotice.value = null
    noticeTimer = null
  }, 4500)
}

const pausedBufferCount = computed<number>(() => workbench.bufferedLiveTraffic.length)

const rawItems = computed<TrafficRecordItem[]>(() => {
  if (sourceMode.value === 'live') {
    return workbench.liveTraffic.map((notif) => notif.event)
  }
  return traffic.persistedLogs
})

const filteredItems = computed<TrafficRecordItem[]>(() => {
  if (sourceMode.value === 'persisted') {
    return rawItems.value
  }
  return filterTrafficItems(rawItems.value, {
    protocol: protocolFilter.value,
    matchSource: sourceFilter.value,
    statusGroup: statusFilter.value,
    search: searchQuery.value,
  })
})

const hasActiveFilters = computed<boolean>(
  () =>
    protocolFilter.value !== 'all' ||
    sourceFilter.value !== 'all' ||
    statusFilter.value !== 'all' ||
    searchQuery.value.trim().length > 0,
)

const selectedItem = computed<TrafficRecordItem | null>(() => {
  if (!selectedItemId.value) return null
  return rawItems.value.find((item) => item.id === selectedItemId.value) ?? null
})

function findMatchedApi(item: TrafficRecordItem | null): ApiSpec | null {
  if (!item || !workspace.activeWorkspaceId) return null
  if (item.matched_api_key) {
    const exact = workspace.activeApis.find(
      (api) => computeApiKey(api) === item.matched_api_key,
    )
    if (exact) return exact
  }
  const proto = normalizeProtocol(item.protocol)
  const method = item.method.trim().toUpperCase()
  const routePath = stripQueryAndOrigin(item.path)
  return (
    workspace.activeApis.find(
      (api) =>
        api.protocol === proto &&
        api.method.trim().toUpperCase() === method &&
        stripQueryAndOrigin(api.path) === routePath,
    ) ?? null
  )
}

const matchedApi = computed<ApiSpec | null>(() => findMatchedApi(selectedItem.value))

const requestHeaderEntries = computed<Array<[string, string]>>(() =>
  Object.entries(selectedItem.value?.request_headers ?? {}).sort(([a], [b]) => a.localeCompare(b)),
)

const responseHeaderEntries = computed<Array<[string, string]>>(() =>
  Object.entries(selectedItem.value?.response_headers ?? {}).sort(([a], [b]) => a.localeCompare(b)),
)

const derivedClientIp = computed<string | null>(() =>
  lookupHeaderCaseInsensitive(selectedItem.value?.request_headers, [
    'x-forwarded-for',
    'x-real-ip',
    'cf-connecting-ip',
    'true-client-ip',
  ]),
)

const derivedTraceId = computed<string | null>(
  () =>
    lookupHeaderCaseInsensitive(selectedItem.value?.request_headers, [
      'x-trace-id',
      'x-trace',
      'traceparent',
      'x-request-id',
      'x-correlation-id',
    ]) ??
    lookupHeaderCaseInsensitive(selectedItem.value?.response_headers, [
      'x-trace-id',
      'x-trace',
      'traceparent',
      'x-request-id',
      'x-correlation-id',
    ]),
)

const parsedQueryParams = computed(() =>
  selectedItem.value ? parseQueryParamsFromUrl(selectedItem.value.path) : [],
)

const requestPayloadBytes = computed<number>(() => {
  const raw = selectedItem.value?.request_preview ?? ''
  if (!raw) return 0
  return new TextEncoder().encode(raw).length
})

const responsePayloadBytes = computed<number>(() => {
  const raw = selectedItem.value?.response_preview ?? ''
  if (!raw) return 0
  return new TextEncoder().encode(raw).length
})

const requestContentType = computed<string | null>(() =>
  lookupHeaderCaseInsensitive(selectedItem.value?.request_headers, ['content-type']),
)

const responseContentType = computed<string | null>(() =>
  lookupHeaderCaseInsensitive(selectedItem.value?.response_headers, ['content-type']),
)

const isLargeRequestPayload = computed<boolean>(
  () => (selectedItem.value?.request_preview.length ?? 0) > MAX_PRETTY_CHARS,
)

const isLargeResponsePayload = computed<boolean>(
  () => (selectedItem.value?.response_preview.length ?? 0) > MAX_PRETTY_CHARS,
)

const displayedRequestBody = computed<string>(() => {
  const raw = selectedItem.value?.request_preview ?? ''
  if (!raw) return ''
  if (requestBodyMode.value === 'raw' || isLargeRequestPayload.value) return raw
  return prettyJsonLossless(raw)
})

const displayedResponseBody = computed<string>(() => {
  const raw = selectedItem.value?.response_preview ?? ''
  if (!raw) return ''
  if (responseBodyMode.value === 'raw' || isLargeResponsePayload.value) return raw
  return prettyJsonLossless(raw)
})

const actualResponseJson = computed<JsonValue | null>(() => {
  if (!selectedItem.value) return null
  return tryParseJsonText(selectedItem.value.response_preview)
})

const canTemplatizeSelected = computed<boolean>(() => actualResponseJson.value !== null)

function buildPersistedFilter(): RequestLogFilter {
  let statusMin: number | null = null
  let statusMax: number | null = null
  if (statusFilter.value === '2xx') {
    statusMin = 200
    statusMax = 299
  } else if (statusFilter.value === '3xx') {
    statusMin = 300
    statusMax = 399
  } else if (statusFilter.value === '4xx') {
    statusMin = 400
    statusMax = 499
  } else if (statusFilter.value === '5xx') {
    statusMin = 500
    statusMax = 599
  }
  return {
    protocol: protocolFilter.value === 'all' ? null : protocolFilter.value,
    match_source: sourceFilter.value === 'all' ? null : sourceFilter.value,
    search: searchQuery.value.trim() || null,
    status_min: statusMin,
    status_max: statusMax,
    limit: 200,
    offset: 0,
  }
}

async function refreshPersistedLogs(): Promise<void> {
  if (!workspace.activeWorkspaceId) return
  await traffic.queryPersistedLogs(buildPersistedFilter())
}

function resetExpectedSourceForItem(item: TrafficRecordItem | null): void {
  const api = findMatchedApi(item)
  if (!api || api.examples.length === 0) {
    expectedSourceKey.value = '__manual__'
    return
  }
  if (item?.matched_example_name) {
    const idx = api.examples.findIndex((ex) => ex.name === item.matched_example_name)
    if (idx >= 0) {
      expectedSourceKey.value = `stub:${idx}`
      return
    }
  }
  expectedSourceKey.value = 'stub:0'
}

watch(selectedItemId, (nextId) => {
  templatizeOpSeq += 1
  schemaDiffOpSeq += 1
  traffic.clearSchemaDiff()
  schemaDiffValidationError.value = ''
  manualCurlFallback.value = ''
  const item = nextId ? rawItems.value.find((entry) => entry.id === nextId) ?? null : null
  resetExpectedSourceForItem(item)
})

watch(
  () =>
    [
      matchedApi.value ? computeApiKey(matchedApi.value) : null,
      matchedApi.value?.examples.length ?? 0,
    ] as const,
  () => {
    if (!expectedSourceKey.value.startsWith('stub:')) return
    const idx = Number(expectedSourceKey.value.slice(5))
    const examples = matchedApi.value?.examples ?? []
    if (!Number.isInteger(idx) || idx < 0 || idx >= examples.length) {
      expectedSourceKey.value = examples.length > 0 ? 'stub:0' : '__manual__'
    }
  },
)

watch(
  () => workspace.activeWorkspaceId,
  () => {
    templatizeOpSeq += 1
    schemaDiffOpSeq += 1
    selectedItemId.value = null
    actionNotice.value = null
    manualCurlFallback.value = ''
    schemaDiffValidationError.value = ''
    traffic.resetForWorkspace()
    if (sourceMode.value === 'persisted' && workspace.activeWorkspaceId) {
      void refreshPersistedLogs()
    }
  },
)

watch(sourceMode, (nextMode) => {
  templatizeOpSeq += 1
  schemaDiffOpSeq += 1
  selectedItemId.value = null
  actionNotice.value = null
  manualCurlFallback.value = ''
  schemaDiffValidationError.value = ''
  traffic.clearSchemaDiff()
  traffic.clearError()
  if (nextMode === 'persisted' && workspace.activeWorkspaceId) {
    void refreshPersistedLogs()
  }
})

watch([protocolFilter, sourceFilter, statusFilter], () => {
  if (sourceMode.value === 'persisted' && workspace.activeWorkspaceId) {
    void refreshPersistedLogs()
  }
})

watch(searchQuery, () => {
  if (sourceMode.value !== 'persisted' || !workspace.activeWorkspaceId) return
  if (persistedSearchDebounce) clearTimeout(persistedSearchDebounce)
  persistedSearchDebounce = setTimeout(() => {
    persistedSearchDebounce = null
    if (sourceMode.value === 'persisted' && workspace.activeWorkspaceId) {
      void refreshPersistedLogs()
    }
  }, 250)
})

function formatTimestamp(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  const ms = String(date.getMilliseconds()).padStart(3, '0')
  return `${hh}:${mm}:${ss}.${ms}`
}

function statusCodeClass(status: number): string {
  if (status >= 200 && status < 300) return 'status-code--ok'
  if (status >= 300 && status < 400) return 'status-code--redirect'
  if (status >= 400 && status < 500) return 'status-code--client'
  if (status >= 500) return 'status-code--server'
  return ''
}

function sourceLabel(sourceRaw: string): string {
  const source = normalizeMatchSource(sourceRaw)
  switch (source) {
    case 'stub':
      return t('workbench.trafficSourceStub')
    case 'proxy':
      return t('workbench.trafficSourceProxy')
    case 'miss':
    default:
      return t('workbench.trafficSourceMiss')
  }
}

function sourceClass(sourceRaw: string): string {
  const source = normalizeMatchSource(sourceRaw)
  switch (source) {
    case 'stub':
      return 'source-pill--stub'
    case 'proxy':
      return 'source-pill--proxy'
    case 'miss':
    default:
      return 'source-pill--miss'
  }
}

function badgeForTraffic(protocolRaw: string, method: string) {
  return protocolDisplayBadge(normalizeProtocol(protocolRaw), method)
}

function selectItem(id: string): void {
  selectedItemId.value = id
}

function handleTogglePause(): void {
  if (workbench.liveTrafficPaused) {
    const hadBuffered = pausedBufferCount.value > 0
    workbench.setLiveTrafficPaused(false)
    if (hadBuffered) {
      showNotice('success', t('traffic.resumedNotice'))
    }
  } else {
    workbench.setLiveTrafficPaused(true)
  }
}

function handleClearLive(): void {
  workbench.clearLiveTraffic()
  if (sourceMode.value === 'live') {
    selectedItemId.value = null
    traffic.clearSchemaDiff()
  }
}

async function handleClearPersistedLogs(): Promise<void> {
  if (!workspace.activeWorkspaceId || traffic.clearingLogs) return
  if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
    if (!window.confirm(t('traffic.confirmClearPersisted'))) return
  }
  const removed = await traffic.clearPersistedLogs()
  if (!traffic.lastError) {
    selectedItemId.value = null
    traffic.clearSchemaDiff()
    if (removed >= 0) {
      actionNotice.value = null
    }
  }
}

function handleResetFilters(): void {
  protocolFilter.value = 'all'
  sourceFilter.value = 'all'
  statusFilter.value = 'all'
  searchQuery.value = ''
}

async function handleCopyCurl(): Promise<void> {
  const item = selectedItem.value
  if (!item) return
  const baseUrl = item.port > 0 ? undefined : workspace.activeWorkspaceId ? workspace.activeBaseUrl : undefined
  const curlText = buildTrafficCurl(item, baseUrl)
  manualCurlFallback.value = ''

  try {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      manualCurlFallback.value = curlText
      return
    }
    await navigator.clipboard.writeText(curlText)
    copiedCurl.value = true
    if (copiedCurlTimer) clearTimeout(copiedCurlTimer)
    copiedCurlTimer = setTimeout(() => {
      copiedCurl.value = false
      copiedCurlTimer = null
    }, 1800)
  } catch {
    manualCurlFallback.value = curlText
  }
}

async function handleCopyPayload(target: 'request' | 'response'): Promise<void> {
  const text = target === 'request' ? displayedRequestBody.value : displayedResponseBody.value
  if (!text) return
  try {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return
    await navigator.clipboard.writeText(text)
    copiedPayloadTarget.value = target
    if (copiedPayloadTimer) clearTimeout(copiedPayloadTimer)
    copiedPayloadTimer = setTimeout(() => {
      copiedPayloadTarget.value = null
      copiedPayloadTimer = null
    }, 1800)
  } catch {
    // Clipboard unavailable in restricted WebView/headless environments.
  }
}

function saveStubToWorkspace(
  item: TrafficRecordItem,
  basePrefix: string,
  overrideResponseBody?: string,
): { api: ApiSpec; stub: ExampleStub } | null {
  const wsId = workspace.activeWorkspaceId
  if (!wsId || !workspace.draftProject) {
    showNotice('danger', t('traffic.noWorkspaceActionHint'))
    return null
  }

  const existingApi = findMatchedApi(item)
  const existingNames = new Set((existingApi?.examples ?? []).map((ex) => ex.name))
  const stubName = buildUniqueId(`${basePrefix} ${item.status_code}`, existingNames)
  const stub = buildStubFromTraffic(item, stubName, overrideResponseBody)
  stub.sort_order = (existingApi?.examples.length ?? 0) + 1

  let savedApi: ApiSpec | null = null
  if (existingApi) {
    const oldKey = computeApiKey(existingApi)
    const nextApi = cloneValue(existingApi)
    if (nextApi.examples.length === 0) {
      stub.is_default = true
    }
    nextApi.examples.push(stub)
    savedApi = workspace.upsertApi(nextApi, oldKey)
  } else {
    const proto = normalizeProtocol(item.protocol)
    const newApi = createDefaultApiSpec(proto)
    newApi.method = item.method.trim().toUpperCase() || defaultMethodForProtocol(proto)
    const routePath = stripQueryAndOrigin(item.path)
    newApi.path = routePath
    newApi.name = routePath
    if (proto === 'grpc') {
      const segs = routePath.split('/').filter(Boolean)
      const service =
        segs.length >= 2 ? segs[segs.length - 2] : segs[0] || 'demo.Service'
      const methodName = segs.length >= 2 ? segs[segs.length - 1] : 'UnaryCall'
      newApi.grpc = {
        proto_asset_key: '',
        service,
        method_name: methodName,
        call_type: 'unary',
        use_reflection: false,
      }
    }
    stub.is_default = true
    stub.sort_order = 1
    newApi.examples = [stub]
    savedApi = workspace.upsertApi(newApi)
  }

  if (!savedApi) return null

  workbench.selectMockApiKey(computeApiKey(savedApi))
  return { api: savedApi, stub }
}

function handleSaveAsStub(): void {
  const item = selectedItem.value
  if (!item) return
  const saved = saveStubToWorkspace(item, 'Recorded')
  if (saved) {
    showNotice(
      'success',
      t('traffic.stubSavedMsg', { stub: saved.stub.name, api: saved.api.path }),
      saved.api,
    )
  }
}

async function handleTemplatizeAsStub(): Promise<void> {
  const item = selectedItem.value
  const parsedJson = actualResponseJson.value
  if (!item || parsedJson === null) return
  if (!workspace.activeWorkspaceId) {
    showNotice('danger', t('traffic.noWorkspaceActionHint'))
    return
  }

  const originItemId = item.id
  const originWsId = workspace.activeWorkspaceId
  const seq = ++templatizeOpSeq
  const templatized = await traffic.templatizePayload(parsedJson)
  if (
    isUnmounted ||
    seq !== templatizeOpSeq ||
    selectedItemId.value !== originItemId ||
    workspace.activeWorkspaceId !== originWsId
  ) {
    return
  }
  if (templatized === null) return

  const formatted = JSON.stringify(templatized, null, 2)
  const saved = saveStubToWorkspace(item, 'Templatized', formatted)
  if (saved) {
    showNotice(
      'success',
      t('traffic.templatizedStubSavedMsg', { stub: saved.stub.name, api: saved.api.path }),
      saved.api,
    )
  }
}

function handleReplayInApiCaller(): void {
  const item = selectedItem.value
  if (!item) return
  openTrafficItemInApiCaller(item)
}

function handleOpenSavedApi(api: ApiSpec): void {
  const wsId = workspace.activeWorkspaceId
  if (!wsId) return
  workbench.selectMockApiKey(computeApiKey(api))
  workbench.setActiveModule('mock_service')
}

async function handleRunSchemaDiff(): Promise<void> {
  schemaDiffValidationError.value = ''
  const item = selectedItem.value
  const actualJson = actualResponseJson.value
  if (!item || actualJson === null) {
    traffic.clearSchemaDiff()
    schemaDiffValidationError.value = t('traffic.schemaDiffActualNotJson')
    return
  }

  let expectedJson: JsonValue
  if (expectedSourceKey.value.startsWith('stub:')) {
    const idx = Number(expectedSourceKey.value.slice(5))
    const stub = Number.isInteger(idx) ? matchedApi.value?.examples[idx] : undefined
    if (!stub) {
      traffic.clearSchemaDiff()
      expectedSourceKey.value =
        (matchedApi.value?.examples.length ?? 0) > 0 ? 'stub:0' : '__manual__'
      schemaDiffValidationError.value = t('traffic.schemaDiffStubUnavailable')
      return
    }
    const parsedStub = tryParseJsonText(stub.response_body)
    if (parsedStub === null) {
      traffic.clearSchemaDiff()
      schemaDiffValidationError.value = t('traffic.schemaDiffInvalidExpectedJson')
      return
    }
    expectedJson = inferCompactSchema(parsedStub)
  } else {
    const parsedManual = tryParseJsonText(manualExpectedJson.value)
    if (parsedManual === null) {
      traffic.clearSchemaDiff()
      schemaDiffValidationError.value = t('traffic.schemaDiffInvalidExpectedJson')
      return
    }
    expectedJson = autoInferManualSchema.value
      ? inferCompactSchema(parsedManual, { preserveCompactKeywords: true })
      : parsedManual
  }

  const originItemId = item.id
  const originWsId = workspace.activeWorkspaceId
  const seq = ++schemaDiffOpSeq
  const res = await traffic.computeSchemaDiff(expectedJson, actualJson, reportExtraFields.value)
  if (
    res !== null &&
    (isUnmounted ||
      seq !== schemaDiffOpSeq ||
      selectedItemId.value !== originItemId ||
      workspace.activeWorkspaceId !== originWsId)
  ) {
    traffic.clearSchemaDiff()
  }
}

function diffKindLabel(kind: SchemaDiffKind): string {
  if (kind === 'missing_field') return t('traffic.schemaDiffMissing')
  if (kind === 'type_mismatch') return t('traffic.schemaDiffTypeMismatch')
  return t('traffic.schemaDiffExtra')
}

function diffKindBadgeClass(kind: SchemaDiffKind): string {
  if (kind === 'missing_field') return 'sm-pill-badge--danger'
  if (kind === 'type_mismatch') return 'sm-pill-badge--warning'
  return 'sm-pill-badge--accent'
}

onBeforeUnmount(() => {
  isUnmounted = true
  templatizeOpSeq += 1
  schemaDiffOpSeq += 1
  traffic.clearSchemaDiff()
  if (copiedCurlTimer) clearTimeout(copiedCurlTimer)
  if (copiedPayloadTimer) clearTimeout(copiedPayloadTimer)
  if (noticeTimer) clearTimeout(noticeTimer)
  if (persistedSearchDebounce) clearTimeout(persistedSearchDebounce)
})
</script>

<template>
  <div class="sm-traffic-shell">
    <!-- Drawer Header Bar -->
    <div class="sm-traffic-header">
      <div class="sm-traffic-header-left">
        <Activity :size="14" class="sm-traffic-title-icon" />
        <span class="sm-traffic-title">{{ t('traffic.title') }}</span>

        <div class="sm-traffic-mode-group" role="tablist" :aria-label="t('traffic.title')">
          <button
            type="button"
            role="tab"
            class="sm-traffic-mode-btn"
            :class="{ 'is-active': sourceMode === 'live' }"
            :aria-selected="sourceMode === 'live'"
            @click="sourceMode = 'live'"
          >
            <Radio :size="11" />
            <span>{{ t('traffic.modeLive') }}</span>
          </button>
          <button
            type="button"
            role="tab"
            class="sm-traffic-mode-btn"
            :class="{ 'is-active': sourceMode === 'persisted' }"
            :aria-selected="sourceMode === 'persisted'"
            @click="sourceMode = 'persisted'"
          >
            <Database :size="11" />
            <span>{{ t('traffic.modePersisted') }}</span>
          </button>
        </div>

        <span class="sm-traffic-count sm-mono">
          {{
            sourceMode === 'live'
              ? t('traffic.countLive', { shown: filteredItems.length, total: rawItems.length })
              : t('traffic.countPersisted', { shown: filteredItems.length })
          }}
        </span>
      </div>

      <div class="sm-traffic-header-right">
        <template v-if="sourceMode === 'live'">
          <button
            type="button"
            class="sm-btn sm-btn--sm"
            :class="workbench.liveTrafficPaused ? 'sm-btn--primary' : ''"
            @click="handleTogglePause"
          >
            <Play v-if="workbench.liveTrafficPaused" :size="12" />
            <Pause v-else :size="12" />
            <span>{{ workbench.liveTrafficPaused ? t('traffic.resume') : t('traffic.pause') }}</span>
            <span
              v-if="workbench.liveTrafficPaused && pausedBufferCount > 0"
              class="sm-subtab-count"
            >
              +{{ pausedBufferCount }}
            </span>
          </button>

          <button
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--sm"
            :disabled="workbench.liveTraffic.length === 0 && workbench.bufferedLiveTraffic.length === 0"
            @click="handleClearLive"
          >
            <Trash2 :size="12" />
            <span>{{ t('traffic.clear') }}</span>
          </button>
        </template>

        <template v-else>
          <button
            type="button"
            class="sm-btn sm-btn--sm"
            :disabled="!workspace.activeWorkspaceId || traffic.loadingLogs"
            @click="refreshPersistedLogs"
          >
            <RefreshCw :size="12" :class="{ 'sm-spin': traffic.loadingLogs }" />
            <span>{{ t('traffic.refresh') }}</span>
          </button>

          <button
            type="button"
            class="sm-btn sm-btn--danger sm-btn--sm"
            :disabled="
              !workspace.activeWorkspaceId ||
              traffic.clearingLogs ||
              traffic.persistedLogs.length === 0
            "
            @click="handleClearPersistedLogs"
          >
            <Trash2 :size="12" />
            <span>{{ t('traffic.clearPersisted') }}</span>
          </button>
        </template>

        <button
          type="button"
          class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
          :aria-label="t('workbench.tabClose')"
          @click="workbench.toggleTrafficDrawer(false)"
        >
          <X :size="13" />
        </button>
      </div>
    </div>

    <!-- Paused Buffer Notice -->
    <div
      v-if="sourceMode === 'live' && workbench.liveTrafficPaused"
      class="sm-traffic-banner sm-traffic-banner--warning"
    >
      <div class="sm-traffic-banner-msg">
        <Pause :size="12" />
        <span>
          {{ t('traffic.pausedBanner', { n: pausedBufferCount }) }}
          <template v-if="workbench.pausedDroppedCount > 0">
            {{ t('traffic.pausedOverflow', { n: workbench.pausedDroppedCount }) }}
          </template>
        </span>
      </div>
      <button type="button" class="sm-btn sm-btn--sm" @click="handleTogglePause">
        <Play :size="11" />
        <span>{{ t('traffic.resume') }}</span>
      </button>
    </div>

    <!-- Host / Store Error Banner -->
    <div
      v-if="traffic.lastError"
      class="sm-traffic-banner sm-traffic-banner--danger"
      role="alert"
    >
      <div class="sm-traffic-banner-msg">
        <XCircle :size="13" />
        <span>{{ formatHostError(traffic.lastError, workbench.locale) }}</span>
      </div>
      <button
        type="button"
        class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
        :aria-label="t('traffic.dismissError')"
        @click="traffic.clearError()"
      >
        <X :size="12" />
      </button>
    </div>

    <!-- Action Success / Validation Banner -->
    <div
      v-if="actionNotice"
      class="sm-traffic-banner"
      :class="
        actionNotice.tone === 'success'
          ? 'sm-traffic-banner--success'
          : 'sm-traffic-banner--danger'
      "
    >
      <div class="sm-traffic-banner-msg">
        <CheckCircle2 v-if="actionNotice.tone === 'success'" :size="13" />
        <AlertTriangle v-else :size="13" />
        <span>{{ actionNotice.text }}</span>
      </div>
      <div class="sm-traffic-banner-actions">
        <button
          v-if="actionNotice.api"
          type="button"
          class="sm-btn sm-btn--sm"
          @click="handleOpenSavedApi(actionNotice.api)"
        >
          <ExternalLink :size="11" />
          <span>{{ t('traffic.openApiTabBtn') }}</span>
        </button>
        <button
          type="button"
          class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
          :aria-label="t('traffic.dismissError')"
          @click="actionNotice = null"
        >
          <X :size="12" />
        </button>
      </div>
    </div>

    <!-- Clipboard Fallback Banner -->
    <div v-if="manualCurlFallback" class="sm-traffic-banner sm-traffic-banner--warning">
      <div class="sm-traffic-banner-msg sm-traffic-curl-fallback">
        <span>{{ t('traffic.copyCurlFailed') }}</span>
        <input
          type="text"
          readonly
          :value="manualCurlFallback"
          class="sm-input sm-mono sm-traffic-curl-input"
          @focus="($event.target as HTMLInputElement).select()"
        />
      </div>
      <button
        type="button"
        class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
        :aria-label="t('traffic.dismissError')"
        @click="manualCurlFallback = ''"
      >
        <X :size="12" />
      </button>
    </div>

    <!-- Four-Dimensional Filter Bar -->
    <div class="sm-traffic-filters">
      <SmSelect
        class="sm-traffic-filter-select"
        :model-value="protocolFilter"
        :options="protocolFilterOptions"
        :aria-label="t('traffic.filterAllProtocols')"
        :menu-min-width="136"
        @change="protocolFilter = $event as ProtocolKind | 'all'"
      />

      <SmSelect
        class="sm-traffic-filter-select"
        :model-value="sourceFilter"
        :options="sourceFilterOptions"
        :aria-label="t('traffic.filterAllSources')"
        :menu-min-width="136"
        @change="sourceFilter = $event as MockMatchSource | 'all'"
      />

      <SmSelect
        class="sm-traffic-filter-select"
        :model-value="statusFilter"
        :options="statusFilterOptions"
        :aria-label="t('traffic.filterAllStatuses')"
        :menu-min-width="128"
        @change="statusFilter = $event as TrafficStatusGroup"
      />

      <div class="sm-traffic-search-wrap">
        <Search :size="12" class="sm-traffic-search-icon" />
        <input
          v-model="searchQuery"
          type="text"
          class="sm-input sm-traffic-search-input"
          :placeholder="t('traffic.searchPlaceholder')"
          @keydown.enter="sourceMode === 'persisted' && refreshPersistedLogs()"
        />
      </div>

      <button
        v-if="hasActiveFilters"
        type="button"
        class="sm-btn sm-btn--ghost sm-btn--sm"
        @click="handleResetFilters"
      >
        {{ t('traffic.resetFilters') }}
      </button>
    </div>

    <!-- Main Body -->
    <div class="sm-traffic-content">
      <!-- No Workspace in Persisted Mode -->
      <div
        v-if="sourceMode === 'persisted' && !workspace.activeWorkspaceId"
        class="sm-empty-state sm-traffic-empty"
      >
        <Database :size="20" class="sm-traffic-empty-icon" />
        <span>{{ t('traffic.noWorkspacePersisted') }}</span>
      </div>

      <!-- Loading Persisted Logs -->
      <div
        v-else-if="sourceMode === 'persisted' && traffic.loadingLogs && rawItems.length === 0"
        class="sm-empty-state sm-traffic-empty"
      >
        <RefreshCw :size="18" class="sm-traffic-empty-icon sm-spin" />
        <span>{{ t('traffic.loadingLogs') }}</span>
      </div>

      <!-- Empty Raw List -->
      <div v-else-if="rawItems.length === 0" class="sm-empty-state sm-traffic-empty">
        <Radio :size="20" class="sm-traffic-empty-icon" />
        <span>{{ sourceMode === 'live' ? t('traffic.empty') : t('traffic.persistedEmpty') }}</span>
        <button
          v-if="hasActiveFilters"
          type="button"
          class="sm-btn sm-btn--sm"
          @click="handleResetFilters"
        >
          {{ t('traffic.resetFilters') }}
        </button>
      </div>

      <!-- Split Table + Detail Inspector -->
      <div v-else class="sm-traffic-split">
        <!-- Left List -->
        <div class="sm-traffic-list-pane sm-scroll">
          <div v-if="filteredItems.length === 0" class="sm-empty-state sm-traffic-empty">
            <span>{{ t('traffic.filteredEmpty') }}</span>
            <button
              v-if="hasActiveFilters"
              type="button"
              class="sm-btn sm-btn--sm"
              @click="handleResetFilters"
            >
              {{ t('traffic.resetFilters') }}
            </button>
          </div>

          <table v-else class="sm-table sm-traffic-table">
            <thead>
              <tr>
                <th class="sm-traffic-col-time">{{ t('workbench.trafficTime') }}</th>
                <th class="sm-traffic-col-method">{{ t('workbench.trafficMethod') }}</th>
                <th class="sm-traffic-col-path">{{ t('workbench.trafficPath') }}</th>
                <th class="sm-traffic-col-status">{{ t('workbench.trafficStatus') }}</th>
                <th class="sm-traffic-col-source">{{ t('workbench.trafficSource') }}</th>
                <th class="sm-traffic-col-latency">{{ t('workbench.trafficLatency') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="item in filteredItems"
                :key="item.id"
                class="sm-traffic-row"
                :class="{ 'is-selected': item.id === selectedItemId }"
                tabindex="0"
                :aria-selected="item.id === selectedItemId"
                @click="selectItem(item.id)"
                @keydown.enter.prevent="selectItem(item.id)"
                @keydown.space.prevent="selectItem(item.id)"
              >
                <td class="sm-traffic-col-time sm-mono" :title="item.timestamp_utc">
                  {{ formatTimestamp(item.timestamp_utc) }}
                </td>
                <td class="sm-traffic-col-method">
                  <span
                    class="sm-proto-badge sm-proto-badge--sm"
                    :class="`sm-proto-badge--${badgeForTraffic(item.protocol, item.method).tone}`"
                  >
                    {{ badgeForTraffic(item.protocol, item.method).label }}
                  </span>
                </td>
                <td class="sm-traffic-col-path sm-mono" :title="item.path">
                  <span class="sm-traffic-path-ellipsis">{{ item.path }}</span>
                </td>
                <td class="sm-traffic-col-status sm-mono">
                  <span :class="statusCodeClass(item.status_code)">{{ item.status_code }}</span>
                </td>
                <td class="sm-traffic-col-source">
                  <span class="sm-traffic-source-pill" :class="sourceClass(item.match_source)">
                    {{ sourceLabel(item.match_source) }}
                  </span>
                </td>
                <td class="sm-traffic-col-latency sm-mono">{{ formatDurationMs(item.latency_ms) }}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Right Detail Inspector -->
        <div class="sm-traffic-inspector">
          <div v-if="!selectedItem" class="sm-empty-state sm-traffic-empty">
            <Activity :size="20" class="sm-traffic-empty-icon" />
            <span class="sm-traffic-select-hint">{{ t('traffic.selectPrompt') }}</span>
          </div>

          <template v-else>
            <!-- Action Bar -->
            <div class="sm-traffic-action-bar">
              <div class="sm-traffic-action-summary">
                <span
                  class="sm-proto-badge sm-proto-badge--sm"
                  :class="`sm-proto-badge--${badgeForTraffic(selectedItem.protocol, selectedItem.method).tone}`"
                >
                  {{ badgeForTraffic(selectedItem.protocol, selectedItem.method).label }}
                </span>
                <span class="sm-mono sm-traffic-action-path" :title="selectedItem.path">
                  {{ selectedItem.path }}
                </span>
              </div>

              <div class="sm-traffic-action-btns">
                <button type="button" class="sm-btn sm-btn--sm" @click="handleCopyCurl">
                  <Check v-if="copiedCurl" :size="12" />
                  <Copy v-else :size="12" />
                  <span>{{ copiedCurl ? t('traffic.copiedCurl') : t('traffic.copyCurl') }}</span>
                </button>

                <button
                  type="button"
                  class="sm-btn sm-btn--sm"
                  data-testid="replay-in-api-caller-btn"
                  @click="handleReplayInApiCaller"
                >
                  <Send :size="12" />
                  <span>{{ t('traffic.replayInApiCaller') }}</span>
                </button>

                <button
                  type="button"
                  class="sm-btn sm-btn--sm"
                  :disabled="!workspace.activeWorkspaceId"
                  :title="
                    workspace.activeWorkspaceId
                      ? t('traffic.saveAsStub')
                      : t('traffic.noWorkspaceActionHint')
                  "
                  @click="handleSaveAsStub"
                >
                  <Wand2 :size="12" />
                  <span>{{ t('traffic.saveAsStub') }}</span>
                </button>

                <button
                  type="button"
                  class="sm-btn sm-btn--primary sm-btn--sm"
                  :disabled="
                    !workspace.activeWorkspaceId || !canTemplatizeSelected || traffic.templatizing
                  "
                  :title="
                    !workspace.activeWorkspaceId
                      ? t('traffic.noWorkspaceActionHint')
                      : !canTemplatizeSelected
                        ? t('traffic.templatizeNoJson')
                        : t('traffic.templatizeAsStub')
                  "
                  @click="handleTemplatizeAsStub"
                >
                  <Sparkles :size="12" />
                  <span>
                    {{
                      traffic.templatizing
                        ? t('traffic.templatizing')
                        : t('traffic.templatizeAsStub')
                    }}
                  </span>
                </button>
              </div>
            </div>

            <!-- Inspector Sub-Tabs -->
            <div class="sm-subtabs sm-traffic-subtabs">
              <button
                type="button"
                class="sm-subtab"
                :class="{ 'is-active': inspectorTab === 'overview' }"
                @click="inspectorTab = 'overview'"
              >
                <span>{{ t('traffic.tabOverview') }}</span>
              </button>
              <button
                type="button"
                class="sm-subtab"
                :class="{ 'is-active': inspectorTab === 'request' }"
                @click="inspectorTab = 'request'"
              >
                <span>{{ t('traffic.tabRequest') }}</span>
              </button>
              <button
                type="button"
                class="sm-subtab"
                :class="{ 'is-active': inspectorTab === 'response' }"
                @click="inspectorTab = 'response'"
              >
                <span>{{ t('traffic.tabResponse') }}</span>
              </button>
              <button
                type="button"
                class="sm-subtab"
                :class="{ 'is-active': inspectorTab === 'schema_diff' }"
                @click="inspectorTab = 'schema_diff'"
              >
                <span>{{ t('traffic.tabSchemaDiff') }}</span>
                <span v-if="traffic.schemaDiffResult" class="sm-subtab-count">
                  {{ traffic.schemaDiffResult.diff_count }}
                </span>
              </button>
            </div>

            <!-- Inspector Body -->
            <div class="sm-traffic-inspector-body sm-scroll">
              <!-- Tab 1: Overview & Headers -->
              <div v-if="inspectorTab === 'overview'" class="sm-traffic-tab-stack">
                <div class="sm-traffic-meta-grid">
                  <div class="sm-traffic-meta-cell">
                    <span class="sm-traffic-meta-label">{{ t('traffic.fieldTime') }}</span>
                    <span class="sm-traffic-meta-val sm-mono">{{ selectedItem.timestamp_utc }}</span>
                  </div>
                  <div class="sm-traffic-meta-cell">
                    <span class="sm-traffic-meta-label">{{ t('traffic.fieldProtocol') }}</span>
                    <span class="sm-traffic-meta-val sm-mono">
                      {{ selectedItem.protocol.toUpperCase() }} / {{ selectedItem.method }}
                    </span>
                  </div>
                  <div class="sm-traffic-meta-cell sm-traffic-meta-cell--wide">
                    <span class="sm-traffic-meta-label">{{ t('traffic.fieldPath') }}</span>
                    <span class="sm-traffic-meta-val sm-mono">{{ selectedItem.path }}</span>
                  </div>
                  <div class="sm-traffic-meta-cell">
                    <span class="sm-traffic-meta-label">{{ t('traffic.fieldPort') }}</span>
                    <span class="sm-traffic-meta-val sm-mono">:{{ selectedItem.port }}</span>
                  </div>
                  <div class="sm-traffic-meta-cell">
                    <span class="sm-traffic-meta-label">{{ t('traffic.fieldStatus') }}</span>
                    <span
                      class="sm-traffic-meta-val sm-mono"
                      :class="statusCodeClass(selectedItem.status_code)"
                    >
                      {{ selectedItem.status_code }}
                    </span>
                  </div>
                  <div class="sm-traffic-meta-cell">
                    <span class="sm-traffic-meta-label">{{ t('traffic.fieldLatency') }}</span>
                    <span class="sm-traffic-meta-val sm-mono">{{ formatDurationMs(selectedItem.latency_ms) }}</span>
                  </div>
                  <div class="sm-traffic-meta-cell">
                    <span class="sm-traffic-meta-label">{{ t('traffic.fieldSource') }}</span>
                    <span class="sm-traffic-meta-val">
                      <span
                        class="sm-traffic-source-pill"
                        :class="sourceClass(selectedItem.match_source)"
                      >
                        {{ sourceLabel(selectedItem.match_source) }}
                      </span>
                    </span>
                  </div>
                  <div class="sm-traffic-meta-cell">
                    <span class="sm-traffic-meta-label">{{ t('traffic.fieldMatchedApi') }}</span>
                    <span class="sm-traffic-meta-val sm-mono sm-traffic-inline-action">
                      <span>{{ selectedItem.matched_api_key ?? '-' }}</span>
                      <button
                        v-if="matchedApi"
                        type="button"
                        class="sm-btn sm-btn--ghost sm-btn--sm"
                        :title="t('traffic.openApiTabBtn')"
                        @click="handleOpenSavedApi(matchedApi)"
                      >
                        <ExternalLink :size="11" />
                      </button>
                    </span>
                  </div>
                  <div class="sm-traffic-meta-cell">
                    <span class="sm-traffic-meta-label">{{ t('traffic.fieldMatchedStub') }}</span>
                    <span class="sm-traffic-meta-val sm-mono">
                      {{ selectedItem.matched_example_name ?? '-' }}
                    </span>
                  </div>
                  <div class="sm-traffic-meta-cell">
                    <span class="sm-traffic-meta-label">{{ t('traffic.fieldClientIp') }}</span>
                    <span class="sm-traffic-meta-val sm-mono">{{ derivedClientIp ?? '-' }}</span>
                  </div>
                  <div class="sm-traffic-meta-cell">
                    <span class="sm-traffic-meta-label">{{ t('traffic.fieldTraceId') }}</span>
                    <span class="sm-traffic-meta-val sm-mono">{{ derivedTraceId ?? '-' }}</span>
                  </div>
                </div>

                <div class="sm-traffic-headers-section">
                  <div class="sm-traffic-subhead">{{ t('traffic.reqHeadersTitle') }}</div>
                  <div v-if="requestHeaderEntries.length === 0" class="sm-traffic-muted-note">
                    {{ t('traffic.noHeaders') }}
                  </div>
                  <table v-else class="sm-table sm-traffic-kv-table">
                    <tbody>
                      <tr v-for="[key, val] in requestHeaderEntries" :key="key">
                        <td class="sm-mono sm-traffic-kv-key">{{ key }}</td>
                        <td class="sm-mono sm-traffic-kv-val">{{ val }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>

                <div class="sm-traffic-headers-section">
                  <div class="sm-traffic-subhead">{{ t('traffic.resHeadersTitle') }}</div>
                  <div v-if="responseHeaderEntries.length === 0" class="sm-traffic-muted-note">
                    {{ t('traffic.noHeaders') }}
                  </div>
                  <table v-else class="sm-table sm-traffic-kv-table">
                    <tbody>
                      <tr v-for="[key, val] in responseHeaderEntries" :key="key">
                        <td class="sm-mono sm-traffic-kv-key">{{ key }}</td>
                        <td class="sm-mono sm-traffic-kv-val">{{ val }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>

              <!-- Tab 2: Request Preview -->
              <div v-else-if="inspectorTab === 'request'" class="sm-traffic-tab-stack">
                <div class="sm-traffic-headers-section">
                  <div class="sm-traffic-subhead">
                    {{ t('traffic.queryParamsTitle') }}
                    <span v-if="parsedQueryParams.length > 0" class="sm-subtab-count">
                      {{ parsedQueryParams.length }}
                    </span>
                  </div>
                  <div v-if="parsedQueryParams.length === 0" class="sm-traffic-muted-note">
                    {{ t('traffic.noQueryParams') }}
                  </div>
                  <table v-else class="sm-table sm-traffic-kv-table">
                    <tbody>
                      <tr v-for="param in parsedQueryParams" :key="param.id">
                        <td class="sm-mono sm-traffic-kv-key">{{ param.key }}</td>
                        <td class="sm-mono sm-traffic-kv-val">{{ param.value }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>

                <div class="sm-traffic-payload-bar">
                  <div class="sm-traffic-payload-meta">
                    <span class="sm-traffic-subhead">{{ t('traffic.requestBodyTitle') }}</span>
                    <span class="sm-pill-badge">{{ formatBytes(requestPayloadBytes) }}</span>
                    <span v-if="requestContentType" class="sm-pill-badge">
                      {{ requestContentType }}
                    </span>
                  </div>
                  <div class="sm-traffic-payload-actions">
                    <div class="sm-traffic-mode-group">
                      <button
                        type="button"
                        class="sm-traffic-mode-btn"
                        :class="{ 'is-active': requestBodyMode === 'pretty' }"
                        @click="requestBodyMode = 'pretty'"
                      >
                        {{ t('traffic.prettyMode') }}
                      </button>
                      <button
                        type="button"
                        class="sm-traffic-mode-btn"
                        :class="{ 'is-active': requestBodyMode === 'raw' }"
                        @click="requestBodyMode = 'raw'"
                      >
                        {{ t('traffic.rawMode') }}
                      </button>
                    </div>
                    <button
                      type="button"
                      class="sm-btn sm-btn--ghost sm-btn--sm"
                      :disabled="!displayedRequestBody"
                      @click="handleCopyPayload('request')"
                    >
                      <Check v-if="copiedPayloadTarget === 'request'" :size="11" />
                      <Copy v-else :size="11" />
                      <span>
                        {{
                          copiedPayloadTarget === 'request'
                            ? t('traffic.copiedPayload')
                            : t('traffic.copyPayload')
                        }}
                      </span>
                    </button>
                  </div>
                </div>

                <div v-if="isLargeRequestPayload" class="sm-alert sm-alert--info">
                  <span>
                    {{ t('traffic.largePayloadNotice', { size: formatBytes(requestPayloadBytes) }) }}
                  </span>
                </div>

                <div v-if="!displayedRequestBody" class="sm-traffic-muted-note">
                  {{ t('traffic.emptyBody') }}
                </div>
                <pre
                  v-else
                  class="sm-code-pre sm-scroll sm-traffic-code-pre"
                  v-text="displayedRequestBody"
                />
              </div>

              <!-- Tab 3: Response Preview -->
              <div v-else-if="inspectorTab === 'response'" class="sm-traffic-tab-stack">
                <div class="sm-traffic-payload-bar">
                  <div class="sm-traffic-payload-meta">
                    <span class="sm-traffic-subhead">{{ t('traffic.responseBodyTitle') }}</span>
                    <span class="sm-pill-badge">{{ formatBytes(responsePayloadBytes) }}</span>
                    <span v-if="responseContentType" class="sm-pill-badge">
                      {{ responseContentType }}
                    </span>
                  </div>
                  <div class="sm-traffic-payload-actions">
                    <div class="sm-traffic-mode-group">
                      <button
                        type="button"
                        class="sm-traffic-mode-btn"
                        :class="{ 'is-active': responseBodyMode === 'pretty' }"
                        @click="responseBodyMode = 'pretty'"
                      >
                        {{ t('traffic.prettyMode') }}
                      </button>
                      <button
                        type="button"
                        class="sm-traffic-mode-btn"
                        :class="{ 'is-active': responseBodyMode === 'raw' }"
                        @click="responseBodyMode = 'raw'"
                      >
                        {{ t('traffic.rawMode') }}
                      </button>
                    </div>
                    <button
                      type="button"
                      class="sm-btn sm-btn--ghost sm-btn--sm"
                      :disabled="!displayedResponseBody"
                      @click="handleCopyPayload('response')"
                    >
                      <Check v-if="copiedPayloadTarget === 'response'" :size="11" />
                      <Copy v-else :size="11" />
                      <span>
                        {{
                          copiedPayloadTarget === 'response'
                            ? t('traffic.copiedPayload')
                            : t('traffic.copyPayload')
                        }}
                      </span>
                    </button>
                  </div>
                </div>

                <div v-if="isLargeResponsePayload" class="sm-alert sm-alert--info">
                  <span>
                    {{
                      t('traffic.largePayloadNotice', { size: formatBytes(responsePayloadBytes) })
                    }}
                  </span>
                </div>

                <div v-if="!displayedResponseBody" class="sm-traffic-muted-note">
                  {{ t('traffic.emptyBody') }}
                </div>
                <pre
                  v-else
                  class="sm-code-pre sm-scroll sm-traffic-code-pre"
                  v-text="displayedResponseBody"
                />
              </div>

              <!-- Tab 4: Schema Diff -->
              <div v-else-if="inspectorTab === 'schema_diff'" class="sm-traffic-tab-stack">
                <div v-if="actualResponseJson === null" class="sm-alert sm-alert--warning">
                  <AlertTriangle :size="14" />
                  <span>{{ t('traffic.schemaDiffActualNotJson') }}</span>
                </div>

                <template v-else>
                  <div class="sm-traffic-diff-controls">
                    <label class="sm-field sm-traffic-diff-source">
                      <span class="sm-field-label">{{ t('traffic.schemaDiffExpectedSource') }}</span>
                      <SmSelect
                        v-model="expectedSourceKey"
                        class="sm-traffic-filter-select"
                        :options="expectedSourceOptions"
                        :menu-min-width="220"
                      />
                    </label>

                    <label class="sm-checkbox-label">
                      <input v-model="reportExtraFields" type="checkbox" class="sm-checkbox" />
                      <span>{{ t('traffic.schemaDiffReportExtra') }}</span>
                    </label>

                    <label v-if="expectedSourceKey === '__manual__'" class="sm-checkbox-label">
                      <input v-model="autoInferManualSchema" type="checkbox" class="sm-checkbox" />
                      <span>{{ t('traffic.schemaDiffAutoInfer') }}</span>
                    </label>

                    <button
                      type="button"
                      class="sm-btn sm-btn--primary sm-btn--sm"
                      :disabled="traffic.diffing"
                      @click="handleRunSchemaDiff"
                    >
                      <GitCompare :size="12" />
                      <span>
                        {{
                          traffic.diffing
                            ? t('traffic.schemaDiffRunning')
                            : t('traffic.schemaDiffRun')
                        }}
                      </span>
                    </button>
                  </div>

                  <textarea
                    v-if="expectedSourceKey === '__manual__'"
                    v-model="manualExpectedJson"
                    rows="4"
                    class="sm-textarea sm-mono"
                    :placeholder="t('traffic.schemaDiffManualPlaceholder')"
                  />

                  <div v-if="schemaDiffValidationError" class="sm-alert sm-alert--danger">
                    <XCircle :size="14" />
                    <span>{{ schemaDiffValidationError }}</span>
                  </div>

                  <div v-if="!traffic.schemaDiffResult" class="sm-traffic-muted-note">
                    {{ t('traffic.schemaDiffEmpty') }}
                  </div>

                  <div v-else class="sm-traffic-diff-results">
                    <div
                      class="sm-alert"
                      :class="
                        traffic.schemaDiffResult.clean ? 'sm-alert--success' : 'sm-alert--warning'
                      "
                    >
                      <CheckCircle2 v-if="traffic.schemaDiffResult.clean" :size="14" />
                      <GitCompare v-else :size="14" />
                      <span>
                        {{
                          traffic.schemaDiffResult.clean
                            ? t('traffic.schemaDiffClean')
                            : t('traffic.schemaDiffFound', {
                                n: traffic.schemaDiffResult.diff_count,
                              })
                        }}
                      </span>
                    </div>

                    <table
                      v-if="traffic.schemaDiffResult.diffs.length > 0"
                      class="sm-table sm-traffic-kv-table"
                    >
                      <thead>
                        <tr>
                          <th>{{ t('traffic.schemaDiffPathCol') }}</th>
                          <th>{{ t('traffic.schemaDiffKindCol') }}</th>
                          <th>{{ t('traffic.schemaDiffExpectedCol') }}</th>
                          <th>{{ t('traffic.schemaDiffActualCol') }}</th>
                          <th>{{ t('traffic.schemaDiffMessageCol') }}</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr v-for="(diff, idx) in traffic.schemaDiffResult.diffs" :key="idx">
                          <td class="sm-mono">{{ diff.path }}</td>
                          <td>
                            <span class="sm-pill-badge" :class="diffKindBadgeClass(diff.kind)">
                              {{ diffKindLabel(diff.kind) }}
                            </span>
                          </td>
                          <td class="sm-mono">{{ diff.expected }}</td>
                          <td class="sm-mono">{{ diff.actual }}</td>
                          <td>
                            {{ workbench.locale === 'en-US' ? diff.message_en : diff.message_zh }}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </template>
              </div>
            </div>
          </template>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Activity,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  Download,
  FileDown,
  GitCompare,
  Loader2,
  Play,
  RotateCw,
  Server,
  Sparkles,
  Trash2,
  WrapText,
  X,
  XCircle,
} from 'lucide-vue-next'
import MonacoTemplateEditor from '../MonacoTemplateEditor.vue'
import CodeSnippetPane from './CodeSnippetPane.vue'
import SmSelect from '../common/SmSelect.vue'
import { hostClient, isTauriRuntime } from '../../services/hostClient.ts'
import {
  useDebugStore,
  type DebugResponseTab,
  type TabDebugState,
} from '../../stores/debug.ts'
import { useWorkbenchStore, type SplitDirection } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type {
  ApiSpec,
  AssertionOutcome,
  ExampleStub,
  HttpTimingBreakdown,
  JsonValue,
  SchemaDiffKind,
} from '../../types/host.ts'
import { createDefaultExampleStub, inferCompactSchema } from '../../utils/apiDraft.ts'
import { formatDurationMs } from '../../utils/durationFormat.ts'
import { detectLocalMockNotRunningError, formatHostError } from '../../utils/hostError.ts'
import { parseSetCookieHeaders } from '../../utils/httpDebugHelpers.ts'
import {
  MAX_PREVIEW_HTML_CHARS,
  formatResponseBodyAsync,
  formatResponseBodySync,
  inferResponseLanguage,
  looksLikeJsonText,
  utf8ByteLength,
} from '../../utils/responseBodyFormat.ts'
import type { SmSelectOption } from '../../utils/selectMenu.ts'
import { formatShortcut } from '../../utils/shortcut.ts'

const findShortcut = computed(() => formatShortcut('F'))

const props = withDefaults(
  defineProps<{
    tabId: string
    state: TabDebugState
    api: ApiSpec | null
    theme: 'dark' | 'light'
    collapsed?: boolean
    splitDirection?: SplitDirection
    showSaveToMock?: boolean
  }>(),
  {
    collapsed: false,
    splitDirection: 'vertical',
    showSaveToMock: true,
  },
)

const emit = defineEmits<{
  (event: 'append-stub', stub: ExampleStub): void
  (event: 'toggle-collapse'): void
  (event: 'save-to-mock'): void
  (event: 'retry-request'): void
}>()

const { t } = useI18n()

const expectedSourceOptions = computed<SmSelectOption[]>(() => [
  ...(props.api?.examples ?? []).map((stub, idx) => ({
    value: `stub:${idx}`,
    label: `Stub: ${stub.name} (${stub.status_code})`,
  })),
  { value: '__manual__', label: t('api.schemaDiffManualJson') },
])
const debug = useDebugStore()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()
const startingMock = ref(false)

const mockNotRunningMatch = computed(() =>
  detectLocalMockNotRunningError(props.state.lastError, {
    hasActiveWorkspace: Boolean(workspace.activeWorkspaceId),
    mockRunning: Boolean(workspace.activeMockStatus?.running),
    expectedMockPort: workspace.effectivePort,
    requestUrl: props.state.url,
  }),
)
const isMockRunningNow = computed(() => Boolean(workspace.activeMockStatus?.running))
const errorBannerText = computed(() => {
  if (!props.state.lastError) return ''
  if (mockNotRunningMatch.value && props.state.lastError.code !== 'desktop.mock_not_running') {
    return t('api.mockNotRunningHint', { port: mockNotRunningMatch.value.port })
  }
  return formatHostError(props.state.lastError, workbench.locale)
})

async function handleStartMockAndRetry(): Promise<void> {
  if (startingMock.value) return
  if (isMockRunningNow.value) {
    emit('retry-request')
    return
  }
  startingMock.value = true
  try {
    const status = await workspace.startMock()
    if (status?.running) {
      emit('retry-request')
    }
  } finally {
    startingMock.value = false
  }
}

const MAX_MONACO_CHARS = 2 * 1024 * 1024

const bodyViewMode = ref<'pretty' | 'raw' | 'preview'>('pretty')
const wordWrap = ref<'on' | 'off'>('on')
const copiedNotice = ref(false)
const savedFileNotice = ref<string | null>(null)
const saveFileError = ref('')
const previewBlobUrl = ref<string | null>(null)
const previewMounted = ref(false)
const previewHtmlSrcdoc = shallowRef('')
const previewLoading = ref(false)
const formattedPrettyText = shallowRef('')
const formattingPretty = ref(false)
const responseEditorRef = ref<{
  getScrollTop: () => number
  setScrollTop: (top: number) => void
  layout: () => void
} | null>(null)
const streamFilter = ref('')

// Schema Diff State
const expectedSourceKey = ref('__manual__')
const manualExpectedJson = ref('{\n  \n}')
const reportExtraFields = ref(true)
const autoInferManualSchema = ref(false)

// Templatize Preview Drawer State
const templatizeOpen = ref(false)
const templatizeStubName = ref('')
const templatizeRunning = ref(false)

let templatizeSeq = 0
let formatSeq = 0
let formatAbortController: AbortController | null = null
let formattedCache: { raw: string; ct: string; pretty: string } | null = null
let previewMountRaf: number | null = null
let modeScrollPositions: Record<'pretty' | 'raw', number> = { pretty: 0, raw: 0 }
let copiedTimer: ReturnType<typeof setTimeout> | null = null
let savedFileTimer: ReturnType<typeof setTimeout> | null = null

function cancelPendingFormat(): void {
  formatSeq += 1
  if (formatAbortController) {
    formatAbortController.abort()
    formatAbortController = null
  }
  formattingPretty.value = false
}

function clearFormattedCache(): void {
  cancelPendingFormat()
  formattedCache = null
  formattedPrettyText.value = ''
}

function revokePreviewUrl(): void {
  if (previewBlobUrl.value) {
    URL.revokeObjectURL(previewBlobUrl.value)
    previewBlobUrl.value = null
  }
}

function cancelPreviewMountRaf(): void {
  if (previewMountRaf !== null) {
    cancelAnimationFrame(previewMountRaf)
    previewMountRaf = null
  }
}

function resetPreviewState(): void {
  cancelPreviewMountRaf()
  previewMounted.value = false
  previewHtmlSrcdoc.value = ''
  previewLoading.value = false
  revokePreviewUrl()
}

watch(
  () => props.tabId,
  () => {
    const firstStub = props.api?.examples[0]
    expectedSourceKey.value = firstStub ? 'stub:0' : '__manual__'
    templatizeSeq += 1
    templatizeRunning.value = false
    templatizeOpen.value = false
  },
  { immediate: true },
)

watch(
  () => props.api?.examples.length ?? 0,
  (len) => {
    if (expectedSourceKey.value.startsWith('stub:')) {
      const idx = Number(expectedSourceKey.value.slice(5))
      if (!Number.isInteger(idx) || idx < 0 || idx >= len) {
        expectedSourceKey.value = len > 0 ? 'stub:0' : '__manual__'
      }
    }
  },
)

const hasAnyResponse = computed<boolean>(() =>
  Boolean(
    props.state.httpResult ||
      props.state.graphqlResult ||
      props.state.sseResult ||
      props.state.sseEvents.length > 0 ||
      props.state.sseStreamEntries.length > 0 ||
      props.state.wsResult ||
      props.state.wsHandshakeInfo ||
      props.state.wsFrames.length > 0 ||
      props.state.wsStreamEntries.length > 0 ||
      props.state.grpcResult ||
      props.state.graphqlSchema,
  ),
)

const statusSummary = computed<{
  label: string
  tone: 'success' | 'accent' | 'warning' | 'danger' | 'neutral'
} | null>(() => {
  if (props.state.protocol === 'http' && props.state.httpResult) {
    const code = props.state.httpResult.status
    return { label: `${code}`, tone: statusToneForHttp(code) }
  }
  if (props.state.protocol === 'graphql' && props.state.graphqlResult) {
    const code = props.state.graphqlResult.status
    const hasGqlErr = props.state.graphqlResult.errors.length > 0
    return {
      label: hasGqlErr ? `${code} · ${props.state.graphqlResult.errors.length} err` : `${code}`,
      tone: hasGqlErr ? 'warning' : statusToneForHttp(code),
    }
  }
  if (props.state.protocol === 'sse' && props.state.sseResult) {
    const code = props.state.sseResult.status
    return { label: `SSE ${code}`, tone: statusToneForHttp(code) }
  }
  if (props.state.protocol === 'websocket') {
    if (props.state.wsStatus === 'connected' && props.state.wsHandshakeInfo) {
      return {
        label: `WS ${props.state.wsHandshakeInfo.status_code} · ${t('api.wsConnected')}`,
        tone: 'success',
      }
    }
    if (props.state.wsResult) {
      const code = props.state.wsResult.status_code
      return {
        label: `WS ${code}`,
        tone: code === 101 || (code >= 200 && code < 300) ? 'success' : statusToneForHttp(code),
      }
    }
  }
  if (props.state.protocol === 'grpc' && props.state.grpcResult) {
    const ok = props.state.grpcResult.grpc_status === 0
    return {
      label: `${props.state.grpcResult.grpc_status_name} (${props.state.grpcResult.grpc_status})`,
      tone: ok ? 'success' : 'danger',
    }
  }
  return null
})

function statusToneForHttp(code: number): 'success' | 'accent' | 'warning' | 'danger' | 'neutral' {
  if (code >= 200 && code < 300) return 'success'
  if (code >= 300 && code < 400) return 'accent'
  if (code >= 400 && code < 500) return 'warning'
  if (code >= 500) return 'danger'
  return 'neutral'
}

const totalDurationMs = computed<number | null>(() => {
  if (props.state.protocol === 'http' && props.state.httpResult) {
    return props.state.httpResult.timings.total_ms
  }
  if (props.state.protocol === 'graphql' && props.state.graphqlResult) {
    return props.state.graphqlResult.timings.total_ms
  }
  if (props.state.protocol === 'sse' && props.state.sseResult) {
    return props.state.sseResult.total_ms
  }
  if (props.state.protocol === 'websocket' && props.state.wsResult) {
    return props.state.wsResult.total_ms
  }
  if (props.state.protocol === 'grpc' && props.state.grpcResult) {
    return props.state.grpcResult.total_ms
  }
  return null
})

const timingsBreakdown = computed<HttpTimingBreakdown | null>(() => {
  if (props.state.protocol === 'http' && props.state.httpResult) {
    return props.state.httpResult.timings
  }
  if (props.state.protocol === 'graphql' && props.state.graphqlResult) {
    return props.state.graphqlResult.timings
  }
  return null
})

const timingSegments = computed<
  Array<{ key: string; cls: string; label: string; ms: number; pct: number }>
>(() => {
  const b = timingsBreakdown.value
  if (!b) return []
  const denom = Math.max(
    1,
    b.dns_ms + b.tcp_ms + b.tls_ms + b.ttfb_ms + b.download_ms,
    b.total_ms,
  )
  return [
    { key: 'dns', cls: 'sm-timing-seg--dns', label: t('api.timingDns'), ms: b.dns_ms, pct: (b.dns_ms / denom) * 100 },
    { key: 'tcp', cls: 'sm-timing-seg--tcp', label: t('api.timingTcp'), ms: b.tcp_ms, pct: (b.tcp_ms / denom) * 100 },
    { key: 'tls', cls: 'sm-timing-seg--tls', label: t('api.timingTls'), ms: b.tls_ms, pct: (b.tls_ms / denom) * 100 },
    { key: 'ttfb', cls: 'sm-timing-seg--ttfb', label: t('api.timingTtfb'), ms: b.ttfb_ms, pct: (b.ttfb_ms / denom) * 100 },
    { key: 'download', cls: 'sm-timing-seg--download', label: t('api.timingDownload'), ms: b.download_ms, pct: (b.download_ms / denom) * 100 },
  ]
})

const timingTooltip = computed<string>(() =>
  timingSegments.value.map((s) => `${s.label}: ${formatDurationMs(s.ms)}`).join(' | '),
)

const rawBodyText = computed<string>(() => {
  if (props.state.protocol === 'http' && props.state.httpResult) {
    return props.state.httpResult.body_text
  }
  if (props.state.protocol === 'graphql' && props.state.graphqlResult) {
    if (props.state.graphqlResult.raw_body) {
      return props.state.graphqlResult.raw_body
    }
    return JSON.stringify(
      {
        data: props.state.graphqlResult.data,
        errors: props.state.graphqlResult.errors,
        extensions: props.state.graphqlResult.extensions,
      },
      null,
      2,
    )
  }
  if (props.state.protocol === 'grpc' && props.state.grpcResult) {
    const msgs = props.state.grpcResult.response_messages
    return JSON.stringify(msgs.length === 1 ? msgs[0] : msgs, null, 2)
  }
  if (props.state.protocol === 'sse' && props.state.sseEvents.length > 0) {
    return props.state.sseEvents
      .map((ev) => `${ev.event ? `event: ${ev.event}\n` : ''}data: ${ev.data}`)
      .join('\n\n')
  }
  if (props.state.protocol === 'websocket' && props.state.wsFrames.length > 0) {
    return props.state.wsFrames
      .map((f, i) => `#${i + 1} [${f.frame_type}] ${f.payload}`)
      .join('\n')
  }
  return ''
})

const responseHeadersEntries = computed<Array<[string, string]>>(() => {
  if (props.state.protocol === 'http' && props.state.httpResult) {
    return Object.entries(props.state.httpResult.headers)
  }
  if (props.state.protocol === 'graphql' && props.state.graphqlResult) {
    return Object.entries(props.state.graphqlResult.headers)
  }
  if (props.state.protocol === 'sse' && props.state.sseResult) {
    return Object.entries(props.state.sseResult.headers)
  }
  if (props.state.protocol === 'websocket' && props.state.wsHandshakeInfo) {
    return Object.entries(props.state.wsHandshakeInfo.response_headers)
  }
  if (props.state.protocol === 'websocket' && props.state.wsResult) {
    return Object.entries(props.state.wsResult.response_headers)
  }
  if (props.state.protocol === 'grpc' && props.state.grpcResult) {
    return Object.entries(props.state.grpcResult.response_headers)
  }
  return []
})

const responseContentType = computed<string>(() => {
  if (props.state.protocol === 'http' && props.state.httpResult?.content_type) {
    return props.state.httpResult.content_type.toLowerCase()
  }
  const match = responseHeadersEntries.value.find(([k]) => k.toLowerCase() === 'content-type')
  return (match?.[1] ?? '').toLowerCase()
})

const isLargeBody = computed<boolean>(() => rawBodyText.value.length > MAX_MONACO_CHARS)

const isHtmlPreviewTooLarge = computed<boolean>(
  () => rawBodyText.value.length > MAX_PREVIEW_HTML_CHARS,
)

const hasParsedJsonBody = computed<boolean>(() => {
  if (props.state.protocol === 'http' && props.state.httpResult != null && props.state.httpResult.body_json !== null) {
    return true
  }
  if (props.state.protocol === 'graphql' && props.state.graphqlResult != null && props.state.graphqlResult.data !== null) {
    return true
  }
  if (props.state.protocol === 'grpc' && (props.state.grpcResult?.response_messages.length ?? 0) > 0) {
    return true
  }
  return false
})

const responseMonacoLanguage = computed<string>(() =>
  inferResponseLanguage(rawBodyText.value, responseContentType.value, hasParsedJsonBody.value),
)

const editorBodyText = computed<string>(() => {
  if (bodyViewMode.value === 'pretty') {
    return formattedPrettyText.value || rawBodyText.value
  }
  return rawBodyText.value
})

const previewKind = computed<'image' | 'html' | 'binary'>(() => {
  const ct = responseContentType.value
  if (
    ct.startsWith('image/') &&
    props.state.protocol === 'http' &&
    Boolean(props.state.httpResult?.body_base64)
  ) {
    return 'image'
  }
  if (ct.includes('text/html') || ct.includes('application/xhtml+xml')) {
    return 'html'
  }
  return 'binary'
})

const parsedCookies = computed(() =>
  parseSetCookieHeaders(
    props.state.protocol === 'http' ? (props.state.httpResult?.set_cookies ?? []) : [],
  ),
)

function buildImagePreviewBlobUrl(): void {
  revokePreviewUrl()
  const b64 = props.state.protocol === 'http' ? props.state.httpResult?.body_base64 : null
  if (previewKind.value !== 'image' || !b64) return
  try {
    const mime = responseContentType.value.split(';')[0]?.trim() || 'application/octet-stream'
    const binaryStr = atob(b64)
    const bytes = new Uint8Array(binaryStr.length)
    for (let i = 0; i < binaryStr.length; i += 1) {
      bytes[i] = binaryStr.charCodeAt(i)
    }
    const blob = new Blob([bytes], { type: mime })
    previewBlobUrl.value = URL.createObjectURL(blob)
  } catch {
    previewBlobUrl.value = null
  }
}

function ensurePreviewActivated(): void {
  if (previewMounted.value) return
  const kind = previewKind.value
  if (kind === 'image') {
    buildImagePreviewBlobUrl()
    previewMounted.value = true
    previewLoading.value = false
    return
  }
  if (kind === 'html') {
    if (isHtmlPreviewTooLarge.value) {
      previewMounted.value = true
      previewHtmlSrcdoc.value = ''
      previewLoading.value = false
      return
    }
    const html = rawBodyText.value
    previewLoading.value = true
    cancelPreviewMountRaf()
    previewMountRaf = requestAnimationFrame(() => {
      previewMountRaf = null
      if (
        props.collapsed ||
        props.state.activeResponseTab !== 'body' ||
        bodyViewMode.value !== 'preview'
      ) {
        previewLoading.value = false
        return
      }
      previewHtmlSrcdoc.value = html
      previewMounted.value = true
    })
    return
  }
  previewMounted.value = true
  previewLoading.value = false
}

function ensurePrettyFormatted(): void {
  if (
    props.collapsed ||
    props.state.activeResponseTab !== 'body' ||
    bodyViewMode.value !== 'pretty' ||
    isLargeBody.value
  ) {
    return
  }
  const raw = rawBodyText.value
  const ct = responseContentType.value
  if (!raw) {
    clearFormattedCache()
    return
  }
  if (formattedCache && formattedCache.raw === raw && formattedCache.ct === ct) {
    formattedPrettyText.value = formattedCache.pretty
    formattingPretty.value = false
    return
  }
  cancelPendingFormat()
  const skipJsonValidate = hasParsedJsonBody.value
  if (raw.length < 128 * 1024) {
    const pretty = formatResponseBodySync(raw, ct, skipJsonValidate)
    formattedCache = { raw, ct, pretty }
    formattedPrettyText.value = pretty
    return
  }
  const seq = ++formatSeq
  const controller = new AbortController()
  formatAbortController = controller
  formattingPretty.value = true
  void formatResponseBodyAsync(raw, ct, skipJsonValidate, controller.signal).then((pretty) => {
    if (seq !== formatSeq || controller.signal.aborted) return
    formatAbortController = null
    formattingPretty.value = false
    formattedCache = { raw, ct, pretty }
    formattedPrettyText.value = pretty
  })
}

function switchBodyViewMode(nextMode: 'pretty' | 'raw' | 'preview'): void {
  const prevMode = bodyViewMode.value
  if (prevMode === nextMode) return
  if (prevMode === 'pretty' || prevMode === 'raw') {
    modeScrollPositions[prevMode] = responseEditorRef.value?.getScrollTop() ?? 0
  }
  bodyViewMode.value = nextMode
  if (nextMode === 'pretty') {
    ensurePrettyFormatted()
  } else if (nextMode === 'preview') {
    ensurePreviewActivated()
  }
  if (nextMode === 'pretty' || nextMode === 'raw') {
    const savedScroll = modeScrollPositions[nextMode]
    void nextTick(() => {
      responseEditorRef.value?.layout()
      responseEditorRef.value?.setScrollTop(savedScroll)
    })
  }
}

watch(
  [rawBodyText, () => props.tabId, responseContentType, () => props.state.httpResult],
  () => {
    clearFormattedCache()
    resetPreviewState()
    modeScrollPositions = { pretty: 0, raw: 0 }
    if (!props.collapsed && props.state.activeResponseTab === 'body') {
      if (bodyViewMode.value === 'pretty') {
        ensurePrettyFormatted()
      } else if (bodyViewMode.value === 'preview') {
        ensurePreviewActivated()
      }
      if (bodyViewMode.value !== 'preview') {
        void nextTick(() => {
          responseEditorRef.value?.setScrollTop(0)
        })
      }
    }
  },
  { immediate: true },
)

watch(
  [() => props.state.activeResponseTab, () => props.collapsed],
  ([activeTab, isCollapsed]) => {
    if (isCollapsed || activeTab !== 'body') {
      cancelPendingFormat()
      resetPreviewState()
      return
    }
    if (bodyViewMode.value === 'pretty') {
      ensurePrettyFormatted()
    } else if (bodyViewMode.value === 'preview') {
      ensurePreviewActivated()
    }
    void nextTick(() => {
      responseEditorRef.value?.layout()
    })
  },
)

const displayedBody = computed<string>(() => {
  if (bodyViewMode.value === 'pretty' && !isLargeBody.value) {
    return formattedPrettyText.value || rawBodyText.value
  }
  return rawBodyText.value
})

const payloadBytes = computed<number | null>(() => {
  if (props.state.protocol === 'http' && props.state.httpResult) {
    return props.state.httpResult.body_size_bytes
  }
  const raw = rawBodyText.value
  if (!raw) return null
  return utf8ByteLength(raw)
})

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

const canTemplatize = computed<boolean>(() => {
  if (props.state.protocol === 'http' && props.state.httpResult) {
    if (props.state.httpResult.body_json !== null) return true
    const bodyText = props.state.httpResult.body_text
    if (!looksLikeJsonText(bodyText)) return false
    try {
      JSON.parse(bodyText)
      return true
    } catch {
      return false
    }
  }
  if (props.state.protocol === 'graphql' && props.state.graphqlResult) {
    return props.state.graphqlResult.data !== null
  }
  if (props.state.protocol === 'grpc' && props.state.grpcResult) {
    return props.state.grpcResult.response_messages.length > 0
  }
  return false
})

const grpcTrailersEntries = computed<Array<[string, string]>>(() => {
  if (props.state.protocol === 'grpc' && props.state.grpcResult) {
    return Object.entries(props.state.grpcResult.response_trailers)
  }
  return []
})

const assertionOutcomes = computed<AssertionOutcome[]>(() =>
  props.state.protocol === 'http' && props.state.httpResult
    ? props.state.httpResult.assertions
    : [],
)

const passedAssertionsCount = computed<number>(
  () => assertionOutcomes.value.filter((a) => a.passed).length,
)

function formatStreamTime(ts: number | null): string {
  if (!ts) return '-'
  const d = new Date(ts)
  const p = (n: number, len = 2) => String(n).padStart(len, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}

const streamItems = computed<
  Array<{
    seq: number
    ts: number | null
    dir: 'in' | 'out' | 'system'
    kind: string
    meta: string
    payload: string
  }>
>(() => {
  const q = streamFilter.value.trim().toLowerCase()
  if (props.state.protocol === 'sse') {
    const rows =
      props.state.sseStreamEntries.length > 0
        ? props.state.sseStreamEntries.map((ev) => ({
            seq: ev.seq,
            ts: ev.ts,
            dir: 'in' as const,
            kind: ev.event || 'message',
            meta: ev.id ? `id=${ev.id}` : '',
            payload: ev.data,
          }))
        : props.state.sseEvents
            .map((ev, i) => ({
              seq: i + 1,
              ts: null,
              dir: 'in' as const,
              kind: ev.event || 'message',
              meta: ev.id ? `id=${ev.id}` : '',
              payload: ev.data,
            }))
            .reverse()
    return rows.filter(
      (item) =>
        !q ||
        item.kind.toLowerCase().includes(q) ||
        item.payload.toLowerCase().includes(q),
    )
  }
  const rows =
    props.state.wsStreamEntries.length > 0
      ? props.state.wsStreamEntries.map((entry) => {
          let payload = entry.payload
          if (entry.dir === 'system') {
            if (entry.systemKind === 'connected') payload = t('api.wsConnected')
            else if (entry.systemKind === 'disconnected') payload = t('api.wsDisconnected')
            else if (entry.systemKind === 'abnormal_close') {
              payload = t('api.wsAbnormalClose', { code: entry.closeCode ?? '-' })
            }
          }
          return {
            seq: entry.seq,
            ts: entry.ts,
            dir: entry.dir,
            kind: entry.frame_type,
            meta: '',
            payload,
          }
        })
      : props.state.wsFrames
          .map((f, i) => ({
            seq: i + 1,
            ts: null,
            dir: 'in' as const,
            kind: f.frame_type,
            meta: '',
            payload: f.payload,
          }))
          .reverse()
  return rows.filter(
    (item) =>
      !q ||
      item.kind.toLowerCase().includes(q) ||
      item.payload.toLowerCase().includes(q),
  )
})

const streamTotalCount = computed<number>(() =>
  props.state.protocol === 'sse'
    ? Math.max(props.state.sseStreamEntries.length, props.state.sseEvents.length)
    : Math.max(props.state.wsStreamEntries.length, props.state.wsFrames.length),
)

const isStreamTruncated = computed<boolean>(() =>
  props.state.protocol === 'sse'
    ? Boolean(props.state.sseStreamTruncated || props.state.sseResult?.truncated_by_max_events)
    : props.state.wsStreamTruncated,
)

function streamDirGlyph(dir: 'in' | 'out' | 'system'): string {
  if (dir === 'out') return '↑'
  if (dir === 'in') return '↓'
  return '●'
}

function streamDirLabel(dir: 'in' | 'out' | 'system'): string {
  if (dir === 'out') return t('api.wsDirOut')
  if (dir === 'in') return t('api.wsDirIn')
  return t('api.wsDirSystem')
}

const formattedTemplatizePreview = computed<string>(() => {
  if (props.state.templatizeResult === null) return ''
  return JSON.stringify(props.state.templatizeResult, null, 2)
})

const formattedGraphqlSchema = computed<string>(() => {
  if (!props.state.graphqlSchema) return ''
  return JSON.stringify(props.state.graphqlSchema, null, 2)
})

function setActiveTab(tab: DebugResponseTab): void {
  props.state.activeResponseTab = tab
}

function inferDownloadFilename(): string {
  const ct = responseContentType.value.split(';')[0]?.trim() ?? ''
  const extMap: Record<string, string> = {
    'application/json': 'json',
    'text/html': 'html',
    'text/xml': 'xml',
    'application/xml': 'xml',
    'text/plain': 'txt',
    'text/csv': 'csv',
    'application/pdf': 'pdf',
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/svg+xml': 'svg',
    'application/octet-stream': 'bin',
  }
  const ext = extMap[ct] ?? 'txt'
  let stem = 'response'
  try {
    const rawUrl = props.state.url.trim()
    if (rawUrl) {
      const seg = rawUrl.split('?')[0]?.split('#')[0]?.split('/').filter(Boolean).pop()
      if (seg && /^[A-Za-z0-9._-]+$/.test(seg)) {
        stem = seg.includes('.') ? seg.slice(0, seg.lastIndexOf('.')) : seg
      }
    }
  } catch {
    stem = 'response'
  }
  return `${stem}.${ext}`
}

async function handleSaveResponseToFile(): Promise<void> {
  saveFileError.value = ''
  const defaultName = inferDownloadFilename()
  const base64 =
    props.state.protocol === 'http' ? (props.state.httpResult?.body_base64 ?? null) : null
  const text = rawBodyText.value
  if (!base64 && !text) return

  if (!isTauriRuntime()) {
    try {
      const mime = responseContentType.value.split(';')[0]?.trim() || 'application/octet-stream'
      let blob: Blob
      if (base64) {
        const bin = atob(base64)
        const bytes = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
        blob = new Blob([bytes], { type: mime })
      } else {
        blob = new Blob([text], { type: mime })
      }
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = defaultName
      anchor.click()
      URL.revokeObjectURL(url)
      savedFileNotice.value = t('api.responseDownloaded', { bytes: blob.size })
      if (savedFileTimer) clearTimeout(savedFileTimer)
      savedFileTimer = setTimeout(() => {
        savedFileNotice.value = null
        savedFileTimer = null
      }, 2500)
    } catch (err: unknown) {
      saveFileError.value = formatHostError(err, workbench.locale)
    }
    return
  }

  try {
    const picked = await hostClient.saveFile(defaultName)
    if (!picked) return
    const written = await hostClient.debugSaveResponseFile(picked, base64, base64 ? null : text)
    savedFileNotice.value = t('api.responseDownloaded', { bytes: written })
    if (savedFileTimer) clearTimeout(savedFileTimer)
    savedFileTimer = setTimeout(() => {
      savedFileNotice.value = null
      savedFileTimer = null
    }, 2500)
  } catch (err: unknown) {
    saveFileError.value = formatHostError(err, workbench.locale)
  }
}

async function handleCopyResponse(): Promise<void> {
  let text = displayedBody.value
  if (bodyViewMode.value === 'pretty' && !isLargeBody.value && !formattedCache && rawBodyText.value) {
    text = formatResponseBodySync(
      rawBodyText.value,
      responseContentType.value,
      hasParsedJsonBody.value,
    )
    formattedCache = {
      raw: rawBodyText.value,
      ct: responseContentType.value,
      pretty: text,
    }
    formattedPrettyText.value = text
  }
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
    copiedNotice.value = true
    if (copiedTimer) clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => {
      copiedNotice.value = false
      copiedTimer = null
    }, 1800)
  } catch {
    // Clipboard unavailable in restricted environment.
  }
}

function handleClearStream(): void {
  if (props.state.protocol === 'sse') {
    props.state.sseEvents = []
    props.state.sseStreamEntries = []
    props.state.sseStreamSeq = 0
    props.state.sseStreamTruncated = false
  } else if (props.state.protocol === 'websocket') {
    props.state.wsFrames = []
    props.state.wsStreamEntries = []
    props.state.wsStreamSeq = 0
    props.state.wsStreamTruncated = false
  }
}

async function handleRunSchemaDiff(): Promise<void> {
  let expectedInput: JsonValue | string = manualExpectedJson.value
  if (expectedSourceKey.value.startsWith('stub:') && props.api) {
    const idx = Number(expectedSourceKey.value.slice(5))
    const stub = props.api.examples[idx]
    if (stub) {
      try {
        const parsedSample = JSON.parse(stub.response_body) as JsonValue
        expectedInput = inferCompactSchema(parsedSample)
      } catch {
        // Let debug.runSchemaDiff surface its standard bilingual invalid-JSON error.
        expectedInput = stub.response_body
      }
    }
  } else if (autoInferManualSchema.value) {
    try {
      const parsedSample = JSON.parse(manualExpectedJson.value) as JsonValue
      expectedInput = inferCompactSchema(parsedSample, { preserveCompactKeywords: true })
    } catch {
      expectedInput = manualExpectedJson.value
    }
  }
  await debug.runSchemaDiff(props.tabId, expectedInput, reportExtraFields.value)
}

function diffKindLabel(kind: SchemaDiffKind): string {
  if (kind === 'missing_field') return t('api.schemaDiffMissing')
  if (kind === 'type_mismatch') return t('api.schemaDiffTypeMismatch')
  return t('api.schemaDiffExtra')
}

function diffKindBadgeClass(kind: SchemaDiffKind): string {
  if (kind === 'missing_field') return 'sm-pill-badge--danger'
  if (kind === 'type_mismatch') return 'sm-pill-badge--warning'
  return 'sm-pill-badge--accent'
}

async function handleRunTemplatize(): Promise<void> {
  const originTabId = props.tabId
  const seq = ++templatizeSeq
  templatizeRunning.value = true
  try {
    const res = await debug.runTemplatize(originTabId)
    if (seq !== templatizeSeq || props.tabId !== originTabId) return
    if (res !== null) {
      const nextNum = (props.api?.examples.length ?? 0) + 1
      templatizeStubName.value = `Templatized Stub ${nextNum}`
      templatizeOpen.value = true
    }
  } finally {
    if (seq === templatizeSeq) {
      templatizeRunning.value = false
    }
  }
}

onBeforeUnmount(() => {
  if (copiedTimer) clearTimeout(copiedTimer)
  if (savedFileTimer) clearTimeout(savedFileTimer)
  clearFormattedCache()
  resetPreviewState()
})

function handleConfirmAppendStub(): void {
  if (props.state.templatizeResult === null) return
  const base = createDefaultExampleStub(props.state.protocol, props.api?.examples.length ?? 0)
  base.name = templatizeStubName.value.trim() || base.name
  base.is_default = (props.api?.examples.length ?? 0) === 0
  base.is_recorded = true
  if (props.state.protocol === 'http' && props.state.httpResult) {
    base.status_code = props.state.httpResult.status
  }
  base.response_body = JSON.stringify(props.state.templatizeResult, null, 2)
  base.response_format = 'json'
  emit('append-stub', base)
  templatizeOpen.value = false
}
</script>

<template>
  <Transition name="sm-resp-mode" mode="out-in">
    <!-- Collapsed Horizontal Rail -->
    <button
      v-if="collapsed && splitDirection === 'horizontal'"
      key="rail"
      type="button"
      class="response-collapsed-rail"
      :aria-expanded="false"
      :title="t('api.responseExpand')"
      :aria-label="t('api.responseExpand')"
      @click="emit('toggle-collapse')"
    >
      <ChevronLeft :size="14" class="rail-chevron" />
      <Loader2 v-if="state.running" :size="12" class="spin-icon rail-spinner" />
      <span v-else-if="state.lastError" class="rail-status-dot rail-status-dot--danger" />
      <span
        v-else-if="statusSummary"
        class="rail-status-dot"
        :class="`rail-status-dot--${statusSummary.tone}`"
      />
      <span class="rail-label">{{ t('debug.response') }}</span>
    </button>

    <div v-else key="pane" class="response-pane">
    <!-- Top Response Summary Bar -->
    <div
      class="response-header"
      :class="{ 'response-header--collapsed': collapsed }"
      @click="collapsed && emit('toggle-collapse')"
    >
      <div class="response-metrics">
        <span class="response-title">{{ t('debug.response') }}</span>

        <template v-if="state.running">
          <Loader2 :size="12" class="spin-icon metric-spinner" />
          <span class="metric-item">{{ t('api.sending') }}</span>
        </template>

        <span
          v-else-if="collapsed && state.lastError"
          class="sm-pill-badge sm-pill-badge--danger"
        >
          {{ t('api.responseErrorBadge') }}
        </span>

        <span
          v-if="statusSummary"
          class="sm-pill-badge"
          :class="`sm-pill-badge--${statusSummary.tone}`"
        >
          {{ statusSummary.label }}
        </span>

        <span v-if="totalDurationMs !== null" class="metric-item sm-mono">
          {{ formatDurationMs(totalDurationMs) }}
        </span>

        <span v-if="payloadBytes !== null" class="metric-item sm-mono">
          {{ formatBytes(payloadBytes) }}
        </span>

        <span
          v-if="!collapsed && state.protocol === 'http' && state.httpResult?.decompressed_from"
          class="sm-pill-badge sm-pill-badge--neutral sm-mono"
        >
          {{ state.httpResult.decompressed_from }}
        </span>

        <span
          v-if="!collapsed && state.protocol === 'http' && (state.httpResult?.redirect_count ?? 0) > 0"
          class="sm-pill-badge sm-pill-badge--neutral sm-mono"
        >
          {{ t('api.responseRedirects', { n: state.httpResult?.redirect_count ?? 0 }) }}
        </span>

        <span
          v-if="collapsed && !state.running && !state.lastError && !statusSummary"
          class="collapsed-hint"
        >
          {{ t('api.responseCollapsedHint') }}
        </span>

        <!-- Inline Timing Waterfall Mini Bar -->
        <div
          v-if="!collapsed && timingsBreakdown"
          class="sm-timing-bar"
          :title="timingTooltip"
          @click="setActiveTab('timing')"
        >
          <span
            v-for="seg in timingSegments"
            :key="seg.key"
            :class="seg.cls"
            :style="{ width: `${Math.max(seg.ms > 0 ? 4 : 0, seg.pct)}%` }"
          />
        </div>
      </div>

      <div class="response-actions">
        <button
          v-if="showSaveToMock && !collapsed"
          type="button"
          class="sm-btn sm-btn--primary sm-btn--sm save-to-mock-btn"
          data-testid="save-to-mock-btn"
          :disabled="!hasAnyResponse && !state.url.trim()"
          :title="t('saveToMock.triggerTooltip')"
          @click="emit('save-to-mock')"
        >
          <Server :size="12" />
          <span>{{ t('saveToMock.triggerBtn') }}</span>
        </button>

        <button
          v-if="api && !collapsed"
          type="button"
          class="sm-btn sm-btn--sm"
          :disabled="!canTemplatize || templatizeRunning"
          :title="canTemplatize ? t('api.templatize') : t('api.templatizeNoJson')"
          @click="handleRunTemplatize"
        >
          <Sparkles :size="12" />
          <span>{{ t('api.templatize') }}</span>
        </button>

        <button
          type="button"
          class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
          :aria-expanded="!collapsed"
          :title="collapsed ? t('api.responseExpand') : t('api.responseCollapse')"
          :aria-label="collapsed ? t('api.responseExpand') : t('api.responseCollapse')"
          @click.stop="emit('toggle-collapse')"
        >
          <ChevronDown
            v-if="splitDirection === 'vertical'"
            :size="14"
            class="response-collapse-chevron"
            :class="{ 'is-collapsed': collapsed }"
            data-sm-motion-preserve
          />
          <ChevronRight v-else :size="14" />
        </button>
      </div>
    </div>

    <Transition name="sm-resp-body">
      <div v-if="!collapsed" class="response-body-shell">
      <!-- Error Banner -->
      <div v-if="state.lastError" class="response-banner">
        <div
          class="sm-alert response-banner-alert"
          :class="mockNotRunningMatch ? 'sm-alert--warning' : 'sm-alert--danger'"
          role="alert"
        >
          <XCircle :size="15" class="banner-icon" />
          <span class="response-banner-text">{{ errorBannerText }}</span>
          <button
            v-if="mockNotRunningMatch && workspace.activeWorkspaceId"
            type="button"
            class="sm-btn sm-btn--sm response-banner-action"
            :class="{ 'sm-btn--primary': !isMockRunningNow }"
            :disabled="startingMock || state.running"
            @click="handleStartMockAndRetry"
          >
            <Loader2 v-if="startingMock" :size="12" class="spin-icon" />
            <Play v-else-if="!isMockRunningNow" :size="12" />
            <RotateCw v-else :size="12" />
            <span>
              {{
                startingMock
                  ? t('api.startingMock')
                  : isMockRunningNow
                    ? t('api.retryRequest')
                    : t('api.startMockAndRetry')
              }}
            </span>
          </button>
        </div>
      </div>

    <!-- Templatize Preview Card -->
    <div v-if="templatizeOpen && state.templatizeResult !== null" class="templatize-drawer">
      <div class="templatize-header">
        <span class="templatize-title">
          <Sparkles :size="13" class="accent-icon" />
          <span>{{ t('api.templatizePreviewTitle') }}</span>
        </span>
        <button
          type="button"
          class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
          @click="templatizeOpen = false"
        >
          <X :size="13" />
        </button>
      </div>
      <pre class="sm-code-pre sm-scroll templatize-pre">{{ formattedTemplatizePreview }}</pre>
      <div class="templatize-footer">
        <input
          v-model="templatizeStubName"
          type="text"
          class="sm-input compact-input templatize-name-input"
          :placeholder="t('api.templatizeStubNamePlaceholder')"
        />
        <button type="button" class="sm-btn sm-btn--sm" @click="templatizeOpen = false">
          {{ t('api.templatizeCancel') }}
        </button>
        <button
          type="button"
          class="sm-btn sm-btn--primary sm-btn--sm"
          @click="handleConfirmAppendStub"
        >
          <Check :size="12" />
          <span>{{ t('api.templatizeAppendStub') }}</span>
        </button>
      </div>
    </div>

    <!-- Response Sub-Tabs -->
    <div class="sm-subtabs">
      <button
        type="button"
        class="sm-subtab"
        :class="{ 'is-active': state.activeResponseTab === 'body' }"
        @click="setActiveTab('body')"
      >
        <span>{{ t('api.responseBody') }}</span>
      </button>

      <button
        type="button"
        class="sm-subtab"
        :class="{ 'is-active': state.activeResponseTab === 'headers' }"
        @click="setActiveTab('headers')"
      >
        <span>{{ t('api.responseHeaders') }}</span>
        <span v-if="responseHeadersEntries.length > 0" class="sm-subtab-count">
          {{ responseHeadersEntries.length }}
        </span>
      </button>

      <button
        v-if="state.protocol === 'http'"
        type="button"
        class="sm-subtab"
        :class="{ 'is-active': state.activeResponseTab === 'cookies' }"
        @click="setActiveTab('cookies')"
      >
        <span>{{ t('api.responseCookies') }}</span>
        <span v-if="parsedCookies.length > 0" class="sm-subtab-count">
          {{ parsedCookies.length }}
        </span>
      </button>

      <button
        type="button"
        class="sm-subtab"
        :class="{ 'is-active': state.activeResponseTab === 'assertions' }"
        @click="setActiveTab('assertions')"
      >
        <span>{{ t('api.responseAssertions') }}</span>
        <span v-if="assertionOutcomes.length > 0" class="sm-subtab-count">
          {{ passedAssertionsCount }}/{{ assertionOutcomes.length }}
        </span>
      </button>

      <button
        v-if="state.protocol === 'sse' || state.protocol === 'websocket'"
        type="button"
        class="sm-subtab"
        :class="{ 'is-active': state.activeResponseTab === 'stream' }"
        @click="setActiveTab('stream')"
      >
        <span>{{ t('api.responseStream') }}</span>
        <span v-if="streamTotalCount > 0" class="sm-subtab-count">{{ streamTotalCount }}</span>
      </button>

      <button
        v-if="timingsBreakdown"
        type="button"
        class="sm-subtab"
        :class="{ 'is-active': state.activeResponseTab === 'timing' }"
        @click="setActiveTab('timing')"
      >
        <span>{{ t('api.responseTiming') }}</span>
      </button>

      <button
        type="button"
        class="sm-subtab"
        :class="{ 'is-active': state.activeResponseTab === 'schema_diff' }"
        @click="setActiveTab('schema_diff')"
      >
        <span>{{ t('api.responseSchemaDiff') }}</span>
        <span v-if="state.schemaDiffResult" class="sm-subtab-count">
          {{ state.schemaDiffResult.diff_count }}
        </span>
      </button>

      <button
        v-if="state.protocol === 'graphql' || state.graphqlSchema"
        type="button"
        class="sm-subtab"
        :class="{ 'is-active': state.activeResponseTab === 'schema' }"
        @click="setActiveTab('schema')"
      >
        <span>{{ t('api.responseSchema') }}</span>
      </button>

      <button
        type="button"
        class="sm-subtab"
        :class="{ 'is-active': state.activeResponseTab === 'code_snippet' }"
        data-testid="response-tab-code-snippet"
        @click="setActiveTab('code_snippet')"
      >
        <Code2 :size="12" />
        <span>{{ t('api.responseCodeSnippet') }}</span>
      </button>
    </div>

    <!-- Response Body Content -->
    <div class="response-body sm-scroll">
      <!-- Empty State -->
      <div
        v-if="
          !hasAnyResponse &&
          state.activeResponseTab !== 'schema_diff' &&
          state.activeResponseTab !== 'stream' &&
          state.activeResponseTab !== 'code_snippet'
        "
        class="sm-empty-state response-empty"
      >
        <template v-if="state.running">
          <Loader2 :size="24" class="empty-icon spin-icon" />
          <div class="empty-title">{{ t('api.sending') }}</div>
        </template>
        <template v-else>
          <Activity :size="26" class="empty-icon" />
          <div class="empty-title">{{ t('api.responseEmptyTitle') }}</div>
          <div class="empty-desc">{{ t('api.responseEmptyDesc') }}</div>
        </template>
      </div>

      <!-- Pretty / Raw / Preview Body -->
      <div v-else-if="state.activeResponseTab === 'body'" class="body-tab-content">
        <div class="body-tab-toolbar">
          <div class="mode-pills">
            <button
              type="button"
              class="mode-pill"
              :class="{ 'is-active': bodyViewMode === 'pretty' }"
              @click="switchBodyViewMode('pretty')"
            >
              {{ t('api.responsePretty') }}
            </button>
            <button
              type="button"
              class="mode-pill"
              :class="{ 'is-active': bodyViewMode === 'raw' }"
              @click="switchBodyViewMode('raw')"
            >
              {{ t('api.responseRaw') }}
            </button>
            <button
              type="button"
              class="mode-pill"
              :class="{ 'is-active': bodyViewMode === 'preview' }"
              @click="switchBodyViewMode('preview')"
            >
              {{ t('api.responsePreview') }}
            </button>
          </div>

          <div class="body-toolbar-actions">
            <span v-if="savedFileNotice" class="saved-file-notice">{{ savedFileNotice }}</span>
            <span v-else-if="saveFileError" class="save-file-error">{{ saveFileError }}</span>

            <span v-if="bodyViewMode === 'pretty' && formattingPretty" class="format-loading-hint">
              <Loader2 :size="11" class="spin-icon" />
              <span>{{ t('api.responseFormatting') }}</span>
            </span>

            <span v-if="bodyViewMode !== 'preview' && !isLargeBody" class="find-hint sm-mono">
              {{ t('api.responseSearchHint', { shortcut: findShortcut }) }}
            </span>

            <button
              v-if="bodyViewMode !== 'preview'"
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--sm"
              :class="{ 'is-toggled': wordWrap === 'on' }"
              :title="t('api.responseWrap')"
              @click="wordWrap = wordWrap === 'on' ? 'off' : 'on'"
            >
              <WrapText :size="12" />
              <span>{{ t('api.responseWrap') }}</span>
            </button>

            <button
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--sm"
              :disabled="!rawBodyText && !(state.protocol === 'http' && state.httpResult?.body_base64)"
              :title="t('api.responseDownload')"
              @click="handleSaveResponseToFile"
            >
              <Download :size="12" />
              <span>{{ t('api.responseDownload') }}</span>
            </button>

            <button
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--sm"
              :disabled="!displayedBody"
              @click="handleCopyResponse"
            >
              <Check v-if="copiedNotice" :size="12" />
              <Copy v-else :size="12" />
              <span>{{ copiedNotice ? t('api.copied') : t('api.responseCopy') }}</span>
            </button>
          </div>
        </div>

        <!-- Preview Container (lazy-mounted on first click, kept alive via v-show for same response, released on response/tab/collapse change) -->
        <div
          v-if="previewMounted"
          v-show="bodyViewMode === 'preview'"
          class="preview-pane-host"
        >
          <div v-if="previewKind === 'image' && previewBlobUrl" class="preview-image-wrap sm-scroll">
            <img :src="previewBlobUrl" class="preview-image" :alt="t('api.responsePreview')" />
          </div>
          <div v-else-if="previewKind === 'html' && isHtmlPreviewTooLarge" class="sm-empty-state preview-binary-card">
            <FileDown :size="26" class="empty-icon" />
            <div class="empty-title">{{ t('api.responsePreview') }}</div>
            <div class="empty-desc">{{ t('api.responsePreviewLargeHtml') }}</div>
            <button
              type="button"
              class="sm-btn sm-btn--primary sm-btn--sm"
              @click="handleSaveResponseToFile"
            >
              <Download :size="12" />
              <span>{{ t('api.responseDownload') }}</span>
            </button>
          </div>
          <div v-else-if="previewKind === 'html'" class="preview-html-wrap">
            <div v-if="previewLoading" class="preview-loading-overlay">
              <Loader2 :size="14" class="spin-icon" />
              <span>{{ t('api.responsePreviewLoading') }}</span>
            </div>
            <iframe
              class="preview-html-frame"
              sandbox=""
              :srcdoc="previewHtmlSrcdoc"
              referrerpolicy="no-referrer"
              :title="t('api.responsePreview')"
              @load="previewLoading = false"
            />
          </div>
          <div v-else class="sm-empty-state preview-binary-card">
            <FileDown :size="26" class="empty-icon" />
            <div class="empty-title">{{ t('api.responsePreviewBinaryTitle') }}</div>
            <div class="empty-desc">
              {{ t('api.responsePreviewBinaryDesc', { mime: responseContentType || 'application/octet-stream', size: payloadBytes !== null ? formatBytes(payloadBytes) : '-' }) }}
            </div>
            <button
              type="button"
              class="sm-btn sm-btn--primary sm-btn--sm"
              @click="handleSaveResponseToFile"
            >
              <Download :size="12" />
              <span>{{ t('api.responseDownload') }}</span>
            </button>
          </div>
        </div>
        <div
          v-else-if="bodyViewMode === 'preview'"
          class="preview-pane-host preview-loading-card"
        >
          <Loader2 :size="14" class="spin-icon" />
          <span>{{ t('api.responsePreviewLoading') }}</span>
        </div>

        <!-- Truncated Fallback for > 2 MiB Bodies -->
        <div
          v-if="isLargeBody"
          v-show="bodyViewMode !== 'preview'"
          class="large-body-host"
        >
          <div class="sm-alert sm-alert--warning large-body-banner" role="status">
            <span>{{ t('api.responseLargeBodyHint') }}</span>
            <button type="button" class="sm-btn sm-btn--sm" @click="handleSaveResponseToFile">
              <Download :size="12" />
              <span>{{ t('api.responseDownload') }}</span>
            </button>
          </div>
          <pre
            class="sm-code-pre sm-scroll response-pre"
            :class="{ 'response-pre--nowrap': wordWrap === 'off' }"
          >{{ rawBodyText.slice(0, 200_000) }}</pre>
        </div>

        <!-- Single Persistent Virtualized Editor shared by Pretty and Raw modes -->
        <MonacoTemplateEditor
          v-else
          v-show="bodyViewMode !== 'preview'"
          ref="responseEditorRef"
          :model-value="editorBodyText"
          :language="bodyViewMode === 'pretty' ? responseMonacoLanguage : 'plaintext'"
          :folding="bodyViewMode === 'pretty'"
          :readonly="true"
          :theme="theme"
          :word-wrap="wordWrap"
          :min-height="200"
          class="response-monaco"
        />
      </div>

      <!-- Response Cookies -->
      <div v-else-if="state.activeResponseTab === 'cookies'" class="headers-tab">
        <div v-if="parsedCookies.length === 0" class="empty-muted">
          {{ t('api.responseCookiesEmpty') }}
        </div>
        <table v-else class="sm-table">
          <thead>
            <tr>
              <th>{{ t('api.cookieName') }}</th>
              <th>{{ t('api.cookieValue') }}</th>
              <th>{{ t('api.cookieDomain') }}</th>
              <th>{{ t('api.cookiePath') }}</th>
              <th>{{ t('api.cookieExpires') }}</th>
              <th>{{ t('api.cookieHttpOnly') }}</th>
              <th>{{ t('api.cookieSecure') }}</th>
              <th>{{ t('api.cookieSameSite') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(cookie, idx) in parsedCookies" :key="`${cookie.name}-${idx}`">
              <td class="sm-mono header-key">{{ cookie.name }}</td>
              <td class="sm-mono header-val">{{ cookie.value }}</td>
              <td class="sm-mono">{{ cookie.domain || '-' }}</td>
              <td class="sm-mono">{{ cookie.path || '-' }}</td>
              <td class="sm-mono">{{ cookie.expires || '-' }}</td>
              <td>{{ cookie.httpOnly ? 'Yes' : 'No' }}</td>
              <td>{{ cookie.secure ? 'Yes' : 'No' }}</td>
              <td class="sm-mono">{{ cookie.sameSite || '-' }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- Response Headers (& gRPC Trailers) -->
      <div v-else-if="state.activeResponseTab === 'headers'" class="headers-tab">
        <table class="sm-table">
          <thead>
            <tr>
              <th>{{ t('api.keyPlaceholder') }}</th>
              <th>{{ t('api.valuePlaceholder') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="responseHeadersEntries.length === 0">
              <td colspan="2" class="empty-cell">-</td>
            </tr>
            <tr v-for="[k, v] in responseHeadersEntries" :key="k">
              <td class="sm-mono header-key">{{ k }}</td>
              <td class="sm-mono header-val">{{ v }}</td>
            </tr>
          </tbody>
        </table>

        <template v-if="grpcTrailersEntries.length > 0">
          <div class="trailers-heading">{{ t('api.responseTrailers') }}</div>
          <table class="sm-table">
            <tbody>
              <tr v-for="[k, v] in grpcTrailersEntries" :key="k">
                <td class="sm-mono header-key">{{ k }}</td>
                <td class="sm-mono header-val">{{ v }}</td>
              </tr>
            </tbody>
          </table>
        </template>
      </div>

      <!-- Assertions Outcomes -->
      <div v-else-if="state.activeResponseTab === 'assertions'" class="assertions-tab">
        <div v-if="assertionOutcomes.length === 0" class="empty-muted">
          {{ t('api.assertionsEmpty') }}
        </div>
        <template v-else>
          <div
            class="sm-alert"
            :class="
              passedAssertionsCount === assertionOutcomes.length
                ? 'sm-alert--success'
                : 'sm-alert--danger'
            "
          >
            <CheckCircle2
              v-if="passedAssertionsCount === assertionOutcomes.length"
              :size="15"
              class="banner-icon"
            />
            <XCircle v-else :size="15" class="banner-icon" />
            <span>
              {{
                passedAssertionsCount === assertionOutcomes.length
                  ? t('api.assertionsPassed', {
                      passed: passedAssertionsCount,
                      total: assertionOutcomes.length,
                    })
                  : t('api.assertionsFailed', {
                      passed: passedAssertionsCount,
                      total: assertionOutcomes.length,
                    })
              }}
            </span>
          </div>

          <table class="sm-table">
            <thead>
              <tr>
                <th>{{ t('api.assertionStatusCol') }}</th>
                <th>{{ t('api.assertionTargetCol') }}</th>
                <th>{{ t('api.assertionExpectedCol') }}</th>
                <th>{{ t('api.assertionActualCol') }}</th>
                <th>{{ t('api.schemaDiffMessageCol') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(outcome, idx) in assertionOutcomes" :key="idx">
                <td>
                  <span
                    class="sm-pill-badge"
                    :class="outcome.passed ? 'sm-pill-badge--success' : 'sm-pill-badge--danger'"
                  >
                    {{ outcome.passed ? t('api.assertionPass') : t('api.assertionFail') }}
                  </span>
                </td>
                <td class="sm-mono">{{ outcome.target }} ({{ outcome.operator }})</td>
                <td class="sm-mono">{{ outcome.expected ?? '-' }}</td>
                <td class="sm-mono">{{ outcome.actual ?? '-' }}</td>
                <td>
                  {{ workbench.locale === 'en-US' ? outcome.message_en : outcome.message_zh }}
                </td>
              </tr>
            </tbody>
          </table>
        </template>
      </div>

      <!-- Live Stream (SSE / WebSocket, bounded 500 items) -->
      <div v-else-if="state.activeResponseTab === 'stream'" class="stream-tab">
        <div class="stream-toolbar">
          <input
            v-model="streamFilter"
            type="text"
            class="sm-input compact-input stream-filter"
            :placeholder="t('api.streamFilterPlaceholder')"
          />
          <span class="stream-meta sm-mono">
            {{ t('api.streamCount', { n: streamTotalCount }) }}
          </span>
          <span
            v-if="state.protocol === 'sse' && state.running"
            class="sm-pill-badge sm-pill-badge--success"
          >
            {{ t('api.sseStreaming') }}
          </span>
          <span
            v-else-if="state.protocol === 'sse' && state.sseResult?.cancelled"
            class="sm-pill-badge sm-pill-badge--neutral"
          >
            {{ t('api.sseDisconnected') }}
          </span>
          <span
            v-if="state.protocol === 'websocket' && state.wsStatus === 'connected'"
            class="sm-pill-badge sm-pill-badge--success"
          >
            {{ t('api.wsConnected') }}
          </span>
          <span
            v-else-if="state.protocol === 'websocket' && state.wsStatus === 'closed'"
            class="sm-pill-badge sm-pill-badge--neutral"
          >
            {{ t('api.wsDisconnected') }}
          </span>
          <span
            v-if="isStreamTruncated"
            class="sm-pill-badge sm-pill-badge--warning"
          >
            {{ t('api.streamTruncated') }}
          </span>
          <span
            v-if="state.sseResult?.timed_out || state.wsResult?.timed_out"
            class="sm-pill-badge sm-pill-badge--warning"
          >
            {{ t('api.streamTimedOut') }}
          </span>
          <button
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--sm"
            :disabled="streamTotalCount === 0"
            @click="handleClearStream"
          >
            <Trash2 :size="12" />
            <span>{{ t('api.streamClear') }}</span>
          </button>
        </div>

        <div v-if="streamItems.length === 0" class="empty-muted stream-empty">
          {{ t('api.streamEmpty') }}
        </div>

        <table v-else class="sm-table">
          <thead>
            <tr>
              <th class="col-seq">{{ t('api.streamSeq') }}</th>
              <th v-if="state.protocol === 'websocket'" class="col-dir">{{ t('api.streamDir') }}</th>
              <th class="col-time">{{ t('api.streamTime') }}</th>
              <th class="col-type">{{ t('api.streamType') }}</th>
              <th>{{ t('api.streamPayload') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in streamItems" :key="`${item.dir}-${item.seq}`">
              <td class="sm-mono col-seq">{{ item.seq }}</td>
              <td v-if="state.protocol === 'websocket'" class="col-dir">
                <span class="stream-dir-badge" :class="`is-${item.dir}`">
                  {{ streamDirGlyph(item.dir) }} {{ streamDirLabel(item.dir) }}
                </span>
              </td>
              <td class="sm-mono col-time">{{ formatStreamTime(item.ts) }}</td>
              <td class="col-type">
                <span v-if="item.dir !== 'system'" class="sm-pill-badge sm-pill-badge--accent">{{ item.kind }}</span>
                <span v-if="item.meta" class="stream-item-meta sm-mono">{{ item.meta }}</span>
              </td>
              <td class="sm-mono stream-payload-cell">{{ item.payload }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- Detailed Timing Waterfall Tab -->
      <div v-else-if="state.activeResponseTab === 'timing' && timingsBreakdown" class="timing-tab">
        <div class="timing-rows">
          <div v-for="seg in timingSegments" :key="seg.key" class="timing-row">
            <span class="timing-label">{{ seg.label }}</span>
            <div class="timing-track">
              <div
                class="timing-fill"
                :class="seg.cls"
                :style="{ width: `${Math.max(seg.ms > 0 ? 2 : 0, seg.pct)}%` }"
              />
            </div>
            <span class="timing-ms sm-mono">{{ formatDurationMs(seg.ms) }}</span>
          </div>
          <div class="timing-row timing-row--total">
            <span class="timing-label">{{ t('api.timingTotal') }}</span>
            <div class="timing-track" />
            <span class="timing-ms sm-mono">{{ formatDurationMs(timingsBreakdown.total_ms) }}</span>
          </div>
        </div>
      </div>

      <!-- Schema Diff Tab -->
      <div v-else-if="state.activeResponseTab === 'schema_diff'" class="schema-diff-tab">
        <div class="diff-controls">
          <label class="sm-field diff-source-field">
            <span class="sm-field-label">{{ t('api.schemaDiffExpectedSource') }}</span>
            <SmSelect
              v-model="expectedSourceKey"
              class="compact-input"
              :options="expectedSourceOptions"
              :menu-min-width="220"
            />
          </label>

          <label class="sm-checkbox-label diff-checkbox">
            <input v-model="reportExtraFields" type="checkbox" class="sm-checkbox" />
            <span>{{ t('api.schemaDiffReportExtra') }}</span>
          </label>

          <label
            v-if="expectedSourceKey === '__manual__'"
            class="sm-checkbox-label diff-checkbox"
          >
            <input v-model="autoInferManualSchema" type="checkbox" class="sm-checkbox" />
            <span>{{ t('api.schemaDiffAutoInferSample') }}</span>
          </label>

          <button
            type="button"
            class="sm-btn sm-btn--primary sm-btn--sm"
            @click="handleRunSchemaDiff"
          >
            <GitCompare :size="12" />
            <span>{{ t('api.schemaDiffRun') }}</span>
          </button>
        </div>

        <textarea
          v-if="expectedSourceKey === '__manual__'"
          v-model="manualExpectedJson"
          rows="5"
          class="sm-textarea sm-mono"
          :placeholder="t('api.schemaDiffExpectedPlaceholder')"
        />

        <div v-if="state.schemaDiffResult" class="diff-results">
          <div
            class="sm-alert"
            :class="state.schemaDiffResult.clean ? 'sm-alert--success' : 'sm-alert--warning'"
          >
            <CheckCircle2 v-if="state.schemaDiffResult.clean" :size="15" class="banner-icon" />
            <GitCompare v-else :size="15" class="banner-icon" />
            <span>
              {{
                state.schemaDiffResult.clean
                  ? t('api.schemaDiffClean')
                  : t('api.schemaDiffFound', { n: state.schemaDiffResult.diff_count })
              }}
            </span>
          </div>

          <table v-if="state.schemaDiffResult.diffs.length > 0" class="sm-table">
            <thead>
              <tr>
                <th>{{ t('api.schemaDiffPathCol') }}</th>
                <th>{{ t('api.schemaDiffKindCol') }}</th>
                <th>{{ t('api.schemaDiffExpectedCol') }}</th>
                <th>{{ t('api.schemaDiffActualCol') }}</th>
                <th>{{ t('api.schemaDiffMessageCol') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(diff, idx) in state.schemaDiffResult.diffs" :key="idx">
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
      </div>

      <!-- GraphQL Introspected Schema JSON Tab -->
      <div v-else-if="state.activeResponseTab === 'schema'" class="body-tab-content">
        <div v-if="!formattedGraphqlSchema" class="empty-muted">
          {{ t('api.graphqlSchemaEmpty') }}
        </div>
        <pre v-else class="sm-code-pre sm-scroll response-pre">{{ formattedGraphqlSchema }}</pre>
      </div>

      <!-- Multi-Language Request Code Snippet Tab -->
      <CodeSnippetPane
        v-else-if="state.activeResponseTab === 'code_snippet'"
        :state="state"
        :theme="theme"
      />
    </div>
      </div>
    </Transition>
  </div>
  </Transition>
</template>

<style scoped>
.response-pane {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  background: var(--sm-wb-bg);
  overflow: hidden;
}

.response-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  flex-wrap: wrap;
  transition:
    background var(--sm-wb-ease),
    color var(--sm-wb-ease);
}

.response-header--collapsed {
  padding: 5px 12px;
  min-height: 34px;
  border-bottom: none;
  cursor: pointer;
}

.response-header--collapsed:hover {
  background: var(--sm-wb-hover);
}

.response-body-shell {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.response-collapse-chevron {
  transition: transform 200ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.response-collapse-chevron.is-collapsed {
  transform: rotate(180deg);
}

.sm-resp-mode-enter-active {
  transition: opacity 150ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.sm-resp-mode-leave-active {
  transition: opacity 100ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.sm-resp-mode-enter-from,
.sm-resp-mode-leave-to {
  opacity: 0;
}

.sm-resp-body-enter-active {
  transition:
    opacity 180ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform 180ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.sm-resp-body-leave-active {
  transition:
    opacity 120ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform 120ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.sm-resp-body-enter-from,
.sm-resp-body-leave-to {
  opacity: 0;
  transform: translateY(6px);
}

.response-collapsed-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  width: 34px;
  height: 100%;
  padding: 10px 4px;
  border: none;
  border-left: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  color: var(--sm-wb-text-secondary);
  cursor: pointer;
  flex-shrink: 0;
  transition:
    background var(--sm-wb-ease),
    color var(--sm-wb-ease);
}

@media (prefers-reduced-motion: reduce) {
  .response-collapse-chevron,
  .sm-resp-body-enter-active,
  .sm-resp-body-leave-active {
    transform: none !important;
    transition: opacity 120ms ease !important;
  }

  .sm-resp-mode-enter-active,
  .sm-resp-mode-leave-active {
    transition: opacity 100ms ease !important;
  }
}

.response-collapsed-rail:hover {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.rail-chevron {
  flex-shrink: 0;
}

.rail-spinner,
.metric-spinner {
  color: var(--sm-wb-accent);
}

.rail-status-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  flex-shrink: 0;
}

.rail-status-dot--success {
  background: var(--sm-wb-success);
}

.rail-status-dot--accent {
  background: var(--sm-wb-accent);
}

.rail-status-dot--warning {
  background: var(--sm-wb-warning);
}

.rail-status-dot--danger {
  background: var(--sm-wb-danger);
}

.rail-status-dot--neutral {
  background: var(--sm-wb-text-muted);
}

.rail-label {
  writing-mode: vertical-rl;
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
}

.collapsed-hint {
  font-size: 11.5px;
  color: var(--sm-wb-text-muted);
}

.spin-icon {
  animation: sm-spin 1s linear infinite;
}

@keyframes sm-spin {
  to {
    transform: rotate(360deg);
  }
}

.response-metrics {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.response-title {
  min-width: 62px;
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.metric-item {
  font-size: 11.5px;
  color: var(--sm-wb-text-secondary);
}

.response-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.save-to-mock-btn {
  min-width: 162px;
  justify-content: flex-start;
}

.response-banner {
  padding: 8px 12px 0;
}

.response-banner-alert {
  align-items: center;
  gap: 10px;
}

.response-banner-text {
  flex: 1 1 auto;
  min-width: 0;
  word-break: break-word;
}

.response-banner-action {
  margin-left: auto;
  flex-shrink: 0;
}

.banner-icon {
  flex-shrink: 0;
}

.templatize-drawer {
  margin: 8px 12px 0;
  padding: 10px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-accent-border);
  background: var(--sm-wb-panel);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.templatize-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.templatize-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.accent-icon {
  color: var(--sm-wb-accent);
}

.templatize-pre {
  max-height: 160px;
}

.templatize-footer {
  display: flex;
  align-items: center;
  gap: 6px;
}

.templatize-name-input {
  flex: 1 1 auto;
}

.compact-input {
  height: 27px;
  padding: 0 8px;
  font-size: 12px;
}

.response-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
}

.response-empty {
  margin: auto;
}

.empty-icon {
  color: var(--sm-wb-text-muted);
}

.empty-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.empty-desc {
  max-width: 340px;
  font-size: 12px;
  color: var(--sm-wb-text-secondary);
}

.body-tab-content {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  gap: 8px;
}

.body-tab-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.mode-pills {
  display: inline-flex;
  padding: 2px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  gap: 2px;
}

.mode-pill {
  height: 22px;
  padding: 0 9px;
  border: none;
  border-radius: var(--sm-wb-radius-xs);
  background: transparent;
  color: var(--sm-wb-text-secondary);
  font-size: 11.5px;
  font-weight: 500;
}

.mode-pill.is-active {
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
  font-weight: 600;
}

.response-pre {
  flex: 1 1 auto;
  min-height: 140px;
  overflow-wrap: anywhere;
}

.response-pre--nowrap {
  white-space: pre;
  overflow-x: auto;
  overflow-wrap: normal;
}

.response-monaco {
  flex: 1 1 auto;
  min-height: 200px;
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-sm);
  overflow: hidden;
}

.body-toolbar-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.is-toggled {
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
}

.format-loading-hint {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--sm-wb-text-muted);
  margin-right: 4px;
}

.find-hint {
  font-size: 10.5px;
  color: var(--sm-wb-text-muted);
  margin-right: 4px;
}

.saved-file-notice {
  font-size: 11px;
  color: var(--sm-wb-success);
  margin-right: 4px;
}

.save-file-error {
  font-size: 11px;
  color: var(--sm-wb-danger);
  margin-right: 4px;
}

.large-body-host {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  gap: 8px;
}

.large-body-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.preview-pane-host {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
}

.preview-loading-card {
  align-items: center;
  justify-content: center;
  gap: 8px;
  flex-direction: row;
  min-height: 200px;
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-sm);
  background: var(--sm-wb-panel);
  color: var(--sm-wb-text-secondary);
  font-size: 12px;
}

.preview-html-wrap {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 240px;
}

.preview-loading-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  background: var(--sm-wb-panel);
  color: var(--sm-wb-text-secondary);
  font-size: 12px;
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-sm);
  pointer-events: none;
  z-index: 1;
}

.preview-image-wrap {
  flex: 1 1 auto;
  min-height: 160px;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-sm);
  background: var(--sm-wb-panel-alt);
  overflow: auto;
}

.preview-image {
  max-width: 100%;
  max-height: 460px;
  object-fit: contain;
}

.preview-html-frame {
  flex: 1 1 auto;
  width: 100%;
  min-height: 240px;
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-sm);
  background: var(--sm-wb-panel);
}

.preview-binary-card {
  flex: 1 1 auto;
  min-height: 180px;
  border: 1px dashed var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-sm);
}

.headers-tab {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.header-key {
  font-weight: 600;
  color: var(--sm-wb-text);
  width: 36%;
}

.header-val {
  word-break: break-all;
}

.trailers-heading {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--sm-wb-text-secondary);
}

.assertions-tab,
.stream-tab,
.schema-diff-tab {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.stream-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.stream-filter {
  flex: 1 1 180px;
}

.stream-meta {
  font-size: 11px;
  color: var(--sm-wb-text-muted);
}

.stream-empty {
  padding: 18px 0;
  text-align: center;
}

.col-seq {
  width: 48px;
}

.col-dir {
  width: 72px;
  white-space: nowrap;
}

.col-time {
  width: 96px;
  color: var(--sm-wb-text-muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.stream-dir-badge {
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.stream-dir-badge.is-in {
  color: var(--sm-wb-success);
}

.stream-dir-badge.is-out {
  color: var(--sm-wb-accent);
}

.stream-dir-badge.is-system {
  color: var(--sm-wb-text-muted);
}

.col-type {
  width: 112px;
}

.stream-item-meta {
  margin-left: 4px;
  font-size: 10.5px;
  color: var(--sm-wb-text-muted);
}

.stream-payload-cell {
  word-break: break-word;
  white-space: pre-wrap;
}

.timing-tab {
  padding: 4px 0;
}

.timing-rows {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.timing-row {
  display: grid;
  grid-template-columns: 120px 1fr 72px;
  align-items: center;
  gap: 10px;
}

.timing-row--total {
  padding-top: 8px;
  border-top: 1px solid var(--sm-wb-border);
  font-weight: 600;
}

.timing-label {
  font-size: 12px;
  color: var(--sm-wb-text-regular);
}

.timing-track {
  height: 10px;
  border-radius: var(--sm-wb-radius-pill);
  background: var(--sm-wb-panel-alt);
  overflow: hidden;
}

.timing-fill {
  height: 100%;
  border-radius: var(--sm-wb-radius-pill);
}

.timing-ms {
  text-align: right;
  font-size: 11.5px;
  color: var(--sm-wb-text);
}

.diff-controls {
  display: flex;
  align-items: flex-end;
  gap: 10px;
  flex-wrap: wrap;
}

.diff-source-field {
  flex: 1 1 200px;
}

.diff-checkbox {
  padding-bottom: 4px;
}

.diff-results {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.empty-cell,
.empty-muted {
  color: var(--sm-wb-text-muted);
  font-size: 12px;
}
</style>

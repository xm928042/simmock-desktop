<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, toRaw, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  FileUp,
  FolderOpen,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  X,
} from 'lucide-vue-next'
import MonacoTemplateEditor from '../MonacoTemplateEditor.vue'
import KvTableEditor from './KvTableEditor.vue'
import VarInput from '../common/VarInput.vue'
import VarTextArea from '../common/VarTextArea.vue'
import SmSelect from '../common/SmSelect.vue'
import { hostClient, isTauriRuntime } from '../../services/hostClient.ts'
import {
  useDebugStore,
  type DebugBodyMode,
  type TabDebugState,
} from '../../stores/debug.ts'
import type {
  GrpcCallType,
  JsonValue,
  MultipartFieldKind,
  MultipartFieldSpec,
  ProtoMethodSummary,
  WsFrameSpec,
  WsFrameType,
} from '../../types/host.ts'
import { createKvRow, type KvRow } from '../../utils/apiDraft.ts'
import { formatCodeText } from '../../utils/codeFormat.ts'
import {
  bodyModeMonacoLanguage,
  bodyModeToCategory,
  bodyModeToRawFormat,
  COMMON_CONTENT_TYPES,
  formatXmlSimple,
  HTTP_BODY_CATEGORY_OPTIONS,
  HTTP_RAW_FORMAT_OPTIONS,
  inferMimeFromFilePath,
  inferMultipartFieldMime,
  resolveAutoBackfillContentType,
  type HttpBodyCategory,
  type HttpRawBodyFormat,
} from '../../utils/httpDebugHelpers.ts'
import { prettyJsonLossless } from '../../utils/jsonPretty.ts'
import type { SmSelectOption } from '../../utils/selectMenu.ts'

const props = defineProps<{
  tabId: string
  state: TabDebugState
  workspaceId: string | null
  envSlug: string | null
  theme: 'dark' | 'light'
  interfaceVars?: string[]
}>()

const emit = defineEmits<{
  (event: 'dirty', actionKey?: string): void
  (event: 'grpc-config-change', payload: { service: string; method: string; callType: GrpcCallType }): void
}>()

const { t } = useI18n()
const debug = useDebugStore()

const schemaExpanded = ref(false)
const formatNotice = ref('')
const wsSavedFrames = ref<WsFrameSpec[]>([])
let formatNoticeTimer: ReturnType<typeof setTimeout> | null = null

const GRPC_CALL_TYPES: Array<{ value: GrpcCallType; labelKey: string }> = [
  { value: 'unary', labelKey: 'api.grpcCallUnary' },
  { value: 'server_streaming', labelKey: 'api.grpcCallServerStream' },
  { value: 'client_streaming', labelKey: 'api.grpcCallClientStream' },
  { value: 'bidi_streaming', labelKey: 'api.grpcCallBidiStream' },
]

const bodyCategoryOptions = computed<SmSelectOption[]>(() =>
  HTTP_BODY_CATEGORY_OPTIONS.map((item) => ({
    value: item.category,
    label: t(item.labelKey),
  })),
)

const rawFormatOptions = computed<SmSelectOption[]>(() =>
  HTTP_RAW_FORMAT_OPTIONS.map((item) => ({
    value: item.mode,
    label: t(item.labelKey),
  })),
)

const lastRawFormat = ref<HttpRawBodyFormat>('json')

const activeBodyCategory = computed<HttpBodyCategory>(() =>
  bodyModeToCategory(props.state.bodyMode),
)

const activeRawFormat = computed<HttpRawBodyFormat>(() =>
  bodyModeToRawFormat(props.state.bodyMode),
)

const multipartTypeOptions = computed<SmSelectOption[]>(() => [
  { value: 'text', label: t('api.multipartText') },
  { value: 'file', label: t('api.multipartFile') },
])

const grpcServiceOptions = computed<SmSelectOption[]>(() => [
  { value: '', label: `-- ${t('api.grpcSelectService')} --` },
  ...protoServices.value.map((svc) => ({
    value: svc.full_name,
    label: svc.full_name,
  })),
])

const grpcMethodOptions = computed<SmSelectOption[]>(() => [
  { value: '', label: `-- ${t('api.grpcSelectMethod')} --` },
  ...selectedServiceMethods.value.map((m) => ({
    value: m.name,
    label: `${m.name} (${m.call_type})`,
  })),
])

const grpcCallTypeOptions = computed<SmSelectOption[]>(() =>
  GRPC_CALL_TYPES.map((opt) => ({
    value: opt.value,
    label: t(opt.labelKey),
  })),
)

const isTextBodyMode = computed(() =>
  ['json', 'text', 'xml', 'html', 'javascript', 'raw'].includes(props.state.bodyMode),
)

const canBeautifyBody = computed(() =>
  ['json', 'xml', 'html'].includes(props.state.bodyMode),
)

const activeBodyLanguage = computed(() => bodyModeMonacoLanguage(props.state.bodyMode))

const binaryFileName = computed(() => {
  const full = props.state.binaryFilePath.trim()
  if (!full) return ''
  const parts = full.split(/[\\/]/)
  return parts[parts.length - 1] || full
})

const binaryMimeType = computed(() =>
  props.state.binaryFilePath.trim() ? inferMimeFromFilePath(props.state.binaryFilePath) : 'application/octet-stream',
)

function showBodyNotice(msg: string): void {
  formatNotice.value = msg
  if (formatNoticeTimer) clearTimeout(formatNoticeTimer)
  formatNoticeTimer = setTimeout(() => {
    formatNotice.value = ''
    formatNoticeTimer = null
  }, 2000)
}

const mpTableWrapRef = ref<HTMLElement | null>(null)
const mpDraftFieldType = ref<MultipartFieldKind>('text')
const mpRowKeys = new WeakMap<MultipartFieldSpec, string>()
const mpAutoCtMap = new WeakMap<MultipartFieldSpec, string>()
let mpKeySeq = 0

function nextMpRowKey(): string {
  return `mp-row-${++mpKeySeq}`
}

function getMpRowKey(row: MultipartFieldSpec): string {
  let key = mpRowKeys.get(row)
  if (!key) {
    key = nextMpRowKey()
    mpRowKeys.set(row, key)
  }
  return key
}

const mpDraftRowKey = ref(nextMpRowKey())

interface DisplayMultipartRow {
  row: MultipartFieldSpec
  index: number
  rowKey: string
  isDraft: boolean
}

const displayMultipartRows = computed<DisplayMultipartRow[]>(() => [
  ...props.state.multipartFields.map((row, index) => ({
    row,
    index,
    rowKey: getMpRowKey(row),
    isDraft: false,
  })),
  {
    row: {
      key: '',
      field_type: mpDraftFieldType.value,
      value: '',
      file_path: '',
      content_type: '',
      enabled: false,
      description: '',
    },
    index: props.state.multipartFields.length,
    rowKey: mpDraftRowKey.value,
    isDraft: true,
  },
])

function scrollDraftIntoView(wrap: HTMLElement | null, selector: string): void {
  void nextTick(() => {
    if (!wrap) return
    const draftEl = wrap.querySelector<HTMLTableRowElement>(selector)
    if (draftEl) {
      draftEl.scrollIntoView({ block: 'nearest' })
    } else {
      wrap.scrollTop = wrap.scrollHeight
    }
  })
}

function promoteMultipartDraft(patch: Partial<MultipartFieldSpec>): void {
  const fieldType = patch.field_type ?? mpDraftFieldType.value
  const value = patch.value ?? ''
  const filePath = patch.file_path ?? ''
  const hasExplicitCt = patch.content_type !== undefined
  const inferred = hasExplicitCt ? '' : inferMultipartFieldMime(fieldType, value, filePath)
  const promoted: MultipartFieldSpec = {
    key: patch.key ?? '',
    field_type: fieldType,
    value,
    file_path: filePath,
    content_type: hasExplicitCt ? patch.content_type! : inferred,
    enabled: true,
    description: patch.description ?? '',
  }
  mpRowKeys.set(promoted, mpDraftRowKey.value)
  if (!hasExplicitCt && inferred) {
    mpAutoCtMap.set(toRaw(promoted), inferred)
  }
  mpDraftRowKey.value = nextMpRowKey()
  mpDraftFieldType.value = 'text'
  props.state.multipartFields.push(promoted)
  emit('dirty', 'undo.editMultipart')
  scrollDraftIntoView(mpTableWrapRef.value, 'tbody tr.mp-draft-row')
}

function handleMultipartCellUpdate(
  item: DisplayMultipartRow,
  patch: Partial<MultipartFieldSpec>,
): void {
  if (!item.isDraft) {
    handleUpdateMultipartField(item.index, patch)
    return
  }
  const hasContent =
    (patch.key?.length ?? 0) > 0 ||
    (patch.value?.length ?? 0) > 0 ||
    (patch.file_path?.length ?? 0) > 0 ||
    (patch.content_type?.length ?? 0) > 0 ||
    (patch.description?.length ?? 0) > 0
  if (!hasContent) {
    if (patch.field_type) {
      mpDraftFieldType.value = patch.field_type
    }
    return
  }
  promoteMultipartDraft(patch)
}

function handleAddMultipartRow(): void {
  const row: MultipartFieldSpec = {
    key: '',
    field_type: 'text',
    value: '',
    file_path: '',
    content_type: '',
    enabled: false,
    description: '',
  }
  getMpRowKey(row)
  props.state.multipartFields.push(row)
  emit('dirty', 'undo.editMultipart')
  void nextTick(() => {
    const wrap = mpTableWrapRef.value
    if (!wrap) return
    wrap.scrollTop = wrap.scrollHeight
  })
}

function handleRemoveMultipartRow(index: number): void {
  props.state.multipartFields.splice(index, 1)
  emit('dirty', 'undo.editMultipart')
}

function handleUpdateMultipartField(
  index: number,
  patch: Partial<MultipartFieldSpec>,
): void {
  const row = props.state.multipartFields[index]
  if (!row) return
  const rawRow = toRaw(row)
  const wasEmpty =
    !row.key && !row.value && !row.file_path && !row.content_type && !row.description
  const hasContent =
    (patch.key?.length ?? 0) > 0 ||
    (patch.value?.length ?? 0) > 0 ||
    (patch.file_path?.length ?? 0) > 0 ||
    (patch.content_type?.length ?? 0) > 0 ||
    (patch.description?.length ?? 0) > 0
  if (patch.content_type !== undefined) {
    mpAutoCtMap.delete(rawRow)
    Object.assign(row, patch)
  } else if (
    patch.value !== undefined ||
    patch.file_path !== undefined ||
    patch.field_type !== undefined
  ) {
    const prevInferred = inferMultipartFieldMime(row.field_type, row.value, row.file_path)
    const nextInferred = inferMultipartFieldMime(
      patch.field_type ?? row.field_type,
      patch.value ?? row.value,
      patch.file_path ?? row.file_path,
    )
    const resolved = resolveAutoBackfillContentType({
      currentContentType: row.content_type,
      lastAutoContentType: mpAutoCtMap.get(rawRow),
      prevInferred,
      nextInferred,
    })
    Object.assign(row, patch, { content_type: resolved.contentType })
    if (resolved.autoManaged) {
      mpAutoCtMap.set(rawRow, resolved.contentType)
    } else {
      mpAutoCtMap.delete(rawRow)
    }
  } else {
    Object.assign(row, patch)
  }
  if (wasEmpty && !row.enabled && hasContent && patch.enabled === undefined) {
    row.enabled = true
  }
  emit('dirty', 'undo.editMultipart')
}

async function handlePickMultipartFile(item: DisplayMultipartRow): Promise<void> {
  if (!isTauriRuntime()) return
  try {
    const picked = await hostClient.pickFile()
    if (!picked) return
    if (item.isDraft) {
      promoteMultipartDraft({
        field_type: 'file',
        file_path: picked,
      })
      return
    }
    handleUpdateMultipartField(item.index, {
      file_path: picked,
      field_type: 'file',
    })
  } catch {
    // User cancelled or picker unavailable.
  }
}

async function handlePickBinaryFile(): Promise<void> {
  if (!isTauriRuntime()) return
  try {
    const picked = await hostClient.pickFile()
    if (!picked) return
    props.state.binaryFilePath = picked
    emit('dirty')
  } catch {
    // User cancelled or picker unavailable.
  }
}

function handleClearBinaryFile(): void {
  props.state.binaryFilePath = ''
  emit('dirty')
}

async function handleCopyBodyText(): Promise<void> {
  if (!props.state.bodyText) return
  try {
    await navigator.clipboard.writeText(props.state.bodyText)
    showBodyNotice(t('api.copied'))
  } catch {
    // Clipboard unavailable.
  }
}

function handleClearBody(): void {
  if (!canClearBody.value) return
  let labelKey = 'undo.clearBody'
  if (props.state.bodyMode === 'multipart') {
    props.state.multipartFields = []
    mpDraftFieldType.value = 'text'
    labelKey = 'undo.clearMultipart'
  } else if (props.state.bodyMode === 'binary') {
    props.state.binaryFilePath = ''
  } else if (props.state.bodyMode === 'urlencoded') {
    urlencodedKvRef.value?.resetBulkDraft()
    props.state.bodyText = ''
    formRows.value = []
    labelKey = 'undo.clearUrlencoded'
  } else {
    props.state.bodyText = ''
    formRows.value = []
  }
  emit('dirty', labelKey)
}

function handleFormatBody(): void {
  if (props.state.bodyMode === 'json') {
    handleFormatJson('http')
    return
  }
  if (props.state.bodyMode === 'xml' || props.state.bodyMode === 'html') {
    props.state.bodyText = formatXmlSimple(props.state.bodyText)
    showBodyNotice(t('codeFormat.done'))
    emit('dirty', 'undo.formatBody')
  }
}

function fileBasename(rawPath: string): string {
  const parts = rawPath.trim().split(/[\\/]/)
  return parts[parts.length - 1] || rawPath
}

// Form body rows parsed from URL-encoded bodyText when bodyMode === 'form'
const formRows = ref<KvRow[]>([])
const urlencodedKvRef = ref<InstanceType<typeof KvTableEditor> | null>(null)

const canClearBody = computed<boolean>(() => {
  if (props.state.bodyMode === 'none') return false
  if (props.state.bodyMode === 'multipart') {
    return props.state.multipartFields.length > 0
  }
  if (props.state.bodyMode === 'binary') {
    return Boolean(props.state.binaryFilePath)
  }
  if (props.state.bodyMode === 'urlencoded') {
    return (
      formRows.value.length > 0 ||
      props.state.bodyText.length > 0 ||
      Boolean(urlencodedKvRef.value?.hasBulkDraft)
    )
  }
  return props.state.bodyText.length > 0
})

function parseFormBody(raw: string): KvRow[] {
  if (!raw.trim()) return []
  return raw
    .split('&')
    .filter((seg) => seg.length > 0)
    .map((seg) => {
      const idx = seg.indexOf('=')
      const k = idx >= 0 ? seg.slice(0, idx) : seg
      const v = idx >= 0 ? seg.slice(idx + 1) : ''
      try {
        return createKvRow(decodeURIComponent(k), decodeURIComponent(v), true)
      } catch {
        return createKvRow(k, v, true)
      }
    })
}

function serializeFormRows(rows: KvRow[]): string {
  return rows
    .filter((r) => r.enabled && r.key.trim().length > 0)
    .map((r) => `${encodeURIComponent(r.key.trim())}=${encodeURIComponent(r.value)}`)
    .join('&')
}

watch(
  () => [props.tabId, props.state.bodyMode] as const,
  ([tabId, mode], prev) => {
    if (mode === 'urlencoded') {
      formRows.value = parseFormBody(props.state.bodyText)
    }
    if (mode === 'json' || mode === 'text' || mode === 'xml' || mode === 'html') {
      lastRawFormat.value = mode
    } else if (prev && tabId !== prev[0]) {
      lastRawFormat.value = 'json'
    }
    if (prev && tabId !== prev[0]) {
      mpDraftFieldType.value = 'text'
    }
  },
  { immediate: true },
)

let urlencodedClearing = false

function handleFormRowsClear(): void {
  urlencodedClearing = true
}

function handleFormRowsUpdate(rows: KvRow[]): void {
  formRows.value = rows
  props.state.bodyText = serializeFormRows(rows)
  const isClear = urlencodedClearing
  urlencodedClearing = false
  emit('dirty', isClear ? 'undo.clearUrlencoded' : 'undo.editUrlencoded')
}

function handleSetBodyMode(mode: DebugBodyMode): void {
  props.state.bodyMode = mode
  if (mode === 'urlencoded') {
    formRows.value = parseFormBody(props.state.bodyText)
  }
  emit('dirty', 'undo.editBody')
}

function handleSetBodyCategory(category: HttpBodyCategory): void {
  if (category === 'raw') {
    if (activeBodyCategory.value !== 'raw') {
      handleSetBodyMode(lastRawFormat.value)
    }
    return
  }
  handleSetBodyMode(category)
}

function handleSetRawFormat(format: HttpRawBodyFormat): void {
  lastRawFormat.value = format
  handleSetBodyMode(format)
}

function handleFormatJson(target: 'http' | 'graphql_vars' | 'grpc'): void {
  const source =
    target === 'http'
      ? props.state.bodyText
      : target === 'graphql_vars'
        ? props.state.graphqlVariables
        : props.state.grpcMessageJson
  const res = formatCodeText(source, 'json', { prettyJson: prettyJsonLossless })
  if (target === 'http') {
    props.state.bodyText = res.text
  } else if (target === 'graphql_vars') {
    props.state.graphqlVariables = res.text
  } else {
    props.state.grpcMessageJson = res.text
  }
  formatNotice.value = res.message
  if (formatNoticeTimer) clearTimeout(formatNoticeTimer)
  formatNoticeTimer = setTimeout(() => {
    formatNotice.value = ''
    formatNoticeTimer = null
  }, 2000)
}

// GraphQL Introspection summary
interface GraphQlSchemaTypeSummary {
  name: string
  kind: string
  fieldCount: number
  fields: string[]
}

const graphqlSchemaSummary = computed<{
  queryType: string | null
  mutationType: string | null
  types: GraphQlSchemaTypeSummary[]
} | null>(() => {
  const data = props.state.graphqlSchema
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const schema = (data as Record<string, JsonValue>).__schema
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return null
  const obj = schema as Record<string, JsonValue>

  const extractName = (node: JsonValue | undefined): string | null => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return null
    const name = (node as Record<string, JsonValue>).name
    return typeof name === 'string' ? name : null
  }

  const rawTypes = Array.isArray(obj.types) ? obj.types : []
  const types: GraphQlSchemaTypeSummary[] = []
  for (const item of rawTypes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, JsonValue>
    const name = typeof rec.name === 'string' ? rec.name : ''
    if (!name || name.startsWith('__')) continue
    const kind = typeof rec.kind === 'string' ? rec.kind : 'OBJECT'
    const rawFields = Array.isArray(rec.fields) ? rec.fields : []
    const fields: string[] = []
    for (const f of rawFields) {
      if (f && typeof f === 'object' && !Array.isArray(f)) {
        const fn = (f as Record<string, JsonValue>).name
        if (typeof fn === 'string') fields.push(fn)
      }
    }
    types.push({ name, kind, fieldCount: fields.length, fields })
  }

  return {
    queryType: extractName(obj.queryType),
    mutationType: extractName(obj.mutationType),
    types,
  }
})

async function handleIntrospectGraphQl(): Promise<void> {
  const result = await debug.introspectGraphQl(props.tabId, props.workspaceId, props.envSlug)
  if (result) {
    schemaExpanded.value = true
  }
}

// gRPC Proto Introspection helpers
const protoServices = computed(() => props.state.protoInspect ?? [])

const selectedServiceMethods = computed<ProtoMethodSummary[]>(() => {
  const svc = protoServices.value.find(
    (s) => s.full_name === props.state.grpcService || s.name === props.state.grpcService,
  )
  return svc?.methods ?? []
})

async function handleInspectProto(): Promise<void> {
  const res = await debug.inspectProto(props.tabId, props.workspaceId)
  if (res && res.length > 0) {
    emit('grpc-config-change', {
      service: props.state.grpcService,
      method: props.state.grpcMethod,
      callType: props.state.grpcCallType,
    })
  }
}

function handleGrpcServiceSelect(serviceName: string): void {
  props.state.grpcService = serviceName
  const svc = protoServices.value.find((s) => s.full_name === serviceName || s.name === serviceName)
  if (svc && svc.methods.length > 0 && !svc.methods.some((m) => m.name === props.state.grpcMethod)) {
    props.state.grpcMethod = svc.methods[0].name
    props.state.grpcCallType = svc.methods[0].call_type
  }
  emit('grpc-config-change', {
    service: props.state.grpcService,
    method: props.state.grpcMethod,
    callType: props.state.grpcCallType,
  })
  emit('dirty')
}

function handleGrpcMethodSelect(methodName: string): void {
  props.state.grpcMethod = methodName
  const matched = selectedServiceMethods.value.find((m) => m.name === methodName)
  if (matched) {
    props.state.grpcCallType = matched.call_type
  }
  emit('grpc-config-change', {
    service: props.state.grpcService,
    method: props.state.grpcMethod,
    callType: props.state.grpcCallType,
  })
  emit('dirty')
}

function handleGrpcCallTypeChange(callType: GrpcCallType): void {
  props.state.grpcCallType = callType
  emit('grpc-config-change', {
    service: props.state.grpcService,
    method: props.state.grpcMethod,
    callType,
  })
  emit('dirty')
}

// WebSocket Frame Helpers
const isWsConnected = computed<boolean>(
  () => props.state.protocol === 'websocket' && props.state.wsStatus === 'connected',
)

function handleWsFrameTypeChange(frameType: WsFrameType): void {
  props.state.wsFrameType = frameType
  emit('dirty')
}

async function handleSendWsFrame(override?: WsFrameSpec): Promise<void> {
  if (!isWsConnected.value) return
  const payload = override ? override.payload : props.state.wsSendText
  const frameType = override ? override.frame_type : props.state.wsFrameType
  await debug.sendWebSocketFrame(props.tabId, props.workspaceId, props.envSlug, {
    frame_type: frameType,
    payload,
  })
}

function handleSaveWsFrame(): void {
  if (!props.state.wsSendText.trim()) return
  wsSavedFrames.value.push({
    frame_type: props.state.wsFrameType,
    payload: props.state.wsSendText,
  })
}

function handleUseWsFrame(frame: WsFrameSpec): void {
  props.state.wsFrameType = frame.frame_type
  props.state.wsSendText = frame.payload
  emit('dirty')
}

function handleRemoveWsFrame(index: number): void {
  wsSavedFrames.value.splice(index, 1)
}

function handleClearWsComposer(): void {
  props.state.wsSendText = ''
  emit('dirty')
}

onBeforeUnmount(() => {
  if (formatNoticeTimer) clearTimeout(formatNoticeTimer)
})
</script>

<template>
  <div class="body-editor">
    <!-- HTTP / SSE Body Editor (Reqable-style unified Body Type dropdown) -->
    <template v-if="state.protocol === 'http' || state.protocol === 'sse'">
      <div class="body-toolbar">
        <div class="body-type-control">
          <label class="body-type-label" for="sm-http-body-mode">
            {{ t('api.bodyTypeLabel') }}
          </label>
          <SmSelect
            id="sm-http-body-mode"
            class="body-mode-select"
            data-testid="body-mode-select"
            :model-value="activeBodyCategory"
            :options="bodyCategoryOptions"
            :menu-min-width="220"
            @change="handleSetBodyCategory($event as HttpBodyCategory)"
          />
          <SmSelect
            v-if="activeBodyCategory === 'raw'"
            class="body-raw-format-select"
            data-testid="body-raw-format-select"
            :model-value="activeRawFormat"
            :options="rawFormatOptions"
            :menu-min-width="104"
            :aria-label="t('api.bodyRawFormatLabel')"
            @change="handleSetRawFormat($event as HttpRawBodyFormat)"
          />
        </div>

        <div class="toolbar-right">
          <span v-if="formatNotice" class="format-notice">{{ formatNotice }}</span>
          <button
            v-if="canBeautifyBody"
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--sm"
            :title="t('api.bodyFormat')"
            @click="handleFormatBody"
          >
            <Code2 :size="12" />
            <span>{{ t('api.bodyFormat') }}</span>
          </button>
          <button
            v-if="isTextBodyMode && state.bodyText"
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--sm"
            :title="t('api.bodyCopy')"
            @click="handleCopyBodyText"
          >
            <Copy :size="12" />
            <span>{{ t('api.bodyCopy') }}</span>
          </button>
          <button
            v-if="state.bodyMode !== 'none'"
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--sm"
            :disabled="!canClearBody"
            :title="t('api.bodyClear')"
            @click="handleClearBody"
          >
            <Trash2 :size="12" />
            <span>{{ t('api.bodyClear') }}</span>
          </button>
        </div>
      </div>

      <div v-if="state.bodyMode === 'none'" class="body-none-hint">
        {{ t('api.bodyNone') }}
      </div>

      <div v-else-if="state.bodyMode === 'multipart'" class="multipart-editor">
        <div ref="mpTableWrapRef" class="multipart-table-wrap sm-scroll">
          <table class="sm-table multipart-table">
            <thead>
              <tr>
                <th class="mp-col-check" />
                <th class="mp-col-key">{{ t('api.keyPlaceholder') }}</th>
                <th class="mp-col-type">{{ t('api.multipartFieldTypeLabel') }}</th>
                <th class="mp-col-val">{{ t('api.valuePlaceholder') }}</th>
                <th class="mp-col-ct">Content-Type</th>
                <th class="mp-col-desc">{{ t('api.descPlaceholder') }}</th>
                <th class="mp-col-act" />
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="item in displayMultipartRows"
                :key="item.rowKey"
                :class="{
                  'is-disabled': !item.isDraft && !item.row.enabled,
                  'mp-draft-row': item.isDraft,
                }"
              >
                <td class="mp-col-check">
                  <input
                    type="checkbox"
                    class="sm-checkbox"
                    :class="{ 'mp-draft-check': item.isDraft }"
                    :checked="!item.isDraft && item.row.enabled"
                    :disabled="item.isDraft"
                    :aria-label="item.isDraft ? t('api.keyPlaceholder') : item.row.key || `row-${item.index + 1}`"
                    @change="!item.isDraft && handleUpdateMultipartField(item.index, { enabled: ($event.target as HTMLInputElement).checked })"
                  />
                </td>
                <td class="mp-col-key">
                  <VarInput
                    input-class="sm-input sm-mono mp-input"
                    :model-value="item.row.key"
                    :placeholder="t('api.keyPlaceholder')"
                    :aria-label="t('api.keyPlaceholder')"
                    :interface-vars="interfaceVars"
                    scene="outbound_request"
                    @update:model-value="handleMultipartCellUpdate(item, { key: $event })"
                  />
                </td>
                <td class="mp-col-type">
                  <SmSelect
                    class="mp-select"
                    :model-value="item.row.field_type"
                    :options="multipartTypeOptions"
                    :menu-min-width="104"
                    :aria-label="t('api.multipartFieldTypeLabel')"
                    @change="handleMultipartCellUpdate(item, { field_type: $event as MultipartFieldKind })"
                  />
                </td>
                <td class="mp-col-val">
                  <VarInput
                    v-if="item.row.field_type === 'text'"
                    input-class="sm-input sm-mono mp-input"
                    :model-value="item.row.value"
                    :placeholder="t('api.valuePlaceholder')"
                    :aria-label="t('api.valuePlaceholder')"
                    :interface-vars="interfaceVars"
                    scene="outbound_request"
                    @update:model-value="handleMultipartCellUpdate(item, { value: $event })"
                  />
                  <div v-else class="mp-file-cell">
                    <button
                      type="button"
                      class="sm-btn sm-btn--sm"
                      @click="handlePickMultipartFile(item)"
                    >
                      <FolderOpen :size="12" />
                      <span>{{ t('api.multipartPickFile') }}</span>
                    </button>
                    <span v-if="!item.isDraft && item.row.file_path" class="mp-file-name sm-mono truncate" :title="item.row.file_path">
                      {{ fileBasename(item.row.file_path) }}
                    </span>
                    <button
                      v-if="!item.isDraft && item.row.file_path"
                      type="button"
                      class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
                      :aria-label="t('api.binaryClearFile')"
                      @click="handleUpdateMultipartField(item.index, { file_path: '' })"
                    >
                      <X :size="12" />
                    </button>
                  </div>
                </td>
                <td class="mp-col-ct">
                  <VarInput
                    input-class="sm-input sm-mono mp-input"
                    :model-value="item.row.content_type"
                    :static-suggestions="COMMON_CONTENT_TYPES"
                    :open-static-on-focus="true"
                    :template-suggest="false"
                    :placeholder="t('api.multipartContentTypePlaceholder')"
                    aria-label="Content-Type"
                    @update:model-value="handleMultipartCellUpdate(item, { content_type: $event })"
                  />
                </td>
                <td class="mp-col-desc">
                  <input
                    type="text"
                    class="sm-input mp-input"
                    :value="item.row.description"
                    :placeholder="t('api.descPlaceholder')"
                    :aria-label="t('api.descPlaceholder')"
                    @input="handleMultipartCellUpdate(item, { description: ($event.target as HTMLInputElement).value })"
                  />
                </td>
                <td class="mp-col-act">
                  <button
                    v-if="!item.isDraft"
                    type="button"
                    class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm del-btn"
                    :aria-label="t('env.delete')"
                    @click="handleRemoveMultipartRow(item.index)"
                  >
                    <Trash2 :size="13" />
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="mp-footer">
          <button type="button" class="sm-btn sm-btn--ghost sm-btn--sm" @click="handleAddMultipartRow">
            <Plus :size="13" />
            <span>{{ t('api.addRow') }}</span>
          </button>
        </div>
      </div>

      <KvTableEditor
        v-else-if="state.bodyMode === 'urlencoded'"
        ref="urlencodedKvRef"
        :model-value="formRows"
        :show-description="true"
        :show-secret-hint="true"
        :show-clear="false"
        :allow-bulk-edit="true"
        :interface-vars="interfaceVars"
        @clear="handleFormRowsClear"
        @update:model-value="handleFormRowsUpdate"
      />

      <div v-else-if="state.bodyMode === 'binary'" class="binary-upload-card">
        <div v-if="!state.binaryFilePath" class="binary-empty">
          <FileUp :size="24" class="binary-icon" />
          <p class="binary-hint">{{ t('api.binaryEmptyHint') }}</p>
          <button type="button" class="sm-btn sm-btn--primary" @click="handlePickBinaryFile">
            <FolderOpen :size="14" />
            <span>{{ t('api.binaryPickFile') }}</span>
          </button>
        </div>
        <div v-else class="binary-selected">
          <FileUp :size="20" class="binary-icon" />
          <div class="binary-meta">
            <div class="binary-name sm-mono" :title="state.binaryFilePath">
              {{ binaryFileName }}
            </div>
            <div class="binary-sub sm-mono">
              <span>{{ binaryMimeType }}</span>
              <span class="truncate">{{ state.binaryFilePath }}</span>
            </div>
          </div>
          <div class="binary-actions">
            <button type="button" class="sm-btn sm-btn--sm" @click="handlePickBinaryFile">
              <FolderOpen :size="12" />
              <span>{{ t('api.binaryChangeFile') }}</span>
            </button>
            <button type="button" class="sm-btn sm-btn--ghost sm-btn--sm del-btn" @click="handleClearBinaryFile">
              <Trash2 :size="12" />
              <span>{{ t('api.binaryClearFile') }}</span>
            </button>
          </div>
        </div>
      </div>

      <div v-else class="editor-grow">
        <MonacoTemplateEditor
          :model-value="state.bodyText"
          :language="activeBodyLanguage"
          :scene="activeBodyLanguage === 'json' ? 'outbound_json' : 'outbound_request'"
          :theme="theme"
          :min-height="220"
          @update:model-value="
            (val) => {
              state.bodyText = val
              emit('dirty')
            }
          "
        />
      </div>
    </template>

    <!-- GraphQL Body Editor -->
    <template v-else-if="state.protocol === 'graphql'">
      <div class="body-toolbar">
        <label class="inline-field">
          <span class="sm-field-label">{{ t('api.graphqlOperationLabel') }}</span>
          <input
            type="text"
            class="sm-input sm-mono compact-input"
            :value="state.graphqlOperationName"
            placeholder="GetOrderById"
            @input="
              ($event) => {
                state.graphqlOperationName = ($event.target as HTMLInputElement).value
                emit('dirty')
              }
            "
          />
        </label>

        <div class="toolbar-right">
          <button
            type="button"
            class="sm-btn sm-btn--sm"
            :disabled="state.running"
            @click="handleIntrospectGraphQl"
          >
            <Sparkles :size="12" />
            <span>{{ t('api.introspectSchema') }}</span>
          </button>
          <button
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--sm"
            @click="handleFormatJson('graphql_vars')"
          >
            <Code2 :size="12" />
            <span>{{ t('api.formatJson') }}</span>
          </button>
        </div>
      </div>

      <div class="gql-split">
        <div class="gql-pane">
          <div class="pane-label">{{ t('api.graphqlQueryLabel') }}</div>
          <MonacoTemplateEditor
            :model-value="state.graphqlQuery"
            language="graphql"
            scene="outbound_request"
            :theme="theme"
            :min-height="170"
            @update:model-value="
              (val) => {
                state.graphqlQuery = val
                emit('dirty')
              }
            "
          />
        </div>
        <div class="gql-pane">
          <div class="pane-label">{{ t('api.graphqlVariablesLabel') }}</div>
          <MonacoTemplateEditor
            :model-value="state.graphqlVariables"
            language="json"
            scene="outbound_json"
            :theme="theme"
            :min-height="120"
            @update:model-value="
              (val) => {
                state.graphqlVariables = val
                emit('dirty')
              }
            "
          />
        </div>
      </div>

      <!-- Collapsible GraphQL Schema Explorer -->
      <div class="collapsible-panel">
        <button
          type="button"
          class="collapsible-trigger"
          @click="schemaExpanded = !schemaExpanded"
        >
          <ChevronDown v-if="schemaExpanded" :size="13" />
          <ChevronRight v-else :size="13" />
          <span>{{ t('api.graphqlSchemaToggle') }}</span>
          <span v-if="graphqlSchemaSummary" class="sm-pill-badge sm-pill-badge--accent">
            {{ t('api.graphqlTypesCount', { n: graphqlSchemaSummary.types.length }) }}
          </span>
        </button>

        <div v-if="schemaExpanded" class="collapsible-body sm-scroll">
          <div v-if="!graphqlSchemaSummary" class="empty-muted">
            {{ t('api.graphqlSchemaEmpty') }}
          </div>
          <template v-else>
            <div class="schema-roots">
              <span v-if="graphqlSchemaSummary.queryType" class="sm-pill-badge sm-pill-badge--success">
                {{ t('api.graphqlQueryType') }}: {{ graphqlSchemaSummary.queryType }}
              </span>
              <span v-if="graphqlSchemaSummary.mutationType" class="sm-pill-badge sm-pill-badge--warning">
                {{ t('api.graphqlMutationType') }}: {{ graphqlSchemaSummary.mutationType }}
              </span>
            </div>
            <div class="schema-type-list">
              <div
                v-for="tp in graphqlSchemaSummary.types"
                :key="tp.name"
                class="schema-type-row"
              >
                <div class="schema-type-head">
                  <span class="sm-mono schema-type-name">{{ tp.name }}</span>
                  <span class="sm-pill-badge">{{ tp.kind }}</span>
                </div>
                <div v-if="tp.fields.length > 0" class="schema-fields sm-mono">
                  {{ tp.fields.slice(0, 12).join(', ') }}
                  <span v-if="tp.fields.length > 12">… (+{{ tp.fields.length - 12 }})</span>
                </div>
              </div>
            </div>
          </template>
        </div>
      </div>
    </template>

    <!-- gRPC Body & Metadata Editor -->
    <template v-else-if="state.protocol === 'grpc'">
      <div class="body-toolbar">
        <div class="toolbar-right">
          <button type="button" class="sm-btn sm-btn--sm" @click="handleInspectProto">
            <RefreshCw :size="12" />
            <span>{{ t('api.inspectProto') }}</span>
          </button>
          <button
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--sm"
            @click="handleFormatJson('grpc')"
          >
            <Code2 :size="12" />
            <span>{{ t('api.formatJson') }}</span>
          </button>
        </div>
      </div>

      <div v-if="state.protoInspect && state.protoInspect.length === 0" class="empty-muted">
        {{ t('api.grpcNoProto') }}
      </div>

      <div class="sm-field-grid">
        <label class="sm-field">
          <span class="sm-field-label">{{ t('api.grpcServiceLabel') }}</span>
          <div class="combo-input">
            <SmSelect
              v-if="protoServices.length > 0"
              class="compact-input"
              :model-value="state.grpcService"
              :options="grpcServiceOptions"
              :placeholder="`-- ${t('api.grpcSelectService')} --`"
              @change="handleGrpcServiceSelect($event)"
            />
            <input
              type="text"
              class="sm-input sm-mono compact-input"
              :value="state.grpcService"
              placeholder="demo.Greeter"
              @input="handleGrpcServiceSelect(($event.target as HTMLInputElement).value)"
            />
          </div>
        </label>

        <label class="sm-field">
          <span class="sm-field-label">{{ t('api.grpcMethodLabel') }}</span>
          <div class="combo-input">
            <SmSelect
              v-if="selectedServiceMethods.length > 0"
              class="compact-input"
              :model-value="state.grpcMethod"
              :options="grpcMethodOptions"
              :placeholder="`-- ${t('api.grpcSelectMethod')} --`"
              @change="handleGrpcMethodSelect($event)"
            />
            <input
              type="text"
              class="sm-input sm-mono compact-input"
              :value="state.grpcMethod"
              placeholder="SayHello"
              @input="handleGrpcMethodSelect(($event.target as HTMLInputElement).value)"
            />
          </div>
        </label>

        <label class="sm-field">
          <span class="sm-field-label">{{ t('api.grpcCallTypeLabel') }}</span>
          <SmSelect
            class="compact-input"
            :model-value="state.grpcCallType"
            :options="grpcCallTypeOptions"
            @change="handleGrpcCallTypeChange($event as GrpcCallType)"
          />
        </label>
      </div>

      <div class="gql-pane">
        <div class="pane-label">{{ t('api.grpcMessageLabel') }}</div>
        <MonacoTemplateEditor
          :model-value="state.grpcMessageJson"
          language="json"
          scene="outbound_json"
          :theme="theme"
          :min-height="150"
          @update:model-value="
            (val) => {
              state.grpcMessageJson = val
              emit('dirty')
            }
          "
        />
      </div>

      <div class="gql-pane">
        <KvTableEditor
          :model-value="state.grpcMetadata"
          :show-secret-hint="true"
          :interface-vars="interfaceVars"
          scene="outbound_request"
          @update:model-value="
            (rows) => {
              state.grpcMetadata = rows
              emit('dirty')
            }
          "
        >
          <template #toolbar-left>
            <span class="pane-label">{{ t('api.grpcMetadataLabel') }}</span>
          </template>
        </KvTableEditor>
      </div>
    </template>

    <!-- WebSocket Frame Editor -->
    <template v-else-if="state.protocol === 'websocket'">
      <div class="body-toolbar">
        <div class="ws-toolbar-left">
          <div class="mode-pills">
            <button
              type="button"
              class="mode-pill"
              :class="{ 'is-active': state.wsFrameType === 'text' }"
              @click="handleWsFrameTypeChange('text')"
            >
              {{ t('api.wsFrameText') }}
            </button>
            <button
              type="button"
              class="mode-pill"
              :class="{ 'is-active': state.wsFrameType === 'binary' }"
              @click="handleWsFrameTypeChange('binary')"
            >
              {{ t('api.wsFrameBinary') }}
            </button>
          </div>
          <span v-if="!isWsConnected" class="ws-connect-hint">
            {{ t('api.wsConnectFirstHint') }}
          </span>
        </div>

        <div class="toolbar-right">
          <button
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--sm"
            :disabled="!state.wsSendText"
            :title="t('api.clearRows')"
            @click="handleClearWsComposer"
          >
            <Trash2 :size="12" />
            <span>{{ t('api.clearRows') }}</span>
          </button>
          <button
            type="button"
            class="sm-btn sm-btn--sm"
            :disabled="!state.wsSendText.trim()"
            @click="handleSaveWsFrame"
          >
            <Plus :size="12" />
            <span>{{ t('api.wsSaveSnippet') }}</span>
          </button>
          <button
            type="button"
            class="sm-btn sm-btn--primary sm-btn--sm"
            data-testid="ws-send-btn"
            :disabled="!isWsConnected"
            :title="isWsConnected ? t('api.wsSendMessage') : t('api.wsConnectFirstHint')"
            @click="handleSendWsFrame()"
          >
            <Send :size="12" />
            <span>{{ t('api.wsSendMessage') }}</span>
          </button>
        </div>
      </div>

      <div class="gql-pane">
        <div class="pane-label">{{ t('api.wsMessagePayloadLabel') }}</div>
        <VarTextArea
          :rows="5"
          textarea-class="sm-textarea sm-mono"
          :model-value="state.wsSendText"
          :placeholder="t('api.wsSendPlaceholder')"
          :interface-vars="interfaceVars"
          scene="outbound_request"
          @update:model-value="
            (val) => {
              state.wsSendText = val
              emit('dirty')
            }
          "
          @keydown="
            (ev) => {
              if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
                ev.preventDefault()
                handleSendWsFrame()
              }
            }
          "
        />
      </div>

      <div v-if="wsSavedFrames.length > 0" class="ws-frame-list">
        <div class="pane-label">{{ t('api.wsSnippetListTitle') }} ({{ wsSavedFrames.length }})</div>
        <div v-for="(frame, idx) in wsSavedFrames" :key="idx" class="ws-frame-item">
          <span class="sm-pill-badge sm-pill-badge--accent">{{ frame.frame_type }}</span>
          <span class="ws-frame-payload sm-mono truncate">{{ frame.payload }}</span>
          <button
            type="button"
            class="sm-btn sm-btn--primary sm-btn--sm"
            :disabled="!isWsConnected"
            :title="isWsConnected ? t('api.wsSendMessage') : t('api.wsConnectFirstHint')"
            @click="handleSendWsFrame(frame)"
          >
            <Send :size="11" />
            <span>{{ t('api.send') }}</span>
          </button>
          <button
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--sm"
            @click="handleUseWsFrame(frame)"
          >
            <span>{{ t('api.wsUseFrame') }}</span>
          </button>
          <button
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm del-btn"
            @click="handleRemoveWsFrame(idx)"
          >
            <Trash2 :size="12" />
          </button>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.body-editor {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
  flex: 1 1 auto;
}

.body-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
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
  height: 24px;
  padding: 0 10px;
  border: none;
  border-radius: var(--sm-wb-radius-xs);
  background: transparent;
  color: var(--sm-wb-text-secondary);
  font-size: 11.5px;
  font-weight: 500;
}

.mode-pill:hover {
  color: var(--sm-wb-text);
}

.mode-pill.is-active {
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
  font-weight: 600;
}

.toolbar-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}

.format-notice {
  font-size: 11px;
  color: var(--sm-wb-success);
}

.body-none-hint {
  padding: 22px 12px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px dashed var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  color: var(--sm-wb-text-muted);
  font-size: 12px;
  text-align: center;
}

.editor-grow {
  flex: 1 1 auto;
  min-height: 200px;
  display: flex;
  flex-direction: column;
}

.inline-field {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.compact-input {
  height: 27px;
  padding: 0 8px;
  font-size: 12px;
}

.gql-split {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.gql-pane {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.pane-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--sm-wb-text-secondary);
}

.collapsible-panel {
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  overflow: hidden;
}

.collapsible-trigger {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border: none;
  background: var(--sm-wb-panel-alt);
  color: var(--sm-wb-text);
  font-size: 12px;
  font-weight: 600;
  text-align: left;
}

.collapsible-trigger:hover {
  background: var(--sm-wb-hover);
}

.collapsible-body {
  padding: 10px;
  max-height: 220px;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  border-top: 1px solid var(--sm-wb-border-subtle);
}

.schema-roots {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.schema-type-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.schema-type-row {
  padding: 6px 8px;
  border-radius: var(--sm-wb-radius-xs);
  background: var(--sm-wb-bg);
  border: 1px solid var(--sm-wb-border-subtle);
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.schema-type-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.schema-type-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.schema-fields {
  font-size: 11px;
  color: var(--sm-wb-text-secondary);
}

.empty-muted {
  font-size: 12px;
  color: var(--sm-wb-text-muted);
}

.combo-input {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ws-frame-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ws-toolbar-left {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.ws-connect-hint {
  font-size: 11.5px;
  color: var(--sm-wb-text-muted);
}

.ws-frame-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
}

.ws-frame-payload {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 11.5px;
  color: var(--sm-wb-text-regular);
}

.truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.del-btn:hover:not(:disabled) {
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
}

.body-type-control {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.body-type-label {
  min-width: 64px;
  font-size: 12px;
  font-weight: 500;
  color: var(--sm-wb-text-secondary);
  white-space: nowrap;
}

.body-mode-select {
  min-width: 196px;
  height: 28px;
  font-size: 12px;
}

.body-raw-format-select {
  min-width: 88px;
  height: 28px;
  font-size: 12px;
}

.multipart-editor {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.multipart-table-wrap {
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-md);
  background: var(--sm-wb-panel);
  overflow: auto;
}

.multipart-table td {
  padding: 4px 5px;
}

.multipart-table tr.is-disabled td {
  opacity: 0.55;
}

.mp-col-check {
  width: 30px;
  text-align: center;
}

.mp-col-key {
  width: 19%;
}

.mp-col-type {
  width: 78px;
}

.mp-col-val {
  width: 30%;
}

.mp-col-ct {
  width: 18%;
}

.mp-col-desc {
  width: 18%;
}

.mp-col-act {
  width: 32px;
  text-align: center;
}

.mp-input,
.mp-select {
  width: 100%;
  height: 26px;
  padding: 0 6px;
  font-size: 11.5px;
}

.mp-file-cell {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.mp-file-name {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 11.5px;
  color: var(--sm-wb-text-regular);
}

.multipart-table tr.is-disabled td {
  opacity: 0.55;
}

.mp-draft-check {
  opacity: 0.4;
  cursor: default;
}

.mp-draft-row :deep(.mp-input),
.mp-draft-row .mp-input,
.mp-draft-row :deep(.mp-select) {
  background: transparent;
  border-color: var(--sm-wb-border-subtle);
}

.mp-draft-row:hover :deep(.mp-input),
.mp-draft-row:hover .mp-input,
.mp-draft-row:hover :deep(.mp-select),
.mp-draft-row:focus-within :deep(.mp-input),
.mp-draft-row:focus-within .mp-input,
.mp-draft-row:focus-within :deep(.mp-select) {
  background: var(--sm-wb-input-bg);
  border-color: var(--sm-wb-border);
}

.mp-footer {
  display: flex;
  justify-content: flex-start;
}

.binary-upload-card {
  border: 1px dashed var(--sm-wb-border-strong);
  border-radius: var(--sm-wb-radius-md);
  background: var(--sm-wb-panel-alt);
  padding: 20px;
}

.binary-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  text-align: center;
}

.binary-icon {
  color: var(--sm-wb-accent);
  flex-shrink: 0;
}

.binary-hint {
  margin: 0;
  font-size: 12px;
  color: var(--sm-wb-text-secondary);
}

.binary-selected {
  display: flex;
  align-items: center;
  gap: 12px;
}

.binary-meta {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.binary-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.binary-sub {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 11px;
  color: var(--sm-wb-text-muted);
}

.binary-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
</style>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  History,
  Play,
  Plus,
  RotateCcw,
  Save,
  Send,
  Star,
  Trash2,
} from 'lucide-vue-next'
import MonacoTemplateEditor from '../MonacoTemplateEditor.vue'
import KvTableEditor from './KvTableEditor.vue'
import VarInput from '../common/VarInput.vue'
import VarTextArea from '../common/VarTextArea.vue'
import SmSelect from '../common/SmSelect.vue'
import { hostClient } from '../../services/hostClient.ts'
import { useTabsStore } from '../../stores/tabs.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type {
  ApiSpec,
  ExampleStub,
  ExampleVersionSummary,
  JsonValue,
  MatchMode,
  MatchOperator,
  SseEventSpec,
  UpstreamProxySpec,
  WsFrameSpec,
  WsFrameType,
  WsOnMessageRule,
  WsRulesSpec,
} from '../../types/host.ts'
import {
  cloneValue,
  computeApiKey,
  createDefaultExampleStub,
  headersRecordFromKvRows,
  reconcileHeaderKvRows,
  type KvRow,
} from '../../utils/apiDraft.ts'
import { formatCodeText } from '../../utils/codeFormat.ts'
import { formatHostError } from '../../utils/hostError.ts'
import {
  COMMON_CONTENT_TYPES,
  COMMON_HEADER_NAMES,
  COMMON_RESPONSE_HEADER_NAMES,
  getHeaderValueSuggestions,
} from '../../utils/httpDebugHelpers.ts'
import { prettyJsonLossless } from '../../utils/jsonPretty.ts'
import { MATCH_OPERATOR_OPTIONS } from '../../utils/matchOps.ts'
import type { SmSelectOption } from '../../utils/selectMenu.ts'

const props = withDefaults(
  defineProps<{
    api: ApiSpec
    workspaceId: string | null
    theme: 'dark' | 'light'
    showGlobalProxy?: boolean
    preferredStubName?: string | null
  }>(),
  {
    showGlobalProxy: true,
    preferredStubName: null,
  },
)

const emit = defineEmits<{
  (event: 'update:api', next: ApiSpec): void
  (event: 'debug-stub', stub: ExampleStub): void
}>()

const { t } = useI18n()
const tabs = useTabsStore()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()

interface MatchRuleRow {
  field: string
  operator: MatchOperator
  expected: string
}

const VALID_OPERATORS = new Set<MatchOperator>([
  'equalTo',
  'notEqual',
  'contains',
  'notContains',
  'matches',
  'exists',
  'absent',
])

const ALL_OPERATORS: Array<{ value: MatchOperator; labelKey: string }> =
  MATCH_OPERATOR_OPTIONS.map((item) => ({
    value: item.value as MatchOperator,
    labelKey: item.labelKey,
  }))

const delayStrategyOptions = computed<SmSelectOption[]>(() => [
  { value: 'fixed', label: t('mock.delayFixed') },
  { value: 'random', label: t('mock.delayRandom') },
])

const matchModeOptions = computed<SmSelectOption[]>(() => [
  { value: 'all', label: t('mock.matchModeAll') },
  { value: 'any', label: t('mock.matchModeAny') },
])

const responseFormatOptions: readonly SmSelectOption[] = [
  { value: 'json', label: 'json' },
  { value: 'text', label: 'text' },
  { value: 'xml', label: 'xml' },
  { value: 'html', label: 'html' },
]

const operatorOptions = computed<SmSelectOption[]>(() =>
  ALL_OPERATORS.map((opt) => ({
    value: opt.value,
    label: t(opt.labelKey),
  })),
)

const wsFrameTypeOptions: readonly SmSelectOption[] = [
  { value: 'text', label: 'text' },
  { value: 'binary', label: 'binary' },
]

const upstreamEnvOptions = computed<SmSelectOption[]>(() =>
  workspace.activeEnvironments.length === 0
    ? [{ value: '', label: t('mock.upstreamProxyNoEnv') }]
    : workspace.activeEnvironments.map((env) => ({
        value: env.slug,
        label: `${env.name} (${env.slug} · ${env.scope.toUpperCase()})`,
      })),
)

const selectedStubIndex = ref(0)
const showResponseHeaders = ref(false)
const showUpstreamProxy = ref(false)
const showSnapshots = ref(false)

// Template Preview State
const previewRunning = ref(false)
const previewOutput = ref('')
const previewError = ref('')
const formatNotice = ref('')

// Snapshot History State
const snapshots = ref<ExampleVersionSummary[]>([])
const snapshotsLoading = ref(false)
const snapshotNote = ref('')
const snapshotNotice = ref('')
const snapshotError = ref('')

let previewSeq = 0
let snapshotSeq = 0
let formatNoticeTimer: ReturnType<typeof setTimeout> | null = null
let snapshotDebounceTimer: ReturnType<typeof setTimeout> | null = null

function clearTransientStubState(): void {
  previewSeq += 1
  previewRunning.value = false
  previewOutput.value = ''
  previewError.value = ''
  snapshotSeq += 1
  snapshotsLoading.value = false
  snapshotError.value = ''
  snapshotNotice.value = ''
}

watch(
  () => [props.api.protocol, props.api.method, props.api.path],
  () => {
    if (props.api.examples.length === 0) {
      selectedStubIndex.value = 0
    } else if (selectedStubIndex.value >= props.api.examples.length) {
      selectedStubIndex.value = props.api.examples.length - 1
    }
    clearTransientStubState()
  },
)

watch(
  () => props.api.examples.length,
  (len) => {
    if (len === 0) {
      selectedStubIndex.value = 0
    } else if (selectedStubIndex.value >= len) {
      selectedStubIndex.value = len - 1
    }
  },
)

watch(
  () => [props.preferredStubName, props.api.examples.length] as const,
  ([preferred]) => {
    if (!preferred) return
    const idx = props.api.examples.findIndex((ex) => ex.name === preferred)
    if (idx >= 0) {
      selectedStubIndex.value = idx
    }
  },
  { immediate: true },
)

watch(selectedStubIndex, () => {
  clearTransientStubState()
})

const selectedStub = computed<ExampleStub | null>(
  () => props.api.examples[selectedStubIndex.value] ?? null,
)

const currentApiKey = computed(() => computeApiKey(props.api))

const currentContentType = computed<string>(() => {
  const stub = selectedStub.value
  if (!stub) return 'application/json'
  for (const [k, v] of Object.entries(stub.response_headers ?? {})) {
    if (k.toLowerCase() === 'content-type') return v
  }
  return ''
})

const responseHeaderRows = ref<KvRow[]>([])
let lastResponseHeaderStubKey = ''

watch(
  [currentApiKey, selectedStubIndex, () => selectedStub.value?.response_headers],
  ([apiKey, stubIdx, headers]) => {
    const stubKey = `${apiKey}::${stubIdx}`
    const reset = stubKey !== lastResponseHeaderStubKey
    lastResponseHeaderStubKey = stubKey
    responseHeaderRows.value = reconcileHeaderKvRows(responseHeaderRows.value, headers, reset)
  },
  { immediate: true, deep: true },
)

function isExistenceOp(op: MatchOperator): boolean {
  return op === 'exists' || op === 'absent'
}

function formatJsonScalar(val: JsonValue | undefined): string {
  if (val === undefined || val === null) return ''
  if (typeof val === 'string') return val
  return JSON.stringify(val)
}

function parseJsonScalar(raw: string): JsonValue {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (trimmed === 'null') return null
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed)
    if (Number.isFinite(n)) return n
  }
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed) as JsonValue
    } catch {
      return raw
    }
  }
  return raw
}

function decodeMatcherMap(map: Record<string, JsonValue> | undefined): MatchRuleRow[] {
  if (!map) return []
  const rows: MatchRuleRow[] = []
  for (const [field, spec] of Object.entries(map)) {
    let operator: MatchOperator = 'equalTo'
    let expected = ''

    if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
      const obj = spec as Record<string, JsonValue>
      if (typeof obj.operator === 'string' && VALID_OPERATORS.has(obj.operator as MatchOperator)) {
        operator = obj.operator as MatchOperator
        expected = isExistenceOp(operator)
          ? ''
          : formatJsonScalar(obj.expected !== undefined ? obj.expected : obj.value)
      } else {
        const entries = Object.entries(obj)
        if (entries.length === 1 && VALID_OPERATORS.has(entries[0][0] as MatchOperator)) {
          operator = entries[0][0] as MatchOperator
          expected = isExistenceOp(operator) ? '' : formatJsonScalar(entries[0][1])
        } else {
          expected = formatJsonScalar(spec)
        }
      }
    } else {
      expected = formatJsonScalar(spec)
    }

    rows.push({
      field,
      operator,
      expected,
    })
  }
  return rows
}

function encodeMatcherRows(
  rows: MatchRuleRow[],
  bucket: MatcherBucket,
): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {}
  for (const row of rows) {
    const key = row.field.trim()
    if (!key) continue
    if (isExistenceOp(row.operator)) {
      out[key] = { operator: row.operator }
    } else {
      out[key] = {
        operator: row.operator,
        // Headers and query values are always strings in HTTP; only body JSONPath values parse JSON scalars.
        expected: bucket === 'match_body' ? parseJsonScalar(row.expected) : row.expected,
      }
    }
  }
  return out
}

const headerMatchRows = computed<MatchRuleRow[]>(() =>
  decodeMatcherMap(selectedStub.value?.match_headers),
)
const queryMatchRows = computed<MatchRuleRow[]>(() =>
  decodeMatcherMap(selectedStub.value?.match_query),
)
const bodyMatchRows = computed<MatchRuleRow[]>(() =>
  decodeMatcherMap(selectedStub.value?.match_body),
)

function mutateApi(mutator: (draft: ApiSpec) => void): void {
  const next = cloneValue(props.api)
  mutator(next)
  emit('update:api', next)
}

function mutateSelectedStub(mutator: (stub: ExampleStub) => void): void {
  const idx = selectedStubIndex.value
  mutateApi((draft) => {
    const target = draft.examples[idx]
    if (!target) return
    mutator(target)
  })
}

function handleAddStub(): void {
  const nextIdx = props.api.examples.length
  const stub = createDefaultExampleStub(props.api.protocol, nextIdx)
  const existingNames = new Set(props.api.examples.map((e) => e.name))
  if (existingNames.has(stub.name)) {
    let seq = nextIdx + 1
    while (existingNames.has(`Stub ${seq}`)) seq += 1
    stub.name = `Stub ${seq}`
  }
  if (props.api.examples.some((e) => e.is_default)) {
    stub.is_default = false
  }
  mutateApi((draft) => {
    draft.examples.push(stub)
  })
  selectedStubIndex.value = nextIdx
}

function handleDuplicateStub(idx: number): void {
  const src = props.api.examples[idx]
  if (!src) return
  const copy = cloneValue(src)
  const existingNames = new Set(props.api.examples.map((e) => e.name))
  let candidate = `${src.name} (Copy)`
  let n = 2
  while (existingNames.has(candidate)) {
    candidate = `${src.name} (Copy ${n})`
    n += 1
  }
  copy.name = candidate
  copy.is_default = false
  copy.sort_order = props.api.examples.length + 1
  mutateApi((draft) => {
    draft.examples.push(copy)
  })
  selectedStubIndex.value = props.api.examples.length
}

function handleSetDefaultStub(idx: number): void {
  mutateApi((draft) => {
    draft.examples.forEach((item, i) => {
      item.is_default = i === idx
    })
  })
}

function handleDeleteStub(idx: number): void {
  mutateApi((draft) => {
    const removedWasDefault = draft.examples[idx]?.is_default ?? false
    draft.examples.splice(idx, 1)
    if (removedWasDefault && draft.examples.length > 0 && !draft.examples.some((e) => e.is_default)) {
      draft.examples[0].is_default = true
    }
  })
  if (selectedStubIndex.value >= props.api.examples.length - 1) {
    selectedStubIndex.value = Math.max(0, props.api.examples.length - 2)
  }
}

function handleContentTypeChange(val: string): void {
  mutateSelectedStub((stub) => {
    const nextHeaders: Record<string, string> = {}
    let updated = false
    for (const [k, v] of Object.entries(stub.response_headers ?? {})) {
      if (k.toLowerCase() === 'content-type') {
        if (val.trim()) {
          nextHeaders[k] = val.trim()
        }
        updated = true
      } else {
        nextHeaders[k] = v
      }
    }
    if (!updated && val.trim()) {
      nextHeaders['content-type'] = val.trim()
    }
    stub.response_headers = nextHeaders
  })
}

function handleResponseHeadersUpdate(rows: KvRow[]): void {
  responseHeaderRows.value = rows
  mutateSelectedStub((stub) => {
    stub.response_headers = headersRecordFromKvRows(rows)
  })
}

type MatcherBucket = 'match_headers' | 'match_query' | 'match_body'

function getBucketRows(bucket: MatcherBucket): MatchRuleRow[] {
  if (bucket === 'match_headers') return headerMatchRows.value.map((r) => ({ ...r }))
  if (bucket === 'match_query') return queryMatchRows.value.map((r) => ({ ...r }))
  return bodyMatchRows.value.map((r) => ({ ...r }))
}

function handleAddMatchRule(bucket: MatcherBucket): void {
  const rows = getBucketRows(bucket)
  rows.push({
    field: bucket === 'match_body' ? '$.field' : '',
    operator: 'equalTo',
    expected: '',
  })
  mutateSelectedStub((stub) => {
    // Allow placeholder key to persist while editing
    const map = encodeMatcherRows(rows, bucket)
    if (Object.keys(map).length < rows.length) {
      const placeholderKey =
        bucket === 'match_body'
          ? `$.field_${rows.length}`
          : bucket === 'match_headers'
            ? `x-header-${rows.length}`
            : `param_${rows.length}`
      map[placeholderKey] = { operator: 'equalTo', expected: '' }
    }
    stub[bucket] = map
  })
}

function handleUpdateMatchRule(
  bucket: MatcherBucket,
  rowIndex: number,
  patch: Partial<Pick<MatchRuleRow, 'field' | 'operator' | 'expected'>>,
): void {
  const rows = getBucketRows(bucket)
  if (!rows[rowIndex]) return
  rows[rowIndex] = { ...rows[rowIndex], ...patch }
  mutateSelectedStub((stub) => {
    stub[bucket] = encodeMatcherRows(rows, bucket)
  })
}

function handleRemoveMatchRule(bucket: MatcherBucket, rowIndex: number): void {
  const rows = getBucketRows(bucket)
  rows.splice(rowIndex, 1)
  mutateSelectedStub((stub) => {
    stub[bucket] = encodeMatcherRows(rows, bucket)
  })
}

function handleFormatTemplate(): void {
  const stub = selectedStub.value
  if (!stub) return
  const res = formatCodeText(stub.response_body, 'json', { prettyJson: prettyJsonLossless })
  mutateSelectedStub((target) => {
    target.response_body = res.text
  })
  formatNotice.value = res.message
  if (formatNoticeTimer) clearTimeout(formatNoticeTimer)
  formatNoticeTimer = setTimeout(() => {
    formatNotice.value = ''
    formatNoticeTimer = null
  }, 2000)
}

async function handlePreviewTemplate(): Promise<void> {
  const stub = selectedStub.value
  if (!stub) return
  const seq = ++previewSeq
  const originApiKey = currentApiKey.value
  const originStubIdx = selectedStubIndex.value
  previewRunning.value = true
  previewError.value = ''
  previewOutput.value = ''
  try {
    // Build non-secret active environment variables as preview context
    const activeEnv = workspace.activeEnvironments.find((e) => e.slug === workspace.activeEnvSlug)
    const vars: Record<string, JsonValue> = {}
    if (activeEnv) {
      for (const v of activeEnv.variables) {
        if (!v.is_secret && v.default_value !== null) {
          vars[v.key] = v.default_value
        }
      }
    }
    const rendered = await hostClient.templatePreview({
      template_source: stub.response_body,
      context: {
        vars,
        request: {
          method: props.api.method,
          path: props.api.path,
          headers: {},
          query: {},
          body: {},
        },
      },
    })
    if (
      seq !== previewSeq ||
      currentApiKey.value !== originApiKey ||
      selectedStubIndex.value !== originStubIdx
    ) {
      return
    }
    previewOutput.value =
      typeof rendered === 'string' ? rendered : JSON.stringify(rendered, null, 2)
  } catch (err: unknown) {
    if (
      seq !== previewSeq ||
      currentApiKey.value !== originApiKey ||
      selectedStubIndex.value !== originStubIdx
    ) {
      return
    }
    previewError.value = formatHostError(err, workbench.locale)
  } finally {
    if (seq === previewSeq) {
      previewRunning.value = false
    }
  }
}

// SSE Event Rules
function handleAddSseEvent(): void {
  mutateSelectedStub((stub) => {
    const list: SseEventSpec[] = stub.sse_events ? [...stub.sse_events] : []
    list.push({
      event: 'message',
      id: String(list.length + 1),
      delay_ms: 100,
      data: '{"ok":true}',
    })
    stub.sse_events = list
  })
}

function handleUpdateSseEvent(index: number, patch: Partial<SseEventSpec>): void {
  mutateSelectedStub((stub) => {
    const list: SseEventSpec[] = stub.sse_events ? [...stub.sse_events] : []
    if (!list[index]) return
    list[index] = { ...list[index], ...patch }
    stub.sse_events = list
  })
}

function handleRemoveSseEvent(index: number): void {
  mutateSelectedStub((stub) => {
    const list: SseEventSpec[] = stub.sse_events ? [...stub.sse_events] : []
    list.splice(index, 1)
    stub.sse_events = list
  })
}

// WebSocket Rules
function ensureWsRules(stub: ExampleStub): WsRulesSpec {
  if (!stub.ws_rules) {
    stub.ws_rules = {
      on_connect: [],
      on_message: [],
      interval_push: null,
    }
  }
  return stub.ws_rules
}

function handleAddWsOnConnect(): void {
  mutateSelectedStub((stub) => {
    const rules = ensureWsRules(stub)
    rules.on_connect.push({ frame_type: 'text', payload: '{"event":"connected"}' })
  })
}

function handleUpdateWsOnConnect(index: number, patch: Partial<WsFrameSpec>): void {
  mutateSelectedStub((stub) => {
    const rules = ensureWsRules(stub)
    if (!rules.on_connect[index]) return
    rules.on_connect[index] = { ...rules.on_connect[index], ...patch }
  })
}

function handleRemoveWsOnConnect(index: number): void {
  mutateSelectedStub((stub) => {
    const rules = ensureWsRules(stub)
    rules.on_connect.splice(index, 1)
  })
}

function handleAddWsOnMessage(): void {
  mutateSelectedStub((stub) => {
    const rules = ensureWsRules(stub)
    rules.on_message.push({
      match_operator: 'contains',
      match_value: 'ping',
      reply_delay_ms: 10,
      replies: [{ frame_type: 'text', payload: '{"event":"pong"}' }],
    })
  })
}

function handleUpdateWsOnMessage(
  index: number,
  mutator: (rule: WsOnMessageRule) => void,
): void {
  mutateSelectedStub((stub) => {
    const rules = ensureWsRules(stub)
    if (!rules.on_message[index]) return
    mutator(rules.on_message[index])
  })
}

function handleRemoveWsOnMessage(index: number): void {
  mutateSelectedStub((stub) => {
    const rules = ensureWsRules(stub)
    rules.on_message.splice(index, 1)
  })
}

function handleToggleWsIntervalPush(enabled: boolean): void {
  mutateSelectedStub((stub) => {
    const rules = ensureWsRules(stub)
    if (enabled) {
      rules.interval_push = {
        enabled: true,
        interval_ms: rules.interval_push?.interval_ms ?? 3000,
        payload: rules.interval_push?.payload ?? '{"event":"heartbeat"}',
      }
    } else if (rules.interval_push) {
      rules.interval_push.enabled = false
    }
  })
}

function handleUpdateWsIntervalPush(field: 'interval_ms' | 'payload', value: string | number): void {
  mutateSelectedStub((stub) => {
    const rules = ensureWsRules(stub)
    if (!rules.interval_push) {
      rules.interval_push = { enabled: true, interval_ms: 3000, payload: '' }
    }
    if (field === 'interval_ms') {
      const n = Number(value)
      rules.interval_push.interval_ms = Number.isFinite(n) && n >= 50 ? Math.round(n) : 50
    } else {
      rules.interval_push.payload = String(value)
    }
  })
}

// Workspace Upstream Proxy Configuration
const upstreamProxy = computed<UpstreamProxySpec>(() => {
  const existing = workspace.draftProject?.project.upstream_proxy
  if (existing) return existing
  return {
    enabled: false,
    target_env_slug: workspace.activeEnvironments[0]?.slug ?? '',
    record_on_miss: false,
  }
})

function updateUpstreamProxy(patch: Partial<UpstreamProxySpec>): void {
  workspace.mutateDraftProject((project) => {
    const current = project.project.upstream_proxy ?? {
      enabled: false,
      target_env_slug: project.environments[0]?.slug ?? '',
      record_on_miss: false,
    }
    project.project.upstream_proxy = {
      ...current,
      ...patch,
    }
  })
}

// Stub Snapshot History & Rollback
function isCurrentSnapshotContext(
  seq: number,
  wsId: string,
  apiKey: string,
  stubName: string,
): boolean {
  return (
    seq === snapshotSeq &&
    props.workspaceId === wsId &&
    currentApiKey.value === apiKey &&
    (selectedStub.value?.name ?? '') === stubName
  )
}

async function refreshSnapshots(): Promise<void> {
  const wsId = props.workspaceId
  const stub = selectedStub.value
  const stubName = stub?.name ?? ''
  const apiKey = currentApiKey.value
  const seq = ++snapshotSeq
  if (!wsId || !stub || !stubName.trim()) {
    snapshots.value = []
    snapshotsLoading.value = false
    return
  }
  snapshotsLoading.value = true
  snapshotError.value = ''
  try {
    const list = await hostClient.exampleVersionsList(wsId, apiKey, stubName, 50)
    if (!isCurrentSnapshotContext(seq, wsId, apiKey, stubName)) return
    snapshots.value = list
  } catch (err: unknown) {
    if (!isCurrentSnapshotContext(seq, wsId, apiKey, stubName)) return
    snapshotError.value = formatHostError(err, workbench.locale)
  } finally {
    if (seq === snapshotSeq) {
      snapshotsLoading.value = false
    }
  }
}

async function handleCreateSnapshot(): Promise<void> {
  const wsId = props.workspaceId
  const stub = selectedStub.value
  const stubName = stub?.name ?? ''
  const apiKey = currentApiKey.value
  if (!wsId || !stub || !stubName.trim()) return
  const seq = ++snapshotSeq
  snapshotsLoading.value = true
  snapshotError.value = ''
  snapshotNotice.value = ''
  try {
    await hostClient.exampleVersionSnapshot(
      wsId,
      apiKey,
      cloneValue(stub),
      snapshotNote.value.trim() || null,
    )
    if (!isCurrentSnapshotContext(seq, wsId, apiKey, stubName)) return
    snapshotNote.value = ''
    snapshotNotice.value = t('mock.snapshotSaved')
    await refreshSnapshots()
  } catch (err: unknown) {
    if (!isCurrentSnapshotContext(seq, wsId, apiKey, stubName)) return
    snapshotError.value = formatHostError(err, workbench.locale)
  } finally {
    if (seq === snapshotSeq) {
      snapshotsLoading.value = false
    }
  }
}

async function handleRollbackSnapshot(versionId: number): Promise<void> {
  const wsId = props.workspaceId
  const apiKey = currentApiKey.value
  if (!wsId) return
  if (
    workspace.isDirty &&
    typeof window !== 'undefined' &&
    !window.confirm(t('mock.confirmRollbackDirty'))
  ) {
    return
  }
  const seq = ++snapshotSeq
  snapshotsLoading.value = true
  snapshotError.value = ''
  snapshotNotice.value = ''
  try {
    await hostClient.exampleVersionRollback(wsId, versionId)
    if (seq !== snapshotSeq || props.workspaceId !== wsId) return
    await workspace.selectWorkspace(wsId)
    if (seq !== snapshotSeq || props.workspaceId !== wsId) return
    for (const tab of tabs.tabs) {
      if (tab.workspaceId === wsId) {
        tabs.markTabDirty(tab.id, false)
      }
    }
    snapshotNotice.value = t('mock.snapshotRolledBack')
    if (currentApiKey.value === apiKey) {
      await refreshSnapshots()
    }
  } catch (err: unknown) {
    if (seq !== snapshotSeq || props.workspaceId !== wsId) return
    snapshotError.value = formatHostError(err, workbench.locale)
  } finally {
    if (seq === snapshotSeq) {
      snapshotsLoading.value = false
    }
  }
}

watch(
  () => [showSnapshots.value, props.workspaceId, currentApiKey.value, selectedStubIndex.value],
  ([open]) => {
    if (snapshotDebounceTimer) {
      clearTimeout(snapshotDebounceTimer)
      snapshotDebounceTimer = null
    }
    if (open) {
      void refreshSnapshots()
    }
  },
)

watch(
  () => selectedStub.value?.name,
  (nextName) => {
    if (snapshotDebounceTimer) {
      clearTimeout(snapshotDebounceTimer)
      snapshotDebounceTimer = null
    }
    if (!showSnapshots.value) return
    if (!nextName || !nextName.trim()) {
      snapshotSeq += 1
      snapshots.value = []
      snapshotsLoading.value = false
      return
    }
    snapshotDebounceTimer = setTimeout(() => {
      snapshotDebounceTimer = null
      if (showSnapshots.value) {
        void refreshSnapshots()
      }
    }, 300)
  },
)

onBeforeUnmount(() => {
  if (formatNoticeTimer) clearTimeout(formatNoticeTimer)
  if (snapshotDebounceTimer) clearTimeout(snapshotDebounceTimer)
})
</script>

<template>
  <div class="mock-rules-editor">
    <!-- Left Stubs List Rail -->
    <aside class="stubs-rail">
      <div class="stubs-rail-header">
        <span class="stubs-rail-title">{{ t('mock.stubsListTitle') }}</span>
        <button
          type="button"
          class="sm-btn sm-btn--primary sm-btn--sm"
          @click="handleAddStub"
        >
          <Plus :size="12" />
          <span>{{ t('mock.addStub') }}</span>
        </button>
      </div>

      <div class="stubs-list sm-scroll">
        <div v-if="api.examples.length === 0" class="stubs-empty">
          {{ t('mock.noStubsEmpty') }}
        </div>

        <div
          v-for="(stub, idx) in api.examples"
          :key="`${stub.name}-${idx}`"
          class="stub-item"
          :class="{ 'is-active': idx === selectedStubIndex }"
          @click="selectedStubIndex = idx"
        >
          <div class="stub-item-top">
            <span class="stub-item-name truncate">{{ stub.name || `Stub ${idx + 1}` }}</span>
            <span class="sm-pill-badge sm-pill-badge--accent">{{ stub.status_code }}</span>
          </div>

          <div class="stub-item-meta">
            <span v-if="stub.is_default" class="sm-pill-badge sm-pill-badge--success">
              {{ t('mock.defaultBadge') }}
            </span>
            <span v-if="stub.is_recorded" class="sm-pill-badge sm-pill-badge--warning">
              {{ t('mock.recordedBadge') }}
            </span>
            <span class="stub-meta-text sm-mono">#{{ stub.sort_order }}</span>
            <span v-if="stub.response_delay > 0" class="stub-meta-text sm-mono">
              {{ stub.response_delay }}ms
            </span>
          </div>

          <div class="stub-item-actions" @click.stop>
            <button
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
              :title="t('mockService.debugInApiCaller')"
              :aria-label="t('mockService.debugInApiCaller')"
              @click="emit('debug-stub', stub)"
            >
              <Send :size="12" />
            </button>
            <button
              v-if="!stub.is_default"
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
              :title="t('mock.setDefaultStub')"
              @click="handleSetDefaultStub(idx)"
            >
              <Star :size="12" />
            </button>
            <button
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
              :title="t('mock.duplicateStub')"
              @click="handleDuplicateStub(idx)"
            >
              <Copy :size="12" />
            </button>
            <button
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm del-btn"
              :title="t('mock.deleteStub')"
              @click="handleDeleteStub(idx)"
            >
              <Trash2 :size="12" />
            </button>
          </div>
        </div>
      </div>
    </aside>

    <!-- Right Selected Stub Detail Editor -->
    <div class="stub-detail sm-scroll">
      <div v-if="!selectedStub" class="sm-empty-state">
        <p class="empty-muted">{{ t('mock.noStubsEmpty') }}</p>
        <button type="button" class="sm-btn sm-btn--primary sm-btn--sm" @click="handleAddStub">
          <Plus :size="13" />
          <span>{{ t('mock.addStub') }}</span>
        </button>
      </div>

      <template v-else>
        <!-- Core Stub Properties -->
        <section class="sm-section-card">
          <div class="sm-field-grid">
            <label class="sm-field">
              <span class="sm-field-label">{{ t('mock.stubNameLabel') }}</span>
              <input
                type="text"
                class="sm-input compact-input"
                :value="selectedStub.name"
                @input="
                  mutateSelectedStub((s) => {
                    s.name = ($event.target as HTMLInputElement).value
                  })
                "
              />
            </label>

            <label class="sm-field">
              <span class="sm-field-label">{{ t('mock.priorityLabel') }}</span>
              <input
                type="number"
                class="sm-input sm-mono compact-input"
                :value="selectedStub.sort_order"
                @input="
                  mutateSelectedStub((s) => {
                    const n = Number(($event.target as HTMLInputElement).value)
                    s.sort_order = Number.isFinite(n) ? Math.round(n) : 0
                  })
                "
              />
            </label>

            <label class="sm-field">
              <span class="sm-field-label">{{ t('mock.statusCodeLabel') }}</span>
              <input
                type="number"
                min="100"
                max="599"
                class="sm-input sm-mono compact-input"
                :value="selectedStub.status_code"
                @input="
                  mutateSelectedStub((s) => {
                    const n = Number(($event.target as HTMLInputElement).value)
                    s.status_code = Number.isFinite(n) ? Math.max(100, Math.min(599, Math.round(n))) : 200
                  })
                "
              />
            </label>

            <label class="sm-field">
              <span class="sm-field-label">{{ t('mock.contentTypeLabel') }}</span>
              <VarInput
                input-class="sm-input sm-mono compact-input"
                :model-value="currentContentType"
                :static-suggestions="COMMON_CONTENT_TYPES"
                :open-static-on-focus="true"
                :api-key="currentApiKey"
                mode="mock"
                scene="mock_text"
                placeholder="application/json"
                @update:model-value="handleContentTypeChange($event)"
              />
            </label>

            <label class="sm-field">
              <span class="sm-field-label">{{ t('mock.delayStrategyLabel') }}</span>
              <SmSelect
                class="compact-input"
                :model-value="selectedStub.delay_strategy || 'fixed'"
                :options="delayStrategyOptions"
                @change="
                  mutateSelectedStub((s) => {
                    s.delay_strategy = $event
                  })
                "
              />
            </label>

            <label v-if="(selectedStub.delay_strategy || 'fixed') === 'fixed'" class="sm-field">
              <span class="sm-field-label">{{ t('mock.delayMsLabel') }}</span>
              <input
                type="number"
                min="0"
                class="sm-input sm-mono compact-input"
                :value="selectedStub.response_delay"
                @input="
                  mutateSelectedStub((s) => {
                    const n = Number(($event.target as HTMLInputElement).value)
                    s.response_delay = Number.isFinite(n) && n >= 0 ? Math.round(n) : 0
                  })
                "
              />
            </label>

            <template v-else>
              <label class="sm-field">
                <span class="sm-field-label">{{ t('mock.delayMinLabel') }}</span>
                <input
                  type="number"
                  min="0"
                  class="sm-input sm-mono compact-input"
                  :value="selectedStub.delay_min"
                  @input="
                    mutateSelectedStub((s) => {
                      const n = Number(($event.target as HTMLInputElement).value)
                      s.delay_min = Number.isFinite(n) && n >= 0 ? Math.round(n) : 0
                    })
                  "
                />
              </label>
              <label class="sm-field">
                <span class="sm-field-label">{{ t('mock.delayMaxLabel') }}</span>
                <input
                  type="number"
                  min="0"
                  class="sm-input sm-mono compact-input"
                  :value="selectedStub.delay_max"
                  @input="
                    mutateSelectedStub((s) => {
                      const n = Number(($event.target as HTMLInputElement).value)
                      s.delay_max = Number.isFinite(n) && n >= 0 ? Math.round(n) : 0
                    })
                  "
                />
              </label>
            </template>

            <label class="sm-field">
              <span class="sm-field-label">{{ t('mock.matchModeLabel') }}</span>
              <SmSelect
                class="compact-input"
                :model-value="selectedStub.match_mode"
                :options="matchModeOptions"
                @change="
                  mutateSelectedStub((s) => {
                    s.match_mode = $event as MatchMode
                  })
                "
              />
            </label>

            <label class="sm-field">
              <span class="sm-field-label">{{ t('mock.responseFormatLabel') }}</span>
              <SmSelect
                class="compact-input"
                :model-value="selectedStub.response_format || 'json'"
                :options="responseFormatOptions"
                @change="
                  mutateSelectedStub((s) => {
                    s.response_format = $event
                  })
                "
              />
            </label>
          </div>

          <!-- Collapsible Custom Response Headers -->
          <div class="sub-collapsible">
            <button
              type="button"
              class="sub-toggle"
              @click="showResponseHeaders = !showResponseHeaders"
            >
              <ChevronDown v-if="showResponseHeaders" :size="13" />
              <ChevronRight v-else :size="13" />
              <span>{{ t('mock.responseHeadersToggle') }}</span>
              <span class="sm-pill-badge">{{ responseHeaderRows.length }}</span>
            </button>
            <div v-if="showResponseHeaders" class="sub-collapsible-body">
              <KvTableEditor
                :model-value="responseHeaderRows"
                :key-suggestions="COMMON_RESPONSE_HEADER_NAMES"
                :value-suggestions-for-key="getHeaderValueSuggestions"
                :api-key="currentApiKey"
                mode="mock"
                scene="mock_text"
                @update:model-value="handleResponseHeadersUpdate"
              />
            </div>
          </div>
        </section>

        <!-- Match Conditions (Headers / Query / Body JSONPath) -->
        <section class="sm-section-card">
          <div class="sm-section-header">
            <h4 class="sm-section-title">{{ t('editor.matchRules') }}</h4>
          </div>

          <div
            v-for="bucket in (['match_headers', 'match_query', 'match_body'] as const)"
            :key="bucket"
            class="matcher-group"
          >
            <div class="matcher-group-header">
              <span class="sm-field-label">
                {{
                  bucket === 'match_headers'
                    ? t('mock.matchHeadersLabel')
                    : bucket === 'match_query'
                      ? t('mock.matchQueryLabel')
                      : t('mock.matchBodyLabel')
                }}
              </span>
              <button
                type="button"
                class="sm-btn sm-btn--ghost sm-btn--sm"
                @click="handleAddMatchRule(bucket)"
              >
                <Plus :size="11" />
                <span>{{ t('mock.matchAddRule') }}</span>
              </button>
            </div>

            <div
              v-if="
                (bucket === 'match_headers'
                  ? headerMatchRows
                  : bucket === 'match_query'
                    ? queryMatchRows
                    : bodyMatchRows
                ).length === 0
              "
              class="matcher-empty"
            >
              {{ t('mock.matchRulesEmpty') }}
            </div>

            <div v-else class="matcher-rows">
              <div
                v-for="(row, rIdx) in bucket === 'match_headers'
                  ? headerMatchRows
                  : bucket === 'match_query'
                    ? queryMatchRows
                    : bodyMatchRows"
                :key="`${bucket}-${rIdx}`"
                class="matcher-row"
              >
                <VarInput
                  input-class="sm-input sm-mono compact-input"
                  :model-value="row.field"
                  :static-suggestions="bucket === 'match_headers' ? COMMON_HEADER_NAMES : []"
                  :open-static-on-focus="bucket === 'match_headers'"
                  :template-suggest="false"
                  :placeholder="
                    bucket === 'match_body'
                      ? t('mock.matchJsonPathPlaceholder')
                      : t('mock.matchFieldPlaceholder')
                  "
                  @update:model-value="
                    handleUpdateMatchRule(bucket, rIdx, {
                      field: $event,
                    })
                  "
                />
                <SmSelect
                  class="compact-input"
                  :model-value="row.operator"
                  :options="operatorOptions"
                  :menu-min-width="180"
                  @change="
                    handleUpdateMatchRule(bucket, rIdx, {
                      operator: $event as MatchOperator,
                    })
                  "
                />
                <VarInput
                  input-class="sm-input sm-mono compact-input"
                  :model-value="isExistenceOp(row.operator) ? '' : row.expected"
                  :disabled="isExistenceOp(row.operator)"
                  :placeholder="
                    isExistenceOp(row.operator)
                      ? t('api.assertionDisabledHint')
                      : t('api.valuePlaceholder')
                  "
                  :api-key="currentApiKey"
                  mode="mock"
                  scene="match_condition"
                  @update:model-value="
                    handleUpdateMatchRule(bucket, rIdx, {
                      expected: $event,
                    })
                  "
                />
                <button
                  type="button"
                  class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm del-btn"
                  @click="handleRemoveMatchRule(bucket, rIdx)"
                >
                  <Trash2 :size="12" />
                </button>
              </div>
            </div>
          </div>
        </section>

        <!-- Dynamic Response Template Editor + Real-time Preview -->
        <section class="sm-section-card">
          <div class="sm-section-header">
            <h4 class="sm-section-title">{{ t('mock.responseBodyLabel') }}</h4>
            <div class="inline-actions">
              <span v-if="formatNotice" class="notice-ok">{{ formatNotice }}</span>
              <button
                type="button"
                class="sm-btn sm-btn--ghost sm-btn--sm"
                @click="handleFormatTemplate"
              >
                <Code2 :size="12" />
                <span>{{ t('mock.formatTemplate') }}</span>
              </button>
              <button
                type="button"
                class="sm-btn sm-btn--primary sm-btn--sm"
                :disabled="previewRunning"
                @click="handlePreviewTemplate"
              >
                <Play :size="12" />
                <span>{{ t('mock.previewTemplate') }}</span>
              </button>
            </div>
          </div>

          <MonacoTemplateEditor
            :model-value="selectedStub.response_body"
            :language="selectedStub.response_format === 'json' ? 'json' : 'plaintext'"
            :scene="selectedStub.response_format === 'json' ? 'mock_body' : 'mock_text'"
            :theme="theme"
            :min-height="200"
            @update:model-value="
              (val) => {
                mutateSelectedStub((s) => {
                  s.response_body = val
                })
              }
            "
          />

          <div v-if="previewError" class="sm-alert sm-alert--danger" role="alert">
            <span>{{ t('mock.previewErrorTitle') }}: {{ previewError }}</span>
          </div>

          <div v-if="previewOutput" class="preview-box">
            <div class="sm-field-label">{{ t('mock.previewOutputLabel') }}</div>
            <pre class="sm-code-pre sm-scroll preview-pre">{{ previewOutput }}</pre>
          </div>
        </section>

        <!-- Protocol-Specific: SSE Event Stream Rules -->
        <section v-if="api.protocol === 'sse'" class="sm-section-card">
          <div class="sm-section-header">
            <h4 class="sm-section-title">{{ t('mock.sseEventsTitle') }}</h4>
            <button type="button" class="sm-btn sm-btn--sm" @click="handleAddSseEvent">
              <Plus :size="12" />
              <span>{{ t('mock.addSseEvent') }}</span>
            </button>
          </div>

          <div v-if="!(selectedStub.sse_events && selectedStub.sse_events.length)" class="matcher-empty">
            {{ t('mock.sseEmpty') }}
          </div>

          <div v-else class="proto-rule-list">
            <div
              v-for="(ev, idx) in selectedStub.sse_events ?? []"
              :key="idx"
              class="proto-rule-card"
            >
              <div class="sm-field-grid">
                <label class="sm-field">
                  <span class="sm-field-label">{{ t('mock.sseEventName') }}</span>
                  <input
                    type="text"
                    class="sm-input sm-mono compact-input"
                    :value="ev.event"
                    @input="
                      handleUpdateSseEvent(idx, { event: ($event.target as HTMLInputElement).value })
                    "
                  />
                </label>
                <label class="sm-field">
                  <span class="sm-field-label">{{ t('mock.sseEventId') }}</span>
                  <input
                    type="text"
                    class="sm-input sm-mono compact-input"
                    :value="ev.id ?? ''"
                    @input="
                      handleUpdateSseEvent(idx, {
                        id: ($event.target as HTMLInputElement).value || null,
                      })
                    "
                  />
                </label>
                <label class="sm-field">
                  <span class="sm-field-label">{{ t('mock.sseEventDelay') }}</span>
                  <input
                    type="number"
                    min="0"
                    class="sm-input sm-mono compact-input"
                    :value="ev.delay_ms"
                    @input="
                      handleUpdateSseEvent(idx, {
                        delay_ms: Math.max(0, Number(($event.target as HTMLInputElement).value) || 0),
                      })
                    "
                  />
                </label>
              </div>
              <div class="sse-data-row">
                <VarTextArea
                  :rows="2"
                  textarea-class="sm-textarea sm-mono"
                  :model-value="ev.data"
                  :placeholder="t('mock.sseEventData')"
                  :api-key="currentApiKey"
                  mode="mock"
                  scene="mock_text"
                  @update:model-value="handleUpdateSseEvent(idx, { data: $event })"
                />
                <button
                  type="button"
                  class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm del-btn"
                  @click="handleRemoveSseEvent(idx)"
                >
                  <Trash2 :size="12" />
                </button>
              </div>
            </div>
          </div>
        </section>

        <!-- Protocol-Specific: WebSocket Frame Rules -->
        <section v-if="api.protocol === 'websocket'" class="sm-section-card">
          <div class="sm-section-header">
            <h4 class="sm-section-title">{{ t('mock.wsRulesTitle') }}</h4>
          </div>

          <!-- on_connect -->
          <div class="matcher-group">
            <div class="matcher-group-header">
              <span class="sm-field-label">{{ t('mock.wsOnConnectTitle') }}</span>
              <button type="button" class="sm-btn sm-btn--ghost sm-btn--sm" @click="handleAddWsOnConnect">
                <Plus :size="11" />
                <span>{{ t('mock.wsAddOnConnect') }}</span>
              </button>
            </div>
            <div
              v-if="!(selectedStub.ws_rules?.on_connect && selectedStub.ws_rules.on_connect.length)"
              class="matcher-empty"
            >
              {{ t('mock.wsEmpty') }}
            </div>
            <div v-else class="proto-rule-list">
              <div
                v-for="(frame, idx) in selectedStub.ws_rules?.on_connect ?? []"
                :key="idx"
                class="ws-connect-row"
              >
                <SmSelect
                  class="compact-input"
                  :model-value="frame.frame_type"
                  :options="wsFrameTypeOptions"
                  @change="
                    handleUpdateWsOnConnect(idx, {
                      frame_type: $event as WsFrameType,
                    })
                  "
                />
                <VarInput
                  input-class="sm-input sm-mono compact-input"
                  :model-value="frame.payload"
                  :api-key="currentApiKey"
                  mode="mock"
                  scene="mock_text"
                  @update:model-value="
                    handleUpdateWsOnConnect(idx, {
                      payload: $event,
                    })
                  "
                />
                <button
                  type="button"
                  class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm del-btn"
                  @click="handleRemoveWsOnConnect(idx)"
                >
                  <Trash2 :size="12" />
                </button>
              </div>
            </div>
          </div>

          <!-- on_message -->
          <div class="matcher-group">
            <div class="matcher-group-header">
              <span class="sm-field-label">{{ t('mock.wsOnMessageTitle') }}</span>
              <button type="button" class="sm-btn sm-btn--ghost sm-btn--sm" @click="handleAddWsOnMessage">
                <Plus :size="11" />
                <span>{{ t('mock.wsAddOnMessage') }}</span>
              </button>
            </div>
            <div
              v-if="!(selectedStub.ws_rules?.on_message && selectedStub.ws_rules.on_message.length)"
              class="matcher-empty"
            >
              {{ t('mock.wsEmpty') }}
            </div>
            <div v-else class="proto-rule-list">
              <div
                v-for="(rule, idx) in selectedStub.ws_rules?.on_message ?? []"
                :key="idx"
                class="proto-rule-card"
              >
                <div class="sm-field-grid">
                  <label class="sm-field">
                    <span class="sm-field-label">{{ t('mock.wsMatchOp') }}</span>
                    <SmSelect
                      class="compact-input"
                      :model-value="rule.match_operator"
                      :options="operatorOptions"
                      :menu-min-width="180"
                      @change="
                        handleUpdateWsOnMessage(idx, (r) => {
                          r.match_operator = $event as MatchOperator
                        })
                      "
                    />
                  </label>
                  <label class="sm-field">
                    <span class="sm-field-label">{{ t('mock.wsMatchVal') }}</span>
                    <VarInput
                      input-class="sm-input sm-mono compact-input"
                      :model-value="rule.match_value"
                      :api-key="currentApiKey"
                      mode="mock"
                      scene="match_condition"
                      @update:model-value="
                        handleUpdateWsOnMessage(idx, (r) => {
                          r.match_value = $event
                        })
                      "
                    />
                  </label>
                  <label class="sm-field">
                    <span class="sm-field-label">{{ t('mock.wsReplyDelay') }}</span>
                    <input
                      type="number"
                      min="0"
                      class="sm-input sm-mono compact-input"
                      :value="rule.reply_delay_ms"
                      @input="
                        handleUpdateWsOnMessage(idx, (r) => {
                          r.reply_delay_ms = Math.max(
                            0,
                            Number(($event.target as HTMLInputElement).value) || 0,
                          )
                        })
                      "
                    />
                  </label>
                </div>
                <div class="sse-data-row">
                  <VarInput
                    input-class="sm-input sm-mono compact-input"
                    :model-value="rule.replies[0]?.payload ?? ''"
                    :placeholder="t('mock.wsReplyPayload')"
                    :api-key="currentApiKey"
                    mode="mock"
                    scene="mock_text"
                    @update:model-value="
                      handleUpdateWsOnMessage(idx, (r) => {
                        if (r.replies.length === 0) {
                          r.replies.push({ frame_type: 'text', payload: $event })
                        } else {
                          r.replies[0].payload = $event
                        }
                      })
                    "
                  />
                  <button
                    type="button"
                    class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm del-btn"
                    @click="handleRemoveWsOnMessage(idx)"
                  >
                    <Trash2 :size="12" />
                  </button>
                </div>
              </div>
            </div>
          </div>

          <!-- interval_push -->
          <div class="matcher-group">
            <label class="sm-checkbox-label">
              <input
                type="checkbox"
                class="sm-checkbox"
                :checked="Boolean(selectedStub.ws_rules?.interval_push?.enabled)"
                @change="handleToggleWsIntervalPush(($event.target as HTMLInputElement).checked)"
              />
              <span>{{ t('mock.wsIntervalPushTitle') }}</span>
            </label>
            <div v-if="selectedStub.ws_rules?.interval_push?.enabled" class="sm-field-grid">
              <label class="sm-field">
                <span class="sm-field-label">{{ t('mock.wsIntervalMs') }}</span>
                <input
                  type="number"
                  min="50"
                  class="sm-input sm-mono compact-input"
                  :value="selectedStub.ws_rules.interval_push.interval_ms"
                  @input="
                    handleUpdateWsIntervalPush(
                      'interval_ms',
                      Number(($event.target as HTMLInputElement).value),
                    )
                  "
                />
              </label>
              <label class="sm-field">
                <span class="sm-field-label">{{ t('mock.wsIntervalPayload') }}</span>
                <VarInput
                  input-class="sm-input sm-mono compact-input"
                  :model-value="selectedStub.ws_rules.interval_push.payload"
                  :api-key="currentApiKey"
                  mode="mock"
                  scene="mock_text"
                  @update:model-value="
                    handleUpdateWsIntervalPush('payload', $event)
                  "
                />
              </label>
            </div>
          </div>
        </section>

        <!-- Upstream Proxy Collapsible Section -->
        <section v-if="showGlobalProxy" class="sm-section-card">
          <button
            type="button"
            class="sub-toggle"
            @click="showUpstreamProxy = !showUpstreamProxy"
          >
            <ChevronDown v-if="showUpstreamProxy" :size="13" />
            <ChevronRight v-else :size="13" />
            <span>{{ t('mock.upstreamProxyTitle') }}</span>
            <span
              class="sm-pill-badge"
              :class="upstreamProxy.enabled ? 'sm-pill-badge--success' : ''"
            >
              {{ upstreamProxy.enabled ? 'ON' : 'OFF' }}
            </span>
          </button>

          <div v-if="showUpstreamProxy" class="sub-collapsible-body">
            <div class="proxy-controls">
              <label class="sm-checkbox-label">
                <input
                  type="checkbox"
                  class="sm-checkbox"
                  :checked="upstreamProxy.enabled"
                  @change="updateUpstreamProxy({ enabled: ($event.target as HTMLInputElement).checked })"
                />
                <span>{{ t('mock.upstreamProxyEnable') }}</span>
              </label>

              <label class="sm-checkbox-label">
                <input
                  type="checkbox"
                  class="sm-checkbox"
                  :checked="upstreamProxy.record_on_miss"
                  :disabled="!upstreamProxy.enabled"
                  @change="
                    updateUpstreamProxy({
                      record_on_miss: ($event.target as HTMLInputElement).checked,
                    })
                  "
                />
                <span>{{ t('mock.upstreamProxyRecordOnMiss') }}</span>
              </label>
            </div>

            <label class="sm-field">
              <span class="sm-field-label">{{ t('mock.upstreamProxyTargetEnv') }}</span>
              <SmSelect
                class="compact-input"
                :model-value="upstreamProxy.target_env_slug"
                :options="upstreamEnvOptions"
                :disabled="!upstreamProxy.enabled"
                :placeholder="t('mock.upstreamProxyNoEnv')"
                :menu-min-width="200"
                @change="
                  updateUpstreamProxy({
                    target_env_slug: $event,
                  })
                "
              />
            </label>
            <span class="hint-text">{{ t('mock.upstreamProxySaveHint') }}</span>
          </div>
        </section>

        <!-- Stub Snapshot History & One-Click Rollback -->
        <section class="sm-section-card">
          <button
            type="button"
            class="sub-toggle"
            @click="showSnapshots = !showSnapshots"
          >
            <ChevronDown v-if="showSnapshots" :size="13" />
            <ChevronRight v-else :size="13" />
            <History :size="13" class="accent-icon" />
            <span>{{ t('mock.snapshotsTitle') }}</span>
            <span class="sm-pill-badge">{{ snapshots.length }}</span>
          </button>

          <div v-if="showSnapshots" class="sub-collapsible-body">
            <div v-if="!workspaceId" class="hint-text">
              {{ t('mock.snapshotSaveFirstHint') }}
            </div>

            <template v-else>
              <div class="snapshot-create-row">
                <input
                  v-model="snapshotNote"
                  type="text"
                  class="sm-input compact-input snapshot-note-input"
                  :placeholder="t('mock.snapshotNotePlaceholder')"
                />
                <button
                  type="button"
                  class="sm-btn sm-btn--primary sm-btn--sm"
                  :disabled="snapshotsLoading"
                  @click="handleCreateSnapshot"
                >
                  <Save :size="12" />
                  <span>{{ t('mock.createSnapshot') }}</span>
                </button>
              </div>

              <div v-if="snapshotError" class="sm-alert sm-alert--danger" role="alert">
                <span>{{ snapshotError }}</span>
              </div>
              <div v-else-if="snapshotNotice" class="sm-alert sm-alert--success">
                <span>{{ snapshotNotice }}</span>
              </div>

              <div v-if="snapshots.length === 0" class="matcher-empty">
                {{ t('mock.snapshotEmpty') }}
              </div>

              <div v-else class="snapshot-list">
                <div v-for="snap in snapshots" :key="snap.id" class="snapshot-row">
                  <div class="snapshot-info">
                    <span class="sm-mono snapshot-id">#{{ snap.id }}</span>
                    <span class="snapshot-note">{{ snap.note || snap.example_name }}</span>
                    <span class="sm-mono snapshot-time">{{ snap.created_at }}</span>
                  </div>
                  <button
                    type="button"
                    class="sm-btn sm-btn--sm"
                    :disabled="snapshotsLoading"
                    @click="handleRollbackSnapshot(snap.id)"
                  >
                    <RotateCcw :size="11" />
                    <span>{{ t('mock.rollbackSnapshot') }}</span>
                  </button>
                </div>
              </div>
            </template>
          </div>
        </section>
      </template>
    </div>
  </div>
</template>

<style scoped>
.mock-rules-editor {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  gap: 10px;
  overflow: hidden;
}

.stubs-rail {
  width: 224px;
  flex: 0 0 224px;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-md);
  background: var(--sm-wb-panel);
  overflow: hidden;
}

.stubs-rail-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
}

.stubs-rail-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.stubs-list {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.stubs-empty {
  padding: 16px 10px;
  text-align: center;
  font-size: 11.5px;
  color: var(--sm-wb-text-muted);
}

.stub-item {
  padding: 8px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border-subtle);
  background: var(--sm-wb-bg);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 5px;
  transition: border-color var(--sm-wb-ease), background var(--sm-wb-ease);
}

.stub-item:hover {
  background: var(--sm-wb-hover);
}

.stub-item.is-active {
  border-color: var(--sm-wb-accent-border);
  background: var(--sm-wb-accent-soft);
}

.stub-item-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.stub-item-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-wb-text);
  min-width: 0;
}

.stub-item-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}

.stub-meta-text {
  font-size: 10.5px;
  color: var(--sm-wb-text-muted);
}

.stub-item-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 2px;
}

.stub-detail {
  flex: 1 1 auto;
  min-width: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-right: 2px;
}

.compact-input {
  height: 27px;
  padding: 0 8px;
  font-size: 12px;
}

.sub-collapsible {
  border-top: 1px solid var(--sm-wb-border-subtle);
  padding-top: 8px;
}

.sub-toggle {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 0;
  border: none;
  background: transparent;
  color: var(--sm-wb-text);
  font-size: 12px;
  font-weight: 600;
  text-align: left;
}

.sub-collapsible-body {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.matcher-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--sm-wb-border-subtle);
}

.matcher-group:first-of-type {
  border-top: none;
  padding-top: 0;
}

.matcher-group-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.matcher-empty {
  font-size: 11.5px;
  color: var(--sm-wb-text-muted);
  padding: 6px 8px;
  border-radius: var(--sm-wb-radius-xs);
  background: var(--sm-wb-bg);
}

.matcher-rows {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.matcher-row {
  display: grid;
  grid-template-columns: 1.1fr 0.9fr 1.2fr 28px;
  gap: 6px;
  align-items: center;
}

.inline-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.notice-ok {
  font-size: 11px;
  color: var(--sm-wb-success);
}

.preview-box {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.preview-pre {
  max-height: 200px;
}

.proto-rule-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.proto-rule-card {
  padding: 8px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border-subtle);
  background: var(--sm-wb-bg);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.sse-data-row {
  display: flex;
  align-items: flex-start;
  gap: 6px;
}

.ws-connect-row {
  display: grid;
  grid-template-columns: 96px 1fr 28px;
  gap: 6px;
  align-items: center;
}

.proxy-controls {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
}

.hint-text {
  font-size: 11.5px;
  color: var(--sm-wb-text-muted);
}

.snapshot-create-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.snapshot-note-input {
  flex: 1 1 auto;
}

.snapshot-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 220px;
  overflow-y: auto;
}

.snapshot-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: var(--sm-wb-radius-xs);
  border: 1px solid var(--sm-wb-border-subtle);
  background: var(--sm-wb-bg);
}

.snapshot-info {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex-wrap: wrap;
}

.snapshot-id {
  font-size: 11px;
  font-weight: 700;
  color: var(--sm-wb-accent);
}

.snapshot-note {
  font-size: 12px;
  color: var(--sm-wb-text);
}

.snapshot-time {
  font-size: 10.5px;
  color: var(--sm-wb-text-muted);
}

.accent-icon {
  color: var(--sm-wb-accent);
}

.empty-muted {
  color: var(--sm-wb-text-muted);
  font-size: 12px;
  margin: 0;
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
</style>

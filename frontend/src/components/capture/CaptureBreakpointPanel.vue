<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  AlertTriangle,
  Code2,
  FastForward,
  PauseCircle,
  Play,
  Plus,
  Send,
  ShieldX,
  Table2,
  Trash2,
  Wand2,
  XCircle,
} from 'lucide-vue-next'
import SmSelect from '../common/SmSelect.vue'
import { useCaptureStore } from '../../stores/capture.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import type { InterceptAction } from '../../types/host.ts'
import { formatHostError } from '../../utils/hostError.ts'
import {
  applyQueryRowsToUrl,
  headersRecordToRows,
  isFormUrlEncodedContentType,
  nextCaptureKvId,
  parseFormUrlEncodedRows,
  parseUrlQueryRows,
  rowsToHeadersRecord,
  serializeFormUrlEncodedRows,
  type CaptureKvRow,
} from '../../utils/captureHelpers.ts'
import { prettyJsonLossless } from '../../utils/jsonPretty.ts'
import { httpMethodTone, type SmSelectOption } from '../../utils/selectMenu.ts'
import { formatShortcut } from '../../utils/shortcut.ts'

const { t } = useI18n()
const capture = useCaptureStore()
const workbench = useWorkbenchStore()

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const
const STATUS_PRESETS = [
  { code: 200, reason: 'OK' },
  { code: 400, reason: 'Bad Request' },
  { code: 401, reason: 'Unauthorized' },
  { code: 403, reason: 'Forbidden' },
  { code: 404, reason: 'Not Found' },
  { code: 500, reason: 'Internal Server Error' },
] as const

const GLOBAL_RULE_IDS = new Set(['__global_request__', '__global_response__'])

type EditorTab = 'query' | 'body' | 'headers'
type HeadersMode = 'kv' | 'json'
type BodyMode = 'form' | 'raw'

const methodOptions = computed<SmSelectOption[]>(() =>
  HTTP_METHODS.map((m) => ({
    value: m,
    label: m,
    tone: httpMethodTone(m),
  })),
)

const activeItem = computed(() => capture.activeIntercept)
const isRequestPhase = computed(() => activeItem.value?.phase === 'request')
const releaseShortcut = computed(() => formatShortcut('Enter'))

const activeRuleDisplay = computed(() => {
  const item = activeItem.value
  if (!item) return ''
  if (GLOBAL_RULE_IDS.has(item.rule_id)) {
    return t('capture.breakpoint.globalRuleLabel')
  }
  return t('capture.breakpoint.ruleLabel', { name: item.rule_name })
})

const mockReplyMode = ref(false)
const activeTab = ref<EditorTab>('body')
const headersMode = ref<HeadersMode>('kv')
const bodyMode = ref<BodyMode>('raw')

const editMethod = ref('GET')
const editUrl = ref('')
const editStatusCode = ref(200)
const editReason = ref('OK')
const editQueryRows = ref<CaptureKvRow[]>([])
const editHeaderRows = ref<CaptureKvRow[]>([])
const editHeadersJson = ref('{}')
const editFormRows = ref<CaptureKvRow[]>([])
const editBody = ref('')
const editBodyIsBase64 = ref(false)
const headersError = ref('')
const submitting = ref(false)
const nowMs = ref(Date.now())

let tickTimer: ReturnType<typeof setInterval> | null = null
let syncingUrlFromRows = false
let syncingRowsFromUrl = false
let lastSyncedQueryStr = ''
let expiredRefreshSentForId: string | null = null
let savedReqDraft: {
  statusCode: number
  reason: string
  headerRows: CaptureKvRow[]
  headersJson: string
  headersMode: HeadersMode
  body: string
  bodyIsBase64: boolean
  formRows: CaptureKvRow[]
  bodyMode: BodyMode
  tab: EditorTab
} | null = null

function extractRawQueryString(rawUrl: string): string {
  const hashIdx = rawUrl.indexOf('#')
  const beforeHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl
  const qIdx = beforeHash.indexOf('?')
  return qIdx >= 0 ? beforeHash.slice(qIdx + 1) : ''
}

const remainingSecs = computed(() => {
  const item = activeItem.value
  if (!item) return 0
  const deadline = item.created_at_ms + item.timeout_secs * 1000
  return Math.max(0, Math.ceil((deadline - nowMs.value) / 1000))
})

const activeQueryCount = computed(
  () => editQueryRows.value.filter((r) => r.enabled && (r.key.trim() || r.value)).length,
)

const activeHeadersCount = computed(() =>
  headersMode.value === 'json'
    ? Object.keys(currentHeadersMap.value).length
    : editHeaderRows.value.filter((r) => r.enabled && r.key.trim()).length,
)

const currentHeadersMap = computed<Record<string, string>>(() => {
  if (headersMode.value === 'json') {
    try {
      const parsed: unknown = JSON.parse(editHeadersJson.value || '{}')
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const out: Record<string, string> = {}
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          out[k] = String(v ?? '')
        }
        return out
      }
    } catch {
      return {}
    }
  }
  return rowsToHeadersRecord(editHeaderRows.value)
})

const canShowFormMode = computed(
  () =>
    isRequestPhase.value &&
    !mockReplyMode.value &&
    isFormUrlEncodedContentType(currentHeadersMap.value),
)

function pickDefaultTab(): EditorTab {
  if (!isRequestPhase.value || mockReplyMode.value) return 'body'
  const method = editMethod.value.toUpperCase()
  if (['POST', 'PUT', 'PATCH'].includes(method)) return 'body'
  if (editQueryRows.value.length > 0 || !editBody.value.trim()) return 'query'
  return 'body'
}

function syncDraftFromActive(): void {
  const item = activeItem.value
  headersError.value = ''
  mockReplyMode.value = false
  savedReqDraft = null
  headersMode.value = 'kv'
  if (!item) return
  editMethod.value = item.method.toUpperCase()
  syncingRowsFromUrl = true
  editUrl.value = item.url
  editQueryRows.value = parseUrlQueryRows(item.url)
  lastSyncedQueryStr = extractRawQueryString(item.url)
  syncingRowsFromUrl = false
  editStatusCode.value = item.status_code ?? 200
  editReason.value = item.reason || 'OK'
  const hdrs = item.headers ?? {}
  editHeaderRows.value = headersRecordToRows(hdrs)
  editHeadersJson.value = JSON.stringify(hdrs, null, 2)
  editBody.value = item.body_text ?? ''
  editBodyIsBase64.value = Boolean(item.is_binary)
  if (item.phase === 'request' && !item.is_binary && isFormUrlEncodedContentType(hdrs)) {
    editFormRows.value = parseFormUrlEncodedRows(item.body_text ?? '')
    bodyMode.value = 'form'
  } else {
    editFormRows.value = []
    bodyMode.value = 'raw'
  }
  activeTab.value = pickDefaultTab()
}

watch(
  () => activeItem.value?.intercept_id,
  () => {
    expiredRefreshSentForId = null
    syncDraftFromActive()
  },
  { immediate: true },
)

watch(remainingSecs, (secs) => {
  const item = activeItem.value
  if (secs === 0 && item && expiredRefreshSentForId !== item.intercept_id) {
    expiredRefreshSentForId = item.intercept_id
    void capture.refreshPendingIntercepts()
  }
})

watch(canShowFormMode, (allowed) => {
  if (!allowed && bodyMode.value === 'form') {
    editBody.value = serializeFormUrlEncodedRows(editFormRows.value)
    bodyMode.value = 'raw'
  }
})

watch(editUrl, (nextUrl) => {
  if (syncingUrlFromRows || syncingRowsFromUrl) return
  const nextQueryStr = extractRawQueryString(nextUrl)
  if (nextQueryStr === lastSyncedQueryStr) return
  syncingRowsFromUrl = true
  editQueryRows.value = parseUrlQueryRows(nextUrl)
  lastSyncedQueryStr = nextQueryStr
  syncingRowsFromUrl = false
})

function syncQueryRowsToUrl(): void {
  if (syncingRowsFromUrl) return
  syncingUrlFromRows = true
  const nextUrl = applyQueryRowsToUrl(editUrl.value, editQueryRows.value)
  editUrl.value = nextUrl
  lastSyncedQueryStr = extractRawQueryString(nextUrl)
  syncingUrlFromRows = false
}

function addQueryRow(): void {
  editQueryRows.value.push({ id: nextCaptureKvId('q'), key: '', value: '', enabled: true })
}

function removeQueryRow(id: string): void {
  editQueryRows.value = editQueryRows.value.filter((r) => r.id !== id)
  syncQueryRowsToUrl()
}

function addHeaderRow(): void {
  editHeaderRows.value.push({ id: nextCaptureKvId('h'), key: '', value: '', enabled: true })
}

function removeHeaderRow(id: string): void {
  editHeaderRows.value = editHeaderRows.value.filter((r) => r.id !== id)
}

function addFormRow(): void {
  editFormRows.value.push({ id: nextCaptureKvId('f'), key: '', value: '', enabled: true })
}

function removeFormRow(id: string): void {
  editFormRows.value = editFormRows.value.filter((r) => r.id !== id)
  editBody.value = serializeFormUrlEncodedRows(editFormRows.value)
}

function syncFormRowsToBody(): void {
  editBody.value = serializeFormUrlEncodedRows(editFormRows.value)
}

function switchBodyMode(next: BodyMode): void {
  if (next === bodyMode.value) return
  if (next === 'form') {
    editFormRows.value = parseFormUrlEncodedRows(editBody.value)
  } else {
    editBody.value = serializeFormUrlEncodedRows(editFormRows.value)
  }
  bodyMode.value = next
}

function switchHeadersMode(next: HeadersMode): void {
  if (next === headersMode.value) return
  headersError.value = ''
  if (next === 'json') {
    editHeadersJson.value = JSON.stringify(rowsToHeadersRecord(editHeaderRows.value), null, 2)
    headersMode.value = 'json'
    return
  }
  const parsed = parseHeadersFromJson()
  if (!parsed) return
  editHeaderRows.value = headersRecordToRows(parsed)
  headersMode.value = 'kv'
}

function parseHeadersFromJson(): Record<string, string> | null {
  headersError.value = ''
  try {
    const parsed: unknown = JSON.parse(editHeadersJson.value || '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      headersError.value = t('capture.breakpoint.headersJsonInvalid')
      return null
    }
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      out[k] = String(v ?? '')
    }
    return out
  } catch {
    headersError.value = t('capture.breakpoint.headersJsonInvalid')
    return null
  }
}

function resolveHeadersForSubmit(): Record<string, string> | null {
  if (headersMode.value === 'json') {
    return parseHeadersFromJson()
  }
  headersError.value = ''
  return rowsToHeadersRecord(editHeaderRows.value)
}

function handlePrettyBody(): void {
  const formatted = prettyJsonLossless(editBody.value)
  if (formatted) {
    editBody.value = formatted
  }
}

function applyStatusPreset(code: number, reason: string): void {
  editStatusCode.value = code
  editReason.value = reason
}

function enterMockReplyMode(): void {
  savedReqDraft = {
    statusCode: editStatusCode.value,
    reason: editReason.value,
    headerRows: editHeaderRows.value.map((r) => ({ ...r })),
    headersJson: editHeadersJson.value,
    headersMode: headersMode.value,
    body: editBody.value,
    bodyIsBase64: editBodyIsBase64.value,
    formRows: editFormRows.value.map((r) => ({ ...r })),
    bodyMode: bodyMode.value,
    tab: activeTab.value,
  }
  mockReplyMode.value = true
  editStatusCode.value = 200
  editReason.value = 'OK'
  const mockHeaders = { 'Content-Type': 'application/json; charset=utf-8' }
  editHeaderRows.value = headersRecordToRows(mockHeaders)
  editHeadersJson.value = JSON.stringify(mockHeaders, null, 2)
  headersMode.value = 'kv'
  editBody.value = '{\n  "ok": true\n}'
  editBodyIsBase64.value = false
  bodyMode.value = 'raw'
  activeTab.value = 'body'
  headersError.value = ''
}

function exitMockReplyMode(): void {
  mockReplyMode.value = false
  headersError.value = ''
  if (savedReqDraft) {
    editStatusCode.value = savedReqDraft.statusCode
    editReason.value = savedReqDraft.reason
    editHeaderRows.value = savedReqDraft.headerRows
    editHeadersJson.value = savedReqDraft.headersJson
    headersMode.value = savedReqDraft.headersMode
    editBody.value = savedReqDraft.body
    editBodyIsBase64.value = savedReqDraft.bodyIsBase64
    editFormRows.value = savedReqDraft.formRows
    bodyMode.value = savedReqDraft.bodyMode
    activeTab.value = savedReqDraft.tab
    savedReqDraft = null
    return
  }
  syncDraftFromActive()
}

function isValidBase64Input(raw: string): boolean {
  const cleaned = raw.replace(/\s+/g, '')
  if (!cleaned) return true
  if (cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) return false
  try {
    atob(cleaned)
    return true
  } catch {
    return false
  }
}

async function submitAction(action: InterceptAction): Promise<void> {
  const item = activeItem.value
  if (!item || submitting.value) return
  submitting.value = true
  try {
    if (action === 'skip' || action === 'abort') {
      const ok = await capture.resolveIntercept(item.intercept_id, { action })
      if (!ok) {
        if (capture.lastError) {
          capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
        }
        return
      }
      capture.setNotice('success', t('capture.toast.interceptResolved'))
      return
    }

    const headers = resolveHeadersForSubmit()
    if (!headers) {
      activeTab.value = 'headers'
      return
    }

    const bodyPayload =
      canShowFormMode.value && bodyMode.value === 'form'
        ? serializeFormUrlEncodedRows(editFormRows.value)
        : editBody.value

    if (action !== 'mock_reply' && editBodyIsBase64.value && !isValidBase64Input(bodyPayload)) {
      headersError.value = t('capture.inspector.binaryNotice')
      activeTab.value = 'body'
      return
    }

    if (action === 'mock_reply') {
      const ok = await capture.resolveIntercept(item.intercept_id, {
        action: 'mock_reply',
        status_code: Math.min(599, Math.max(100, Math.round(Number(editStatusCode.value) || 200))),
        reason: editReason.value.trim() || 'OK',
        headers,
        body_text: bodyPayload,
        body_is_base64: false,
      })
      if (!ok) {
        if (capture.lastError) {
          capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
        }
        return
      }
      mockReplyMode.value = false
      savedReqDraft = null
      capture.setNotice('success', t('capture.toast.interceptResolved'))
      return
    }

    const ok = isRequestPhase.value
      ? await capture.resolveIntercept(item.intercept_id, {
          action: 'execute',
          method: editMethod.value,
          url: editUrl.value.trim(),
          headers,
          body_text: bodyPayload,
          body_is_base64: editBodyIsBase64.value,
        })
      : await capture.resolveIntercept(item.intercept_id, {
          action: 'execute',
          status_code: Math.min(599, Math.max(100, Math.round(Number(editStatusCode.value) || 200))),
          reason: editReason.value.trim() || 'OK',
          headers,
          body_text: bodyPayload,
          body_is_base64: editBodyIsBase64.value,
        })
    if (!ok) {
      if (capture.lastError) {
        capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
      }
      return
    }
    capture.setNotice('success', t('capture.toast.interceptResolved'))
  } finally {
    submitting.value = false
  }
}

async function handleResumeAll(): Promise<void> {
  if (submitting.value) return
  submitting.value = true
  try {
    const n = await capture.resumeAllIntercepts()
    if (capture.lastError) {
      capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
      return
    }
    capture.setNotice('success', t('capture.toast.allResumed', { n }))
  } finally {
    submitting.value = false
  }
}

function handleKeyDown(event: KeyboardEvent): void {
  if (!activeItem.value || capture.hasOpenModal || workbench.hasOpenModal || Boolean(workbench.confirmDialog)) {
    return
  }
  const mod = event.metaKey || event.ctrlKey
  if (mod && event.key === 'Enter') {
    event.preventDefault()
    event.stopPropagation()
    void submitAction(mockReplyMode.value ? 'mock_reply' : 'execute')
  }
}

onMounted(() => {
  tickTimer = setInterval(() => {
    nowMs.value = Date.now()
  }, 1000)
  document.addEventListener('keydown', handleKeyDown, true)
})

onBeforeUnmount(() => {
  if (tickTimer !== null) {
    clearInterval(tickTimer)
  }
  document.removeEventListener('keydown', handleKeyDown, true)
})
</script>

<template>
  <section v-if="activeItem" class="bp-panel" data-testid="capture-breakpoint-panel">
    <header class="bp-header">
      <div class="bp-title-row">
        <span class="bp-stage-pill">
          <PauseCircle :size="13" aria-hidden="true" />
          <span>
            {{
              isRequestPhase
                ? t('capture.breakpoint.panelTitleReq')
                : t('capture.breakpoint.panelTitleResp')
            }}
          </span>
        </span>
        <span class="bp-rule-name truncate" :title="activeRuleDisplay">
          {{ activeRuleDisplay }}
        </span>
        <span class="bp-countdown sm-mono">
          {{ t('capture.breakpoint.countdownLabel', { s: remainingSecs }) }}
        </span>
      </div>

      <div class="bp-actions">
        <button
          v-if="!mockReplyMode"
          type="button"
          class="sm-btn sm-btn--primary sm-btn--sm"
          data-testid="capture-bp-execute-btn"
          :title="t('capture.breakpoint.shortcutHint', { key: releaseShortcut })"
          @click="submitAction('execute')"
        >
          <Play :size="12" />
          <span>
            {{
              isRequestPhase
                ? t('capture.breakpoint.actionExecuteReq')
                : t('capture.breakpoint.actionExecuteResp')
            }}
          </span>
          <span class="bp-kbd sm-mono">{{ releaseShortcut }}</span>
        </button>

        <button
          v-if="mockReplyMode"
          type="button"
          class="sm-btn sm-btn--primary sm-btn--sm"
          @click="submitAction('mock_reply')"
        >
          <Send :size="12" />
          <span>{{ t('capture.breakpoint.actionSendMockReply') }}</span>
        </button>

        <button
          type="button"
          class="sm-btn sm-btn--sm"
          data-testid="capture-bp-skip-btn"
          @click="mockReplyMode ? exitMockReplyMode() : submitAction('skip')"
        >
          <FastForward :size="12" />
          <span>{{ mockReplyMode ? t('modals.cancel') : t('capture.breakpoint.actionSkip') }}</span>
        </button>

        <button
          v-if="isRequestPhase && !mockReplyMode"
          type="button"
          class="sm-btn sm-btn--sm"
          @click="enterMockReplyMode"
        >
          <ShieldX :size="12" />
          <span>{{ t('capture.breakpoint.actionMockReply') }}</span>
        </button>

        <button
          type="button"
          class="sm-btn sm-btn--danger sm-btn--sm"
          data-testid="capture-bp-abort-btn"
          @click="submitAction('abort')"
        >
          <XCircle :size="12" />
          <span>{{ t('capture.breakpoint.actionAbort') }}</span>
        </button>

        <button
          v-if="capture.pendingIntercepts.length > 1"
          type="button"
          class="sm-btn sm-btn--ghost sm-btn--sm bp-resume-all"
          @click="handleResumeAll"
        >
          {{ t('capture.breakpoint.actionResumeAll', { n: capture.pendingIntercepts.length }) }}
        </button>
      </div>
    </header>

    <div v-if="capture.pendingIntercepts.length > 1" class="bp-queue-bar sm-scroll">
      <button
        v-for="(item, idx) in capture.pendingIntercepts"
        :key="item.intercept_id"
        type="button"
        class="bp-queue-chip sm-mono"
        :class="{ 'is-active': item.intercept_id === activeItem.intercept_id }"
        @click="capture.activeInterceptId = item.intercept_id"
      >
        <span class="bp-phase-tag" :class="item.phase === 'request' ? 'is-req' : 'is-resp'">
          {{
            item.phase === 'request'
              ? t('capture.breakpoint.phaseTagReq')
              : t('capture.breakpoint.phaseTagResp')
          }}
        </span>
        <span>{{ idx + 1 }}/{{ capture.pendingIntercepts.length }}</span>
        <span>{{ item.method }}</span>
        <span class="truncate chip-url">{{ item.url }}</span>
      </button>
    </div>

    <div v-if="mockReplyMode" class="bp-mock-banner">
      <AlertTriangle :size="13" aria-hidden="true" />
      <span>{{ t('capture.breakpoint.mockReplyTitle') }}</span>
    </div>

    <!-- Request Line or Response Status Row -->
    <div class="bp-target-bar">
      <div v-if="isRequestPhase && !mockReplyMode" class="bp-line-row">
        <SmSelect
          class="bp-method-select sm-mono"
          :model-value="editMethod"
          :options="methodOptions"
          :menu-min-width="110"
          @change="editMethod = $event"
        />
        <input
          v-model="editUrl"
          type="text"
          class="sm-input sm-mono bp-url-input"
          :aria-label="t('capture.breakpoint.urlLabel')"
        />
      </div>

      <div v-else class="bp-status-wrap">
        <div class="bp-status-row">
          <label class="bp-inline-field">
            <span class="bp-field-label">{{ t('capture.breakpoint.statusCodeLabel') }}</span>
            <input
              v-model.number="editStatusCode"
              type="number"
              min="100"
              max="599"
              class="sm-input sm-mono bp-status-input"
            />
          </label>
          <label class="bp-inline-field bp-inline-field--grow">
            <span class="bp-field-label">{{ t('capture.breakpoint.reasonLabel') }}</span>
            <input v-model="editReason" type="text" class="sm-input sm-mono" />
          </label>
        </div>
        <div class="bp-status-presets">
          <button
            v-for="preset in STATUS_PRESETS"
            :key="preset.code"
            type="button"
            class="bp-preset-chip sm-mono"
            :class="{ 'is-active': Number(editStatusCode) === preset.code }"
            @click="applyStatusPreset(preset.code, preset.reason)"
          >
            {{ preset.code }}
          </button>
        </div>
      </div>
    </div>

    <!-- Tab Bar -->
    <div class="bp-tabs" role="tablist">
      <button
        v-if="isRequestPhase && !mockReplyMode"
        type="button"
        role="tab"
        class="bp-tab"
        :class="{ 'is-active': activeTab === 'query' }"
        data-testid="capture-bp-tab-query"
        @click="activeTab = 'query'"
      >
        {{ t('capture.breakpoint.tabQuery', { n: activeQueryCount }) }}
      </button>
      <button
        type="button"
        role="tab"
        class="bp-tab"
        :class="{ 'is-active': activeTab === 'body' }"
        data-testid="capture-bp-tab-body"
        @click="activeTab = 'body'"
      >
        {{
          isRequestPhase && !mockReplyMode
            ? t('capture.breakpoint.tabBody')
            : t('capture.breakpoint.tabRespBody')
        }}
      </button>
      <button
        type="button"
        role="tab"
        class="bp-tab"
        :class="{ 'is-active': activeTab === 'headers' }"
        data-testid="capture-bp-tab-headers"
        @click="activeTab = 'headers'"
      >
        {{
          isRequestPhase && !mockReplyMode
            ? t('capture.breakpoint.tabHeaders', { n: activeHeadersCount })
            : t('capture.breakpoint.tabRespHeaders', { n: activeHeadersCount })
        }}
      </button>
    </div>

    <div class="bp-body sm-scroll">
      <div v-if="headersError" class="sm-alert sm-alert--danger" role="alert">
        <span>{{ headersError }}</span>
      </div>

      <!-- Query KV Editor -->
      <div v-if="activeTab === 'query' && isRequestPhase && !mockReplyMode" class="bp-kv-pane">
        <div v-if="editQueryRows.length === 0" class="bp-kv-empty">
          {{ t('capture.breakpoint.emptyKvHint') }}
        </div>
        <div v-else class="bp-kv-list">
          <div v-for="row in editQueryRows" :key="row.id" class="bp-kv-row">
            <input
              v-model="row.enabled"
              type="checkbox"
              class="bp-kv-check"
              @change="syncQueryRowsToUrl"
            />
            <input
              v-model="row.key"
              type="text"
              class="sm-input sm-mono bp-kv-input"
              :placeholder="t('capture.breakpoint.keyPlaceholder')"
              @input="syncQueryRowsToUrl"
            />
            <input
              v-model="row.value"
              type="text"
              class="sm-input sm-mono bp-kv-input bp-kv-input--val"
              :placeholder="t('capture.breakpoint.valuePlaceholder')"
              @input="syncQueryRowsToUrl"
            />
            <button
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
              :aria-label="t('capture.breakpoint.removeRowLabel')"
              @click="removeQueryRow(row.id)"
            >
              <Trash2 :size="12" />
            </button>
          </div>
        </div>
        <button type="button" class="sm-btn sm-btn--sm bp-add-row-btn" @click="addQueryRow">
          <Plus :size="12" />
          <span>{{ t('capture.breakpoint.addRowBtn') }}</span>
        </button>
      </div>

      <!-- Headers KV / JSON Editor -->
      <div v-else-if="activeTab === 'headers'" class="bp-kv-pane bp-kv-pane--grow">
        <div class="bp-sub-toolbar">
          <span class="bp-field-label">{{ t('capture.breakpoint.headersLabel') }}</span>
          <div class="bp-mode-group">
            <button
              type="button"
              class="bp-mode-btn"
              :class="{ 'is-active': headersMode === 'kv' }"
              @click="switchHeadersMode('kv')"
            >
              <Table2 :size="12" aria-hidden="true" />
              <span>{{ t('capture.breakpoint.headersModeKv') }}</span>
            </button>
            <button
              type="button"
              class="bp-mode-btn"
              :class="{ 'is-active': headersMode === 'json' }"
              @click="switchHeadersMode('json')"
            >
              <Code2 :size="12" aria-hidden="true" />
              <span>{{ t('capture.breakpoint.headersModeJson') }}</span>
            </button>
          </div>
        </div>

        <template v-if="headersMode === 'kv'">
          <div v-if="editHeaderRows.length === 0" class="bp-kv-empty">
            {{ t('capture.breakpoint.emptyKvHint') }}
          </div>
          <div v-else class="bp-kv-list">
            <div v-for="row in editHeaderRows" :key="row.id" class="bp-kv-row">
              <input v-model="row.enabled" type="checkbox" class="bp-kv-check" />
              <input
                v-model="row.key"
                type="text"
                class="sm-input sm-mono bp-kv-input"
                :placeholder="t('capture.breakpoint.keyPlaceholder')"
              />
              <input
                v-model="row.value"
                type="text"
                class="sm-input sm-mono bp-kv-input bp-kv-input--val"
                :placeholder="t('capture.breakpoint.valuePlaceholder')"
              />
              <button
                type="button"
                class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
                :aria-label="t('capture.breakpoint.removeRowLabel')"
                @click="removeHeaderRow(row.id)"
              >
                <Trash2 :size="12" />
              </button>
            </div>
          </div>
          <button type="button" class="sm-btn sm-btn--sm bp-add-row-btn" @click="addHeaderRow">
            <Plus :size="12" />
            <span>{{ t('capture.breakpoint.addRowBtn') }}</span>
          </button>
        </template>

        <textarea
          v-else
          v-model="editHeadersJson"
          class="sm-textarea sm-mono bp-textarea-lg"
          spellcheck="false"
        />
      </div>

      <!-- Body Editor (Raw / Form-urlencoded KV) -->
      <div v-else class="bp-editor-block bp-editor-block--grow">
        <div v-if="editBodyIsBase64 && !mockReplyMode" class="sm-alert sm-alert--warning">
          <span>{{ t('capture.inspector.binaryNotice') }} (Base64)</span>
          <button
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--sm"
            @click="editBodyIsBase64 = false"
          >
            {{ t('capture.breakpoint.bodyModeRaw') }}
          </button>
        </div>
        <div class="bp-sub-toolbar">
          <span class="bp-field-label">{{ t('capture.breakpoint.bodyLabel') }}</span>
          <div class="bp-mode-group">
            <template v-if="canShowFormMode">
              <button
                type="button"
                class="bp-mode-btn"
                :class="{ 'is-active': bodyMode === 'form' }"
                @click="switchBodyMode('form')"
              >
                <Table2 :size="12" aria-hidden="true" />
                <span>{{ t('capture.breakpoint.bodyModeForm') }}</span>
              </button>
              <button
                type="button"
                class="bp-mode-btn"
                :class="{ 'is-active': bodyMode === 'raw' }"
                @click="switchBodyMode('raw')"
              >
                <Code2 :size="12" aria-hidden="true" />
                <span>{{ t('capture.breakpoint.bodyModeRaw') }}</span>
              </button>
            </template>
            <button
              v-if="bodyMode === 'raw'"
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--sm"
              @click="handlePrettyBody"
            >
              <Wand2 :size="12" />
              <span>{{ t('capture.inspector.viewPretty') }}</span>
            </button>
          </div>
        </div>

        <div v-if="canShowFormMode && bodyMode === 'form'" class="bp-kv-pane">
          <div v-if="editFormRows.length === 0" class="bp-kv-empty">
            {{ t('capture.breakpoint.emptyKvHint') }}
          </div>
          <div v-else class="bp-kv-list">
            <div v-for="row in editFormRows" :key="row.id" class="bp-kv-row">
              <input
                v-model="row.enabled"
                type="checkbox"
                class="bp-kv-check"
                @change="syncFormRowsToBody"
              />
              <input
                v-model="row.key"
                type="text"
                class="sm-input sm-mono bp-kv-input"
                :placeholder="t('capture.breakpoint.keyPlaceholder')"
                @input="syncFormRowsToBody"
              />
              <input
                v-model="row.value"
                type="text"
                class="sm-input sm-mono bp-kv-input bp-kv-input--val"
                :placeholder="t('capture.breakpoint.valuePlaceholder')"
                @input="syncFormRowsToBody"
              />
              <button
                type="button"
                class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
                :aria-label="t('capture.breakpoint.removeRowLabel')"
                @click="removeFormRow(row.id)"
              >
                <Trash2 :size="12" />
              </button>
            </div>
          </div>
          <button type="button" class="sm-btn sm-btn--sm bp-add-row-btn" @click="addFormRow">
            <Plus :size="12" />
            <span>{{ t('capture.breakpoint.addRowBtn') }}</span>
          </button>
        </div>

        <textarea
          v-else
          v-model="editBody"
          class="sm-textarea sm-mono bp-textarea-lg"
          spellcheck="false"
        />
      </div>
    </div>
  </section>
</template>

<style scoped>
.truncate {
  display: block;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bp-panel {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  background: var(--sm-bg-surface);
}

.bp-header {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  background: var(--sm-bg-canvas);
  border-bottom: 1px solid var(--sm-border);
  box-shadow: inset 0 2px 0 var(--sm-warning-dot);
  flex-shrink: 0;
}

.bp-title-row {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.bp-stage-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: var(--sm-radius-pill);
  border: 1px solid var(--sm-warning-border);
  background: var(--sm-warning-soft);
  color: var(--sm-warning);
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 0;
}

.bp-rule-name {
  font-size: 11.5px;
  color: var(--sm-text-secondary);
  min-width: 0;
  flex: 1 1 auto;
}

.bp-countdown {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--sm-warning);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  flex-shrink: 0;
}

.bp-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.bp-kbd {
  font-size: 10px;
  opacity: 0.85;
  padding: 0 3px;
}

.bp-resume-all {
  margin-left: auto;
}

.bp-queue-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--sm-border);
  background: var(--sm-bg-surface);
  overflow-x: auto;
  scrollbar-width: thin;
  flex-shrink: 0;
}

.bp-queue-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  max-width: 260px;
  padding: 0 8px;
  border-radius: var(--sm-radius-sm);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-surface);
  color: var(--sm-text-secondary);
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  flex-shrink: 0;
  cursor: pointer;
  transition:
    background 150ms var(--sm-ease-out),
    border-color 150ms var(--sm-ease-out),
    color 150ms var(--sm-ease-out);
}

.bp-queue-chip:hover {
  background: var(--sm-bg-subtle);
  color: var(--sm-text-primary);
}

.bp-queue-chip.is-active {
  border-color: var(--sm-warning-border);
  color: var(--sm-text-primary);
  background: var(--sm-warning-soft);
  font-weight: 500;
}

.bp-phase-tag {
  padding: 0 4px;
  border-radius: var(--sm-radius-sm);
  font-size: 10px;
  font-weight: 600;
  flex-shrink: 0;
}

.bp-phase-tag.is-req {
  background: var(--sm-primary-soft);
  color: var(--sm-primary);
}

.bp-phase-tag.is-resp {
  background: var(--sm-success-soft);
  color: var(--sm-success);
}

.chip-url {
  min-width: 0;
  flex: 0 1 auto;
  max-width: 148px;
}

.bp-mock-banner {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  font-size: 12px;
  color: var(--sm-primary);
  background: var(--sm-primary-soft);
  border-bottom: 1px solid var(--sm-border);
  flex-shrink: 0;
}

.bp-target-bar {
  padding: 8px 12px;
  border-bottom: 1px solid var(--sm-border-subtle);
  background: var(--sm-bg-canvas);
  flex-shrink: 0;
}

.bp-line-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.bp-status-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.bp-status-row {
  display: flex;
  align-items: flex-end;
  gap: 8px;
}

.bp-status-presets {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}

.bp-preset-chip {
  padding: 2px 7px;
  border-radius: var(--sm-radius-sm);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-surface);
  color: var(--sm-text-secondary);
  font-size: 11px;
  cursor: pointer;
}

.bp-preset-chip:hover {
  background: var(--sm-bg-subtle);
  color: var(--sm-text-primary);
}

.bp-preset-chip.is-active {
  border-color: var(--sm-primary);
  background: var(--sm-primary-soft);
  color: var(--sm-primary);
}

.bp-method-select {
  width: 96px;
  flex-shrink: 0;
}

.bp-url-input {
  flex: 1 1 auto;
  min-width: 0;
  height: var(--sm-compact-h);
}

.bp-inline-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.bp-inline-field--grow {
  flex: 1 1 auto;
  min-width: 0;
}

.bp-status-input {
  width: 96px;
}

.bp-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 0 10px;
  border-bottom: 1px solid var(--sm-border);
  background: var(--sm-bg-surface);
  flex-shrink: 0;
}

.bp-tab {
  position: relative;
  padding: 7px 10px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--sm-text-secondary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.bp-tab:hover {
  color: var(--sm-text-primary);
}

.bp-tab.is-active {
  color: var(--sm-primary);
  border-bottom-color: var(--sm-primary);
}

.bp-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 12px;
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
}

.bp-sub-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.bp-mode-group {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.bp-mode-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border-radius: var(--sm-radius-sm);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-surface);
  color: var(--sm-text-secondary);
  font-size: 11.5px;
  cursor: pointer;
}

.bp-mode-btn.is-active {
  border-color: var(--sm-primary);
  background: var(--sm-primary-soft);
  color: var(--sm-primary);
}

.bp-kv-pane {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.bp-kv-pane--grow {
  flex: 1 1 auto;
  min-height: 160px;
}

.bp-kv-empty {
  padding: 12px;
  border: 1px dashed var(--sm-border);
  border-radius: var(--sm-radius-md);
  color: var(--sm-text-muted);
  font-size: 12px;
  text-align: center;
}

.bp-kv-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.bp-kv-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.bp-kv-check {
  flex-shrink: 0;
  accent-color: var(--sm-primary);
  cursor: pointer;
}

.bp-kv-input {
  flex: 0 1 150px;
  min-width: 90px;
  height: var(--sm-compact-h);
  font-size: 12px;
}

.bp-kv-input--val {
  flex: 1 1 auto;
  min-width: 120px;
}

.bp-add-row-btn {
  align-self: flex-start;
}

.bp-editor-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.bp-editor-block--grow {
  flex: 1 1 auto;
  min-height: 160px;
}

.bp-field-label {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--sm-text-secondary);
}

.bp-textarea-lg {
  flex: 1 1 auto;
  min-height: 180px;
  resize: vertical;
  font-size: 12px;
  background: var(--sm-code-bg);
  color: var(--sm-code-text);
  border: 1px solid var(--sm-code-border);
  border-radius: var(--sm-radius-md);
  padding: 6px 8px;
}
</style>

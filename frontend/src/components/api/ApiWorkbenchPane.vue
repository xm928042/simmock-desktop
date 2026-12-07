<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Check,
  Columns2,
  Copy,
  Layers,
  Loader2,
  Play,
  Rows2,
  Save,
  Terminal,
  Zap,
} from 'lucide-vue-next'
import AssertionsEditor from './AssertionsEditor.vue'
import KvTableEditor from './KvTableEditor.vue'
import MockRulesEditor from './MockRulesEditor.vue'
import ProtocolBodyEditor from './ProtocolBodyEditor.vue'
import ResponseInspectorPane from './ResponseInspectorPane.vue'
import StepPipelineEditor from './StepPipelineEditor.vue'
import { hostClient } from '../../services/hostClient.ts'
import { useDebugStore, type TabDebugState } from '../../stores/debug.ts'
import { useTabsStore } from '../../stores/tabs.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type {
  ApiSpec,
  AssertionSpec,
  ExampleStub,
  GrpcCallType,
  MatchType,
  ProtocolKind,
  ScenarioStepSpec,
} from '../../types/host.ts'
import {
  applyQueryParamsToUrl,
  cloneValue,
  computeApiKey,
  createDefaultApiSpec,
  defaultMethodForProtocol,
  protocolDisplayBadge,
  type KvRow,
} from '../../utils/apiDraft.ts'
import { formatHostError } from '../../utils/hostError.ts'
import { formatShortcut } from '../../utils/shortcut.ts'

type RequestSubTab = 'params' | 'headers' | 'body' | 'steps' | 'assertions' | 'mock_rules'

const { t } = useI18n()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()
const tabs = useTabsStore()
const debug = useDebugStore()

const activeSubTab = ref<RequestSubTab>('params')
const splitContainerRef = ref<HTMLElement | null>(null)
const isDraggingSplit = ref(false)
const actionToast = ref<{ tone: 'success' | 'danger'; text: string } | null>(null)
const curlCopied = ref(false)

// Local assertions store for ephemeral quick_request tabs
const quickAssertionsByTab = reactive<Record<string, AssertionSpec[]>>({})

const PROTOCOLS: Array<{ value: ProtocolKind; labelKey: string }> = [
  { value: 'http', labelKey: 'api.protocolHttp' },
  { value: 'graphql', labelKey: 'api.protocolGraphql' },
  { value: 'sse', labelKey: 'api.protocolSse' },
  { value: 'websocket', labelKey: 'api.protocolWebsocket' },
  { value: 'grpc', labelKey: 'api.protocolGrpc' },
]

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const
const MATCH_TYPES: MatchType[] = ['exact', 'template', 'contains', 'regex']

let toastTimer: ReturnType<typeof setTimeout> | null = null
let curlCopiedTimer: ReturnType<typeof setTimeout> | null = null
let offTabsClosed: (() => void) | null = null

function showToast(tone: 'success' | 'danger', text: string): void {
  actionToast.value = { tone, text }
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    actionToast.value = null
  }, 3000)
}

const activeTab = computed(() => tabs.activeTab)

const boundApi = computed<ApiSpec | null>(() => {
  const tab = activeTab.value
  if (!tab || tab.kind !== 'api' || !tab.apiKey) return null
  if (tab.workspaceId !== workspace.activeWorkspaceId) return null
  return workspace.activeApis.find((api) => computeApiKey(api) === tab.apiKey) ?? null
})

function resolveActiveBaseUrl(): string {
  const envSlug = workspace.activeEnvSlug
  const activeEnv = workspace.activeEnvironments.find((e) => e.slug === envSlug)
  const baseVar = activeEnv?.variables.find(
    (v) => v.key.toUpperCase() === 'BASE_URL' && !v.is_secret && v.default_value,
  )
  if (baseVar?.default_value) {
    return baseVar.default_value.trim()
  }
  const port = workspace.activeMockStatus?.port ?? workspace.effectivePort
  return `http://127.0.0.1:${port}`
}

watch(
  () => [activeTab.value?.id, activeTab.value?.apiKey, workspace.activeWorkspaceId],
  () => {
    const tab = activeTab.value
    if (!tab) return
    const existing = debug.getTabState(tab.id)
    if (!existing) {
      if (tab.kind === 'api' && boundApi.value) {
        debug.hydrateFromApi(tab.id, boundApi.value, resolveActiveBaseUrl())
      } else {
        debug.ensureTabState(tab.id, {
          protocol: tab.protocol,
          method: tab.method,
        })
      }
    }
  },
  { immediate: true },
)

const debugState = computed<TabDebugState | null>(() => {
  const tab = activeTab.value
  if (!tab) return null
  return debug.ensureTabState(tab.id, {
    protocol: tab.protocol,
    method: tab.method,
  })
})

const availableApiKeys = computed<string[]>(() =>
  workspace.activeApis.map((api) => computeApiKey(api)),
)

const availableBankOps = computed<string[]>(() =>
  (workspace.draftProject?.bank.operations ?? []).map((op) => op.key),
)

const activeAssertions = computed<AssertionSpec[]>(() => {
  if (boundApi.value) return boundApi.value.assertions
  const tab = activeTab.value
  if (!tab) return []
  return quickAssertionsByTab[tab.id] ?? []
})

const paramsCount = computed<number>(() => debugState.value?.params.length ?? 0)
const headersCount = computed<number>(() => debugState.value?.headers.length ?? 0)
const stepsCount = computed<number>(() =>
  boundApi.value ? boundApi.value.pre_steps.length + boundApi.value.post_steps.length : 0,
)
const assertionsCount = computed<number>(() => activeAssertions.value.length)
const mockRulesCount = computed<number>(() => boundApi.value?.examples.length ?? 0)

const sendShortcut = computed(() => formatShortcut('Enter'))
const saveShortcut = computed(() => formatShortcut('S'))

function updateBoundApi(mutator: (draft: ApiSpec) => void): void {
  const tab = activeTab.value
  const current = boundApi.value
  if (!tab || tab.kind !== 'api' || !current || !workspace.activeWorkspaceId) return

  const oldKey = computeApiKey(current)
  const next = cloneValue(current)
  mutator(next)
  const saved = workspace.upsertApi(next, oldKey)
  if (saved) {
    const newKey = computeApiKey(saved)
    tabs.syncTabFromApi(oldKey, saved, newKey, workspace.activeWorkspaceId)
    tabs.markTabDirty(tab.id, true)
  }
}

function handleReplaceApi(nextApi: ApiSpec): void {
  const tab = activeTab.value
  const current = boundApi.value
  if (!tab || tab.kind !== 'api' || !current || !workspace.activeWorkspaceId) return

  const oldKey = computeApiKey(current)
  const saved = workspace.upsertApi(nextApi, oldKey)
  if (saved) {
    const newKey = computeApiKey(saved)
    tabs.syncTabFromApi(oldKey, saved, newKey, workspace.activeWorkspaceId)
    tabs.markTabDirty(tab.id, true)
  }
}

function handleProtocolChange(nextProto: ProtocolKind): void {
  const tab = activeTab.value
  const state = debugState.value
  if (!tab || !state) return

  const nextMethod = defaultMethodForProtocol(nextProto)
  state.protocol = nextProto
  state.method = nextMethod
  if (nextProto === 'sse' || nextProto === 'websocket') {
    state.activeResponseTab = 'stream'
  } else {
    state.activeResponseTab = 'body'
  }

  if (tab.kind === 'api' && boundApi.value) {
    updateBoundApi((draft) => {
      draft.protocol = nextProto
      draft.method = nextMethod
      if (nextProto === 'grpc' && !draft.grpc) {
        draft.grpc = {
          proto_asset_key: '',
          service: state.grpcService || 'demo.Service',
          method_name: state.grpcMethod || 'UnaryCall',
          call_type: state.grpcCallType,
          use_reflection: false,
        }
      }
    })
  } else {
    tab.protocol = nextProto
    tab.method = nextMethod
    const badge = protocolDisplayBadge(nextProto, nextMethod)
    tab.title = `Quick ${badge.label}`
    tabs.markTabDirty(tab.id, true)
  }
}

function handleMethodChange(nextMethod: string): void {
  const tab = activeTab.value
  const state = debugState.value
  if (!tab || !state) return
  const upper = nextMethod.toUpperCase()
  state.method = upper

  if (tab.kind === 'api' && boundApi.value) {
    updateBoundApi((draft) => {
      draft.method = upper
    })
  } else {
    tab.method = upper
    tabs.markTabDirty(tab.id, true)
  }
}

function extractPathFromUrl(url: string): string | null {
  const trimmed = url.trim()
  if (!trimmed) return null
  const qIdx = trimmed.indexOf('?')
  const withoutQuery = qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed
  if (withoutQuery.startsWith('/')) {
    return withoutQuery
  }
  try {
    const parsed = new URL(withoutQuery)
    return parsed.pathname || '/'
  } catch {
    return null
  }
}

function handleUrlInput(nextUrl: string): void {
  const tab = activeTab.value
  const state = debugState.value
  if (!tab || !state) return

  if (state.protocol === 'grpc') {
    state.url = nextUrl
  } else {
    debug.syncParamsFromUrl(tab.id, nextUrl)
    if (tab.kind === 'api' && boundApi.value) {
      const extractedPath = extractPathFromUrl(nextUrl)
      if (extractedPath && extractedPath !== boundApi.value.path) {
        updateBoundApi((draft) => {
          draft.path = extractedPath
        })
      }
    }
  }
}

function handleParamsUpdate(rows: KvRow[]): void {
  const tab = activeTab.value
  const state = debugState.value
  if (!tab || !state) return
  state.params = rows
  debug.syncUrlFromParams(tab.id)
  tabs.markTabDirty(tab.id, true)
}

function handleHeadersUpdate(rows: KvRow[]): void {
  const tab = activeTab.value
  const state = debugState.value
  if (!tab || !state) return
  state.headers = rows
  tabs.markTabDirty(tab.id, true)
}

function handleApiPathInput(nextPath: string): void {
  const tab = activeTab.value
  const state = debugState.value
  if (!tab || !state || !boundApi.value) return
  updateBoundApi((draft) => {
    draft.path = nextPath
  })
  if (state.protocol !== 'grpc') {
    const base = resolveActiveBaseUrl().replace(/\/+$/, '')
    const effectiveBase =
      state.protocol === 'websocket'
        ? base.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://')
        : base
    const normalizedPath = nextPath.startsWith('/') ? nextPath : `/${nextPath}`
    state.url = applyQueryParamsToUrl(`${effectiveBase}${normalizedPath}`, state.params)
  }
}

function handleGrpcConfigChange(payload: {
  service: string
  method: string
  callType: GrpcCallType
}): void {
  if (!boundApi.value) return
  updateBoundApi((draft) => {
    draft.grpc = {
      proto_asset_key: draft.grpc?.proto_asset_key ?? '',
      service: payload.service,
      method_name: payload.method,
      call_type: payload.callType,
      use_reflection: draft.grpc?.use_reflection ?? false,
    }
    if (payload.service && payload.method) {
      draft.path = `/${payload.service}/${payload.method}`
    }
  })
}

function handleUpdatePreSteps(steps: ScenarioStepSpec[]): void {
  updateBoundApi((draft) => {
    draft.pre_steps = steps
  })
}

function handleUpdatePostSteps(steps: ScenarioStepSpec[]): void {
  updateBoundApi((draft) => {
    draft.post_steps = steps
  })
}

function handleUpdateAssertions(next: AssertionSpec[]): void {
  const tab = activeTab.value
  if (!tab) return
  if (tab.kind === 'api' && boundApi.value) {
    updateBoundApi((draft) => {
      draft.assertions = next
    })
  } else {
    quickAssertionsByTab[tab.id] = next
    tabs.markTabDirty(tab.id, true)
  }
}

function handleAppendTemplatizedStub(stub: ExampleStub): void {
  if (!boundApi.value) return
  updateBoundApi((draft) => {
    const existingNames = new Set(draft.examples.map((e) => e.name))
    let candidate = stub.name
    let seq = 2
    while (existingNames.has(candidate)) {
      candidate = `${stub.name} ${seq}`
      seq += 1
    }
    stub.name = candidate
    stub.sort_order = draft.examples.length + 1
    if (draft.examples.some((e) => e.is_default)) {
      stub.is_default = false
    }
    draft.examples.push(stub)
  })
  showToast('success', t('api.templatizeApplied'))
  activeSubTab.value = 'mock_rules'
}

async function handleSend(): Promise<void> {
  const tab = activeTab.value
  const state = debugState.value
  if (!tab || !state || state.running) return
  await debug.executeActiveProtocol(
    tab.id,
    workspace.activeWorkspaceId,
    workspace.activeEnvSlug,
    activeAssertions.value,
  )
}

async function handleSave(): Promise<void> {
  const tab = activeTab.value
  const state = debugState.value
  if (!tab || !state) return

  if (!workspace.activeWorkspaceId) {
    showToast('danger', t('api.noWorkspaceToSave'))
    return
  }

  if (tab.kind === 'quick_request') {
    handleConvertQuickToApi()
  }

  const saved = await workspace.saveWorkspace()
  if (saved) {
    for (const item of tabs.tabs) {
      if (item.workspaceId === workspace.activeWorkspaceId) {
        tabs.markTabDirty(item.id, false)
      }
    }
    showToast('success', t('api.savedWorkspace'))
  } else if (workspace.lastError) {
    showToast('danger', formatHostError(workspace.lastError, workbench.locale))
  }
}

function handleConvertQuickToApi(): void {
  const tab = activeTab.value
  const state = debugState.value
  if (!tab || !state || !workspace.activeWorkspaceId) {
    showToast('danger', t('api.noWorkspaceToSave'))
    return
  }

  const spec = createDefaultApiSpec(state.protocol, '')
  spec.method = state.method || defaultMethodForProtocol(state.protocol)
  const extractedPath = extractPathFromUrl(state.url)
  if (state.protocol === 'grpc' && state.grpcService && state.grpcMethod) {
    spec.path = `/${state.grpcService}/${state.grpcMethod}`
    spec.grpc = {
      proto_asset_key: '',
      service: state.grpcService,
      method_name: state.grpcMethod,
      call_type: state.grpcCallType,
      use_reflection: false,
    }
  } else if (extractedPath) {
    spec.path = extractedPath
  }
  spec.name = spec.path
  spec.assertions = cloneValue(quickAssertionsByTab[tab.id] ?? [])

  const existingKeys = new Set(workspace.activeApis.map((a) => computeApiKey(a)))
  const basePath = spec.path
  let idx = 2
  while (existingKeys.has(computeApiKey(spec))) {
    spec.path = `${basePath}-${idx}`
    spec.name = spec.path
    idx += 1
  }

  const inserted = workspace.upsertApi(spec)
  if (inserted) {
    const oldQuickId = tab.id
    const newTab = tabs.openApiTab(workspace.activeWorkspaceId, inserted)
    debug.cloneTabState(oldQuickId, newTab.id)
    tabs.markTabDirty(newTab.id, true)
    tabs.closeTab(oldQuickId)
    debug.disposeTabState(oldQuickId)
    delete quickAssertionsByTab[oldQuickId]
  }
}

function buildFallbackCurl(state: TabDebugState): string {
  const effectiveUrl =
    state.protocol !== 'grpc' && state.params.length > 0
      ? applyQueryParamsToUrl(state.url, state.params)
      : state.url
  const parts: string[] = ['curl', '-X', state.method.toUpperCase() || 'GET']
  for (const row of state.headers) {
    if (!row.enabled || !row.key.trim()) continue
    const safeVal = row.value.replace(/'/g, "'\\''")
    parts.push('-H', `'${row.key.trim()}: ${safeVal}'`)
  }
  if (state.protocol === 'graphql') {
    const payload = JSON.stringify({
      query: state.graphqlQuery,
      operationName: state.graphqlOperationName || undefined,
    })
    parts.push('-H', "'Content-Type: application/json'")
    parts.push('--data-raw', `'${payload.replace(/'/g, "'\\''")}'`)
  } else if (state.bodyMode !== 'none' && state.bodyText.trim()) {
    parts.push('--data-raw', `'${state.bodyText.replace(/'/g, "'\\''")}'`)
  }
  parts.push(`'${effectiveUrl.replace(/'/g, "'\\''")}'`)
  return parts.join(' ')
}

async function handleCopyCurl(): Promise<void> {
  const tab = activeTab.value
  const state = debugState.value
  if (!tab || !state) return

  let curlText = ''
  if (
    tab.kind === 'api' &&
    tab.workspaceId &&
    tab.apiKey &&
    !workspace.isDirty
  ) {
    try {
      curlText = await hostClient.workspaceExportBundle(tab.workspaceId, 'curl', tab.apiKey)
    } catch {
      curlText = buildFallbackCurl(state)
    }
  } else {
    curlText = buildFallbackCurl(state)
  }

  try {
    await navigator.clipboard.writeText(curlText)
    curlCopied.value = true
    showToast('success', t('api.curlCopied'))
    if (curlCopiedTimer) clearTimeout(curlCopiedTimer)
    curlCopiedTimer = setTimeout(() => {
      curlCopied.value = false
      curlCopiedTimer = null
    }, 1800)
  } catch (err: unknown) {
    showToast('danger', `${t('api.curlFailed')}: ${formatHostError(err, workbench.locale)}`)
  }
}

// Draggable Split Pane
function onSplitMouseDown(event: MouseEvent): void {
  if (!splitContainerRef.value) return
  event.preventDefault()
  isDraggingSplit.value = true
  document.addEventListener('mousemove', onSplitMouseMove)
  document.addEventListener('mouseup', onSplitMouseUp)
}

function onSplitMouseMove(event: MouseEvent): void {
  if (!isDraggingSplit.value || !splitContainerRef.value) return
  const rect = splitContainerRef.value.getBoundingClientRect()
  if (workbench.splitDirection === 'horizontal') {
    if (rect.width <= 0) return
    const ratio = (event.clientX - rect.left) / rect.width
    workbench.setSplitRatio(ratio)
  } else {
    if (rect.height <= 0) return
    const ratio = (event.clientY - rect.top) / rect.height
    workbench.setSplitRatio(ratio)
  }
}

function onSplitMouseUp(): void {
  isDraggingSplit.value = false
  document.removeEventListener('mousemove', onSplitMouseMove)
  document.removeEventListener('mouseup', onSplitMouseUp)
}

// Global Workbench Shortcuts (Cmd/Ctrl+Enter, Cmd/Ctrl+S)
function handleKeyDown(event: KeyboardEvent): void {
  if (!activeTab.value) return
  if (workbench.hasOpenModal || Boolean(workspace.portConflict)) {
    return
  }
  const isMod = event.metaKey || event.ctrlKey
  if (!isMod) return

  if (event.key === 'Enter') {
    event.preventDefault()
    void handleSend()
  } else if (event.key.toLowerCase() === 's') {
    event.preventDefault()
    void handleSave()
  }
}

onMounted(() => {
  window.addEventListener('keydown', handleKeyDown)
  offTabsClosed = tabs.onTabsClosed((closedTabIds) => {
    for (const tabId of closedTabIds) {
      delete quickAssertionsByTab[tabId]
    }
  })
})

onBeforeUnmount(() => {
  if (toastTimer) clearTimeout(toastTimer)
  if (curlCopiedTimer) clearTimeout(curlCopiedTimer)
  offTabsClosed?.()
  offTabsClosed = null
  window.removeEventListener('keydown', handleKeyDown)
  document.removeEventListener('mousemove', onSplitMouseMove)
  document.removeEventListener('mouseup', onSplitMouseUp)
})

const requestPaneStyle = computed<Record<string, string>>(() => ({
  flexBasis: `${Math.round(workbench.splitRatio * 1000) / 10}%`,
}))
</script>

<template>
  <div class="api-workbench">
    <!-- Empty State when no tab is open -->
    <div v-if="!activeTab || !debugState" class="sm-empty-state workbench-empty">
      <Layers :size="30" class="empty-icon" />
      <h3 class="empty-title">{{ t('api.noActiveTabTitle') }}</h3>
      <p class="empty-desc">{{ t('api.noActiveTabDesc') }}</p>
      <button
        type="button"
        class="sm-btn sm-btn--primary"
        @click="tabs.openQuickRequestTab('http')"
      >
        <Zap :size="14" />
        <span>{{ t('workbench.quickRequest') }}</span>
      </button>
    </div>

    <template v-else>
      <!-- Top Unified Protocol & Request Bar -->
      <div class="request-bar">
        <select
          class="sm-select proto-select sm-mono"
          :value="debugState.protocol"
          @change="handleProtocolChange(($event.target as HTMLSelectElement).value as ProtocolKind)"
        >
          <option v-for="p in PROTOCOLS" :key="p.value" :value="p.value">
            {{ t(p.labelKey) }}
          </option>
        </select>

        <select
          v-if="debugState.protocol === 'http' || debugState.protocol === 'sse'"
          class="sm-select method-select sm-mono"
          :value="debugState.method"
          @change="handleMethodChange(($event.target as HTMLSelectElement).value)"
        >
          <option v-for="m in HTTP_METHODS" :key="m" :value="m">{{ m }}</option>
        </select>

        <input
          type="text"
          class="sm-input sm-mono url-input"
          :value="debugState.url"
          :placeholder="
            debugState.protocol === 'grpc'
              ? t('api.grpcEndpointPlaceholder')
              : t('api.urlPlaceholder')
          "
          @input="handleUrlInput(($event.target as HTMLInputElement).value)"
          @keydown.enter.prevent="handleSend"
        />

        <button
          type="button"
          class="sm-btn sm-btn--primary send-btn"
          :disabled="debugState.running"
          :title="`${t('api.send')} (${sendShortcut})`"
          @click="handleSend"
        >
          <Loader2 v-if="debugState.running" :size="13" class="spin-icon" />
          <Play v-else :size="13" />
          <span>{{ debugState.running ? t('api.sending') : t('api.send') }}</span>
        </button>

        <button
          type="button"
          class="sm-btn"
          :disabled="workspace.saving"
          :title="`${t('api.save')} (${saveShortcut})`"
          @click="handleSave"
        >
          <Save :size="13" />
          <span>
            {{
              activeTab.kind === 'quick_request'
                ? t('api.saveAsApi')
                : workspace.saving
                  ? t('api.saving')
                  : t('api.save')
            }}
          </span>
        </button>

        <button
          type="button"
          class="sm-btn sm-btn--ghost"
          :title="t('api.copyCurl')"
          @click="handleCopyCurl"
        >
          <Check v-if="curlCopied" :size="13" />
          <Terminal v-else :size="13" />
          <span>{{ curlCopied ? t('api.copied') : t('api.copyCurl') }}</span>
        </button>

        <button
          type="button"
          class="sm-btn sm-btn--ghost sm-btn--icon"
          :title="
            workbench.splitDirection === 'horizontal'
              ? t('workbench.splitVertical')
              : t('workbench.splitHorizontal')
          "
          @click="workbench.toggleSplitDirection()"
        >
          <Rows2 v-if="workbench.splitDirection === 'horizontal'" :size="14" />
          <Columns2 v-else :size="14" />
        </button>
      </div>

      <!-- Compact Bound API Metadata Strip -->
      <div v-if="boundApi" class="api-meta-strip">
        <input
          type="text"
          class="sm-input meta-name-input"
          :value="boundApi.name"
          :placeholder="t('api.apiNamePlaceholder')"
          @input="
            updateBoundApi((d) => {
              d.name = ($event.target as HTMLInputElement).value
            })
          "
        />

        <div class="meta-pair">
          <span class="meta-label">{{ t('api.pathSyncLabel') }}</span>
          <input
            type="text"
            class="sm-input sm-mono meta-path-input"
            :value="boundApi.path"
            @input="handleApiPathInput(($event.target as HTMLInputElement).value)"
          />
        </div>

        <div class="meta-pair">
          <span class="meta-label">{{ t('mock.apiMatchTypeLabel') }}</span>
          <select
            class="sm-select meta-select"
            :value="boundApi.match_type"
            @change="
              updateBoundApi((d) => {
                d.match_type = ($event.target as HTMLSelectElement).value as MatchType
              })
            "
          >
            <option v-for="mt in MATCH_TYPES" :key="mt" :value="mt">{{ mt }}</option>
          </select>
        </div>

        <div v-if="actionToast" class="meta-toast" :class="`meta-toast--${actionToast.tone}`">
          {{ actionToast.text }}
        </div>
      </div>

      <div v-else-if="actionToast" class="quick-toast-bar">
        <span class="meta-toast" :class="`meta-toast--${actionToast.tone}`">
          {{ actionToast.text }}
        </span>
      </div>

      <!-- Main Resizable Split Area: Left/Top Request+Mock Editor | Right/Bottom Response Inspector -->
      <div
        ref="splitContainerRef"
        class="workbench-split"
        :class="
          workbench.splitDirection === 'horizontal'
            ? 'workbench-split--horizontal'
            : 'workbench-split--vertical'
        "
      >
        <!-- Request & Dynamic Mock Rules Pane -->
        <section class="request-pane" :style="requestPaneStyle">
          <div class="sm-subtabs">
            <button
              type="button"
              class="sm-subtab"
              :class="{ 'is-active': activeSubTab === 'params' }"
              @click="activeSubTab = 'params'"
            >
              <span>{{ t('api.tabParams') }}</span>
              <span v-if="paramsCount > 0" class="sm-subtab-count">{{ paramsCount }}</span>
            </button>

            <button
              type="button"
              class="sm-subtab"
              :class="{ 'is-active': activeSubTab === 'headers' }"
              @click="activeSubTab = 'headers'"
            >
              <span>{{ t('api.tabHeaders') }}</span>
              <span v-if="headersCount > 0" class="sm-subtab-count">{{ headersCount }}</span>
            </button>

            <button
              type="button"
              class="sm-subtab"
              :class="{ 'is-active': activeSubTab === 'body' }"
              @click="activeSubTab = 'body'"
            >
              <span>{{ t('api.tabBody') }}</span>
            </button>

            <button
              type="button"
              class="sm-subtab"
              :class="{ 'is-active': activeSubTab === 'steps' }"
              @click="activeSubTab = 'steps'"
            >
              <span>{{ t('api.tabSteps') }}</span>
              <span v-if="stepsCount > 0" class="sm-subtab-count">{{ stepsCount }}</span>
            </button>

            <button
              type="button"
              class="sm-subtab"
              :class="{ 'is-active': activeSubTab === 'assertions' }"
              @click="activeSubTab = 'assertions'"
            >
              <span>{{ t('api.tabAssertions') }}</span>
              <span v-if="assertionsCount > 0" class="sm-subtab-count">{{ assertionsCount }}</span>
            </button>

            <button
              type="button"
              class="sm-subtab"
              :class="{ 'is-active': activeSubTab === 'mock_rules' }"
              @click="activeSubTab = 'mock_rules'"
            >
              <span>{{ t('api.tabMockRules') }}</span>
              <span v-if="mockRulesCount > 0" class="sm-subtab-count">{{ mockRulesCount }}</span>
            </button>
          </div>

          <div class="request-tab-body sm-scroll">
            <KvTableEditor
              v-if="activeSubTab === 'params'"
              :model-value="debugState.params"
              :show-description="true"
              :show-secret-hint="true"
              @update:model-value="handleParamsUpdate"
            />

            <KvTableEditor
              v-else-if="activeSubTab === 'headers'"
              :model-value="debugState.headers"
              :show-description="true"
              :show-secret-hint="true"
              @update:model-value="handleHeadersUpdate"
            />

            <ProtocolBodyEditor
              v-else-if="activeSubTab === 'body'"
              :tab-id="activeTab.id"
              :state="debugState"
              :workspace-id="workspace.activeWorkspaceId"
              :env-slug="workspace.activeEnvSlug"
              :theme="workbench.theme"
              @dirty="tabs.markTabDirty(activeTab.id, true)"
              @grpc-config-change="handleGrpcConfigChange"
            />

            <div v-else-if="activeSubTab === 'steps'" class="steps-container">
              <div v-if="!boundApi" class="sm-empty-state">
                <p class="empty-desc">{{ t('api.quickRequestMockHint') }}</p>
                <button
                  v-if="workspace.activeWorkspaceId"
                  type="button"
                  class="sm-btn sm-btn--primary sm-btn--sm"
                  @click="handleConvertQuickToApi"
                >
                  <Copy :size="12" />
                  <span>{{ t('api.saveAsApi') }}</span>
                </button>
              </div>
              <template v-else>
                <StepPipelineEditor
                  :model-value="boundApi.pre_steps"
                  :title="t('api.preStepsTitle')"
                  :available-api-keys="availableApiKeys"
                  :available-bank-ops="availableBankOps"
                  :show-no-js-banner="true"
                  @update:model-value="handleUpdatePreSteps"
                />
                <StepPipelineEditor
                  :model-value="boundApi.post_steps"
                  :title="t('api.postStepsTitle')"
                  :available-api-keys="availableApiKeys"
                  :available-bank-ops="availableBankOps"
                  @update:model-value="handleUpdatePostSteps"
                />
              </template>
            </div>

            <AssertionsEditor
              v-else-if="activeSubTab === 'assertions'"
              :model-value="activeAssertions"
              @update:model-value="handleUpdateAssertions"
            />

            <template v-else-if="activeSubTab === 'mock_rules'">
              <div v-if="!boundApi" class="sm-empty-state">
                <p class="empty-desc">{{ t('api.quickRequestMockHint') }}</p>
                <button
                  v-if="workspace.activeWorkspaceId"
                  type="button"
                  class="sm-btn sm-btn--primary sm-btn--sm"
                  @click="handleConvertQuickToApi"
                >
                  <Save :size="12" />
                  <span>{{ t('api.saveAsApi') }}</span>
                </button>
              </div>
              <MockRulesEditor
                v-else
                :api="boundApi"
                :workspace-id="workspace.activeWorkspaceId"
                :theme="workbench.theme"
                @update:api="handleReplaceApi"
              />
            </template>
          </div>
        </section>

        <!-- Draggable Split Divider -->
        <div
          class="sm-split-handle"
          :class="[
            workbench.splitDirection === 'horizontal'
              ? 'sm-split-handle--vertical'
              : 'sm-split-handle--horizontal',
            { 'is-dragging': isDraggingSplit },
          ]"
          @mousedown="onSplitMouseDown"
        />

        <!-- Response & Live Stream Inspector Pane -->
        <section class="inspector-pane">
          <ResponseInspectorPane
            :tab-id="activeTab.id"
            :state="debugState"
            :api="boundApi"
            :theme="workbench.theme"
            @append-stub="handleAppendTemplatizedStub"
          />
        </section>
      </div>
    </template>
  </div>
</template>

<style scoped>
.api-workbench {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  background: var(--sm-wb-bg);
  overflow: hidden;
}

.workbench-empty {
  margin: auto;
}

.empty-icon {
  color: var(--sm-wb-text-muted);
}

.empty-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.empty-desc {
  margin: 0;
  max-width: 380px;
  font-size: 12px;
  color: var(--sm-wb-text-secondary);
}

.request-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  flex-shrink: 0;
}

.proto-select {
  width: 96px;
  height: 30px;
  font-size: 12px;
  font-weight: 600;
  flex-shrink: 0;
}

.method-select {
  width: 92px;
  height: 30px;
  font-size: 12px;
  font-weight: 700;
  flex-shrink: 0;
}

.url-input {
  flex: 1 1 auto;
  min-width: 140px;
  height: 30px;
}

.send-btn {
  height: 30px;
  padding: 0 14px;
}

.spin-icon {
  animation: sm-spin 1s linear infinite;
}

@keyframes sm-spin {
  to {
    transform: rotate(360deg);
  }
}

.api-meta-strip {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 5px 10px;
  border-bottom: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  flex-shrink: 0;
  flex-wrap: wrap;
}

.meta-name-input {
  width: 180px;
  height: 25px;
  padding: 0 8px;
  font-size: 12px;
  font-weight: 600;
}

.meta-pair {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.meta-label {
  font-size: 11px;
  color: var(--sm-wb-text-muted);
  white-space: nowrap;
}

.meta-path-input {
  width: 210px;
  height: 25px;
  padding: 0 8px;
  font-size: 11.5px;
}

.meta-select {
  height: 25px;
  padding: 0 6px;
  font-size: 11.5px;
}

.quick-toast-bar {
  padding: 4px 10px;
  border-bottom: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
}

.meta-toast {
  margin-left: auto;
  font-size: 11.5px;
  font-weight: 500;
}

.meta-toast--success {
  color: var(--sm-wb-success);
}

.meta-toast--danger {
  color: var(--sm-wb-danger);
}

.workbench-split {
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.workbench-split--horizontal {
  flex-direction: row;
}

.workbench-split--vertical {
  flex-direction: column;
}

.request-pane {
  display: flex;
  flex-direction: column;
  flex: 0 0 auto;
  min-width: 240px;
  min-height: 160px;
  overflow: hidden;
  border-right: 1px solid var(--sm-wb-border);
}

.workbench-split--vertical .request-pane {
  border-right: none;
  border-bottom: 1px solid var(--sm-wb-border);
}

.inspector-pane {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 240px;
  min-height: 160px;
  overflow: hidden;
}

.request-tab-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
}

.steps-container {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
</style>

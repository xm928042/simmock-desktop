<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Check,
  Columns2,
  Info,
  Layers,
  Loader2,
  Play,
  Rows2,
  Save,
  Server,
  Terminal,
  Zap,
} from 'lucide-vue-next'
import AssertionsEditor from './AssertionsEditor.vue'
import KvTableEditor from './KvTableEditor.vue'
import ProtocolBodyEditor from './ProtocolBodyEditor.vue'
import ResponseInspectorPane from './ResponseInspectorPane.vue'
import SaveResponseToMockModal from '../modals/SaveResponseToMockModal.vue'
import { hostClient } from '../../services/hostClient.ts'
import { useDebugStore, type TabDebugState } from '../../stores/debug.ts'
import { useRequestsStore } from '../../stores/requests.ts'
import { useTabsStore } from '../../stores/tabs.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type {
  AssertionSpec,
  GrpcCallType,
  ProtocolKind,
  SavedRequestSpec,
} from '../../types/host.ts'
import {
  applyQueryParamsToUrl,
  cloneValue,
  defaultMethodForProtocol,
  protocolDisplayBadge,
  type KvRow,
} from '../../utils/apiDraft.ts'
import { formatHostError } from '../../utils/hostError.ts'
import {
  buildLocalMockUrl,
  buildSavedRequestFromDebugState,
} from '../../utils/requestDraft.ts'
import { formatShortcut } from '../../utils/shortcut.ts'

type RequestSubTab = 'params' | 'headers' | 'body' | 'assertions'

const { t } = useI18n()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()
const requests = useRequestsStore()
const tabs = useTabsStore()
const debug = useDebugStore()

const activeSubTab = ref<RequestSubTab>('params')
const splitContainerRef = ref<HTMLElement | null>(null)
const isDraggingSplit = ref(false)
const actionToast = ref<{
  tone: 'success' | 'danger'
  text: string
  mockTarget?: { apiKey: string; stubName: string }
} | null>(null)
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

let toastTimer: ReturnType<typeof setTimeout> | null = null
let curlCopiedTimer: ReturnType<typeof setTimeout> | null = null
let offTabsClosed: (() => void) | null = null

function showToast(
  tone: 'success' | 'danger',
  text: string,
  mockTarget?: { apiKey: string; stubName: string },
): void {
  actionToast.value = { tone, text, mockTarget }
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(
    () => {
      actionToast.value = null
    },
    mockTarget ? 6000 : 3000,
  )
}

function handleOpenSaveToMock(): void {
  workbench.setSaveToMockModalOpen(true)
}

function handleSavedToMock(payload: {
  apiKey: string
  stubName: string
  mockRunning: boolean
}): void {
  const msg = payload.mockRunning
    ? t('saveToMock.savedHotReloadSuccess', { stub: payload.stubName })
    : t('saveToMock.savedStoppedSuccess', { stub: payload.stubName })
  showToast('success', msg, { apiKey: payload.apiKey, stubName: payload.stubName })
}

function handleJumpToMockRoute(target: { apiKey: string; stubName: string }): void {
  actionToast.value = null
  workbench.selectMockRoute(target.apiKey, target.stubName)
  workbench.setActiveModule('mock_service')
}

const activeTab = computed(() => tabs.activeTab)

const boundRequest = computed<SavedRequestSpec | null>(() => {
  const tab = activeTab.value
  if (!tab || tab.kind !== 'saved_request' || !tab.requestId) return null
  if (tab.workspaceId !== workspace.activeWorkspaceId) return null
  return requests.activeRequests.find((req) => req.id === tab.requestId) ?? null
})

watch(
  () => [activeTab.value?.id, activeTab.value?.requestId, workspace.activeWorkspaceId],
  () => {
    const tab = activeTab.value
    if (!tab) return
    const existing = debug.getTabState(tab.id)
    if (!existing) {
      if (tab.kind === 'saved_request' && boundRequest.value) {
        debug.hydrateFromSavedRequest(tab.id, boundRequest.value)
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

const activeAssertions = computed<AssertionSpec[]>(() => {
  if (boundRequest.value) return boundRequest.value.assertions
  const tab = activeTab.value
  if (!tab) return []
  return quickAssertionsByTab[tab.id] ?? []
})

const paramsCount = computed<number>(() => debugState.value?.params.length ?? 0)
const headersCount = computed<number>(() => debugState.value?.headers.length ?? 0)
const assertionsCount = computed<number>(() => activeAssertions.value.length)

const sendShortcut = computed(() => formatShortcut('Enter'))
const saveShortcut = computed(() => formatShortcut('S'))

const directoryOptions = computed<string[]>(() => {
  const dirs = new Set(requests.activeDirectories)
  if (boundRequest.value?.directory_path) {
    dirs.add(boundRequest.value.directory_path)
  }
  return Array.from(dirs).sort((a, b) => a.localeCompare(b))
})

function syncDebugToBoundRequest(overrideAssertions?: AssertionSpec[]): void {
  const tab = activeTab.value
  const state = debugState.value
  const current = boundRequest.value
  if (!tab || !state || tab.kind !== 'saved_request' || !current || !workspace.activeWorkspaceId) {
    return
  }

  const next = buildSavedRequestFromDebugState(
    current,
    state,
    overrideAssertions ?? current.assertions,
  )
  const saved = requests.upsertRequest(next)
  if (saved) {
    tabs.syncTabFromRequest(saved.id, saved, workspace.activeWorkspaceId)
    tabs.markTabDirty(tab.id, true)
  }
}

function updateBoundRequestMeta(mutator: (draft: SavedRequestSpec) => void): void {
  const tab = activeTab.value
  const current = boundRequest.value
  if (!tab || tab.kind !== 'saved_request' || !current || !workspace.activeWorkspaceId) return

  const next = cloneValue(current)
  mutator(next)
  const saved = requests.upsertRequest(next)
  if (saved) {
    tabs.syncTabFromRequest(saved.id, saved, workspace.activeWorkspaceId)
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

  if (nextProto === 'grpc') {
    if (!state.grpcService) state.grpcService = 'demo.Service'
    if (!state.grpcMethod) state.grpcMethod = 'UnaryCall'
  }

  if (tab.kind === 'saved_request' && boundRequest.value) {
    syncDebugToBoundRequest()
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

  if (tab.kind === 'saved_request' && boundRequest.value) {
    syncDebugToBoundRequest()
  } else {
    tab.method = upper
    tabs.markTabDirty(tab.id, true)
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
  }

  if (tab.kind === 'saved_request' && boundRequest.value) {
    syncDebugToBoundRequest()
  } else {
    tabs.markTabDirty(tab.id, true)
  }
}

function handleFillLocalMockUrl(): void {
  const tab = activeTab.value
  const state = debugState.value
  if (!tab || !state) return
  const port = workspace.activeMockStatus?.port ?? workspace.effectivePort
  const nextUrl = buildLocalMockUrl(state.url, state.protocol, port)
  handleUrlInput(nextUrl)
  showToast('success', t('api.localMockUrlFilled', { url: nextUrl }))
}

function handleParamsUpdate(rows: KvRow[]): void {
  const tab = activeTab.value
  const state = debugState.value
  if (!tab || !state) return
  state.params = rows
  debug.syncUrlFromParams(tab.id)
  if (tab.kind === 'saved_request' && boundRequest.value) {
    syncDebugToBoundRequest()
  } else {
    tabs.markTabDirty(tab.id, true)
  }
}

function handleHeadersUpdate(rows: KvRow[]): void {
  const tab = activeTab.value
  const state = debugState.value
  if (!tab || !state) return
  state.headers = rows
  if (tab.kind === 'saved_request' && boundRequest.value) {
    syncDebugToBoundRequest()
  } else {
    tabs.markTabDirty(tab.id, true)
  }
}

function handleBodyDirty(): void {
  const tab = activeTab.value
  if (!tab) return
  if (tab.kind === 'saved_request' && boundRequest.value) {
    syncDebugToBoundRequest()
  } else {
    tabs.markTabDirty(tab.id, true)
  }
}

function handleGrpcConfigChange(_payload: {
  service: string
  method: string
  callType: GrpcCallType
}): void {
  handleBodyDirty()
}

function handleUpdateAssertions(next: AssertionSpec[]): void {
  const tab = activeTab.value
  if (!tab) return
  if (tab.kind === 'saved_request' && boundRequest.value) {
    syncDebugToBoundRequest(next)
  } else {
    quickAssertionsByTab[tab.id] = next
    tabs.markTabDirty(tab.id, true)
  }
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

function convertQuickToSavedRequest(): boolean {
  const tab = activeTab.value
  const state = debugState.value
  if (!tab || !state || !workspace.activeWorkspaceId) {
    showToast('danger', t('api.noWorkspaceToSave'))
    return false
  }

  const base = requests.createDefaultSavedRequest(state.protocol, '')
  const savedSpec = buildSavedRequestFromDebugState(
    base,
    state,
    cloneValue(quickAssertionsByTab[tab.id] ?? []),
  )
  if (!savedSpec.name.trim() || savedSpec.name.startsWith('New ')) {
    savedSpec.name = savedSpec.url.trim() || savedSpec.name
  }

  const inserted = requests.upsertRequest(savedSpec)
  if (!inserted) return false

  const oldQuickId = tab.id
  const newTab = tabs.openRequestTab(workspace.activeWorkspaceId, inserted)
  debug.cloneTabState(oldQuickId, newTab.id)
  tabs.markTabDirty(newTab.id, true)
  tabs.closeTab(oldQuickId)
  debug.disposeTabState(oldQuickId)
  delete quickAssertionsByTab[oldQuickId]
  return true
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
    const converted = convertQuickToSavedRequest()
    if (!converted) return
  } else if (tab.kind === 'saved_request' && boundRequest.value) {
    syncDebugToBoundRequest()
  }

  const saved = await requests.saveRequests()
  if (saved) {
    for (const item of tabs.tabs) {
      if (item.kind === 'saved_request' && item.workspaceId === workspace.activeWorkspaceId) {
        tabs.markTabDirty(item.id, false)
      }
    }
    showToast('success', t('api.savedRequests'))
  } else if (requests.lastError) {
    showToast('danger', formatHostError(requests.lastError, workbench.locale))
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
  if (tab.kind === 'api' && tab.workspaceId && tab.apiKey && !workspace.isDirty) {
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

// Global Workbench Shortcuts (Cmd/Ctrl+Enter, Cmd/Ctrl+S) when API Caller is active
function handleKeyDown(event: KeyboardEvent): void {
  if (workbench.activeModule !== 'api_caller' || !activeTab.value) return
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
  workbench.setSaveToMockModalOpen(false)
  offTabsClosed?.()
  offTabsClosed = null
  window.removeEventListener('keydown', handleKeyDown)
  document.removeEventListener('mousemove', onSplitMouseMove)
  document.removeEventListener('mouseup', onSplitMouseUp)
})

const isResponseExpanded = computed<boolean>(() => Boolean(debugState.value?.responseExpanded))

const requestPaneStyle = computed<Record<string, string>>(() => {
  if (!isResponseExpanded.value) return {} as Record<string, string>
  return {
    flexBasis: `${Math.round(workbench.splitRatio * 1000) / 10}%`,
  }
})
</script>

<template>
  <div class="api-workbench" data-testid="api-caller-workbench">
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
          v-if="workspace.activeWorkspaceId"
          type="button"
          class="sm-btn sm-btn--ghost sm-btn--sm mock-fill-btn"
          :title="t('api.fillLocalMockTooltip')"
          data-testid="fill-local-mock-btn"
          @click="handleFillLocalMockUrl"
        >
          <Server :size="12" />
          <span>{{ t('api.fillLocalMock') }}</span>
        </button>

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
          :disabled="requests.saving"
          :title="`${t('api.save')} (${saveShortcut})`"
          @click="handleSave"
        >
          <Save :size="13" />
          <span>
            {{
              activeTab.kind === 'quick_request'
                ? t('api.saveAsRequest')
                : requests.saving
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

      <!-- Compact Saved Request Metadata Strip (Pure Postman Metadata: Name + Folder) -->
      <div v-if="boundRequest" class="api-meta-strip">
        <input
          type="text"
          class="sm-input meta-name-input"
          :value="boundRequest.name"
          :placeholder="t('api.requestNamePlaceholder')"
          @input="
            updateBoundRequestMeta((d) => {
              d.name = ($event.target as HTMLInputElement).value
            })
          "
        />

        <div class="meta-pair">
          <span class="meta-label">{{ t('api.requestFolderLabel') }}</span>
          <select
            class="sm-select meta-select"
            :value="boundRequest.directory_path"
            @change="
              updateBoundRequestMeta((d) => {
                d.directory_path = ($event.target as HTMLSelectElement).value
              })
            "
          >
            <option value="">{{ t('workbench.ungroupedRequests') }}</option>
            <option v-for="dir in directoryOptions" :key="dir" :value="dir">
              {{ dir }}
            </option>
          </select>
        </div>

        <div v-if="actionToast" class="meta-toast" :class="`meta-toast--${actionToast.tone}`">
          <span>{{ actionToast.text }}</span>
          <button
            v-if="actionToast.mockTarget"
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--sm toast-jump-btn"
            @click="handleJumpToMockRoute(actionToast.mockTarget)"
          >
            {{ t('saveToMock.goToMockBtn') }}
          </button>
        </div>
      </div>

      <div v-else-if="actionToast" class="quick-toast-bar">
        <span class="meta-toast" :class="`meta-toast--${actionToast.tone}`">
          <span>{{ actionToast.text }}</span>
          <button
            v-if="actionToast.mockTarget"
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--sm toast-jump-btn"
            @click="handleJumpToMockRoute(actionToast.mockTarget)"
          >
            {{ t('saveToMock.goToMockBtn') }}
          </button>
        </span>
      </div>

      <!-- Main Resizable Split Area: Left/Top Request Editor | Right/Bottom Response Inspector -->
      <div
        ref="splitContainerRef"
        class="workbench-split"
        :class="
          workbench.splitDirection === 'horizontal'
            ? 'workbench-split--horizontal'
            : 'workbench-split--vertical'
        "
      >
        <!-- Pure Request Editor Pane (Params / Headers / Body / Assertions) -->
        <section
          class="request-pane"
          :class="{ 'request-pane--full': !isResponseExpanded }"
          :style="requestPaneStyle"
        >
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
              :class="{ 'is-active': activeSubTab === 'assertions' }"
              @click="activeSubTab = 'assertions'"
            >
              <span>{{ t('api.tabAssertions') }}</span>
              <span v-if="assertionsCount > 0" class="sm-subtab-count">{{ assertionsCount }}</span>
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
              @dirty="handleBodyDirty"
              @grpc-config-change="handleGrpcConfigChange"
            />

            <div v-else-if="activeSubTab === 'assertions'" class="assertions-wrap">
              <div
                v-if="debugState.protocol !== 'http'"
                class="sm-alert sm-alert--info assertions-proto-hint"
                role="status"
              >
                <Info :size="14" class="hint-icon" />
                <span>{{ t('api.assertionsHttpOnlyHint') }}</span>
              </div>
              <AssertionsEditor
                :model-value="activeAssertions"
                @update:model-value="handleUpdateAssertions"
              />
            </div>
          </div>
        </section>

        <!-- Draggable Split Divider -->
        <div
          v-if="isResponseExpanded"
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
        <section
          class="inspector-pane"
          :class="{ 'inspector-pane--collapsed': !isResponseExpanded }"
        >
          <ResponseInspectorPane
            :tab-id="activeTab.id"
            :state="debugState"
            :api="null"
            :theme="workbench.theme"
            :collapsed="!isResponseExpanded"
            :split-direction="workbench.splitDirection"
            @toggle-collapse="debug.toggleResponseExpanded(activeTab.id)"
            @save-to-mock="handleOpenSaveToMock"
          />
        </section>
      </div>

      <SaveResponseToMockModal
        :open="workbench.saveToMockModalOpen"
        :tab-id="activeTab.id"
        :state="debugState"
        :request-name="boundRequest?.name || activeTab.title"
        @close="workbench.setSaveToMockModalOpen(false)"
        @saved="handleSavedToMock"
      />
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

.mock-fill-btn {
  flex-shrink: 0;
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
  width: 220px;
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
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
  font-size: 11.5px;
  font-weight: 500;
}

.toast-jump-btn {
  height: 22px;
  padding: 0 7px;
  color: var(--sm-wb-accent);
  text-decoration: underline;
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

.request-pane--full {
  flex: 1 1 auto;
}

.inspector-pane {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 240px;
  min-height: 160px;
  overflow: hidden;
}

.inspector-pane--collapsed {
  flex: 0 0 auto;
  min-width: 0;
  min-height: 0;
}

.request-tab-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
}

.assertions-wrap {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.assertions-proto-hint {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}

.hint-icon {
  flex-shrink: 0;
}
</style>

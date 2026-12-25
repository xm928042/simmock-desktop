<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Activity,
  ArrowLeftRight,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Play,
  Plus,
  Save,
  Send,
  Server,
  Sliders,
  Square,
} from 'lucide-vue-next'
import MockRulesEditor from '../api/MockRulesEditor.vue'
import StepPipelineEditor from '../api/StepPipelineEditor.vue'
import SmSelect from '../common/SmSelect.vue'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type {
  ApiSpec,
  ExampleStub,
  MatchType,
  ProtocolKind,
  ScenarioStepSpec,
  UpstreamProxySpec,
} from '../../types/host.ts'
import {
  allowedMethodsForProtocol,
  cloneValue,
  computeApiKey,
  createDefaultApiSpec,
  isValidMockPort,
  protocolDisplayBadge,
} from '../../utils/apiDraft.ts'
import { formatHostError } from '../../utils/hostError.ts'
import { openMockRouteInApiCaller } from '../../utils/apiCallerLaunch.ts'
import { formatShortcut } from '../../utils/shortcut.ts'
import { httpMethodTone, type SmSelectOption } from '../../utils/selectMenu.ts'

const { t } = useI18n()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()

const busyMock = ref(false)
const portPopoverOpen = ref(false)
const portInput = ref('')
const portError = ref('')
const showGlobalProxy = ref(false)
const showRouteSteps = ref(false)
const copiedUrl = ref(false)
const actionToast = ref<{ tone: 'success' | 'danger'; text: string } | null>(null)

const portDropdownRef = ref<HTMLElement | null>(null)

let toastTimer: ReturnType<typeof setTimeout> | null = null
let copyTimer: ReturnType<typeof setTimeout> | null = null

const MATCH_TYPES: MatchType[] = ['exact', 'template', 'contains', 'regex']

const methodOptions = computed<SmSelectOption[]>(() => {
  const protocol = selectedApi.value?.protocol ?? 'http'
  return allowedMethodsForProtocol(protocol).map((m) => ({
    value: m,
    label: m,
    tone: httpMethodTone(m),
  }))
})

const matchTypeOptions = computed<SmSelectOption[]>(() =>
  MATCH_TYPES.map((mt) => ({ value: mt, label: mt })),
)

const upstreamEnvOptions = computed<SmSelectOption[]>(() =>
  workspace.activeEnvironments.length === 0
    ? [{ value: '', label: t('mock.upstreamProxyNoEnv') }]
    : workspace.activeEnvironments.map((env) => ({
        value: env.slug,
        label: `${env.name} (${env.slug} · ${env.scope.toUpperCase()})`,
      })),
)

const quickCreateProtocols: Array<{
  protocol: ProtocolKind
  labelKey: string
  badgeClass: string
  badgeLabel: string
}> = [
  { protocol: 'http', labelKey: 'api.protocolHttp', badgeClass: 'sm-proto-badge--get', badgeLabel: 'HTTP' },
  {
    protocol: 'graphql',
    labelKey: 'api.protocolGraphql',
    badgeClass: 'sm-proto-badge--graphql',
    badgeLabel: 'GQL',
  },
  { protocol: 'sse', labelKey: 'api.protocolSse', badgeClass: 'sm-proto-badge--sse', badgeLabel: 'SSE' },
  {
    protocol: 'websocket',
    labelKey: 'api.protocolWebsocket',
    badgeClass: 'sm-proto-badge--websocket',
    badgeLabel: 'WS',
  },
  { protocol: 'grpc', labelKey: 'api.protocolGrpc', badgeClass: 'sm-proto-badge--grpc', badgeLabel: 'gRPC' },
]

function showToast(tone: 'success' | 'danger', text: string): void {
  actionToast.value = { tone, text }
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    actionToast.value = null
  }, 3000)
}

const isMockRunning = computed(() => Boolean(workspace.activeMockStatus?.running))

const displayPort = computed<number>(() => {
  if (workspace.activeMockStatus?.running) {
    return workspace.activeMockStatus.port
  }
  return workspace.effectivePort
})

const localMockBaseUrl = computed<string>(() => `http://127.0.0.1:${displayPort.value}`)
const requestCount = computed<number>(() => workspace.activeMockStatus?.request_count ?? 0)
const saveShortcut = computed(() => formatShortcut('S'))

const selectedApi = computed<ApiSpec | null>(() => {
  const apis = workspace.activeApis
  if (apis.length === 0) return null
  const key = workbench.selectedMockApiKey
  if (key) {
    const matched = apis.find((api) => computeApiKey(api) === key)
    if (matched) return matched
  }
  return apis[0]
})

watch(
  () => [workspace.activeWorkspaceId, workspace.activeApis.length] as const,
  () => {
    const apis = workspace.activeApis
    if (apis.length === 0) {
      if (workbench.selectedMockApiKey !== null) {
        workbench.selectMockApiKey(null)
      }
      return
    }
    const current = workbench.selectedMockApiKey
    if (!current || !apis.some((api) => computeApiKey(api) === current)) {
      workbench.selectMockApiKey(computeApiKey(apis[0]))
    }
  },
  { immediate: true },
)

const availableApiKeys = computed<string[]>(() =>
  workspace.activeApis.map((api) => computeApiKey(api)),
)

const availableBankOps = computed<string[]>(() =>
  (workspace.draftProject?.bank.operations ?? []).map((op) => op.key),
)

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

async function handleToggleMock(): Promise<void> {
  if (!workspace.activeWorkspaceId || busyMock.value) return
  busyMock.value = true
  try {
    if (isMockRunning.value) {
      await workspace.stopMock()
    } else {
      await workspace.startMock()
    }
    if (workspace.lastError && !workspace.portConflict) {
      showToast('danger', formatHostError(workspace.lastError, workbench.locale))
    }
  } finally {
    busyMock.value = false
  }
}

function togglePortPopover(): void {
  if (!workspace.activeWorkspaceId) return
  const next = !portPopoverOpen.value
  if (next) {
    portInput.value = String(workspace.effectivePort)
    portError.value = ''
  }
  portPopoverOpen.value = next
}

async function handleSavePortOverride(): Promise<void> {
  portError.value = ''
  const parsed = Number(portInput.value.trim())
  if (!isValidMockPort(parsed)) {
    portError.value = t('mock.portInvalid')
    return
  }
  const updated = await workspace.setPortOverride(parsed)
  if (!updated) {
    portError.value = workspace.lastError
      ? formatHostError(workspace.lastError, workbench.locale)
      : t('mock.portSaveFailed')
    return
  }
  portPopoverOpen.value = false
  if (isMockRunning.value) {
    await workspace.startMock(undefined, parsed)
  }
}

async function handleResetPortOverride(): Promise<void> {
  portError.value = ''
  const updated = await workspace.setPortOverride(null)
  if (!updated) {
    portError.value = workspace.lastError
      ? formatHostError(workspace.lastError, workbench.locale)
      : t('mock.portSaveFailed')
    return
  }
  portPopoverOpen.value = false
  if (isMockRunning.value) {
    await workspace.startMock(undefined, null)
  }
}

async function handleCopyLocalUrl(): Promise<void> {
  try {
    await navigator.clipboard.writeText(localMockBaseUrl.value)
    copiedUrl.value = true
    showToast('success', t('mockService.urlCopied'))
    if (copyTimer) clearTimeout(copyTimer)
    copyTimer = setTimeout(() => {
      copiedUrl.value = false
      copyTimer = null
    }, 1800)
  } catch (err: unknown) {
    showToast('danger', formatHostError(err, workbench.locale))
  }
}

async function handleSaveMockWorkspace(): Promise<void> {
  if (!workspace.activeWorkspaceId) return
  const saved = await workspace.saveWorkspace()
  if (saved) {
    showToast('success', t('api.savedWorkspace'))
  } else if (workspace.lastError) {
    showToast('danger', formatHostError(workspace.lastError, workbench.locale))
  }
}

function updateSelectedApi(mutator: (draft: ApiSpec) => void): void {
  const current = selectedApi.value
  if (!current || !workspace.activeWorkspaceId) return
  const oldKey = computeApiKey(current)
  const next = cloneValue(current)
  mutator(next)
  const saved = workspace.upsertApi(next, oldKey)
  if (saved) {
    workbench.selectMockApiKey(computeApiKey(saved))
  }
}

function handleReplaceApi(nextApi: ApiSpec): void {
  const current = selectedApi.value
  if (!current || !workspace.activeWorkspaceId) return
  const oldKey = computeApiKey(current)
  const saved = workspace.upsertApi(nextApi, oldKey)
  if (saved) {
    workbench.selectMockApiKey(computeApiKey(saved))
  }
}

function handleUpdatePreSteps(steps: ScenarioStepSpec[]): void {
  updateSelectedApi((draft) => {
    draft.pre_steps = steps
  })
}

function handleUpdatePostSteps(steps: ScenarioStepSpec[]): void {
  updateSelectedApi((draft) => {
    draft.post_steps = steps
  })
}

function handleDebugInApiCaller(api: ApiSpec, stub?: ExampleStub | null): void {
  openMockRouteInApiCaller(api, stub)
}

function handleQuickCreateRoute(protocol: ProtocolKind): void {
  if (!workspace.activeWorkspaceId) return
  const spec = createDefaultApiSpec(protocol)
  const existingKeys = new Set(workspace.activeApis.map((item) => computeApiKey(item)))
  if (existingKeys.has(computeApiKey(spec))) {
    const basePath = spec.path
    const baseGrpcMethod = spec.grpc?.method_name ?? 'UnaryCall'
    for (let i = 2; i <= 999; i += 1) {
      if (protocol === 'grpc' && spec.grpc) {
        const nextMethod = `${baseGrpcMethod}${i}`
        spec.grpc.method_name = nextMethod
        spec.path = `/${spec.grpc.service}/${nextMethod}`
      } else {
        spec.path = `${basePath}-${i}`
      }
      if (!existingKeys.has(computeApiKey(spec))) {
        spec.name = `${spec.name} ${i}`
        break
      }
    }
  }
  const inserted = workspace.upsertApi(spec)
  if (inserted) {
    workbench.selectMockApiKey(computeApiKey(inserted))
  }
}

function handleDocumentClick(event: MouseEvent): void {
  const target = event.target as Node | null
  if (portPopoverOpen.value && portDropdownRef.value && target && !portDropdownRef.value.contains(target)) {
    portPopoverOpen.value = false
  }
}

function handleKeyDown(event: KeyboardEvent): void {
  if (workbench.activeModule !== 'mock_service' || !workspace.activeWorkspaceId) return
  if (workbench.hasOpenModal || Boolean(workspace.portConflict)) return
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
    event.preventDefault()
    void handleSaveMockWorkspace()
  }
}

onMounted(() => {
  document.addEventListener('mousedown', handleDocumentClick)
  window.addEventListener('keydown', handleKeyDown)
})

onBeforeUnmount(() => {
  if (toastTimer) clearTimeout(toastTimer)
  if (copyTimer) clearTimeout(copyTimer)
  document.removeEventListener('mousedown', handleDocumentClick)
  window.removeEventListener('keydown', handleKeyDown)
})
</script>

<template>
  <section class="mock-service-workbench" data-testid="mock-service-workbench">
    <!-- Top Mock Service Control Bar -->
    <header class="mock-service-header">
      <div class="service-header-main">
        <div class="service-status-group">
          <div class="service-title-pill">
            <Server :size="14" />
            <span>{{ t('workbench.moduleMockService') }}</span>
          </div>

          <span
            class="service-state-badge"
            :class="isMockRunning ? 'is-running' : 'is-stopped'"
          >
            <span class="sm-status-dot" :class="{ 'sm-status-dot--running': isMockRunning }" />
            <span>{{ isMockRunning ? t('topbar.running') : t('topbar.stopped') }}</span>
          </span>

          <button
            type="button"
            class="sm-btn sm-btn--sm"
            :class="isMockRunning ? '' : 'sm-btn--primary'"
            :disabled="!workspace.activeWorkspaceId || busyMock"
            data-testid="mock-service-toggle-btn"
            @click="handleToggleMock"
          >
            <Square v-if="isMockRunning" :size="11" />
            <Play v-else :size="11" />
            <span>{{ isMockRunning ? t('mock.stop') : t('mock.start') }}</span>
          </button>

          <div ref="portDropdownRef" class="port-anchor">
            <button
              type="button"
              class="sm-btn sm-btn--sm sm-mono"
              :title="t('mock.portOverrideTitle')"
              @click="togglePortPopover"
            >
              :{{ displayPort }}
            </button>

            <div v-if="portPopoverOpen" class="port-popover">
              <div class="popover-title">{{ t('mock.portOverrideTitle') }}</div>
              <p class="popover-hint">{{ t('mock.portOverrideHint') }}</p>
              <div class="port-edit-row">
                <input
                  v-model="portInput"
                  type="number"
                  min="0"
                  max="65535"
                  class="sm-input sm-mono port-edit-input"
                  @keydown.enter.prevent="handleSavePortOverride"
                />
                <button
                  type="button"
                  class="sm-btn sm-btn--primary sm-btn--sm"
                  @click="handleSavePortOverride"
                >
                  {{ t('mock.portOverrideSave') }}
                </button>
              </div>
              <div v-if="portError" class="popover-error">{{ portError }}</div>
              <button
                type="button"
                class="sm-btn sm-btn--ghost sm-btn--sm"
                @click="handleResetPortOverride"
              >
                {{ t('mock.portOverrideReset') }}
              </button>
            </div>
          </div>

          <div class="local-url-chip">
            <span class="sm-mono local-url-text">{{ localMockBaseUrl }}</span>
            <button
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
              :title="t('mockService.copyLocalUrl')"
              @click="handleCopyLocalUrl"
            >
              <Check v-if="copiedUrl" :size="12" />
              <Copy v-else :size="12" />
            </button>
          </div>

          <span class="sm-pill-badge sm-mono">
            {{ t('mockService.requestCountLabel', { n: requestCount }) }}
          </span>
        </div>

        <div class="service-header-actions">
          <button
            type="button"
            class="sm-btn sm-btn--sm sm-btn--ghost"
            @click="showGlobalProxy = !showGlobalProxy"
          >
            <Sliders :size="13" />
            <span>{{ t('mock.upstreamProxyTitle') }}</span>
            <span
              class="sm-pill-badge"
              :class="upstreamProxy.enabled ? 'sm-pill-badge--success' : ''"
            >
              {{ upstreamProxy.enabled ? 'ON' : 'OFF' }}
            </span>
          </button>

          <button
            type="button"
            class="sm-btn sm-btn--sm sm-btn--ghost"
            @click="workbench.toggleTrafficDrawer(true)"
          >
            <Activity :size="13" />
            <span>{{ t('nav.traffic') }}</span>
          </button>

          <button
            type="button"
            class="sm-btn sm-btn--sm"
            :class="{ 'sm-btn--primary': workspace.apisDirty }"
            :disabled="workspace.saving"
            :title="`${t('mockService.saveConfig')} (${saveShortcut})`"
            data-testid="mock-service-save-btn"
            @click="handleSaveMockWorkspace"
          >
            <Save :size="13" />
            <span>
              {{ workspace.saving ? t('api.saving') : t('mockService.saveConfig') }}
            </span>
            <span v-if="workspace.apisDirty" class="dirty-dot" />
          </button>
        </div>
      </div>

      <!-- Collapsible Global Upstream Proxy Strip -->
      <div v-if="showGlobalProxy" class="proxy-bar">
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

        <label class="proxy-env-pair">
          <span class="meta-label">{{ t('mock.upstreamProxyTargetEnv') }}</span>
          <SmSelect
            class="meta-select"
            :model-value="upstreamProxy.target_env_slug"
            :options="upstreamEnvOptions"
            :disabled="!upstreamProxy.enabled"
            :placeholder="t('mock.upstreamProxyNoEnv')"
            :menu-min-width="200"
            @change="updateUpstreamProxy({ target_env_slug: $event })"
          />
        </label>

        <span class="proxy-hint">{{ t('mock.upstreamProxySaveHint') }}</span>
      </div>
    </header>

    <!-- Empty State when Workspace has Zero Mock Routes -->
    <div v-if="!selectedApi" class="mock-empty-pane sm-scroll" data-testid="mock-service-empty">
      <div class="mock-empty-card">
        <Server :size="26" class="empty-icon" />
        <h2 class="empty-title">{{ t('mockService.emptyTitle') }}</h2>
        <p class="empty-desc">{{ t('mockService.emptyDesc') }}</p>

        <div class="protocol-quick-grid">
          <button
            v-for="item in quickCreateProtocols"
            :key="item.protocol"
            type="button"
            class="protocol-quick-btn"
            @click="handleQuickCreateRoute(item.protocol)"
          >
            <span class="sm-proto-badge" :class="item.badgeClass">
              {{ item.badgeLabel }}
            </span>
            <span class="protocol-quick-label">
              <Plus :size="12" />
              <span>{{ t(item.labelKey) }}</span>
            </span>
          </button>
        </div>

        <button
          type="button"
          class="sm-btn"
          @click="workbench.setImportExportModalOpen(true)"
        >
          <ArrowLeftRight :size="14" />
          <span>{{ t('topbar.importExport') }}</span>
        </button>
      </div>
    </div>

    <!-- Selected Mock Route Metadata + Rules Editor -->
    <div v-else class="mock-route-body">
      <div class="route-meta-strip">
        <span
          class="sm-proto-badge"
          :class="`sm-proto-badge--${protocolDisplayBadge(selectedApi.protocol, selectedApi.method).tone}`"
        >
          {{ protocolDisplayBadge(selectedApi.protocol, selectedApi.method).label }}
        </span>

        <SmSelect
          v-if="selectedApi.protocol === 'http' || selectedApi.protocol === 'sse'"
          class="meta-select sm-mono"
          :model-value="selectedApi.method.toUpperCase()"
          :options="methodOptions"
          :menu-min-width="108"
          @change="
            updateSelectedApi((d) => {
              d.method = $event.toUpperCase()
            })
          "
        />

        <input
          type="text"
          class="sm-input meta-name-input"
          :value="selectedApi.name"
          :placeholder="t('api.apiNamePlaceholder')"
          @input="
            updateSelectedApi((d) => {
              d.name = ($event.target as HTMLInputElement).value
            })
          "
        />

        <div class="meta-pair">
          <span class="meta-label">{{ t('api.pathSyncLabel') }}</span>
          <input
            type="text"
            class="sm-input sm-mono meta-path-input"
            :value="selectedApi.path"
            @input="
              updateSelectedApi((d) => {
                d.path = ($event.target as HTMLInputElement).value
              })
            "
          />
        </div>

        <div class="meta-pair">
          <span class="meta-label">{{ t('mock.apiMatchTypeLabel') }}</span>
          <SmSelect
            class="meta-select"
            :model-value="selectedApi.match_type"
            :options="matchTypeOptions"
            @change="
              updateSelectedApi((d) => {
                d.match_type = $event as MatchType
              })
            "
          />
        </div>

        <div class="meta-pair">
          <span class="meta-label">{{ t('mockService.priorityLabel') }}</span>
          <input
            type="number"
            class="sm-input sm-mono meta-priority-input"
            :value="selectedApi.priority"
            @input="
              updateSelectedApi((d) => {
                const parsed = Number(($event.target as HTMLInputElement).value)
                d.priority = Number.isFinite(parsed) ? Math.round(parsed) : 0
              })
            "
          />
        </div>

        <button
          type="button"
          class="sm-btn sm-btn--ghost sm-btn--sm"
          @click="showRouteSteps = !showRouteSteps"
        >
          <ChevronDown v-if="showRouteSteps" :size="13" />
          <ChevronRight v-else :size="13" />
          <span>{{ t('api.tabSteps') }}</span>
          <span
            v-if="selectedApi.pre_steps.length + selectedApi.post_steps.length > 0"
            class="sm-pill-badge sm-mono"
          >
            {{ selectedApi.pre_steps.length + selectedApi.post_steps.length }}
          </span>
        </button>

        <button
          type="button"
          class="sm-btn sm-btn--primary sm-btn--sm"
          data-testid="mock-debug-in-caller-btn"
          @click="handleDebugInApiCaller(selectedApi)"
        >
          <Send :size="12" />
          <span>{{ t('mockService.debugInApiCaller') }}</span>
        </button>

        <div v-if="actionToast" class="meta-toast" :class="`meta-toast--${actionToast.tone}`">
          {{ actionToast.text }}
        </div>
      </div>

      <div class="route-editor-scroll sm-scroll">
        <div v-if="showRouteSteps" class="route-steps-card">
          <StepPipelineEditor
            :model-value="selectedApi.pre_steps"
            :title="t('api.preStepsTitle')"
            :available-api-keys="availableApiKeys"
            :available-bank-ops="availableBankOps"
            @update:model-value="handleUpdatePreSteps"
          />
          <StepPipelineEditor
            :model-value="selectedApi.post_steps"
            :title="t('api.postStepsTitle')"
            :available-api-keys="availableApiKeys"
            :available-bank-ops="availableBankOps"
            @update:model-value="handleUpdatePostSteps"
          />
        </div>

        <MockRulesEditor
          :api="selectedApi"
          :workspace-id="workspace.activeWorkspaceId"
          :theme="workbench.theme"
          :show-global-proxy="false"
          :preferred-stub-name="workbench.selectedMockStubName"
          @update:api="handleReplaceApi"
          @debug-stub="(stub) => selectedApi && handleDebugInApiCaller(selectedApi, stub)"
        />
      </div>
    </div>
  </section>
</template>

<style scoped>
.mock-service-workbench {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  background: var(--sm-wb-bg);
  overflow: hidden;
}

.mock-service-header {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  flex-shrink: 0;
}

.service-header-main {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.service-status-group,
.service-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.service-title-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 700;
  color: var(--sm-wb-text);
}

.service-state-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: var(--sm-wb-radius-pill);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-bg);
  color: var(--sm-wb-text-secondary);
  font-size: 11px;
  font-weight: 600;
}

.service-state-badge.is-running {
  background: var(--sm-wb-success-soft);
  border-color: var(--sm-wb-success-border);
  color: var(--sm-wb-success);
}

.port-anchor {
  position: relative;
}

.port-popover {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: var(--sm-wb-z-popover);
  width: 240px;
  padding: 10px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-elevated);
  box-shadow: var(--sm-wb-shadow-popover);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.popover-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.popover-hint {
  margin: 0;
  font-size: 11px;
  color: var(--sm-wb-text-muted);
}

.port-edit-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.port-edit-input {
  flex: 1 1 auto;
  height: 28px;
}

.popover-error {
  font-size: 11px;
  color: var(--sm-wb-danger);
}

.local-url-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 4px 0 8px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-bg);
}

.local-url-text {
  font-size: 11.5px;
  color: var(--sm-wb-text-regular);
}

.dirty-dot {
  width: 6px;
  height: 6px;
  border-radius: var(--sm-wb-radius-pill);
  background: var(--sm-wb-warning);
}

.proxy-bar {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
  padding: 8px 10px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
}

.proxy-env-pair {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.proxy-hint {
  font-size: 11px;
  color: var(--sm-wb-text-muted);
}

.mock-empty-pane {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 28px;
  overflow: auto;
}

.mock-empty-card {
  width: min(560px, 100%);
  padding: 26px;
  border-radius: var(--sm-wb-radius-lg);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 14px;
}

.empty-icon {
  color: var(--sm-wb-accent);
}

.empty-title {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  color: var(--sm-wb-text);
}

.empty-desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--sm-wb-text-secondary);
}

.protocol-quick-grid {
  width: 100%;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 8px;
}

.protocol-quick-btn {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  padding: 10px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-bg);
  color: var(--sm-wb-text);
  transition: border-color var(--sm-wb-ease), background var(--sm-wb-ease);
}

.protocol-quick-btn:hover {
  border-color: var(--sm-wb-accent);
  background: var(--sm-wb-hover);
}

.protocol-quick-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  font-weight: 600;
}

.mock-route-body {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.route-meta-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  flex-shrink: 0;
  flex-wrap: wrap;
}

.meta-name-input {
  width: 180px;
  height: 26px;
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
  height: 26px;
  padding: 0 8px;
  font-size: 11.5px;
}

.meta-select {
  height: 26px;
  padding: 0 6px;
  font-size: 11.5px;
}

.meta-priority-input {
  width: 64px;
  height: 26px;
  padding: 0 6px;
  font-size: 11.5px;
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

.route-editor-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.route-steps-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 10px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
}
</style>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  AlertTriangle,
  Check,
  FolderOpen,
  Loader2,
  Server,
  Sparkles,
  X,
} from 'lucide-vue-next'
import { hostClient } from '../../services/hostClient.ts'
import type { TabDebugState } from '../../stores/debug.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type { ApiSpec, MatchType } from '../../types/host.ts'
import {
  allowedMethodsForProtocol,
  cloneValue,
  computeApiKey,
  defaultMethodForProtocol,
  normalizeMethodForProtocol,
  protocolDisplayBadge,
} from '../../utils/apiDraft.ts'
import { formatHostError } from '../../utils/hostError.ts'
import {
  buildNewMockApiForResponseSave,
  buildStubFromResponseSave,
  buildUniqueStubName,
  extractResponseSnapshot,
  findMatchingMockRoute,
  validateMockRoutePath,
  type ResponseSaveSnapshot,
} from '../../utils/mockBridge.ts'
import { defaultPathForProtocol, extractUrlPath } from '../../utils/requestDraft.ts'
import { httpMethodTone, type SmSelectOption } from '../../utils/selectMenu.ts'
import SmSelect from '../common/SmSelect.vue'
import VarTextArea from '../common/VarTextArea.vue'

type TargetMode = 'append' | 'create'
type PayloadMode = 'raw' | 'templatized'

const MATCH_TYPES: MatchType[] = ['exact', 'template', 'contains', 'regex']

const props = defineProps<{
  open: boolean
  tabId: string
  state: TabDebugState
  requestName?: string
}>()

const emit = defineEmits<{
  (event: 'close'): void
  (event: 'saved', payload: { apiKey: string; stubName: string; mockRunning: boolean }): void
}>()

const { t } = useI18n()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()

const targetMode = ref<TargetMode>('create')
const selectedAppendKey = ref('')
const createRouteName = ref('')
const createMethod = ref('GET')
const createPath = ref('')
const createMatchType = ref<MatchType>('exact')
const createDirectory = ref('')

const payloadMode = ref<PayloadMode>('raw')
const rawBodyDraft = ref('')
const templatizedBodyDraft = ref('')
const templatizeLoading = ref(false)
const templatizeError = ref('')

const stubName = ref('')
const stubNameManuallyEdited = ref(false)
const setAsDefault = ref(false)
const saving = ref(false)
const saveError = ref('')

let templatizeSeq = 0
let saveSeq = 0

const hasWorkspace = computed<boolean>(
  () => Boolean(workspace.activeWorkspaceId && workspace.draftProject),
)

const snapshot = computed<ResponseSaveSnapshot>(() => extractResponseSnapshot(props.state))

const sameProtocolRoutes = computed<ApiSpec[]>(() =>
  workspace.activeApis.filter((api) => api.protocol === props.state.protocol),
)

const appendRouteOptions = computed<SmSelectOption[]>(() =>
  sameProtocolRoutes.value.map((route) => ({
    value: computeApiKey(route),
    label: `${route.method} ${route.path} — ${route.name || route.path} (${route.examples.length})`,
  })),
)

const directorySelectOptions = computed<SmSelectOption[]>(() => [
  { value: '', label: t('workbench.rootDirectory') },
  ...directoryOptions.value.map((dir) => ({ value: dir, label: dir })),
])

const methodOptions = computed<SmSelectOption[]>(() =>
  allowedMethodsForProtocol(props.state.protocol).map((m) => ({
    value: m,
    label: m,
    tone: httpMethodTone(m),
  })),
)

const matchTypeOptions = computed<SmSelectOption[]>(() =>
  MATCH_TYPES.map((mt) => ({ value: mt, label: mt })),
)

const selectedAppendApi = computed<ApiSpec | null>(
  () =>
    sameProtocolRoutes.value.find((api) => computeApiKey(api) === selectedAppendKey.value) ??
    null,
)

const directoryOptions = computed<string[]>(() => {
  const dirs = new Set<string>()
  for (const dir of workspace.draftProject?.directories ?? []) {
    if (dir.trim()) dirs.add(dir.trim())
  }
  return Array.from(dirs).sort()
})

const pathValidation = computed(() => validateMockRoutePath(createPath.value))

const conflictingCreateRoute = computed<ApiSpec | null>(() => {
  if (targetMode.value !== 'create' || !pathValidation.value.valid) return null
  return findMatchingMockRoute(
    workspace.activeApis,
    props.state.protocol,
    createMethod.value,
    pathValidation.value.normalized,
  )
})

const headerCount = computed<number>(() => Object.keys(snapshot.value.headers).length)

const streamSummaryText = computed<string>(() => {
  if (props.state.protocol === 'sse' && snapshot.value.sseEvents) {
    return t('saveToMock.sseSummary', { n: snapshot.value.sseEvents.length })
  }
  if (props.state.protocol === 'websocket' && snapshot.value.wsRules) {
    const count =
      snapshot.value.wsRules.on_connect.length +
      snapshot.value.wsRules.on_message.reduce((acc, r) => acc + r.replies.length, 0)
    return t('saveToMock.wsSummary', { n: count })
  }
  return ''
})

function suggestStubName(): string {
  const prefix = payloadMode.value === 'templatized' ? 'Templatized' : 'Recorded'
  const base = `${prefix} ${snapshot.value.statusCode}`
  const existingNames =
    targetMode.value === 'append' && selectedAppendApi.value
      ? selectedAppendApi.value.examples.map((ex) => ex.name)
      : []
  return buildUniqueStubName(base, existingNames)
}

function hydrateModalFromProps(): void {
  templatizeSeq += 1
  saveSeq += 1
  templatizeLoading.value = false
  templatizeError.value = ''
  saveError.value = ''
  saving.value = false
  stubNameManuallyEdited.value = false

  const snap = snapshot.value
  const proto = props.state.protocol
  const normalizedMethod = (
    props.state.method || defaultMethodForProtocol(proto)
  ).toUpperCase()
  const extractedPath = extractUrlPath(props.state.url) ?? ''
  const matched = extractedPath
    ? findMatchingMockRoute(workspace.activeApis, proto, normalizedMethod, extractedPath)
    : null

  createMethod.value = normalizeMethodForProtocol(proto, normalizedMethod)
  createPath.value = extractedPath || defaultPathForProtocol(proto)
  createRouteName.value =
    props.requestName?.trim() || extractedPath || defaultPathForProtocol(proto)
  createMatchType.value = 'exact'
  createDirectory.value = ''

  if (matched) {
    targetMode.value = 'append'
    selectedAppendKey.value = computeApiKey(matched)
    setAsDefault.value = matched.examples.length === 0
  } else {
    targetMode.value = 'create'
    selectedAppendKey.value = sameProtocolRoutes.value[0]
      ? computeApiKey(sameProtocolRoutes.value[0])
      : ''
    setAsDefault.value = true
  }

  payloadMode.value = 'raw'
  rawBodyDraft.value = snap.rawBody
  templatizedBodyDraft.value = ''
  stubName.value = suggestStubName()
}

watch(
  () => [props.open, props.tabId] as const,
  ([isOpen]) => {
    if (isOpen) {
      hydrateModalFromProps()
    }
  },
  { immediate: true },
)

watch(
  () => [targetMode.value, selectedAppendKey.value, payloadMode.value] as const,
  () => {
    if (!props.open) return
    if (!stubNameManuallyEdited.value) {
      stubName.value = suggestStubName()
    }
    if (targetMode.value === 'create') {
      setAsDefault.value = true
    } else if (selectedAppendApi.value && selectedAppendApi.value.examples.length === 0) {
      setAsDefault.value = true
    }
  },
)

watch(targetMode, (mode) => {
  if (mode === 'append' && !selectedAppendKey.value && sameProtocolRoutes.value[0]) {
    selectedAppendKey.value = computeApiKey(sameProtocolRoutes.value[0])
  }
})

async function handleSelectPayloadMode(nextMode: PayloadMode): Promise<void> {
  if (nextMode === 'raw') {
    payloadMode.value = 'raw'
    templatizeError.value = ''
    return
  }
  if (!snapshot.value.canTemplatize || snapshot.value.parsedJson === null) {
    return
  }
  payloadMode.value = 'templatized'
  templatizeError.value = ''
  if (templatizedBodyDraft.value.trim().length > 0) {
    return
  }

  const seq = ++templatizeSeq
  templatizeLoading.value = true
  try {
    const res = await hostClient.matcherTemplatize({ input: snapshot.value.parsedJson })
    if (seq !== templatizeSeq || !props.open) return
    templatizedBodyDraft.value = JSON.stringify(res, null, 2)
  } catch (err: unknown) {
    if (seq !== templatizeSeq || !props.open) return
    templatizeError.value = formatHostError(err, workbench.locale)
  } finally {
    if (seq === templatizeSeq) {
      templatizeLoading.value = false
    }
  }
}

function handleSwitchToConflictRoute(): void {
  if (!conflictingCreateRoute.value) return
  selectedAppendKey.value = computeApiKey(conflictingCreateRoute.value)
  targetMode.value = 'append'
}

function handleOpenCreateWorkspace(): void {
  emit('close')
  workbench.setCreateWorkspaceModalOpen(true)
}

const canSubmit = computed<boolean>(() => {
  if (!hasWorkspace.value || saving.value) return false
  if (payloadMode.value === 'templatized' && templatizeLoading.value) return false
  if (targetMode.value === 'append') {
    return Boolean(selectedAppendApi.value)
  }
  return pathValidation.value.valid && !conflictingCreateRoute.value
})

async function handleSubmit(): Promise<void> {
  if (!canSubmit.value) return
  saveError.value = ''

  const snap = snapshot.value
  const overrideBody =
    snap.protocol === 'sse' || snap.protocol === 'websocket'
      ? undefined
      : payloadMode.value === 'templatized'
        ? templatizedBodyDraft.value || snap.rawBody
        : rawBodyDraft.value

  const seq = ++saveSeq
  saving.value = true

  let rollbackApi: ApiSpec | null = null
  let savedApiKey = ''
  let savedStubName = ''

  try {
    if (targetMode.value === 'append' && selectedAppendApi.value) {
      const targetApi = selectedAppendApi.value
      rollbackApi = cloneValue(targetApi)
      const existingNames = targetApi.examples.map((ex) => ex.name)
      const uniqueName = buildUniqueStubName(
        stubName.value || suggestStubName(),
        existingNames,
      )
      const stub = buildStubFromResponseSave({
        protocol: snap.protocol,
        name: uniqueName,
        existingCount: targetApi.examples.length,
        isDefault: setAsDefault.value || targetApi.examples.length === 0,
        snapshot: snap,
        overrideBody,
        templatized: payloadMode.value === 'templatized',
      })

      const nextApi = cloneValue(targetApi)
      if (stub.is_default) {
        for (const item of nextApi.examples) {
          item.is_default = false
        }
      }
      nextApi.examples.push(stub)

      const oldKey = computeApiKey(targetApi)
      const updated = workspace.upsertApi(nextApi, oldKey)
      if (!updated) {
        saveError.value = t('saveToMock.saveFailedFallback')
        return
      }
      savedApiKey = computeApiKey(updated)
      savedStubName = stub.name
    } else {
      const uniqueName = buildUniqueStubName(stubName.value || `Default ${snap.statusCode}`, [])
      const stub = buildStubFromResponseSave({
        protocol: snap.protocol,
        name: uniqueName,
        existingCount: 0,
        isDefault: true,
        snapshot: snap,
        overrideBody,
        templatized: payloadMode.value === 'templatized',
      })
      const newApi = buildNewMockApiForResponseSave({
        protocol: snap.protocol,
        name: createRouteName.value,
        method: createMethod.value,
        path: pathValidation.value.normalized,
        matchType: createMatchType.value,
        directoryPath: createDirectory.value,
        stub,
        grpcService: props.state.grpcService,
        grpcMethod: props.state.grpcMethod,
      })

      const created = workspace.upsertApi(newApi)
      if (!created) {
        saveError.value = t('saveToMock.saveFailedFallback')
        return
      }
      savedApiKey = computeApiKey(created)
      savedStubName = stub.name
    }

    const savedSnap = await workspace.saveWorkspace()
    if (!savedSnap) {
      // Roll back the tentative draft mutation so retries never duplicate stubs.
      if (rollbackApi) {
        workspace.upsertApi(rollbackApi, savedApiKey)
      } else if (savedApiKey) {
        workspace.deleteApi(savedApiKey)
      }
      if (seq !== saveSeq) return
      saveError.value = workspace.lastError
        ? formatHostError(workspace.lastError, workbench.locale)
        : t('saveToMock.saveFailedFallback')
      return
    }

    if (seq !== saveSeq) return
    emit('saved', {
      apiKey: savedApiKey,
      stubName: savedStubName,
      mockRunning: Boolean(workspace.activeMockStatus?.running),
    })
    emit('close')
  } finally {
    if (seq === saveSeq) {
      saving.value = false
    }
  }
}

function handleKeyDown(event: KeyboardEvent): void {
  if (props.open && event.key === 'Escape' && !saving.value) {
    emit('close')
  }
}

onMounted(() => {
  document.addEventListener('keydown', handleKeyDown)
})

onBeforeUnmount(() => {
  document.removeEventListener('keydown', handleKeyDown)
})
</script>

<template>
  <Teleport to="body">
    <Transition name="sm-modal">
      <div
        v-if="open"
      class="sm-modal-backdrop"
      role="dialog"
      aria-modal="true"
      :aria-label="t('saveToMock.title')"
      @mousedown.self="!saving && emit('close')"
    >
      <div class="sm-modal-card save-mock-card" data-testid="save-to-mock-modal">
        <div class="sm-modal-header">
          <h2 class="sm-modal-title">
            <Server :size="16" class="title-icon" />
            <span>{{ t('saveToMock.title') }}</span>
            <span
              class="sm-proto-badge sm-proto-badge--sm"
              :class="`sm-proto-badge--${protocolDisplayBadge(state.protocol, state.method).tone}`"
            >
              {{ protocolDisplayBadge(state.protocol, state.method).label }}
            </span>
          </h2>
          <button
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
            :disabled="saving"
            :aria-label="t('modals.cancel')"
            @click="emit('close')"
          >
            <X :size="15" />
          </button>
        </div>

        <div class="sm-modal-body save-mock-body sm-scroll">
          <!-- No active workspace guard -->
          <div v-if="!hasWorkspace" class="sm-alert sm-alert--warning workspace-guard">
            <AlertTriangle :size="15" class="alert-icon" />
            <div class="guard-copy">
              <div class="guard-title">{{ t('saveToMock.noWorkspaceTitle') }}</div>
              <div class="guard-desc">{{ t('saveToMock.noWorkspaceDesc') }}</div>
            </div>
            <button
              type="button"
              class="sm-btn sm-btn--primary sm-btn--sm"
              @click="handleOpenCreateWorkspace"
            >
              <FolderOpen :size="13" />
              <span>{{ t('saveToMock.openOrCreateWorkspace') }}</span>
            </button>
          </div>

          <template v-else>
            <!-- Save Error Banner -->
            <div v-if="saveError" class="sm-alert sm-alert--danger" role="alert">
              <AlertTriangle :size="14" class="alert-icon" />
              <span>{{ saveError }}</span>
            </div>

            <!-- Snapshot Summary -->
            <div class="snapshot-strip">
              <span class="sm-pill-badge sm-pill-badge--accent sm-mono">
                {{ snapshot.statusCode }}
              </span>
              <span class="snapshot-meta sm-mono">
                {{ t('saveToMock.headersCaptured', { n: headerCount }) }}
              </span>
              <span v-if="!snapshot.hasResponse" class="snapshot-hint">
                {{ t('saveToMock.noResponseDraftHint') }}
              </span>
              <span v-else-if="streamSummaryText" class="snapshot-meta">
                {{ streamSummaryText }}
              </span>
            </div>

            <!-- Target Route Mode Selector -->
            <div class="mode-switch-group">
              <span class="sm-field-label">{{ t('saveToMock.targetModeLabel') }}</span>
              <div class="mode-pills">
                <button
                  type="button"
                  class="mode-pill"
                  :class="{ 'is-active': targetMode === 'append' }"
                  :disabled="sameProtocolRoutes.length === 0"
                  @click="targetMode = 'append'"
                >
                  {{ t('saveToMock.modeAppend') }}
                </button>
                <button
                  type="button"
                  class="mode-pill"
                  :class="{ 'is-active': targetMode === 'create' }"
                  @click="targetMode = 'create'"
                >
                  {{ t('saveToMock.modeCreate') }}
                </button>
              </div>
            </div>

            <!-- Append to Existing Mock Route -->
            <div v-if="targetMode === 'append'" class="route-box">
              <label class="sm-field">
                <span class="sm-field-label">{{ t('saveToMock.selectRouteLabel') }}</span>
                <SmSelect
                  v-model="selectedAppendKey"
                  class="sm-mono"
                  :options="appendRouteOptions"
                  :menu-min-width="260"
                />
              </label>
            </div>

            <!-- Create New Mock Route -->
            <div v-else class="route-box">
              <div class="form-row-2">
                <label class="sm-field">
                  <span class="sm-field-label">{{ t('saveToMock.routeNameLabel') }}</span>
                  <input
                    v-model="createRouteName"
                    type="text"
                    class="sm-input"
                    :placeholder="t('api.apiNamePlaceholder')"
                  />
                </label>

                <label class="sm-field">
                  <span class="sm-field-label">{{ t('saveToMock.directoryLabel') }}</span>
                  <SmSelect
                    v-model="createDirectory"
                    :options="directorySelectOptions"
                  />
                </label>
              </div>

              <div class="form-row-3">
                <label v-if="state.protocol === 'http' || state.protocol === 'sse'" class="sm-field">
                  <span class="sm-field-label">{{ t('saveToMock.methodLabel') }}</span>
                  <SmSelect
                    v-model="createMethod"
                    class="sm-mono"
                    :options="methodOptions"
                    :menu-min-width="112"
                  />
                </label>

                <label class="sm-field path-field">
                  <span class="sm-field-label">{{ t('saveToMock.pathLabel') }}</span>
                  <input
                    v-model="createPath"
                    type="text"
                    class="sm-input sm-mono"
                    :class="{ 'input-invalid': !pathValidation.valid }"
                    :placeholder="defaultPathForProtocol(state.protocol)"
                  />
                </label>

                <label class="sm-field">
                  <span class="sm-field-label">{{ t('mock.apiMatchTypeLabel') }}</span>
                  <SmSelect
                    :model-value="createMatchType"
                    :options="matchTypeOptions"
                    @change="createMatchType = $event as MatchType"
                  />
                </label>
              </div>

              <div v-if="!pathValidation.valid" class="field-error" role="alert">
                {{
                  pathValidation.reason === 'empty'
                    ? t('saveToMock.pathEmptyError')
                    : t('saveToMock.pathInvalidError')
                }}
              </div>

              <div v-if="conflictingCreateRoute" class="sm-alert sm-alert--warning conflict-box">
                <AlertTriangle :size="14" class="alert-icon" />
                <span class="conflict-text">
                  {{
                    t('saveToMock.routeConflictHint', {
                      method: conflictingCreateRoute.method,
                      path: conflictingCreateRoute.path,
                    })
                  }}
                </span>
                <button
                  type="button"
                  class="sm-btn sm-btn--sm"
                  @click="handleSwitchToConflictRoute"
                >
                  {{ t('saveToMock.switchToAppend') }}
                </button>
              </div>
            </div>

            <!-- Stub Name & Default Flag -->
            <div class="stub-meta-row">
              <label class="sm-field stub-name-field">
                <span class="sm-field-label">{{ t('mock.stubNameLabel') }}</span>
                <input
                  v-model="stubName"
                  type="text"
                  class="sm-input"
                  :placeholder="t('saveToMock.stubNamePlaceholder')"
                  @input="stubNameManuallyEdited = true"
                />
              </label>

              <label v-if="targetMode === 'append'" class="default-checkbox">
                <input v-model="setAsDefault" type="checkbox" />
                <span>{{ t('saveToMock.setDefaultStubLabel') }}</span>
              </label>
            </div>

            <!-- Payload Transform Mode (HTTP / GraphQL / gRPC) -->
            <div v-if="state.protocol !== 'sse' && state.protocol !== 'websocket'" class="payload-box">
              <div class="payload-header">
                <span class="sm-field-label">{{ t('saveToMock.payloadModeLabel') }}</span>
                <div class="mode-pills">
                  <button
                    type="button"
                    class="mode-pill"
                    :class="{ 'is-active': payloadMode === 'raw' }"
                    @click="handleSelectPayloadMode('raw')"
                  >
                    {{ t('saveToMock.payloadRaw') }}
                  </button>
                  <button
                    type="button"
                    class="mode-pill"
                    :class="{ 'is-active': payloadMode === 'templatized' }"
                    :disabled="!snapshot.canTemplatize || templatizeLoading"
                    :title="
                      snapshot.canTemplatize
                        ? t('saveToMock.payloadTemplatized')
                        : t('saveToMock.templatizeDisabledHint')
                    "
                    @click="handleSelectPayloadMode('templatized')"
                  >
                    <Loader2 v-if="templatizeLoading" :size="12" class="sm-spin" />
                    <Sparkles v-else :size="12" />
                    <span>{{ t('saveToMock.payloadTemplatized') }}</span>
                  </button>
                </div>
              </div>

              <div v-if="!snapshot.canTemplatize" class="templatize-disabled-note">
                {{ t('saveToMock.templatizeDisabledHint') }}
              </div>

              <div v-if="templatizeError" class="field-error" role="alert">
                {{ templatizeError }}
              </div>

              <VarTextArea
                v-if="payloadMode === 'raw'"
                v-model="rawBodyDraft"
                :rows="8"
                textarea-class="sm-textarea sm-mono body-preview-textarea"
                mode="mock"
                scene="mock_body"
              />
              <VarTextArea
                v-else
                v-model="templatizedBodyDraft"
                :rows="8"
                textarea-class="sm-textarea sm-mono body-preview-textarea"
                :placeholder="templatizeLoading ? t('traffic.templatizing') : ''"
                mode="mock"
                scene="mock_body"
              />
            </div>

            <!-- Stream Rules Preview Note for SSE / WS -->
            <div v-else class="sm-alert sm-alert--info">
              <span>{{ streamSummaryText || t('saveToMock.streamNoDataNote') }}</span>
            </div>

            <div v-if="!workspace.activeMockStatus?.running" class="mock-stopped-hint">
              {{ t('saveToMock.mockNotRunningNote') }}
            </div>
          </template>
        </div>

        <div class="sm-modal-footer">
          <button type="button" class="sm-btn" :disabled="saving" @click="emit('close')">
            {{ t('modals.cancel') }}
          </button>
          <button
            v-if="hasWorkspace"
            type="button"
            class="sm-btn sm-btn--primary"
            :disabled="!canSubmit"
            @click="handleSubmit"
          >
            <Loader2 v-if="saving" :size="13" class="sm-spin" />
            <Check v-else :size="13" />
            <span>{{ saving ? t('saveToMock.savingBtn') : t('saveToMock.confirmSaveBtn') }}</span>
          </button>
        </div>
      </div>
    </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.save-mock-card {
  max-width: 680px;
}

.title-icon {
  color: var(--sm-wb-accent);
}

.save-mock-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-height: 76vh;
}

.alert-icon {
  flex-shrink: 0;
  margin-top: 2px;
}

.workspace-guard {
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.guard-copy {
  flex: 1 1 auto;
  min-width: 0;
}

.guard-title {
  font-size: 12.5px;
  font-weight: 600;
}

.guard-desc {
  margin-top: 2px;
  font-size: 11.5px;
  opacity: 0.9;
}

.snapshot-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px 10px;
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-sm);
  background: var(--sm-wb-panel-alt);
}

.snapshot-meta {
  font-size: 11.5px;
  color: var(--sm-wb-text-muted);
}

.snapshot-hint {
  font-size: 11.5px;
  color: var(--sm-wb-warning);
}

.mode-switch-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.mode-pills {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.mode-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  color: var(--sm-wb-text-muted);
  font-size: 12px;
  cursor: pointer;
}

.mode-pill.is-active {
  border-color: var(--sm-wb-accent);
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
  font-weight: 600;
}

.mode-pill:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.route-box {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-md);
  background: var(--sm-wb-panel-alt);
}

.form-row-2 {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr);
  gap: 10px;
}

.form-row-3 {
  display: flex;
  align-items: flex-end;
  gap: 10px;
  flex-wrap: wrap;
}

.path-field {
  flex: 1 1 220px;
}

.input-invalid {
  border-color: var(--sm-wb-danger);
}

.field-error {
  font-size: 11.5px;
  color: var(--sm-wb-danger);
}

.conflict-box {
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.conflict-text {
  flex: 1 1 auto;
  font-size: 12px;
}

.stub-meta-row {
  display: flex;
  align-items: flex-end;
  gap: 12px;
  flex-wrap: wrap;
}

.stub-name-field {
  flex: 1 1 260px;
}

.default-checkbox {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  font-size: 12px;
  color: var(--sm-wb-text);
  cursor: pointer;
}

.payload-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.payload-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.templatize-disabled-note {
  font-size: 11.5px;
  color: var(--sm-wb-text-muted);
}

.body-preview-textarea {
  min-height: 150px;
  font-size: 12px;
  line-height: 1.45;
}

.mock-stopped-hint {
  font-size: 11.5px;
  color: var(--sm-wb-text-muted);
}
</style>

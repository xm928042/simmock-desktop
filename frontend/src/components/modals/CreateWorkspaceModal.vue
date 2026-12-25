<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertCircle, FolderOpen, FolderPlus, Info, X } from 'lucide-vue-next'
import { hostClient, isTauriRuntime } from '../../services/hostClient.ts'
import { useTabsStore } from '../../stores/tabs.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type { WorkspaceFolderInspection } from '../../types/host.ts'
import { isValidMockPort } from '../../utils/apiDraft.ts'
import { formatHostError } from '../../utils/hostError.ts'
import {
  extractExistingWorkspacePath,
  normalizePathForCompare,
  resolveWorkspaceDataDirPreview,
} from '../../utils/workspacePath.ts'

const emit = defineEmits<{
  (event: 'created', workspaceId: string): void
}>()

const { t } = useI18n()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()
const tabs = useTabsStore()

const rootPath = ref('')
const projectCode = ref('')
const name = ref('')
const defaultPort = ref('9000')
const validationError = ref('')
const submitError = ref('')
const browseNotice = ref('')
const existingWorkspacePath = ref('')
const submitting = ref(false)
const rootInspectResult = ref<WorkspaceFolderInspection | null>(null)
const targetInspectResult = ref<WorkspaceFolderInspection | null>(null)
const inspectingRoot = ref(false)
const inspectingTarget = ref(false)
const autoFilledFromExisting = ref(false)
const savedUserDraft = ref<{ projectCode: string; name: string; defaultPort: string } | null>(null)

let rootInspectSeq = 0
let targetInspectSeq = 0
let rootInspectTimer: ReturnType<typeof setTimeout> | null = null
let targetInspectTimer: ReturnType<typeof setTimeout> | null = null
let skipNextRootWatchDebounce = false

const effectiveDataDir = computed(() =>
  resolveWorkspaceDataDirPreview(rootPath.value, name.value, projectCode.value),
)

function pickInspectMessage(result: WorkspaceFolderInspection | null): string {
  if (!result || (result.status !== 'invalid_manifest' && result.status !== 'not_directory')) {
    return ''
  }
  return workbench.locale === 'zh-CN'
    ? result.message_zh || result.message_en || ''
    : result.message_en || result.message_zh || ''
}

const detectedRootWorkspace = computed(() =>
  rootInspectResult.value?.status === 'existing_workspace' ? rootInspectResult.value : null,
)
const isExistingRootMode = computed(() => detectedRootWorkspace.value !== null)
const rootInspectIssue = computed(() => pickInspectMessage(rootInspectResult.value))
const detectedTargetConflict = computed(() =>
  !isExistingRootMode.value &&
  !rootInspectIssue.value &&
  targetInspectResult.value?.status === 'existing_workspace'
    ? targetInspectResult.value
    : null,
)
const targetInspectIssue = computed(() =>
  !isExistingRootMode.value && !rootInspectIssue.value
    ? pickInspectMessage(targetInspectResult.value)
    : '',
)
const hasBlockingInspectIssue = computed(() =>
  Boolean(rootInspectIssue.value || targetInspectIssue.value || detectedTargetConflict.value),
)
const dangerAlertMessage = computed(
  () => rootInspectIssue.value || targetInspectIssue.value || validationError.value || submitError.value,
)

const PROJECT_CODE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/

function clearInspectTimers(): void {
  if (rootInspectTimer !== null) {
    clearTimeout(rootInspectTimer)
    rootInspectTimer = null
  }
  if (targetInspectTimer !== null) {
    clearTimeout(targetInspectTimer)
    targetInspectTimer = null
  }
}

function restoreDraftIfAutoFilled(): void {
  if (!autoFilledFromExisting.value) return
  const draft = savedUserDraft.value
  projectCode.value = draft?.projectCode ?? ''
  name.value = draft?.name ?? ''
  defaultPort.value = draft?.defaultPort ?? '9000'
  savedUserDraft.value = null
  autoFilledFromExisting.value = false
}

function resetInspectState(): void {
  clearInspectTimers()
  rootInspectSeq += 1
  targetInspectSeq += 1
  skipNextRootWatchDebounce = false
  rootInspectResult.value = null
  targetInspectResult.value = null
  inspectingRoot.value = false
  inspectingTarget.value = false
  autoFilledFromExisting.value = false
  savedUserDraft.value = null
}

async function inspectTargetFolder(rawTarget: string): Promise<void> {
  if (targetInspectTimer !== null) {
    clearTimeout(targetInspectTimer)
    targetInspectTimer = null
  }
  const trimmed = rawTarget.trim()
  const seq = ++targetInspectSeq
  if (
    !trimmed ||
    isExistingRootMode.value ||
    rootInspectIssue.value ||
    normalizePathForCompare(trimmed) === normalizePathForCompare(rootPath.value)
  ) {
    targetInspectResult.value = null
    inspectingTarget.value = false
    return
  }
  inspectingTarget.value = true
  try {
    const result = await hostClient.workspaceInspectFolder(trimmed)
    if (seq !== targetInspectSeq) return
    if (isExistingRootMode.value || rootInspectIssue.value) {
      targetInspectResult.value = null
      return
    }
    targetInspectResult.value = result
  } catch {
    if (seq !== targetInspectSeq) return
    targetInspectResult.value = null
  } finally {
    if (seq === targetInspectSeq) {
      inspectingTarget.value = false
    }
  }
}

async function inspectRootFolder(rawPath: string): Promise<void> {
  if (rootInspectTimer !== null) {
    clearTimeout(rootInspectTimer)
    rootInspectTimer = null
  }
  if (targetInspectTimer !== null) {
    clearTimeout(targetInspectTimer)
    targetInspectTimer = null
  }
  const trimmed = rawPath.trim()
  const seq = ++rootInspectSeq
  targetInspectSeq += 1
  targetInspectResult.value = null
  inspectingTarget.value = false
  if (!trimmed) {
    restoreDraftIfAutoFilled()
    rootInspectResult.value = null
    inspectingRoot.value = false
    return
  }
  inspectingRoot.value = true
  try {
    const result = await hostClient.workspaceInspectFolder(trimmed)
    if (seq !== rootInspectSeq) return
    rootInspectResult.value = result
    if (result.status === 'existing_workspace') {
      if (!autoFilledFromExisting.value) {
        savedUserDraft.value = {
          projectCode: projectCode.value,
          name: name.value,
          defaultPort: defaultPort.value,
        }
      }
      projectCode.value = result.project_code ?? ''
      name.value = result.name ?? ''
      defaultPort.value =
        result.default_port !== null && result.default_port !== undefined
          ? String(result.default_port)
          : '9000'
      autoFilledFromExisting.value = true
      validationError.value = ''
      submitError.value = ''
      existingWorkspacePath.value = ''
      targetInspectResult.value = null
    } else {
      restoreDraftIfAutoFilled()
      if (result.status === 'empty_or_new') {
        const nextTarget = effectiveDataDir.value.trim()
        if (
          nextTarget &&
          normalizePathForCompare(nextTarget) !== normalizePathForCompare(trimmed)
        ) {
          void inspectTargetFolder(nextTarget)
        }
      }
    }
  } catch {
    if (seq !== rootInspectSeq) return
    restoreDraftIfAutoFilled()
    rootInspectResult.value = null
  } finally {
    if (seq === rootInspectSeq) {
      inspectingRoot.value = false
    }
  }
}

watch(
  () => workbench.createWorkspaceModalOpen,
  (isOpen) => {
    resetInspectState()
    if (isOpen) {
      rootPath.value = ''
      projectCode.value = ''
      name.value = ''
      defaultPort.value = '9000'
      validationError.value = ''
      submitError.value = ''
      browseNotice.value = ''
      existingWorkspacePath.value = ''
      submitting.value = false
    }
  },
)

watch(rootPath, (nextPath) => {
  submitError.value = ''
  existingWorkspacePath.value = ''
  targetInspectResult.value = null
  inspectingTarget.value = false
  targetInspectSeq += 1
  if (targetInspectTimer !== null) {
    clearTimeout(targetInspectTimer)
    targetInspectTimer = null
  }
  if (skipNextRootWatchDebounce) {
    skipNextRootWatchDebounce = false
    return
  }
  if (rootInspectTimer !== null) {
    clearTimeout(rootInspectTimer)
    rootInspectTimer = null
  }
  if (!nextPath.trim()) {
    rootInspectSeq += 1
    inspectingRoot.value = false
    rootInspectResult.value = null
    restoreDraftIfAutoFilled()
    return
  }
  rootInspectTimer = setTimeout(() => {
    rootInspectTimer = null
    void inspectRootFolder(nextPath)
  }, 220)
})

watch(effectiveDataDir, (nextTarget) => {
  if (targetInspectTimer !== null) {
    clearTimeout(targetInspectTimer)
    targetInspectTimer = null
  }
  targetInspectSeq += 1
  if (
    isExistingRootMode.value ||
    rootInspectIssue.value ||
    !nextTarget.trim() ||
    normalizePathForCompare(nextTarget) === normalizePathForCompare(rootPath.value)
  ) {
    targetInspectResult.value = null
    inspectingTarget.value = false
    return
  }
  targetInspectTimer = setTimeout(() => {
    targetInspectTimer = null
    void inspectTargetFolder(nextTarget)
  }, 220)
})

watch([projectCode, name], () => {
  if (existingWorkspacePath.value) {
    existingWorkspacePath.value = ''
  }
})

async function handleBrowseFolder(): Promise<void> {
  validationError.value = ''
  submitError.value = ''
  browseNotice.value = ''
  existingWorkspacePath.value = ''
  if (!isTauriRuntime()) {
    const demoPath = '/demo-workspace'
    if (rootPath.value !== demoPath) {
      skipNextRootWatchDebounce = true
    }
    rootPath.value = demoPath
    browseNotice.value = t('modals.browserPreviewFolderAutoFilled', { path: demoPath })
    void inspectRootFolder(demoPath)
    return
  }
  try {
    const picked = await hostClient.pickFolder()
    if (!picked) return
    if (rootPath.value !== picked) {
      skipNextRootWatchDebounce = true
    }
    rootPath.value = picked
    void inspectRootFolder(picked)
  } catch (err: unknown) {
    submitError.value = formatHostError(err, workbench.locale)
  }
}

function validate(): number | null {
  validationError.value = ''
  const folder = rootPath.value.trim()
  const code = projectCode.value.trim()
  const wsName = name.value.trim()
  const portRaw = defaultPort.value.trim()

  if (!folder) {
    validationError.value = t('modals.workspaceFolderRequired')
    return null
  }
  if (!code) {
    validationError.value = t('modals.projectCodeRequired')
    return null
  }
  if (!PROJECT_CODE_RE.test(code)) {
    validationError.value = t('modals.projectCodeInvalid')
    return null
  }
  if (!wsName) {
    validationError.value = t('modals.workspaceNameRequired')
    return null
  }
  const portNum = portRaw === '' ? 9000 : Number(portRaw)
  if (!isValidMockPort(portNum)) {
    validationError.value = t('modals.portInvalid')
    return null
  }
  return portNum
}

async function openWorkspaceAndClose(targetPath: string): Promise<void> {
  const cleaned = targetPath.trim()
  if (!cleaned || submitting.value) return
  if (
    workspace.hasUnsavedChanges &&
    typeof window !== 'undefined' &&
    !window.confirm(t('workbench.confirmDiscardUnsavedSwitch'))
  ) {
    return
  }

  const prevWorkspaceId = workspace.activeWorkspaceId
  submitting.value = true
  submitError.value = ''
  validationError.value = ''
  browseNotice.value = ''
  try {
    const snap = await workspace.openWorkspace(cleaned)
    if (!snap) {
      submitError.value = workspace.lastError
        ? formatHostError(workspace.lastError, workbench.locale)
        : t('modals.openWorkspaceFailed')
      return
    }
    if (prevWorkspaceId && prevWorkspaceId !== snap.record.id) {
      tabs.closeWorkspaceTabs(prevWorkspaceId)
    }
    existingWorkspacePath.value = ''
    workbench.setActiveModule('api_caller')
    emit('created', snap.record.id)
    workbench.closeCreateWorkspaceModal()
  } finally {
    submitting.value = false
  }
}

async function handleOpenExistingWorkspace(): Promise<void> {
  if (!existingWorkspacePath.value) return
  await openWorkspaceAndClose(existingWorkspacePath.value)
}

async function handleOpenTargetConflict(): Promise<void> {
  if (!detectedTargetConflict.value) return
  await openWorkspaceAndClose(
    detectedTargetConflict.value.resolved_path || effectiveDataDir.value,
  )
}

async function handleSubmit(): Promise<void> {
  if (submitting.value) return
  if (isExistingRootMode.value && detectedRootWorkspace.value) {
    await openWorkspaceAndClose(detectedRootWorkspace.value.resolved_path || rootPath.value.trim())
    return
  }
  if (inspectingRoot.value || inspectingTarget.value || hasBlockingInspectIssue.value) {
    return
  }
  submitError.value = ''
  existingWorkspacePath.value = ''
  const parsedPort = validate()
  if (parsedPort === null) return

  if (
    workspace.isDirty &&
    typeof window !== 'undefined' &&
    !window.confirm(t('workbench.confirmDiscardUnsavedSwitch'))
  ) {
    return
  }

  const prevWorkspaceId = workspace.activeWorkspaceId
  submitting.value = true
  try {
    const snap = await workspace.createWorkspace(
      rootPath.value.trim(),
      projectCode.value.trim(),
      name.value.trim(),
      parsedPort,
    )
    if (!snap) {
      const conflictPath = extractExistingWorkspacePath(
        workspace.lastError,
        effectiveDataDir.value || rootPath.value.trim(),
      )
      existingWorkspacePath.value = conflictPath
      submitError.value = workspace.lastError
        ? formatHostError(workspace.lastError, workbench.locale)
        : t('modals.createWorkspaceFailed')
      return
    }
    if (prevWorkspaceId && prevWorkspaceId !== snap.record.id) {
      tabs.closeWorkspaceTabs(prevWorkspaceId)
    }
    workbench.setActiveModule('api_caller')
    emit('created', snap.record.id)
    workbench.closeCreateWorkspaceModal()
  } finally {
    submitting.value = false
  }
}

function handleClose(): void {
  if (submitting.value) return
  workbench.closeCreateWorkspaceModal()
}

function handleKeyDown(event: KeyboardEvent): void {
  if (workbench.createWorkspaceModalOpen && event.key === 'Escape') {
    handleClose()
  }
}

onMounted(() => {
  document.addEventListener('keydown', handleKeyDown)
})

onBeforeUnmount(() => {
  resetInspectState()
  document.removeEventListener('keydown', handleKeyDown)
})
</script>

<template>
  <Teleport to="body">
    <Transition name="sm-modal">
      <div
        v-if="workbench.createWorkspaceModalOpen"
      class="sm-modal-backdrop"
      role="dialog"
      aria-modal="true"
      :aria-label="t('modals.createWorkspaceTitle')"
      @mousedown.self="handleClose"
    >
      <div class="sm-modal-card">
        <div class="sm-modal-header">
          <h2 class="sm-modal-title">
            <FolderPlus :size="16" class="title-icon" />
            <span>{{ t('modals.createWorkspaceTitle') }}</span>
          </h2>
          <button
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
            :disabled="submitting"
            :aria-label="t('modals.cancel')"
            @click="handleClose"
          >
            <X :size="15" />
          </button>
        </div>

        <form class="sm-modal-body" @submit.prevent="handleSubmit">
          <div class="form-field">
            <label class="field-label" for="sm-create-ws-folder">
              {{ t('modals.workspaceFolder') }}
            </label>
            <div class="folder-row">
              <input
                id="sm-create-ws-folder"
                v-model="rootPath"
                type="text"
                class="sm-input sm-mono folder-input"
                :placeholder="t('modals.workspaceFolderOptional')"
                :disabled="submitting"
              />
              <button
                type="button"
                class="sm-btn"
                :disabled="submitting"
                @click="handleBrowseFolder"
              >
                <FolderOpen :size="14" />
                <span>{{ t('modals.browse') }}</span>
              </button>
            </div>
            <p v-if="isExistingRootMode && detectedRootWorkspace" class="field-hint sm-mono">
              {{ t('modals.workspaceExistingDirHint', { path: detectedRootWorkspace.resolved_path || rootPath.trim() }) }}
            </p>
            <p v-else-if="effectiveDataDir" class="field-hint sm-mono">
              {{ t('modals.workspaceDataDirPreview', { path: effectiveDataDir }) }}
            </p>
            <p v-else-if="rootPath.trim()" class="field-hint">
              {{ t('modals.workspaceDataDirPendingName') }}
            </p>
          </div>

          <div class="form-grid">
            <div class="form-field">
              <label class="field-label" for="sm-create-ws-code">
                {{ t('modals.projectCode') }}
              </label>
              <input
                id="sm-create-ws-code"
                v-model="projectCode"
                type="text"
                class="sm-input sm-mono"
                :placeholder="t('modals.projectCodePlaceholder')"
                :disabled="submitting || isExistingRootMode"
              />
            </div>

            <div class="form-field">
              <label class="field-label" for="sm-create-ws-port">
                {{ t('modals.defaultPort') }}
              </label>
              <input
                id="sm-create-ws-port"
                v-model="defaultPort"
                type="number"
                min="0"
                max="65535"
                class="sm-input sm-mono"
                :disabled="submitting || isExistingRootMode"
              />
            </div>
          </div>

          <div class="form-field">
            <label class="field-label" for="sm-create-ws-name">
              {{ t('modals.workspaceName') }}
            </label>
            <input
              id="sm-create-ws-name"
              v-model="name"
              type="text"
              class="sm-input"
              :placeholder="t('modals.workspaceName')"
              :disabled="submitting || isExistingRootMode"
            />
          </div>

          <div v-if="browseNotice && !isExistingRootMode" class="sm-alert sm-alert--info" role="status">
            <Info :size="15" class="alert-icon" />
            <span>{{ browseNotice }}</span>
          </div>

          <div
            v-if="isExistingRootMode"
            class="sm-alert sm-alert--info"
            role="status"
            data-testid="create-ws-autofill-notice"
          >
            <Info :size="15" class="alert-icon" />
            <span>{{ t('modals.workspaceAutofillNotice') }}</span>
          </div>

          <div
            v-if="detectedTargetConflict"
            class="sm-alert sm-alert--warning"
            role="status"
            data-testid="create-ws-target-conflict"
          >
            <AlertCircle :size="15" class="alert-icon" />
            <div class="alert-content">
              <span>
                {{
                  t('modals.workspaceTargetConflictNotice', {
                    path: detectedTargetConflict.resolved_path || effectiveDataDir,
                    name: detectedTargetConflict.name || detectedTargetConflict.project_code || '',
                    code: detectedTargetConflict.project_code || '',
                    port: detectedTargetConflict.default_port ?? 9000,
                  })
                }}
              </span>
              <button
                type="button"
                class="sm-btn sm-btn--primary sm-btn--sm alert-action-btn"
                data-testid="create-ws-open-conflict-btn"
                :disabled="submitting"
                @click="handleOpenTargetConflict"
              >
                <FolderOpen :size="13" />
                <span>{{ t('modals.openExistingWorkspace') }}</span>
              </button>
            </div>
          </div>

          <div v-if="dangerAlertMessage" class="sm-alert sm-alert--danger" role="alert">
            <AlertCircle :size="15" class="alert-icon" />
            <div class="alert-content">
              <span>{{ dangerAlertMessage }}</span>
              <button
                v-if="existingWorkspacePath"
                type="button"
                class="sm-btn sm-btn--primary sm-btn--sm alert-action-btn"
                data-testid="create-ws-open-existing-btn"
                :disabled="submitting"
                @click="handleOpenExistingWorkspace"
              >
                <FolderOpen :size="13" />
                <span>{{ t('modals.openExistingWorkspace') }}</span>
              </button>
            </div>
          </div>

          <div class="modal-actions">
            <button
              type="button"
              class="sm-btn"
              :disabled="submitting"
              @click="handleClose"
            >
              {{ t('modals.cancel') }}
            </button>
            <button
              type="submit"
              class="sm-btn sm-btn--primary"
              data-testid="create-ws-submit-btn"
              :disabled="submitting || (!isExistingRootMode && (inspectingRoot || inspectingTarget || hasBlockingInspectIssue))"
            >
              {{ isExistingRootMode ? t('modals.openWorkspaceAction') : t('modals.create') }}
            </button>
          </div>
        </form>
      </div>
    </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.title-icon {
  color: var(--sm-wb-accent);
}

.form-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.form-grid {
  display: grid;
  grid-template-columns: 1fr 140px;
  gap: 12px;
}

.field-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--sm-wb-text-regular);
}

.field-hint {
  margin: 0;
  font-size: 11px;
  line-height: 1.4;
  color: var(--sm-wb-text-secondary);
  word-break: break-all;
}

.folder-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.folder-input {
  flex: 1 1 auto;
}

.sm-input:disabled {
  opacity: 0.76;
  cursor: not-allowed;
}

.alert-icon {
  flex-shrink: 0;
  margin-top: 2px;
}

.alert-content {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
  flex: 1 1 auto;
}

.alert-action-btn {
  align-self: flex-start;
}

.modal-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 6px;
}
</style>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertCircle, FolderOpen, FolderPlus, Info, X } from 'lucide-vue-next'
import { hostClient, isTauriRuntime } from '../../services/hostClient.ts'
import { useTabsStore } from '../../stores/tabs.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import { isValidMockPort } from '../../utils/apiDraft.ts'
import { formatHostError } from '../../utils/hostError.ts'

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
const submitting = ref(false)

const PROJECT_CODE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/

watch(
  () => workbench.createWorkspaceModalOpen,
  (isOpen) => {
    if (isOpen) {
      rootPath.value = ''
      projectCode.value = ''
      name.value = ''
      defaultPort.value = '9000'
      validationError.value = ''
      submitError.value = ''
      browseNotice.value = ''
      submitting.value = false
    }
  },
)

function deriveSlugFromPath(folderPath: string): string {
  const clean = folderPath.replace(/\\/g, '/').replace(/\/+$/, '')
  const base = clean.split('/').pop() ?? ''
  return base
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

async function handleBrowseFolder(): Promise<void> {
  validationError.value = ''
  submitError.value = ''
  browseNotice.value = ''
  if (!isTauriRuntime()) {
    const slug = deriveSlugFromPath(projectCode.value.trim() || name.value.trim()) || 'my-service'
    const demoPath = `/demo-workspace/${slug}`
    rootPath.value = demoPath
    if (!projectCode.value.trim()) {
      projectCode.value = slug
    }
    if (!name.value.trim()) {
      name.value = slug
    }
    browseNotice.value = t('modals.browserPreviewFolderAutoFilled', { path: demoPath })
    return
  }
  try {
    const picked = await hostClient.pickFolder()
    if (!picked) return
    rootPath.value = picked
    if (!projectCode.value.trim()) {
      const derived = deriveSlugFromPath(picked)
      if (derived && PROJECT_CODE_RE.test(derived)) {
        projectCode.value = derived
      }
    }
    if (!name.value.trim()) {
      const clean = picked.replace(/\\/g, '/').replace(/\/+$/, '')
      const base = clean.split('/').pop() ?? ''
      if (base) name.value = base
    }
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

async function handleSubmit(): Promise<void> {
  if (submitting.value) return
  submitError.value = ''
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
                :disabled="submitting"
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
                :disabled="submitting"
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
              :disabled="submitting"
            />
          </div>

          <div v-if="browseNotice" class="sm-alert sm-alert--info" role="status">
            <Info :size="15" class="alert-icon" />
            <span>{{ browseNotice }}</span>
          </div>

          <div v-if="validationError || submitError" class="sm-alert sm-alert--danger" role="alert">
            <AlertCircle :size="15" class="alert-icon" />
            <span>{{ validationError || submitError }}</span>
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
              :disabled="submitting"
            >
              {{ t('modals.create') }}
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

.folder-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.folder-input {
  flex: 1 1 auto;
}

.alert-icon {
  flex-shrink: 0;
  margin-top: 2px;
}

.modal-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 6px;
}
</style>

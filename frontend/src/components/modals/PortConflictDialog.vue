<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertTriangle, RefreshCw, Shuffle, X } from 'lucide-vue-next'
import { hostClient } from '../../services/hostClient.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore, type PortConflictState } from '../../stores/workspace.ts'
import { isValidMockPort } from '../../utils/apiDraft.ts'
import { formatHostError } from '../../utils/hostError.ts'

const { t } = useI18n()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()

const activeSession = ref<PortConflictState | null>(null)
const newPortInput = ref('')
const localError = ref('')
const retrying = ref(false)

const conflict = computed(() => activeSession.value)

watch(
  () => workspace.portConflict,
  (next) => {
    if (next) {
      activeSession.value = { ...next }
      const suggested = next.port >= 1024 && next.port < 65535 ? next.port + 1 : 9001
      newPortInput.value = String(suggested)
      localError.value = ''
    } else if (!retrying.value && !localError.value) {
      activeSession.value = null
    }
  },
  { immediate: true },
)

async function persistPortOverride(workspaceId: string, port: number): Promise<boolean> {
  if (workspaceId === workspace.activeWorkspaceId) {
    const rec = await workspace.setPortOverride(port)
    if (!rec) {
      localError.value = workspace.lastError
        ? formatHostError(workspace.lastError, workbench.locale)
        : t('modals.portInvalid')
      return false
    }
    return true
  }
  try {
    await hostClient.workspaceSetPortOverride(workspaceId, port)
    await workspace.refreshWorkspaces()
    return true
  } catch (err: unknown) {
    localError.value = formatHostError(err, workbench.locale)
    return false
  }
}

async function handleRetryWithNewPort(): Promise<void> {
  const session = activeSession.value
  if (!session || retrying.value) return
  localError.value = ''
  const trimmed = newPortInput.value.trim()
  const parsed = Number(trimmed)
  if (!trimmed || !isValidMockPort(parsed)) {
    localError.value = t('modals.portInvalid')
    return
  }

  retrying.value = true
  try {
    // Try starting on the requested port FIRST before persisting port override,
    // so a failed start never leaves a broken override saved.
    const status = await workspace.startMock(session.workspaceId, parsed)
    if (status) {
      const saved = await persistPortOverride(session.workspaceId, parsed)
      if (saved) {
        activeSession.value = null
      }
      return
    }
    if (!workspace.portConflict) {
      localError.value = workspace.lastError
        ? formatHostError(workspace.lastError, workbench.locale)
        : t('mock.portConflictRetryFailed')
    }
  } finally {
    retrying.value = false
  }
}

async function handleStartWithAutoPort(): Promise<void> {
  const session = activeSession.value
  if (!session || retrying.value) return
  localError.value = ''
  retrying.value = true
  try {
    const status = await workspace.startMock(session.workspaceId, 0)
    if (status) {
      const saved = await persistPortOverride(session.workspaceId, 0)
      if (saved) {
        activeSession.value = null
      }
      return
    }
    if (!workspace.portConflict) {
      localError.value = workspace.lastError
        ? formatHostError(workspace.lastError, workbench.locale)
        : t('mock.portConflictRetryFailed')
    }
  } finally {
    retrying.value = false
  }
}

function handleDismiss(): void {
  if (retrying.value) return
  localError.value = ''
  activeSession.value = null
  workspace.dismissPortConflict()
}

function handleKeyDown(event: KeyboardEvent): void {
  if (conflict.value && event.key === 'Escape') {
    handleDismiss()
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
        v-if="conflict"
      class="sm-modal-backdrop"
      role="dialog"
      aria-modal="true"
      :aria-label="t('mock.portConflictTitle')"
      @mousedown.self="handleDismiss"
    >
      <div class="sm-modal-card">
        <div class="sm-modal-header">
          <h2 class="sm-modal-title">
            <AlertTriangle :size="16" class="warn-icon" />
            <span>{{ t('mock.portConflictTitle') }}</span>
          </h2>
          <button
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
            :disabled="retrying"
            :aria-label="t('modals.cancel')"
            @click="handleDismiss"
          >
            <X :size="15" />
          </button>
        </div>

        <div class="sm-modal-body">
          <div class="sm-alert sm-alert--warning">
            <AlertTriangle :size="15" class="alert-icon" />
            <div class="conflict-copy">
              <div>{{ t('mock.portConflictDesc', { port: conflict.port }) }}</div>
              <div v-if="workspace.lastError" class="conflict-host-msg sm-mono">
                {{ formatHostError(workspace.lastError, workbench.locale) }}
              </div>
            </div>
          </div>

          <div class="form-field">
            <label class="field-label" for="sm-conflict-port-input">
              {{ t('mock.portConflictNewPort') }}
            </label>
            <input
              id="sm-conflict-port-input"
              v-model="newPortInput"
              type="number"
              min="0"
              max="65535"
              class="sm-input sm-mono"
              :disabled="retrying"
              @keydown.enter.prevent="handleRetryWithNewPort"
            />
          </div>

          <div v-if="localError" class="sm-alert sm-alert--danger" role="alert">
            <span>{{ localError }}</span>
          </div>
        </div>

        <div class="sm-modal-footer conflict-footer">
          <button
            type="button"
            class="sm-btn"
            :disabled="retrying"
            @click="handleStartWithAutoPort"
          >
            <Shuffle :size="13" />
            <span>{{ t('mock.portConflictAutoStart') }}</span>
          </button>

          <div class="footer-right">
            <button
              type="button"
              class="sm-btn sm-btn--ghost"
              :disabled="retrying"
              @click="handleDismiss"
            >
              {{ t('portConflict.cancel') }}
            </button>
            <button
              type="button"
              class="sm-btn sm-btn--primary"
              :disabled="retrying"
              @click="handleRetryWithNewPort"
            >
              <RefreshCw :size="13" />
              <span>{{ t('mock.portConflictRetry') }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.warn-icon {
  color: var(--sm-wb-warning);
}

.alert-icon {
  flex-shrink: 0;
  margin-top: 2px;
}

.conflict-copy {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.conflict-host-msg {
  font-size: 11px;
  opacity: 0.88;
  word-break: break-word;
}

.form-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.field-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--sm-wb-text-regular);
}

.conflict-footer {
  justify-content: space-between;
  flex-wrap: wrap;
}

.footer-right {
  display: flex;
  align-items: center;
  gap: 8px;
}
</style>

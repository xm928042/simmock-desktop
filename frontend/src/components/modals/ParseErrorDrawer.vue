<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertTriangle, CheckCircle2, FileWarning, RefreshCw, X } from 'lucide-vue-next'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import { formatHostError } from '../../utils/hostError.ts'

const { t } = useI18n()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()

const reloading = ref(false)
const confirmDiscardDirty = ref(false)
const reloadError = ref('')

function closeDrawer(): void {
  confirmDiscardDirty.value = false
  reloadError.value = ''
  workbench.setParseErrorDrawerOpen(false)
}

async function handleReloadWorkspace(force = false): Promise<void> {
  if (!workspace.activeWorkspaceId || reloading.value) return
  reloadError.value = ''

  if (workspace.isDirty && !force) {
    confirmDiscardDirty.value = true
    return
  }

  reloading.value = true
  confirmDiscardDirty.value = false
  try {
    const snap = force
      ? await workspace.acceptExternalReload()
      : await workspace.selectWorkspace(workspace.activeWorkspaceId)
    if (!snap && workspace.lastError) {
      reloadError.value = formatHostError(workspace.lastError, workbench.locale)
    }
  } finally {
    reloading.value = false
  }
}

function handleKeyDown(event: KeyboardEvent): void {
  if (workbench.parseErrorDrawerOpen && event.key === 'Escape') {
    closeDrawer()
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
    <Transition name="sm-drawer">
      <div
        v-if="workbench.parseErrorDrawerOpen"
      class="sm-drawer-backdrop"
      role="dialog"
      aria-modal="true"
      :aria-label="t('parseErrors.title')"
      @mousedown.self="closeDrawer"
    >
      <aside class="sm-drawer-panel">
        <div class="sm-modal-header">
          <div class="drawer-heading">
            <h2 class="sm-modal-title">
              <FileWarning :size="16" class="danger-icon" />
              <span>{{ t('parseErrors.title') }}</span>
              <span v-if="workspace.parseErrors.length > 0" class="error-count-badge sm-mono">
                {{ workspace.parseErrors.length }}
              </span>
            </h2>
            <p class="drawer-subtitle">{{ t('parseErrors.subtitle') }}</p>
          </div>

          <button
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
            :aria-label="t('modals.cancel')"
            @click="closeDrawer"
          >
            <X :size="15" />
          </button>
        </div>

        <div class="drawer-toolbar">
          <button
            type="button"
            class="sm-btn sm-btn--sm"
            :disabled="!workspace.activeWorkspaceId || reloading"
            @click="handleReloadWorkspace(false)"
          >
            <RefreshCw :size="13" />
            <span>{{ t('parseErrors.reloadWorkspace') }}</span>
          </button>
        </div>

        <div v-if="confirmDiscardDirty" class="drawer-banner">
          <div class="sm-alert sm-alert--warning">
            <AlertTriangle :size="15" class="alert-icon" />
            <div class="dirty-warn-body">
              <span>{{ t('workbench.parseErrorReloadDirtyWarn') }}</span>
              <div class="dirty-warn-actions">
                <button
                  type="button"
                  class="sm-btn sm-btn--danger sm-btn--sm"
                  :disabled="reloading"
                  @click="handleReloadWorkspace(true)"
                >
                  {{ t('workbench.parseErrorForceReload') }}
                </button>
                <button
                  type="button"
                  class="sm-btn sm-btn--ghost sm-btn--sm"
                  @click="confirmDiscardDirty = false"
                >
                  {{ t('modals.cancel') }}
                </button>
              </div>
            </div>
          </div>
        </div>

        <div v-if="reloadError" class="drawer-banner">
          <div class="sm-alert sm-alert--danger" role="alert">
            <span>{{ reloadError }}</span>
          </div>
        </div>

        <div class="drawer-content sm-scroll">
          <div v-if="workspace.parseErrors.length === 0" class="sm-empty-state">
            <CheckCircle2 :size="26" class="ok-icon" />
            <span>{{ t('parseErrors.empty') }}</span>
          </div>

          <div v-else class="error-list">
            <article
              v-for="(item, idx) in workspace.parseErrors"
              :key="`${item.relative_path}:${idx}`"
              class="error-card"
            >
              <div class="error-card-top">
                <span class="error-path sm-mono">{{ item.relative_path }}</span>
                <span class="error-code sm-mono">{{ item.error.code }}</span>
              </div>
              <p class="error-message">
                {{ formatHostError(item.error, workbench.locale) }}
              </p>
              <pre
                v-if="item.error.details"
                class="error-details sm-mono"
              >{{ item.error.details }}</pre>
            </article>
          </div>
        </div>
      </aside>
    </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.drawer-heading {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.drawer-subtitle {
  margin: 0;
  font-size: 12px;
  color: var(--sm-wb-text-secondary);
}

.danger-icon {
  color: var(--sm-wb-danger);
}

.ok-icon {
  color: var(--sm-wb-success);
}

.error-count-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 18px;
  min-width: 20px;
  padding: 0 6px;
  border-radius: var(--sm-wb-radius-pill);
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
  font-size: 11px;
  font-weight: 700;
}

.drawer-toolbar {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  padding: 10px 16px;
  border-bottom: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
}

.drawer-banner {
  padding: 10px 16px 0;
}

.alert-icon {
  flex-shrink: 0;
  margin-top: 2px;
}

.dirty-warn-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.dirty-warn-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.drawer-content {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 14px 16px;
}

.error-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.error-card {
  padding: 12px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-danger-border);
  background: var(--sm-wb-bg);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.error-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.error-path {
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-wb-text);
  word-break: break-all;
}

.error-code {
  padding: 2px 6px;
  border-radius: var(--sm-wb-radius-xs);
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
  font-size: 10.5px;
  font-weight: 600;
}

.error-message {
  margin: 0;
  font-size: 12.5px;
  color: var(--sm-wb-text-regular);
  line-height: 1.5;
  word-break: break-word;
}

.error-details {
  margin: 0;
  padding: 8px 10px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  color: var(--sm-wb-text-secondary);
  font-size: 11px;
  white-space: pre-wrap;
  word-break: break-word;
}
</style>

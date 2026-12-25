<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertTriangle, Info, X } from 'lucide-vue-next'
import { useWorkbenchStore } from '../../stores/workbench.ts'

const { t } = useI18n()
const workbench = useWorkbenchStore()

const dialog = computed(() => workbench.confirmDialog)
const cancelBtnRef = ref<HTMLButtonElement | null>(null)

watch(dialog, async (next) => {
  if (next) {
    await nextTick()
    cancelBtnRef.value?.focus()
  }
})

function handleCancel(): void {
  if (!dialog.value) return
  workbench.resolveConfirm(false)
}

function handleConfirm(): void {
  if (!dialog.value) return
  workbench.resolveConfirm(true)
}

function handleKeyDown(event: KeyboardEvent): void {
  if (dialog.value && event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    handleCancel()
  }
}

onMounted(() => {
  document.addEventListener('keydown', handleKeyDown, true)
})

onBeforeUnmount(() => {
  document.removeEventListener('keydown', handleKeyDown, true)
})
</script>

<template>
  <Teleport to="body">
    <Transition name="sm-modal">
      <div
        v-if="dialog"
        class="sm-modal-backdrop confirm-modal-backdrop"
        role="alertdialog"
        aria-modal="true"
        :aria-label="dialog.title"
        data-testid="confirm-dialog"
        @mousedown.self="handleCancel"
      >
        <div class="sm-modal-card confirm-modal-card">
          <div class="sm-modal-header">
            <h2 class="sm-modal-title">
              <Info
                v-if="dialog.tone === 'primary'"
                :size="16"
                class="confirm-icon confirm-icon--primary"
              />
              <AlertTriangle
                v-else
                :size="16"
                class="confirm-icon"
                :class="`confirm-icon--${dialog.tone}`"
              />
              <span>{{ dialog.title }}</span>
            </h2>
            <button
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
              :aria-label="t('modals.cancel')"
              @click="handleCancel"
            >
              <X :size="15" />
            </button>
          </div>

          <div class="sm-modal-body">
            <p class="confirm-message">{{ dialog.message }}</p>
            <div v-if="dialog.detail" class="confirm-detail sm-mono">
              {{ dialog.detail }}
            </div>
          </div>

          <div class="sm-modal-footer">
            <button
              ref="cancelBtnRef"
              type="button"
              class="sm-btn"
              data-testid="confirm-dialog-cancel-btn"
              @click="handleCancel"
            >
              {{ dialog.cancelText || t('modals.cancel') }}
            </button>
            <button
              type="button"
              class="sm-btn"
              :class="dialog.tone === 'danger' ? 'sm-btn--danger' : 'sm-btn--primary'"
              data-testid="confirm-dialog-confirm-btn"
              @click="handleConfirm"
            >
              {{ dialog.confirmText || t('confirm.confirmAction') }}
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.confirm-modal-backdrop {
  z-index: calc(var(--sm-wb-z-modal) + 10);
}

.confirm-modal-card {
  max-width: 420px;
}

.confirm-icon {
  flex-shrink: 0;
}

.confirm-icon--danger {
  color: var(--sm-wb-danger);
}

.confirm-icon--warning {
  color: var(--sm-wb-warning);
}

.confirm-icon--primary {
  color: var(--sm-wb-accent);
}

.confirm-message {
  margin: 0;
  font-size: 13px;
  line-height: 1.55;
  color: var(--sm-wb-text-regular);
  word-break: break-word;
}

.confirm-detail {
  padding: 8px 10px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  color: var(--sm-wb-text-secondary);
  font-size: 11.5px;
  line-height: 1.45;
  word-break: break-all;
}
</style>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertTriangle, Play, ShieldAlert, X } from 'lucide-vue-next'
import { useLoadStore } from '../../stores/load.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'

const { t } = useI18n()
const load = useLoadStore()
const workbench = useWorkbenchStore()

const pending = computed(() => load.pendingNonLoopbackConfirm)

const localizedMessage = computed(() => {
  const item = pending.value
  if (!item) return ''
  if (workbench.locale === 'zh-CN') {
    return item.message_zh || item.message_en
  }
  return item.message_en || item.message_zh
})

function handleCancel(): void {
  load.cancelNonLoopbackConfirm()
}

async function handleConfirm(): Promise<void> {
  await load.confirmAndStartNonLoopback()
}

function handleKeyDown(event: KeyboardEvent): void {
  if (pending.value && event.key === 'Escape') {
    handleCancel()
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
        v-if="pending"
      class="sm-modal-backdrop"
      role="dialog"
      aria-modal="true"
      :aria-label="t('load.confirmModalTitle')"
      data-testid="load-non-loopback-confirm-modal"
      @mousedown.self="handleCancel"
    >
      <div class="sm-modal-card">
        <div class="sm-modal-header">
          <h2 class="sm-modal-title">
            <ShieldAlert :size="16" class="warn-icon" />
            <span>{{ t('load.confirmModalTitle') }}</span>
          </h2>
          <button
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
            :aria-label="t('load.confirmModalCancel')"
            @click="handleCancel"
          >
            <X :size="15" />
          </button>
        </div>

        <div class="sm-modal-body">
          <div class="sm-alert sm-alert--warning">
            <AlertTriangle :size="15" class="alert-icon" />
            <div class="warning-copy">
              <strong class="warning-host-msg">{{ localizedMessage }}</strong>
              <span class="warning-sub-msg">{{ t('load.confirmModalNotice') }}</span>
            </div>
          </div>

          <div class="target-meta-grid">
            <div class="meta-row">
              <span class="meta-label">{{ t('load.confirmModalPlanLabel') }}</span>
              <span class="meta-val sm-mono">{{ pending.planId }}</span>
            </div>
            <div class="meta-row">
              <span class="meta-label">{{ t('load.confirmModalEnvLabel') }}</span>
              <span class="meta-val sm-mono">{{ pending.envSlug || '-' }}</span>
            </div>
          </div>
        </div>

        <div class="sm-modal-footer">
          <button
            type="button"
            class="sm-btn sm-btn--ghost"
            data-testid="load-confirm-cancel-btn"
            @click="handleCancel"
          >
            <span>{{ t('load.confirmModalCancel') }}</span>
          </button>
          <button
            type="button"
            class="sm-btn sm-btn--primary"
            :disabled="load.starting"
            data-testid="load-confirm-proceed-btn"
            @click="handleConfirm"
          >
            <Play :size="13" />
            <span>
              {{ load.starting ? t('load.confirmModalProceeding') : t('load.confirmModalProceed') }}
            </span>
          </button>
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

.warning-copy {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.warning-host-msg {
  font-size: 12.5px;
  color: var(--sm-wb-text);
}

.warning-sub-msg {
  font-size: 12px;
  color: var(--sm-wb-text-secondary);
}

.target-meta-grid {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
}

.meta-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
}

.meta-label {
  color: var(--sm-wb-text-secondary);
}

.meta-val {
  color: var(--sm-wb-text);
  font-weight: 600;
}
</style>

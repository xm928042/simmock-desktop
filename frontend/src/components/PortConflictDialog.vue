<script setup lang="ts">
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertTriangle } from 'lucide-vue-next'
import type { PortConflictState } from '../stores/workspaces.ts'

const props = defineProps<{
  conflict: PortConflictState | null
}>()

const emit = defineEmits<{
  (e: 'resolve', port: number): void
  (e: 'cancel'): void
}>()

const { t } = useI18n()
const customPort = ref<number>(9002)

watch(
  () => props.conflict,
  (val) => {
    if (val) {
      customPort.value = val.suggestedPort ?? val.port + 1
    }
  },
  { immediate: true },
)

function onApply(): void {
  const port = Number(customPort.value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return
  emit('resolve', port)
}
</script>

<template>
  <el-dialog
    :model-value="!!conflict"
    :title="t('portConflict.title')"
    width="420px"
    @close="emit('cancel')"
  >
    <div v-if="conflict" class="conflict-body">
      <div class="conflict-alert">
        <AlertTriangle :size="16" :stroke-width="1.75" class="conflict-icon" aria-hidden="true" />
        <span>{{ t('portConflict.desc', { port: conflict.port }) }}</span>
      </div>
      <p v-if="conflict.suggestedPort" class="conflict-suggest">
        {{ t('portConflict.suggested', { port: conflict.suggestedPort }) }}
      </p>
      <label class="conflict-label">
        <span>{{ t('portConflict.customPort') }}</span>
        <el-input-number
          v-model="customPort"
          :min="1024"
          :max="65535"
          controls-position="right"
          class="sm-mono-num"
        />
      </label>
    </div>
    <template #footer>
      <el-button @click="emit('cancel')">{{ t('portConflict.cancel') }}</el-button>
      <el-button type="primary" data-testid="port-conflict-apply" @click="onApply">{{ t('portConflict.applyAndStart') }}</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.conflict-body {
  display: flex;
  flex-direction: column;
  gap: var(--sm-space-3);
}

.conflict-alert {
  display: flex;
  align-items: center;
  gap: var(--sm-space-2);
  padding: var(--sm-space-2) var(--sm-space-3);
  border-radius: var(--sm-radius-md);
  background-color: var(--sm-danger-soft);
  color: var(--sm-danger);
  font-weight: 500;
}

.conflict-icon {
  flex-shrink: 0;
}

.conflict-suggest {
  margin: 0;
  color: var(--sm-text-secondary);
}

.conflict-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sm-space-3);
  color: var(--sm-text-regular);
}
</style>

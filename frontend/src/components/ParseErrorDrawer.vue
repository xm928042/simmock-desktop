<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { AlertTriangle } from 'lucide-vue-next'
import type { ParseErrorItem } from '../services/sidecarClient.ts'

const props = defineProps<{
  visible: boolean
  errors: ParseErrorItem[]
}>()

const emit = defineEmits<{
  (e: 'update:visible', val: boolean): void
}>()

const { t } = useI18n()
</script>

<template>
  <el-drawer
    :model-value="props.visible"
    :title="t('modals.parseErrorsTitle')"
    size="440px"
    @close="emit('update:visible', false)"
  >
    <div class="error-list">
      <div v-for="(err, idx) in errors" :key="idx" class="error-card">
        <div class="error-head">
          <AlertTriangle :size="14" :stroke-width="1.75" aria-hidden="true" />
          <span class="error-file sm-mono-num sm-truncate">{{ err.file }}</span>
        </div>
        <div class="error-msg sm-mono-num">{{ err.message }}</div>
      </div>
    </div>
  </el-drawer>
</template>

<style scoped>
.error-list {
  display: flex;
  flex-direction: column;
  gap: var(--sm-space-2);
}

.error-card {
  padding: var(--sm-space-3);
  border: 1px solid var(--sm-border);
  border-radius: var(--sm-radius-md);
  background-color: var(--sm-danger-soft);
}

.error-head {
  display: flex;
  align-items: center;
  gap: var(--sm-space-2);
  color: var(--sm-danger);
  font-weight: 600;
  margin-bottom: var(--sm-space-1);
}

.error-file {
  font-size: 12px;
}

.error-msg {
  font-size: 12px;
  color: var(--sm-text-primary);
  white-space: pre-wrap;
  word-break: break-word;
}
</style>

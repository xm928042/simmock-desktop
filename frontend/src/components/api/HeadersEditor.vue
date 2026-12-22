<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Eye, EyeOff, Lock, ShieldCheck } from 'lucide-vue-next'
import KvTableEditor from './KvTableEditor.vue'
import type { KvRow } from '../../utils/apiDraft.ts'
import {
  COMMON_HEADER_NAMES,
  getHeaderValueSuggestions,
  type AutoHeaderRow,
} from '../../utils/httpDebugHelpers.ts'

defineProps<{
  modelValue: KvRow[]
  autoHeaders: AutoHeaderRow[]
  interfaceVars?: string[]
}>()

const emit = defineEmits<{
  (event: 'update:modelValue', rows: KvRow[]): void
  (event: 'toggle-auto-header', keyLower: string, enabled: boolean): void
  (event: 'jump-to-auth'): void
}>()

const { t } = useI18n()
const showAutoHeaders = ref(true)

function formatAutoValue(row: AutoHeaderRow): string {
  if (row.calculatedKind === 'generated') {
    return `<${t('api.autoHeaderGenerated')}>`
  }
  if (row.calculatedKind === 'calculated') {
    return `<${t('api.autoHeaderCalculated')}>`
  }
  return row.value
}
</script>

<template>
  <div class="headers-editor">
    <div class="headers-toolbar">
      <span class="headers-title">{{ t('api.headersListTitle') }}</span>
      <button
        type="button"
        class="sm-btn sm-btn--ghost sm-btn--sm"
        :aria-pressed="showAutoHeaders"
        data-testid="toggle-auto-headers-btn"
        @click="showAutoHeaders = !showAutoHeaders"
      >
        <EyeOff v-if="showAutoHeaders" :size="13" />
        <Eye v-else :size="13" />
        <span>
          {{
            showAutoHeaders
              ? t('api.hideAutoHeaders', { n: autoHeaders.length })
              : t('api.showAutoHeaders', { n: autoHeaders.length })
          }}
        </span>
      </button>
    </div>

    <div v-if="showAutoHeaders && autoHeaders.length > 0" class="auto-headers-wrap sm-scroll">
      <table class="sm-table auto-headers-table">
        <tbody>
          <tr
            v-for="row in autoHeaders"
            :key="row.key"
            v-memo="[row.enabled, row.value, row.overriddenByCustom]"
            :class="{
              'is-disabled': !row.enabled,
              'is-overridden': row.overriddenByCustom,
            }"
          >
            <td class="col-check">
              <input
                type="checkbox"
                class="sm-checkbox"
                :checked="row.enabled"
                :disabled="!row.toggleable"
                :aria-label="row.key"
                @change="emit('toggle-auto-header', row.key.toLowerCase(), ($event.target as HTMLInputElement).checked)"
              />
            </td>
            <td class="col-key sm-mono">
              <span class="auto-key-cell">
                <span>{{ row.key }}</span>
                <Lock :size="11" class="auto-lock-icon" aria-hidden="true" />
              </span>
            </td>
            <td class="col-val sm-mono">
              <span
                class="auto-val-text"
                :class="{ 'is-placeholder': row.calculatedKind === 'generated' || row.calculatedKind === 'calculated' }"
              >
                {{ formatAutoValue(row) }}
              </span>
            </td>
            <td class="col-meta">
              <span v-if="row.overriddenByCustom" class="override-badge">
                {{ t('api.autoHeaderOverridden') }}
              </span>
              <button
                v-else-if="row.calculatedKind === 'auth'"
                type="button"
                class="auth-link-btn"
                @click="emit('jump-to-auth')"
              >
                <ShieldCheck :size="11" />
                <span>{{ t('api.autoHeaderAuthLink') }}</span>
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <KvTableEditor
      :model-value="modelValue"
      :show-description="true"
      :show-secret-hint="true"
      :allow-bulk-edit="true"
      :key-suggestions="COMMON_HEADER_NAMES"
      :value-suggestions-for-key="getHeaderValueSuggestions"
      :interface-vars="interfaceVars"
      @update:model-value="emit('update:modelValue', $event)"
    />
  </div>
</template>

<style scoped>
.headers-editor {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
}

.headers-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.headers-title {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--sm-wb-text-secondary);
}

.auto-headers-wrap {
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-md);
  background: var(--sm-wb-panel-alt);
  overflow: auto;
}

.auto-headers-table td {
  padding: 4px 8px;
  font-size: 11.5px;
  color: var(--sm-wb-text-secondary);
}

.auto-headers-table tr.is-disabled td,
.auto-headers-table tr.is-overridden td {
  opacity: 0.55;
}

.auto-headers-table tr.is-overridden .auto-key-cell,
.auto-headers-table tr.is-overridden .auto-val-text {
  text-decoration: line-through;
}

.col-check {
  width: 34px;
  text-align: center;
}

.col-key {
  width: 30%;
  white-space: nowrap;
}

.col-val {
  width: 46%;
}

.col-meta {
  width: 24%;
  text-align: right;
  white-space: nowrap;
}

.auto-key-cell {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--sm-wb-text-regular);
}

.auto-lock-icon {
  color: var(--sm-wb-text-muted);
  flex-shrink: 0;
}

.auto-val-text.is-placeholder {
  font-style: italic;
  color: var(--sm-wb-text-muted);
}

.override-badge {
  font-size: 10.5px;
  color: var(--sm-wb-warning);
}

.auth-link-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  border: 1px solid var(--sm-wb-accent-border);
  border-radius: var(--sm-wb-radius-sm);
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
  font-size: 10.5px;
}

.auth-link-btn:hover {
  background: var(--sm-wb-hover);
}
</style>

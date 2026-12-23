<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Eye, EyeOff, KeyRound, Lock, ShieldCheck } from 'lucide-vue-next'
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
const showAutoHeaders = ref(false)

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
      <div class="headers-toolbar-lead">
        <span class="headers-title">{{ t('api.headersListTitle') }}</span>
        <span class="headers-secret-inline">
          <KeyRound :size="12" class="headers-secret-icon" aria-hidden="true" />
          <span>{{ t('api.secretVarHint') }}</span>
        </span>
      </div>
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

    <KvTableEditor
      :model-value="modelValue"
      :show-description="true"
      :show-secret-hint="false"
      :has-prepended-rows="showAutoHeaders && autoHeaders.length > 0"
      :allow-bulk-edit="true"
      :key-suggestions="COMMON_HEADER_NAMES"
      :value-suggestions-for-key="getHeaderValueSuggestions"
      :interface-vars="interfaceVars"
      @update:model-value="emit('update:modelValue', $event)"
    >
      <template v-if="showAutoHeaders && autoHeaders.length > 0" #prepend-rows>
        <tr
          v-for="row in autoHeaders"
          :key="`auto-${row.key}`"
          v-memo="[row.enabled, row.value, row.overriddenByCustom]"
          class="auto-header-row"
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
              @change="
                emit(
                  'toggle-auto-header',
                  row.key.toLowerCase(),
                  ($event.target as HTMLInputElement).checked,
                )
              "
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
              :class="{
                'is-placeholder':
                  row.calculatedKind === 'generated' || row.calculatedKind === 'calculated',
              }"
            >
              {{ formatAutoValue(row) }}
            </span>
          </td>
          <td class="col-desc">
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
          <td class="col-act" />
        </tr>
      </template>
    </KvTableEditor>
  </div>
</template>

<style scoped>
.headers-editor {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  gap: 8px;
  min-height: 0;
}

.headers-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.headers-toolbar-lead {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.headers-title {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--sm-wb-text-secondary);
  white-space: nowrap;
}

.headers-secret-inline {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-accent-border);
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
  font-size: 11px;
  line-height: 1.4;
}

.headers-secret-icon {
  flex-shrink: 0;
}

.auto-header-row {
  background: var(--sm-wb-panel-alt);
}

.auto-header-row:hover {
  background: var(--sm-wb-hover);
}

.auto-header-row > td {
  padding: 5px 8px;
  font-size: 11.5px;
  color: var(--sm-wb-text-secondary);
}

.auto-header-row > td:first-child {
  box-shadow: inset 2px 0 0 var(--sm-wb-accent-border);
}

.auto-header-row.is-disabled > td,
.auto-header-row.is-overridden > td {
  opacity: 0.58;
}

.auto-header-row.is-overridden .auto-key-cell,
.auto-header-row.is-overridden .auto-val-text {
  text-decoration: line-through;
}

.col-check {
  width: 34px;
  text-align: center;
}

.col-key {
  width: 34%;
  white-space: nowrap;
}

.col-val {
  width: 44%;
}

.col-desc {
  width: 22%;
  white-space: nowrap;
}

.col-act {
  width: 36px;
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
  font-size: 11px;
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
  font-size: 11px;
  transition:
    background var(--sm-wb-ease),
    transform var(--sm-wb-ease);
}

.auth-link-btn:hover {
  background: var(--sm-wb-hover);
}

.auth-link-btn:active {
  transform: scale(0.97);
}
</style>

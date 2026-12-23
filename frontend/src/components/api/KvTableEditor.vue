<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { KeyRound, List, Plus, Rows3, Trash2 } from 'lucide-vue-next'
import { createKvRow, type KvRow } from '../../utils/apiDraft.ts'
import { parseBulkKvText, serializeBulkKvText } from '../../utils/httpDebugHelpers.ts'
import type { VarSuggestMode } from '../../utils/varSuggest.ts'
import VarInput from '../common/VarInput.vue'
import VarTextArea from '../common/VarTextArea.vue'

const props = withDefaults(
  defineProps<{
    modelValue: KvRow[]
    keyPlaceholder?: string
    valuePlaceholder?: string
    showDescription?: boolean
    showSecretHint?: boolean
    hasPrependedRows?: boolean
    readonly?: boolean
    emptyText?: string
    allowBulkEdit?: boolean
    keySuggestions?: string[]
    valueSuggestions?: string[]
    valueSuggestionsForKey?: (key: string) => string[]
    interfaceVars?: string[]
    apiKey?: string | null
    mode?: VarSuggestMode
  }>(),
  {
    keyPlaceholder: '',
    valuePlaceholder: '',
    showDescription: false,
    showSecretHint: false,
    hasPrependedRows: false,
    readonly: false,
    emptyText: '',
    allowBulkEdit: false,
    keySuggestions: () => [],
    valueSuggestions: () => [],
    valueSuggestionsForKey: undefined,
    interfaceVars: () => [],
    apiKey: null,
    mode: 'request',
  },
)

const emit = defineEmits<{
  (event: 'update:modelValue', rows: KvRow[]): void
}>()

const { t } = useI18n()
const bulkMode = ref(false)
const bulkDraft = ref('')

function resolveValueSuggestions(key: string): string[] {
  return props.valueSuggestionsForKey ? props.valueSuggestionsForKey(key) : props.valueSuggestions
}

function toggleBulkMode(): void {
  if (props.readonly) return
  if (!bulkMode.value) {
    bulkDraft.value = serializeBulkKvText(props.modelValue)
    bulkMode.value = true
  } else {
    emit('update:modelValue', parseBulkKvText(bulkDraft.value))
    bulkMode.value = false
  }
}

function handleBulkInput(val: string): void {
  bulkDraft.value = val
  emit('update:modelValue', parseBulkKvText(val))
}

function cloneRows(rows: KvRow[]): KvRow[] {
  return rows.map((row) => ({ ...row }))
}

function handleToggle(index: number, checked: boolean): void {
  if (props.readonly) return
  const next = cloneRows(props.modelValue)
  if (!next[index]) return
  next[index].enabled = checked
  emit('update:modelValue', next)
}

function handleUpdateField(index: number, field: 'key' | 'value' | 'description', val: string): void {
  if (props.readonly) return
  const next = cloneRows(props.modelValue)
  if (!next[index]) return
  next[index][field] = val
  emit('update:modelValue', next)
}

function handleAddRow(): void {
  if (props.readonly) return
  const next = [...cloneRows(props.modelValue), createKvRow('', '', true)]
  emit('update:modelValue', next)
}

function handleRemoveRow(index: number): void {
  if (props.readonly) return
  const next = cloneRows(props.modelValue)
  next.splice(index, 1)
  emit('update:modelValue', next)
}

function handleClearAll(): void {
  if (props.readonly || props.modelValue.length === 0) return
  emit('update:modelValue', [])
}
</script>

<template>
  <div class="kv-editor">
    <div v-if="showSecretHint" class="kv-secret-hint">
      <KeyRound :size="13" class="kv-secret-icon" />
      <span>{{ t('api.secretVarHint') }}</span>
    </div>

    <div v-if="bulkMode" class="kv-bulk-wrap">
      <VarTextArea
        textarea-class="sm-input sm-mono kv-bulk-textarea sm-scroll"
        :model-value="bulkDraft"
        :placeholder="t('api.bulkEditPlaceholder')"
        :aria-label="t('api.bulkEdit')"
        :rows="8"
        :mode="mode"
        :interface-vars="interfaceVars"
        :api-key="apiKey"
        @update:model-value="handleBulkInput"
      />
    </div>

    <div v-else class="kv-table-wrap sm-scroll">
      <table class="sm-table kv-table">
        <thead>
          <tr>
            <th class="col-check" />
            <th class="col-key">{{ t('api.keyPlaceholder') }}</th>
            <th class="col-val">{{ t('api.valuePlaceholder') }}</th>
            <th v-if="showDescription" class="col-desc">{{ t('api.descPlaceholder') }}</th>
            <th v-if="!readonly" class="col-act" />
          </tr>
        </thead>
        <tbody>
          <slot name="prepend-rows" />
          <tr v-if="modelValue.length === 0 && !hasPrependedRows">
            <td :colspan="(showDescription ? 4 : 3) + (readonly ? 0 : 1)" class="kv-empty-cell">
              {{ emptyText || t('api.emptyKvRows') }}
            </td>
          </tr>
          <tr
            v-for="(row, idx) in modelValue"
            :key="row.id"
            :class="{ 'is-disabled': !row.enabled }"
          >
            <td class="col-check">
              <input
                type="checkbox"
                class="sm-checkbox"
                :checked="row.enabled"
                :disabled="readonly"
                @change="handleToggle(idx, ($event.target as HTMLInputElement).checked)"
              />
            </td>
            <td class="col-key">
              <VarInput
                input-class="sm-input sm-mono kv-cell-input"
                :model-value="row.key"
                :readonly="readonly"
                :placeholder="keyPlaceholder || t('api.keyPlaceholder')"
                :aria-label="t('api.keyPlaceholder')"
                :static-suggestions="keySuggestions"
                :open-static-on-focus="keySuggestions.length > 0"
                :template-suggest="true"
                :interface-vars="interfaceVars"
                :api-key="apiKey"
                :mode="mode"
                @update:model-value="handleUpdateField(idx, 'key', $event)"
              />
            </td>
            <td class="col-val">
              <VarInput
                input-class="sm-input sm-mono kv-cell-input"
                :model-value="row.value"
                :readonly="readonly"
                :placeholder="valuePlaceholder || t('api.valuePlaceholder')"
                :aria-label="t('api.valuePlaceholder')"
                :static-suggestions="resolveValueSuggestions(row.key)"
                :interface-vars="interfaceVars"
                :api-key="apiKey"
                :mode="mode"
                @update:model-value="handleUpdateField(idx, 'value', $event)"
              />
            </td>
            <td v-if="showDescription" class="col-desc">
              <input
                type="text"
                class="sm-input kv-cell-input"
                :value="row.description ?? ''"
                :readonly="readonly"
                :placeholder="t('api.descPlaceholder')"
                @input="handleUpdateField(idx, 'description', ($event.target as HTMLInputElement).value)"
              />
            </td>
            <td v-if="!readonly" class="col-act">
              <button
                type="button"
                class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm kv-del-btn"
                :title="t('env.delete')"
                :aria-label="t('env.delete')"
                @click="handleRemoveRow(idx)"
              >
                <Trash2 :size="13" />
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-if="!readonly" class="kv-footer">
      <div class="kv-footer-left">
        <button v-if="!bulkMode" type="button" class="sm-btn sm-btn--sm" @click="handleAddRow">
          <Plus :size="13" />
          <span>{{ t('api.addRow') }}</span>
        </button>
        <button
          v-if="allowBulkEdit"
          type="button"
          class="sm-btn sm-btn--ghost sm-btn--sm"
          @click="toggleBulkMode"
        >
          <List v-if="bulkMode" :size="13" />
          <Rows3 v-else :size="13" />
          <span>{{ bulkMode ? t('api.kvEdit') : t('api.bulkEdit') }}</span>
        </button>
      </div>
      <button
        v-if="modelValue.length > 0"
        type="button"
        class="sm-btn sm-btn--ghost sm-btn--sm"
        @click="handleClearAll"
      >
        {{ t('api.clearRows') }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.kv-editor {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
}

.kv-secret-hint {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-accent-border);
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
  font-size: 11.5px;
  line-height: 1.4;
}

.kv-secret-icon {
  flex-shrink: 0;
}

.kv-table-wrap {
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-md);
  background: var(--sm-wb-panel);
  overflow: auto;
}

.kv-table td {
  padding: 4px 6px;
}

.kv-table tr.is-disabled td {
  opacity: 0.55;
}

.col-check {
  width: 34px;
  text-align: center;
}

.col-key {
  width: 34%;
}

.col-val {
  width: 44%;
}

.col-desc {
  width: 22%;
}

.col-act {
  width: 36px;
  text-align: center;
}

.kv-cell-input {
  width: 100%;
  height: 26px;
  padding: 0 8px;
  font-size: 12px;
}

.kv-empty-cell {
  text-align: center;
  color: var(--sm-wb-text-muted);
  padding: 16px 10px;
  font-size: 12px;
}

.kv-del-btn:hover:not(:disabled) {
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
}

.kv-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.kv-footer-left {
  display: flex;
  align-items: center;
  gap: 6px;
}

.kv-bulk-wrap {
  display: flex;
  flex-direction: column;
}

.kv-bulk-textarea {
  width: 100%;
  min-height: 150px;
  padding: 8px 10px;
  font-size: 12px;
  line-height: 1.5;
  resize: vertical;
}
</style>

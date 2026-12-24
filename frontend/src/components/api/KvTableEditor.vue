<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { KeyRound, List, Plus, Rows3, Trash2 } from 'lucide-vue-next'
import { createKvRow, type KvRow } from '../../utils/apiDraft.ts'
import { parseBulkKvText, serializeBulkKvText } from '../../utils/httpDebugHelpers.ts'
import type { VarSuggestMode, VarSuggestScene } from '../../utils/varSuggest.ts'
import VarInput from '../common/VarInput.vue'
import VarTextArea from '../common/VarTextArea.vue'

const props = withDefaults(
  defineProps<{
    modelValue: KvRow[]
    keyPlaceholder?: string
    valuePlaceholder?: string
    showDescription?: boolean
    showSecretHint?: boolean
    showClear?: boolean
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
    scene?: VarSuggestScene
  }>(),
  {
    keyPlaceholder: '',
    valuePlaceholder: '',
    showDescription: false,
    showSecretHint: false,
    showClear: true,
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
    scene: undefined,
  },
)

const emit = defineEmits<{
  (event: 'update:modelValue', rows: KvRow[]): void
  (event: 'clear'): void
}>()

const { t } = useI18n()
const bulkMode = ref(false)
const bulkDraft = ref('')
const bulkDirty = ref(false)
const bulkRows = computed(() =>
  Math.max(10, Math.min(24, bulkDraft.value.split('\n').length + 2)),
)
const tableWrapRef = ref<HTMLElement | null>(null)
const draftRowId = ref(createKvRow('', '', false).id)

interface DisplayKvRow {
  row: KvRow
  index: number
  isDraft: boolean
}

const displayRows = computed<DisplayKvRow[]>(() => {
  const rows: DisplayKvRow[] = props.modelValue.map((row, index) => ({
    row,
    index,
    isDraft: false,
  }))
  if (!props.readonly) {
    rows.push({
      row: {
        id: draftRowId.value,
        key: '',
        value: '',
        description: '',
        enabled: false,
      },
      index: props.modelValue.length,
      isDraft: true,
    })
  }
  return rows
})

function resolveValueSuggestions(key: string): string[] {
  return props.valueSuggestionsForKey ? props.valueSuggestionsForKey(key) : props.valueSuggestions
}

function toggleBulkMode(): void {
  if (props.readonly) return
  if (!bulkMode.value) {
    bulkDraft.value = serializeBulkKvText(props.modelValue)
    bulkDirty.value = false
    bulkMode.value = true
  } else {
    if (bulkDirty.value) {
      emit('update:modelValue', parseBulkKvText(bulkDraft.value))
    }
    bulkDirty.value = false
    bulkMode.value = false
  }
}

function handleBulkInput(val: string): void {
  bulkDraft.value = val
  bulkDirty.value = true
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
  const row = next[index]
  if (!row) return
  const wasEmpty = !row.key && !row.value && !(row.description ?? '')
  row[field] = val
  if (wasEmpty && !row.enabled && val.length > 0) {
    row.enabled = true
  }
  emit('update:modelValue', next)
}

function handleAddRow(): void {
  if (props.readonly) return
  emit('update:modelValue', [...cloneRows(props.modelValue), createKvRow('', '', false)])
  void nextTick(() => {
    const wrap = tableWrapRef.value
    if (!wrap) return
    wrap.scrollTop = wrap.scrollHeight
  })
}

function promoteDraftRow(field: 'key' | 'value' | 'description', val: string): void {
  if (props.readonly || val.length === 0) return
  const promoted: KvRow = {
    id: draftRowId.value,
    key: '',
    value: '',
    description: '',
    enabled: true,
    [field]: val,
  }
  draftRowId.value = createKvRow('', '', false).id
  emit('update:modelValue', [...cloneRows(props.modelValue), promoted])
  void nextTick(() => {
    const wrap = tableWrapRef.value
    if (!wrap) return
    const draftEl = wrap.querySelector<HTMLTableRowElement>('tbody tr.kv-draft-row')
    if (draftEl) {
      draftEl.scrollIntoView({ block: 'nearest' })
    } else {
      wrap.scrollTop = wrap.scrollHeight
    }
  })
}

function handleCellUpdate(
  item: DisplayKvRow,
  field: 'key' | 'value' | 'description',
  val: string,
): void {
  if (item.isDraft) {
    promoteDraftRow(field, val)
  } else {
    handleUpdateField(item.index, field, val)
  }
}

function handleRemoveRow(index: number): void {
  if (props.readonly) return
  const next = cloneRows(props.modelValue)
  next.splice(index, 1)
  emit('update:modelValue', next)
}

const hasBulkDraft = computed(() => bulkMode.value && bulkDraft.value.length > 0)
const canClear = computed(() => props.modelValue.length > 0 || hasBulkDraft.value)

function resetBulkDraft(): void {
  bulkDraft.value = ''
  bulkDirty.value = false
}

function handleClearAll(): void {
  if (props.readonly || !canClear.value) return
  if (bulkMode.value) {
    resetBulkDraft()
  }
  emit('clear')
  emit('update:modelValue', [])
}

defineExpose({
  hasBulkDraft,
  resetBulkDraft,
})
</script>

<template>
  <div class="kv-editor">
    <div
      v-if="$slots['toolbar-left'] || showSecretHint || $slots['toolbar-actions'] || (!readonly && showClear)"
      class="kv-toolbar"
    >
      <div v-if="$slots['toolbar-left'] || showSecretHint" class="kv-toolbar-lead">
        <slot name="toolbar-left" />
        <span v-if="showSecretHint" class="kv-secret-hint">
          <KeyRound :size="12" class="kv-secret-icon" aria-hidden="true" />
          <span>{{ t('api.secretVarHint') }}</span>
        </span>
      </div>
      <div
        v-if="$slots['toolbar-actions'] || (!readonly && showClear)"
        class="kv-toolbar-actions"
      >
        <slot name="toolbar-actions" />
        <button
          v-if="!readonly && showClear"
          type="button"
          class="sm-btn sm-btn--ghost sm-btn--sm"
          :disabled="!canClear"
          :title="t('api.clearRows')"
          @click="handleClearAll"
        >
          <Trash2 :size="12" />
          <span>{{ t('api.clearRows') }}</span>
        </button>
      </div>
    </div>

    <div v-if="bulkMode" class="kv-bulk-wrap">
      <VarTextArea
        textarea-class="sm-textarea sm-mono kv-bulk-textarea sm-scroll"
        :model-value="bulkDraft"
        :placeholder="t('api.bulkEditPlaceholder')"
        :aria-label="t('api.bulkEdit')"
        :rows="bulkRows"
        :mode="mode"
        :scene="scene"
        :interface-vars="interfaceVars"
        :api-key="apiKey"
        @update:model-value="handleBulkInput"
      />
    </div>

    <div v-else ref="tableWrapRef" class="kv-table-wrap sm-scroll">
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
          <tr v-if="readonly && modelValue.length === 0 && !hasPrependedRows">
            <td :colspan="showDescription ? 4 : 3" class="kv-empty-cell">
              {{ emptyText || t('api.emptyKvRows') }}
            </td>
          </tr>
          <tr
            v-for="item in displayRows"
            :key="item.row.id"
            :class="{
              'is-disabled': !item.isDraft && !item.row.enabled,
              'kv-draft-row': item.isDraft,
            }"
          >
            <td class="col-check">
              <input
                type="checkbox"
                class="sm-checkbox"
                :class="{ 'kv-draft-check': item.isDraft }"
                :checked="!item.isDraft && item.row.enabled"
                :disabled="readonly || item.isDraft"
                :aria-label="item.isDraft ? t('api.keyPlaceholder') : item.row.key || t('api.keyPlaceholder')"
                @change="!item.isDraft && handleToggle(item.index, ($event.target as HTMLInputElement).checked)"
              />
            </td>
            <td class="col-key">
              <VarInput
                input-class="sm-input sm-mono kv-cell-input"
                :model-value="item.row.key"
                :readonly="readonly"
                :placeholder="keyPlaceholder || t('api.keyPlaceholder')"
                :aria-label="t('api.keyPlaceholder')"
                :static-suggestions="keySuggestions"
                :open-static-on-focus="keySuggestions.length > 0"
                :template-suggest="true"
                :interface-vars="interfaceVars"
                :api-key="apiKey"
                :mode="mode"
                :scene="scene"
                @update:model-value="handleCellUpdate(item, 'key', $event)"
              />
            </td>
            <td class="col-val">
              <VarInput
                input-class="sm-input sm-mono kv-cell-input"
                :model-value="item.row.value"
                :readonly="readonly"
                :placeholder="valuePlaceholder || t('api.valuePlaceholder')"
                :aria-label="t('api.valuePlaceholder')"
                :static-suggestions="resolveValueSuggestions(item.row.key)"
                :interface-vars="interfaceVars"
                :api-key="apiKey"
                :mode="mode"
                :scene="scene"
                @update:model-value="handleCellUpdate(item, 'value', $event)"
              />
            </td>
            <td v-if="showDescription" class="col-desc">
              <input
                type="text"
                class="sm-input kv-cell-input"
                :value="item.row.description ?? ''"
                :readonly="readonly"
                :placeholder="t('api.descPlaceholder')"
                @input="handleCellUpdate(item, 'description', ($event.target as HTMLInputElement).value)"
              />
            </td>
            <td v-if="!readonly" class="col-act">
              <button
                v-if="!item.isDraft"
                type="button"
                class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm kv-del-btn"
                :title="t('env.delete')"
                :aria-label="t('env.delete')"
                @click="handleRemoveRow(item.index)"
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
        <button
          v-if="!bulkMode"
          type="button"
          class="sm-btn sm-btn--ghost sm-btn--sm"
          @click="handleAddRow"
        >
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
    </div>
  </div>
</template>

<style scoped>
.kv-editor {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  gap: 8px;
  min-height: 0;
}

.kv-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.kv-toolbar-lead {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.kv-toolbar-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  margin-left: auto;
}

.kv-secret-hint {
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

.kv-secret-icon {
  flex-shrink: 0;
}

.kv-table-wrap {
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-md);
  background: var(--sm-wb-panel);
  overflow: auto;
}

.kv-table {
  table-layout: fixed;
}

.kv-table td {
  padding: 4px 6px;
}

.kv-table tr.is-disabled td {
  opacity: 0.55;
}

.kv-draft-check {
  opacity: 0.4;
  cursor: default;
}

.kv-draft-row :deep(.kv-cell-input),
.kv-draft-row .kv-cell-input {
  background: transparent;
  border-color: var(--sm-wb-border-subtle);
}

.kv-draft-row:hover :deep(.kv-cell-input),
.kv-draft-row:hover .kv-cell-input,
.kv-draft-row:focus-within :deep(.kv-cell-input),
.kv-draft-row:focus-within .kv-cell-input {
  background: var(--sm-wb-input-bg);
  border-color: var(--sm-wb-border);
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

.kv-footer-left .sm-btn {
  min-width: 90px;
  justify-content: flex-start;
}

.kv-bulk-wrap {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
}

.kv-bulk-wrap :deep(.sm-var-textarea-wrap) {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  min-height: 0;
  width: 100%;
}

.kv-bulk-wrap :deep(.kv-bulk-textarea) {
  flex: 1 1 auto;
  width: 100%;
  height: 100%;
  min-height: 180px;
  padding: 8px 10px;
  font-size: 12px;
  line-height: 1.55;
  resize: vertical;
}
</style>

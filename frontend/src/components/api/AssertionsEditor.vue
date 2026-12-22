<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { CheckSquare, Plus, Trash2 } from 'lucide-vue-next'
import type { AssertionSpec, JsonValue, MatchOperator } from '../../types/host.ts'
import { cloneValue, createDefaultAssertion } from '../../utils/apiDraft.ts'
import { MATCH_OPERATOR_OPTIONS } from '../../utils/matchOps.ts'
import VarInput from '../common/VarInput.vue'

const props = defineProps<{
  modelValue: AssertionSpec[]
  interfaceVars?: string[]
}>()

const emit = defineEmits<{
  (event: 'update:modelValue', next: AssertionSpec[]): void
}>()

const { t } = useI18n()

const TARGET_PRESETS = ['status', 'jsonpath:$.', 'header:', 'body'] as const

const ALL_OPERATORS: Array<{ value: MatchOperator; labelKey: string }> =
  MATCH_OPERATOR_OPTIONS.map((item) => ({
    value: item.value as MatchOperator,
    labelKey: item.labelKey,
  }))

function isExistenceOp(op: MatchOperator): boolean {
  return op === 'exists' || op === 'absent'
}

function formatExpectedValue(val: JsonValue | null | undefined): string {
  if (val === undefined || val === null) return ''
  if (typeof val === 'string') return val
  return JSON.stringify(val)
}

function parseExpectedValue(raw: string): JsonValue {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (trimmed === 'null') return null
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const parsed = Number(trimmed)
    if (Number.isFinite(parsed)) return parsed
  }
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed) as JsonValue
    } catch {
      return raw
    }
  }
  return raw
}

function handleAdd(): void {
  const next = [...cloneValue(props.modelValue), createDefaultAssertion()]
  emit('update:modelValue', next)
}

function handleRemove(index: number): void {
  const next = cloneValue(props.modelValue)
  next.splice(index, 1)
  emit('update:modelValue', next)
}

function handleTargetChange(index: number, target: string): void {
  const next = cloneValue(props.modelValue)
  if (!next[index]) return
  next[index].target = target
  emit('update:modelValue', next)
}

function handleApplyPreset(index: number, preset: string): void {
  handleTargetChange(index, preset)
}

function handleOperatorChange(index: number, operator: MatchOperator): void {
  const next = cloneValue(props.modelValue)
  if (!next[index]) return
  next[index].operator = operator
  if (isExistenceOp(operator)) {
    next[index].expected = null
  }
  emit('update:modelValue', next)
}

function handleExpectedChange(index: number, raw: string): void {
  const next = cloneValue(props.modelValue)
  if (!next[index]) return
  next[index].expected = raw === '' ? null : parseExpectedValue(raw)
  emit('update:modelValue', next)
}
</script>

<template>
  <div class="assertions-editor">
    <div class="sm-section-header">
      <h3 class="sm-section-title">
        <CheckSquare :size="14" class="accent-icon" />
        <span>{{ t('api.assertionsTitle') }}</span>
        <span class="sm-pill-badge">{{ modelValue.length }}</span>
      </h3>
      <button type="button" class="sm-btn sm-btn--primary sm-btn--sm" @click="handleAdd">
        <Plus :size="13" />
        <span>{{ t('api.addAssertion') }}</span>
      </button>
    </div>

    <div class="assertions-table-wrap sm-scroll">
      <table class="sm-table assertions-table">
        <thead>
          <tr>
            <th class="col-target">{{ t('api.assertionTargetCol') }}</th>
            <th class="col-op">{{ t('api.assertionOperatorCol') }}</th>
            <th class="col-exp">{{ t('api.assertionExpectedCol') }}</th>
            <th class="col-act" />
          </tr>
        </thead>
        <tbody>
          <tr v-if="modelValue.length === 0">
            <td colspan="4" class="empty-cell">{{ t('api.assertionsEmpty') }}</td>
          </tr>
          <tr v-for="(item, idx) in modelValue" :key="idx">
            <td class="col-target">
              <div class="target-cell">
                <input
                  type="text"
                  class="sm-input sm-mono cell-input"
                  :value="item.target"
                  :placeholder="t('api.assertionTargetPlaceholder')"
                  @input="handleTargetChange(idx, ($event.target as HTMLInputElement).value)"
                />
                <div class="preset-chips">
                  <button
                    v-for="preset in TARGET_PRESETS"
                    :key="preset"
                    type="button"
                    class="preset-chip sm-mono"
                    :class="{ 'is-active': item.target === preset }"
                    @click="handleApplyPreset(idx, preset)"
                  >
                    {{ preset }}
                  </button>
                </div>
              </div>
            </td>
            <td class="col-op">
              <select
                class="sm-select cell-select"
                :value="item.operator"
                @change="handleOperatorChange(idx, ($event.target as HTMLSelectElement).value as MatchOperator)"
              >
                <option v-for="opt in ALL_OPERATORS" :key="opt.value" :value="opt.value">
                  {{ t(opt.labelKey) }} ({{ opt.value }})
                </option>
              </select>
            </td>
            <td class="col-exp">
              <VarInput
                input-class="sm-input sm-mono cell-input"
                :model-value="isExistenceOp(item.operator) ? '' : formatExpectedValue(item.expected)"
                :disabled="isExistenceOp(item.operator)"
                :placeholder="
                  isExistenceOp(item.operator)
                    ? t('api.assertionDisabledHint')
                    : t('api.assertionExpectedPlaceholder')
                "
                :interface-vars="interfaceVars"
                @update:model-value="handleExpectedChange(idx, $event)"
              />
            </td>
            <td class="col-act">
              <button
                type="button"
                class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm del-btn"
                :title="t('env.delete')"
                :aria-label="t('env.delete')"
                @click="handleRemove(idx)"
              >
                <Trash2 :size="13" />
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.assertions-editor {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
}

.accent-icon {
  color: var(--sm-wb-accent);
}

.assertions-table-wrap {
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-md);
  background: var(--sm-wb-panel);
  overflow: auto;
}

.assertions-table td {
  padding: 6px 8px;
  vertical-align: top;
}

.col-target {
  width: 42%;
}

.col-op {
  width: 24%;
}

.col-exp {
  width: 28%;
}

.col-act {
  width: 38px;
  text-align: center;
}

.target-cell {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.cell-input,
.cell-select {
  width: 100%;
  height: 27px;
  padding: 0 8px;
  font-size: 12px;
}

.preset-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.preset-chip {
  height: 18px;
  padding: 0 5px;
  border-radius: var(--sm-wb-radius-xs);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  color: var(--sm-wb-text-muted);
  font-size: 10px;
}

.preset-chip:hover {
  border-color: var(--sm-wb-border-strong);
  color: var(--sm-wb-text);
}

.preset-chip.is-active {
  border-color: var(--sm-wb-accent-border);
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
}

.empty-cell {
  text-align: center;
  padding: 20px 10px;
  color: var(--sm-wb-text-muted);
  font-size: 12px;
}

.del-btn:hover:not(:disabled) {
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
}
</style>

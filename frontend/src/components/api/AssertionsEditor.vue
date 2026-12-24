<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { CheckSquare, Plus, Trash2 } from 'lucide-vue-next'
import type { AssertionSpec, JsonValue, MatchOperator } from '../../types/host.ts'
import { cloneValue, createDefaultAssertion } from '../../utils/apiDraft.ts'
import { MATCH_OPERATOR_OPTIONS } from '../../utils/matchOps.ts'
import type { SmSelectOption } from '../../utils/selectMenu.ts'
import SmSelect from '../common/SmSelect.vue'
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

const operatorOptions = computed<SmSelectOption[]>(() =>
  ALL_OPERATORS.map((opt) => ({
    value: opt.value,
    label: `${t(opt.labelKey)} (${opt.value})`,
  })),
)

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

const tableWrapRef = ref<HTMLElement | null>(null)
const draftOperator = ref<MatchOperator>('equalTo')
const assertionRowKeys = new WeakMap<AssertionSpec, string>()
let assertionKeySeq = 0

function nextAssertionRowKey(): string {
  return `assert-row-${++assertionKeySeq}`
}

function getAssertionRowKey(row: AssertionSpec): string {
  let key = assertionRowKeys.get(row)
  if (!key) {
    key = nextAssertionRowKey()
    assertionRowKeys.set(row, key)
  }
  return key
}

const draftAssertionKey = ref(nextAssertionRowKey())

interface DisplayAssertionRow {
  row: AssertionSpec
  index: number
  rowKey: string
  isDraft: boolean
}

const displayAssertions = computed<DisplayAssertionRow[]>(() => [
  ...props.modelValue.map((row, index) => ({
    row,
    index,
    rowKey: getAssertionRowKey(row),
    isDraft: false,
  })),
  {
    row: {
      target: '',
      operator: draftOperator.value,
      expected: null,
    },
    index: props.modelValue.length,
    rowKey: draftAssertionKey.value,
    isDraft: true,
  },
])

function cloneAssertionsPreservingKeys(): AssertionSpec[] {
  const next = cloneValue(props.modelValue)
  for (let i = 0; i < next.length; i += 1) {
    assertionRowKeys.set(next[i], getAssertionRowKey(props.modelValue[i]))
  }
  return next
}

function promoteDraftAssertion(patch: {
  target?: string
  operator?: MatchOperator
  expected?: JsonValue | null
}): void {
  const op = patch.operator ?? draftOperator.value
  const promoted: AssertionSpec = {
    target: patch.target ?? '',
    operator: op,
    expected: isExistenceOp(op) ? null : (patch.expected ?? null),
  }
  assertionRowKeys.set(promoted, draftAssertionKey.value)
  draftAssertionKey.value = nextAssertionRowKey()
  draftOperator.value = 'equalTo'
  emit('update:modelValue', [...cloneAssertionsPreservingKeys(), promoted])
  void nextTick(() => {
    const wrap = tableWrapRef.value
    if (!wrap) return
    const draftEl = wrap.querySelector<HTMLTableRowElement>('tbody tr.assertion-draft-row')
    if (draftEl) {
      draftEl.scrollIntoView({ block: 'nearest' })
    } else {
      wrap.scrollTop = wrap.scrollHeight
    }
  })
}

function handleAdd(): void {
  const next = [...cloneAssertionsPreservingKeys(), createDefaultAssertion()]
  emit('update:modelValue', next)
}

function handleRemove(index: number): void {
  const next = cloneAssertionsPreservingKeys()
  next.splice(index, 1)
  emit('update:modelValue', next)
}

function handleTargetChange(item: DisplayAssertionRow, target: string): void {
  if (item.isDraft) {
    if (target.length === 0) return
    promoteDraftAssertion({ target })
    return
  }
  const next = cloneAssertionsPreservingKeys()
  if (!next[item.index]) return
  next[item.index].target = target
  emit('update:modelValue', next)
}

function handleApplyPreset(item: DisplayAssertionRow, preset: string): void {
  handleTargetChange(item, preset)
}

function handleOperatorChange(item: DisplayAssertionRow, operator: MatchOperator): void {
  if (item.isDraft) {
    draftOperator.value = operator
    return
  }
  const next = cloneAssertionsPreservingKeys()
  if (!next[item.index]) return
  next[item.index].operator = operator
  if (isExistenceOp(operator)) {
    next[item.index].expected = null
  }
  emit('update:modelValue', next)
}

function handleExpectedChange(item: DisplayAssertionRow, raw: string): void {
  if (item.isDraft) {
    if (raw === '') return
    promoteDraftAssertion({ expected: parseExpectedValue(raw) })
    return
  }
  const next = cloneAssertionsPreservingKeys()
  if (!next[item.index]) return
  next[item.index].expected = raw === '' ? null : parseExpectedValue(raw)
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

    <div ref="tableWrapRef" class="assertions-table-wrap sm-scroll">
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
          <tr
            v-for="item in displayAssertions"
            :key="item.rowKey"
            :class="{ 'assertion-draft-row': item.isDraft }"
          >
            <td class="col-target">
              <div class="target-cell">
                <input
                  type="text"
                  class="sm-input sm-mono cell-input"
                  :value="item.row.target"
                  :placeholder="t('api.assertionTargetPlaceholder')"
                  @input="handleTargetChange(item, ($event.target as HTMLInputElement).value)"
                />
                <div class="preset-chips">
                  <button
                    v-for="preset in TARGET_PRESETS"
                    :key="preset"
                    type="button"
                    class="preset-chip sm-mono"
                    :class="{ 'is-active': !item.isDraft && item.row.target === preset }"
                    @click="handleApplyPreset(item, preset)"
                  >
                    {{ preset }}
                  </button>
                </div>
              </div>
            </td>
            <td class="col-op">
              <SmSelect
                class="cell-select"
                :model-value="item.row.operator"
                :options="operatorOptions"
                :menu-min-width="200"
                @change="handleOperatorChange(item, $event as MatchOperator)"
              />
            </td>
            <td class="col-exp">
              <VarInput
                input-class="sm-input sm-mono cell-input"
                :model-value="isExistenceOp(item.row.operator) ? '' : formatExpectedValue(item.row.expected)"
                :disabled="isExistenceOp(item.row.operator)"
                :placeholder="
                  isExistenceOp(item.row.operator)
                    ? t('api.assertionDisabledHint')
                    : t('api.assertionExpectedPlaceholder')
                "
                :interface-vars="interfaceVars"
                scene="assertion"
                @update:model-value="handleExpectedChange(item, $event)"
              />
            </td>
            <td class="col-act">
              <button
                v-if="!item.isDraft"
                type="button"
                class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm del-btn"
                :title="t('env.delete')"
                :aria-label="t('env.delete')"
                @click="handleRemove(item.index)"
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

.assertion-draft-row :deep(.cell-input),
.assertion-draft-row .cell-input,
.assertion-draft-row :deep(.cell-select) {
  background: transparent;
  border-color: var(--sm-wb-border-subtle);
}

.assertion-draft-row:hover :deep(.cell-input),
.assertion-draft-row:hover .cell-input,
.assertion-draft-row:hover :deep(.cell-select),
.assertion-draft-row:focus-within :deep(.cell-input),
.assertion-draft-row:focus-within .cell-input,
.assertion-draft-row:focus-within :deep(.cell-select) {
  background: var(--sm-wb-input-bg);
  border-color: var(--sm-wb-border);
}

.del-btn:hover:not(:disabled) {
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
}
</style>

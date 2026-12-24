<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { CheckCircle2, Info, Lock, Plus, Trash2, XCircle } from 'lucide-vue-next'
import { useI18n } from 'vue-i18n'
import type { ExtractedVarOutcome, RequestExtractRuleSpec } from '../../types/host.ts'
import VarInput from '../common/VarInput.vue'

const EXTRACT_SOURCE_EXAMPLES = [
  'body:$.data.token',
  'body:$.data.id',
  'header:x-request-id',
  'header:authorization',
  'cookie:session_id',
  'status',
]

const props = withDefaults(
  defineProps<{
    modelValue: RequestExtractRuleSpec[]
    outcomes?: ExtractedVarOutcome[]
    envSlug?: string | null
    locale?: 'zh-CN' | 'en-US'
  }>(),
  {
    outcomes: () => [],
    envSlug: null,
    locale: 'zh-CN',
  },
)

const emit = defineEmits<{
  (e: 'update:modelValue', value: RequestExtractRuleSpec[]): void
}>()

const { t } = useI18n()

let extractIdSeq = 0
function createExtractRuleId(): string {
  return `ext-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${++extractIdSeq}`}`
}

const tableWrapRef = ref<HTMLElement | null>(null)
const draftRuleId = ref(createExtractRuleId())
const draftSaveAsSecret = ref(false)

interface DisplayExtractRule {
  rule: RequestExtractRuleSpec
  index: number
  isDraft: boolean
}

const displayRules = computed<DisplayExtractRule[]>(() => [
  ...props.modelValue.map((rule, index) => ({
    rule,
    index,
    isDraft: false,
  })),
  {
    rule: {
      id: draftRuleId.value,
      enabled: false,
      variable_name: '',
      source: '',
      save_as_secret: draftSaveAsSecret.value,
    },
    index: props.modelValue.length,
    isDraft: true,
  },
])

function cloneRules(): RequestExtractRuleSpec[] {
  return props.modelValue.map((r) => ({ ...r }))
}

function addRule(): void {
  const next = cloneRules()
  next.push({
    id: createExtractRuleId(),
    enabled: false,
    variable_name: '',
    source: '',
    save_as_secret: false,
  })
  emit('update:modelValue', next)
  void nextTick(() => {
    const wrap = tableWrapRef.value
    if (!wrap) return
    wrap.scrollTop = wrap.scrollHeight
  })
}

function updateRule(index: number, patch: Partial<RequestExtractRuleSpec>): void {
  const next = cloneRules()
  const current = next[index]
  if (!current) return
  const wasEmpty = !current.variable_name && !current.source
  const hasContent =
    (patch.variable_name?.length ?? 0) > 0 || (patch.source?.length ?? 0) > 0
  const updated: RequestExtractRuleSpec = { ...current, ...patch }
  if (wasEmpty && !current.enabled && hasContent && patch.enabled === undefined) {
    updated.enabled = true
  }
  next[index] = updated
  emit('update:modelValue', next)
}

function handleRulePatch(
  item: DisplayExtractRule,
  patch: Partial<RequestExtractRuleSpec>,
): void {
  if (!item.isDraft) {
    updateRule(item.index, patch)
    return
  }
  const hasContent =
    (patch.variable_name?.length ?? 0) > 0 || (patch.source?.length ?? 0) > 0
  if (!hasContent) {
    if (patch.save_as_secret !== undefined) {
      draftSaveAsSecret.value = patch.save_as_secret
    }
    return
  }
  const promoted: RequestExtractRuleSpec = {
    id: draftRuleId.value,
    enabled: true,
    variable_name: patch.variable_name ?? '',
    source: patch.source ?? '',
    save_as_secret: patch.save_as_secret ?? draftSaveAsSecret.value,
  }
  draftRuleId.value = createExtractRuleId()
  draftSaveAsSecret.value = false
  emit('update:modelValue', [...cloneRules(), promoted])
  void nextTick(() => {
    const wrap = tableWrapRef.value
    if (!wrap) return
    const draftEl = wrap.querySelector<HTMLTableRowElement>('tbody tr.extract-draft-row')
    if (draftEl) {
      draftEl.scrollIntoView({ block: 'nearest' })
    } else {
      wrap.scrollTop = wrap.scrollHeight
    }
  })
}

function removeRule(index: number): void {
  const next = cloneRules()
  next.splice(index, 1)
  emit('update:modelValue', next)
}
</script>

<template>
  <div class="extract-editor">
    <div v-if="!envSlug" class="sm-alert sm-alert--warning extract-hint" role="status">
      <Info :size="14" class="hint-icon" />
      <span>{{ t('api.extractNoEnvWarn') }}</span>
    </div>

    <div class="extract-toolbar">
      <span class="extract-title">{{ t('api.extractTitle') }}</span>
      <button type="button" class="sm-btn sm-btn--sm" @click="addRule">
        <Plus :size="12" />
        <span>{{ t('api.extractAddRule') }}</span>
      </button>
    </div>

    <div ref="tableWrapRef" class="extract-table-wrap sm-scroll">
      <table class="sm-table extract-table">
        <thead>
          <tr>
            <th class="col-check" />
            <th>{{ t('api.extractVarName') }}</th>
            <th>{{ t('api.extractSource') }}</th>
            <th class="col-secret">{{ t('api.extractSecret') }}</th>
            <th class="col-ops" />
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="item in displayRules"
            :key="item.rule.id"
            :class="{
              'is-disabled': !item.isDraft && !item.rule.enabled,
              'extract-draft-row': item.isDraft,
            }"
          >
            <td class="col-check">
              <input
                type="checkbox"
                class="sm-checkbox"
                :class="{ 'extract-draft-check': item.isDraft }"
                :checked="!item.isDraft && item.rule.enabled"
                :disabled="item.isDraft"
                :aria-label="t('api.extractVarName')"
                @change="!item.isDraft && updateRule(item.index, { enabled: ($event.target as HTMLInputElement).checked })"
              />
            </td>
            <td>
              <input
                type="text"
                class="sm-input sm-mono cell-input"
                :value="item.rule.variable_name"
                placeholder="AUTH_TOKEN"
                @input="handleRulePatch(item, { variable_name: ($event.target as HTMLInputElement).value })"
              />
            </td>
            <td>
              <VarInput
                input-class="sm-input sm-mono cell-input"
                :model-value="item.rule.source"
                :static-suggestions="EXTRACT_SOURCE_EXAMPLES"
                :open-static-on-focus="true"
                :template-suggest="false"
                :placeholder="t('api.extractSourcePlaceholder')"
                @update:model-value="handleRulePatch(item, { source: $event })"
              />
            </td>
            <td class="col-secret">
              <label class="secret-toggle" :title="t('api.extractSecret')">
                <input
                  type="checkbox"
                  class="sm-checkbox"
                  :checked="item.rule.save_as_secret"
                  @change="handleRulePatch(item, { save_as_secret: ($event.target as HTMLInputElement).checked })"
                />
                <Lock :size="12" class="lock-icon" />
              </label>
            </td>
            <td class="col-ops">
              <button
                v-if="!item.isDraft"
                type="button"
                class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
                :title="t('api.extractDeleteRule')"
                :aria-label="t('api.extractDeleteRule')"
                @click="removeRule(item.index)"
              >
                <Trash2 :size="12" />
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-if="outcomes.length > 0" class="extract-results">
      <div class="extract-results-title">{{ t('api.extractResultsTitle') }}</div>
      <table class="sm-table">
        <thead>
          <tr>
            <th class="col-status">{{ t('api.assertionStatusCol') }}</th>
            <th>{{ t('api.extractVarName') }}</th>
            <th>{{ t('api.valuePlaceholder') }}</th>
            <th>{{ t('api.schemaDiffMessageCol') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(item, idx) in outcomes" :key="`${item.variable_name}-${idx}`">
            <td>
              <span
                class="sm-pill-badge outcome-badge"
                :class="item.applied ? 'sm-pill-badge--success' : 'sm-pill-badge--danger'"
              >
                <CheckCircle2 v-if="item.applied" :size="11" />
                <XCircle v-else :size="11" />
                <span>{{ item.applied ? t('api.extractApplied') : t('api.extractFailed') }}</span>
              </span>
            </td>
            <td class="sm-mono">{{ item.variable_name }}</td>
            <td class="sm-mono">{{ item.save_as_secret ? '••••••' : item.value_preview }}</td>
            <td>{{ locale === 'en-US' ? item.message_en : item.message_zh }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.extract-editor {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.extract-hint {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}

.hint-icon {
  flex-shrink: 0;
}

.extract-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.extract-title,
.extract-results-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-wb-text-secondary);
}

.extract-table-wrap {
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-md);
  background: var(--sm-wb-panel);
  overflow: auto;
}

.extract-table tr.is-disabled td {
  opacity: 0.55;
}

.extract-draft-check {
  opacity: 0.4;
  cursor: default;
}

.extract-draft-row :deep(.cell-input),
.extract-draft-row .cell-input {
  background: transparent;
  border-color: var(--sm-wb-border-subtle);
}

.extract-draft-row:hover :deep(.cell-input),
.extract-draft-row:hover .cell-input,
.extract-draft-row:focus-within :deep(.cell-input),
.extract-draft-row:focus-within .cell-input {
  background: var(--sm-wb-input-bg);
  border-color: var(--sm-wb-border);
}

.cell-input {
  width: 100%;
  height: 26px;
  padding: 0 7px;
  font-size: 12px;
}

.col-check {
  width: 34px;
  text-align: center;
}

.col-secret {
  width: 72px;
  text-align: center;
}

.col-ops {
  width: 36px;
  text-align: center;
}

.col-status {
  width: 96px;
}

.secret-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  cursor: pointer;
}

.lock-icon {
  color: var(--sm-wb-text-muted);
}

.extract-results {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 4px;
}

.outcome-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
</style>

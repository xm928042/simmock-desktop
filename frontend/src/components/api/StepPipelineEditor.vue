<script setup lang="ts">
import { computed } from 'vue'
import SmSelect from '../common/SmSelect.vue'
import VarInput from '../common/VarInput.vue'
import VarTextArea from '../common/VarTextArea.vue'
import { useI18n } from 'vue-i18n'
import {
  ArrowDown,
  ArrowUp,
  Clock,
  Database,
  Globe,
  Plus,
  Sliders,
  Trash2,
} from 'lucide-vue-next'
import type {
  ExtractRuleSpec,
  JsonValue,
  ScenarioStepKind,
  ScenarioStepSpec,
} from '../../types/host.ts'
import { cloneValue, createDefaultScenarioStep } from '../../utils/apiDraft.ts'
import type { SmSelectOption } from '../../utils/selectMenu.ts'

const props = withDefaults(
  defineProps<{
    modelValue: ScenarioStepSpec[]
    title: string
    availableApiKeys?: string[]
    availableBankOps?: string[]
    interfaceVars?: string[]
  }>(),
  {
    availableApiKeys: () => [],
    availableBankOps: () => [],
    interfaceVars: () => [],
  },
)

function priorStepVars(stepIndex: number): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (raw: string | null | undefined) => {
    const name = raw?.trim()
    if (!name || seen.has(name)) return
    seen.add(name)
    out.push(name)
  }
  for (const name of props.interfaceVars) push(name)
  for (let i = 0; i < stepIndex; i += 1) {
    const step = props.modelValue[i]
    if (!step) continue
    if (step.kind === 'set_var') push(step.var_name)
    for (const ext of step.extract ?? []) push(ext.var)
  }
  return out
}

const emit = defineEmits<{
  (event: 'update:modelValue', steps: ScenarioStepSpec[]): void
}>()

const { t } = useI18n()

const STEP_KINDS: Array<{ kind: ScenarioStepKind; labelKey: string }> = [
  { kind: 'set_var', labelKey: 'api.stepKindSetVar' },
  { kind: 'api_call', labelKey: 'api.stepKindApiCall' },
  { kind: 'bank_op', labelKey: 'api.stepKindBankOp' },
  { kind: 'delay', labelKey: 'api.stepKindDelay' },
]

const EXTRACT_SOURCES = ['body', 'header', 'status', 'result'] as const

const stepKindOptions = computed<SmSelectOption[]>(() =>
  STEP_KINDS.map((item) => ({
    value: item.kind,
    label: stepKindLabel(item.kind),
  })),
)

const extractSourceOptions = computed<SmSelectOption[]>(() =>
  EXTRACT_SOURCES.map((src) => ({ value: src, label: src })),
)

function stepKindLabel(kind: ScenarioStepKind): string {
  const found = STEP_KINDS.find((item) => item.kind === kind)
  return found ? t(found.labelKey) : kind
}

function formatJsonInput(val: JsonValue | null | undefined): string {
  if (val === null || val === undefined) return ''
  if (typeof val === 'string') return val
  return JSON.stringify(val)
}

function parseJsonInput(raw: string): JsonValue {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (trimmed === 'null') return null
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed)
    if (Number.isFinite(num)) return num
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

function handleAddStep(kind: ScenarioStepKind): void {
  const next = [...cloneValue(props.modelValue), createDefaultScenarioStep(kind)]
  emit('update:modelValue', next)
}

function handleMoveStep(index: number, delta: -1 | 1): void {
  const target = index + delta
  if (target < 0 || target >= props.modelValue.length) return
  const next = cloneValue(props.modelValue)
  const [moved] = next.splice(index, 1)
  next.splice(target, 0, moved)
  emit('update:modelValue', next)
}

function handleRemoveStep(index: number): void {
  const next = cloneValue(props.modelValue)
  next.splice(index, 1)
  emit('update:modelValue', next)
}

function mutateStep(index: number, mutator: (step: ScenarioStepSpec) => void): void {
  const next = cloneValue(props.modelValue)
  if (!next[index]) return
  mutator(next[index])
  emit('update:modelValue', next)
}

function handleChangeKind(index: number, kind: ScenarioStepKind): void {
  mutateStep(index, (step) => {
    const fresh = createDefaultScenarioStep(kind)
    step.kind = kind
    step.api_key = fresh.api_key
    step.operation_key = fresh.operation_key
    step.override_body = fresh.override_body
    step.var_name = fresh.var_name
    step.value = fresh.value
    step.delay_ms = fresh.delay_ms
  })
}

function handleAddExtract(stepIndex: number): void {
  mutateStep(stepIndex, (step) => {
    const list: ExtractRuleSpec[] = step.extract ? [...step.extract] : []
    list.push({ var: '', source: 'body', expr: '$.data' })
    step.extract = list
  })
}

function handleUpdateExtract(
  stepIndex: number,
  extractIndex: number,
  field: keyof ExtractRuleSpec,
  value: string,
): void {
  mutateStep(stepIndex, (step) => {
    const list: ExtractRuleSpec[] = step.extract ? [...step.extract] : []
    if (!list[extractIndex]) return
    list[extractIndex] = { ...list[extractIndex], [field]: value }
    step.extract = list
  })
}

function handleRemoveExtract(stepIndex: number, extractIndex: number): void {
  mutateStep(stepIndex, (step) => {
    const list: ExtractRuleSpec[] = step.extract ? [...step.extract] : []
    list.splice(extractIndex, 1)
    step.extract = list
  })
}
</script>

<template>
  <div class="pipeline-editor">
    <div class="sm-section-header">
      <h3 class="sm-section-title">
        <span>{{ title }}</span>
        <span class="sm-pill-badge">{{ modelValue.length }}</span>
      </h3>

      <div class="add-step-bar">
        <button
          v-for="item in STEP_KINDS"
          :key="item.kind"
          type="button"
          class="sm-btn sm-btn--sm"
          @click="handleAddStep(item.kind)"
        >
          <Plus :size="12" />
          <span>{{ t(item.labelKey) }}</span>
        </button>
      </div>
    </div>

    <div v-if="modelValue.length === 0" class="pipeline-empty">
      {{ t('api.stepEmpty') }}
    </div>

    <div v-else class="step-list">
      <div v-for="(step, idx) in modelValue" :key="step.id || idx" class="step-card">
        <div class="step-card-header">
          <span class="step-index sm-mono">#{{ idx + 1 }}</span>

          <span class="step-kind-icon">
            <Sliders v-if="step.kind === 'set_var'" :size="13" />
            <Globe v-else-if="step.kind === 'api_call'" :size="13" />
            <Database v-else-if="step.kind === 'bank_op'" :size="13" />
            <Clock v-else :size="13" />
          </span>

          <SmSelect
            class="step-kind-select"
            :model-value="step.kind"
            :options="stepKindOptions"
            :menu-min-width="150"
            @change="handleChangeKind(idx, $event as ScenarioStepKind)"
          />

          <span class="step-id sm-mono">{{ step.id }}</span>

          <div class="step-actions">
            <button
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
              :disabled="idx === 0"
              :title="t('api.stepMoveUp')"
              :aria-label="t('api.stepMoveUp')"
              @click="handleMoveStep(idx, -1)"
            >
              <ArrowUp :size="12" />
            </button>
            <button
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
              :disabled="idx === modelValue.length - 1"
              :title="t('api.stepMoveDown')"
              :aria-label="t('api.stepMoveDown')"
              @click="handleMoveStep(idx, 1)"
            >
              <ArrowDown :size="12" />
            </button>
            <button
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm del-btn"
              :title="t('api.stepRemove')"
              :aria-label="t('api.stepRemove')"
              @click="handleRemoveStep(idx)"
            >
              <Trash2 :size="12" />
            </button>
          </div>
        </div>

        <!-- Structured Kind-Specific Fields (Zero JS Sandbox) -->
        <div class="step-card-body">
          <div v-if="step.kind === 'set_var'" class="sm-field-grid">
            <label class="sm-field">
              <span class="sm-field-label">{{ t('api.stepVarName') }}</span>
              <input
                type="text"
                class="sm-input sm-mono compact-input"
                :value="step.var_name ?? ''"
                placeholder="order_id"
                @input="
                  mutateStep(idx, (s) => {
                    s.var_name = ($event.target as HTMLInputElement).value
                  })
                "
              />
            </label>
            <label class="sm-field">
              <span class="sm-field-label">{{ t('api.stepVarValue') }}</span>
              <VarInput
                input-class="sm-input sm-mono compact-input"
                :model-value="formatJsonInput(step.value)"
                :interface-vars="priorStepVars(idx)"
                scene="bank_step"
                placeholder="${faker.uuid()}"
                @update:model-value="
                  mutateStep(idx, (s) => {
                    s.value = parseJsonInput($event)
                  })
                "
              />
            </label>
          </div>

          <div v-else-if="step.kind === 'api_call'" class="step-stack">
            <label class="sm-field">
              <span class="sm-field-label">{{ t('api.stepApiKey') }}</span>
              <VarInput
                input-class="sm-input sm-mono compact-input"
                :model-value="step.api_key ?? ''"
                :static-suggestions="availableApiKeys"
                :open-static-on-focus="true"
                :template-suggest="false"
                placeholder="http:GET:/api/orders"
                @update:model-value="
                  mutateStep(idx, (s) => {
                    s.api_key = $event
                  })
                "
              />
            </label>
            <label class="sm-field">
              <span class="sm-field-label">{{ t('api.stepOverrideBody') }}</span>
              <VarTextArea
                :rows="2"
                textarea-class="sm-textarea sm-mono"
                :model-value="step.override_body ?? ''"
                :interface-vars="priorStepVars(idx)"
                scene="bank_step"
                placeholder='{"key": "${vars.token}"}'
                @update:model-value="
                  mutateStep(idx, (s) => {
                    s.override_body = $event.length > 0 ? $event : null
                  })
                "
              />
            </label>
          </div>

          <div v-else-if="step.kind === 'bank_op'" class="sm-field-grid">
            <label class="sm-field">
              <span class="sm-field-label">{{ t('api.stepBankOpKey') }}</span>
              <VarInput
                input-class="sm-input sm-mono compact-input"
                :model-value="step.operation_key ?? ''"
                :static-suggestions="availableBankOps"
                :open-static-on-focus="true"
                :template-suggest="false"
                placeholder="count_orders"
                @update:model-value="
                  mutateStep(idx, (s) => {
                    s.operation_key = $event
                  })
                "
              />
            </label>
          </div>

          <div v-else-if="step.kind === 'delay'" class="sm-field-grid">
            <label class="sm-field">
              <span class="sm-field-label">{{ t('api.stepDelayMs') }}</span>
              <input
                type="number"
                min="0"
                max="60000"
                step="50"
                class="sm-input sm-mono compact-input"
                :value="step.delay_ms ?? 0"
                @input="
                  mutateStep(idx, (s) => {
                    const parsed = Number(($event.target as HTMLInputElement).value)
                    s.delay_ms = Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : 0
                  })
                "
              />
            </label>
          </div>

          <!-- Extract Rules Section -->
          <div class="extract-section">
            <div class="extract-header">
              <span class="sm-field-label">
                {{ t('api.stepExtractTitle') }} ({{ (step.extract ?? []).length }})
              </span>
              <button
                type="button"
                class="sm-btn sm-btn--ghost sm-btn--sm"
                @click="handleAddExtract(idx)"
              >
                <Plus :size="11" />
                <span>{{ t('api.stepAddExtract') }}</span>
              </button>
            </div>

            <div v-if="(step.extract ?? []).length > 0" class="extract-rows">
              <div
                v-for="(ext, extIdx) in step.extract ?? []"
                :key="extIdx"
                class="extract-row"
              >
                <input
                  type="text"
                  class="sm-input sm-mono compact-input"
                  :value="ext.var"
                  :placeholder="t('api.stepExtractVar')"
                  @input="
                    handleUpdateExtract(
                      idx,
                      extIdx,
                      'var',
                      ($event.target as HTMLInputElement).value,
                    )
                  "
                />
                <SmSelect
                  class="compact-input"
                  :model-value="ext.source"
                  :options="extractSourceOptions"
                  @change="handleUpdateExtract(idx, extIdx, 'source', $event)"
                />
                <input
                  type="text"
                  class="sm-input sm-mono compact-input"
                  :value="ext.expr"
                  :placeholder="t('api.stepExtractExpr')"
                  @input="
                    handleUpdateExtract(
                      idx,
                      extIdx,
                      'expr',
                      ($event.target as HTMLInputElement).value,
                    )
                  "
                />
                <button
                  type="button"
                  class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm del-btn"
                  :title="t('env.delete')"
                  @click="handleRemoveExtract(idx, extIdx)"
                >
                  <Trash2 :size="12" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pipeline-editor {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.add-step-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.pipeline-empty {
  padding: 16px 12px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px dashed var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  color: var(--sm-wb-text-muted);
  font-size: 12px;
  text-align: center;
}

.step-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.step-card {
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  overflow: hidden;
}

.step-card-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  background: var(--sm-wb-panel-alt);
  border-bottom: 1px solid var(--sm-wb-border-subtle);
}

.step-index {
  font-size: 11px;
  font-weight: 700;
  color: var(--sm-wb-accent);
}

.step-kind-icon {
  display: inline-flex;
  color: var(--sm-wb-text-secondary);
}

.step-kind-select {
  height: 24px;
  padding: 0 6px;
  font-size: 11.5px;
}

.step-id {
  font-size: 10.5px;
  color: var(--sm-wb-text-muted);
}

.step-actions {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.step-card-body {
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.step-stack {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.compact-input {
  height: 27px;
  padding: 0 8px;
  font-size: 12px;
}

.extract-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px solid var(--sm-wb-border-subtle);
}

.extract-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.extract-rows {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.extract-row {
  display: grid;
  grid-template-columns: 1fr 110px 1.4fr 28px;
  gap: 6px;
  align-items: center;
}

.del-btn:hover:not(:disabled) {
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
}
</style>

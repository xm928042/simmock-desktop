<script setup lang="ts">
import { CheckCircle2, Info, Lock, Plus, Trash2, XCircle } from 'lucide-vue-next'
import { useI18n } from 'vue-i18n'
import type { ExtractedVarOutcome, RequestExtractRuleSpec } from '../../types/host.ts'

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

function cloneRules(): RequestExtractRuleSpec[] {
  return props.modelValue.map((r) => ({ ...r }))
}

function addRule(): void {
  const next = cloneRules()
  next.push({
    id: `ext-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${next.length}`}`,
    enabled: true,
    variable_name: '',
    source: 'body:$.data.token',
    save_as_secret: false,
  })
  emit('update:modelValue', next)
}

function updateRule(index: number, patch: Partial<RequestExtractRuleSpec>): void {
  const next = cloneRules()
  const current = next[index]
  if (!current) return
  next[index] = { ...current, ...patch }
  emit('update:modelValue', next)
}

function removeRule(index: number): void {
  const next = cloneRules()
  next.splice(index, 1)
  emit('update:modelValue', next)
}
</script>

<template>
  <div class="extract-editor">
    <div class="sm-alert sm-alert--info extract-hint" role="status">
      <Info :size="14" class="hint-icon" />
      <span>{{ t('api.extractDesc') }}</span>
    </div>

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

    <datalist id="sm-extract-source-examples">
      <option value="body:$.data.token" />
      <option value="body:$.data.id" />
      <option value="header:x-request-id" />
      <option value="header:authorization" />
      <option value="cookie:session_id" />
      <option value="status" />
    </datalist>

    <div v-if="modelValue.length === 0" class="empty-muted extract-empty">
      {{ t('api.extractEmpty') }}
    </div>

    <table v-else class="sm-table extract-table">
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
        <tr v-for="(rule, idx) in modelValue" :key="idx">
          <td class="col-check">
            <input
              type="checkbox"
              class="sm-checkbox"
              :checked="rule.enabled"
              :aria-label="t('api.extractVarName')"
              @change="updateRule(idx, { enabled: ($event.target as HTMLInputElement).checked })"
            />
          </td>
          <td>
            <input
              type="text"
              class="sm-input sm-mono cell-input"
              :value="rule.variable_name"
              placeholder="AUTH_TOKEN"
              @input="updateRule(idx, { variable_name: ($event.target as HTMLInputElement).value })"
            />
          </td>
          <td>
            <input
              type="text"
              list="sm-extract-source-examples"
              class="sm-input sm-mono cell-input"
              :value="rule.source"
              :placeholder="t('api.extractSourcePlaceholder')"
              @input="updateRule(idx, { source: ($event.target as HTMLInputElement).value })"
            />
          </td>
          <td class="col-secret">
            <label class="secret-toggle" :title="t('api.extractSecret')">
              <input
                type="checkbox"
                class="sm-checkbox"
                :checked="rule.save_as_secret"
                @change="updateRule(idx, { save_as_secret: ($event.target as HTMLInputElement).checked })"
              />
              <Lock :size="12" class="lock-icon" />
            </label>
          </td>
          <td class="col-ops">
            <button
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
              :title="t('workbench.deleteRequest')"
              :aria-label="t('workbench.deleteRequest')"
              @click="removeRule(idx)"
            >
              <Trash2 :size="12" />
            </button>
          </td>
        </tr>
      </tbody>
    </table>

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

.extract-empty {
  padding: 16px;
  border: 1px dashed var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-sm);
  text-align: center;
  font-size: 12px;
  color: var(--sm-wb-text-muted);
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

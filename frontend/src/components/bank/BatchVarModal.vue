<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, Trash2, X } from 'lucide-vue-next'
import type { BankVariableScope, BankVariableSpec } from '../../types/host.ts'
import { isValidEntityKey } from '../../utils/envBankDraft.ts'
import type { SmSelectOption } from '../../utils/selectMenu.ts'
import SmSelect from '../common/SmSelect.vue'
import VarInput from '../common/VarInput.vue'
import VarTextArea from '../common/VarTextArea.vue'

interface DraftRow {
  id: string
  key: string
  value: string
  scope: BankVariableScope
}

const props = defineProps<{
  open: boolean
  defaultScope?: BankVariableScope
  defaultApiKey?: string | null
  existingKeys: string[]
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'save', items: BankVariableSpec[]): void
}>()

const { t } = useI18n()

let seq = 0
function nextId(): string {
  seq += 1
  return `dbv-${seq}`
}

function emptyRow(scope: BankVariableScope): DraftRow {
  return { id: nextId(), key: '', value: '', scope }
}

const mode = ref<'table' | 'bulk'>('table')
const rows = ref<DraftRow[]>([])
const ghostId = ref(nextId())
const bulkText = ref('')
const errorMsg = ref('')
const badRowIds = ref<Set<string>>(new Set())

const scopeOptions = computed<SmSelectOption[]>(() => [
  { value: 'global', label: t('bank.varScopeGlobal') },
  { value: 'api', label: t('bank.varScopeApi') },
  { value: 'scenario', label: t('bank.varScopeScenario') },
])

const displayRows = computed(() => [
  ...rows.value.map((r) => ({ ...r, isGhost: false })),
  { id: ghostId.value, key: '', value: '', scope: props.defaultScope ?? 'global', isGhost: true },
])

const readyCount = computed(() => {
  const list = mode.value === 'bulk' ? parseBulk(bulkText.value) : rows.value
  return list.filter((r) => r.key.trim().length > 0).length
})

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) return
    mode.value = 'table'
    rows.value = [emptyRow(props.defaultScope ?? 'global')]
    ghostId.value = nextId()
    bulkText.value = ''
    errorMsg.value = ''
    badRowIds.value = new Set()
  },
)

function parseBulk(text: string): DraftRow[] {
  const scope = props.defaultScope ?? 'global'
  const out: DraftRow[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eqIdx = rawLine.indexOf('=')
    if (eqIdx < 0) {
      out.push({ id: nextId(), key: trimmed, value: '', scope })
    } else {
      out.push({
        id: nextId(),
        key: rawLine.slice(0, eqIdx).trim(),
        value: rawLine.slice(eqIdx + 1),
        scope,
      })
    }
  }
  return out
}

function serializeBulk(list: DraftRow[]): string {
  return list
    .filter((r) => r.key.trim() || r.value)
    .map((r) => `${r.key.trim()}=${r.value}`)
    .join('\n')
}

function switchMode(next: 'table' | 'bulk'): void {
  if (mode.value === next) return
  if (next === 'bulk') {
    bulkText.value = serializeBulk(rows.value)
  } else {
    const parsed = parseBulk(bulkText.value)
    rows.value = parsed.length > 0 ? parsed : [emptyRow(props.defaultScope ?? 'global')]
  }
  errorMsg.value = ''
  badRowIds.value = new Set()
  mode.value = next
}

function onCellInput(
  row: { id: string; isGhost: boolean },
  field: 'key' | 'value' | 'scope',
  val: string,
): void {
  if (row.isGhost) {
    if (!val) return
    const promoted: DraftRow = {
      id: ghostId.value,
      key: field === 'key' ? val : '',
      value: field === 'value' ? val : '',
      scope: field === 'scope' ? (val as BankVariableScope) : (props.defaultScope ?? 'global'),
    }
    ghostId.value = nextId()
    rows.value.push(promoted)
    void nextTick(() => {
      if (field === 'key') {
        const el = document.getElementById(`dbv-key-${promoted.id}`) as HTMLInputElement | null
        el?.focus()
      }
    })
    return
  }
  const target = rows.value.find((r) => r.id === row.id)
  if (!target) return
  if (field === 'scope') target.scope = val as BankVariableScope
  else target[field] = val
  if (badRowIds.value.has(row.id)) {
    const next = new Set(badRowIds.value)
    next.delete(row.id)
    badRowIds.value = next
  }
}

function removeRow(id: string): void {
  rows.value = rows.value.filter((r) => r.id !== id)
  if (rows.value.length === 0) rows.value.push(emptyRow(props.defaultScope ?? 'global'))
}

function handleSave(): void {
  if (mode.value === 'bulk') {
    const parsed = parseBulk(bulkText.value)
    rows.value = parsed.length > 0 ? parsed : [emptyRow(props.defaultScope ?? 'global')]
    mode.value = 'table'
  }
  const active = rows.value.filter((r) => r.key.trim() || r.value)
  if (active.length === 0) {
    errorMsg.value = t('bank.batchVarEmptyErr')
    return
  }

  const seen = new Set(props.existingKeys.map((k) => k.trim()))
  const invalid = new Set<string>()
  for (const row of active) {
    const key = row.key.trim()
    if (!key || !isValidEntityKey(key) || seen.has(`${row.scope}:${key}`) || (row.scope === 'global' && seen.has(key))) {
      invalid.add(row.id)
    } else {
      seen.add(`${row.scope}:${key}`)
    }
  }
  if (invalid.size > 0) {
    badRowIds.value = invalid
    errorMsg.value = t('bank.batchVarInvalidKeyErr')
    return
  }

  const created: BankVariableSpec[] = active.map((r) => {
    const key = r.key.trim()
    return {
      key,
      name: key,
      scope: r.scope,
      api_key: r.scope === 'api' ? (props.defaultApiKey ?? null) : null,
      value: r.value,
      is_secret: false,
      source: 'manual',
    }
  })
  emit('save', created)
  emit('close')
}
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="sm-modal-backdrop" @mousedown.self="emit('close')">
      <div class="sm-modal bvm-modal" role="dialog" aria-modal="true" :aria-label="t('bank.batchVarModalTitle')">
        <header class="sm-modal-header">
          <h3 class="sm-modal-title">{{ t('bank.batchVarModalTitle') }}</h3>
          <button type="button" class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm" @click="emit('close')">
            <X :size="14" />
          </button>
        </header>

        <div class="sm-modal-body bvm-body">
          <div class="bvm-toolbar">
            <div class="bvm-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                :aria-selected="mode === 'table'"
                class="bvm-tab"
                :class="{ 'is-active': mode === 'table' }"
                @click="switchMode('table')"
              >
                {{ t('bank.batchVarModeTable') }}
              </button>
              <button
                type="button"
                role="tab"
                :aria-selected="mode === 'bulk'"
                class="bvm-tab"
                :class="{ 'is-active': mode === 'bulk' }"
                @click="switchMode('bulk')"
              >
                {{ t('bank.batchVarModeBulk') }}
              </button>
            </div>
            <span class="bvm-count">{{ readyCount }}</span>
          </div>

          <div v-if="errorMsg" role="alert" class="sm-alert sm-alert--danger">
            <span>{{ errorMsg }}</span>
          </div>

          <div v-if="mode === 'table'" class="bvm-table-wrap sm-scroll">
            <table class="sm-table bvm-table">
              <thead>
                <tr>
                  <th class="bvm-col-key">{{ t('bank.batchVarKeyCol') }}</th>
                  <th class="bvm-col-val">{{ t('bank.batchVarValueCol') }}</th>
                  <th class="bvm-col-scope">{{ t('bank.batchVarScopeCol') }}</th>
                  <th class="bvm-col-act" />
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="row in displayRows"
                  :key="row.id"
                  :class="{ 'is-ghost': row.isGhost, 'is-invalid': badRowIds.has(row.id) }"
                >
                  <td>
                    <input
                      :id="`dbv-key-${row.id}`"
                      type="text"
                      class="sm-input sm-mono"
                      :class="{ 'bvm-invalid': badRowIds.has(row.id) }"
                      :value="row.key"
                      :placeholder="row.isGhost ? t('bank.batchVarGhostPH') : t('bank.varKeyPlaceholder')"
                      @input="onCellInput(row, 'key', ($event.target as HTMLInputElement).value)"
                    />
                  </td>
                  <td>
                    <VarInput
                      input-class="sm-input sm-mono"
                      :model-value="row.value"
                      :placeholder="t('bank.varValueLabel')"
                      scene="bank_var"
                      @update:model-value="onCellInput(row, 'value', $event)"
                    />
                  </td>
                  <td>
                    <SmSelect
                      :model-value="row.scope"
                      :options="scopeOptions"
                      @change="onCellInput(row, 'scope', $event)"
                    />
                  </td>
                  <td class="bvm-col-act">
                    <button
                      v-if="!row.isGhost"
                      type="button"
                      class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm sm-btn--danger"
                      @click="removeRow(row.id)"
                    >
                      <Trash2 :size="12" />
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div v-else class="bvm-bulk">
            <p class="bvm-hint">{{ t('bank.batchVarBulkHint') }}</p>
            <VarTextArea
              :model-value="bulkText"
              :rows="9"
              textarea-class="sm-textarea sm-mono"
              :placeholder="t('bank.batchVarBulkPH')"
              scene="bank_var"
              @update:model-value="bulkText = $event"
            />
          </div>
        </div>

        <footer class="sm-modal-footer">
          <button type="button" class="sm-btn sm-btn--sm" @click="emit('close')">
            {{ t('bank.batchVarCancelBtn') }}
          </button>
          <button type="button" class="sm-btn sm-btn--sm sm-btn--primary" @click="handleSave">
            <Check :size="13" />
            <span>{{ t('bank.batchVarSaveBtn', { n: readyCount }) }}</span>
          </button>
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.bvm-modal {
  width: min(780px, 94vw);
  max-height: 86vh;
  display: flex;
  flex-direction: column;
}

.bvm-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
}

.bvm-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.bvm-tabs {
  display: inline-flex;
  padding: 2px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
}

.bvm-tab {
  height: 24px;
  padding: 0 10px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--sm-wb-text-secondary);
  font-size: 12px;
  cursor: pointer;
}

.bvm-tab.is-active {
  background: var(--sm-wb-elevated);
  color: var(--sm-wb-text);
  font-weight: 600;
}

.bvm-count {
  font-size: 12px;
  color: var(--sm-wb-text-muted);
}

.bvm-table-wrap {
  max-height: 360px;
  overflow: auto;
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-md);
}

.bvm-table {
  width: 100%;
  table-layout: fixed;
}

.bvm-col-key { width: 30%; }
.bvm-col-val { width: 42%; }
.bvm-col-scope { width: 20%; }
.bvm-col-act { width: 40px; text-align: center; }

.bvm-table tr.is-ghost td {
  background: var(--sm-wb-panel-alt);
  opacity: 0.86;
}

.bvm-invalid {
  border-color: var(--sm-wb-danger) !important;
}

.bvm-bulk {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.bvm-hint {
  margin: 0;
  font-size: 12px;
  color: var(--sm-wb-text-secondary);
}
</style>

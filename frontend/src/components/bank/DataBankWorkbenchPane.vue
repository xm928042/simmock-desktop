<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  CheckCircle2,
  Database,
  KeyRound,
  Lock,
  Play,
  Plus,
  RefreshCw,
  Save,
  ShieldAlert,
  Terminal,
  Trash2,
  Variable,
} from 'lucide-vue-next'
import SmSelect from '../common/SmSelect.vue'
import VarInput from '../common/VarInput.vue'
import VarTextArea from '../common/VarTextArea.vue'
import BatchVarModal from './BatchVarModal.vue'
import type { SmSelectOption } from '../../utils/selectMenu.ts'

const COMMON_REDIS_COMMANDS = [
  'GET',
  'SET',
  'DEL',
  'EXISTS',
  'EXPIRE',
  'TTL',
  'INCR',
  'DECR',
  'HGET',
  'HSET',
  'HDEL',
  'HGETALL',
  'LPUSH',
  'RPUSH',
  'LPOP',
  'RPOP',
  'LRANGE',
  'SADD',
  'SMEMBERS',
  'ZADD',
  'ZRANGE',
  'MGET',
  'MSET',
  'PING',
]
import { useBankStore } from '../../stores/bank.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type {
  BankOperationSpec,
  BankOperationType,
  BankVariableScope,
  BankVariableSpec,
  CaptureRuleSpec,
  DataSourceSpec,
  DataSourceType,
  EnvironmentScope,
  JsonValue,
} from '../../types/host.ts'
import { cloneValue, computeApiKey } from '../../utils/apiDraft.ts'
import {
  bankVarSecretScope,
  createDefaultBankOperation,
  createDefaultBankVariable,
  createDefaultDataSource,
  defaultDatasourceSecretRef,
  defaultPortForDbType,
  isValidEntityKey,
  parseSecretRefCandidates,
  parseSecretRefTarget,
} from '../../utils/envBankDraft.ts'
import { formatHostError } from '../../utils/hostError.ts'
import { scenarioApiKey } from '../../utils/scenarioDraft.ts'

type BankSubTab = 'datasources' | 'variables' | 'operations'
type VarScopeFilter = 'all' | BankVariableScope

interface VarCompositeId {
  scope: BankVariableScope
  api_key: string | null
  key: string
}

const { t } = useI18n()

const dsDbTypeOptions: readonly SmSelectOption[] = [
  { value: 'mysql', label: 'MySQL' },
  { value: 'postgres', label: 'PostgreSQL' },
  { value: 'sqlite', label: 'SQLite' },
  { value: 'redis', label: 'Redis' },
]

const dsScopeOptions = computed<SmSelectOption[]>(() => [
  { value: 'local', label: t('bank.dsScopeLocal') },
  { value: 'server', label: t('bank.dsScopeServer') },
])

const varScopeOptions = computed<SmSelectOption[]>(() => [
  { value: 'global', label: t('bank.varScopeGlobal') },
  { value: 'api', label: t('bank.varScopeApi') },
  { value: 'scenario', label: t('bank.varScopeScenario') },
])

const varApiKeyOptions = computed<SmSelectOption[]>(() => [
  { value: '', label: t('bank.varApiKeySelectPlaceholder') },
  ...apiKeySuggestions.value.map((opt) => ({
    value: opt.value,
    label: opt.label,
  })),
])

const opTypeOptions: readonly SmSelectOption[] = [
  { value: 'db_query', label: 'db_query (SQL)' },
  { value: 'redis_cmd', label: 'redis_cmd (Redis)' },
]

const opDatasourceOptions = computed<SmSelectOption[]>(() => {
  const opts: SmSelectOption[] = []
  if (datasources.value.length === 0) {
    opts.push({ value: '', label: t('bank.opNoDatasourcesHint') })
  }
  const currentKey = selectedOp.value?.datasource_key
  if (currentKey && !datasourceExistsForSelectedOp.value) {
    opts.push({
      value: currentKey,
      label: t('bank.opDatasourceMissingOption', { key: currentKey }),
    })
  }
  for (const ds of datasources.value) {
    opts.push({
      value: ds.key,
      label: `${ds.name || ds.key} (${ds.key} · ${ds.db_type})`,
    })
  }
  return opts
})
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()
const bank = useBankStore()

const activeSubTab = ref<BankSubTab>('datasources')
const saveNotice = ref('')
const saveActionError = ref('')

// =============================================================================
// Shared Validation & Composite Helpers
// =============================================================================

function makeVarCompositeKey(
  v: Pick<BankVariableSpec, 'scope' | 'api_key' | 'key'>,
): string {
  const apiPart = v.scope === 'api' ? (v.api_key?.trim() ?? '') : ''
  return `${v.scope}\0${apiPart}\0${v.key.trim()}`
}

function normalizeVarComposite(
  v: Pick<BankVariableSpec, 'scope' | 'api_key' | 'key'>,
): VarCompositeId {
  return {
    scope: v.scope,
    api_key: v.scope === 'api' ? v.api_key?.trim() || null : null,
    key: v.key.trim(),
  }
}

const datasources = computed<DataSourceSpec[]>(() => workspace.activeBank.datasources)
const bankVariables = computed<BankVariableSpec[]>(() => workspace.activeBank.variables)
const bankOperations = computed<BankOperationSpec[]>(() => workspace.activeBank.operations)

// =============================================================================
// Sub-Tab 1: Datasources State & Actions
// =============================================================================

let dsSecretOpSeq = 0

const selectedDsKey = ref<string | null>(null)
const committedDsKey = ref('')
const draftDsKey = ref('')
const dsKeyError = ref('')
const dsPortText = ref('')
const dsPortError = ref('')

// Ephemeral Keychain password input (NEVER persisted; wiped in finally/unmount/selection change).
const dsSecretPasswordInput = ref('')
const dsSecretBusy = ref(false)
const dsNotice = ref('')
const dsError = ref('')

const selectedDs = computed<DataSourceSpec | null>(() => {
  if (datasources.value.length === 0) return null
  if (selectedDsKey.value) {
    const match = datasources.value.find((ds) => ds.key === selectedDsKey.value)
    if (match) return match
  }
  return datasources.value[0] ?? null
})

const isReadOnlyDs = computed<boolean>(() => Boolean(selectedDs.value?.managed_by_server))

const selectedDsSecretCandidates = computed(() => {
  const raw = selectedDs.value?.secret_ref?.trim() ?? ''
  if (!raw) return []
  return parseSecretRefCandidates(raw)
})

const selectedDsSecretStatus = computed<
  'none' | 'invalid' | 'stored' | 'missing' | 'server_managed'
>(() => {
  const raw = selectedDs.value?.secret_ref?.trim() ?? ''
  if (!raw) return 'none'
  const candidates = selectedDsSecretCandidates.value
  if (candidates.length === 0) {
    return isReadOnlyDs.value ? 'server_managed' : 'invalid'
  }
  const found = candidates.some((candidate) =>
    (workspace.secretKeyCache[candidate.scope] ?? []).includes(candidate.key),
  )
  return found ? 'stored' : 'missing'
})

const selectedDsHealth = computed(() => {
  const ds = selectedDs.value
  if (!ds) return null
  return bank.healthByKey[ds.key] ?? null
})

const selectedDsTestError = computed(() => {
  const ds = selectedDs.value
  if (!ds) return null
  return bank.testErrorByKey[ds.key] ?? null
})

const isTestingSelectedDs = computed<boolean>(() => {
  const ds = selectedDs.value
  if (!ds) return false
  return Boolean(bank.testingByKey[ds.key])
})

function wipeDsSecretBuffer(): void {
  dsSecretPasswordInput.value = ''
}

function loadDatasourceIntoEditor(ds: DataSourceSpec | null): void {
  dsSecretOpSeq += 1
  dsSecretBusy.value = false
  wipeDsSecretBuffer()
  dsKeyError.value = ''
  dsPortError.value = ''
  if (!ds) {
    selectedDsKey.value = null
    committedDsKey.value = ''
    draftDsKey.value = ''
    dsPortText.value = ''
    return
  }
  selectedDsKey.value = ds.key
  committedDsKey.value = ds.key
  draftDsKey.value = ds.key
  dsPortText.value = ds.port !== null && ds.port !== undefined ? String(ds.port) : ''
}

function selectDatasource(key: string): void {
  dsNotice.value = ''
  dsError.value = ''
  const target = datasources.value.find((item) => item.key === key) ?? null
  loadDatasourceIntoEditor(target)
}

function validateDsKeyCandidate(rawKey: string, currentCommittedKey: string): string {
  const trimmed = rawKey.trim()
  if (!isValidEntityKey(trimmed)) {
    return t('bank.dsKeyInvalid')
  }
  const collision = datasources.value.some(
    (item) => item.key !== currentCommittedKey && item.key === trimmed,
  )
  if (collision) {
    return t('bank.dsKeyInvalid')
  }
  return ''
}

function handleDsKeyInput(): void {
  dsNotice.value = ''
  dsError.value = ''
  dsKeyError.value = validateDsKeyCandidate(draftDsKey.value, committedDsKey.value)
}

function commitDsKeyRename(): boolean {
  const ds = selectedDs.value
  if (!ds || ds.managed_by_server) return true
  const origKey = committedDsKey.value || ds.key
  const nextKey = draftDsKey.value.trim()
  const err = validateDsKeyCandidate(nextKey, origKey)
  dsKeyError.value = err
  if (err) return false
  if (nextKey === origKey) {
    draftDsKey.value = nextKey
    return true
  }
  const nextSpec = cloneValue(ds)
  nextSpec.key = nextKey
  const updated = workspace.upsertDatasource(nextSpec, origKey)
  if (!updated) {
    dsKeyError.value = t('bank.dsKeyInvalid')
    return false
  }
  committedDsKey.value = updated.key
  selectedDsKey.value = updated.key
  draftDsKey.value = updated.key
  return true
}

function updateSelectedDatasource(mutator: (draft: DataSourceSpec) => void): void {
  const ds = selectedDs.value
  if (!ds || ds.managed_by_server) return
  dsNotice.value = ''
  dsError.value = ''
  const next = cloneValue(ds)
  mutator(next)
  workspace.upsertDatasource(next, ds.key)
}

function handleDsDbTypeChange(nextType: DataSourceType): void {
  const ds = selectedDs.value
  if (!ds || ds.managed_by_server || ds.db_type === nextType) return
  const prevDefault = defaultPortForDbType(ds.db_type)
  const nextDefault = defaultPortForDbType(nextType)
  updateSelectedDatasource((next) => {
    next.db_type = nextType
    if (nextType === 'sqlite') {
      next.port = null
      dsPortText.value = ''
      dsPortError.value = ''
    } else if (next.port === null || next.port === prevDefault) {
      next.port = nextDefault
      dsPortText.value = nextDefault !== null ? String(nextDefault) : ''
      dsPortError.value = ''
    }
  })
}

function handleDsPortInput(raw: string): void {
  dsPortText.value = raw
  const ds = selectedDs.value
  if (!ds || ds.managed_by_server || ds.db_type === 'sqlite') return
  const trimmed = raw.trim()
  if (!trimmed) {
    dsPortError.value = ''
    updateSelectedDatasource((next) => {
      next.port = null
    })
    return
  }
  if (!/^\d+$/.test(trimmed)) {
    dsPortError.value = t('bank.dsPortInvalid')
    return
  }
  const parsed = Number(trimmed)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    dsPortError.value = t('bank.dsPortInvalid')
    return
  }
  dsPortError.value = ''
  updateSelectedDatasource((next) => {
    next.port = parsed
  })
}

function handleAddDatasource(): void {
  dsNotice.value = ''
  dsError.value = ''
  const created = createDefaultDataSource(
    'mysql',
    'local',
    datasources.value.map((item) => item.key),
  )
  const inserted = workspace.upsertDatasource(created)
  if (inserted) {
    loadDatasourceIntoEditor(inserted)
  }
}

function handleDeleteDatasource(ds: DataSourceSpec): void {
  if (ds.managed_by_server) return
  if (
    typeof window !== 'undefined' &&
    !window.confirm(t('bank.confirmDeleteDatasource', { name: ds.name || ds.key, key: ds.key }))
  ) {
    return
  }
  dsNotice.value = ''
  dsError.value = ''
  const deleted = workspace.deleteDatasource(ds.key)
  if (deleted && selectedDsKey.value === ds.key) {
    loadDatasourceIntoEditor(datasources.value[0] ?? null)
  }
}

function handleFillDefaultDsSecretRef(): void {
  const ds = selectedDs.value
  if (!ds || ds.managed_by_server) return
  const keyForRef = committedDsKey.value || ds.key
  updateSelectedDatasource((next) => {
    next.secret_ref = defaultDatasourceSecretRef(keyForRef)
  })
}

async function refreshCandidateScopes(
  candidates: Array<{ scope: string; key: string }>,
): Promise<void> {
  const uniqueScopes = new Set(candidates.map((item) => item.scope))
  await Promise.all(Array.from(uniqueScopes).map((scope) => workspace.refreshSecretKeys(scope)))
}

async function handleSaveDsPassword(): Promise<void> {
  const ds = selectedDs.value
  if (!ds || ds.managed_by_server || dsSecretBusy.value) return
  const rawRef = ds.secret_ref?.trim() ?? ''
  const password = dsSecretPasswordInput.value
  if (!password) return

  dsNotice.value = ''
  dsError.value = ''
  if (rawRef.startsWith('env://')) {
    dsError.value = t('bank.dsSecretReadonlyRefErr')
    wipeDsSecretBuffer()
    return
  }
  const target = parseSecretRefTarget(rawRef)
  if (!target) {
    dsError.value = t('bank.dsSecretInvalidRefErr')
    wipeDsSecretBuffer()
    return
  }

  const seq = ++dsSecretOpSeq
  const opWsId = workspace.activeWorkspaceId
  const opDsKey = ds.key
  const candidates = parseSecretRefCandidates(rawRef)
  dsSecretBusy.value = true
  try {
    await workspace.setSecretValue(target.scope, target.key, password)
    if (
      seq !== dsSecretOpSeq ||
      workspace.activeWorkspaceId !== opWsId ||
      selectedDs.value?.key !== opDsKey
    ) {
      return
    }
    if (workspace.lastError) {
      dsError.value = formatHostError(workspace.lastError, workbench.locale)
      return
    }
    await refreshCandidateScopes(candidates)
    if (
      seq !== dsSecretOpSeq ||
      workspace.activeWorkspaceId !== opWsId ||
      selectedDs.value?.key !== opDsKey
    ) {
      return
    }
    dsNotice.value = t('bank.dsSecretSavedMsg', { scope: target.scope, key: target.key })
  } finally {
    // Immediately wipe plaintext password from memory.
    wipeDsSecretBuffer()
    if (seq === dsSecretOpSeq) {
      dsSecretBusy.value = false
    }
  }
}

async function handleDeleteDsPassword(): Promise<void> {
  const ds = selectedDs.value
  if (!ds || ds.managed_by_server || dsSecretBusy.value) return
  const rawRef = ds.secret_ref?.trim() ?? ''

  dsNotice.value = ''
  dsError.value = ''
  if (rawRef.startsWith('env://')) {
    dsError.value = t('bank.dsSecretReadonlyRefErr')
    return
  }
  const target = parseSecretRefTarget(rawRef)
  if (!target) {
    dsError.value = t('bank.dsSecretInvalidRefErr')
    return
  }

  const seq = ++dsSecretOpSeq
  const opWsId = workspace.activeWorkspaceId
  const opDsKey = ds.key
  const candidates = parseSecretRefCandidates(rawRef)
  dsSecretBusy.value = true
  try {
    const ok = await workspace.deleteSecretValue(target.scope, target.key)
    if (
      seq !== dsSecretOpSeq ||
      workspace.activeWorkspaceId !== opWsId ||
      selectedDs.value?.key !== opDsKey
    ) {
      return
    }
    if (!ok && workspace.lastError) {
      dsError.value = formatHostError(workspace.lastError, workbench.locale)
      return
    }
    await refreshCandidateScopes(candidates)
    if (
      seq !== dsSecretOpSeq ||
      workspace.activeWorkspaceId !== opWsId ||
      selectedDs.value?.key !== opDsKey
    ) {
      return
    }
    dsNotice.value = t('bank.dsSecretDeletedMsg', { scope: target.scope, key: target.key })
  } finally {
    wipeDsSecretBuffer()
    if (seq === dsSecretOpSeq) {
      dsSecretBusy.value = false
    }
  }
}

// =============================================================================
// Sub-Tab 2: Variables State & Actions
// =============================================================================

let varSecretOpSeq = 0

const varScopeFilter = ref<VarScopeFilter>('all')
const selectedVarId = ref<string | null>(null)
const committedVarComp = ref<VarCompositeId | null>(null)
const draftVarKey = ref('')
const varKeyError = ref('')

// Ephemeral Keychain value input (NEVER persisted; wiped in finally/unmount/selection change).
const varSecretValueInput = ref('')
const varSecretBusy = ref(false)
const varNotice = ref('')
const varError = ref('')

const filteredVariables = computed<BankVariableSpec[]>(() => {
  if (varScopeFilter.value === 'all') return bankVariables.value
  return bankVariables.value.filter((item) => item.scope === varScopeFilter.value)
})

const selectedVariable = computed<BankVariableSpec | null>(() => {
  const list = filteredVariables.value
  if (list.length === 0) return null
  if (selectedVarId.value) {
    const match = list.find((item) => makeVarCompositeKey(item) === selectedVarId.value)
    if (match) return match
  }
  return list[0] ?? null
})

const bankSecretKeys = computed<string[]>(
  () => workspace.secretKeyCache[bankVarSecretScope()] ?? [],
)

const isSelectedVarSecretStored = computed<boolean>(() => {
  const item = selectedVariable.value
  if (!item || !item.is_secret || varKeyError.value) return false
  return bankSecretKeys.value.includes(item.key.trim())
})

const apiKeySuggestions = computed<Array<{ value: string; label: string }>>(() => {
  const seen = new Set<string>()
  const options: Array<{ value: string; label: string }> = []
  for (const api of workspace.activeApis) {
    const canonical = computeApiKey(api)
    const scenarioKey = scenarioApiKey(api)
    const displayName = api.name.trim() || api.path
    if (canonical && !seen.has(canonical)) {
      seen.add(canonical)
      options.push({ value: canonical, label: `${displayName} (${canonical})` })
    }
    if (scenarioKey && !seen.has(scenarioKey)) {
      seen.add(scenarioKey)
      options.push({ value: scenarioKey, label: `${displayName} (${scenarioKey})` })
    }
  }
  return options
})

function wipeVarSecretBuffer(): void {
  varSecretValueInput.value = ''
}

function loadVariableIntoEditor(item: BankVariableSpec | null): void {
  varSecretOpSeq += 1
  varSecretBusy.value = false
  wipeVarSecretBuffer()
  varKeyError.value = ''
  if (!item) {
    selectedVarId.value = null
    committedVarComp.value = null
    draftVarKey.value = ''
    return
  }
  selectedVarId.value = makeVarCompositeKey(item)
  committedVarComp.value = normalizeVarComposite(item)
  draftVarKey.value = item.key
}

function selectVariable(item: BankVariableSpec): void {
  varNotice.value = ''
  varError.value = ''
  loadVariableIntoEditor(item)
}

function handleSetVarScopeFilter(mode: VarScopeFilter): void {
  if (varScopeFilter.value === mode) return
  varNotice.value = ''
  varError.value = ''
  if (selectedVariable.value && draftVarKey.value.trim() !== committedVarComp.value?.key) {
    commitVarKeyRename()
  }
  const prevId = selectedVariable.value ? makeVarCompositeKey(selectedVariable.value) : null
  varScopeFilter.value = mode
  const nextList = filteredVariables.value
  if (!prevId || !nextList.some((item) => makeVarCompositeKey(item) === prevId)) {
    loadVariableIntoEditor(nextList[0] ?? null)
  }
}

function hasVarCompositeCollision(
  candidate: VarCompositeId,
  excludingComp: VarCompositeId | null,
): boolean {
  const candidateId = makeVarCompositeKey(candidate)
  const excludingId = excludingComp ? makeVarCompositeKey(excludingComp) : null
  return bankVariables.value.some((existing) => {
    const existingId = makeVarCompositeKey(existing)
    if (excludingId && existingId === excludingId) return false
    return existingId === candidateId
  })
}

function validateVarKeyCandidate(
  rawKey: string,
  targetScope: BankVariableScope,
  targetApiKey: string | null,
  origComp: VarCompositeId | null,
): string {
  const trimmed = rawKey.trim()
  if (!isValidEntityKey(trimmed)) {
    return t('bank.varKeyInvalid')
  }
  const candidate: VarCompositeId = {
    scope: targetScope,
    api_key: targetScope === 'api' ? targetApiKey?.trim() || null : null,
    key: trimmed,
  }
  if (hasVarCompositeCollision(candidate, origComp)) {
    return t('bank.varKeyInvalid')
  }
  return ''
}

function handleVarKeyInput(): void {
  varNotice.value = ''
  varError.value = ''
  const item = selectedVariable.value
  const orig = committedVarComp.value ?? (item ? normalizeVarComposite(item) : null)
  if (!item || !orig) return
  varKeyError.value = validateVarKeyCandidate(
    draftVarKey.value,
    item.scope,
    item.api_key,
    orig,
  )
}

function commitVarKeyRename(): boolean {
  const item = selectedVariable.value
  if (!item) return true
  const orig = committedVarComp.value ?? normalizeVarComposite(item)
  const nextKey = draftVarKey.value.trim()
  const err = validateVarKeyCandidate(nextKey, item.scope, item.api_key, orig)
  varKeyError.value = err
  if (err) return false
  if (nextKey === orig.key) {
    draftVarKey.value = nextKey
    return true
  }
  const nextSpec = cloneValue(item)
  nextSpec.key = nextKey
  const updated = workspace.upsertBankVariable(nextSpec, orig)
  if (!updated) {
    varKeyError.value = t('bank.varKeyInvalid')
    return false
  }
  committedVarComp.value = normalizeVarComposite(updated)
  selectedVarId.value = makeVarCompositeKey(updated)
  draftVarKey.value = updated.key
  return true
}

function updateSelectedVariable(mutator: (draft: BankVariableSpec) => void): boolean {
  const item = selectedVariable.value
  if (!item) return false
  varNotice.value = ''
  varError.value = ''
  const orig = committedVarComp.value ?? normalizeVarComposite(item)
  const next = cloneValue(item)
  mutator(next)
  if (next.is_secret) {
    next.value = null
  }
  const nextComp = normalizeVarComposite(next)
  if (hasVarCompositeCollision(nextComp, orig)) {
    varKeyError.value = t('bank.varKeyInvalid')
    return false
  }
  const updated = workspace.upsertBankVariable(next, orig)
  if (!updated) {
    varKeyError.value = t('bank.varKeyInvalid')
    return false
  }
  varKeyError.value = ''
  committedVarComp.value = normalizeVarComposite(updated)
  selectedVarId.value = makeVarCompositeKey(updated)
  if (varScopeFilter.value !== 'all' && updated.scope !== varScopeFilter.value) {
    varScopeFilter.value = updated.scope
  }
  return true
}

function applyVarScope(nextScope: BankVariableScope): void {
  const item = selectedVariable.value
  if (!item || item.scope === nextScope) return
  const defaultApiKey =
    nextScope === 'api'
      ? (item.api_key?.trim() || apiKeySuggestions.value[0]?.value || null)
      : null
  updateSelectedVariable((next) => {
    next.scope = nextScope
    next.api_key = defaultApiKey
  })
}

function applyVarApiKey(nextApiKey: string): boolean {
  const item = selectedVariable.value
  if (!item || item.scope !== 'api') return true
  const clean = nextApiKey.trim() || null
  return updateSelectedVariable((next) => {
    next.api_key = clean
  })
}

function handleVarApiKeyChange(event: Event): void {
  const el = event.target as HTMLInputElement
  const item = selectedVariable.value
  if (!item || item.scope !== 'api') return
  const prevApiKey = item.api_key ?? ''
  if (!applyVarApiKey(el.value)) {
    el.value = prevApiKey
  }
}

function handleVarSecretToggle(checked: boolean): void {
  wipeVarSecretBuffer()
  const ok = updateSelectedVariable((next) => {
    next.is_secret = checked
    next.value = checked ? null : (next.value ?? '')
  })
  if (ok && checked && workspace.activeWorkspaceId) {
    void workspace.refreshSecretKeys(bankVarSecretScope())
  }
}

const batchVarModalOpen = ref(false)
const batchVarExistingKeys = computed(() =>
  bankVariables.value.map((item) => `${item.scope}:${item.key}`),
)

function handleBatchAddVariables(items: BankVariableSpec[]): void {
  varNotice.value = ''
  varError.value = ''
  let lastInserted: BankVariableSpec | null = null
  for (const item of items) {
    const inserted = workspace.upsertBankVariable(item)
    if (inserted) lastInserted = inserted
  }
  if (lastInserted) {
    loadVariableIntoEditor(lastInserted)
    varNotice.value = t('bank.batchVarAddedMsg', { n: items.length })
  }
}

function handleAddVariable(): void {
  varNotice.value = ''
  varError.value = ''
  const existingKeys = bankVariables.value.map((item) => item.key)
  const created = createDefaultBankVariable(existingKeys)
  if (varScopeFilter.value !== 'all') {
    created.scope = varScopeFilter.value
    if (created.scope === 'api') {
      created.api_key = apiKeySuggestions.value[0]?.value ?? null
    }
  }
  const inserted = workspace.upsertBankVariable(created)
  if (inserted) {
    loadVariableIntoEditor(inserted)
  }
}

function handleDeleteVariable(item: BankVariableSpec): void {
  if (
    typeof window !== 'undefined' &&
    !window.confirm(t('bank.confirmDeleteVariable', { name: item.name || item.key, key: item.key }))
  ) {
    return
  }
  varNotice.value = ''
  varError.value = ''
  const targetComp = normalizeVarComposite(item)
  const deleted = workspace.deleteBankVariable(
    targetComp.scope,
    targetComp.api_key,
    targetComp.key,
  )
  if (deleted && selectedVarId.value === makeVarCompositeKey(item)) {
    loadVariableIntoEditor(filteredVariables.value[0] ?? null)
  }
}

async function handleSaveVarSecret(): Promise<void> {
  const item = selectedVariable.value
  if (!item || !item.is_secret || varSecretBusy.value) return
  if (!commitVarKeyRename() || varKeyError.value) {
    varError.value = t('bank.varSecretFixKeyFirst')
    return
  }
  const committed = selectedVariable.value
  if (!committed || !committed.is_secret) return
  const val = varSecretValueInput.value
  if (!val) return

  const seq = ++varSecretOpSeq
  const opWsId = workspace.activeWorkspaceId
  const opVarComposite = makeVarCompositeKey(committed)
  const key = committed.key.trim()
  const scope = bankVarSecretScope()
  varNotice.value = ''
  varError.value = ''
  varSecretBusy.value = true
  try {
    await workspace.setSecretValue(scope, key, val)
    if (
      seq !== varSecretOpSeq ||
      workspace.activeWorkspaceId !== opWsId ||
      !selectedVariable.value ||
      makeVarCompositeKey(selectedVariable.value) !== opVarComposite ||
      !selectedVariable.value.is_secret
    ) {
      return
    }
    if (workspace.lastError) {
      varError.value = formatHostError(workspace.lastError, workbench.locale)
      return
    }
    varNotice.value = t('bank.varSecretSavedMsg', { key })
  } finally {
    // Always wipe plaintext secret immediately.
    wipeVarSecretBuffer()
    if (seq === varSecretOpSeq) {
      varSecretBusy.value = false
    }
  }
}

async function handleDeleteVarSecret(): Promise<void> {
  const item = selectedVariable.value
  if (!item || !item.is_secret || varSecretBusy.value) return
  if (!commitVarKeyRename() || varKeyError.value) {
    varError.value = t('bank.varSecretFixKeyFirst')
    return
  }
  const committed = selectedVariable.value
  if (!committed || !committed.is_secret) return

  const seq = ++varSecretOpSeq
  const opWsId = workspace.activeWorkspaceId
  const opVarComposite = makeVarCompositeKey(committed)
  const key = committed.key.trim()
  const scope = bankVarSecretScope()
  varNotice.value = ''
  varError.value = ''
  varSecretBusy.value = true
  try {
    const ok = await workspace.deleteSecretValue(scope, key)
    if (
      seq !== varSecretOpSeq ||
      workspace.activeWorkspaceId !== opWsId ||
      !selectedVariable.value ||
      makeVarCompositeKey(selectedVariable.value) !== opVarComposite ||
      !selectedVariable.value.is_secret
    ) {
      return
    }
    if (!ok && workspace.lastError) {
      varError.value = formatHostError(workspace.lastError, workbench.locale)
      return
    }
    varNotice.value = t('bank.varSecretDeletedMsg', { key })
  } finally {
    wipeVarSecretBuffer()
    if (seq === varSecretOpSeq) {
      varSecretBusy.value = false
    }
  }
}

function isBankVarSecretStored(item: BankVariableSpec): boolean {
  return item.is_secret && bankSecretKeys.value.includes(item.key.trim())
}

// =============================================================================
// Sub-Tab 3: Operations State, Runner & Result Preview
// =============================================================================

const selectedOpKey = ref<string | null>(null)
const committedOpKey = ref('')
const draftOpKey = ref('')
const opKeyError = ref('')
const opTimeoutText = ref('3000')
const opTimeoutError = ref('')
const opMaxRowsText = ref('')
const opMaxRowsError = ref('')
const opVarsError = ref('')
const opRunPreError = ref('')
const opResultViewMode = ref<'formatted' | 'raw'>('formatted')

const selectedOp = computed<BankOperationSpec | null>(() => {
  if (bankOperations.value.length === 0) return null
  if (selectedOpKey.value) {
    const match = bankOperations.value.find((op) => op.key === selectedOpKey.value)
    if (match) return match
  }
  return bankOperations.value[0] ?? null
})

const selectedOpVarsDraft = computed<string>(() => {
  const op = selectedOp.value
  if (!op) return '{}'
  return bank.opVarsDraftByKey[op.key] ?? '{}'
})

const selectedOpResult = computed(() => {
  const op = selectedOp.value
  if (!op) return null
  return bank.execResultByKey[op.key] ?? null
})

const selectedOpExecError = computed(() => {
  const op = selectedOp.value
  if (!op) return null
  return bank.execErrorByKey[op.key] ?? null
})

const isExecutingSelectedOp = computed<boolean>(() => {
  const op = selectedOp.value
  if (!op) return false
  return Boolean(bank.executingByKey[op.key])
})

const datasourceExistsForSelectedOp = computed<boolean>(() => {
  const op = selectedOp.value
  if (!op) return true
  return datasources.value.some((ds) => ds.key === op.datasource_key)
})

const capturedVarEntries = computed<Array<[string, JsonValue]>>(() => {
  const res = selectedOpResult.value
  if (!res) return []
  return Object.entries(res.captured_vars ?? {})
})

function loadOperationIntoEditor(op: BankOperationSpec | null): void {
  opKeyError.value = ''
  opTimeoutError.value = ''
  opMaxRowsError.value = ''
  opVarsError.value = ''
  opRunPreError.value = ''
  if (!op) {
    selectedOpKey.value = null
    committedOpKey.value = ''
    draftOpKey.value = ''
    opTimeoutText.value = '3000'
    opMaxRowsText.value = ''
    return
  }
  selectedOpKey.value = op.key
  committedOpKey.value = op.key
  draftOpKey.value = op.key
  opTimeoutText.value = String(op.timeout_ms)
  opMaxRowsText.value =
    op.max_rows !== null && op.max_rows !== undefined ? String(op.max_rows) : ''
  const parsedDraft = parseRuntimeVarsJson(bank.opVarsDraftByKey[op.key] ?? '{}')
  opVarsError.value = parsedDraft.ok ? '' : parsedDraft.error
}

function selectOperation(key: string): void {
  const target = bankOperations.value.find((item) => item.key === key) ?? null
  loadOperationIntoEditor(target)
}

function validateOpKeyCandidate(rawKey: string, currentCommittedKey: string): string {
  const trimmed = rawKey.trim()
  if (!isValidEntityKey(trimmed)) {
    return t('bank.opKeyInvalid')
  }
  const collision = bankOperations.value.some(
    (item) => item.key !== currentCommittedKey && item.key === trimmed,
  )
  if (collision) {
    return t('bank.opKeyInvalid')
  }
  return ''
}

function handleOpKeyInput(): void {
  opRunPreError.value = ''
  opKeyError.value = validateOpKeyCandidate(draftOpKey.value, committedOpKey.value)
}

function commitOpKeyRename(): boolean {
  const op = selectedOp.value
  if (!op) return true
  const origKey = committedOpKey.value || op.key
  const nextKey = draftOpKey.value.trim()
  const err = validateOpKeyCandidate(nextKey, origKey)
  opKeyError.value = err
  if (err) return false
  if (nextKey === origKey) {
    draftOpKey.value = nextKey
    return true
  }
  const existingVarsDraft = bank.opVarsDraftByKey[origKey]
  const nextSpec = cloneValue(op)
  nextSpec.key = nextKey
  const updated = workspace.upsertBankOperation(nextSpec, origKey)
  if (!updated) {
    opKeyError.value = t('bank.opKeyInvalid')
    return false
  }
  if (existingVarsDraft !== undefined) {
    bank.setOpVarsDraft(updated.key, existingVarsDraft)
  }
  committedOpKey.value = updated.key
  selectedOpKey.value = updated.key
  draftOpKey.value = updated.key
  return true
}

function updateSelectedOperation(mutator: (draft: BankOperationSpec) => void): void {
  const op = selectedOp.value
  if (!op) return
  opRunPreError.value = ''
  const next = cloneValue(op)
  mutator(next)
  workspace.upsertBankOperation(next, op.key)
}

function handleOpTypeChange(nextType: BankOperationType): void {
  const op = selectedOp.value
  if (!op || op.op_type === nextType) return
  updateSelectedOperation((next) => {
    next.op_type = nextType
    if (nextType === 'db_query') {
      next.sql_text = next.sql_text ?? 'SELECT 1 AS ok'
      if (next.max_rows === null || next.max_rows === undefined) {
        next.max_rows = 100
        opMaxRowsText.value = '100'
      }
    } else {
      next.redis_command = next.redis_command ?? 'GET'
      next.redis_args = next.redis_args ?? ['sample:key']
    }
  })
}

function handleOpTimeoutInput(raw: string): void {
  opTimeoutText.value = raw
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    opTimeoutError.value = t('bank.validationInvalidTimeout', {
      key: committedOpKey.value || selectedOp.value?.key || '',
    })
    return
  }
  const parsed = Number(trimmed)
  if (!Number.isInteger(parsed) || parsed < 100 || parsed > 60000) {
    opTimeoutError.value = t('bank.validationInvalidTimeout', {
      key: committedOpKey.value || selectedOp.value?.key || '',
    })
    return
  }
  opTimeoutError.value = ''
  updateSelectedOperation((next) => {
    next.timeout_ms = parsed
  })
}

function handleOpMaxRowsInput(raw: string): void {
  opMaxRowsText.value = raw
  const trimmed = raw.trim()
  if (!trimmed) {
    opMaxRowsError.value = ''
    updateSelectedOperation((next) => {
      next.max_rows = null
    })
    return
  }
  if (!/^\d+$/.test(trimmed)) {
    opMaxRowsError.value = t('bank.opMaxRowsInvalid')
    return
  }
  const parsed = Number(trimmed)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    opMaxRowsError.value = t('bank.opMaxRowsInvalid')
    return
  }
  opMaxRowsError.value = ''
  updateSelectedOperation((next) => {
    next.max_rows = parsed
  })
}

function handleAddOperation(opType: BankOperationType): void {
  const defaultDsKey =
    opType === 'redis_cmd'
      ? (datasources.value.find((ds) => ds.db_type === 'redis')?.key ??
        datasources.value[0]?.key ??
        '')
      : (datasources.value.find((ds) => ds.db_type !== 'redis')?.key ??
        datasources.value[0]?.key ??
        '')
  const created = createDefaultBankOperation(
    opType,
    defaultDsKey,
    bankOperations.value.map((item) => item.key),
  )
  const inserted = workspace.upsertBankOperation(created)
  if (inserted) {
    loadOperationIntoEditor(inserted)
  }
}

function handleDeleteOperation(op: BankOperationSpec): void {
  if (
    typeof window !== 'undefined' &&
    !window.confirm(t('bank.confirmDeleteOp', { name: op.name || op.key, key: op.key }))
  ) {
    return
  }
  const deleted = workspace.deleteBankOperation(op.key)
  if (deleted && selectedOpKey.value === op.key) {
    loadOperationIntoEditor(bankOperations.value[0] ?? null)
  }
}

function handleAddRedisArg(): void {
  updateSelectedOperation((next) => {
    const args = [...(next.redis_args ?? [])]
    args.push('')
    next.redis_args = args
  })
}

function handleUpdateRedisArg(idx: number, val: string): void {
  updateSelectedOperation((next) => {
    const args = [...(next.redis_args ?? [])]
    args[idx] = val
    next.redis_args = args
  })
}

function handleMoveRedisArg(idx: number, delta: -1 | 1): void {
  updateSelectedOperation((next) => {
    const args = [...(next.redis_args ?? [])]
    const target = idx + delta
    if (target < 0 || target >= args.length) return
    const [moved] = args.splice(idx, 1)
    args.splice(target, 0, moved)
    next.redis_args = args
  })
}

function handleRemoveRedisArg(idx: number): void {
  updateSelectedOperation((next) => {
    const args = [...(next.redis_args ?? [])]
    args.splice(idx, 1)
    next.redis_args = args
  })
}

function handleAddCaptureRule(): void {
  updateSelectedOperation((next) => {
    const rules: CaptureRuleSpec[] = [...next.capture_rules, { var: '', path: '$.rows[0].id' }]
    next.capture_rules = rules
  })
}

function handleUpdateCaptureRule(idx: number, field: 'var' | 'path', value: string): void {
  updateSelectedOperation((next) => {
    const rules = next.capture_rules.map((r, i) => (i === idx ? { ...r, [field]: value } : r))
    next.capture_rules = rules
  })
}

function handleRemoveCaptureRule(idx: number): void {
  updateSelectedOperation((next) => {
    next.capture_rules = next.capture_rules.filter((_, i) => i !== idx)
  })
}

function parseRuntimeVarsJson(
  raw: string,
): { ok: true; vars: Record<string, JsonValue> } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { ok: true, vars: {} }
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: t('bank.opRuntimeVarsInvalid') }
    }
    return { ok: true, vars: parsed as Record<string, JsonValue> }
  } catch {
    return { ok: false, error: t('bank.opRuntimeVarsInvalid') }
  }
}

function handleOpVarsInput(raw: string): void {
  const op = selectedOp.value
  if (!op) return
  bank.setOpVarsDraft(op.key, raw)
  const parsed = parseRuntimeVarsJson(raw)
  opVarsError.value = parsed.ok ? '' : parsed.error
}

// =============================================================================
// Global Data Bank Validation & Disk Persistence Gate
// =============================================================================

const bankValidationErrors = computed<string[]>(() => {
  const errors: string[] = []

  const seenDsKeys = new Set<string>()
  for (const ds of datasources.value) {
    const clean = ds.key.trim()
    if (!isValidEntityKey(clean)) {
      errors.push(
        t('bank.validationInvalidKey', {
          kind: t('bank.kindDatasource'),
          name: ds.name || ds.key || '(empty)',
        }),
      )
    } else if (seenDsKeys.has(clean)) {
      errors.push(
        t('bank.validationDuplicateKey', {
          kind: t('bank.kindDatasource'),
          key: clean,
        }),
      )
    } else {
      seenDsKeys.add(clean)
    }
    if (
      ds.db_type !== 'sqlite' &&
      ds.port !== null &&
      ds.port !== undefined &&
      (!Number.isInteger(ds.port) || ds.port < 1 || ds.port > 65535)
    ) {
      errors.push(t('bank.validationInvalidPort', { key: clean || ds.name }))
    }
  }

  const seenVars = new Set<string>()
  for (const bankVar of bankVariables.value) {
    const clean = bankVar.key.trim()
    if (!isValidEntityKey(clean)) {
      errors.push(
        t('bank.validationInvalidKey', {
          kind: t('bank.kindVariable'),
          name: bankVar.name || bankVar.key || '(empty)',
        }),
      )
    } else {
      const compId = makeVarCompositeKey(bankVar)
      if (seenVars.has(compId)) {
        errors.push(
          t('bank.validationDuplicateVar', {
            scope: bankVar.scope,
            api: bankVar.scope === 'api' && bankVar.api_key ? `:${bankVar.api_key}` : '',
            key: clean,
          }),
        )
      } else {
        seenVars.add(compId)
      }
    }
  }

  const seenOpKeys = new Set<string>()
  for (const op of bankOperations.value) {
    const clean = op.key.trim()
    if (!isValidEntityKey(clean)) {
      errors.push(
        t('bank.validationInvalidKey', {
          kind: t('bank.kindOperation'),
          name: op.name || op.key || '(empty)',
        }),
      )
    } else if (seenOpKeys.has(clean)) {
      errors.push(
        t('bank.validationDuplicateKey', {
          kind: t('bank.kindOperation'),
          key: clean,
        }),
      )
    } else {
      seenOpKeys.add(clean)
    }
    if (!Number.isInteger(op.timeout_ms) || op.timeout_ms < 100 || op.timeout_ms > 60000) {
      errors.push(t('bank.validationInvalidTimeout', { key: clean || op.name }))
    }
  }

  if (
    dsKeyError.value ||
    dsPortError.value ||
    varKeyError.value ||
    opKeyError.value ||
    opTimeoutError.value ||
    opMaxRowsError.value
  ) {
    errors.push(t('bank.validationPendingKeyError'))
  }

  return errors
})

const hasValidationErrors = computed<boolean>(() => bankValidationErrors.value.length > 0)

function commitPendingActiveEdits(): boolean {
  if (!commitDsKeyRename()) return false
  if (!commitVarKeyRename()) return false
  if (!commitOpKeyRename()) return false
  if (dsPortError.value || opTimeoutError.value || opMaxRowsError.value) return false
  return !hasValidationErrors.value
}

async function ensureSavedCleanlyForExecution(): Promise<boolean> {
  if (!commitPendingActiveEdits()) {
    return false
  }
  if (!workspace.isDirty) {
    return true
  }
  const saved = await workspace.saveWorkspace()
  if (!saved) {
    return false
  }
  return true
}

async function handleSaveWorkspace(): Promise<void> {
  saveNotice.value = ''
  saveActionError.value = ''
  if (!commitPendingActiveEdits()) {
    saveActionError.value =
      bankValidationErrors.value[0] ?? t('bank.validationPendingKeyError')
    return
  }
  const saved = await workspace.saveWorkspace()
  if (saved) {
    saveNotice.value = t('bank.saveSuccessMsg')
  } else if (workspace.lastError) {
    saveActionError.value = formatHostError(workspace.lastError, workbench.locale)
  }
}

async function handleTestDatasource(): Promise<void> {
  const ds = selectedDs.value
  if (!ds) return
  dsNotice.value = ''
  dsError.value = ''
  if (!ds.managed_by_server && !commitDsKeyRename()) {
    dsError.value = dsKeyError.value || t('bank.validationPendingKeyError')
    return
  }
  if (!ds.managed_by_server && dsPortError.value) {
    dsError.value = dsPortError.value
    return
  }
  const opWsId = workspace.activeWorkspaceId
  const targetKey = selectedDs.value?.key ?? ds.key
  const okToRun = await ensureSavedCleanlyForExecution()
  if (!okToRun) {
    dsError.value =
      bankValidationErrors.value[0] ??
      (workspace.lastError
        ? formatHostError(workspace.lastError, workbench.locale)
        : t('bank.validationPendingKeyError'))
    return
  }
  if (
    !opWsId ||
    workspace.activeWorkspaceId !== opWsId ||
    selectedDs.value?.key !== targetKey
  ) {
    return
  }
  await bank.testDatasource(targetKey)
}

async function handleExecuteOperation(): Promise<void> {
  const op = selectedOp.value
  if (!op) return
  opRunPreError.value = ''
  const parsedVars = parseRuntimeVarsJson(selectedOpVarsDraft.value)
  if (!parsedVars.ok) {
    opVarsError.value = parsedVars.error
    return
  }
  opVarsError.value = ''

  if (!commitOpKeyRename()) {
    opRunPreError.value = opKeyError.value || t('bank.validationPendingKeyError')
    return
  }
  if (opTimeoutError.value || opMaxRowsError.value) {
    opRunPreError.value = opTimeoutError.value || opMaxRowsError.value
    return
  }
  const opWsId = workspace.activeWorkspaceId
  const targetKey = selectedOp.value?.key ?? op.key
  const okToRun = await ensureSavedCleanlyForExecution()
  if (!okToRun) {
    opRunPreError.value =
      bankValidationErrors.value[0] ??
      (workspace.lastError
        ? formatHostError(workspace.lastError, workbench.locale)
        : t('bank.validationPendingKeyError'))
    return
  }
  if (
    !opWsId ||
    workspace.activeWorkspaceId !== opWsId ||
    selectedOp.value?.key !== targetKey
  ) {
    return
  }
  await bank.executeOperation(targetKey, parsedVars.vars)
}

// =============================================================================
// Formatting Helpers (Plaintext Text-Only Rendering)
// =============================================================================

function formatCellValue(val: JsonValue | undefined): string {
  if (val === undefined) return ''
  if (val === null) return 'NULL'
  if (typeof val === 'string') return val
  if (typeof val === 'number' || typeof val === 'boolean') return String(val)
  try {
    return JSON.stringify(val)
  } catch {
    return String(val)
  }
}

function formatJsonPretty(val: JsonValue | undefined): string {
  if (val === undefined) return ''
  if (typeof val === 'string') return val
  try {
    return JSON.stringify(val, null, 2)
  } catch {
    return String(val)
  }
}

function dbPillClass(dbType: DataSourceType): string {
  return `sm-bank-db-pill--${dbType}`
}

function scopeLabel(scope: EnvironmentScope): string {
  return scope === 'server' ? t('workbench.envScopeServer') : t('workbench.envScopeLocal')
}

function clearAllSecretBuffers(): void {
  wipeDsSecretBuffer()
  wipeVarSecretBuffer()
}

function reconcileSelections(): void {
  const dsTarget =
    datasources.value.find((item) => item.key === selectedDsKey.value) ??
    datasources.value[0] ??
    null
  loadDatasourceIntoEditor(dsTarget)

  const varTarget =
    filteredVariables.value.find((item) => makeVarCompositeKey(item) === selectedVarId.value) ??
    filteredVariables.value[0] ??
    null
  loadVariableIntoEditor(varTarget)

  const opTarget =
    bankOperations.value.find((item) => item.key === selectedOpKey.value) ??
    bankOperations.value[0] ??
    null
  loadOperationIntoEditor(opTarget)
}

function refreshActiveKeyringCaches(): void {
  if (!workspace.activeWorkspaceId) return
  void workspace.refreshSecretKeys(bankVarSecretScope())
  if (selectedDsSecretCandidates.value.length > 0) {
    void refreshCandidateScopes(selectedDsSecretCandidates.value)
  }
}

// =============================================================================
// Lifecycle Watchers
// =============================================================================

watch(
  [() => workspace.activeWorkspaceId, () => workspace.snapshotRevision],
  ([nextWsId], prevTuple) => {
    if (prevTuple && nextWsId !== prevTuple[0]) {
      bank.resetForWorkspace()
    }
    dsSecretOpSeq += 1
    dsSecretBusy.value = false
    varSecretOpSeq += 1
    varSecretBusy.value = false
    clearAllSecretBuffers()
    saveNotice.value = ''
    saveActionError.value = ''
    dsNotice.value = ''
    dsError.value = ''
    varNotice.value = ''
    varError.value = ''
    opRunPreError.value = ''
    reconcileSelections()
    refreshActiveKeyringCaches()
  },
  { immediate: true },
)

watch(
  () => (selectedVariable.value ? makeVarCompositeKey(selectedVariable.value) : null),
  (nextId) => {
    const committedId = committedVarComp.value
      ? makeVarCompositeKey(committedVarComp.value)
      : null
    if (nextId !== committedId) {
      loadVariableIntoEditor(selectedVariable.value)
    }
  },
)

watch(
  selectedDsSecretCandidates,
  (candidates) => {
    if (!workspace.activeWorkspaceId) return
    const scopes = new Set(candidates.map((item) => item.scope))
    for (const scope of scopes) {
      if (!(scope in workspace.secretKeyCache)) {
        void workspace.refreshSecretKeys(scope)
      }
    }
  },
  { immediate: true },
)

watch(activeSubTab, () => {
  dsSecretOpSeq += 1
  dsSecretBusy.value = false
  varSecretOpSeq += 1
  varSecretBusy.value = false
  clearAllSecretBuffers()
})

watch(
  () => workbench.activeModule,
  (mod) => {
    if (mod === 'bank' && workspace.activeWorkspaceId) {
      refreshActiveKeyringCaches()
    } else if (mod !== 'bank') {
      clearAllSecretBuffers()
    }
  },
)

onBeforeUnmount(() => {
  clearAllSecretBuffers()
})
</script>

<template>
  <section class="sm-bank-pane" data-testid="bank-workbench-pane">
    <!-- Empty State when no workspace is open -->
    <div v-if="!workspace.activeWorkspaceId" class="bank-empty-wrap">
      <div class="sm-empty-state bank-empty-card">
        <Database :size="26" class="bank-accent-icon" />
        <h2 class="bank-empty-title">{{ t('bank.noWorkspaceTitle') }}</h2>
        <p class="bank-empty-desc">{{ t('bank.noWorkspaceDesc') }}</p>
        <button
          type="button"
          class="sm-btn sm-btn--primary"
          @click="workbench.setActiveModule('api_caller')"
        >
          <ArrowLeft :size="14" />
          <span>{{ t('bank.backToCollections') }}</span>
        </button>
      </div>
    </div>

    <template v-else>
      <!-- Header & Sub-Tabs -->
      <header class="sm-bank-header">
        <div class="bank-header-top">
          <div class="bank-title-block">
            <h2 class="bank-title">
              <Database :size="16" class="bank-accent-icon" />
              <span>{{ t('bank.title') }}</span>
            </h2>
            <p class="bank-subtitle">{{ t('bank.subtitle') }}</p>
          </div>

          <div class="bank-header-actions">
            <span
              class="sm-pill-badge"
              :class="workspace.isDirty ? 'sm-pill-badge--warning' : 'sm-pill-badge--success'"
            >
              {{ workspace.isDirty ? t('envManager.dirtyIndicator') : t('envManager.cleanIndicator') }}
            </span>
            <button
              type="button"
              class="sm-btn sm-btn--primary"
              :disabled="workspace.saving || hasValidationErrors"
              data-testid="bank-save-workspace-btn"
              @click="handleSaveWorkspace"
            >
              <Save :size="13" />
              <span>{{ workspace.saving ? t('bank.savingBtn') : t('bank.saveWorkspaceBtn') }}</span>
            </button>
          </div>
        </div>

        <!-- Validation Errors Banner -->
        <div
          v-if="hasValidationErrors"
          class="sm-alert sm-alert--danger"
          role="alert"
          data-testid="bank-validation-banner"
        >
          <AlertTriangle :size="15" class="banner-icon" />
          <div class="banner-copy">
            <strong>{{ t('bank.validationBannerTitle') }}</strong>
            <ul class="validation-list">
              <li v-for="(err, idx) in bankValidationErrors" :key="idx">{{ err }}</li>
            </ul>
          </div>
        </div>

        <!-- Dirty Workspace Banner -->
        <div
          v-else-if="workspace.isDirty"
          class="sm-alert sm-alert--warning bank-dirty-banner"
          data-testid="bank-dirty-banner"
        >
          <AlertTriangle :size="15" class="banner-icon" />
          <div class="banner-copy">
            <strong>{{ t('bank.dirtyBannerTitle') }}</strong>
            <span>{{ t('bank.dirtyBannerDesc') }}</span>
          </div>
          <button
            type="button"
            class="sm-btn sm-btn--sm sm-btn--primary"
            :disabled="workspace.saving || hasValidationErrors"
            @click="handleSaveWorkspace"
          >
            <Save :size="12" />
            <span>{{ workspace.saving ? t('bank.savingBtn') : t('bank.saveWorkspaceBtn') }}</span>
          </button>
        </div>

        <!-- Save Success / Error Feedback -->
        <div v-if="saveNotice" class="sm-alert sm-alert--success">
          <CheckCircle2 :size="14" class="banner-icon" />
          <span>{{ saveNotice }}</span>
        </div>
        <div v-if="saveActionError" class="sm-alert sm-alert--danger">
          <AlertTriangle :size="14" class="banner-icon" />
          <span>{{ saveActionError }}</span>
        </div>

        <!-- 3 Sub-Tabs -->
        <div class="sm-subtabs sm-bank-subtabs" role="tablist">
          <button
            type="button"
            role="tab"
            class="sm-subtab"
            :class="{ 'is-active': activeSubTab === 'datasources' }"
            :aria-selected="activeSubTab === 'datasources'"
            data-testid="bank-tab-datasources"
            @click="activeSubTab = 'datasources'"
          >
            <Database :size="13" />
            <span>{{ t('bank.tabDatasources') }}</span>
            <span class="sm-subtab-count">{{ datasources.length }}</span>
          </button>

          <button
            type="button"
            role="tab"
            class="sm-subtab"
            :class="{ 'is-active': activeSubTab === 'variables' }"
            :aria-selected="activeSubTab === 'variables'"
            data-testid="bank-tab-variables"
            @click="activeSubTab = 'variables'"
          >
            <Variable :size="13" />
            <span>{{ t('bank.tabVariables') }}</span>
            <span class="sm-subtab-count">{{ bankVariables.length }}</span>
          </button>

          <button
            type="button"
            role="tab"
            class="sm-subtab"
            :class="{ 'is-active': activeSubTab === 'operations' }"
            :aria-selected="activeSubTab === 'operations'"
            data-testid="bank-tab-operations"
            @click="activeSubTab = 'operations'"
          >
            <Terminal :size="13" />
            <span>{{ t('bank.tabOperations') }}</span>
            <span class="sm-subtab-count">{{ bankOperations.length }}</span>
          </button>
        </div>
      </header>

      <!-- ===================================================================== -->
      <!-- Sub-Tab 1: Datasources                                                -->
      <!-- ===================================================================== -->
      <div
        v-if="activeSubTab === 'datasources'"
        class="sm-bank-split"
        data-testid="bank-datasources-panel"
      >
        <aside class="sm-bank-sidebar">
          <div class="sm-bank-sidebar-toolbar">
            <button
              type="button"
              class="sm-btn sm-btn--sm sm-btn--primary"
              data-testid="bank-add-datasource"
              @click="handleAddDatasource"
            >
              <Plus :size="12" />
              <span>{{ t('bank.addDatasourceBtn') }}</span>
            </button>
          </div>

          <div class="sm-bank-list sm-scroll">
            <div v-if="datasources.length === 0" class="bank-list-empty">
              {{ t('bank.datasourcesEmpty') }}
            </div>

            <button
              v-for="ds in datasources"
              :key="ds.key"
              type="button"
              class="sm-bank-list-item"
              :class="{ 'is-selected': selectedDs?.key === ds.key }"
              :data-testid="`bank-ds-item-${ds.key}`"
              @click="selectDatasource(ds.key)"
            >
              <div class="item-top-row">
                <span
                  class="sm-status-dot"
                  :class="{ 'sm-status-dot--running': ds.is_enabled }"
                  :title="ds.is_enabled ? t('bank.dsEnabledBadge') : t('bank.dsDisabledBadge')"
                />
                <span class="item-title truncate">{{ ds.name || ds.key }}</span>
                <span class="sm-bank-db-pill" :class="dbPillClass(ds.db_type)">
                  {{ ds.db_type }}
                </span>
              </div>

              <div class="item-meta-row">
                <span class="item-key sm-mono truncate">{{ ds.key }}</span>
                <span
                  class="sm-env-pill"
                  :class="ds.scope === 'server' ? 'sm-env-pill--server' : 'sm-env-pill--local'"
                >
                  {{ scopeLabel(ds.scope) }}
                </span>
              </div>

              <div
                v-if="ds.managed_by_server || bank.healthByKey[ds.key] || bank.testErrorByKey[ds.key]"
                class="item-badges-row"
              >
                <span v-if="ds.managed_by_server" class="sm-bank-lock-badge">
                  <Lock :size="10" />
                  <span>{{ t('bank.serverPresetTitle') }}</span>
                </span>
                <span
                  v-if="bank.healthByKey[ds.key]"
                  class="sm-pill-badge"
                  :class="
                    bank.healthByKey[ds.key].ok ? 'sm-pill-badge--success' : 'sm-pill-badge--danger'
                  "
                >
                  {{
                    bank.healthByKey[ds.key].ok
                      ? t('bank.dsHealthOk', {
                          latency: Math.round(bank.healthByKey[ds.key].latency_ms),
                          db: bank.healthByKey[ds.key].db_type,
                        })
                      : t('bank.dsHealthFail', {
                          latency: Math.round(bank.healthByKey[ds.key].latency_ms),
                          db: bank.healthByKey[ds.key].db_type,
                        })
                  }}
                </span>
                <span
                  v-else-if="bank.testErrorByKey[ds.key]"
                  class="sm-pill-badge sm-pill-badge--danger"
                >
                  {{ bank.testErrorByKey[ds.key]?.code }}
                </span>
              </div>
            </button>
          </div>
        </aside>

        <div class="sm-bank-detail sm-scroll">
          <div v-if="!selectedDs" class="sm-empty-state bank-detail-empty">
            <Database :size="24" class="bank-accent-icon" />
            <span>{{ t('bank.selectDatasourcePrompt') }}</span>
          </div>

          <template v-else>
            <!-- Server Preset Read-Only Banner -->
            <div
              v-if="isReadOnlyDs"
              class="sm-alert sm-alert--info"
              data-testid="bank-ds-server-preset-banner"
            >
              <Lock :size="15" class="banner-icon" />
              <div class="banner-copy">
                <strong>{{ t('bank.serverPresetTitle') }}</strong>
                <span>{{ t('bank.serverPresetDesc') }}</span>
              </div>
            </div>

            <!-- Action Bar: Test Connection & Delete -->
            <div class="sm-section-card">
              <div class="sm-section-header">
                <div class="detail-title-group">
                  <h3 class="sm-section-title">{{ selectedDs.name || selectedDs.key }}</h3>
                  <span class="sm-bank-db-pill" :class="dbPillClass(selectedDs.db_type)">
                    {{ selectedDs.db_type }}
                  </span>
                  <span
                    class="sm-env-pill"
                    :class="
                      selectedDs.scope === 'server' ? 'sm-env-pill--server' : 'sm-env-pill--local'
                    "
                  >
                    {{ scopeLabel(selectedDs.scope) }}
                  </span>
                </div>

                <div class="detail-header-actions">
                  <button
                    type="button"
                    class="sm-btn sm-btn--primary sm-btn--sm"
                    :disabled="isTestingSelectedDs"
                    data-testid="bank-ds-test-btn"
                    @click="handleTestDatasource"
                  >
                    <RefreshCw :size="12" />
                    <span>
                      {{ isTestingSelectedDs ? t('bank.dsTestingBtn') : t('bank.dsTestConnBtn') }}
                    </span>
                  </button>

                  <button
                    type="button"
                    class="sm-btn sm-btn--danger sm-btn--sm"
                    :disabled="isReadOnlyDs"
                    data-testid="bank-ds-delete-btn"
                    @click="handleDeleteDatasource(selectedDs)"
                  >
                    <Trash2 :size="12" />
                    <span>{{ t('bank.deleteDatasourceBtn') }}</span>
                  </button>
                </div>
              </div>

              <!-- Health Report / Test Error Feedback -->
              <div
                v-if="selectedDsHealth"
                class="sm-alert"
                :class="selectedDsHealth.ok ? 'sm-alert--success' : 'sm-alert--danger'"
                data-testid="bank-ds-health-alert"
              >
                <CheckCircle2 v-if="selectedDsHealth.ok" :size="14" class="banner-icon" />
                <AlertTriangle v-else :size="14" class="banner-icon" />
                <span>
                  {{
                    selectedDsHealth.ok
                      ? t('bank.dsHealthOk', {
                          latency: selectedDsHealth.latency_ms.toFixed(1),
                          db: selectedDsHealth.db_type,
                        })
                      : t('bank.dsHealthFail', {
                          latency: selectedDsHealth.latency_ms.toFixed(1),
                          db: selectedDsHealth.db_type,
                        })
                  }}
                </span>
              </div>

              <div
                v-if="selectedDsTestError"
                class="sm-alert sm-alert--danger"
                data-testid="bank-ds-test-error"
              >
                <AlertTriangle :size="14" class="banner-icon" />
                <span>{{ formatHostError(selectedDsTestError, workbench.locale) }}</span>
              </div>

              <div v-if="dsNotice" class="sm-alert sm-alert--success">
                <CheckCircle2 :size="14" class="banner-icon" />
                <span>{{ dsNotice }}</span>
              </div>

              <div v-if="dsError" class="sm-alert sm-alert--danger">
                <AlertTriangle :size="14" class="banner-icon" />
                <span>{{ dsError }}</span>
              </div>

              <!-- Connection Fields Grid -->
              <div class="sm-field-grid">
                <div class="sm-field">
                  <label class="sm-field-label" for="sm-bank-ds-key">{{ t('bank.dsKeyLabel') }}</label>
                  <input
                    id="sm-bank-ds-key"
                    v-model="draftDsKey"
                    type="text"
                    class="sm-input sm-mono"
                    :disabled="isReadOnlyDs"
                    :placeholder="t('bank.dsKeyPlaceholder')"
                    data-testid="bank-ds-key-input"
                    @input="handleDsKeyInput"
                    @blur="commitDsKeyRename"
                    @keydown.enter.prevent="commitDsKeyRename"
                  />
                  <span v-if="dsKeyError" class="field-error-text">{{ dsKeyError }}</span>
                  <span
                    v-else-if="draftDsKey.trim() !== committedDsKey && !isReadOnlyDs"
                    class="field-hint-text"
                  >
                    {{ t('bank.dsKeyRenameHint') }}
                  </span>
                </div>

                <div class="sm-field">
                  <label class="sm-field-label" for="sm-bank-ds-name">{{ t('bank.dsNameLabel') }}</label>
                  <input
                    id="sm-bank-ds-name"
                    :value="selectedDs.name"
                    type="text"
                    class="sm-input"
                    :disabled="isReadOnlyDs"
                    :placeholder="t('bank.dsNamePlaceholder')"
                    @input="
                      updateSelectedDatasource((next) => {
                        next.name = ($event.target as HTMLInputElement).value
                      })
                    "
                  />
                </div>

                <div class="sm-field">
                  <label class="sm-field-label" for="sm-bank-ds-type">{{ t('bank.dsDbTypeLabel') }}</label>
                  <SmSelect
                    id="sm-bank-ds-type"
                    :model-value="selectedDs.db_type"
                    :options="dsDbTypeOptions"
                    :disabled="isReadOnlyDs"
                    data-testid="bank-ds-type-select"
                    @change="handleDsDbTypeChange($event as DataSourceType)"
                  />
                </div>

                <div class="sm-field">
                  <label class="sm-field-label" for="sm-bank-ds-scope">{{ t('bank.dsScopeLabel') }}</label>
                  <SmSelect
                    id="sm-bank-ds-scope"
                    :model-value="selectedDs.scope"
                    :options="dsScopeOptions"
                    :disabled="isReadOnlyDs"
                    @change="
                      updateSelectedDatasource((next) => {
                        next.scope = $event as EnvironmentScope
                      })
                    "
                  />
                </div>

                <div class="sm-field">
                  <label class="sm-field-label" for="sm-bank-ds-host">{{ t('bank.dsHostLabel') }}</label>
                  <input
                    id="sm-bank-ds-host"
                    :value="selectedDs.host"
                    type="text"
                    class="sm-input sm-mono"
                    :disabled="isReadOnlyDs"
                    :placeholder="
                      selectedDs.db_type === 'sqlite'
                        ? t('bank.dsHostSqlitePlaceholder')
                        : t('bank.dsHostPlaceholder')
                    "
                    @input="
                      updateSelectedDatasource((next) => {
                        next.host = ($event.target as HTMLInputElement).value
                      })
                    "
                  />
                </div>

                <div class="sm-field">
                  <label class="sm-field-label" for="sm-bank-ds-port">{{ t('bank.dsPortLabel') }}</label>
                  <input
                    id="sm-bank-ds-port"
                    :value="selectedDs.db_type === 'sqlite' ? '' : dsPortText"
                    type="text"
                    inputmode="numeric"
                    class="sm-input sm-mono"
                    :disabled="isReadOnlyDs || selectedDs.db_type === 'sqlite'"
                    :placeholder="
                      selectedDs.db_type === 'sqlite' ? t('bank.dsPortSqliteNote') : '3306'
                    "
                    data-testid="bank-ds-port-input"
                    @input="handleDsPortInput(($event.target as HTMLInputElement).value)"
                  />
                  <span v-if="dsPortError" class="field-error-text">{{ dsPortError }}</span>
                </div>

                <div class="sm-field">
                  <label class="sm-field-label" for="sm-bank-ds-db">{{ t('bank.dsDatabaseLabel') }}</label>
                  <input
                    id="sm-bank-ds-db"
                    :value="selectedDs.database_name"
                    type="text"
                    class="sm-input sm-mono"
                    :disabled="isReadOnlyDs"
                    :placeholder="
                      selectedDs.db_type === 'sqlite'
                        ? t('bank.dsDatabaseSqlitePlaceholder')
                        : selectedDs.db_type === 'redis'
                          ? t('bank.dsDatabaseRedisPlaceholder')
                          : t('bank.dsDatabasePlaceholder')
                    "
                    @input="
                      updateSelectedDatasource((next) => {
                        next.database_name = ($event.target as HTMLInputElement).value
                      })
                    "
                  />
                </div>

                <div class="sm-field">
                  <label class="sm-field-label" for="sm-bank-ds-user">{{ t('bank.dsUsernameLabel') }}</label>
                  <input
                    id="sm-bank-ds-user"
                    :value="selectedDs.username"
                    type="text"
                    class="sm-input sm-mono"
                    :disabled="isReadOnlyDs"
                    :placeholder="t('bank.dsUsernamePlaceholder')"
                    @input="
                      updateSelectedDatasource((next) => {
                        next.username = ($event.target as HTMLInputElement).value
                      })
                    "
                  />
                </div>
              </div>

              <label class="sm-checkbox-label">
                <input
                  type="checkbox"
                  class="sm-checkbox"
                  :checked="selectedDs.is_enabled"
                  :disabled="isReadOnlyDs"
                  @change="
                    updateSelectedDatasource((next) => {
                      next.is_enabled = ($event.target as HTMLInputElement).checked
                    })
                  "
                />
                <span>{{ t('bank.dsEnabledLabel') }}</span>
              </label>
            </div>

            <!-- Keychain Password Slot -->
            <div class="sm-section-card">
              <div class="sm-section-header">
                <h3 class="sm-section-title">
                  <KeyRound :size="14" />
                  <span>{{ t('bank.dsSecretSectionTitle') }}</span>
                </h3>
                <span
                  class="sm-pill-badge"
                  :class="
                    selectedDsSecretStatus === 'stored'
                      ? 'sm-pill-badge--success'
                      : selectedDsSecretStatus === 'invalid'
                        ? 'sm-pill-badge--danger'
                        : selectedDsSecretStatus === 'server_managed'
                          ? ''
                          : 'sm-pill-badge--warning'
                  "
                  data-testid="bank-ds-secret-status"
                >
                  {{
                    selectedDsSecretStatus === 'stored'
                      ? t('bank.dsSecretStatusStored')
                      : selectedDsSecretStatus === 'invalid'
                        ? t('bank.dsSecretStatusInvalid')
                        : selectedDsSecretStatus === 'server_managed'
                          ? t('bank.dsSecretStatusServerManaged')
                          : selectedDsSecretStatus === 'none'
                            ? t('bank.dsSecretStatusNone')
                            : t('bank.dsSecretStatusMissing')
                  }}
                </span>
              </div>

              <div class="sm-field">
                <label class="sm-field-label" for="sm-bank-ds-secret-ref">
                  {{ t('bank.dsSecretRefLabel') }}
                </label>
                <div class="inline-control-row">
                  <input
                    id="sm-bank-ds-secret-ref"
                    :value="selectedDs.secret_ref ?? ''"
                    type="text"
                    class="sm-input sm-mono flex-1"
                    :disabled="isReadOnlyDs"
                    :placeholder="t('bank.dsSecretRefPlaceholder')"
                    @input="
                      updateSelectedDatasource((next) => {
                        const val = ($event.target as HTMLInputElement).value.trim()
                        next.secret_ref = val || null
                      })
                    "
                  />
                  <button
                    type="button"
                    class="sm-btn sm-btn--sm"
                    :disabled="isReadOnlyDs"
                    @click="handleFillDefaultDsSecretRef"
                  >
                    <span>{{ t('bank.dsFillDefaultRefBtn') }}</span>
                  </button>
                </div>
              </div>

              <div class="inline-control-row">
                <input
                  v-model="dsSecretPasswordInput"
                  type="password"
                  autocomplete="new-password"
                  class="sm-input sm-mono flex-1"
                  :disabled="isReadOnlyDs || dsSecretBusy"
                  :placeholder="t('bank.dsSecretInputPlaceholder')"
                  data-testid="bank-ds-secret-input"
                  @keydown.enter.prevent="handleSaveDsPassword"
                />
                <button
                  type="button"
                  class="sm-btn sm-btn--primary sm-btn--sm"
                  :disabled="isReadOnlyDs || dsSecretBusy || !dsSecretPasswordInput"
                  data-testid="bank-ds-secret-save-btn"
                  @click="handleSaveDsPassword"
                >
                  <KeyRound :size="12" />
                  <span>{{ t('bank.dsSecretSaveBtn') }}</span>
                </button>
                <button
                  type="button"
                  class="sm-btn sm-btn--danger sm-btn--sm"
                  :disabled="isReadOnlyDs || dsSecretBusy || selectedDsSecretStatus !== 'stored'"
                  data-testid="bank-ds-secret-delete-btn"
                  @click="handleDeleteDsPassword"
                >
                  <Trash2 :size="12" />
                  <span>{{ t('bank.dsSecretDeleteBtn') }}</span>
                </button>
              </div>
            </div>
          </template>
        </div>
      </div>

      <!-- ===================================================================== -->
      <!-- Sub-Tab 2: Shared Variables                                           -->
      <!-- ===================================================================== -->
      <div
        v-else-if="activeSubTab === 'variables'"
        class="sm-bank-split"
        data-testid="bank-variables-panel"
      >
        <aside class="sm-bank-sidebar">
          <div class="sm-bank-sidebar-toolbar">
            <button
              type="button"
              class="sm-btn sm-btn--sm sm-btn--primary"
              data-testid="bank-add-variable"
              @click="handleAddVariable"
            >
              <Plus :size="12" />
              <span>{{ t('bank.addVariableBtn') }}</span>
            </button>
            <button
              type="button"
              class="sm-btn sm-btn--sm"
              data-testid="bank-batch-add-variable"
              @click="batchVarModalOpen = true"
            >
              <span>{{ t('bank.batchAddVariableBtn') }}</span>
            </button>
          </div>

          <div class="var-scope-filter-bar">
            <button
              v-for="mode in (['all', 'global', 'api', 'scenario'] as VarScopeFilter[])"
              :key="mode"
              type="button"
              class="filter-chip"
              :class="{ 'is-active': varScopeFilter === mode }"
              @click="handleSetVarScopeFilter(mode)"
            >
              {{
                mode === 'all'
                  ? t('bank.varFilterAll')
                  : mode === 'global'
                    ? t('bank.varFilterGlobal')
                    : mode === 'api'
                      ? t('bank.varFilterApi')
                      : t('bank.varFilterScenario')
              }}
            </button>
          </div>

          <div class="sm-bank-list sm-scroll">
            <div v-if="filteredVariables.length === 0" class="bank-list-empty">
              {{ t('bank.variablesEmpty') }}
            </div>

            <button
              v-for="bankVar in filteredVariables"
              :key="makeVarCompositeKey(bankVar)"
              type="button"
              class="sm-bank-list-item"
              :class="{ 'is-selected': selectedVariable && makeVarCompositeKey(selectedVariable) === makeVarCompositeKey(bankVar) }"
              :data-testid="`bank-var-item-${bankVar.key}`"
              @click="selectVariable(bankVar)"
            >
              <div class="item-top-row">
                <span class="item-title truncate">{{ bankVar.name || bankVar.key }}</span>
                <span class="sm-pill-badge">{{ bankVar.scope }}</span>
              </div>

              <div class="item-meta-row">
                <span class="item-key sm-mono truncate">{{ bankVar.key }}</span>
                <span
                  v-if="bankVar.is_secret"
                  class="sm-pill-badge"
                  :class="
                    isBankVarSecretStored(bankVar)
                      ? 'sm-pill-badge--success'
                      : 'sm-pill-badge--warning'
                  "
                >
                  <KeyRound :size="10" />
                  <span>
                    {{
                      isBankVarSecretStored(bankVar)
                        ? t('bank.varSecretStatusStored')
                        : t('bank.varSecretStatusMissing')
                    }}
                  </span>
                </span>
                <span v-else class="sm-pill-badge">{{ t('bank.varPlainBadge') }}</span>
              </div>

              <div v-if="bankVar.scope === 'api' && bankVar.api_key" class="item-sub sm-mono truncate">
                {{ bankVar.api_key }}
              </div>
            </button>
          </div>
        </aside>

        <div class="sm-bank-detail sm-scroll">
          <div v-if="!selectedVariable" class="sm-empty-state bank-detail-empty">
            <Variable :size="24" class="bank-accent-icon" />
            <span>{{ t('bank.selectVariablePrompt') }}</span>
          </div>

          <template v-else>
            <div class="sm-section-card">
              <div class="sm-section-header">
                <div class="detail-title-group">
                  <h3 class="sm-section-title">{{ selectedVariable.name || selectedVariable.key }}</h3>
                  <span class="sm-pill-badge sm-pill-badge--accent">{{ selectedVariable.scope }}</span>
                </div>

                <button
                  type="button"
                  class="sm-btn sm-btn--danger sm-btn--sm"
                  data-testid="bank-var-delete-btn"
                  @click="handleDeleteVariable(selectedVariable)"
                >
                  <Trash2 :size="12" />
                  <span>{{ t('bank.deleteVariableBtn') }}</span>
                </button>
              </div>

              <div v-if="varNotice" class="sm-alert sm-alert--success">
                <CheckCircle2 :size="14" class="banner-icon" />
                <span>{{ varNotice }}</span>
              </div>
              <div v-if="varError" class="sm-alert sm-alert--danger">
                <AlertTriangle :size="14" class="banner-icon" />
                <span>{{ varError }}</span>
              </div>

              <div class="sm-field-grid">
                <div class="sm-field">
                  <label class="sm-field-label" for="sm-bank-var-key">{{ t('bank.varKeyLabel') }}</label>
                  <input
                    id="sm-bank-var-key"
                    v-model="draftVarKey"
                    type="text"
                    class="sm-input sm-mono"
                    :placeholder="t('bank.varKeyPlaceholder')"
                    data-testid="bank-var-key-input"
                    @input="handleVarKeyInput"
                    @blur="commitVarKeyRename"
                    @keydown.enter.prevent="commitVarKeyRename"
                  />
                  <span v-if="varKeyError" class="field-error-text">{{ varKeyError }}</span>
                </div>

                <div class="sm-field">
                  <label class="sm-field-label" for="sm-bank-var-name">{{ t('bank.varNameLabel') }}</label>
                  <input
                    id="sm-bank-var-name"
                    :value="selectedVariable.name"
                    type="text"
                    class="sm-input"
                    :placeholder="t('bank.varNamePlaceholder')"
                    @input="
                      updateSelectedVariable((next) => {
                        next.name = ($event.target as HTMLInputElement).value
                      })
                    "
                  />
                </div>

                <div class="sm-field">
                  <label class="sm-field-label" for="sm-bank-var-scope">{{ t('bank.varScopeLabel') }}</label>
                  <SmSelect
                    id="sm-bank-var-scope"
                    :model-value="selectedVariable.scope"
                    :options="varScopeOptions"
                    data-testid="bank-var-scope-select"
                    @change="applyVarScope($event as BankVariableScope)"
                  />
                </div>

                <div class="sm-field">
                  <label class="sm-field-label" for="sm-bank-var-source">{{ t('bank.varSourceLabel') }}</label>
                  <input
                    id="sm-bank-var-source"
                    :value="selectedVariable.source"
                    type="text"
                    class="sm-input sm-mono"
                    :placeholder="t('bank.varSourcePlaceholder')"
                    @input="
                      updateSelectedVariable((next) => {
                        next.source = ($event.target as HTMLInputElement).value
                      })
                    "
                  />
                </div>
              </div>

              <!-- API Scope Picker & Custom Key Input -->
              <div v-if="selectedVariable.scope === 'api'" class="sm-field">
                <label class="sm-field-label" for="sm-bank-var-api-key">
                  {{ t('bank.varApiKeyLabel') }}
                </label>
                <div class="sm-field-grid">
                  <SmSelect
                    v-if="apiKeySuggestions.length > 0"
                    class="sm-mono"
                    :model-value="
                      apiKeySuggestions.some((opt) => opt.value === selectedVariable?.api_key)
                        ? (selectedVariable.api_key ?? '')
                        : ''
                    "
                    :options="varApiKeyOptions"
                    data-testid="bank-var-api-select"
                    :menu-min-width="240"
                    @change="applyVarApiKey($event)"
                  />
                  <input
                    id="sm-bank-var-api-key"
                    :value="selectedVariable.api_key ?? ''"
                    type="text"
                    class="sm-input sm-mono"
                    :placeholder="t('bank.varApiKeyInputPlaceholder')"
                    data-testid="bank-var-api-input"
                    @change="handleVarApiKeyChange($event)"
                  />
                </div>
              </div>

              <label class="sm-checkbox-label">
                <input
                  type="checkbox"
                  class="sm-checkbox"
                  :checked="selectedVariable.is_secret"
                  data-testid="bank-var-secret-toggle"
                  @change="handleVarSecretToggle(($event.target as HTMLInputElement).checked)"
                />
                <span>{{ t('bank.varIsSecretLabel') }}</span>
              </label>

              <!-- Plaintext Value Editor -->
              <div v-if="!selectedVariable.is_secret" class="sm-field">
                <label class="sm-field-label" for="sm-bank-var-value">
                  {{ t('bank.varValueLabel') }}
                </label>
                <VarTextArea
                  id="sm-bank-var-value"
                  :model-value="selectedVariable.value ?? ''"
                  :rows="3"
                  textarea-class="sm-textarea sm-mono"
                  :placeholder="t('bank.varValuePlaceholder')"
                  data-testid="bank-var-plain-value"
                  scene="bank_var"
                  @update:model-value="
                    updateSelectedVariable((next) => {
                      next.value = $event
                    })
                  "
                />
              </div>

              <!-- Keychain Secret Editor (`scope = "bank"`) -->
              <div v-else class="var-secret-box">
                <div class="sm-section-header">
                  <span class="sm-section-title">
                    <KeyRound :size="13" />
                    <span>{{ t('bank.varSecretSlotTitle') }}</span>
                  </span>
                  <span
                    class="sm-pill-badge"
                    :class="
                      isSelectedVarSecretStored ? 'sm-pill-badge--success' : 'sm-pill-badge--warning'
                    "
                    data-testid="bank-var-secret-status"
                  >
                    {{
                      isSelectedVarSecretStored
                        ? t('bank.varSecretStatusStored')
                        : t('bank.varSecretStatusMissing')
                    }}
                  </span>
                </div>

                <div class="inline-control-row">
                  <input
                    v-model="varSecretValueInput"
                    type="password"
                    autocomplete="new-password"
                    class="sm-input sm-mono flex-1"
                    :disabled="varSecretBusy"
                    :placeholder="t('bank.varSecretInputPlaceholder')"
                    data-testid="bank-var-secret-input"
                    @keydown.enter.prevent="handleSaveVarSecret"
                  />
                  <button
                    type="button"
                    class="sm-btn sm-btn--primary sm-btn--sm"
                    :disabled="varSecretBusy || !varSecretValueInput || Boolean(varKeyError)"
                    data-testid="bank-var-secret-save-btn"
                    @click="handleSaveVarSecret"
                  >
                    <KeyRound :size="12" />
                    <span>{{ t('bank.varSecretSaveBtn') }}</span>
                  </button>
                  <button
                    type="button"
                    class="sm-btn sm-btn--danger sm-btn--sm"
                    :disabled="varSecretBusy || !isSelectedVarSecretStored || Boolean(varKeyError)"
                    data-testid="bank-var-secret-delete-btn"
                    @click="handleDeleteVarSecret"
                  >
                    <Trash2 :size="12" />
                    <span>{{ t('bank.varSecretDeleteBtn') }}</span>
                  </button>
                </div>
              </div>
            </div>
          </template>
        </div>
      </div>

      <!-- ===================================================================== -->
      <!-- Sub-Tab 3: Operations & Live Execution                                -->
      <!-- ===================================================================== -->
      <div
        v-else
        class="sm-bank-split"
        data-testid="bank-operations-panel"
      >
        <aside class="sm-bank-sidebar">
          <div class="sm-bank-sidebar-toolbar">
            <button
              type="button"
              class="sm-btn sm-btn--sm sm-btn--primary"
              data-testid="bank-add-sql-op"
              @click="handleAddOperation('db_query')"
            >
              <Plus :size="12" />
              <span>{{ t('bank.addSqlOpBtn') }}</span>
            </button>
            <button
              type="button"
              class="sm-btn sm-btn--sm"
              data-testid="bank-add-redis-op"
              @click="handleAddOperation('redis_cmd')"
            >
              <Plus :size="12" />
              <span>{{ t('bank.addRedisOpBtn') }}</span>
            </button>
          </div>

          <div class="sm-bank-list sm-scroll">
            <div v-if="bankOperations.length === 0" class="bank-list-empty">
              {{ t('bank.operationsEmpty') }}
            </div>

            <button
              v-for="op in bankOperations"
              :key="op.key"
              type="button"
              class="sm-bank-list-item"
              :class="{ 'is-selected': selectedOp?.key === op.key }"
              :data-testid="`bank-op-item-${op.key}`"
              @click="selectOperation(op.key)"
            >
              <div class="item-top-row">
                <span class="item-title truncate">{{ op.name || op.key }}</span>
                <span
                  class="sm-bank-db-pill"
                  :class="
                    op.op_type === 'redis_cmd' ? 'sm-bank-db-pill--redis' : 'sm-bank-db-pill--mysql'
                  "
                >
                  {{
                    op.op_type === 'redis_cmd'
                      ? t('bank.opTypeRedisCmd')
                      : t('bank.opTypeDbQuery')
                  }}
                </span>
              </div>

              <div class="item-meta-row">
                <span class="item-key sm-mono truncate">{{ op.key }}</span>
                <span
                  class="sm-pill-badge"
                  :class="op.is_write ? 'sm-pill-badge--warning' : 'sm-pill-badge--success'"
                >
                  {{ op.is_write ? t('bank.opBadgeWrite') : t('bank.opBadgeReadonly') }}
                </span>
              </div>

              <div class="item-sub sm-mono truncate">{{ op.datasource_key || '—' }}</div>
            </button>
          </div>
        </aside>

        <div class="sm-bank-detail sm-scroll">
          <div v-if="!selectedOp" class="sm-empty-state bank-detail-empty">
            <Terminal :size="24" class="bank-accent-icon" />
            <span>{{ t('bank.selectOpPrompt') }}</span>
          </div>

          <template v-else>
            <!-- Operation Definition Card -->
            <div class="sm-section-card">
              <div class="sm-section-header">
                <div class="detail-title-group">
                  <h3 class="sm-section-title">{{ selectedOp.name || selectedOp.key }}</h3>
                  <span
                    class="sm-pill-badge"
                    :class="
                      selectedOp.is_write ? 'sm-pill-badge--warning' : 'sm-pill-badge--success'
                    "
                  >
                    {{ selectedOp.is_write ? t('bank.opBadgeWrite') : t('bank.opBadgeReadonly') }}
                  </span>
                </div>

                <button
                  type="button"
                  class="sm-btn sm-btn--danger sm-btn--sm"
                  data-testid="bank-op-delete-btn"
                  @click="handleDeleteOperation(selectedOp)"
                >
                  <Trash2 :size="12" />
                  <span>{{ t('bank.deleteOpBtn') }}</span>
                </button>
              </div>

              <div class="sm-field-grid">
                <div class="sm-field">
                  <label class="sm-field-label" for="sm-bank-op-key">{{ t('bank.opKeyLabel') }}</label>
                  <input
                    id="sm-bank-op-key"
                    v-model="draftOpKey"
                    type="text"
                    class="sm-input sm-mono"
                    :placeholder="t('bank.opKeyPlaceholder')"
                    data-testid="bank-op-key-input"
                    @input="handleOpKeyInput"
                    @blur="commitOpKeyRename"
                    @keydown.enter.prevent="commitOpKeyRename"
                  />
                  <span v-if="opKeyError" class="field-error-text">{{ opKeyError }}</span>
                </div>

                <div class="sm-field">
                  <label class="sm-field-label" for="sm-bank-op-name">{{ t('bank.opNameLabel') }}</label>
                  <input
                    id="sm-bank-op-name"
                    :value="selectedOp.name"
                    type="text"
                    class="sm-input"
                    :placeholder="t('bank.opNamePlaceholder')"
                    @input="
                      updateSelectedOperation((next) => {
                        next.name = ($event.target as HTMLInputElement).value
                      })
                    "
                  />
                </div>

                <div class="sm-field">
                  <label class="sm-field-label" for="sm-bank-op-type">{{ t('bank.opTypeLabel') }}</label>
                  <SmSelect
                    id="sm-bank-op-type"
                    :model-value="selectedOp.op_type"
                    :options="opTypeOptions"
                    data-testid="bank-op-type-select"
                    @change="handleOpTypeChange($event as BankOperationType)"
                  />
                </div>

                <div class="sm-field">
                  <label class="sm-field-label" for="sm-bank-op-ds">
                    {{ t('bank.opDatasourceLabel') }}
                  </label>
                  <SmSelect
                    id="sm-bank-op-ds"
                    class="sm-mono"
                    :model-value="selectedOp.datasource_key"
                    :options="opDatasourceOptions"
                    :placeholder="t('bank.opNoDatasourcesHint')"
                    data-testid="bank-op-ds-select"
                    :menu-min-width="220"
                    @change="
                      updateSelectedOperation((next) => {
                        next.datasource_key = $event
                      })
                    "
                  />
                </div>

                <div class="sm-field">
                  <label class="sm-field-label" for="sm-bank-op-timeout">
                    {{ t('bank.opTimeoutLabel') }}
                  </label>
                  <input
                    id="sm-bank-op-timeout"
                    :value="opTimeoutText"
                    type="text"
                    inputmode="numeric"
                    class="sm-input sm-mono"
                    @input="handleOpTimeoutInput(($event.target as HTMLInputElement).value)"
                  />
                  <span v-if="opTimeoutError" class="field-error-text">{{ opTimeoutError }}</span>
                </div>

                <div v-if="selectedOp.op_type === 'db_query'" class="sm-field">
                  <label class="sm-field-label" for="sm-bank-op-maxrows">
                    {{ t('bank.opMaxRowsLabel') }}
                  </label>
                  <input
                    id="sm-bank-op-maxrows"
                    :value="opMaxRowsText"
                    type="text"
                    inputmode="numeric"
                    class="sm-input sm-mono"
                    placeholder="100"
                    @input="handleOpMaxRowsInput(($event.target as HTMLInputElement).value)"
                  />
                  <span v-if="opMaxRowsError" class="field-error-text">{{ opMaxRowsError }}</span>
                </div>
              </div>

              <label class="sm-checkbox-label">
                <input
                  type="checkbox"
                  class="sm-checkbox"
                  :checked="selectedOp.is_write"
                  data-testid="bank-op-write-toggle"
                  @change="
                    updateSelectedOperation((next) => {
                      next.is_write = ($event.target as HTMLInputElement).checked
                    })
                  "
                />
                <span>{{ t('bank.opIsWriteLabel') }}</span>
              </label>

              <div
                v-if="selectedOp.is_write"
                class="sm-alert sm-alert--warning"
                data-testid="bank-op-write-warning"
              >
                <ShieldAlert :size="15" class="banner-icon" />
                <div class="banner-copy">
                  <strong>{{ t('bank.opWriteWarnTitle') }}</strong>
                  <span>{{ t('bank.opWriteWarnDesc') }}</span>
                </div>
              </div>

              <!-- SQL Editor -->
              <div v-if="selectedOp.op_type === 'db_query'" class="sm-field">
                <label class="sm-field-label" for="sm-bank-op-sql">{{ t('bank.opSqlLabel') }}</label>
                <VarTextArea
                  id="sm-bank-op-sql"
                  :model-value="selectedOp.sql_text ?? ''"
                  :rows="5"
                  textarea-class="sm-textarea sm-mono"
                  :placeholder="t('bank.opSqlPlaceholder')"
                  data-testid="bank-op-sql-input"
                  scene="bank_step"
                  @update:model-value="
                    updateSelectedOperation((next) => {
                      next.sql_text = $event
                    })
                  "
                />
                <span class="field-hint-text">{{ t('bank.opSqlHint') }}</span>
              </div>

              <!-- Redis Command & Dynamic Args Editor -->
              <template v-else>
                <div class="sm-field">
                  <label class="sm-field-label" for="sm-bank-op-redis-cmd">
                    {{ t('bank.opRedisCmdLabel') }}
                  </label>
                  <VarInput
                    id="sm-bank-op-redis-cmd"
                    :model-value="selectedOp.redis_command ?? ''"
                    input-class="sm-input sm-mono"
                    :static-suggestions="COMMON_REDIS_COMMANDS"
                    :open-static-on-focus="true"
                    :template-suggest="false"
                    :placeholder="t('bank.opRedisCmdPlaceholder')"
                    data-testid="bank-op-redis-cmd-input"
                    @update:model-value="
                      updateSelectedOperation((next) => {
                        next.redis_command = $event
                      })
                    "
                  />
                </div>

                <div class="sm-field">
                  <div class="sm-section-header">
                    <span class="sm-field-label">{{ t('bank.opRedisArgsLabel') }}</span>
                    <button
                      type="button"
                      class="sm-btn sm-btn--sm"
                      data-testid="bank-op-add-redis-arg"
                      @click="handleAddRedisArg"
                    >
                      <Plus :size="12" />
                      <span>{{ t('bank.opAddRedisArgBtn') }}</span>
                    </button>
                  </div>

                  <div
                    v-if="!selectedOp.redis_args || selectedOp.redis_args.length === 0"
                    class="field-hint-text"
                  >
                    {{ t('bank.opRedisArgsEmpty') }}
                  </div>

                  <div v-else class="stack-rows">
                    <div
                      v-for="(arg, idx) in selectedOp.redis_args"
                      :key="idx"
                      class="inline-control-row"
                    >
                      <span class="arg-index sm-mono">#{{ idx + 1 }}</span>
                      <VarInput
                        :model-value="arg"
                        input-class="sm-input sm-mono flex-1"
                        :placeholder="t('bank.opRedisArgPlaceholder')"
                        scene="bank_step"
                        @update:model-value="handleUpdateRedisArg(idx, $event)"
                      />
                      <button
                        type="button"
                        class="sm-btn sm-btn--icon sm-btn--sm"
                        :disabled="idx === 0"
                        :title="t('bank.opMoveUp')"
                        @click="handleMoveRedisArg(idx, -1)"
                      >
                        <ArrowUp :size="12" />
                      </button>
                      <button
                        type="button"
                        class="sm-btn sm-btn--icon sm-btn--sm"
                        :disabled="idx === (selectedOp.redis_args?.length ?? 0) - 1"
                        :title="t('bank.opMoveDown')"
                        @click="handleMoveRedisArg(idx, 1)"
                      >
                        <ArrowDown :size="12" />
                      </button>
                      <button
                        type="button"
                        class="sm-btn sm-btn--icon sm-btn--sm sm-btn--danger"
                        :title="t('bank.opRemoveItem')"
                        @click="handleRemoveRedisArg(idx)"
                      >
                        <Trash2 :size="12" />
                      </button>
                    </div>
                  </div>
                </div>
              </template>

              <!-- Capture Rules Table -->
              <div class="sm-field">
                <div class="sm-section-header">
                  <span class="sm-field-label">{{ t('bank.opCaptureRulesTitle') }}</span>
                  <button
                    type="button"
                    class="sm-btn sm-btn--sm"
                    data-testid="bank-op-add-capture-rule"
                    @click="handleAddCaptureRule"
                  >
                    <Plus :size="12" />
                    <span>{{ t('bank.opAddCaptureRuleBtn') }}</span>
                  </button>
                </div>

                <div v-if="selectedOp.capture_rules.length === 0" class="field-hint-text">
                  {{ t('bank.opCaptureRulesEmpty') }}
                </div>

                <table v-else class="sm-table">
                  <thead>
                    <tr>
                      <th>{{ t('bank.opCaptureVarCol') }}</th>
                      <th>{{ t('bank.opCapturePathCol') }}</th>
                      <th class="col-action" />
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="(rule, idx) in selectedOp.capture_rules" :key="idx">
                      <td>
                        <input
                          :value="rule.var"
                          type="text"
                          class="sm-input sm-mono table-input"
                          :placeholder="t('bank.opCaptureVarPlaceholder')"
                          @input="
                            handleUpdateCaptureRule(
                              idx,
                              'var',
                              ($event.target as HTMLInputElement).value,
                            )
                          "
                        />
                      </td>
                      <td>
                        <input
                          :value="rule.path"
                          type="text"
                          class="sm-input sm-mono table-input"
                          :placeholder="t('bank.opCapturePathPlaceholder')"
                          @input="
                            handleUpdateCaptureRule(
                              idx,
                              'path',
                              ($event.target as HTMLInputElement).value,
                            )
                          "
                        />
                      </td>
                      <td class="col-action">
                        <button
                          type="button"
                          class="sm-btn sm-btn--icon sm-btn--sm sm-btn--danger"
                          :title="t('bank.opRemoveItem')"
                          @click="handleRemoveCaptureRule(idx)"
                        >
                          <Trash2 :size="12" />
                        </button>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            <!-- Live Execution & Preview Card -->
            <div class="sm-section-card">
              <div class="sm-section-header">
                <h3 class="sm-section-title">
                  <Play :size="14" />
                  <span>{{ t('bank.opRunnerTitle') }}</span>
                </h3>

                <button
                  type="button"
                  class="sm-btn sm-btn--primary sm-btn--sm"
                  :disabled="isExecutingSelectedOp || Boolean(opVarsError)"
                  data-testid="bank-op-run-btn"
                  @click="handleExecuteOperation"
                >
                  <Play :size="12" />
                  <span>
                    {{ isExecutingSelectedOp ? t('bank.opRunningBtn') : t('bank.opRunBtn') }}
                  </span>
                </button>
              </div>

              <div class="sm-field">
                <label class="sm-field-label" for="sm-bank-op-vars">
                  {{ t('bank.opRuntimeVarsLabel') }}
                </label>
                <VarTextArea
                  id="sm-bank-op-vars"
                  :model-value="selectedOpVarsDraft"
                  :rows="3"
                  textarea-class="sm-textarea sm-mono"
                  :placeholder="t('bank.opRuntimeVarsPlaceholder')"
                  data-testid="bank-op-vars-input"
                  scene="bank_var"
                  @update:model-value="handleOpVarsInput($event)"
                />
                <span v-if="opVarsError" class="field-error-text">{{ opVarsError }}</span>
              </div>

              <div v-if="opRunPreError" class="sm-alert sm-alert--danger">
                <AlertTriangle :size="14" class="banner-icon" />
                <span>{{ opRunPreError }}</span>
              </div>

              <div
                v-if="selectedOpExecError"
                class="sm-alert sm-alert--danger"
                data-testid="bank-op-exec-error"
              >
                <AlertTriangle :size="14" class="banner-icon" />
                <span>{{ formatHostError(selectedOpExecError, workbench.locale) }}</span>
              </div>

              <div v-if="selectedOpResult" class="result-panel" data-testid="bank-op-result">
                <div class="result-meta-bar">
                  <span class="sm-pill-badge sm-pill-badge--success">
                    {{ t('bank.opDurationLabel') }}: {{ selectedOpResult.duration_ms.toFixed(1) }} ms
                  </span>
                  <span class="sm-pill-badge sm-mono">
                    {{ selectedOpResult.datasource_key }}
                  </span>
                  <span class="sm-pill-badge sm-mono">
                    {{ selectedOpResult.op_type }}
                  </span>

                  <div class="view-mode-switch">
                    <button
                      type="button"
                      class="filter-chip"
                      :class="{ 'is-active': opResultViewMode === 'formatted' }"
                      @click="opResultViewMode = 'formatted'"
                    >
                      {{ t('bank.opViewFormattedBtn') }}
                    </button>
                    <button
                      type="button"
                      class="filter-chip"
                      :class="{ 'is-active': opResultViewMode === 'raw' }"
                      @click="opResultViewMode = 'raw'"
                    >
                      {{ t('bank.opViewRawJsonBtn') }}
                    </button>
                  </div>
                </div>

                <!-- SQL Table View -->
                <template v-if="opResultViewMode === 'formatted' && selectedOpResult.sql">
                  <div class="sql-summary-strip">
                    <span class="sm-pill-badge sm-mono">
                      {{ t('bank.opRowCountLabel') }}: {{ selectedOpResult.sql.row_count }}
                    </span>
                    <span class="sm-pill-badge sm-mono">
                      {{ t('bank.opAffectedRowsLabel') }}: {{ selectedOpResult.sql.affected_rows }}
                    </span>
                    <span
                      v-if="selectedOpResult.sql.last_insert_id !== null"
                      class="sm-pill-badge sm-mono"
                    >
                      {{ t('bank.opLastInsertIdLabel') }}:
                      {{ selectedOpResult.sql.last_insert_id }}
                    </span>
                    <span
                      v-if="selectedOpResult.sql.truncated"
                      class="sm-pill-badge sm-pill-badge--warning"
                    >
                      {{ t('bank.opTruncatedBadge') }}
                    </span>
                  </div>

                  <div
                    v-if="selectedOpResult.sql.rows.length === 0"
                    class="field-hint-text"
                  >
                    {{ t('bank.opSqlEmptyRows') }}
                  </div>

                  <div v-else class="sm-bank-result-wrap sm-scroll">
                    <table class="sm-table sm-bank-sql-table">
                      <thead>
                        <tr>
                          <th v-for="col in selectedOpResult.sql.columns" :key="col">
                            {{ col }}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr v-for="(row, rIdx) in selectedOpResult.sql.rows" :key="rIdx">
                          <td v-for="col in selectedOpResult.sql.columns" :key="col">
                            {{ formatCellValue(row[col]) }}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </template>

                <!-- Redis Output View -->
                <template v-else-if="opResultViewMode === 'formatted' && selectedOpResult.redis">
                  <div class="sql-summary-strip">
                    <span class="sm-pill-badge sm-mono">
                      {{ t('bank.opRedisCommandLabel') }}: {{ selectedOpResult.redis.command }}
                    </span>
                    <span class="sm-pill-badge sm-mono">
                      {{ selectedOpResult.redis.duration_ms.toFixed(1) }} ms
                    </span>
                  </div>
                  <div class="sm-field">
                    <span class="sm-field-label">{{ t('bank.opRedisValueLabel') }}</span>
                    <pre class="sm-code-pre sm-mono">{{ formatJsonPretty(selectedOpResult.redis.value) }}</pre>
                  </div>
                </template>

                <!-- Raw JSON Fallback / Toggle -->
                <pre v-else class="sm-code-pre sm-mono">{{ formatJsonPretty(selectedOpResult.result_json) }}</pre>

                <!-- Captured Vars Table -->
                <div class="captured-vars-block">
                  <span class="sm-field-label">{{ t('bank.opCapturedVarsTitle') }}</span>
                  <div v-if="capturedVarEntries.length === 0" class="field-hint-text">
                    {{ t('bank.opCapturedVarsEmpty') }}
                  </div>
                  <div v-else class="sm-bank-result-wrap sm-scroll">
                    <table class="sm-table sm-bank-sql-table">
                      <thead>
                        <tr>
                          <th>{{ t('bank.opCaptureVarCol') }}</th>
                          <th>{{ t('bank.opCaptureValueCol') }}</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr v-for="[varName, varVal] in capturedVarEntries" :key="varName">
                          <td>{{ varName }}</td>
                          <td>{{ formatCellValue(varVal) }}</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>

              <div v-else-if="!selectedOpExecError" class="field-hint-text">
                {{ t('bank.opNoResultYet') }}
              </div>
            </div>
          </template>
        </div>
      </div>
    </template>

    <BatchVarModal
      :open="batchVarModalOpen"
      :default-scope="varScopeFilter === 'all' ? 'global' : varScopeFilter"
      :default-api-key="apiKeySuggestions[0]?.value ?? null"
      :existing-keys="batchVarExistingKeys"
      @close="batchVarModalOpen = false"
      @save="handleBatchAddVariables"
    />
  </section>
</template>

<style scoped>
.bank-empty-wrap {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}

.bank-empty-card {
  max-width: 500px;
  border-radius: var(--sm-wb-radius-lg);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  padding: 28px;
}

.bank-empty-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.bank-empty-desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--sm-wb-text-secondary);
}

.bank-accent-icon {
  color: var(--sm-wb-accent);
  flex-shrink: 0;
}

.bank-header-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.bank-title-block {
  min-width: 0;
  flex: 1 1 280px;
}

.bank-title {
  margin: 0 0 4px;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 15px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.bank-subtitle {
  margin: 0;
  font-size: 12px;
  color: var(--sm-wb-text-secondary);
  line-height: 1.45;
}

.bank-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.banner-icon {
  flex-shrink: 0;
  margin-top: 2px;
}

.banner-copy {
  display: flex;
  flex-direction: column;
  gap: 3px;
  flex: 1 1 auto;
  min-width: 0;
}

.bank-dirty-banner {
  align-items: center;
}

.validation-list {
  margin: 4px 0 0;
  padding-left: 16px;
}

.bank-list-empty {
  padding: 16px 10px;
  font-size: 12px;
  color: var(--sm-wb-text-muted);
  text-align: center;
}

.bank-detail-empty {
  flex: 1 1 auto;
  border: 1px dashed var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-md);
  background: var(--sm-wb-panel);
}

.item-top-row,
.item-meta-row,
.item-badges-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.item-badges-row {
  justify-content: flex-start;
  flex-wrap: wrap;
}

.item-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.item-key {
  font-size: 11px;
  color: var(--sm-wb-text-secondary);
}

.item-sub {
  font-size: 11px;
  color: var(--sm-wb-text-muted);
}

.detail-title-group {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.detail-header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.field-error-text {
  font-size: 11px;
  color: var(--sm-wb-danger);
}

.field-hint-text {
  font-size: 11.5px;
  color: var(--sm-wb-text-muted);
}

.inline-control-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.flex-1 {
  flex: 1 1 180px;
  min-width: 0;
}

.var-scope-filter-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  padding: 8px 10px 4px;
  flex-shrink: 0;
}

.filter-chip {
  height: 22px;
  padding: 0 8px;
  border-radius: var(--sm-wb-radius-pill);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  color: var(--sm-wb-text-secondary);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
}

.filter-chip:hover {
  color: var(--sm-wb-text);
  border-color: var(--sm-wb-border-strong);
}

.filter-chip.is-active {
  background: var(--sm-wb-accent-soft);
  border-color: var(--sm-wb-accent-border);
  color: var(--sm-wb-accent);
  font-weight: 600;
}

.var-secret-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
}

.stack-rows {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.arg-index {
  min-width: 24px;
  font-size: 11px;
  color: var(--sm-wb-text-muted);
}

.table-input {
  width: 100%;
  height: 26px;
}

.col-action {
  width: 36px;
  text-align: right;
}

.result-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.result-meta-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.view-mode-switch {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.sql-summary-strip {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.captured-vars-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>

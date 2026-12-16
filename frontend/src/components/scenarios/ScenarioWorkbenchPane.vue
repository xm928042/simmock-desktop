<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Database,
  GitBranch,
  Globe,
  GripVertical,
  Play,
  Plus,
  Save,
  Search,
  ShieldAlert,
  Sliders,
  Trash2,
  XCircle,
} from 'lucide-vue-next'
import AssertionsEditor from '../api/AssertionsEditor.vue'
import { useScenariosStore } from '../../stores/scenarios.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type {
  AssertionOutcome,
  AssertionSpec,
  BankOperationSpec,
  ExtractRuleSpec,
  JsonValue,
  ScenarioPhase,
  ScenarioSpec,
  ScenarioStepKind,
  ScenarioStepSpec,
  StepExecutionOutcome,
} from '../../types/host.ts'
import { cloneValue, createDefaultScenarioStep } from '../../utils/apiDraft.ts'
import { formatDurationMs } from '../../utils/durationFormat.ts'
import { isValidEntityKey } from '../../utils/envBankDraft.ts'
import { formatHostError } from '../../utils/hostError.ts'
import {
  createDefaultScenario,
  detectMainBankOps,
  formatScenarioVariablesJson,
  moveScenarioStep,
  parseScenarioVariablesJson,
  reorderScenarioStep,
  scenarioApiKey,
} from '../../utils/scenarioDraft.ts'

const { t } = useI18n()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()
const scenarios = useScenariosStore()

const LANES: Array<{ phase: ScenarioPhase; titleKey: string; descKey: string }> = [
  { phase: 'setup', titleKey: 'scenarios.laneSetupTitle', descKey: 'scenarios.laneSetupDesc' },
  { phase: 'main', titleKey: 'scenarios.laneMainTitle', descKey: 'scenarios.laneMainDesc' },
  {
    phase: 'teardown',
    titleKey: 'scenarios.laneTeardownTitle',
    descKey: 'scenarios.laneTeardownDesc',
  },
]

const STEP_KINDS: Array<{ kind: ScenarioStepKind; labelKey: string; addKey: string }> = [
  { kind: 'api_call', labelKey: 'api.stepKindApiCall', addKey: 'scenarios.addApiCallBtn' },
  { kind: 'bank_op', labelKey: 'api.stepKindBankOp', addKey: 'scenarios.addBankOpBtn' },
  { kind: 'set_var', labelKey: 'api.stepKindSetVar', addKey: 'scenarios.addSetVarBtn' },
  { kind: 'delay', labelKey: 'api.stepKindDelay', addKey: 'scenarios.addDelayBtn' },
]

const EXTRACT_SOURCES = [
  'jsonpath',
  'header',
  'regex',
  'status',
  'grpc_status',
  'body',
  'latency_ms',
] as const
const EXTRACT_SOURCE_SET = new Set<string>(EXTRACT_SOURCES)

let stepUidCounter = 0
function nextStepUid(): string {
  stepUidCounter += 1
  return `step-uid-${stepUidCounter}`
}

const searchQuery = ref('')
const selectedScenarioId = ref<string | null>(scenarios.selectedScenarioId)
const committedScenarioId = ref('')
const draftScenarioId = ref('')
const scenarioIdError = ref('')

const selectedEnvSlug = ref('')
const variablesCollapsed = ref(false)
const variablesJson = ref('{}')
const variablesJsonError = ref('')
const overrideVarsJsonError = ref('')

const saveNotice = ref('')
const saveActionError = ref('')
const runPreError = ref('')

const stepUidsByPhase = ref<Record<ScenarioPhase, string[]>>({
  setup: [],
  main: [],
  teardown: [],
})
const setVarDraftByUid = ref<Record<string, string>>({})
const delayDraftByUid = ref<Record<string, string>>({})
const delayErrorByUid = ref<Record<string, string>>({})
const expandedStepSections = ref<Record<string, boolean>>({})
const expandedOutcomeAssertions = ref<Record<string, boolean>>({})

const draggingStep = ref<{ fromPhase: ScenarioPhase; index: number } | null>(null)
const dropTargetLane = ref<ScenarioPhase | null>(null)
const dropTargetStep = ref<{ phase: ScenarioPhase; index: number } | null>(null)

let lastSnapshotRevision = -1

// =============================================================================
// Workspace Computeds & Derived Options
// =============================================================================

const allScenarios = computed<ScenarioSpec[]>(() => workspace.activeScenarios)

const filteredScenarios = computed<ScenarioSpec[]>(() => {
  const q = searchQuery.value.trim().toLowerCase()
  if (!q) return allScenarios.value
  return allScenarios.value.filter((sc) => {
    const hay = `${sc.name}\n${sc.id}\n${sc.description}`.toLowerCase()
    return hay.includes(q)
  })
})

const selectedScenario = computed<ScenarioSpec | null>(() => {
  if (allScenarios.value.length === 0) return null
  if (selectedScenarioId.value) {
    const match = allScenarios.value.find((sc) => sc.id === selectedScenarioId.value)
    if (match) return match
  }
  return allScenarios.value[0] ?? null
})

interface ScenarioApiOption {
  key: string
  label: string
}

const availableApiOptions = computed<ScenarioApiOption[]>(() => {
  const seen = new Set<string>()
  const out: ScenarioApiOption[] = []
  for (const api of workspace.activeApis) {
    const key = scenarioApiKey(api)
    if (!key || seen.has(key)) continue
    seen.add(key)
    const displayName = api.name.trim() || api.path
    out.push({
      key,
      label: `${api.protocol.toUpperCase()} · ${displayName} (${key})`,
    })
  }
  return out
})

const availableApiKeySet = computed<Set<string>>(
  () => new Set(availableApiOptions.value.map((item) => item.key)),
)

const availableBankOps = computed<BankOperationSpec[]>(() => workspace.activeBank.operations)

const availableBankOpKeySet = computed<Set<string>>(
  () => new Set(availableBankOps.value.map((op) => op.key)),
)

const selectedBundle = computed(() => {
  const sc = selectedScenario.value
  if (!sc) return null
  return scenarios.bundleById[sc.id] ?? null
})

const selectedRunError = computed(() => {
  const sc = selectedScenario.value
  if (!sc) return null
  return scenarios.errorById[sc.id] ?? null
})

const isRunningSelected = computed<boolean>(() => {
  const sc = selectedScenario.value
  if (!sc) return false
  return Boolean(scenarios.runningById[sc.id])
})

const overrideVarsDraft = computed<string>(() => {
  const sc = selectedScenario.value
  if (!sc) return '{}'
  return scenarios.overrideVarsDraftById[sc.id] ?? '{}'
})

const staticMainBankOps = computed<string[]>(() => {
  const sc = selectedScenario.value
  const proj = workspace.draftProject
  if (!sc || !proj) return []
  return detectMainBankOps(sc, proj)
})

const mainBankOpWarnings = computed<string[]>(() => {
  const unique = new Set<string>()
  for (const opKey of staticMainBankOps.value) {
    const clean = opKey.trim()
    if (clean) unique.add(clean)
  }
  return Array.from(unique)
})

const activeEnvOptionLabel = computed<string>(() => {
  const slug = workspace.activeEnvSlug
  return t('scenarios.activeWorkspaceEnvOption', {
    env: slug || t('scenarios.noActiveWorkspaceEnv'),
  })
})

// =============================================================================
// Validation Gate (All Scenarios + Active Editor Pending Inputs)
// =============================================================================

function getPhaseSteps(sc: ScenarioSpec, phase: ScenarioPhase): ScenarioStepSpec[] {
  switch (phase) {
    case 'setup':
      return sc.setup_steps
    case 'main':
      return sc.main_steps
    case 'teardown':
      return sc.teardown_steps
  }
}

function setPhaseSteps(
  sc: ScenarioSpec,
  phase: ScenarioPhase,
  steps: ScenarioStepSpec[],
): void {
  switch (phase) {
    case 'setup':
      sc.setup_steps = steps
      break
    case 'main':
      sc.main_steps = steps
      break
    case 'teardown':
      sc.teardown_steps = steps
      break
  }
}

function phaseDisplayName(phase: ScenarioPhase): string {
  switch (phase) {
    case 'setup':
      return t('workbench.scenarioSetup')
    case 'main':
      return t('workbench.scenarioMain')
    case 'teardown':
      return t('workbench.scenarioTeardown')
  }
}

const scenarioValidationErrors = computed<string[]>(() => {
  const errors: string[] = []
  const seenScenarioIds = new Set<string>()

  for (const sc of allScenarios.value) {
    const cleanId = sc.id.trim()
    const scLabel = sc.name.trim() || cleanId || '(empty)'
    if (!isValidEntityKey(cleanId)) {
      errors.push(t('scenarios.validationInvalidId', { name: scLabel }))
    } else if (seenScenarioIds.has(cleanId)) {
      errors.push(t('scenarios.validationDuplicateId', { id: cleanId }))
    } else {
      seenScenarioIds.add(cleanId)
    }

    const seenStepIds = new Set<string>()
    for (const lane of LANES) {
      for (const step of getPhaseSteps(sc, lane.phase)) {
        const cleanStepId = step.id.trim()
        if (!cleanStepId) {
          errors.push(
            t('scenarios.validationEmptyStepId', {
              scenario: scLabel,
              phase: phaseDisplayName(lane.phase),
            }),
          )
        } else if (seenStepIds.has(cleanStepId)) {
          errors.push(
            t('scenarios.validationDuplicateStepId', {
              scenario: scLabel,
              stepId: cleanStepId,
            }),
          )
        } else {
          seenStepIds.add(cleanStepId)
        }

        if (step.kind === 'delay') {
          const delay = step.delay_ms ?? 0
          if (!Number.isInteger(delay) || delay < 0 || delay > 600000) {
            errors.push(
              t('scenarios.validationInvalidDelay', {
                scenario: scLabel,
                stepId: cleanStepId || '(empty)',
              }),
            )
          }
        }
      }
    }
  }

  if (
    scenarioIdError.value ||
    variablesJsonError.value ||
    Object.values(delayErrorByUid.value).some((msg) => Boolean(msg))
  ) {
    errors.push(t('scenarios.validationPendingError'))
  }

  return errors
})

const hasValidationErrors = computed<boolean>(() => scenarioValidationErrors.value.length > 0)

// =============================================================================
// Scenario Loading, Selection & Lifecycle Sync
// =============================================================================

function validateOverrideDraftText(raw: string): void {
  const parsed = parseScenarioVariablesJson(raw)
  overrideVarsJsonError.value = parsed.ok ? '' : t('scenarios.overrideVarsJsonInvalid')
}

function clearUiStepCaches(): void {
  stepUidsByPhase.value = { setup: [], main: [], teardown: [] }
  setVarDraftByUid.value = {}
  delayDraftByUid.value = {}
  delayErrorByUid.value = {}
  expandedStepSections.value = {}
}

function hydrateStepUiDraft(uid: string, step: ScenarioStepSpec): void {
  setVarDraftByUid.value = {
    ...setVarDraftByUid.value,
    [uid]: formatStepVarDraft(step.value),
  }
  delayDraftByUid.value = {
    ...delayDraftByUid.value,
    [uid]: String(step.delay_ms ?? 0),
  }
  delayErrorByUid.value = {
    ...delayErrorByUid.value,
    [uid]: '',
  }
}

function syncStepUidsForScenario(sc: ScenarioSpec | null, resetAll: boolean): void {
  if (!sc) {
    clearUiStepCaches()
    return
  }
  if (resetAll) {
    clearUiStepCaches()
  }
  const nextByPhase: Record<ScenarioPhase, string[]> = { setup: [], main: [], teardown: [] }
  const nextSetVars: Record<string, string> = resetAll ? {} : { ...setVarDraftByUid.value }
  const nextDelays: Record<string, string> = resetAll ? {} : { ...delayDraftByUid.value }
  const nextDelayErrors: Record<string, string> = resetAll ? {} : { ...delayErrorByUid.value }
  const activeUids = new Set<string>()

  for (const lane of LANES) {
    const steps = getPhaseSteps(sc, lane.phase)
    const existing = resetAll ? [] : stepUidsByPhase.value[lane.phase]
    const list: string[] = []
    for (let i = 0; i < steps.length; i += 1) {
      const uid = existing[i] ?? nextStepUid()
      list.push(uid)
      activeUids.add(uid)
      if (!(uid in nextSetVars)) {
        nextSetVars[uid] = formatStepVarDraft(steps[i].value)
      }
      if (!(uid in nextDelays)) {
        nextDelays[uid] = String(steps[i].delay_ms ?? 0)
      }
      if (!(uid in nextDelayErrors)) {
        nextDelayErrors[uid] = ''
      }
    }
    nextByPhase[lane.phase] = list
  }

  // Prune removed UID entries
  for (const key of Object.keys(nextSetVars)) {
    if (!activeUids.has(key)) delete nextSetVars[key]
  }
  for (const key of Object.keys(nextDelays)) {
    if (!activeUids.has(key)) delete nextDelays[key]
  }
  for (const key of Object.keys(nextDelayErrors)) {
    if (!activeUids.has(key)) delete nextDelayErrors[key]
  }

  stepUidsByPhase.value = nextByPhase
  setVarDraftByUid.value = nextSetVars
  delayDraftByUid.value = nextDelays
  delayErrorByUid.value = nextDelayErrors
}

function getStepUid(phase: ScenarioPhase, index: number): string {
  return stepUidsByPhase.value[phase][index] ?? `${phase}-fallback-${index}`
}

function loadScenarioIntoEditor(sc: ScenarioSpec | null, reloadVars = true): void {
  const sameScenario = (sc?.id ?? null) === (committedScenarioId.value || null)
  scenarioIdError.value = ''
  if (!sameScenario || !sc) {
    expandedOutcomeAssertions.value = {}
  }
  draggingStep.value = null
  dropTargetLane.value = null
  dropTargetStep.value = null

  if (!sc) {
    clearUiStepCaches()
    selectedScenarioId.value = null
    committedScenarioId.value = ''
    draftScenarioId.value = ''
    scenarios.selectScenario(null)
    variablesJson.value = '{}'
    variablesJsonError.value = ''
    overrideVarsJsonError.value = ''
    return
  }

  selectedScenarioId.value = sc.id
  committedScenarioId.value = sc.id
  draftScenarioId.value = sc.id
  scenarios.selectScenario(sc.id)
  syncStepUidsForScenario(sc, reloadVars || !sameScenario)

  if (reloadVars) {
    variablesJson.value = formatScenarioVariablesJson(sc.variables)
    variablesJsonError.value = ''
  } else {
    const parsed = parseScenarioVariablesJson(variablesJson.value)
    variablesJsonError.value = parsed.ok ? '' : t('scenarios.variablesJsonInvalid')
  }

  validateOverrideDraftText(scenarios.overrideVarsDraftById[sc.id] ?? '{}')
}

function reconcileSelectedScenario(forceReloadVars: boolean): void {
  const target =
    (selectedScenarioId.value
      ? allScenarios.value.find((sc) => sc.id === selectedScenarioId.value)
      : undefined) ??
    allScenarios.value[0] ??
    null

  if (
    selectedEnvSlug.value &&
    !workspace.activeEnvironments.some((env) => env.slug === selectedEnvSlug.value)
  ) {
    selectedEnvSlug.value = ''
  }

  const switchedScenario = (target?.id ?? null) !== (committedScenarioId.value || null)
  loadScenarioIntoEditor(target, forceReloadVars || switchedScenario)
}

watch(
  [() => workspace.activeWorkspaceId, () => workspace.snapshotRevision],
  ([nextWsId, nextRev], prevTuple) => {
    const switchedWorkspace = Boolean(prevTuple && nextWsId !== prevTuple[0])
    if (switchedWorkspace) {
      scenarios.resetForWorkspace()
      selectedEnvSlug.value = ''
    }
    saveNotice.value = ''
    saveActionError.value = ''
    runPreError.value = ''
    const forceReloadVars = switchedWorkspace || !prevTuple || nextRev !== lastSnapshotRevision
    lastSnapshotRevision = nextRev
    reconcileSelectedScenario(forceReloadVars)
  },
  { immediate: true },
)

watch(
  () => allScenarios.value.map((sc) => sc.id).join('\0'),
  () => {
    const currentId = committedScenarioId.value
    const stillExists = currentId ? allScenarios.value.some((sc) => sc.id === currentId) : false
    if (!stillExists) {
      reconcileSelectedScenario(true)
    } else if (selectedScenario.value) {
      syncStepUidsForScenario(selectedScenario.value, false)
    }
  },
)

function selectScenarioCard(sc: ScenarioSpec): void {
  if (selectedScenario.value?.id === sc.id) return
  saveNotice.value = ''
  saveActionError.value = ''
  runPreError.value = ''
  loadScenarioIntoEditor(sc, true)
}

// =============================================================================
// Scenario CRUD & Metadata Mutators
// =============================================================================

function updateSelectedScenario(mutator: (draft: ScenarioSpec) => void): boolean {
  const current = selectedScenario.value
  if (!current) return false
  saveNotice.value = ''
  saveActionError.value = ''
  runPreError.value = ''
  let mutated = false
  workspace.mutateDraftProject((project) => {
    const idx = project.scenarios.findIndex((item) => item.id === current.id)
    if (idx < 0) return
    const next = cloneValue(project.scenarios[idx])
    mutator(next)
    project.scenarios.splice(idx, 1, next)
    mutated = true
  })
  return mutated
}

function validateScenarioIdCandidate(rawId: string, currentCommittedId: string): string {
  const trimmed = rawId.trim()
  if (!isValidEntityKey(trimmed)) {
    return t('scenarios.scenarioIdInvalid')
  }
  const collision = allScenarios.value.some(
    (sc) => sc.id !== currentCommittedId && sc.id === trimmed,
  )
  if (collision) {
    return t('scenarios.scenarioIdInvalid')
  }
  return ''
}

function handleScenarioIdInput(): void {
  saveNotice.value = ''
  saveActionError.value = ''
  runPreError.value = ''
  scenarioIdError.value = validateScenarioIdCandidate(
    draftScenarioId.value,
    committedScenarioId.value,
  )
}

function commitScenarioIdRename(): boolean {
  const current = selectedScenario.value
  if (!current) return true
  const origId = committedScenarioId.value || current.id
  if (scenarios.runningById[origId]) {
    draftScenarioId.value = origId
    scenarioIdError.value = t('scenarios.renameBlockedWhileRunning')
    return false
  }
  const nextId = draftScenarioId.value.trim()
  const err = validateScenarioIdCandidate(nextId, origId)
  scenarioIdError.value = err
  if (err) return false

  if (nextId === origId) {
    draftScenarioId.value = nextId
    return true
  }

  const nextSpec = cloneValue(current)
  nextSpec.id = nextId
  const updated = workspace.upsertScenario(nextSpec, origId)
  if (!updated) {
    scenarioIdError.value = t('scenarios.scenarioIdInvalid')
    return false
  }
  scenarios.renameScenarioState(origId, updated.id)
  committedScenarioId.value = updated.id
  selectedScenarioId.value = updated.id
  draftScenarioId.value = updated.id
  scenarios.selectScenario(updated.id)
  return true
}

function handleCreateScenario(): void {
  saveNotice.value = ''
  saveActionError.value = ''
  runPreError.value = ''
  const created = createDefaultScenario(allScenarios.value.map((sc) => sc.id))
  const inserted = workspace.upsertScenario(created)
  if (inserted) {
    loadScenarioIntoEditor(inserted, true)
  }
}

function handleDuplicateScenario(sc: ScenarioSpec): void {
  saveNotice.value = ''
  saveActionError.value = ''
  runPreError.value = ''
  const copy = workspace.duplicateScenario(sc.id)
  if (copy) {
    loadScenarioIntoEditor(copy, true)
  }
}

function handleDeleteScenario(sc: ScenarioSpec): void {
  if (scenarios.runningById[sc.id]) return
  if (
    typeof window !== 'undefined' &&
    !window.confirm(
      t('scenarios.confirmDeleteScenario', {
        name: sc.name || sc.id,
        id: sc.id,
      }),
    )
  ) {
    return
  }
  saveNotice.value = ''
  saveActionError.value = ''
  runPreError.value = ''
  const wasSelected = selectedScenario.value?.id === sc.id
  const deleted = workspace.deleteScenario(sc.id)
  if (deleted) {
    scenarios.deleteScenarioState(sc.id)
    if (wasSelected) {
      loadScenarioIntoEditor(allScenarios.value[0] ?? null, true)
    }
  }
}

// =============================================================================
// Variables Card Editors
// =============================================================================

function handleVariablesJsonInput(raw: string): void {
  variablesJson.value = raw
  saveNotice.value = ''
  saveActionError.value = ''
  runPreError.value = ''
  const parsed = parseScenarioVariablesJson(raw)
  if (!parsed.ok) {
    variablesJsonError.value = t('scenarios.variablesJsonInvalid')
    return
  }
  variablesJsonError.value = ''
  updateSelectedScenario((sc) => {
    sc.variables = parsed.variables
  })
}

function handleFormatVariablesJson(): void {
  const parsed = parseScenarioVariablesJson(variablesJson.value)
  if (!parsed.ok) {
    variablesJsonError.value = t('scenarios.variablesJsonInvalid')
    return
  }
  variablesJsonError.value = ''
  variablesJson.value = formatScenarioVariablesJson(parsed.variables)
  updateSelectedScenario((sc) => {
    sc.variables = parsed.variables
  })
}

function handleOverrideVarsInput(raw: string): void {
  const sc = selectedScenario.value
  if (!sc) return
  runPreError.value = ''
  scenarios.setOverrideVarsDraft(sc.id, raw)
  validateOverrideDraftText(raw)
}

function handleFormatOverrideVars(): void {
  const sc = selectedScenario.value
  if (!sc) return
  const parsed = parseScenarioVariablesJson(overrideVarsDraft.value)
  if (!parsed.ok) {
    overrideVarsJsonError.value = t('scenarios.overrideVarsJsonInvalid')
    return
  }
  overrideVarsJsonError.value = ''
  scenarios.setOverrideVarsDraft(sc.id, formatScenarioVariablesJson(parsed.variables))
}

// =============================================================================
// 3-Lane Orchestration Step Controls & Drag-and-Drop
// =============================================================================

function collectAllStepIds(sc: ScenarioSpec): Set<string> {
  const ids = new Set<string>()
  for (const lane of LANES) {
    for (const step of getPhaseSteps(sc, lane.phase)) {
      const trimmed = step.id.trim()
      if (trimmed) ids.add(trimmed)
    }
  }
  return ids
}

function pickUniqueStepId(baseId: string, sc: ScenarioSpec): string {
  const taken = collectAllStepIds(sc)
  if (!taken.has(baseId)) return baseId
  for (let idx = 2; idx <= 9999; idx += 1) {
    const candidate = `${baseId}-${idx}`
    if (!taken.has(candidate)) return candidate
  }
  return `${baseId}-${Date.now()}`
}

function handleAddStep(phase: ScenarioPhase, kind: ScenarioStepKind): void {
  const newUid = nextStepUid()
  let createdStep: ScenarioStepSpec | null = null
  const updated = updateSelectedScenario((sc) => {
    const step = createDefaultScenarioStep(kind)
    step.id = pickUniqueStepId(step.id, sc)
    createdStep = step
    const steps = [...getPhaseSteps(sc, phase), step]
    setPhaseSteps(sc, phase, steps)
  })
  if (updated && createdStep) {
    stepUidsByPhase.value = {
      ...stepUidsByPhase.value,
      [phase]: [...stepUidsByPhase.value[phase], newUid],
    }
    hydrateStepUiDraft(newUid, createdStep)
  }
}

function handleReorderStep(phase: ScenarioPhase, index: number, delta: -1 | 1): void {
  const current = selectedScenario.value
  if (!current) return
  const updated = reorderScenarioStep(current, phase, index, delta)
  const applied = updateSelectedScenario((sc) => {
    sc.setup_steps = updated.setup_steps
    sc.main_steps = updated.main_steps
    sc.teardown_steps = updated.teardown_steps
  })
  if (applied) {
    const list = [...stepUidsByPhase.value[phase]]
    const target = index + delta
    if (index >= 0 && index < list.length && target >= 0 && target < list.length) {
      const [moved] = list.splice(index, 1)
      list.splice(target, 0, moved)
      stepUidsByPhase.value = {
        ...stepUidsByPhase.value,
        [phase]: list,
      }
    }
  }
}

function handleTransferStep(
  fromPhase: ScenarioPhase,
  index: number,
  toPhase: ScenarioPhase,
  targetIndex?: number,
): void {
  const current = selectedScenario.value
  if (!current) return
  const updated = moveScenarioStep(current, fromPhase, index, toPhase, targetIndex)
  const applied = updateSelectedScenario((sc) => {
    sc.setup_steps = updated.setup_steps
    sc.main_steps = updated.main_steps
    sc.teardown_steps = updated.teardown_steps
  })
  if (applied) {
    const nextByPhase: Record<ScenarioPhase, string[]> = {
      setup: [...stepUidsByPhase.value.setup],
      main: [...stepUidsByPhase.value.main],
      teardown: [...stepUidsByPhase.value.teardown],
    }
    const sourceUids = nextByPhase[fromPhase]
    if (index >= 0 && index < sourceUids.length) {
      const [movedUid] = sourceUids.splice(index, 1)
      const destUids = nextByPhase[toPhase]
      if (typeof targetIndex === 'number' && Number.isFinite(targetIndex)) {
        let insertAt = Math.trunc(targetIndex)
        if (fromPhase === toPhase && index < insertAt) {
          insertAt -= 1
        }
        const bounded = Math.max(0, Math.min(destUids.length, insertAt))
        destUids.splice(bounded, 0, movedUid)
      } else {
        destUids.push(movedUid)
      }
      stepUidsByPhase.value = nextByPhase
    }
  }
}

function handleDeleteStep(phase: ScenarioPhase, index: number): void {
  const uid = getStepUid(phase, index)
  const removed = updateSelectedScenario((sc) => {
    const steps = [...getPhaseSteps(sc, phase)]
    steps.splice(index, 1)
    setPhaseSteps(sc, phase, steps)
  })
  if (removed) {
    const list = [...stepUidsByPhase.value[phase]]
    list.splice(index, 1)
    stepUidsByPhase.value = {
      ...stepUidsByPhase.value,
      [phase]: list,
    }
    const nextSetVars = { ...setVarDraftByUid.value }
    delete nextSetVars[uid]
    setVarDraftByUid.value = nextSetVars

    const nextDelays = { ...delayDraftByUid.value }
    delete nextDelays[uid]
    delayDraftByUid.value = nextDelays

    const nextDelayErrs = { ...delayErrorByUid.value }
    delete nextDelayErrs[uid]
    delayErrorByUid.value = nextDelayErrs

    const nextExpanded = { ...expandedStepSections.value }
    delete nextExpanded[`extract:${uid}`]
    delete nextExpanded[`assertions:${uid}`]
    expandedStepSections.value = nextExpanded
  }
}

function mutateStep(
  phase: ScenarioPhase,
  index: number,
  mutator: (step: ScenarioStepSpec) => void,
): void {
  updateSelectedScenario((sc) => {
    const steps = getPhaseSteps(sc, phase)
    if (!steps[index]) return
    mutator(steps[index])
  })
}

function handleStepKindChange(
  phase: ScenarioPhase,
  index: number,
  nextKind: ScenarioStepKind,
): void {
  const uid = getStepUid(phase, index)
  let updatedStep: ScenarioStepSpec | null = null
  mutateStep(phase, index, (step) => {
    const fresh = createDefaultScenarioStep(nextKind)
    step.kind = nextKind
    step.api_key = fresh.api_key
    step.operation_key = fresh.operation_key
    step.override_body = fresh.override_body
    step.var_name = fresh.var_name
    step.value = fresh.value
    step.delay_ms = fresh.delay_ms
    updatedStep = step
  })
  if (updatedStep) {
    hydrateStepUiDraft(uid, updatedStep)
  }
}

function handleStepDelayInput(phase: ScenarioPhase, index: number, raw: string): void {
  const uid = getStepUid(phase, index)
  delayDraftByUid.value = {
    ...delayDraftByUid.value,
    [uid]: raw,
  }
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    delayErrorByUid.value = {
      ...delayErrorByUid.value,
      [uid]: t('scenarios.stepDelayInvalid'),
    }
    return
  }
  const parsed = Number(trimmed)
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 600000) {
    delayErrorByUid.value = {
      ...delayErrorByUid.value,
      [uid]: t('scenarios.stepDelayInvalid'),
    }
    return
  }
  delayErrorByUid.value = {
    ...delayErrorByUid.value,
    [uid]: '',
  }
  mutateStep(phase, index, (step) => {
    step.delay_ms = parsed
  })
}

function handleStepVarValueInput(phase: ScenarioPhase, index: number, raw: string): void {
  const uid = getStepUid(phase, index)
  setVarDraftByUid.value = {
    ...setVarDraftByUid.value,
    [uid]: raw,
  }
  mutateStep(phase, index, (step) => {
    step.value = parseJsonInput(raw)
  })
}

function formatStepVarDraft(val: JsonValue | null | undefined): string {
  if (val === undefined) return ''
  if (val === null) return 'null'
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

function sectionToggleKey(section: 'extract' | 'assertions', uid: string): string {
  return `${section}:${uid}`
}

function isStepSectionExpanded(
  section: 'extract' | 'assertions',
  phase: ScenarioPhase,
  idx: number,
): boolean {
  const uid = getStepUid(phase, idx)
  return Boolean(expandedStepSections.value[sectionToggleKey(section, uid)])
}

function toggleStepSection(
  section: 'extract' | 'assertions',
  phase: ScenarioPhase,
  idx: number,
): void {
  const uid = getStepUid(phase, idx)
  const key = sectionToggleKey(section, uid)
  expandedStepSections.value = {
    ...expandedStepSections.value,
    [key]: !expandedStepSections.value[key],
  }
}

function handleAddExtractRule(phase: ScenarioPhase, stepIndex: number): void {
  const uid = getStepUid(phase, stepIndex)
  const key = sectionToggleKey('extract', uid)
  expandedStepSections.value = { ...expandedStepSections.value, [key]: true }
  mutateStep(phase, stepIndex, (step) => {
    const list: ExtractRuleSpec[] = step.extract ? [...step.extract] : []
    list.push({ var: '', source: 'jsonpath', expr: '$.data' })
    step.extract = list
  })
}

function handleUpdateExtractRule(
  phase: ScenarioPhase,
  stepIndex: number,
  extractIndex: number,
  field: keyof ExtractRuleSpec,
  value: string,
): void {
  mutateStep(phase, stepIndex, (step) => {
    const list: ExtractRuleSpec[] = step.extract ? [...step.extract] : []
    if (!list[extractIndex]) return
    list[extractIndex] = { ...list[extractIndex], [field]: value }
    step.extract = list
  })
}

function handleRemoveExtractRule(
  phase: ScenarioPhase,
  stepIndex: number,
  extractIndex: number,
): void {
  mutateStep(phase, stepIndex, (step) => {
    const list: ExtractRuleSpec[] = step.extract ? [...step.extract] : []
    list.splice(extractIndex, 1)
    step.extract = list
  })
}

function handleStepAssertionsUpdate(
  phase: ScenarioPhase,
  stepIndex: number,
  assertions: AssertionSpec[],
): void {
  mutateStep(phase, stepIndex, (step) => {
    step.assertions = assertions
  })
}

// HTML5 Drag & Drop (optional enhancement over accessible buttons)
function handleStepDragStart(
  fromPhase: ScenarioPhase,
  index: number,
  event: DragEvent,
): void {
  draggingStep.value = { fromPhase, index }
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', `${fromPhase}:${index}`)
  }
}

function handleStepDragEnd(): void {
  draggingStep.value = null
  dropTargetLane.value = null
  dropTargetStep.value = null
}

function handleLaneDragOver(phase: ScenarioPhase, event: DragEvent): void {
  if (!draggingStep.value) return
  event.preventDefault()
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = 'move'
  }
  dropTargetLane.value = phase
  dropTargetStep.value = null
}

function handleLaneDragLeave(phase: ScenarioPhase, event: DragEvent): void {
  const currentEl = event.currentTarget as HTMLElement | null
  const related = event.relatedTarget as Node | null
  if (currentEl && related && currentEl.contains(related)) {
    return
  }
  if (dropTargetLane.value === phase) {
    dropTargetLane.value = null
  }
  if (dropTargetStep.value?.phase === phase) {
    dropTargetStep.value = null
  }
}

function handleLaneDrop(phase: ScenarioPhase, event: DragEvent): void {
  event.preventDefault()
  const activeDrag = draggingStep.value
  handleStepDragEnd()
  if (!activeDrag) return
  handleTransferStep(activeDrag.fromPhase, activeDrag.index, phase)
}

function handleStepDragOver(
  phase: ScenarioPhase,
  index: number,
  event: DragEvent,
): void {
  if (!draggingStep.value) return
  event.preventDefault()
  event.stopPropagation()
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = 'move'
  }
  dropTargetLane.value = phase
  dropTargetStep.value = { phase, index }
}

function handleStepDrop(phase: ScenarioPhase, index: number, event: DragEvent): void {
  event.preventDefault()
  event.stopPropagation()
  const activeDrag = draggingStep.value
  handleStepDragEnd()
  if (!activeDrag) return
  if (activeDrag.fromPhase === phase && activeDrag.index === index) return
  handleTransferStep(activeDrag.fromPhase, activeDrag.index, phase, index)
}

// =============================================================================
// Save & FR-06 Consistency-Gated Run
// =============================================================================

async function handleSaveWorkspace(): Promise<void> {
  saveNotice.value = ''
  saveActionError.value = ''
  runPreError.value = ''

  if (!commitScenarioIdRename()) {
    saveActionError.value =
      scenarioIdError.value || scenarioValidationErrors.value[0] || t('scenarios.validationPendingError')
    return
  }

  const parsedVars = parseScenarioVariablesJson(variablesJson.value)
  if (!parsedVars.ok) {
    variablesJsonError.value = t('scenarios.variablesJsonInvalid')
    saveActionError.value = variablesJsonError.value
    return
  }

  if (hasValidationErrors.value) {
    saveActionError.value =
      scenarioValidationErrors.value[0] ?? t('scenarios.validationPendingError')
    return
  }

  const saved = await workspace.saveWorkspace()
  if (saved) {
    saveNotice.value = t('scenarios.saveSuccessMsg')
  } else if (workspace.lastError) {
    saveActionError.value = formatHostError(workspace.lastError, workbench.locale)
  }
}

async function handleRunScenario(): Promise<void> {
  const sc = selectedScenario.value
  if (!sc) return
  runPreError.value = ''
  saveNotice.value = ''
  saveActionError.value = ''

  if (!commitScenarioIdRename()) {
    runPreError.value = scenarioIdError.value || t('scenarios.validationPendingError')
    return
  }
  const committed = selectedScenario.value
  if (!committed) return

  const parsedVars = parseScenarioVariablesJson(variablesJson.value)
  if (!parsedVars.ok) {
    variablesJsonError.value = t('scenarios.variablesJsonInvalid')
    runPreError.value = variablesJsonError.value
    return
  }
  variablesJsonError.value = ''

  const parsedOverride = parseScenarioVariablesJson(overrideVarsDraft.value)
  if (!parsedOverride.ok) {
    overrideVarsJsonError.value = t('scenarios.overrideVarsJsonInvalid')
    runPreError.value = overrideVarsJsonError.value
    return
  }
  overrideVarsJsonError.value = ''

  if (hasValidationErrors.value) {
    runPreError.value =
      scenarioValidationErrors.value[0] ?? t('scenarios.validationPendingError')
    return
  }

  const opWsId = workspace.activeWorkspaceId
  const targetId = committed.id
  if (!opWsId) return

  if (workspace.isDirty) {
    const saved = await workspace.saveWorkspace()
    if (!saved) {
      runPreError.value = workspace.lastError
        ? formatHostError(workspace.lastError, workbench.locale)
        : t('scenarios.saveBeforeRunFailed')
      return
    }
    if (workspace.isDirty) {
      runPreError.value = t('scenarios.saveBeforeRunDirty')
      return
    }
  }

  // Re-verify active workspace and selection before executing persisted snapshot.
  if (workspace.activeWorkspaceId !== opWsId || selectedScenario.value?.id !== targetId) {
    return
  }

  await scenarios.runScenario(
    targetId,
    selectedEnvSlug.value ? selectedEnvSlug.value : null,
    parsedOverride.variables,
  )
}

// =============================================================================
// Diagnostics Formatting Helpers (Plaintext Only)
// =============================================================================

function formatPlainValue(val: JsonValue | null | undefined): string {
  if (val === undefined) return ''
  if (val === null) return 'null'
  if (typeof val === 'string') return val
  if (typeof val === 'number' || typeof val === 'boolean') return String(val)
  try {
    return JSON.stringify(val)
  } catch {
    return String(val)
  }
}

function outcomeKey(phase: ScenarioPhase, idx: number, outcome: StepExecutionOutcome): string {
  return `${phase}:${idx}:${outcome.step_id}`
}

function isOutcomeAssertionsOpen(key: string): boolean {
  return Boolean(expandedOutcomeAssertions.value[key])
}

function toggleOutcomeAssertions(key: string): void {
  expandedOutcomeAssertions.value = {
    ...expandedOutcomeAssertions.value,
    [key]: !expandedOutcomeAssertions.value[key],
  }
}

function localizedAssertionMessage(item: AssertionOutcome): string {
  if (workbench.locale === 'zh-CN') {
    return item.message_zh || item.message_en
  }
  return item.message_en || item.message_zh
}

function phaseResultsForReport(phase: ScenarioPhase): StepExecutionOutcome[] {
  const report = selectedBundle.value?.report
  if (!report) return []
  switch (phase) {
    case 'setup':
      return report.setup_results
    case 'main':
      return report.main_results
    case 'teardown':
      return report.teardown_results
  }
}

const finalVarEntries = computed<Array<[string, JsonValue]>>(() => {
  const report = selectedBundle.value?.report
  if (!report) return []
  return Object.entries(report.final_vars ?? {})
})

function stepKindLabel(kind: ScenarioStepKind): string {
  const found = STEP_KINDS.find((item) => item.kind === kind)
  return found ? t(found.labelKey) : kind
}
</script>

<template>
  <section class="sm-scenario-pane" data-testid="scenario-workbench-pane">
    <!-- No-Workspace Empty State -->
    <div v-if="!workspace.activeWorkspaceId" class="scenario-empty-wrap">
      <div class="sm-empty-state scenario-empty-card">
        <GitBranch :size="26" class="scenario-accent-icon" />
        <h2 class="scenario-empty-title">{{ t('scenarios.noWorkspaceTitle') }}</h2>
        <p class="scenario-empty-desc">{{ t('scenarios.noWorkspaceDesc') }}</p>
        <button
          type="button"
          class="sm-btn sm-btn--primary"
          data-testid="scenario-back-collections-btn"
          @click="workbench.setActiveModule('api_caller')"
        >
          <ArrowLeft :size="14" />
          <span>{{ t('scenarios.backToCollections') }}</span>
        </button>
      </div>
    </div>

    <template v-else>
      <!-- Top Header & Consistency Gate Banners -->
      <header class="sm-scenario-header">
        <div class="scenario-header-top">
          <div class="scenario-title-block">
            <h2 class="scenario-title">
              <GitBranch :size="16" class="scenario-accent-icon" />
              <span>{{ t('scenarios.title') }}</span>
            </h2>
            <p class="scenario-subtitle">{{ t('scenarios.subtitle') }}</p>
          </div>

          <div class="scenario-header-actions">
            <label class="scenario-env-picker">
              <span class="sm-field-label">{{ t('scenarios.targetEnvLabel') }}</span>
              <select
                v-model="selectedEnvSlug"
                class="sm-select scenario-env-select"
                data-testid="scenario-env-select"
              >
                <option value="">{{ activeEnvOptionLabel }}</option>
                <option
                  v-for="env in workspace.activeEnvironments"
                  :key="env.slug"
                  :value="env.slug"
                >
                  [{{ env.scope === 'server' ? t('workbench.envScopeServer') : t('workbench.envScopeLocal') }}]
                  {{ env.name || env.slug }} ({{ env.slug }})
                </option>
              </select>
            </label>

            <span
              class="sm-pill-badge"
              :class="workspace.isDirty ? 'sm-pill-badge--warning' : 'sm-pill-badge--success'"
            >
              {{ workspace.isDirty ? t('envManager.dirtyIndicator') : t('envManager.cleanIndicator') }}
            </span>

            <button
              type="button"
              class="sm-btn"
              :disabled="workspace.saving || hasValidationErrors"
              data-testid="scenario-save-workspace-btn"
              @click="handleSaveWorkspace"
            >
              <Save :size="13" />
              <span>{{ workspace.saving ? t('scenarios.savingBtn') : t('scenarios.saveWorkspaceBtn') }}</span>
            </button>

            <button
              type="button"
              class="sm-btn sm-btn--primary"
              :disabled="
                !selectedScenario ||
                workspace.saving ||
                isRunningSelected ||
                hasValidationErrors ||
                Boolean(overrideVarsJsonError)
              "
              data-testid="scenario-run-btn"
              @click="handleRunScenario"
            >
              <Play :size="13" />
              <span>
                {{ isRunningSelected ? t('scenarios.runningScenarioBtn') : t('scenarios.runScenarioBtn') }}
              </span>
            </button>
          </div>
        </div>

        <!-- Validation Errors Banner -->
        <div
          v-if="hasValidationErrors"
          class="sm-alert sm-alert--danger"
          role="alert"
          data-testid="scenario-validation-banner"
        >
          <AlertTriangle :size="15" class="banner-icon" />
          <div class="banner-copy">
            <strong>{{ t('scenarios.validationBannerTitle') }}</strong>
            <ul class="validation-list">
              <li v-for="(err, idx) in scenarioValidationErrors" :key="idx">{{ err }}</li>
            </ul>
          </div>
        </div>

        <!-- Dirty Workspace Warning Banner (FR-06) -->
        <div
          v-else-if="workspace.isDirty"
          class="sm-alert sm-alert--warning scenario-dirty-banner"
          data-testid="scenario-dirty-banner"
        >
          <AlertTriangle :size="15" class="banner-icon" />
          <div class="banner-copy">
            <strong>{{ t('scenarios.dirtyBannerTitle') }}</strong>
            <span>{{ t('scenarios.dirtyBannerDesc') }}</span>
          </div>
          <button
            type="button"
            class="sm-btn sm-btn--sm sm-btn--primary"
            :disabled="workspace.saving || hasValidationErrors"
            @click="handleSaveWorkspace"
          >
            <Save :size="12" />
            <span>{{ workspace.saving ? t('scenarios.savingBtn') : t('scenarios.saveWorkspaceBtn') }}</span>
          </button>
        </div>

        <!-- Save / Pre-Run Error Feedback -->
        <div v-if="saveNotice" class="sm-alert sm-alert--success">
          <CheckCircle2 :size="14" class="banner-icon" />
          <span>{{ saveNotice }}</span>
        </div>
        <div v-if="saveActionError" class="sm-alert sm-alert--danger" role="alert">
          <AlertTriangle :size="14" class="banner-icon" />
          <span>{{ saveActionError }}</span>
        </div>
        <div v-if="runPreError" class="sm-alert sm-alert--danger" role="alert">
          <AlertTriangle :size="14" class="banner-icon" />
          <span>{{ runPreError }}</span>
        </div>
      </header>

      <!-- Main Split: Left Scenario List + Right 3-Lane Orchestration & Diagnostics -->
      <div class="sm-scenario-split">
        <!-- Left Sidebar -->
        <aside class="sm-scenario-sidebar" data-testid="scenario-sidebar">
          <div class="sm-scenario-sidebar-toolbar">
            <div class="search-input-wrap">
              <Search :size="13" class="search-icon" />
              <input
                v-model="searchQuery"
                type="search"
                class="sm-input search-input"
                :placeholder="t('scenarios.searchPlaceholder')"
                data-testid="scenario-search-input"
              />
            </div>

            <button
              type="button"
              class="sm-btn sm-btn--primary sm-btn--sm"
              data-testid="scenario-new-btn"
              @click="handleCreateScenario"
            >
              <Plus :size="12" />
              <span>{{ t('scenarios.newScenarioBtn') }}</span>
            </button>
          </div>

          <div class="sm-scenario-list sm-scroll">
            <div v-if="filteredScenarios.length === 0" class="sm-empty-state sidebar-empty">
              <span>{{ t('scenarios.emptyList') }}</span>
            </div>

            <div
              v-for="sc in filteredScenarios"
              :key="sc.id"
              class="sm-scenario-list-item"
              :class="{ 'is-selected': selectedScenario?.id === sc.id }"
              role="button"
              tabindex="0"
              :data-testid="`scenario-card-${sc.id}`"
              @click="selectScenarioCard(sc)"
              @keydown.enter.prevent="selectScenarioCard(sc)"
              @keydown.space.prevent="selectScenarioCard(sc)"
            >
              <div class="scenario-card-top">
                <div class="scenario-card-titles">
                  <span class="scenario-card-name">{{ sc.name || sc.id }}</span>
                  <span class="scenario-card-id sm-mono">{{ sc.id }}</span>
                </div>

                <div class="scenario-card-actions">
                  <button
                    type="button"
                    class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
                    :title="t('scenarios.duplicateScenarioBtn')"
                    :aria-label="t('scenarios.duplicateScenarioBtn')"
                    @click.stop="handleDuplicateScenario(sc)"
                  >
                    <Copy :size="12" />
                  </button>
                  <button
                    type="button"
                    class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm del-btn"
                    :disabled="Boolean(scenarios.runningById[sc.id])"
                    :title="t('scenarios.deleteScenarioBtn')"
                    :aria-label="t('scenarios.deleteScenarioBtn')"
                    @click.stop="handleDeleteScenario(sc)"
                  >
                    <Trash2 :size="12" />
                  </button>
                </div>
              </div>

              <div class="scenario-card-chips">
                <span class="sm-pill-badge">
                  {{ t('workbench.scenarioSetup') }}: {{ sc.setup_steps.length }}
                </span>
                <span class="sm-pill-badge">
                  {{ t('workbench.scenarioMain') }}: {{ sc.main_steps.length }}
                </span>
                <span class="sm-pill-badge">
                  {{ t('workbench.scenarioTeardown') }}: {{ sc.teardown_steps.length }}
                </span>

                <span
                  v-if="
                    workspace.draftProject &&
                    detectMainBankOps(sc, workspace.draftProject).length > 0
                  "
                  class="sm-pill-badge sm-pill-badge--warning"
                >
                  <ShieldAlert :size="10" />
                  <span>{{ t('scenarios.mainBankRiskChip') }}</span>
                </span>

                <span
                  v-if="scenarios.bundleById[sc.id]"
                  class="sm-pill-badge"
                  :class="
                    scenarios.bundleById[sc.id].report.passed
                      ? 'sm-pill-badge--success'
                      : 'sm-pill-badge--danger'
                  "
                >
                  {{
                    scenarios.bundleById[sc.id].report.passed
                      ? t('scenarios.lastRunPassedPill')
                      : t('scenarios.lastRunFailedPill')
                  }}
                </span>
              </div>
            </div>
          </div>
        </aside>

        <!-- Right Detail Canvas -->
        <div class="sm-scenario-detail sm-scroll">
          <div v-if="!selectedScenario" class="sm-empty-state detail-empty">
            <GitBranch :size="24" class="scenario-accent-icon" />
            <span>{{ t('scenarios.selectPrompt') }}</span>
          </div>

          <template v-else>
            <!-- Scenario Metadata Card -->
            <section class="sm-section-card">
              <div class="sm-field-grid meta-grid">
                <label class="sm-field">
                  <span class="sm-field-label">{{ t('scenarios.scenarioNameLabel') }}</span>
                  <input
                    type="text"
                    class="sm-input"
                    :value="selectedScenario.name"
                    :placeholder="t('scenarios.scenarioNamePlaceholder')"
                    data-testid="scenario-name-input"
                    @input="
                      updateSelectedScenario((draft) => {
                        draft.name = ($event.target as HTMLInputElement).value
                      })
                    "
                  />
                </label>

                <label class="sm-field">
                  <span class="sm-field-label">{{ t('scenarios.scenarioIdLabel') }}</span>
                  <input
                    v-model="draftScenarioId"
                    type="text"
                    class="sm-input sm-mono"
                    :disabled="isRunningSelected"
                    :placeholder="t('scenarios.scenarioIdPlaceholder')"
                    data-testid="scenario-id-input"
                    @input="handleScenarioIdInput"
                    @blur="commitScenarioIdRename"
                    @keydown.enter.prevent="commitScenarioIdRename"
                  />
                  <span v-if="scenarioIdError" class="field-error">{{ scenarioIdError }}</span>
                  <span v-else class="field-hint">{{ t('scenarios.scenarioIdRenameHint') }}</span>
                </label>
              </div>

              <label class="sm-field">
                <span class="sm-field-label">{{ t('scenarios.scenarioDescLabel') }}</span>
                <input
                  type="text"
                  class="sm-input"
                  :value="selectedScenario.description"
                  :placeholder="t('scenarios.scenarioDescPlaceholder')"
                  @input="
                    updateSelectedScenario((draft) => {
                      draft.description = ($event.target as HTMLInputElement).value
                    })
                  "
                />
              </label>
            </section>

            <!-- High-Risk Main Phase Data Bank Warning Banner -->
            <div
              v-if="mainBankOpWarnings.length > 0"
              class="sm-alert sm-alert--warning"
              role="alert"
              data-testid="scenario-main-bank-warning"
            >
              <ShieldAlert :size="16" class="banner-icon" />
              <div class="banner-copy">
                <strong>{{ t('scenarios.mainBankRiskBannerTitle') }}</strong>
                <span>{{ t('scenarios.mainBankRiskBannerDesc') }}</span>
                <div class="warning-chips">
                  <span
                    v-for="warn in mainBankOpWarnings"
                    :key="warn"
                    class="sm-pill-badge sm-pill-badge--warning sm-mono"
                  >
                    {{ warn }}
                  </span>
                </div>
              </div>
            </div>

            <!-- Collapsible Variables Card (Initial & Run Overrides) -->
            <section class="sm-section-card">
              <div class="sm-section-header">
                <button
                  type="button"
                  class="collapse-toggle-btn"
                  :aria-expanded="!variablesCollapsed"
                  :aria-label="
                    variablesCollapsed
                      ? t('scenarios.variablesExpand')
                      : t('scenarios.variablesCollapse')
                  "
                  @click="variablesCollapsed = !variablesCollapsed"
                >
                  <ChevronDown v-if="!variablesCollapsed" :size="14" />
                  <ChevronRight v-else :size="14" />
                  <span class="sm-section-title">{{ t('scenarios.variablesCardTitle') }}</span>
                  <span class="sm-pill-badge sm-mono">
                    {{ Object.keys(selectedScenario.variables ?? {}).length }}
                  </span>
                  <span
                    v-if="variablesJsonError || overrideVarsJsonError"
                    class="sm-pill-badge sm-pill-badge--danger"
                  >
                    JSON
                  </span>
                </button>
              </div>

              <div v-if="!variablesCollapsed" class="variables-grid">
                <div class="sm-field">
                  <div class="var-label-row">
                    <span class="sm-field-label">{{ t('scenarios.initialVarsLabel') }}</span>
                    <button
                      type="button"
                      class="sm-btn sm-btn--ghost sm-btn--sm"
                      @click="handleFormatVariablesJson"
                    >
                      {{ t('scenarios.formatJsonBtn') }}
                    </button>
                  </div>
                  <textarea
                    rows="5"
                    class="sm-textarea sm-mono"
                    :value="variablesJson"
                    data-testid="scenario-initial-vars-input"
                    @input="handleVariablesJsonInput(($event.target as HTMLTextAreaElement).value)"
                  />
                  <span v-if="variablesJsonError" class="field-error">{{ variablesJsonError }}</span>
                </div>

                <div class="sm-field">
                  <div class="var-label-row">
                    <span class="sm-field-label">{{ t('scenarios.overrideVarsLabel') }}</span>
                    <button
                      type="button"
                      class="sm-btn sm-btn--ghost sm-btn--sm"
                      @click="handleFormatOverrideVars"
                    >
                      {{ t('scenarios.formatJsonBtn') }}
                    </button>
                  </div>
                  <textarea
                    rows="5"
                    class="sm-textarea sm-mono"
                    :value="overrideVarsDraft"
                    data-testid="scenario-override-vars-input"
                    @input="handleOverrideVarsInput(($event.target as HTMLTextAreaElement).value)"
                  />
                  <span v-if="overrideVarsJsonError" class="field-error">
                    {{ overrideVarsJsonError }}
                  </span>
                </div>
              </div>
            </section>

            <!-- 3-Lane Visual Orchestration Canvas (Setup -> Main -> Teardown) -->
            <section class="sm-scenario-lanes" data-testid="scenario-lanes">
              <div
                v-for="lane in LANES"
                :key="lane.phase"
                class="sm-scenario-lane"
                :class="[
                  `sm-scenario-lane--${lane.phase}`,
                  { 'is-drop-target': dropTargetLane === lane.phase },
                ]"
                :data-testid="`scenario-lane-${lane.phase}`"
                @dragover="handleLaneDragOver(lane.phase, $event)"
                @dragleave="handleLaneDragLeave(lane.phase, $event)"
                @drop="handleLaneDrop(lane.phase, $event)"
              >
                <div class="sm-scenario-lane-header">
                  <div class="lane-title-wrap">
                    <div class="lane-title-row">
                      <h3 class="sm-section-title">{{ t(lane.titleKey) }}</h3>
                      <span class="sm-pill-badge sm-pill-badge--accent sm-mono">
                        {{ getPhaseSteps(selectedScenario, lane.phase).length }}
                      </span>
                    </div>
                    <p class="lane-desc">{{ t(lane.descKey) }}</p>
                  </div>

                  <div class="lane-add-bar">
                    <button
                      v-for="item in STEP_KINDS"
                      :key="item.kind"
                      type="button"
                      class="sm-btn sm-btn--sm"
                      :data-testid="`scenario-add-${lane.phase}-${item.kind}`"
                      @click="handleAddStep(lane.phase, item.kind)"
                    >
                      <span>{{ t(item.addKey) }}</span>
                    </button>
                  </div>
                </div>

                <div
                  v-if="getPhaseSteps(selectedScenario, lane.phase).length === 0"
                  class="lane-empty-box"
                >
                  {{ t('scenarios.laneEmptyHint') }}
                </div>

                <div v-else class="lane-step-list">
                  <article
                    v-for="(step, idx) in getPhaseSteps(selectedScenario, lane.phase)"
                    :key="getStepUid(lane.phase, idx)"
                    class="sm-scenario-step-card"
                    :class="{
                      'is-dragging':
                        draggingStep?.fromPhase === lane.phase && draggingStep?.index === idx,
                      'is-drop-before':
                        dropTargetStep?.phase === lane.phase && dropTargetStep?.index === idx,
                      'sm-scenario-step-card--main-bank-risk':
                        lane.phase === 'main' && step.kind === 'bank_op',
                    }"
                    :data-testid="`scenario-step-${lane.phase}-${idx}`"
                    @dragover="handleStepDragOver(lane.phase, idx, $event)"
                    @drop="handleStepDrop(lane.phase, idx, $event)"
                  >
                    <div class="sm-scenario-step-header">
                      <span
                        class="sm-scenario-drag-handle"
                        draggable="true"
                        :title="t('scenarios.dragStepTooltip')"
                        @dragstart="handleStepDragStart(lane.phase, idx, $event)"
                        @dragend="handleStepDragEnd"
                      >
                        <GripVertical :size="14" />
                      </span>

                      <span class="step-index sm-mono">#{{ idx + 1 }}</span>

                      <span class="step-kind-icon">
                        <Globe v-if="step.kind === 'api_call'" :size="13" />
                        <Database v-else-if="step.kind === 'bank_op'" :size="13" />
                        <Sliders v-else-if="step.kind === 'set_var'" :size="13" />
                        <Clock v-else :size="13" />
                      </span>

                      <select
                        class="sm-select step-kind-select"
                        :aria-label="t('scenarios.stepKindLabel')"
                        :value="step.kind"
                        @change="
                          handleStepKindChange(
                            lane.phase,
                            idx,
                            ($event.target as HTMLSelectElement).value as ScenarioStepKind,
                          )
                        "
                      >
                        <option v-for="item in STEP_KINDS" :key="item.kind" :value="item.kind">
                          {{ t(item.labelKey) }}
                        </option>
                      </select>

                      <input
                        type="text"
                        class="sm-input sm-mono step-id-input"
                        :aria-label="t('scenarios.stepIdLabel')"
                        :value="step.id"
                        :placeholder="t('scenarios.stepIdLabel')"
                        @input="
                          mutateStep(lane.phase, idx, (s) => {
                            s.id = ($event.target as HTMLInputElement).value
                          })
                        "
                      />

                      <span
                        v-if="lane.phase === 'main' && step.kind === 'bank_op'"
                        class="sm-pill-badge sm-pill-badge--warning"
                      >
                        <ShieldAlert :size="10" />
                        <span>{{ t('scenarios.stepMainBankOpPill') }}</span>
                      </span>

                      <div class="step-controls">
                        <button
                          type="button"
                          class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
                          :disabled="idx === 0"
                          :title="t('scenarios.stepMoveUp')"
                          :aria-label="t('scenarios.stepMoveUp')"
                          @click="handleReorderStep(lane.phase, idx, -1)"
                        >
                          <ArrowUp :size="12" />
                        </button>
                        <button
                          type="button"
                          class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
                          :disabled="idx === getPhaseSteps(selectedScenario, lane.phase).length - 1"
                          :title="t('scenarios.stepMoveDown')"
                          :aria-label="t('scenarios.stepMoveDown')"
                          @click="handleReorderStep(lane.phase, idx, 1)"
                        >
                          <ArrowDown :size="12" />
                        </button>

                        <button
                          v-for="targetLane in LANES"
                          :key="targetLane.phase"
                          type="button"
                          class="sm-btn sm-btn--ghost sm-btn--sm transfer-btn"
                          :disabled="targetLane.phase === lane.phase"
                          :title="
                            t('scenarios.stepTransferTo', {
                              phase: phaseDisplayName(targetLane.phase),
                            })
                          "
                          @click="handleTransferStep(lane.phase, idx, targetLane.phase)"
                        >
                          <ArrowRight :size="11" />
                          <span>{{ phaseDisplayName(targetLane.phase) }}</span>
                        </button>

                        <button
                          type="button"
                          class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm del-btn"
                          :title="t('scenarios.stepDelete')"
                          :aria-label="t('scenarios.stepDelete')"
                          @click="handleDeleteStep(lane.phase, idx)"
                        >
                          <Trash2 :size="12" />
                        </button>
                      </div>
                    </div>

                    <div class="sm-scenario-step-body">
                      <!-- api_call Fields -->
                      <div v-if="step.kind === 'api_call'" class="step-fields-stack">
                        <div class="sm-field-grid">
                          <label class="sm-field">
                            <span class="sm-field-label">{{ t('scenarios.stepApiSelectLabel') }}</span>
                            <select
                              class="sm-select sm-mono"
                              :value="step.api_key ?? ''"
                              @change="
                                mutateStep(lane.phase, idx, (s) => {
                                  s.api_key = ($event.target as HTMLSelectElement).value
                                })
                              "
                            >
                              <option value="">{{ t('scenarios.stepApiSelectPlaceholder') }}</option>
                              <option
                                v-if="step.api_key && !availableApiKeySet.has(step.api_key)"
                                :value="step.api_key"
                              >
                                {{ step.api_key }} ({{ t('scenarios.customOrMissingOption') }})
                              </option>
                              <option
                                v-for="opt in availableApiOptions"
                                :key="opt.key"
                                :value="opt.key"
                              >
                                {{ opt.label }}
                              </option>
                            </select>
                          </label>

                          <label class="sm-field">
                            <span class="sm-field-label">
                              {{ t('scenarios.stepApiCustomInputLabel') }}
                            </span>
                            <input
                              type="text"
                              class="sm-input sm-mono"
                              :value="step.api_key ?? ''"
                              :placeholder="t('scenarios.stepApiCustomPlaceholder')"
                              @input="
                                mutateStep(lane.phase, idx, (s) => {
                                  s.api_key = ($event.target as HTMLInputElement).value
                                })
                              "
                            />
                          </label>
                        </div>

                        <label class="sm-field">
                          <span class="sm-field-label">
                            {{ t('scenarios.stepOverrideBodyLabel') }}
                          </span>
                          <textarea
                            rows="2"
                            class="sm-textarea sm-mono"
                            :value="step.override_body ?? ''"
                            :placeholder="t('scenarios.stepOverrideBodyPlaceholder')"
                            @input="
                              mutateStep(lane.phase, idx, (s) => {
                                const val = ($event.target as HTMLTextAreaElement).value
                                s.override_body = val.length > 0 ? val : null
                              })
                            "
                          />
                        </label>
                      </div>

                      <!-- bank_op Fields -->
                      <div v-else-if="step.kind === 'bank_op'" class="sm-field-grid">
                        <label class="sm-field">
                          <span class="sm-field-label">
                            {{ t('scenarios.stepBankOpSelectLabel') }}
                          </span>
                          <select
                            class="sm-select sm-mono"
                            :value="step.operation_key ?? ''"
                            @change="
                              mutateStep(lane.phase, idx, (s) => {
                                s.operation_key = ($event.target as HTMLSelectElement).value
                              })
                            "
                          >
                            <option value="">{{ t('scenarios.stepBankOpSelectPlaceholder') }}</option>
                            <option
                              v-if="step.operation_key && !availableBankOpKeySet.has(step.operation_key)"
                              :value="step.operation_key"
                            >
                              {{ step.operation_key }} ({{ t('scenarios.missingBankOpOption') }})
                            </option>
                            <option
                              v-for="op in availableBankOps"
                              :key="op.key"
                              :value="op.key"
                            >
                              {{ op.name || op.key }} ({{ op.key }}) · {{ op.op_type }}
                            </option>
                          </select>
                        </label>
                      </div>

                      <!-- set_var Fields -->
                      <div v-else-if="step.kind === 'set_var'" class="sm-field-grid">
                        <label class="sm-field">
                          <span class="sm-field-label">{{ t('scenarios.stepVarNameLabel') }}</span>
                          <input
                            type="text"
                            class="sm-input sm-mono"
                            :value="step.var_name ?? ''"
                            placeholder="order_id"
                            @input="
                              mutateStep(lane.phase, idx, (s) => {
                                s.var_name = ($event.target as HTMLInputElement).value
                              })
                            "
                          />
                        </label>
                        <label class="sm-field">
                          <span class="sm-field-label">{{ t('scenarios.stepVarValueLabel') }}</span>
                          <input
                            type="text"
                            class="sm-input sm-mono"
                            :value="
                              setVarDraftByUid[getStepUid(lane.phase, idx)] ??
                              formatStepVarDraft(step.value)
                            "
                            placeholder="${faker.uuid()}"
                            @input="
                              handleStepVarValueInput(
                                lane.phase,
                                idx,
                                ($event.target as HTMLInputElement).value,
                              )
                            "
                          />
                        </label>
                      </div>

                      <!-- delay Fields -->
                      <div v-else-if="step.kind === 'delay'" class="sm-field-grid">
                        <label class="sm-field">
                          <span class="sm-field-label">{{ t('scenarios.stepDelayMsLabel') }}</span>
                          <input
                            type="text"
                            inputmode="numeric"
                            class="sm-input sm-mono"
                            :value="
                              delayDraftByUid[getStepUid(lane.phase, idx)] ??
                              String(step.delay_ms ?? 0)
                            "
                            @input="
                              handleStepDelayInput(
                                lane.phase,
                                idx,
                                ($event.target as HTMLInputElement).value,
                              )
                            "
                          />
                          <span
                            v-if="delayErrorByUid[getStepUid(lane.phase, idx)]"
                            class="field-error"
                          >
                            {{ delayErrorByUid[getStepUid(lane.phase, idx)] }}
                          </span>
                        </label>
                      </div>

                      <!-- Collapsible Extract Rules -->
                      <div class="step-subpanel">
                        <div class="step-subpanel-header">
                          <button
                            type="button"
                            class="collapse-toggle-btn"
                            :aria-expanded="isStepSectionExpanded('extract', lane.phase, idx)"
                            @click="toggleStepSection('extract', lane.phase, idx)"
                          >
                            <ChevronDown
                              v-if="isStepSectionExpanded('extract', lane.phase, idx)"
                              :size="13"
                            />
                            <ChevronRight v-else :size="13" />
                            <span class="sm-field-label">{{ t('scenarios.stepExtractToggle') }}</span>
                            <span class="sm-pill-badge sm-mono">
                              {{ (step.extract ?? []).length }}
                            </span>
                          </button>

                          <button
                            type="button"
                            class="sm-btn sm-btn--ghost sm-btn--sm"
                            @click="handleAddExtractRule(lane.phase, idx)"
                          >
                            <Plus :size="11" />
                            <span>{{ t('api.stepAddExtract') }}</span>
                          </button>
                        </div>

                        <div
                          v-if="isStepSectionExpanded('extract', lane.phase, idx)"
                          class="extract-rows"
                        >
                          <div v-if="(step.extract ?? []).length === 0" class="subpanel-empty">
                            {{ t('api.stepEmpty') }}
                          </div>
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
                                handleUpdateExtractRule(
                                  lane.phase,
                                  idx,
                                  extIdx,
                                  'var',
                                  ($event.target as HTMLInputElement).value,
                                )
                              "
                            />
                            <select
                              class="sm-select compact-input"
                              :value="ext.source"
                              @change="
                                handleUpdateExtractRule(
                                  lane.phase,
                                  idx,
                                  extIdx,
                                  'source',
                                  ($event.target as HTMLSelectElement).value,
                                )
                              "
                            >
                              <option
                                v-if="ext.source && !EXTRACT_SOURCE_SET.has(ext.source)"
                                :value="ext.source"
                              >
                                {{ ext.source }}
                              </option>
                              <option v-for="src in EXTRACT_SOURCES" :key="src" :value="src">
                                {{ src }}
                              </option>
                            </select>
                            <input
                              type="text"
                              class="sm-input sm-mono compact-input"
                              :value="ext.expr"
                              :placeholder="t('api.stepExtractExpr')"
                              @input="
                                handleUpdateExtractRule(
                                  lane.phase,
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
                              :aria-label="t('env.delete')"
                              @click="handleRemoveExtractRule(lane.phase, idx, extIdx)"
                            >
                              <Trash2 :size="12" />
                            </button>
                          </div>
                        </div>
                      </div>

                      <!-- Collapsible Assertions Editor -->
                      <div class="step-subpanel">
                        <div class="step-subpanel-header">
                          <button
                            type="button"
                            class="collapse-toggle-btn"
                            :aria-expanded="isStepSectionExpanded('assertions', lane.phase, idx)"
                            @click="toggleStepSection('assertions', lane.phase, idx)"
                          >
                            <ChevronDown
                              v-if="isStepSectionExpanded('assertions', lane.phase, idx)"
                              :size="13"
                            />
                            <ChevronRight v-else :size="13" />
                            <span class="sm-field-label">
                              {{ t('scenarios.stepAssertionsToggle') }}
                            </span>
                            <span class="sm-pill-badge sm-mono">
                              {{ step.assertions.length }}
                            </span>
                          </button>
                        </div>

                        <div v-if="isStepSectionExpanded('assertions', lane.phase, idx)">
                          <AssertionsEditor
                            :model-value="step.assertions"
                            @update:model-value="handleStepAssertionsUpdate(lane.phase, idx, $event)"
                          />
                        </div>
                      </div>
                    </div>
                  </article>
                </div>
              </div>
            </section>

            <!-- Execution Diagnostics Panel -->
            <section class="sm-scenario-diag-card" data-testid="scenario-diagnostics-panel">
              <div class="sm-section-header">
                <h3 class="sm-section-title">{{ t('scenarios.diagTitle') }}</h3>
                <span v-if="selectedBundle" class="sm-mono diag-env-chip">
                  {{ selectedBundle.report.scenario_id }}
                </span>
              </div>

              <!-- Host IPC Execution Error -->
              <div v-if="selectedRunError" class="sm-alert sm-alert--danger" role="alert">
                <AlertTriangle :size="14" class="banner-icon" />
                <span>{{ formatHostError(selectedRunError, workbench.locale) }}</span>
              </div>

              <div v-if="!selectedBundle" class="sm-empty-state diag-empty">
                <strong>{{ t('scenarios.diagNoResultTitle') }}</strong>
                <span>{{ t('scenarios.diagNoResultDesc') }}</span>
              </div>

              <template v-else>
                <!-- Summary Bar -->
                <div class="diag-summary-bar" data-testid="scenario-diag-summary">
                  <span
                    class="sm-pill-badge"
                    :class="
                      selectedBundle.report.passed
                        ? 'sm-pill-badge--success'
                        : 'sm-pill-badge--danger'
                    "
                  >
                    <CheckCircle2 v-if="selectedBundle.report.passed" :size="11" />
                    <XCircle v-else :size="11" />
                    <span>
                      {{
                        selectedBundle.report.passed
                          ? t('scenarios.diagPassedBadge')
                          : t('scenarios.diagFailedBadge')
                      }}
                    </span>
                  </span>

                  <span class="sm-pill-badge sm-mono">
                    {{ t('scenarios.diagDurationLabel') }}: {{ formatDurationMs(selectedBundle.report.duration_ms) }}
                  </span>

                  <span class="sm-pill-badge sm-mono">
                    {{ t('scenarios.diagEnvLabel') }}: {{ selectedBundle.report.env_slug }}
                  </span>

                  <span
                    class="sm-pill-badge sm-mono"
                    :class="
                      selectedBundle.report.failed_assertions > 0
                        ? 'sm-pill-badge--danger'
                        : 'sm-pill-badge--success'
                    "
                  >
                    {{ t('scenarios.diagFailedAssertionsLabel') }}:
                    {{ selectedBundle.report.failed_assertions }}
                  </span>
                </div>

                <!-- Report-Level Bilingual Error -->
                <div
                  v-if="selectedBundle.report.error"
                  class="sm-alert sm-alert--danger"
                  role="alert"
                >
                  <AlertTriangle :size="14" class="banner-icon" />
                  <span>{{ formatHostError(selectedBundle.report.error, workbench.locale) }}</span>
                </div>

                <!-- Runtime Main-Phase Data Bank Warnings Recorded During Execution -->
                <div
                  v-if="selectedBundle.main_bank_op_warnings.length > 0"
                  class="sm-alert sm-alert--warning"
                >
                  <ShieldAlert :size="14" class="banner-icon" />
                  <div class="banner-copy">
                    <strong>{{ t('scenarios.diagRuntimeBankOpsTitle') }}</strong>
                    <div class="warning-chips">
                      <span
                        v-for="warn in selectedBundle.main_bank_op_warnings"
                        :key="warn"
                        class="sm-pill-badge sm-pill-badge--warning sm-mono"
                      >
                        {{ warn }}
                      </span>
                    </div>
                  </div>
                </div>

                <!-- Phase-Grouped Timeline -->
                <div class="diag-timeline-section">
                  <h4 class="diag-subheading">{{ t('scenarios.diagTimelineTitle') }}</h4>

                  <div v-for="lane in LANES" :key="lane.phase" class="diag-phase-group">
                    <div class="diag-phase-title-row">
                      <span class="sm-field-label">{{ phaseDisplayName(lane.phase) }}</span>
                      <span class="sm-pill-badge sm-mono">
                        {{ phaseResultsForReport(lane.phase).length }}
                      </span>
                    </div>

                    <div
                      v-if="phaseResultsForReport(lane.phase).length === 0"
                      class="diag-phase-empty"
                    >
                      {{ t('scenarios.diagPhaseEmpty') }}
                    </div>

                    <div v-else class="diag-outcome-list">
                      <div
                        v-for="(outcome, outIdx) in phaseResultsForReport(lane.phase)"
                        :key="outcomeKey(lane.phase, outIdx, outcome)"
                        class="sm-scenario-timeline-item"
                        :class="
                          outcome.passed
                            ? 'sm-scenario-timeline-item--pass'
                            : 'sm-scenario-timeline-item--fail'
                        "
                      >
                        <div class="outcome-top-row">
                          <span
                            class="sm-pill-badge"
                            :class="
                              outcome.passed ? 'sm-pill-badge--success' : 'sm-pill-badge--danger'
                            "
                          >
                            {{ outcome.passed ? t('api.assertionPass') : t('api.assertionFail') }}
                          </span>
                          <span class="sm-pill-badge sm-mono">{{ outcome.phase }}</span>
                          <span class="outcome-step-id sm-mono">{{ outcome.step_id }}</span>
                          <span class="sm-pill-badge">{{ stepKindLabel(outcome.kind) }}</span>
                          <span v-if="outcome.target" class="outcome-target sm-mono">
                            {{ outcome.target }}
                          </span>

                          <div class="outcome-metrics sm-mono">
                            <span>{{ formatDurationMs(outcome.duration_ms) }}</span>
                            <span
                              v-if="outcome.status_code !== null && outcome.status_code !== undefined"
                              class="sm-pill-badge"
                            >
                              {{ t('scenarios.diagStatusCodeLabel') }}: {{ outcome.status_code }}
                            </span>
                            <span
                              v-if="outcome.grpc_status !== null && outcome.grpc_status !== undefined"
                              class="sm-pill-badge"
                            >
                              {{ t('scenarios.diagGrpcStatusLabel') }}: {{ outcome.grpc_status }}
                            </span>
                            <span class="sm-pill-badge">
                              {{ t('scenarios.diagBytesLabel') }}:
                              {{ outcome.bytes_received }}B / {{ outcome.bytes_sent }}B
                            </span>
                          </div>
                        </div>

                        <!-- Step Outcome Bilingual Error -->
                        <div v-if="outcome.error" class="sm-alert sm-alert--danger" role="alert">
                          <AlertTriangle :size="13" class="banner-icon" />
                          <span>{{ formatHostError(outcome.error, workbench.locale) }}</span>
                        </div>

                        <!-- Extracted Vars Chips -->
                        <div
                          v-if="Object.keys(outcome.extracted_vars ?? {}).length > 0"
                          class="outcome-extracted"
                        >
                          <span class="sm-field-label">
                            {{ t('scenarios.diagExtractedVarsTitle') }}:
                          </span>
                          <div class="extracted-chips">
                            <span
                              v-for="[varKey, varVal] in Object.entries(outcome.extracted_vars)"
                              :key="varKey"
                              class="sm-pill-badge sm-pill-badge--accent sm-mono"
                            >
                              {{ varKey }} = {{ formatPlainValue(varVal) }}
                            </span>
                          </div>
                        </div>

                        <!-- Expandable Assertions Table -->
                        <div v-if="outcome.assertions.length > 0" class="outcome-assertions">
                          <button
                            type="button"
                            class="collapse-toggle-btn"
                            :aria-expanded="
                              isOutcomeAssertionsOpen(outcomeKey(lane.phase, outIdx, outcome))
                            "
                            @click="
                              toggleOutcomeAssertions(outcomeKey(lane.phase, outIdx, outcome))
                            "
                          >
                            <ChevronDown
                              v-if="
                                isOutcomeAssertionsOpen(outcomeKey(lane.phase, outIdx, outcome))
                              "
                              :size="13"
                            />
                            <ChevronRight v-else :size="13" />
                            <span class="sm-field-label">
                              {{
                                t('scenarios.diagAssertionsToggle', {
                                  n: outcome.assertions.length,
                                })
                              }}
                            </span>
                          </button>

                          <div
                            v-if="
                              isOutcomeAssertionsOpen(outcomeKey(lane.phase, outIdx, outcome))
                            "
                            class="assertions-outcome-wrap sm-scroll"
                          >
                            <table class="sm-table assertions-outcome-table">
                              <thead>
                                <tr>
                                  <th>{{ t('api.assertionTargetCol') }}</th>
                                  <th>{{ t('api.assertionOperatorCol') }}</th>
                                  <th>{{ t('api.assertionExpectedCol') }}</th>
                                  <th>{{ t('api.assertionActualCol') }}</th>
                                  <th>{{ t('api.assertionStatusCol') }}</th>
                                  <th>{{ t('api.schemaDiffMessageCol') }}</th>
                                </tr>
                              </thead>
                              <tbody>
                                <tr v-for="(item, aIdx) in outcome.assertions" :key="aIdx">
                                  <td class="sm-mono">{{ item.target }}</td>
                                  <td class="sm-mono">{{ item.operator }}</td>
                                  <td class="sm-mono">{{ formatPlainValue(item.expected) }}</td>
                                  <td class="sm-mono">{{ formatPlainValue(item.actual) }}</td>
                                  <td>
                                    <span
                                      :class="
                                        item.passed
                                          ? 'sm-scenario-assertion-pass'
                                          : 'sm-scenario-assertion-fail'
                                      "
                                    >
                                      {{
                                        item.passed
                                          ? t('api.assertionPass')
                                          : t('api.assertionFail')
                                      }}
                                    </span>
                                  </td>
                                  <td>{{ localizedAssertionMessage(item) }}</td>
                                </tr>
                              </tbody>
                            </table>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                <!-- Final Variables Table (Plaintext Only) -->
                <div class="diag-final-vars-section">
                  <h4 class="diag-subheading">{{ t('scenarios.diagFinalVarsTitle') }}</h4>
                  <div v-if="finalVarEntries.length === 0" class="diag-phase-empty">
                    {{ t('scenarios.diagFinalVarsEmpty') }}
                  </div>
                  <div v-else class="final-vars-wrap sm-scroll">
                    <table class="sm-table final-vars-table">
                      <thead>
                        <tr>
                          <th>{{ t('scenarios.diagVarNameCol') }}</th>
                          <th>{{ t('scenarios.diagVarValueCol') }}</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr v-for="[k, v] in finalVarEntries" :key="k">
                          <td class="sm-mono">{{ k }}</td>
                          <td class="sm-mono">{{ formatPlainValue(v) }}</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              </template>
            </section>
          </template>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.scenario-empty-wrap {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 28px;
}

.scenario-empty-card {
  max-width: 480px;
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-lg);
  background: var(--sm-wb-panel);
  padding: 28px 24px;
}

.scenario-accent-icon {
  color: var(--sm-wb-accent);
  flex-shrink: 0;
}

.scenario-empty-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.scenario-empty-desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--sm-wb-text-secondary);
}

.scenario-header-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.scenario-title-block {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.scenario-title {
  margin: 0;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 15px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.scenario-subtitle {
  margin: 0;
  font-size: 12px;
  color: var(--sm-wb-text-secondary);
}

.scenario-header-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.scenario-env-picker {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.scenario-env-select {
  min-width: 190px;
  max-width: 280px;
}

.banner-icon {
  flex-shrink: 0;
  margin-top: 2px;
}

.banner-copy {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1 1 auto;
  min-width: 0;
}

.validation-list {
  margin: 2px 0 0 16px;
  padding: 0;
  font-size: 11.5px;
}

.scenario-dirty-banner {
  align-items: center;
}

.search-input-wrap {
  position: relative;
  display: flex;
  align-items: center;
}

.search-icon {
  position: absolute;
  left: 9px;
  color: var(--sm-wb-text-muted);
  pointer-events: none;
}

.search-input {
  width: 100%;
  padding-left: 28px;
}

.sidebar-empty,
.detail-empty {
  padding: 28px 16px;
  font-size: 12px;
  color: var(--sm-wb-text-muted);
}

.scenario-card-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 6px;
}

.scenario-card-titles {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.scenario-card-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--sm-wb-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.scenario-card-id {
  font-size: 11px;
  color: var(--sm-wb-text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.scenario-card-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.scenario-card-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.meta-grid {
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
}

.field-error {
  font-size: 11px;
  color: var(--sm-wb-danger);
}

.field-hint {
  font-size: 11px;
  color: var(--sm-wb-text-muted);
}

.warning-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 2px;
}

.collapse-toggle-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 4px;
  border: none;
  border-radius: var(--sm-wb-radius-xs);
  background: transparent;
  color: var(--sm-wb-text);
  cursor: pointer;
}

.collapse-toggle-btn:hover {
  background: var(--sm-wb-hover);
}

.variables-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: 12px;
}

.var-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.lane-title-wrap {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.lane-title-row {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.lane-desc {
  margin: 0;
  font-size: 11.5px;
  color: var(--sm-wb-text-secondary);
}

.lane-add-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.lane-empty-box {
  padding: 14px 12px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px dashed var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  color: var(--sm-wb-text-muted);
  font-size: 12px;
  text-align: center;
}

.lane-step-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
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
  height: 25px;
  padding: 0 6px;
  font-size: 11.5px;
}

.step-id-input {
  height: 25px;
  width: 170px;
  max-width: 100%;
  padding: 0 8px;
  font-size: 11.5px;
}

.step-controls {
  margin-left: auto;
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px;
}

.transfer-btn {
  font-size: 10.5px;
  padding: 0 6px;
}

.step-fields-stack {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.step-subpanel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--sm-wb-border-subtle);
}

.step-subpanel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.subpanel-empty {
  font-size: 11.5px;
  color: var(--sm-wb-text-muted);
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

.compact-input {
  height: 27px;
  padding: 0 8px;
  font-size: 12px;
}

.del-btn:hover:not(:disabled) {
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
}

.diag-env-chip {
  font-size: 11px;
  color: var(--sm-wb-text-muted);
}

.diag-empty {
  padding: 20px 12px;
  font-size: 12px;
}

.diag-summary-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.diag-timeline-section,
.diag-final-vars-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.diag-subheading {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.diag-phase-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.diag-phase-title-row {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.diag-phase-empty {
  font-size: 11.5px;
  color: var(--sm-wb-text-muted);
  padding: 4px 0;
}

.diag-outcome-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.outcome-top-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.outcome-step-id {
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.outcome-target {
  font-size: 11.5px;
  color: var(--sm-wb-text-secondary);
}

.outcome-metrics {
  margin-left: auto;
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--sm-wb-text-secondary);
}

.outcome-extracted {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.extracted-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.outcome-assertions {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.assertions-outcome-wrap,
.final-vars-wrap {
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-sm);
  background: var(--sm-wb-input-bg);
  overflow: auto;
  max-height: 280px;
}

.assertions-outcome-table td,
.final-vars-table td {
  font-size: 11.5px;
  word-break: break-word;
}
</style>

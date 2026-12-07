<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  BarChart3,
  CheckCircle2,
  Copy,
  Database,
  Eye,
  FileSpreadsheet,
  Gauge,
  GitCompareArrows,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  ShieldAlert,
  Square,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-vue-next'
import LoadMetricsChart from './LoadMetricsChart.vue'
import LoadProfilePreviewChart from './LoadProfilePreviewChart.vue'
import { useLoadStore } from '../../stores/load.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type {
  CsvAssetPreview,
  DatasetBindingSpec,
  DatasetSharingMode,
  LoadPlanSpec,
  LoadProfileMode,
  LoadReportEnvelope,
  LoadStageSpec,
  MetricDelta,
  ScenarioSpec,
  SlaOperator,
  SlaRuleSpec,
} from '../../types/host.ts'
import { cloneValue } from '../../utils/apiDraft.ts'
import { isValidEntityKey } from '../../utils/envBankDraft.ts'
import { formatHostError } from '../../utils/hostError.ts'
import {
  DATASET_SHARING_MODES,
  LOAD_PROFILE_MODES,
  SLA_METRICS,
  SLA_OPERATORS,
  createDefaultDatasetBinding,
  createDefaultLoadPlan,
  createDefaultLoadStage,
  createDefaultSlaRule,
  formatErrorRatePct,
  validateLoadPlan,
} from '../../utils/loadDraft.ts'
import { detectMainBankOps } from '../../utils/scenarioDraft.ts'

type LoadSubTab = 'config' | 'monitor' | 'reports'

interface StageDraftState {
  duration: string
  vus: string
  rps: string
  durationErr: string
  vusErr: string
  rpsErr: string
}

const MAX_CSV_UPLOAD_BYTES = 5 * 1024 * 1024

const { t } = useI18n()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()
const load = useLoadStore()

const activeSubTab = ref<LoadSubTab>('config')
const searchQuery = ref('')
const selectedPlanId = ref<string | null>(load.selectedPlanId)
const committedPlanId = ref('')
const draftPlanId = ref('')
const planIdError = ref('')
const selectedEnvOverrideSlug = ref('')

const maxVusDraft = ref('10')
const maxVusError = ref('')
const durationSecDraft = ref('30')
const durationSecError = ref('')
const targetRpsDraft = ref('')
const targetRpsError = ref('')
const stageDrafts = ref<StageDraftState[]>([])
const slaThresholdDrafts = ref<string[]>([])
const slaThresholdErrors = ref<string[]>([])

const saveNotice = ref('')
const saveActionError = ref('')
const runPreError = ref('')

// CSV Uploader & Preview State
const csvUploaderOpen = ref(false)
const csvFileInputEl = ref<HTMLInputElement | null>(null)
const csvUploadAssetKey = ref('')
const csvUploadFilename = ref('')
const csvUploadContent = ref('')
const csvUploading = ref(false)
const csvUploadError = ref('')
const csvUploadSuccess = ref('')
const activePreviewAssetKey = ref<string | null>(null)
const csvPreviewLoadingKey = ref<string | null>(null)
const csvPreviewError = ref('')

// Reports Archive & Comparison State
const reportFilterPlanOnly = ref(false)
const compareBaselineId = ref('')
const compareCandidateId = ref('')

let lastSnapshotRevision = -1

// =============================================================================
// Workspace Computeds & Derived Options
// =============================================================================

const allPlans = computed<LoadPlanSpec[]>(() => workspace.activeLoadPlans)

const filteredPlans = computed<LoadPlanSpec[]>(() => {
  const q = searchQuery.value.trim().toLowerCase()
  if (!q) return allPlans.value
  return allPlans.value.filter((plan) => {
    const hay = `${plan.name}\n${plan.id}\n${plan.scenario_id}\n${plan.target_env_slug}`.toLowerCase()
    return hay.includes(q)
  })
})

const selectedPlan = computed<LoadPlanSpec | null>(() => {
  if (allPlans.value.length === 0) return null
  if (selectedPlanId.value) {
    const match = allPlans.value.find((plan) => plan.id === selectedPlanId.value)
    if (match) return match
  }
  return allPlans.value[0] ?? null
})

const isRunningAny = computed<boolean>(() => Boolean(load.activeRun))

const isRunningSelectedPlan = computed<boolean>(() => {
  const plan = selectedPlan.value
  if (!plan || !load.activeRun) return false
  return load.activeRun.plan_id === plan.id
})

const linkedScenario = computed<ScenarioSpec | null>(() => {
  const plan = selectedPlan.value
  if (!plan) return null
  return workspace.activeScenarios.find((sc) => sc.id === plan.scenario_id) ?? null
})

const staticMainBankOps = computed<string[]>(() => {
  const sc = linkedScenario.value
  const proj = workspace.draftProject
  if (!sc || !proj) return []
  return detectMainBankOps(sc, proj)
})

const planDefaultEnvLabel = computed<string>(() => {
  const envSlug = selectedPlan.value?.target_env_slug || '-'
  return t('load.planDefaultEnvOption', { env: envSlug })
})

const hasPendingNumericErrors = computed<boolean>(() => {
  if (maxVusError.value || durationSecError.value || targetRpsError.value) return true
  if (stageDrafts.value.some((s) => Boolean(s.durationErr || s.vusErr || s.rpsErr))) return true
  if (slaThresholdErrors.value.some((msg) => Boolean(msg))) return true
  return false
})

const loadValidationErrors = computed<string[]>(() => {
  const errors: string[] = []
  const seenIds = new Set<string>()
  const scenarioIds = workspace.activeScenarios.map((s) => s.id)
  const envSlugs = workspace.activeEnvironments.map((e) => e.slug)
  const csvAssetKeys = workspace.activeCsvAssets.map((a) => a.asset_key)

  for (const plan of allPlans.value) {
    const cleanId = plan.id.trim()
    if (cleanId) {
      if (seenIds.has(cleanId)) {
        errors.push(t('load.validationDuplicateId', { id: cleanId }))
      } else {
        seenIds.add(cleanId)
      }
    }
    const issues = validateLoadPlan(plan, scenarioIds, envSlugs, csvAssetKeys)
    const label = plan.name.trim() || cleanId || '(empty)'
    for (const issue of issues) {
      const msg = workbench.locale === 'zh-CN' ? issue.message_zh : issue.message_en
      errors.push(`[${label}] ${msg}`)
    }
  }

  if (planIdError.value || hasPendingNumericErrors.value) {
    errors.push(t('load.validationPendingError'))
  }

  return errors
})

const hasValidationErrors = computed<boolean>(() => loadValidationErrors.value.length > 0)

// =============================================================================
// Draft Hydration & Synchronization
// =============================================================================

function hydrateNumericDrafts(plan: LoadPlanSpec | null): void {
  maxVusError.value = ''
  durationSecError.value = ''
  targetRpsError.value = ''

  if (!plan) {
    maxVusDraft.value = '10'
    durationSecDraft.value = '30'
    targetRpsDraft.value = ''
    stageDrafts.value = []
    slaThresholdDrafts.value = []
    slaThresholdErrors.value = []
    return
  }

  maxVusDraft.value = String(plan.profile.max_vus)
  durationSecDraft.value =
    plan.profile.duration_sec !== null && plan.profile.duration_sec !== undefined
      ? String(plan.profile.duration_sec)
      : ''
  targetRpsDraft.value =
    plan.profile.target_rps !== null && plan.profile.target_rps !== undefined
      ? String(plan.profile.target_rps)
      : ''

  stageDrafts.value = (plan.profile.stages ?? []).map((st) => ({
    duration: String(st.duration_sec),
    vus: st.target_vus !== null && st.target_vus !== undefined ? String(st.target_vus) : '',
    rps: st.target_rps !== null && st.target_rps !== undefined ? String(st.target_rps) : '',
    durationErr: '',
    vusErr: '',
    rpsErr: '',
  }))

  slaThresholdDrafts.value = plan.sla_rules.map((r) => String(r.threshold))
  slaThresholdErrors.value = plan.sla_rules.map(() => '')
}

function loadPlanIntoEditor(plan: LoadPlanSpec | null, forceReloadDrafts = true): void {
  const samePlan = (plan?.id ?? null) === (committedPlanId.value || null)
  planIdError.value = ''

  if (!plan) {
    selectedPlanId.value = null
    committedPlanId.value = ''
    draftPlanId.value = ''
    load.selectPlan(null)
    hydrateNumericDrafts(null)
    return
  }

  selectedPlanId.value = plan.id
  committedPlanId.value = plan.id
  draftPlanId.value = plan.id
  load.selectPlan(plan.id)

  if (forceReloadDrafts || !samePlan) {
    hydrateNumericDrafts(plan)
  }
}

function reconcileSelectedPlan(forceReloadDrafts: boolean): void {
  const target =
    (selectedPlanId.value
      ? allPlans.value.find((p) => p.id === selectedPlanId.value)
      : undefined) ??
    allPlans.value[0] ??
    null

  if (
    selectedEnvOverrideSlug.value &&
    !workspace.activeEnvironments.some((env) => env.slug === selectedEnvOverrideSlug.value)
  ) {
    selectedEnvOverrideSlug.value = ''
  }

  const switchedPlan = (target?.id ?? null) !== (committedPlanId.value || null)
  loadPlanIntoEditor(target, forceReloadDrafts || switchedPlan)
}

watch(
  [() => workspace.activeWorkspaceId, () => workspace.snapshotRevision],
  ([nextWsId, nextRev], prevTuple) => {
    const switchedWorkspace = Boolean(prevTuple && nextWsId !== prevTuple[0])
    if (switchedWorkspace) {
      load.resetForWorkspace()
      selectedEnvOverrideSlug.value = ''
      csvUploaderOpen.value = false
      csvUploadAssetKey.value = ''
      csvUploadFilename.value = ''
      csvUploadContent.value = ''
      activePreviewAssetKey.value = null
      csvPreviewError.value = ''
      csvUploadError.value = ''
      csvUploadSuccess.value = ''
      compareBaselineId.value = ''
      compareCandidateId.value = ''
    }
    saveNotice.value = ''
    saveActionError.value = ''
    runPreError.value = ''

    const forceReload = switchedWorkspace || !prevTuple || nextRev !== lastSnapshotRevision
    lastSnapshotRevision = nextRev
    reconcileSelectedPlan(forceReload)

    if (nextWsId && (!prevTuple || switchedWorkspace)) {
      void load.syncActiveRuns()
      void load.refreshReports(reportFilterPlanOnly.value ? selectedPlan.value?.id ?? null : null)
    }
  },
  { immediate: true },
)

watch(
  () => allPlans.value.map((p) => p.id).join('\0'),
  () => {
    const currentId = committedPlanId.value
    const stillExists = currentId ? allPlans.value.some((p) => p.id === currentId) : false
    if (!stillExists) {
      reconcileSelectedPlan(true)
    }
  },
)

watch(
  () => load.activeRun?.run_id ?? null,
  (nextRunId, prevRunId) => {
    if (nextRunId && prevRunId === null) {
      activeSubTab.value = 'monitor'
    }
  },
)

watch(
  () => load.reportSummaries,
  (rows) => {
    if (rows.length === 0) {
      compareBaselineId.value = ''
      compareCandidateId.value = ''
      return
    }
    const idSet = new Set(rows.map((r) => r.report_id))
    if (!compareCandidateId.value || !idSet.has(compareCandidateId.value)) {
      compareCandidateId.value = rows[0]?.report_id ?? ''
    }
    if (!compareBaselineId.value || !idSet.has(compareBaselineId.value)) {
      compareBaselineId.value = rows[1]?.report_id ?? rows[0]?.report_id ?? ''
    }
  },
  { immediate: true },
)

function selectPlanCard(plan: LoadPlanSpec): void {
  if (selectedPlan.value?.id === plan.id) return
  saveNotice.value = ''
  saveActionError.value = ''
  runPreError.value = ''
  loadPlanIntoEditor(plan, true)
}

// =============================================================================
// Plan CRUD, Metadata & Profile Mutators
// =============================================================================

function updateSelectedPlan(mutator: (draft: LoadPlanSpec) => void): boolean {
  const current = selectedPlan.value
  if (!current) return false
  saveNotice.value = ''
  saveActionError.value = ''
  runPreError.value = ''
  let mutated = false
  workspace.mutateDraftProject((project) => {
    const idx = project.load_plans.findIndex((item) => item.id === current.id)
    if (idx < 0) return
    const next = cloneValue(project.load_plans[idx])
    mutator(next)
    project.load_plans.splice(idx, 1, next)
    mutated = true
  })
  return mutated
}

function validatePlanIdCandidate(rawId: string, currentCommittedId: string): string {
  const trimmed = rawId.trim()
  if (!isValidEntityKey(trimmed)) {
    return t('load.planIdInvalid')
  }
  const collision = allPlans.value.some(
    (plan) => plan.id !== currentCommittedId && plan.id === trimmed,
  )
  if (collision) {
    return t('load.planIdInvalid')
  }
  return ''
}

function handlePlanIdInput(): void {
  saveNotice.value = ''
  saveActionError.value = ''
  runPreError.value = ''
  planIdError.value = validatePlanIdCandidate(draftPlanId.value, committedPlanId.value)
}

function commitPlanIdRename(): boolean {
  const current = selectedPlan.value
  if (!current) return true
  const origId = committedPlanId.value || current.id
  if (load.activeRun?.plan_id === origId) {
    draftPlanId.value = origId
    planIdError.value = t('load.renameBlockedWhileRunning')
    return false
  }
  const nextId = draftPlanId.value.trim()
  const err = validatePlanIdCandidate(nextId, origId)
  planIdError.value = err
  if (err) return false

  if (nextId === origId) {
    draftPlanId.value = nextId
    return true
  }

  const nextSpec = cloneValue(current)
  nextSpec.id = nextId
  const updated = workspace.upsertLoadPlan(nextSpec, origId)
  if (!updated) {
    planIdError.value = t('load.planIdInvalid')
    return false
  }
  load.renamePlanState(origId, updated.id)
  committedPlanId.value = updated.id
  selectedPlanId.value = updated.id
  draftPlanId.value = updated.id
  load.selectPlan(updated.id)
  return true
}

function handleCreatePlan(): void {
  saveNotice.value = ''
  saveActionError.value = ''
  runPreError.value = ''
  const defaultScenarioId = workspace.activeScenarios[0]?.id ?? ''
  const defaultEnvSlug =
    workspace.activeEnvSlug ?? workspace.activeEnvironments[0]?.slug ?? 'local-mock'
  const created = createDefaultLoadPlan(
    allPlans.value.map((p) => p.id),
    defaultScenarioId,
    defaultEnvSlug,
  )
  const inserted = workspace.upsertLoadPlan(created)
  if (inserted) {
    loadPlanIntoEditor(inserted, true)
    activeSubTab.value = 'config'
  }
}

function handleDuplicatePlan(plan: LoadPlanSpec): void {
  saveNotice.value = ''
  saveActionError.value = ''
  runPreError.value = ''
  const copy = workspace.duplicateLoadPlan(plan.id)
  if (copy) {
    loadPlanIntoEditor(copy, true)
  }
}

function handleDeletePlan(plan: LoadPlanSpec): void {
  if (load.activeRun?.plan_id === plan.id) return
  if (
    typeof window !== 'undefined' &&
    !window.confirm(
      t('load.confirmDeletePlan', {
        name: plan.name || plan.id,
        id: plan.id,
      }),
    )
  ) {
    return
  }
  saveNotice.value = ''
  saveActionError.value = ''
  runPreError.value = ''
  const wasSelected = selectedPlan.value?.id === plan.id
  const deleted = workspace.deleteLoadPlan(plan.id)
  if (deleted) {
    load.deletePlanState(plan.id)
    if (wasSelected) {
      loadPlanIntoEditor(allPlans.value[0] ?? null, true)
    }
  }
}

function modeDisplayLabel(mode: LoadProfileMode): string {
  switch (mode) {
    case 'fixed_vu':
      return t('load.modeFixedVu')
    case 'constant_rps':
      return t('load.modeConstantRps')
    case 'ramping':
      return t('load.modeRamping')
    case 'spike':
      return t('load.modeSpike')
  }
}

function handleProfileModeChange(nextMode: LoadProfileMode): void {
  const current = selectedPlan.value
  if (!current || current.profile.mode === nextMode) return

  updateSelectedPlan((draft) => {
    draft.profile.mode = nextMode
    if (nextMode === 'fixed_vu' || nextMode === 'constant_rps') {
      if (!draft.profile.duration_sec || draft.profile.duration_sec < 1) {
        draft.profile.duration_sec = 30
      }
      if (nextMode === 'constant_rps' && (!draft.profile.target_rps || draft.profile.target_rps < 1)) {
        draft.profile.target_rps = 50
      }
    } else if (!draft.profile.stages || draft.profile.stages.length === 0) {
      draft.profile.stages =
        nextMode === 'spike'
          ? [
              createDefaultLoadStage({ duration_sec: 10, target_vus: 10 }),
              createDefaultLoadStage({ duration_sec: 5, target_vus: 50 }),
              createDefaultLoadStage({ duration_sec: 10, target_vus: 10 }),
            ]
          : [
              createDefaultLoadStage({ duration_sec: 10, target_vus: 10 }),
              createDefaultLoadStage({ duration_sec: 20, target_vus: 20 }),
            ]
    }
  })

  if (selectedPlan.value) {
    hydrateNumericDrafts(selectedPlan.value)
  }
}

function parsePositiveInt(raw: string): { ok: true; value: number } | { ok: false } {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return { ok: false }
  const parsed = Number(trimmed)
  if (!Number.isInteger(parsed) || parsed < 1) return { ok: false }
  return { ok: true, value: parsed }
}

function parseOptionalNonNegativeInt(
  raw: string,
): { ok: true; value: number | null } | { ok: false } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, value: null }
  if (!/^\d+$/.test(trimmed)) return { ok: false }
  const parsed = Number(trimmed)
  if (!Number.isInteger(parsed) || parsed < 0) return { ok: false }
  return { ok: true, value: parsed }
}

function handleMaxVusInput(raw: string): void {
  maxVusDraft.value = raw
  const res = parsePositiveInt(raw)
  if (!res.ok) {
    maxVusError.value = t('load.integerRequiredError')
    return
  }
  maxVusError.value = ''
  updateSelectedPlan((draft) => {
    draft.profile.max_vus = res.value
  })
}

function handleDurationSecInput(raw: string): void {
  durationSecDraft.value = raw
  const res = parsePositiveInt(raw)
  if (!res.ok) {
    durationSecError.value = t('load.integerRequiredError')
    return
  }
  durationSecError.value = ''
  updateSelectedPlan((draft) => {
    draft.profile.duration_sec = res.value
  })
}

function handleTargetRpsInput(raw: string): void {
  targetRpsDraft.value = raw
  const res = parsePositiveInt(raw)
  if (!res.ok) {
    targetRpsError.value = t('load.integerRequiredError')
    return
  }
  targetRpsError.value = ''
  updateSelectedPlan((draft) => {
    draft.profile.target_rps = res.value
  })
}

function handleAddStage(): void {
  const newStage = createDefaultLoadStage()
  const ok = updateSelectedPlan((draft) => {
    const stages = draft.profile.stages ? [...draft.profile.stages] : []
    stages.push(newStage)
    draft.profile.stages = stages
  })
  if (ok) {
    stageDrafts.value = [
      ...stageDrafts.value,
      {
        duration: String(newStage.duration_sec),
        vus: newStage.target_vus !== null && newStage.target_vus !== undefined ? String(newStage.target_vus) : '',
        rps: newStage.target_rps !== null && newStage.target_rps !== undefined ? String(newStage.target_rps) : '',
        durationErr: '',
        vusErr: '',
        rpsErr: '',
      },
    ]
  }
}

function handleRemoveStage(idx: number): void {
  const ok = updateSelectedPlan((draft) => {
    const stages = draft.profile.stages ? [...draft.profile.stages] : []
    stages.splice(idx, 1)
    draft.profile.stages = stages
  })
  if (ok) {
    const next = [...stageDrafts.value]
    next.splice(idx, 1)
    stageDrafts.value = next
  }
}

function handleMoveStage(idx: number, delta: -1 | 1): void {
  const target = idx + delta
  const listLen = selectedPlan.value?.profile.stages?.length ?? 0
  if (idx < 0 || idx >= listLen || target < 0 || target >= listLen) return

  const ok = updateSelectedPlan((draft) => {
    const stages = draft.profile.stages ? [...draft.profile.stages] : []
    const [moved] = stages.splice(idx, 1)
    stages.splice(target, 0, moved)
    draft.profile.stages = stages
  })
  if (ok) {
    const next = [...stageDrafts.value]
    const [movedDraft] = next.splice(idx, 1)
    next.splice(target, 0, movedDraft)
    stageDrafts.value = next
  }
}

function handleStageInput(
  idx: number,
  field: 'duration' | 'vus' | 'rps',
  raw: string,
): void {
  const nextDrafts = [...stageDrafts.value]
  const item = nextDrafts[idx]
  if (!item) return
  const updated = { ...item, [field]: raw }

  if (field === 'duration') {
    const parsed = parsePositiveInt(raw)
    updated.durationErr = parsed.ok ? '' : t('load.integerRequiredError')
    nextDrafts[idx] = updated
    stageDrafts.value = nextDrafts
    if (!parsed.ok) return
    updateSelectedPlan((draft) => {
      const stages = draft.profile.stages ? [...draft.profile.stages] : []
      if (!stages[idx]) return
      stages[idx] = { ...stages[idx], duration_sec: parsed.value }
      draft.profile.stages = stages
    })
    return
  }

  const parsed = parseOptionalNonNegativeInt(raw)
  const errKey = field === 'vus' ? 'vusErr' : 'rpsErr'
  updated[errKey] = parsed.ok ? '' : t('load.nonNegativeIntError')
  nextDrafts[idx] = updated
  stageDrafts.value = nextDrafts
  if (!parsed.ok) return
  updateSelectedPlan((draft) => {
    const stages: LoadStageSpec[] = draft.profile.stages ? [...draft.profile.stages] : []
    if (!stages[idx]) return
    if (field === 'vus') {
      stages[idx] = { ...stages[idx], target_vus: parsed.value }
    } else {
      stages[idx] = { ...stages[idx], target_rps: parsed.value }
    }
    draft.profile.stages = stages
  })
}

// =============================================================================
// CSV Datasets, Uploader & Safe Preview
// =============================================================================

function handleAddDatasetBinding(): void {
  const current = selectedPlan.value
  if (!current) return
  const defaultAssetKey = workspace.activeCsvAssets[0]?.asset_key ?? ''
  const binding = createDefaultDatasetBinding(
    defaultAssetKey,
    current.datasets.map((d) => d.name),
  )
  updateSelectedPlan((draft) => {
    draft.datasets = [...draft.datasets, binding]
  })
}

function handleUpdateDataset(
  idx: number,
  patch: Partial<DatasetBindingSpec>,
): void {
  updateSelectedPlan((draft) => {
    if (!draft.datasets[idx]) return
    const next = [...draft.datasets]
    next[idx] = { ...next[idx], ...patch }
    draft.datasets = next
  })
}

function handleRemoveDataset(idx: number): void {
  updateSelectedPlan((draft) => {
    const next = [...draft.datasets]
    next.splice(idx, 1)
    draft.datasets = next
  })
}

function deriveCsvAssetKey(filename: string): string {
  const stem = filename
    .trim()
    .replace(/\.csv$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[^A-Za-z0-9]+/, '')
  const candidate = stem ? `${stem}_csv` : 'dataset_csv'
  return candidate.slice(0, 128)
}

function handleCsvFilePicked(event: Event): void {
  csvUploadError.value = ''
  csvUploadSuccess.value = ''
  const input = event.target as HTMLInputElement | null
  const file = input?.files?.[0]
  if (!file) return
  if (file.size > MAX_CSV_UPLOAD_BYTES) {
    csvUploadError.value = t('load.csvFileTooLarge')
    if (input) input.value = ''
    return
  }
  const cleanName = file.name.trim()
  csvUploadFilename.value = cleanName.toLowerCase().endsWith('.csv')
    ? cleanName
    : `${cleanName}.csv`
  if (!csvUploadAssetKey.value.trim()) {
    csvUploadAssetKey.value = deriveCsvAssetKey(csvUploadFilename.value)
  }
  const reader = new FileReader()
  reader.onload = () => {
    csvUploadContent.value = typeof reader.result === 'string' ? reader.result : ''
  }
  reader.onerror = () => {
    csvUploadError.value = t('load.csvEmptyContent')
  }
  reader.readAsText(file)
}

function isValidSingleSegmentCsvFilename(name: string): boolean {
  const trimmed = name.trim()
  if (!trimmed || trimmed.length > 128) return false
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) return false
  return /^[A-Za-z0-9][A-Za-z0-9._-]*\.csv$/i.test(trimmed)
}

async function handleSaveCsvAsset(): Promise<void> {
  csvUploadError.value = ''
  csvUploadSuccess.value = ''
  const key = csvUploadAssetKey.value.trim()
  const filename = csvUploadFilename.value.trim()
  const content = csvUploadContent.value

  if (!isValidEntityKey(key)) {
    csvUploadError.value = t('load.csvInvalidAssetKey')
    return
  }
  if (!isValidSingleSegmentCsvFilename(filename)) {
    csvUploadError.value = t('load.csvInvalidFilename')
    return
  }
  if (!content.trim()) {
    csvUploadError.value = t('load.csvEmptyContent')
    return
  }

  csvUploading.value = true
  try {
    const entry = await load.saveCsvAsset(key, filename, content)
    if (!entry) {
      csvUploadError.value = load.lastError
        ? formatHostError(load.lastError, workbench.locale)
        : t('load.csvInvalidAssetKey')
      return
    }
    csvUploadSuccess.value = t('load.csvSavedSuccess', {
      key: entry.asset_key,
      path: entry.relative_path,
    })
    if (csvFileInputEl.value) {
      csvFileInputEl.value.value = ''
    }
  } finally {
    csvUploading.value = false
  }
}

function isAssetPersistedOnDisk(assetKey: string): boolean {
  const draftEntry = workspace.activeCsvAssets.find((a) => a.asset_key === assetKey)
  const persistedEntry = workspace.snapshot?.project.assets_manifest.find(
    (a) => a.asset_key === assetKey && a.kind === 'dataset_csv',
  )
  if (!draftEntry || !persistedEntry) return false
  return (
    draftEntry.relative_path === persistedEntry.relative_path &&
    draftEntry.sha256 === persistedEntry.sha256
  )
}

async function handlePreviewCsv(assetKey: string): Promise<void> {
  const trimmedKey = assetKey.trim()
  if (!trimmedKey) return
  csvPreviewError.value = ''
  csvPreviewLoadingKey.value = trimmedKey

  try {
    if (!isAssetPersistedOnDisk(trimmedKey)) {
      if (hasValidationErrors.value) {
        csvPreviewError.value =
          loadValidationErrors.value[0] ?? t('load.validationPendingError')
        return
      }
      const saved = await workspace.saveWorkspace()
      if (!saved) {
        csvPreviewError.value = workspace.lastError
          ? formatHostError(workspace.lastError, workbench.locale)
          : t('load.saveBeforeRunFailed')
        return
      }
    }

    const preview = await load.previewCsvAsset(trimmedKey, 20)
    if (preview) {
      activePreviewAssetKey.value = trimmedKey
    } else if (load.lastError) {
      csvPreviewError.value = formatHostError(load.lastError, workbench.locale)
    }
  } finally {
    csvPreviewLoadingKey.value = null
  }
}

const activeCsvPreview = computed<CsvAssetPreview | null>(() => {
  if (!activePreviewAssetKey.value) return null
  return load.csvPreviewsByKey[activePreviewAssetKey.value] ?? null
})

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

// =============================================================================
// SLA Rules Mutators & Label Helpers
// =============================================================================

function handleAddSlaRule(): void {
  const rule = createDefaultSlaRule()
  const ok = updateSelectedPlan((draft) => {
    draft.sla_rules = [...draft.sla_rules, rule]
  })
  if (ok) {
    slaThresholdDrafts.value = [...slaThresholdDrafts.value, String(rule.threshold)]
    slaThresholdErrors.value = [...slaThresholdErrors.value, '']
  }
}

function handleRemoveSlaRule(idx: number): void {
  const ok = updateSelectedPlan((draft) => {
    const next = [...draft.sla_rules]
    next.splice(idx, 1)
    draft.sla_rules = next
  })
  if (ok) {
    const nextDrafts = [...slaThresholdDrafts.value]
    nextDrafts.splice(idx, 1)
    slaThresholdDrafts.value = nextDrafts

    const nextErrs = [...slaThresholdErrors.value]
    nextErrs.splice(idx, 1)
    slaThresholdErrors.value = nextErrs
  }
}

function handleUpdateSlaRule(idx: number, patch: Partial<SlaRuleSpec>): void {
  updateSelectedPlan((draft) => {
    if (!draft.sla_rules[idx]) return
    const next = [...draft.sla_rules]
    next[idx] = { ...next[idx], ...patch }
    draft.sla_rules = next
  })
}

function handleSlaThresholdInput(idx: number, raw: string): void {
  const nextDrafts = [...slaThresholdDrafts.value]
  nextDrafts[idx] = raw
  slaThresholdDrafts.value = nextDrafts

  const trimmed = raw.trim()
  const nextErrs = [...slaThresholdErrors.value]
  if (!trimmed) {
    nextErrs[idx] = t('load.slaThresholdInvalid')
    slaThresholdErrors.value = nextErrs
    return
  }
  const num = Number(trimmed)
  if (!Number.isFinite(num)) {
    nextErrs[idx] = t('load.slaThresholdInvalid')
    slaThresholdErrors.value = nextErrs
    return
  }
  nextErrs[idx] = ''
  slaThresholdErrors.value = nextErrs
  handleUpdateSlaRule(idx, { threshold: num })
}

function slaMetricLabel(metric: string): string {
  const key = `load.metric_${metric.trim().toLowerCase()}`
  const translated = t(key)
  return translated === key ? metric : translated
}

function slaOperatorLabel(op: SlaOperator | string): string {
  const key = `load.op_${op}`
  const translated = t(key)
  return translated === key ? op : translated
}

// =============================================================================
// Save & FR-06 Consistency-Gated Load Execution
// =============================================================================

async function handleSaveWorkspace(): Promise<void> {
  saveNotice.value = ''
  saveActionError.value = ''
  runPreError.value = ''
  load.clearError()

  if (!commitPlanIdRename()) {
    saveActionError.value =
      planIdError.value || loadValidationErrors.value[0] || t('load.validationPendingError')
    return
  }

  if (hasValidationErrors.value) {
    saveActionError.value =
      loadValidationErrors.value[0] ?? t('load.validationPendingError')
    return
  }

  const saved = await workspace.saveWorkspace()
  if (saved) {
    saveNotice.value = t('load.saveSuccessMsg')
  } else if (workspace.lastError) {
    saveActionError.value = formatHostError(workspace.lastError, workbench.locale)
  }
}

async function handleStartLoad(): Promise<void> {
  const plan = selectedPlan.value
  if (!plan) return
  runPreError.value = ''
  saveNotice.value = ''
  saveActionError.value = ''
  load.clearError()

  if (!commitPlanIdRename()) {
    runPreError.value =
      planIdError.value || loadValidationErrors.value[0] || t('load.validationPendingError')
    return
  }
  const committed = selectedPlan.value
  if (!committed) return

  if (hasValidationErrors.value) {
    runPreError.value =
      loadValidationErrors.value[0] ?? t('load.validationPendingError')
    return
  }

  const opWsId = workspace.activeWorkspaceId
  const targetPlanId = committed.id
  if (!opWsId) return

  if (workspace.isDirty) {
    const saved = await workspace.saveWorkspace()
    if (!saved) {
      runPreError.value = workspace.lastError
        ? formatHostError(workspace.lastError, workbench.locale)
        : t('load.saveBeforeRunFailed')
      return
    }
    if (workspace.isDirty) {
      runPreError.value = t('load.saveBeforeRunDirty')
      return
    }
  }

  if (workspace.activeWorkspaceId !== opWsId || selectedPlan.value?.id !== targetPlanId) {
    return
  }

  const receipt = await load.startLoadRun(
    targetPlanId,
    selectedEnvOverrideSlug.value ? selectedEnvOverrideSlug.value : null,
    false,
  )
  if (receipt) {
    activeSubTab.value = 'monitor'
  }
}

async function handleEmergencyStop(): Promise<void> {
  await load.stopActiveRun()
}

// =============================================================================
// Live Monitor KPI & Report Formatting Helpers
// =============================================================================

const latestLiveTick = computed(() => {
  const ticks = load.liveTicks
  return ticks.length > 0 ? ticks[ticks.length - 1] : null
})

function formatFiniteFixed(val: number, digits: number): string {
  if (!Number.isFinite(val)) return '-'
  const rounded = Number(val.toFixed(digits))
  const safeVal = Object.is(rounded, -0) ? 0 : rounded
  return safeVal.toFixed(digits)
}

const kpiSnapshot = computed(() => {
  const tick = latestLiveTick.value
  const report = load.lastCompletedReport
  if (tick && (load.activeRun || !report)) {
    const errRate =
      tick.requests_total > 0 ? tick.requests_failed / tick.requests_total : 0
    return {
      activeVus: String(tick.active_vus),
      rps: formatFiniteFixed(tick.rps, 1),
      rpsSub: t('load.kpiRpsSubPeak', { peak: formatFiniteFixed(tick.rps, 1) }),
      totalRequests: String(tick.requests_total),
      failedRate: `${tick.requests_failed} (${formatErrorRatePct(errRate)})`,
      p50p90: `${formatFiniteFixed(tick.p50_ms, 1)} / ${formatFiniteFixed(tick.p90_ms, 1)} ms`,
      p95p99: `${formatFiniteFixed(tick.p95_ms, 1)} / ${formatFiniteFixed(tick.p99_ms, 1)} ms`,
    }
  }
  if (report) {
    const s = report.summary
    const errRate = s.total_requests > 0 ? s.failed_requests / s.total_requests : 0
    const lastTs = report.timeseries_1s[report.timeseries_1s.length - 1]
    return {
      activeVus: lastTs ? String(lastTs.active_vus) : '-',
      rps: formatFiniteFixed(s.avg_rps, 1),
      rpsSub: t('load.kpiRpsSubPeak', { peak: formatFiniteFixed(s.peak_rps, 1) }),
      totalRequests: String(s.total_requests),
      failedRate: `${s.failed_requests} (${formatErrorRatePct(errRate)})`,
      p50p90: `${formatFiniteFixed(s.latency_ms.p50, 1)} / ${formatFiniteFixed(s.latency_ms.p90, 1)} ms`,
      p95p99: `${formatFiniteFixed(s.latency_ms.p95, 1)} / ${formatFiniteFixed(s.latency_ms.p99, 1)} ms`,
    }
  }
  return {
    activeVus: '-',
    rps: '-',
    rpsSub: '-',
    totalRequests: '-',
    failedRate: '-',
    p50p90: '-',
    p95p99: '-',
  }
})

function errorEntries(report: LoadReportEnvelope | null): Array<[string, number]> {
  if (!report) return []
  return Object.entries(report.summary.error_breakdown ?? {}).sort(([, a], [, b]) => b - a)
}

// =============================================================================
// Report Archive & Baseline Comparison Actions
// =============================================================================

async function handleRefreshReports(): Promise<void> {
  load.clearError()
  await load.refreshReports(reportFilterPlanOnly.value ? selectedPlan.value?.id ?? null : null)
}

watch(
  () =>
    [
      workspace.activeWorkspaceId,
      reportFilterPlanOnly.value ? selectedPlan.value?.id ?? null : null,
    ] as const,
  ([nextWsId, nextPlanFilter], prevTuple) => {
    if (!nextWsId) return
    if (!prevTuple || nextWsId !== prevTuple[0]) return
    if (nextPlanFilter === prevTuple[1]) return
    load.clearError()
    void load.refreshReports(nextPlanFilter)
  },
)

async function handleInspectReport(reportId: string): Promise<void> {
  load.clearError()
  await load.loadReportDetail(reportId)
}

async function handleDeleteReport(reportId: string): Promise<void> {
  if (
    typeof window !== 'undefined' &&
    !window.confirm(t('load.confirmDeleteReport', { id: reportId }))
  ) {
    return
  }
  load.clearError()
  await load.deleteReport(reportId)
}

async function handleCompareReports(): Promise<void> {
  if (!compareBaselineId.value || !compareCandidateId.value) return
  load.clearError()
  await load.compareReports(compareBaselineId.value, compareCandidateId.value)
}

interface ComparisonRow {
  key: string
  label: string
  metric: MetricDelta
  higherIsBetter: boolean
  isPct?: boolean
  unit?: string
}

const comparisonRows = computed<ComparisonRow[]>(() => {
  const cmp = load.comparison
  if (!cmp) return []
  return [
    { key: 'avg_rps', label: slaMetricLabel('avg_rps'), metric: cmp.avg_rps, higherIsBetter: true, unit: 'req/s' },
    { key: 'peak_rps', label: slaMetricLabel('peak_rps'), metric: cmp.peak_rps, higherIsBetter: true, unit: 'req/s' },
    { key: 'latency_avg_ms', label: slaMetricLabel('latency_avg_ms'), metric: cmp.latency_avg_ms, higherIsBetter: false, unit: 'ms' },
    { key: 'p50_ms', label: slaMetricLabel('p50_ms'), metric: cmp.p50_ms, higherIsBetter: false, unit: 'ms' },
    { key: 'p90_ms', label: slaMetricLabel('p90_ms'), metric: cmp.p90_ms, higherIsBetter: false, unit: 'ms' },
    { key: 'p95_ms', label: slaMetricLabel('p95_ms'), metric: cmp.p95_ms, higherIsBetter: false, unit: 'ms' },
    { key: 'p99_ms', label: slaMetricLabel('p99_ms'), metric: cmp.p99_ms, higherIsBetter: false, unit: 'ms' },
    { key: 'p999_ms', label: slaMetricLabel('p999_ms'), metric: cmp.p999_ms, higherIsBetter: false, unit: 'ms' },
    { key: 'error_rate', label: slaMetricLabel('error_rate'), metric: cmp.error_rate, higherIsBetter: false, isPct: true },
  ]
})

function formatMetricNumber(val: number, isPct?: boolean, unit?: string): string {
  if (isPct) return formatErrorRatePct(val)
  const formatted = formatFiniteFixed(val, 2)
  if (formatted === '-') return '-'
  return unit ? `${formatted} ${unit}` : formatted
}

function formatMetricDelta(val: number, isPct?: boolean, unit?: string): string {
  if (!Number.isFinite(val)) return '-'
  const scaled = isPct ? val * 100 : val
  const rounded = Number(scaled.toFixed(2))
  const safeVal = Object.is(rounded, -0) ? 0 : rounded
  const sign = safeVal > 0 ? '+' : ''
  if (isPct) return `${sign}${safeVal.toFixed(2)}%`
  const formatted = `${sign}${safeVal.toFixed(2)}`
  return unit ? `${formatted} ${unit}` : formatted
}

function formatDeltaPct(pct: number | null): string {
  if (pct === null || !Number.isFinite(pct)) return '-'
  const rounded = Number(pct.toFixed(1))
  const safeVal = Object.is(rounded, -0) ? 0 : rounded
  const sign = safeVal > 0 ? '+' : ''
  return `${sign}${safeVal.toFixed(1)}%`
}

function assessDeltaTone(row: ComparisonRow): 'improved' | 'regressed' | 'neutral' {
  const delta = row.metric.delta
  if (!Number.isFinite(delta) || Math.abs(delta) < 1e-9) return 'neutral'
  const improved = row.higherIsBetter ? delta > 0 : delta < 0
  return improved ? 'improved' : 'regressed'
}

function assessDeltaLabel(row: ComparisonRow): string {
  const tone = assessDeltaTone(row)
  if (tone === 'improved') return t('load.compImproved')
  if (tone === 'regressed') return t('load.compRegressed')
  return t('load.compNeutral')
}

function formatTimestamp(iso: string): string {
  if (!iso) return '-'
  return iso.replace('T', ' ').replace(/\.\d+Z$/, 'Z')
}
</script>

<template>
  <section class="sm-load-pane" data-testid="load-runner-workbench-pane">
    <!-- No-Workspace Empty State -->
    <div v-if="!workspace.activeWorkspaceId" class="load-empty-wrap">
      <div class="sm-empty-state load-empty-card">
        <Gauge :size="26" class="load-accent-icon" />
        <h2 class="load-empty-title">{{ t('load.noWorkspaceTitle') }}</h2>
        <p class="load-empty-desc">{{ t('load.noWorkspaceDesc') }}</p>
        <button
          type="button"
          class="sm-btn sm-btn--primary"
          data-testid="load-back-collections-btn"
          @click="workbench.setActiveModule('collections')"
        >
          <ArrowLeft :size="14" />
          <span>{{ t('load.backToCollections') }}</span>
        </button>
      </div>
    </div>

    <template v-else>
      <!-- Top Header & Consistency Gate -->
      <header class="sm-load-header">
        <div class="load-header-top">
          <div class="load-title-block">
            <h2 class="load-title">
              <Gauge :size="16" class="load-accent-icon" />
              <span>{{ t('load.title') }}</span>
            </h2>
            <p class="load-subtitle">{{ t('load.subtitle') }}</p>
          </div>

          <div class="load-header-actions">
            <label class="load-env-picker">
              <span class="sm-field-label">{{ t('load.targetEnvOverrideLabel') }}</span>
              <select
                v-model="selectedEnvOverrideSlug"
                class="sm-select load-env-select"
                :disabled="isRunningAny"
                data-testid="load-env-override-select"
              >
                <option value="">{{ planDefaultEnvLabel }}</option>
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
              data-testid="load-save-workspace-btn"
              @click="handleSaveWorkspace"
            >
              <Save :size="13" />
              <span>{{ workspace.saving ? t('load.savingBtn') : t('load.saveWorkspaceBtn') }}</span>
            </button>

            <button
              v-if="load.activeRun"
              type="button"
              class="sm-btn sm-btn--danger"
              :disabled="load.stopping"
              data-testid="load-emergency-stop-btn"
              @click="handleEmergencyStop"
            >
              <Square :size="12" />
              <span>{{ load.stopping ? t('load.stoppingLoadBtn') : t('load.emergencyStopBtn') }}</span>
            </button>

            <button
              type="button"
              class="sm-btn sm-btn--primary"
              :disabled="
                !selectedPlan ||
                workspace.saving ||
                load.starting ||
                load.stopping ||
                isRunningAny ||
                hasValidationErrors
              "
              data-testid="load-start-btn"
              @click="handleStartLoad"
            >
              <Play :size="13" />
              <span>{{ load.starting ? t('load.startingLoadBtn') : t('load.startLoadBtn') }}</span>
            </button>
          </div>
        </div>

        <!-- Validation Errors Banner -->
        <div
          v-if="hasValidationErrors"
          class="sm-alert sm-alert--danger"
          role="alert"
          data-testid="load-validation-banner"
        >
          <AlertTriangle :size="15" class="banner-icon" />
          <div class="banner-copy">
            <strong>{{ t('load.validationBannerTitle') }}</strong>
            <ul class="validation-list">
              <li v-for="(err, idx) in loadValidationErrors" :key="idx">{{ err }}</li>
            </ul>
          </div>
        </div>

        <!-- Dirty Workspace Warning Banner (FR-06) -->
        <div
          v-else-if="workspace.isDirty"
          class="sm-alert sm-alert--warning load-dirty-banner"
          data-testid="load-dirty-banner"
        >
          <AlertTriangle :size="15" class="banner-icon" />
          <div class="banner-copy">
            <strong>{{ t('load.dirtyBannerTitle') }}</strong>
            <span>{{ t('load.dirtyBannerDesc') }}</span>
          </div>
          <button
            type="button"
            class="sm-btn sm-btn--sm sm-btn--primary"
            :disabled="workspace.saving || hasValidationErrors"
            @click="handleSaveWorkspace"
          >
            <Save :size="12" />
            <span>{{ workspace.saving ? t('load.savingBtn') : t('load.saveWorkspaceBtn') }}</span>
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
        <div
          v-if="load.lastError"
          class="sm-alert sm-alert--danger"
          role="alert"
          data-testid="load-host-error-alert"
        >
          <AlertTriangle :size="14" class="banner-icon" />
          <span class="banner-copy">{{ formatHostError(load.lastError, workbench.locale) }}</span>
          <button
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
            :aria-label="t('load.closeCompareBtn')"
            @click="load.clearError()"
          >
            <X :size="13" />
          </button>
        </div>

        <!-- 3 Sub-Tabs -->
        <nav class="sm-subtabs sm-load-subtabs" role="tablist">
          <button
            type="button"
            role="tab"
            class="sm-subtab"
            :class="{ 'is-active': activeSubTab === 'config' }"
            :aria-selected="activeSubTab === 'config'"
            data-testid="load-subtab-config"
            @click="activeSubTab = 'config'"
          >
            <Gauge :size="13" />
            <span>{{ t('load.subtabConfig') }}</span>
          </button>
          <button
            type="button"
            role="tab"
            class="sm-subtab"
            :class="{ 'is-active': activeSubTab === 'monitor' }"
            :aria-selected="activeSubTab === 'monitor'"
            data-testid="load-subtab-monitor"
            @click="activeSubTab = 'monitor'"
          >
            <Activity :size="13" />
            <span>{{ t('load.subtabMonitor') }}</span>
            <span v-if="load.activeRun" class="sm-status-dot sm-status-dot--running" />
          </button>
          <button
            type="button"
            role="tab"
            class="sm-subtab"
            :class="{ 'is-active': activeSubTab === 'reports' }"
            :aria-selected="activeSubTab === 'reports'"
            data-testid="load-subtab-reports"
            @click="activeSubTab = 'reports'"
          >
            <BarChart3 :size="13" />
            <span>{{ t('load.subtabReports') }}</span>
            <span class="sm-subtab-count">{{ load.reportSummaries.length }}</span>
          </button>
        </nav>
      </header>

      <!-- Main Split: Left Load Plan List + Right Tabbed Workspace -->
      <div class="sm-load-split">
        <!-- Left Sidebar -->
        <aside class="sm-load-sidebar" data-testid="load-sidebar">
          <div class="sm-load-sidebar-toolbar">
            <div class="search-input-wrap">
              <Search :size="13" class="search-icon" />
              <input
                v-model="searchQuery"
                type="search"
                class="sm-input search-input"
                :placeholder="t('load.searchPlaceholder')"
                data-testid="load-search-input"
              />
            </div>

            <button
              type="button"
              class="sm-btn sm-btn--primary sm-btn--sm"
              data-testid="load-new-plan-btn"
              @click="handleCreatePlan"
            >
              <Plus :size="12" />
              <span>{{ t('load.newPlanBtn') }}</span>
            </button>
          </div>

          <div class="sm-load-list sm-scroll">
            <div v-if="filteredPlans.length === 0" class="sm-empty-state sidebar-empty">
              <span>{{ t('load.emptyList') }}</span>
            </div>

            <div
              v-for="plan in filteredPlans"
              :key="plan.id"
              class="sm-load-list-item"
              :class="{ 'is-selected': selectedPlan?.id === plan.id }"
              role="button"
              tabindex="0"
              :data-testid="`load-plan-card-${plan.id}`"
              @click="selectPlanCard(plan)"
              @keydown.enter.prevent="selectPlanCard(plan)"
              @keydown.space.prevent="selectPlanCard(plan)"
            >
              <div class="plan-card-top">
                <div class="plan-card-titles">
                  <span class="plan-card-name">{{ plan.name || plan.id }}</span>
                  <span class="plan-card-id sm-mono">{{ plan.id }}</span>
                </div>

                <div class="plan-card-actions">
                  <button
                    type="button"
                    class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
                    :title="t('load.duplicatePlanBtn')"
                    :aria-label="t('load.duplicatePlanBtn')"
                    @click.stop="handleDuplicatePlan(plan)"
                  >
                    <Copy :size="12" />
                  </button>
                  <button
                    type="button"
                    class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm del-btn"
                    :disabled="load.activeRun?.plan_id === plan.id"
                    :title="t('load.deletePlanBtn')"
                    :aria-label="t('load.deletePlanBtn')"
                    @click.stop="handleDeletePlan(plan)"
                  >
                    <Trash2 :size="12" />
                  </button>
                </div>
              </div>

              <div class="plan-card-chips">
                <span class="sm-pill-badge sm-pill-badge--accent">
                  {{ modeDisplayLabel(plan.profile.mode) }}
                </span>
                <span v-if="plan.scenario_id" class="sm-pill-badge sm-mono">
                  {{ plan.scenario_id }}
                </span>
                <span v-if="plan.target_env_slug" class="sm-pill-badge sm-mono">
                  {{ plan.target_env_slug }}
                </span>
                <span
                  v-if="load.activeRun?.plan_id === plan.id"
                  class="sm-pill-badge sm-pill-badge--success"
                  data-testid="load-plan-running-pill"
                >
                  <span class="sm-status-dot sm-status-dot--running" />
                  <span>{{ t('load.runningChip') }}</span>
                </span>
              </div>
            </div>
          </div>
        </aside>

        <!-- Right Detail Canvas -->
        <div class="sm-load-detail sm-scroll">
          <!-- Tab 1: Config & Curve -->
          <template v-if="activeSubTab === 'config'">
            <div v-if="!selectedPlan" class="sm-empty-state detail-empty">
              <Gauge :size="24" class="load-accent-icon" />
              <span>{{ t('load.selectPrompt') }}</span>
            </div>

            <template v-else>
              <!-- Metadata Card -->
              <section class="sm-section-card">
                <div class="sm-section-header">
                  <h3 class="sm-section-title">{{ t('load.metaSectionTitle') }}</h3>
                </div>

                <div class="sm-field-grid meta-grid">
                  <label class="sm-field">
                    <span class="sm-field-label">{{ t('load.planNameLabel') }}</span>
                    <input
                      type="text"
                      class="sm-input"
                      :value="selectedPlan.name"
                      :placeholder="t('load.planNamePlaceholder')"
                      data-testid="load-plan-name-input"
                      @input="
                        updateSelectedPlan((draft) => {
                          draft.name = ($event.target as HTMLInputElement).value
                        })
                      "
                    />
                  </label>

                  <label class="sm-field">
                    <span class="sm-field-label">{{ t('load.planIdLabel') }}</span>
                    <input
                      v-model="draftPlanId"
                      type="text"
                      class="sm-input sm-mono"
                      :disabled="isRunningSelectedPlan"
                      :placeholder="t('load.planIdPlaceholder')"
                      data-testid="load-plan-id-input"
                      @input="handlePlanIdInput"
                      @blur="commitPlanIdRename"
                      @keydown.enter.prevent="commitPlanIdRename"
                    />
                    <span v-if="planIdError" class="field-error">{{ planIdError }}</span>
                    <span v-else class="field-hint">{{ t('load.planIdRenameHint') }}</span>
                  </label>

                  <label class="sm-field">
                    <span class="sm-field-label">{{ t('load.scenarioLabel') }}</span>
                    <select
                      class="sm-select sm-mono"
                      :value="selectedPlan.scenario_id"
                      data-testid="load-plan-scenario-select"
                      @change="
                        updateSelectedPlan((draft) => {
                          draft.scenario_id = ($event.target as HTMLSelectElement).value
                        })
                      "
                    >
                      <option value="">{{ t('load.scenarioPlaceholder') }}</option>
                      <option
                        v-if="
                          selectedPlan.scenario_id &&
                          !workspace.activeScenarios.some((s) => s.id === selectedPlan?.scenario_id)
                        "
                        :value="selectedPlan.scenario_id"
                      >
                        {{ t('load.scenarioMissingOption', { id: selectedPlan.scenario_id }) }}
                      </option>
                      <option
                        v-for="sc in workspace.activeScenarios"
                        :key="sc.id"
                        :value="sc.id"
                      >
                        {{ sc.name || sc.id }} ({{ sc.id }})
                      </option>
                    </select>
                  </label>

                  <label class="sm-field">
                    <span class="sm-field-label">{{ t('load.targetEnvLabel') }}</span>
                    <select
                      class="sm-select sm-mono"
                      :value="selectedPlan.target_env_slug"
                      data-testid="load-plan-env-select"
                      @change="
                        updateSelectedPlan((draft) => {
                          draft.target_env_slug = ($event.target as HTMLSelectElement).value
                        })
                      "
                    >
                      <option value="">{{ t('load.targetEnvPlaceholder') }}</option>
                      <option
                        v-if="
                          selectedPlan.target_env_slug &&
                          !workspace.activeEnvironments.some(
                            (e) => e.slug === selectedPlan?.target_env_slug,
                          )
                        "
                        :value="selectedPlan.target_env_slug"
                      >
                        {{ t('load.envMissingOption', { slug: selectedPlan.target_env_slug }) }}
                      </option>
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
                </div>

                <div class="push-flag-row">
                  <label class="sm-checkbox-label">
                    <input
                      type="checkbox"
                      class="sm-checkbox"
                      :checked="selectedPlan.push_report_to_server"
                      @change="
                        updateSelectedPlan((draft) => {
                          draft.push_report_to_server = ($event.target as HTMLInputElement).checked
                        })
                      "
                    />
                    <span>{{ t('load.pushToServerLabel') }}</span>
                  </label>
                  <span class="field-hint">{{ t('load.pushToServerHint') }}</span>
                </div>
              </section>

              <!-- High-Risk Main-Phase Data Bank Ops Warning -->
              <div
                v-if="staticMainBankOps.length > 0"
                class="sm-alert sm-alert--warning"
                role="alert"
                data-testid="load-main-bank-warning"
              >
                <ShieldAlert :size="16" class="banner-icon" />
                <div class="banner-copy">
                  <strong>{{ t('load.mainBankRiskBannerTitle') }}</strong>
                  <span>{{ t('load.mainBankRiskBannerDesc') }}</span>
                  <div class="warning-chips">
                    <span
                      v-for="opKey in staticMainBankOps"
                      :key="opKey"
                      class="sm-pill-badge sm-pill-badge--warning sm-mono"
                    >
                      {{ opKey }}
                    </span>
                  </div>
                </div>
              </div>

              <!-- Load Profile Editor + Side-by-Side SVG Preview -->
              <section class="sm-section-card">
                <div class="sm-section-header">
                  <h3 class="sm-section-title">{{ t('load.profileSectionTitle') }}</h3>
                </div>

                <div class="sm-load-profile-grid">
                  <div class="profile-controls-col">
                    <div class="sm-field-grid">
                      <label class="sm-field">
                        <span class="sm-field-label">{{ t('load.profileModeLabel') }}</span>
                        <select
                          class="sm-select"
                          :value="selectedPlan.profile.mode"
                          data-testid="load-profile-mode-select"
                          @change="
                            handleProfileModeChange(
                              ($event.target as HTMLSelectElement).value as LoadProfileMode,
                            )
                          "
                        >
                          <option v-for="m in LOAD_PROFILE_MODES" :key="m" :value="m">
                            {{ modeDisplayLabel(m) }}
                          </option>
                        </select>
                      </label>

                      <label class="sm-field">
                        <span class="sm-field-label">{{ t('load.maxVusLabel') }}</span>
                        <input
                          :value="maxVusDraft"
                          type="number"
                          min="1"
                          step="1"
                          class="sm-input sm-mono"
                          data-testid="load-profile-max-vus-input"
                          @input="handleMaxVusInput(($event.target as HTMLInputElement).value)"
                        />
                        <span v-if="maxVusError" class="field-error">{{ maxVusError }}</span>
                      </label>

                      <label
                        v-if="
                          selectedPlan.profile.mode === 'fixed_vu' ||
                          selectedPlan.profile.mode === 'constant_rps'
                        "
                        class="sm-field"
                      >
                        <span class="sm-field-label">{{ t('load.durationSecLabel') }}</span>
                        <input
                          :value="durationSecDraft"
                          type="number"
                          min="1"
                          step="1"
                          class="sm-input sm-mono"
                          data-testid="load-profile-duration-input"
                          @input="handleDurationSecInput(($event.target as HTMLInputElement).value)"
                        />
                        <span v-if="durationSecError" class="field-error">{{ durationSecError }}</span>
                      </label>

                      <label
                        v-if="selectedPlan.profile.mode === 'constant_rps'"
                        class="sm-field"
                      >
                        <span class="sm-field-label">{{ t('load.targetRpsLabel') }}</span>
                        <input
                          :value="targetRpsDraft"
                          type="number"
                          min="1"
                          step="1"
                          class="sm-input sm-mono"
                          data-testid="load-profile-target-rps-input"
                          @input="handleTargetRpsInput(($event.target as HTMLInputElement).value)"
                        />
                        <span v-if="targetRpsError" class="field-error">{{ targetRpsError }}</span>
                      </label>
                    </div>

                    <!-- Dynamic Stages Table (ramping / spike) -->
                    <div
                      v-if="
                        selectedPlan.profile.mode === 'ramping' ||
                        selectedPlan.profile.mode === 'spike'
                      "
                      class="stages-block"
                    >
                      <div class="stages-header">
                        <span class="sm-field-label">{{ t('load.stagesTitle') }}</span>
                        <button
                          type="button"
                          class="sm-btn sm-btn--sm"
                          data-testid="load-add-stage-btn"
                          @click="handleAddStage"
                        >
                          <Plus :size="12" />
                          <span>{{ t('load.addStageBtn') }}</span>
                        </button>
                      </div>

                      <div
                        v-if="(selectedPlan.profile.stages ?? []).length === 0"
                        class="inline-empty-box"
                      >
                        {{ t('load.stagesEmpty') }}
                      </div>

                      <div v-else class="table-wrap">
                        <table class="sm-table">
                          <thead>
                            <tr>
                              <th>{{ t('load.colStageIndex') }}</th>
                              <th>{{ t('load.colStageDuration') }}</th>
                              <th>{{ t('load.colStageVus') }}</th>
                              <th>{{ t('load.colStageRps') }}</th>
                              <th>{{ t('load.colActions') }}</th>
                            </tr>
                          </thead>
                          <tbody>
                            <tr
                              v-for="(stage, idx) in selectedPlan.profile.stages ?? []"
                              :key="idx"
                              :data-testid="`load-stage-row-${idx}`"
                            >
                              <td class="sm-mono">#{{ idx + 1 }}</td>
                              <td>
                                <input
                                  :value="stageDrafts[idx]?.duration ?? String(stage.duration_sec)"
                                  type="number"
                                  min="1"
                                  step="1"
                                  class="sm-input sm-mono compact-num-input"
                                  @input="
                                    handleStageInput(
                                      idx,
                                      'duration',
                                      ($event.target as HTMLInputElement).value,
                                    )
                                  "
                                />
                                <div v-if="stageDrafts[idx]?.durationErr" class="field-error">
                                  {{ stageDrafts[idx]?.durationErr }}
                                </div>
                              </td>
                              <td>
                                <input
                                  :value="stageDrafts[idx]?.vus ?? ''"
                                  type="number"
                                  min="0"
                                  step="1"
                                  placeholder="-"
                                  class="sm-input sm-mono compact-num-input"
                                  @input="
                                    handleStageInput(
                                      idx,
                                      'vus',
                                      ($event.target as HTMLInputElement).value,
                                    )
                                  "
                                />
                                <div v-if="stageDrafts[idx]?.vusErr" class="field-error">
                                  {{ stageDrafts[idx]?.vusErr }}
                                </div>
                              </td>
                              <td>
                                <input
                                  :value="stageDrafts[idx]?.rps ?? ''"
                                  type="number"
                                  min="0"
                                  step="1"
                                  placeholder="-"
                                  class="sm-input sm-mono compact-num-input"
                                  @input="
                                    handleStageInput(
                                      idx,
                                      'rps',
                                      ($event.target as HTMLInputElement).value,
                                    )
                                  "
                                />
                                <div v-if="stageDrafts[idx]?.rpsErr" class="field-error">
                                  {{ stageDrafts[idx]?.rpsErr }}
                                </div>
                              </td>
                              <td>
                                <div class="row-actions">
                                  <button
                                    type="button"
                                    class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
                                    :disabled="idx === 0"
                                    :title="t('load.stageMoveUp')"
                                    :aria-label="t('load.stageMoveUp')"
                                    @click="handleMoveStage(idx, -1)"
                                  >
                                    <ArrowUp :size="12" />
                                  </button>
                                  <button
                                    type="button"
                                    class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
                                    :disabled="idx === (selectedPlan.profile.stages?.length ?? 0) - 1"
                                    :title="t('load.stageMoveDown')"
                                    :aria-label="t('load.stageMoveDown')"
                                    @click="handleMoveStage(idx, 1)"
                                  >
                                    <ArrowDown :size="12" />
                                  </button>
                                  <button
                                    type="button"
                                    class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm del-btn"
                                    :title="t('load.stageRemove')"
                                    :aria-label="t('load.stageRemove')"
                                    @click="handleRemoveStage(idx)"
                                  >
                                    <Trash2 :size="12" />
                                  </button>
                                </div>
                              </td>
                            </tr>
                          </tbody>
                        </table>
                      </div>
                      <span class="field-hint">{{ t('load.stageTargetRequiredHint') }}</span>
                    </div>
                  </div>

                  <LoadProfilePreviewChart :profile="selectedPlan.profile" />
                </div>
              </section>

              <!-- CSV Datasets & Preview Card -->
              <section class="sm-section-card">
                <div class="sm-section-header">
                  <h3 class="sm-section-title">
                    <FileSpreadsheet :size="14" />
                    <span>{{ t('load.datasetsSectionTitle') }}</span>
                  </h3>
                  <div class="section-actions">
                    <button
                      type="button"
                      class="sm-btn sm-btn--sm"
                      data-testid="load-toggle-csv-uploader-btn"
                      @click="csvUploaderOpen = !csvUploaderOpen"
                    >
                      <Upload :size="12" />
                      <span>{{ t('load.uploadCsvToggleBtn') }}</span>
                    </button>
                    <button
                      type="button"
                      class="sm-btn sm-btn--sm"
                      data-testid="load-add-dataset-btn"
                      @click="handleAddDatasetBinding"
                    >
                      <Plus :size="12" />
                      <span>{{ t('load.addDatasetBtn') }}</span>
                    </button>
                  </div>
                </div>

                <!-- Inline Upload / Create CSV Drawer -->
                <div v-if="csvUploaderOpen" class="csv-uploader-box" data-testid="load-csv-uploader">
                  <div class="csv-uploader-head">
                    <strong class="csv-uploader-title">{{ t('load.csvUploaderTitle') }}</strong>
                    <button
                      type="button"
                      class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
                      :aria-label="t('load.csvPreviewClose')"
                      @click="csvUploaderOpen = false"
                    >
                      <X :size="13" />
                    </button>
                  </div>

                  <div class="sm-field-grid">
                    <label class="sm-field">
                      <span class="sm-field-label">{{ t('load.csvFileInputLabel') }}</span>
                      <input
                        ref="csvFileInputEl"
                        type="file"
                        accept=".csv,text/csv"
                        class="sm-input csv-file-input"
                        data-testid="load-csv-file-input"
                        @change="handleCsvFilePicked"
                      />
                    </label>

                    <label class="sm-field">
                      <span class="sm-field-label">{{ t('load.csvAssetKeyLabel') }}</span>
                      <input
                        v-model="csvUploadAssetKey"
                        type="text"
                        class="sm-input sm-mono"
                        :placeholder="t('load.csvAssetKeyPlaceholder')"
                        data-testid="load-csv-asset-key-input"
                      />
                    </label>

                    <label class="sm-field">
                      <span class="sm-field-label">{{ t('load.csvFilenameLabel') }}</span>
                      <input
                        v-model="csvUploadFilename"
                        type="text"
                        class="sm-input sm-mono"
                        :placeholder="t('load.csvFilenamePlaceholder')"
                        data-testid="load-csv-filename-input"
                      />
                    </label>
                  </div>

                  <label class="sm-field">
                    <span class="sm-field-label">{{ t('load.csvContentLabel') }}</span>
                    <textarea
                      v-model="csvUploadContent"
                      rows="4"
                      class="sm-textarea sm-mono"
                      :placeholder="t('load.csvContentPlaceholder')"
                      data-testid="load-csv-content-input"
                    />
                  </label>

                  <div class="csv-uploader-footer">
                    <span class="field-hint">{{ t('load.csvPersistHint') }}</span>
                    <button
                      type="button"
                      class="sm-btn sm-btn--primary sm-btn--sm"
                      :disabled="csvUploading"
                      data-testid="load-csv-save-asset-btn"
                      @click="handleSaveCsvAsset"
                    >
                      <Save :size="12" />
                      <span>
                        {{ csvUploading ? t('load.csvSavingBtn') : t('load.csvSaveAssetBtn') }}
                      </span>
                    </button>
                  </div>

                  <div v-if="csvUploadError" class="sm-alert sm-alert--danger" role="alert">
                    <AlertTriangle :size="14" class="banner-icon" />
                    <span>{{ csvUploadError }}</span>
                  </div>
                  <div v-if="csvUploadSuccess" class="sm-alert sm-alert--success">
                    <CheckCircle2 :size="14" class="banner-icon" />
                    <span>{{ csvUploadSuccess }}</span>
                  </div>
                </div>

                <!-- Dataset Bindings List -->
                <div v-if="selectedPlan.datasets.length === 0" class="inline-empty-box">
                  {{ t('load.datasetsEmpty') }}
                </div>

                <div v-else class="datasets-list">
                  <div
                    v-for="(ds, idx) in selectedPlan.datasets"
                    :key="idx"
                    class="dataset-row"
                    :data-testid="`load-dataset-row-${idx}`"
                  >
                    <label class="sm-field">
                      <span class="sm-field-label">{{ t('load.datasetVarNameLabel') }}</span>
                      <input
                        type="text"
                        class="sm-input sm-mono"
                        :value="ds.name"
                        :placeholder="t('load.datasetVarNamePlaceholder')"
                        @input="
                          handleUpdateDataset(idx, {
                            name: ($event.target as HTMLInputElement).value,
                          })
                        "
                      />
                    </label>

                    <label class="sm-field">
                      <span class="sm-field-label">{{ t('load.datasetAssetLabel') }}</span>
                      <select
                        class="sm-select sm-mono"
                        :value="ds.asset_key"
                        @change="
                          handleUpdateDataset(idx, {
                            asset_key: ($event.target as HTMLSelectElement).value,
                          })
                        "
                      >
                        <option value="">{{ t('load.datasetAssetPlaceholder') }}</option>
                        <option
                          v-if="
                            ds.asset_key &&
                            !workspace.activeCsvAssets.some((a) => a.asset_key === ds.asset_key)
                          "
                          :value="ds.asset_key"
                        >
                          {{ t('load.datasetMissingAssetOption', { key: ds.asset_key }) }}
                        </option>
                        <option
                          v-for="asset in workspace.activeCsvAssets"
                          :key="asset.asset_key"
                          :value="asset.asset_key"
                        >
                          {{ asset.asset_key }} ({{ asset.relative_path }})
                        </option>
                      </select>
                    </label>

                    <label class="sm-field">
                      <span class="sm-field-label">{{ t('load.datasetSharingLabel') }}</span>
                      <select
                        class="sm-select"
                        :value="ds.sharing_mode"
                        @change="
                          handleUpdateDataset(idx, {
                            sharing_mode: ($event.target as HTMLSelectElement)
                              .value as DatasetSharingMode,
                          })
                        "
                      >
                        <option v-for="mode in DATASET_SHARING_MODES" :key="mode" :value="mode">
                          {{
                            mode === 'sequential'
                              ? t('load.sharingSequential')
                              : mode === 'random'
                                ? t('load.sharingRandom')
                                : t('load.sharingUniqueOnce')
                          }}
                        </option>
                      </select>
                    </label>

                    <div class="dataset-row-controls">
                      <label class="sm-checkbox-label">
                        <input
                          type="checkbox"
                          class="sm-checkbox"
                          :checked="ds.has_header"
                          @change="
                            handleUpdateDataset(idx, {
                              has_header: ($event.target as HTMLInputElement).checked,
                            })
                          "
                        />
                        <span>{{ t('load.datasetHasHeaderLabel') }}</span>
                      </label>

                      <div class="row-actions">
                        <button
                          type="button"
                          class="sm-btn sm-btn--sm"
                          :disabled="!ds.asset_key || csvPreviewLoadingKey === ds.asset_key"
                          :data-testid="`load-preview-csv-btn-${idx}`"
                          @click="handlePreviewCsv(ds.asset_key)"
                        >
                          <Eye :size="12" />
                          <span>{{ t('load.previewCsvBtn') }}</span>
                        </button>
                        <button
                          type="button"
                          class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm del-btn"
                          :title="t('load.removeDatasetBtn')"
                          :aria-label="t('load.removeDatasetBtn')"
                          @click="handleRemoveDataset(idx)"
                        >
                          <Trash2 :size="12" />
                        </button>
                      </div>
                    </div>
                  </div>
                </div>

                <div v-if="csvPreviewError" class="sm-alert sm-alert--danger" role="alert">
                  <AlertTriangle :size="14" class="banner-icon" />
                  <span>{{ csvPreviewError }}</span>
                </div>

                <!-- CSV Preview Table -->
                <div
                  v-if="activeCsvPreview"
                  class="csv-preview-box"
                  data-testid="load-csv-preview-panel"
                >
                  <div class="csv-preview-head">
                    <div class="csv-preview-title-wrap">
                      <strong class="csv-preview-title sm-mono">
                        {{ t('load.csvPreviewTitle', { path: activeCsvPreview.relative_path }) }}
                      </strong>
                      <span class="sm-pill-badge sm-mono">
                        {{
                          t('load.csvPreviewMeta', {
                            rows: activeCsvPreview.total_rows_sampled,
                            size: formatByteSize(activeCsvPreview.size_bytes),
                          })
                        }}
                      </span>
                      <span
                        v-if="activeCsvPreview.truncated"
                        class="sm-pill-badge sm-pill-badge--warning"
                      >
                        {{ t('load.csvPreviewTruncated') }}
                      </span>
                    </div>
                    <button
                      type="button"
                      class="sm-btn sm-btn--ghost sm-btn--sm"
                      @click="activePreviewAssetKey = null"
                    >
                      <X :size="12" />
                      <span>{{ t('load.csvPreviewClose') }}</span>
                    </button>
                  </div>

                  <div class="table-wrap csv-table-scroll">
                    <table class="sm-table sm-bank-sql-table">
                      <thead>
                        <tr>
                          <th v-for="(col, cIdx) in activeCsvPreview.headers" :key="cIdx">
                            {{ col }}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr v-if="activeCsvPreview.rows.length === 0">
                          <td :colspan="Math.max(1, activeCsvPreview.headers.length)">
                            {{ t('load.csvPreviewEmptyRows') }}
                          </td>
                        </tr>
                        <tr v-for="(row, rIdx) in activeCsvPreview.rows" :key="rIdx">
                          <td v-for="(cell, cIdx) in row" :key="cIdx">{{ cell }}</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              </section>

              <!-- SLA Rules Card -->
              <section class="sm-section-card">
                <div class="sm-section-header">
                  <h3 class="sm-section-title">{{ t('load.slaSectionTitle') }}</h3>
                  <button
                    type="button"
                    class="sm-btn sm-btn--sm"
                    data-testid="load-add-sla-btn"
                    @click="handleAddSlaRule"
                  >
                    <Plus :size="12" />
                    <span>{{ t('load.addSlaRuleBtn') }}</span>
                  </button>
                </div>

                <div v-if="selectedPlan.sla_rules.length === 0" class="inline-empty-box">
                  {{ t('load.slaEmpty') }}
                </div>

                <div v-else class="table-wrap">
                  <table class="sm-table">
                    <thead>
                      <tr>
                        <th>{{ t('load.colSlaMetric') }}</th>
                        <th>{{ t('load.colSlaOperator') }}</th>
                        <th>{{ t('load.colSlaThreshold') }}</th>
                        <th>{{ t('load.colSlaAbort') }}</th>
                        <th>{{ t('load.colActions') }}</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr
                        v-for="(rule, idx) in selectedPlan.sla_rules"
                        :key="idx"
                        :data-testid="`load-sla-row-${idx}`"
                      >
                        <td>
                          <select
                            class="sm-select sm-mono"
                            :value="rule.metric"
                            @change="
                              handleUpdateSlaRule(idx, {
                                metric: ($event.target as HTMLSelectElement).value,
                              })
                            "
                          >
                            <option
                              v-if="
                                rule.metric &&
                                !SLA_METRICS.includes(rule.metric as (typeof SLA_METRICS)[number])
                              "
                              :value="rule.metric"
                            >
                              {{ rule.metric }}
                            </option>
                            <option v-for="m in SLA_METRICS" :key="m" :value="m">
                              {{ slaMetricLabel(m) }}
                            </option>
                          </select>
                        </td>
                        <td>
                          <select
                            class="sm-select sm-mono"
                            :value="rule.operator"
                            @change="
                              handleUpdateSlaRule(idx, {
                                operator: ($event.target as HTMLSelectElement).value as SlaOperator,
                              })
                            "
                          >
                            <option v-for="op in SLA_OPERATORS" :key="op" :value="op">
                              {{ slaOperatorLabel(op) }}
                            </option>
                          </select>
                        </td>
                        <td>
                          <input
                            :value="slaThresholdDrafts[idx] ?? String(rule.threshold)"
                            type="number"
                            step="any"
                            class="sm-input sm-mono compact-num-input"
                            @input="
                              handleSlaThresholdInput(
                                idx,
                                ($event.target as HTMLInputElement).value,
                              )
                            "
                          />
                          <div v-if="slaThresholdErrors[idx]" class="field-error">
                            {{ slaThresholdErrors[idx] }}
                          </div>
                          <div
                            v-else-if="rule.metric.trim().toLowerCase() === 'error_rate'"
                            class="field-hint"
                          >
                            {{ t('load.slaErrorRateHint') }}
                          </div>
                        </td>
                        <td>
                          <label class="sm-checkbox-label">
                            <input
                              type="checkbox"
                              class="sm-checkbox"
                              :checked="rule.abort_on_breach"
                              @change="
                                handleUpdateSlaRule(idx, {
                                  abort_on_breach: ($event.target as HTMLInputElement).checked,
                                })
                              "
                            />
                          </label>
                        </td>
                        <td>
                          <button
                            type="button"
                            class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm del-btn"
                            :title="t('load.stageRemove')"
                            :aria-label="t('load.stageRemove')"
                            @click="handleRemoveSlaRule(idx)"
                          >
                            <Trash2 :size="12" />
                          </button>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </section>
            </template>
          </template>

          <!-- Tab 2: Live Monitor -->
          <template v-else-if="activeSubTab === 'monitor'">
            <!-- Live Status Banner -->
            <div
              class="sm-section-card monitor-status-card"
              data-testid="load-monitor-status-card"
            >
              <div class="monitor-status-row">
                <div class="monitor-status-left">
                  <span
                    class="sm-status-dot"
                    :class="{ 'sm-status-dot--running': Boolean(load.activeRun) }"
                  />
                  <strong class="monitor-status-title">
                    {{
                      load.activeRun
                        ? t('load.monitorStatusRunning')
                        : load.lastCompletedReport
                          ? t('load.monitorStatusCompleted')
                          : t('load.monitorStatusIdle')
                    }}
                  </strong>
                  <span v-if="load.activeRun" class="sm-pill-badge sm-mono">
                    {{ t('load.monitorRunId') }}: {{ load.activeRun.run_id }}
                  </span>
                  <span v-if="load.activeRun" class="sm-pill-badge sm-mono">
                    {{ load.activeRun.plan_id }} · {{ load.activeRun.scenario_id }}
                  </span>
                </div>
                <span v-if="load.activeRun" class="field-hint sm-mono">
                  {{ t('load.monitorStartedAt') }}: {{ formatTimestamp(load.activeRun.started_at_utc) }}
                </span>
                <span v-else-if="!load.lastCompletedReport" class="field-hint">
                  {{ t('load.monitorNoRunHint') }}
                </span>
              </div>
            </div>

            <!-- Runtime Main-Phase Data Bank Warnings -->
            <div
              v-if="load.mainBankWarnings.length > 0"
              class="sm-alert sm-alert--warning"
              role="alert"
              data-testid="load-monitor-main-bank-warnings"
            >
              <Database :size="15" class="banner-icon" />
              <div class="banner-copy">
                <strong>{{ t('load.mainBankRuntimeTitle') }}</strong>
                <div class="warning-chips">
                  <span
                    v-for="opKey in load.mainBankWarnings"
                    :key="opKey"
                    class="sm-pill-badge sm-pill-badge--warning sm-mono"
                  >
                    {{ opKey }}
                  </span>
                </div>
              </div>
            </div>

            <!-- 6-Card KPI Grid -->
            <div class="sm-load-kpi-grid" data-testid="load-kpi-grid">
              <div class="sm-load-kpi-card">
                <span class="sm-load-kpi-label">{{ t('load.kpiActiveVus') }}</span>
                <span class="sm-load-kpi-value">{{ kpiSnapshot.activeVus }}</span>
              </div>
              <div class="sm-load-kpi-card">
                <span class="sm-load-kpi-label">{{ t('load.kpiRps') }}</span>
                <span class="sm-load-kpi-value">{{ kpiSnapshot.rps }}</span>
                <span class="sm-load-kpi-sub">{{ kpiSnapshot.rpsSub }}</span>
              </div>
              <div class="sm-load-kpi-card">
                <span class="sm-load-kpi-label">{{ t('load.kpiTotalRequests') }}</span>
                <span class="sm-load-kpi-value">{{ kpiSnapshot.totalRequests }}</span>
              </div>
              <div class="sm-load-kpi-card">
                <span class="sm-load-kpi-label">{{ t('load.kpiFailedRate') }}</span>
                <span class="sm-load-kpi-value">{{ kpiSnapshot.failedRate }}</span>
              </div>
              <div class="sm-load-kpi-card">
                <span class="sm-load-kpi-label">{{ t('load.kpiP50P90') }}</span>
                <span class="sm-load-kpi-value">{{ kpiSnapshot.p50p90 }}</span>
              </div>
              <div class="sm-load-kpi-card">
                <span class="sm-load-kpi-label">{{ t('load.kpiP95P99') }}</span>
                <span class="sm-load-kpi-value">{{ kpiSnapshot.p95p99 }}</span>
              </div>
            </div>

            <!-- Live Dual SVG Telemetry Charts -->
            <LoadMetricsChart mode="live" :ticks="load.liveTicks" />

            <!-- Completed Report Summary -->
            <section
              v-if="load.lastCompletedReport"
              class="sm-section-card"
              data-testid="load-completed-summary"
            >
              <div class="sm-section-header">
                <h3 class="sm-section-title">{{ t('load.completedSummaryTitle') }}</h3>
                <span
                  class="sm-pill-badge"
                  :class="
                    load.lastCompletedReport.sla_passed
                      ? 'sm-pill-badge--success'
                      : 'sm-pill-badge--danger'
                  "
                >
                  <CheckCircle2 v-if="load.lastCompletedReport.sla_passed" :size="11" />
                  <XCircle v-else :size="11" />
                  <span>
                    {{
                      load.lastCompletedReport.sla_passed
                        ? t('load.slaVerdictPass')
                        : t('load.slaVerdictFail')
                    }}
                  </span>
                </span>
              </div>

              <!-- Latency Breakdown Strip -->
              <div class="subsection-block">
                <span class="sm-field-label">{{ t('load.latencyBreakdownTitle') }}</span>
                <div class="latency-strip">
                  <div class="lat-cell">
                    <span class="lat-key">{{ t('load.latMin') }}</span>
                    <span class="lat-val sm-mono">{{ formatFiniteFixed(load.lastCompletedReport.summary.latency_ms.min, 2) }}</span>
                  </div>
                  <div class="lat-cell">
                    <span class="lat-key">{{ t('load.latAvg') }}</span>
                    <span class="lat-val sm-mono">{{ formatFiniteFixed(load.lastCompletedReport.summary.latency_ms.avg, 2) }}</span>
                  </div>
                  <div class="lat-cell">
                    <span class="lat-key">{{ t('load.latP50') }}</span>
                    <span class="lat-val sm-mono">{{ formatFiniteFixed(load.lastCompletedReport.summary.latency_ms.p50, 2) }}</span>
                  </div>
                  <div class="lat-cell">
                    <span class="lat-key">{{ t('load.latP90') }}</span>
                    <span class="lat-val sm-mono">{{ formatFiniteFixed(load.lastCompletedReport.summary.latency_ms.p90, 2) }}</span>
                  </div>
                  <div class="lat-cell">
                    <span class="lat-key">{{ t('load.latP95') }}</span>
                    <span class="lat-val sm-mono">{{ formatFiniteFixed(load.lastCompletedReport.summary.latency_ms.p95, 2) }}</span>
                  </div>
                  <div class="lat-cell">
                    <span class="lat-key">{{ t('load.latP99') }}</span>
                    <span class="lat-val sm-mono">{{ formatFiniteFixed(load.lastCompletedReport.summary.latency_ms.p99, 2) }}</span>
                  </div>
                  <div class="lat-cell">
                    <span class="lat-key">{{ t('load.latP999') }}</span>
                    <span class="lat-val sm-mono">{{ formatFiniteFixed(load.lastCompletedReport.summary.latency_ms.p999, 2) }}</span>
                  </div>
                  <div class="lat-cell">
                    <span class="lat-key">{{ t('load.latMax') }}</span>
                    <span class="lat-val sm-mono">{{ formatFiniteFixed(load.lastCompletedReport.summary.latency_ms.max, 2) }}</span>
                  </div>
                </div>
              </div>

              <!-- SLA Verdict Table -->
              <div class="subsection-block">
                <span class="sm-field-label">{{ t('load.slaResultsTitle') }}</span>
                <div v-if="load.lastCompletedReport.sla_results.length === 0" class="field-hint">
                  {{ t('load.slaEmpty') }}
                </div>
                <div v-else class="table-wrap">
                  <table class="sm-table">
                    <thead>
                      <tr>
                        <th>{{ t('load.colSlaMetric') }}</th>
                        <th>{{ t('load.colSlaOperator') }}</th>
                        <th>{{ t('load.colSlaThreshold') }}</th>
                        <th>{{ t('load.colSlaActual') }}</th>
                        <th>{{ t('load.colSlaStatus') }}</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="(entry, idx) in load.lastCompletedReport.sla_results" :key="idx">
                        <td class="sm-mono">{{ slaMetricLabel(entry.metric) }}</td>
                        <td class="sm-mono">{{ slaOperatorLabel(entry.operator) }}</td>
                        <td class="sm-mono">{{ entry.threshold }}</td>
                        <td class="sm-mono">{{ formatFiniteFixed(entry.actual, 3) }}</td>
                        <td>
                          <span
                            class="sm-pill-badge"
                            :class="entry.passed ? 'sm-pill-badge--success' : 'sm-pill-badge--danger'"
                          >
                            {{ entry.passed ? t('load.slaPass') : t('load.slaFail') }}
                          </span>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>

              <!-- Error Breakdown Table -->
              <div class="subsection-block">
                <span class="sm-field-label">{{ t('load.errorBreakdownTitle') }}</span>
                <div
                  v-if="errorEntries(load.lastCompletedReport).length === 0"
                  class="field-hint"
                >
                  {{ t('load.errorBreakdownEmpty') }}
                </div>
                <div v-else class="table-wrap">
                  <table class="sm-table">
                    <thead>
                      <tr>
                        <th>{{ t('load.colErrorType') }}</th>
                        <th>{{ t('load.colErrorCount') }}</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr
                        v-for="[reason, count] in errorEntries(load.lastCompletedReport)"
                        :key="reason"
                      >
                        <td class="sm-mono">{{ reason }}</td>
                        <td class="sm-mono">{{ count }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </section>
          </template>

          <!-- Tab 3: Report Archive & Compare -->
          <template v-else>
            <!-- Toolbar & Compare Controls -->
            <section class="sm-section-card">
              <div class="sm-section-header reports-toolbar">
                <div class="reports-toolbar-left">
                  <h3 class="sm-section-title">{{ t('load.reportsListTitle') }}</h3>
                  <div class="filter-pills">
                    <button
                      type="button"
                      class="sm-btn sm-btn--sm"
                      :class="{ 'sm-btn--primary': !reportFilterPlanOnly }"
                      @click="reportFilterPlanOnly = false"
                    >
                      {{ t('load.filterAllPlans') }}
                    </button>
                    <button
                      type="button"
                      class="sm-btn sm-btn--sm"
                      :class="{ 'sm-btn--primary': reportFilterPlanOnly }"
                      :disabled="!selectedPlan"
                      @click="reportFilterPlanOnly = true"
                    >
                      {{ t('load.filterCurrentPlan') }}
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  class="sm-btn sm-btn--sm"
                  :disabled="load.loadingReports"
                  data-testid="load-refresh-reports-btn"
                  @click="handleRefreshReports"
                >
                  <RefreshCw :size="12" />
                  <span>
                    {{ load.loadingReports ? t('load.refreshingReportsBtn') : t('load.refreshReportsBtn') }}
                  </span>
                </button>
              </div>

              <!-- Baseline / Candidate Comparison Bar -->
              <div v-if="load.reportSummaries.length > 0" class="compare-bar">
                <label class="sm-field compare-select-field">
                  <span class="sm-field-label">{{ t('load.baselineSelectLabel') }}</span>
                  <select
                    v-model="compareBaselineId"
                    class="sm-select sm-mono"
                    data-testid="load-compare-baseline-select"
                  >
                    <option
                      v-for="row in load.reportSummaries"
                      :key="row.report_id"
                      :value="row.report_id"
                    >
                      {{ row.plan_id }} · {{ formatTimestamp(row.started_at) }} ({{ row.avg_rps.toFixed(1) }} RPS)
                    </option>
                  </select>
                </label>

                <label class="sm-field compare-select-field">
                  <span class="sm-field-label">{{ t('load.candidateSelectLabel') }}</span>
                  <select
                    v-model="compareCandidateId"
                    class="sm-select sm-mono"
                    data-testid="load-compare-candidate-select"
                  >
                    <option
                      v-for="row in load.reportSummaries"
                      :key="row.report_id"
                      :value="row.report_id"
                    >
                      {{ row.plan_id }} · {{ formatTimestamp(row.started_at) }} ({{ row.avg_rps.toFixed(1) }} RPS)
                    </option>
                  </select>
                </label>

                <button
                  type="button"
                  class="sm-btn sm-btn--primary"
                  :disabled="!compareBaselineId || !compareCandidateId || load.comparing"
                  data-testid="load-compare-reports-btn"
                  @click="handleCompareReports"
                >
                  <GitCompareArrows :size="13" />
                  <span>{{ load.comparing ? t('load.comparingBtn') : t('load.compareBtn') }}</span>
                </button>
              </div>

              <!-- Report List Table -->
              <div v-if="load.reportSummaries.length === 0" class="inline-empty-box">
                {{ t('load.reportsEmpty') }}
              </div>

              <div v-else class="table-wrap">
                <table class="sm-table" data-testid="load-reports-table">
                  <thead>
                    <tr>
                      <th>{{ t('load.colReportTime') }}</th>
                      <th>{{ t('load.colReportPlan') }}</th>
                      <th>{{ t('load.colReportSla') }}</th>
                      <th>{{ t('load.colReportAvgPeakRps') }}</th>
                      <th>{{ t('load.colReportP99') }}</th>
                      <th>{{ t('load.colReportErrorRate') }}</th>
                      <th>{{ t('load.colActions') }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr
                      v-for="row in load.reportSummaries"
                      :key="row.report_id"
                      :data-testid="`load-report-row-${row.report_id}`"
                    >
                      <td class="sm-mono">{{ formatTimestamp(row.started_at) }}</td>
                      <td class="sm-mono">{{ row.plan_id }} / {{ row.scenario_id }}</td>
                      <td>
                        <span
                          class="sm-pill-badge"
                          :class="row.sla_passed ? 'sm-pill-badge--success' : 'sm-pill-badge--danger'"
                        >
                          {{ row.sla_passed ? t('load.slaPass') : t('load.slaFail') }}
                        </span>
                      </td>
                      <td class="sm-mono">
                        {{ formatFiniteFixed(row.avg_rps, 1) }} / {{ formatFiniteFixed(row.peak_rps, 1) }}
                      </td>
                      <td class="sm-mono">{{ formatFiniteFixed(row.p99_ms, 1) }} ms</td>
                      <td class="sm-mono">{{ formatErrorRatePct(row.error_rate) }}</td>
                      <td>
                        <div class="row-actions">
                          <button
                            type="button"
                            class="sm-btn sm-btn--sm"
                            :data-testid="`load-inspect-report-${row.report_id}`"
                            @click="handleInspectReport(row.report_id)"
                          >
                            <Eye :size="12" />
                            <span>{{ t('load.inspectReportBtn') }}</span>
                          </button>
                          <button
                            type="button"
                            class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm del-btn"
                            :title="t('load.deleteReportBtn')"
                            :aria-label="t('load.deleteReportBtn')"
                            :data-testid="`load-delete-report-${row.report_id}`"
                            @click="handleDeleteReport(row.report_id)"
                          >
                            <Trash2 :size="12" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </section>

            <!-- Side-by-Side Comparison Card -->
            <section
              v-if="load.comparison"
              class="sm-section-card"
              data-testid="load-comparison-card"
            >
              <div class="sm-section-header">
                <div class="comparison-title-row">
                  <h3 class="sm-section-title">
                    <GitCompareArrows :size="14" />
                    <span>{{ t('load.comparisonTitle') }}</span>
                  </h3>
                  <span class="sm-pill-badge sm-mono">
                    {{ t('load.comparisonBaselineLabel') }}: {{ load.comparison.baseline_report_id }}
                    ({{ load.comparison.baseline_sla_passed ? t('load.slaPass') : t('load.slaFail') }})
                  </span>
                  <span class="sm-pill-badge sm-mono">
                    {{ t('load.comparisonCandidateLabel') }}: {{ load.comparison.candidate_report_id }}
                    ({{ load.comparison.candidate_sla_passed ? t('load.slaPass') : t('load.slaFail') }})
                  </span>
                </div>
                <button
                  type="button"
                  class="sm-btn sm-btn--ghost sm-btn--sm"
                  @click="load.comparison = null"
                >
                  <X :size="12" />
                  <span>{{ t('load.closeCompareBtn') }}</span>
                </button>
              </div>

              <div class="table-wrap">
                <table class="sm-table" data-testid="load-comparison-table">
                  <thead>
                    <tr>
                      <th>{{ t('load.colCompMetric') }}</th>
                      <th>{{ t('load.colCompBaseline') }}</th>
                      <th>{{ t('load.colCompCandidate') }}</th>
                      <th>{{ t('load.colCompDelta') }}</th>
                      <th>{{ t('load.colCompPct') }}</th>
                      <th>{{ t('load.colCompAssessment') }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="row in comparisonRows" :key="row.key" :data-testid="`load-comp-row-${row.key}`">
                      <td class="sm-mono">{{ row.label }}</td>
                      <td class="sm-mono">
                        {{ formatMetricNumber(row.metric.baseline, row.isPct, row.unit) }}
                      </td>
                      <td class="sm-mono">
                        {{ formatMetricNumber(row.metric.candidate, row.isPct, row.unit) }}
                      </td>
                      <td class="sm-mono" :class="`sm-load-delta--${assessDeltaTone(row)}`">
                        {{ formatMetricDelta(row.metric.delta, row.isPct, row.unit) }}
                      </td>
                      <td class="sm-mono" :class="`sm-load-delta--${assessDeltaTone(row)}`">
                        {{ formatDeltaPct(row.metric.delta_pct) }}
                      </td>
                      <td>
                        <span
                          class="sm-pill-badge"
                          :class="
                            assessDeltaTone(row) === 'improved'
                              ? 'sm-pill-badge--success'
                              : assessDeltaTone(row) === 'regressed'
                                ? 'sm-pill-badge--danger'
                                : ''
                          "
                        >
                          {{ assessDeltaLabel(row) }}
                        </span>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </section>

            <!-- Report Detail Card -->
            <section
              v-if="load.selectedReport"
              class="sm-section-card"
              data-testid="load-report-detail-card"
            >
              <div class="sm-section-header">
                <div class="report-detail-head-left">
                  <h3 class="sm-section-title sm-mono">
                    {{ t('load.reportDetailTitle', { id: load.selectedReport.report_id }) }}
                  </h3>
                  <span
                    class="sm-pill-badge"
                    :class="
                      load.selectedReport.sla_passed
                        ? 'sm-pill-badge--success'
                        : 'sm-pill-badge--danger'
                    "
                  >
                    {{
                      load.selectedReport.sla_passed
                        ? t('load.slaVerdictPass')
                        : t('load.slaVerdictFail')
                    }}
                  </span>
                  <span class="sm-pill-badge sm-mono">
                    {{ t('load.reportSourceLabel') }}: {{ load.selectedReport.source }}
                  </span>
                </div>
                <button
                  type="button"
                  class="sm-btn sm-btn--ghost sm-btn--sm"
                  @click="load.selectedReport = null"
                >
                  <X :size="12" />
                  <span>{{ t('load.closeDetailBtn') }}</span>
                </button>
              </div>

              <div class="report-meta-strip sm-mono">
                <span>
                  {{ t('load.reportWindowLabel') }}:
                  {{ formatTimestamp(load.selectedReport.started_at) }} →
                  {{ formatTimestamp(load.selectedReport.ended_at) }}
                </span>
                <span>
                  {{ t('load.summaryTotalReq') }}: {{ load.selectedReport.summary.total_requests }}
                </span>
                <span>
                  {{ t('load.summaryAvgRps') }}: {{ formatFiniteFixed(load.selectedReport.summary.avg_rps, 1) }}
                </span>
                <span>
                  {{ t('load.summaryPeakRps') }}: {{ formatFiniteFixed(load.selectedReport.summary.peak_rps, 1) }}
                </span>
              </div>

              <LoadMetricsChart mode="report" :points="load.selectedReport.timeseries_1s" />

              <div class="subsection-block">
                <span class="sm-field-label">{{ t('load.latencyBreakdownTitle') }}</span>
                <div class="latency-strip">
                  <div class="lat-cell">
                    <span class="lat-key">{{ t('load.latMin') }}</span>
                    <span class="lat-val sm-mono">{{ formatFiniteFixed(load.selectedReport.summary.latency_ms.min, 2) }}</span>
                  </div>
                  <div class="lat-cell">
                    <span class="lat-key">{{ t('load.latAvg') }}</span>
                    <span class="lat-val sm-mono">{{ formatFiniteFixed(load.selectedReport.summary.latency_ms.avg, 2) }}</span>
                  </div>
                  <div class="lat-cell">
                    <span class="lat-key">{{ t('load.latP50') }}</span>
                    <span class="lat-val sm-mono">{{ formatFiniteFixed(load.selectedReport.summary.latency_ms.p50, 2) }}</span>
                  </div>
                  <div class="lat-cell">
                    <span class="lat-key">{{ t('load.latP90') }}</span>
                    <span class="lat-val sm-mono">{{ formatFiniteFixed(load.selectedReport.summary.latency_ms.p90, 2) }}</span>
                  </div>
                  <div class="lat-cell">
                    <span class="lat-key">{{ t('load.latP95') }}</span>
                    <span class="lat-val sm-mono">{{ formatFiniteFixed(load.selectedReport.summary.latency_ms.p95, 2) }}</span>
                  </div>
                  <div class="lat-cell">
                    <span class="lat-key">{{ t('load.latP99') }}</span>
                    <span class="lat-val sm-mono">{{ formatFiniteFixed(load.selectedReport.summary.latency_ms.p99, 2) }}</span>
                  </div>
                  <div class="lat-cell">
                    <span class="lat-key">{{ t('load.latP999') }}</span>
                    <span class="lat-val sm-mono">{{ formatFiniteFixed(load.selectedReport.summary.latency_ms.p999, 2) }}</span>
                  </div>
                  <div class="lat-cell">
                    <span class="lat-key">{{ t('load.latMax') }}</span>
                    <span class="lat-val sm-mono">{{ formatFiniteFixed(load.selectedReport.summary.latency_ms.max, 2) }}</span>
                  </div>
                </div>
              </div>

              <div class="subsection-block">
                <span class="sm-field-label">{{ t('load.slaResultsTitle') }}</span>
                <div v-if="load.selectedReport.sla_results.length === 0" class="field-hint">
                  {{ t('load.slaEmpty') }}
                </div>
                <div v-else class="table-wrap">
                  <table class="sm-table">
                    <thead>
                      <tr>
                        <th>{{ t('load.colSlaMetric') }}</th>
                        <th>{{ t('load.colSlaOperator') }}</th>
                        <th>{{ t('load.colSlaThreshold') }}</th>
                        <th>{{ t('load.colSlaActual') }}</th>
                        <th>{{ t('load.colSlaStatus') }}</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="(entry, idx) in load.selectedReport.sla_results" :key="idx">
                        <td class="sm-mono">{{ slaMetricLabel(entry.metric) }}</td>
                        <td class="sm-mono">{{ slaOperatorLabel(entry.operator) }}</td>
                        <td class="sm-mono">{{ entry.threshold }}</td>
                        <td class="sm-mono">{{ formatFiniteFixed(entry.actual, 3) }}</td>
                        <td>
                          <span
                            class="sm-pill-badge"
                            :class="entry.passed ? 'sm-pill-badge--success' : 'sm-pill-badge--danger'"
                          >
                            {{ entry.passed ? t('load.slaPass') : t('load.slaFail') }}
                          </span>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>

              <div class="subsection-block">
                <span class="sm-field-label">{{ t('load.errorBreakdownTitle') }}</span>
                <div v-if="errorEntries(load.selectedReport).length === 0" class="field-hint">
                  {{ t('load.errorBreakdownEmpty') }}
                </div>
                <div v-else class="table-wrap">
                  <table class="sm-table">
                    <thead>
                      <tr>
                        <th>{{ t('load.colErrorType') }}</th>
                        <th>{{ t('load.colErrorCount') }}</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="[reason, count] in errorEntries(load.selectedReport)" :key="reason">
                        <td class="sm-mono">{{ reason }}</td>
                        <td class="sm-mono">{{ count }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </section>
          </template>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.load-empty-wrap {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 28px;
}

.load-empty-card {
  max-width: 460px;
  border-radius: var(--sm-wb-radius-lg);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  padding: 28px 24px;
}

.load-accent-icon {
  color: var(--sm-wb-accent);
}

.load-empty-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.load-empty-desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--sm-wb-text-secondary);
}

.load-header-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.load-title-block {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.load-title {
  margin: 0;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 15px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.load-subtitle {
  margin: 0;
  font-size: 12px;
  color: var(--sm-wb-text-secondary);
}

.load-header-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.load-env-picker {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.load-env-select {
  min-width: 185px;
  max-width: 260px;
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

.load-dirty-banner {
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

.plan-card-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 6px;
}

.plan-card-titles {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.plan-card-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--sm-wb-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.plan-card-id {
  font-size: 11px;
  color: var(--sm-wb-text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.plan-card-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.plan-card-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.meta-grid {
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
}

.push-flag-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 4px;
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

.profile-controls-col {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.stages-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.stages-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.table-wrap {
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-sm);
  background: var(--sm-wb-input-bg);
  overflow-x: auto;
}

.compact-num-input {
  width: 96px;
  height: 26px;
  padding: 0 7px;
  font-size: 12px;
}

.row-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.del-btn:hover:not(:disabled) {
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
}

.inline-empty-box {
  padding: 14px 12px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px dashed var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  color: var(--sm-wb-text-muted);
  font-size: 12px;
  text-align: center;
}

.section-actions {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.csv-uploader-box {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-accent-border);
  background: var(--sm-wb-panel-alt);
}

.csv-uploader-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.csv-uploader-title {
  font-size: 12px;
  color: var(--sm-wb-text);
}

.csv-file-input {
  padding-top: 4px;
}

.csv-uploader-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.datasets-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.dataset-row {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 8px;
  padding: 10px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  align-items: end;
}

.dataset-row-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.csv-preview-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
}

.csv-preview-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.csv-preview-title-wrap {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.csv-preview-title {
  font-size: 12px;
  color: var(--sm-wb-text);
}

.csv-table-scroll {
  max-height: 280px;
  overflow: auto;
}

.monitor-status-card {
  padding: 10px 14px;
}

.monitor-status-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.monitor-status-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.monitor-status-title {
  font-size: 13px;
  color: var(--sm-wb-text);
}

.subsection-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.latency-strip {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(92px, 1fr));
  gap: 6px;
}

.lat-cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 7px 9px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
}

.lat-key {
  font-size: 10.5px;
  color: var(--sm-wb-text-muted);
}

.lat-val {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.reports-toolbar {
  flex-wrap: wrap;
}

.reports-toolbar-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.filter-pills {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.compare-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px;
  padding: 10px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
}

.compare-select-field {
  flex: 1 1 220px;
}

.comparison-title-row,
.report-detail-head-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.report-meta-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  font-size: 11.5px;
  color: var(--sm-wb-text-secondary);
}
</style>

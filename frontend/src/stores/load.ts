import { ref, shallowRef } from 'vue'
import { defineStore } from 'pinia'
import { hostClient, type HostClient } from '../services/hostClient.ts'
import type {
  ActiveLoadRunSummary,
  AssetManifestEntry,
  CsvAssetPreview,
  DesktopHostError,
  JsonValue,
  LoadReportComparison,
  LoadReportEnvelope,
  LoadReportSummaryRow,
  LoadStartReceipt,
  LoadStreamEvent,
  MetricsTick,
} from '../types/host.ts'
import { parseHostError } from '../utils/hostError.ts'
import { isLoadConfirmRequiredError } from '../utils/loadDraft.ts'
import { useWorkspaceStore } from './workspace.ts'

export const MAX_LIVE_TICKS = 600

export interface PendingNonLoopbackConfirm {
  planId: string
  envSlug: string | null
  extraVars?: Record<string, JsonValue>
  message_zh: string
  message_en: string
}

export const useLoadStore = defineStore('load', () => {
  let client: HostClient = hostClient
  let workspaceGeneration = 0
  let launchAttemptSeq = 0
  let currentStreamToken = 0
  let activeStreamRunId: string | null = null
  let pendingStopStream: { token: number; runId: string } | null = null
  let syncSeq = 0
  let reportsSeq = 0
  let reportDetailSeq = 0
  let compareSeq = 0
  const previewSeqByKey = new Map<string, number>()

  const workspace = useWorkspaceStore()

  const selectedPlanId = ref<string | null>(null)
  const activeRun = ref<ActiveLoadRunSummary | null>(null)
  const liveTicks = shallowRef<MetricsTick[]>([])
  const lastCompletedReport = shallowRef<LoadReportEnvelope | null>(null)
  const reportSummaries = shallowRef<LoadReportSummaryRow[]>([])
  const selectedReport = shallowRef<LoadReportEnvelope | null>(null)
  const comparison = shallowRef<LoadReportComparison | null>(null)
  const csvPreviewsByKey = shallowRef<Record<string, CsvAssetPreview>>({})

  const starting = ref<boolean>(false)
  const stopping = ref<boolean>(false)
  const loadingReports = ref<boolean>(false)
  const comparing = ref<boolean>(false)
  const mainBankWarnings = ref<string[]>([])
  const pendingNonLoopbackConfirm = ref<PendingNonLoopbackConfirm | null>(null)
  const lastError = ref<DesktopHostError | null>(null)

  function setClient(customClient: HostClient): void {
    client = customClient
  }

  function clearError(): void {
    lastError.value = null
  }

  function resetForWorkspace(): void {
    workspaceGeneration += 1
    launchAttemptSeq += 1
    currentStreamToken = 0
    activeStreamRunId = null
    pendingStopStream = null
    syncSeq += 1
    reportsSeq += 1
    reportDetailSeq += 1
    compareSeq += 1
    previewSeqByKey.clear()

    selectedPlanId.value = null
    activeRun.value = null
    liveTicks.value = []
    lastCompletedReport.value = null
    reportSummaries.value = []
    selectedReport.value = null
    comparison.value = null
    csvPreviewsByKey.value = {}
    starting.value = false
    stopping.value = false
    loadingReports.value = false
    comparing.value = false
    mainBankWarnings.value = []
    pendingNonLoopbackConfirm.value = null
    lastError.value = null
  }

  function selectPlan(id: string | null): void {
    selectedPlanId.value = id
  }

  function renamePlanState(oldId: string, newId: string): void {
    if (!oldId || !newId || oldId === newId) return
    if (selectedPlanId.value === oldId) {
      selectedPlanId.value = newId
    }
    if (pendingNonLoopbackConfirm.value?.planId === oldId) {
      pendingNonLoopbackConfirm.value = {
        ...pendingNonLoopbackConfirm.value,
        planId: newId,
      }
    }
  }

  function deletePlanState(id: string): void {
    if (!id) return
    if (selectedPlanId.value === id) {
      selectedPlanId.value = null
    }
    if (pendingNonLoopbackConfirm.value?.planId === id) {
      pendingNonLoopbackConfirm.value = null
    }
  }

  async function syncActiveRuns(): Promise<ActiveLoadRunSummary[]> {
    const wsId = workspace.activeWorkspaceId
    if (!wsId) {
      activeRun.value = null
      activeStreamRunId = null
      currentStreamToken = 0
      return []
    }
    const gen = workspaceGeneration
    const seq = ++syncSeq
    const launchSeqAtStart = launchAttemptSeq
    const wasActive = activeRun.value !== null || activeStreamRunId !== null
    try {
      const runs = await client.loadActiveRuns()
      if (
        gen !== workspaceGeneration ||
        workspace.activeWorkspaceId !== wsId ||
        seq !== syncSeq ||
        launchSeqAtStart !== launchAttemptSeq
      ) {
        return []
      }
      if (wasActive && activeRun.value === null && activeStreamRunId === null) {
        return []
      }
      const wsRuns = runs.filter((run) => run.workspace_id === wsId)
      activeRun.value = wsRuns[0] ?? null
      if (activeRun.value) {
        activeStreamRunId = activeRun.value.run_id
      } else {
        activeStreamRunId = null
        currentStreamToken = 0
      }
      return wsRuns
    } catch (err: unknown) {
      if (
        gen === workspaceGeneration &&
        workspace.activeWorkspaceId === wsId &&
        seq === syncSeq &&
        launchSeqAtStart === launchAttemptSeq
      ) {
        lastError.value = parseHostError(err)
      }
      return []
    }
  }

  async function refreshReports(planId?: string | null): Promise<LoadReportSummaryRow[]> {
    const wsId = workspace.activeWorkspaceId
    if (!wsId) return []

    const gen = workspaceGeneration
    const seq = ++reportsSeq
    loadingReports.value = true

    try {
      const rows = await client.loadReportsList(wsId, planId ?? null, 50)
      if (
        gen !== workspaceGeneration ||
        workspace.activeWorkspaceId !== wsId ||
        seq !== reportsSeq
      ) {
        return []
      }
      reportSummaries.value = rows
      return rows
    } catch (err: unknown) {
      if (
        gen === workspaceGeneration &&
        workspace.activeWorkspaceId === wsId &&
        seq === reportsSeq
      ) {
        lastError.value = parseHostError(err)
      }
      return []
    } finally {
      if (gen === workspaceGeneration && seq === reportsSeq) {
        loadingReports.value = false
      }
    }
  }

  async function startLoadRun(
    planId: string,
    envSlug?: string | null,
    confirmNonLoopback = false,
    extraVars?: Record<string, JsonValue>,
  ): Promise<LoadStartReceipt | null> {
    const wsId = workspace.activeWorkspaceId
    if (!wsId) return null

    if (
      starting.value ||
      stopping.value ||
      activeRun.value !== null ||
      activeStreamRunId !== null
    ) {
      lastError.value = {
        code: 'desktop.load_already_running',
        message_zh: '当前已有压测任务正在运行或切换中，请先停止后再启动',
        message_en: 'A load test run is already active or transitioning; stop it first',
      }
      return null
    }

    const gen = workspaceGeneration
    const attemptToken = ++launchAttemptSeq
    currentStreamToken = attemptToken
    pendingStopStream = null
    syncSeq += 1
    starting.value = true
    lastError.value = null
    if (confirmNonLoopback) {
      pendingNonLoopbackConfirm.value = null
    }

    let streamFinished = false

    const handleStreamEvent = (event: LoadStreamEvent): void => {
      if (gen !== workspaceGeneration || workspace.activeWorkspaceId !== wsId) {
        return
      }
      const matchesActive = currentStreamToken === attemptToken
      const matchesPendingStop =
        pendingStopStream !== null &&
        pendingStopStream.token === attemptToken &&
        event.run_id === pendingStopStream.runId &&
        (event.type === 'stopped' || event.type === 'completed' || event.type === 'failed')
      if (!matchesActive && !matchesPendingStop) {
        return
      }

      switch (event.type) {
        case 'started': {
          activeStreamRunId = event.run_id
          liveTicks.value = []
          lastCompletedReport.value = null
          mainBankWarnings.value = [...event.main_bank_ops_warning]
          const matchedPlan = workspace.activeLoadPlans.find((p) => p.id === planId)
          activeRun.value = {
            run_id: event.run_id,
            slice_id: event.slice_id,
            workspace_id: wsId,
            plan_id: planId,
            scenario_id: matchedPlan?.scenario_id ?? '',
            started_at_utc: event.started_at_utc,
          }
          break
        }
        case 'tick': {
          if (activeStreamRunId !== null && event.run_id !== activeStreamRunId) {
            return
          }
          const next = [...liveTicks.value, event.tick]
          liveTicks.value =
            next.length > MAX_LIVE_TICKS ? next.slice(next.length - MAX_LIVE_TICKS) : next
          break
        }
        case 'completed': {
          if (matchesActive && activeStreamRunId !== null && event.run_id !== activeStreamRunId) {
            return
          }
          streamFinished = true
          lastCompletedReport.value = event.report
          mainBankWarnings.value = [...event.main_bank_ops_warning]
          if (matchesPendingStop) {
            pendingStopStream = null
          }
          if (matchesActive) {
            activeRun.value = null
            activeStreamRunId = null
            currentStreamToken = 0
          }
          void refreshReports(planId)
          break
        }
        case 'stopped': {
          if (matchesActive && activeStreamRunId !== null && event.run_id !== activeStreamRunId) {
            return
          }
          streamFinished = true
          if (event.report !== null) {
            lastCompletedReport.value = event.report
            void refreshReports(planId)
          }
          if (matchesPendingStop) {
            pendingStopStream = null
          }
          if (matchesActive) {
            activeRun.value = null
            activeStreamRunId = null
            currentStreamToken = 0
          }
          break
        }
        case 'failed': {
          if (matchesActive && activeStreamRunId !== null && event.run_id !== activeStreamRunId) {
            return
          }
          streamFinished = true
          if (matchesPendingStop) {
            pendingStopStream = null
          }
          if (matchesActive) {
            lastError.value = parseHostError(event.error)
            activeRun.value = null
            activeStreamRunId = null
            currentStreamToken = 0
          }
          break
        }
      }
    }

    try {
      const receipt = await client.loadStart(
        {
          workspace_id: wsId,
          plan_id: planId,
          env_slug: envSlug ?? null,
          confirm_non_loopback: confirmNonLoopback,
          extra_vars: extraVars,
        },
        handleStreamEvent,
      )

      if (
        gen !== workspaceGeneration ||
        workspace.activeWorkspaceId !== wsId ||
        attemptToken !== launchAttemptSeq
      ) {
        return null
      }

      pendingNonLoopbackConfirm.value = null
      if (!streamFinished && activeRun.value === null) {
        activeStreamRunId = receipt.run_id
        liveTicks.value = []
        lastCompletedReport.value = null
        activeRun.value = {
          run_id: receipt.run_id,
          slice_id: receipt.slice_id,
          workspace_id: receipt.workspace_id,
          plan_id: receipt.plan_id,
          scenario_id: receipt.scenario_id,
          started_at_utc: receipt.started_at_utc,
        }
      }
      if (mainBankWarnings.value.length === 0 && receipt.main_bank_ops_warning.length > 0) {
        mainBankWarnings.value = [...receipt.main_bank_ops_warning]
      }
      return receipt
    } catch (err: unknown) {
      if (
        gen === workspaceGeneration &&
        workspace.activeWorkspaceId === wsId &&
        attemptToken === launchAttemptSeq
      ) {
        if (currentStreamToken === attemptToken && activeStreamRunId === null) {
          currentStreamToken = 0
        }
        if (isLoadConfirmRequiredError(err)) {
          const parsed = parseHostError(err)
          pendingNonLoopbackConfirm.value = {
            planId,
            envSlug: envSlug ?? null,
            extraVars,
            message_zh: parsed.message_zh,
            message_en: parsed.message_en,
          }
        } else {
          lastError.value = parseHostError(err)
        }
      }
      return null
    } finally {
      if (gen === workspaceGeneration && attemptToken === launchAttemptSeq) {
        starting.value = false
      }
    }
  }

  async function confirmAndStartNonLoopback(): Promise<LoadStartReceipt | null> {
    const pending = pendingNonLoopbackConfirm.value
    if (!pending) return null
    return startLoadRun(pending.planId, pending.envSlug, true, pending.extraVars)
  }

  function cancelNonLoopbackConfirm(): void {
    pendingNonLoopbackConfirm.value = null
  }

  async function stopActiveRun(): Promise<boolean> {
    const current = activeRun.value
    if (!current) return false

    const gen = workspaceGeneration
    syncSeq += 1
    stopping.value = true
    lastError.value = null
    try {
      const stopped = await client.loadStop(current.run_id)
      if (gen !== workspaceGeneration) return false
      if (stopped && activeRun.value?.run_id === current.run_id) {
        const hadActiveStream =
          currentStreamToken !== 0 && activeStreamRunId === current.run_id
        if (hadActiveStream) {
          pendingStopStream = {
            token: currentStreamToken,
            runId: current.run_id,
          }
        } else {
          void refreshReports(current.plan_id)
        }
        activeRun.value = null
        activeStreamRunId = null
        currentStreamToken = 0
      }
      return stopped
    } catch (err: unknown) {
      if (gen === workspaceGeneration) {
        lastError.value = parseHostError(err)
      }
      return false
    } finally {
      if (gen === workspaceGeneration) {
        stopping.value = false
      }
    }
  }

  async function loadReportDetail(reportId: string): Promise<LoadReportEnvelope | null> {
    const wsId = workspace.activeWorkspaceId
    if (!wsId) return null

    const gen = workspaceGeneration
    const seq = ++reportDetailSeq
    lastError.value = null
    try {
      const report = await client.loadReportGet(wsId, reportId)
      if (
        gen !== workspaceGeneration ||
        workspace.activeWorkspaceId !== wsId ||
        seq !== reportDetailSeq
      ) {
        return null
      }
      selectedReport.value = report
      return report
    } catch (err: unknown) {
      if (
        gen === workspaceGeneration &&
        workspace.activeWorkspaceId === wsId &&
        seq === reportDetailSeq
      ) {
        lastError.value = parseHostError(err)
      }
      return null
    }
  }

  async function deleteReport(reportId: string): Promise<boolean> {
    const wsId = workspace.activeWorkspaceId
    if (!wsId) return false

    const gen = workspaceGeneration
    reportsSeq += 1
    loadingReports.value = false
    reportDetailSeq += 1
    compareSeq += 1
    comparing.value = false
    lastError.value = null
    try {
      const deleted = await client.loadReportDelete(wsId, reportId)
      if (gen !== workspaceGeneration || workspace.activeWorkspaceId !== wsId) {
        return false
      }
      if (deleted) {
        reportsSeq += 1
        loadingReports.value = false
        reportDetailSeq += 1
        compareSeq += 1
        comparing.value = false
        reportSummaries.value = reportSummaries.value.filter(
          (row) => row.report_id !== reportId,
        )
        if (selectedReport.value?.report_id === reportId) {
          selectedReport.value = null
        }
        if (lastCompletedReport.value?.report_id === reportId) {
          lastCompletedReport.value = null
        }
        if (
          comparison.value &&
          (comparison.value.baseline_report_id === reportId ||
            comparison.value.candidate_report_id === reportId)
        ) {
          comparison.value = null
        }
      }
      return deleted
    } catch (err: unknown) {
      if (gen === workspaceGeneration && workspace.activeWorkspaceId === wsId) {
        lastError.value = parseHostError(err)
      }
      return false
    }
  }

  async function compareReports(
    baselineId: string,
    candidateId: string,
  ): Promise<LoadReportComparison | null> {
    const wsId = workspace.activeWorkspaceId
    if (!wsId) return null

    const gen = workspaceGeneration
    const seq = ++compareSeq
    comparing.value = true
    lastError.value = null

    try {
      const result = await client.loadReportsCompare(wsId, baselineId, candidateId)
      if (
        gen !== workspaceGeneration ||
        workspace.activeWorkspaceId !== wsId ||
        seq !== compareSeq
      ) {
        return null
      }
      comparison.value = result
      return result
    } catch (err: unknown) {
      if (
        gen === workspaceGeneration &&
        workspace.activeWorkspaceId === wsId &&
        seq === compareSeq
      ) {
        lastError.value = parseHostError(err)
      }
      return null
    } finally {
      if (gen === workspaceGeneration && seq === compareSeq) {
        comparing.value = false
      }
    }
  }

  async function previewCsvAsset(
    assetKey: string,
    maxRows?: number,
  ): Promise<CsvAssetPreview | null> {
    const wsId = workspace.activeWorkspaceId
    if (!wsId) return null

    const gen = workspaceGeneration
    const seq = (previewSeqByKey.get(assetKey) ?? 0) + 1
    previewSeqByKey.set(assetKey, seq)
    lastError.value = null

    try {
      const preview = await client.workspacePreviewCsvAsset(wsId, assetKey, maxRows ?? null)
      if (
        gen !== workspaceGeneration ||
        workspace.activeWorkspaceId !== wsId ||
        previewSeqByKey.get(assetKey) !== seq
      ) {
        return null
      }
      csvPreviewsByKey.value = {
        ...csvPreviewsByKey.value,
        [assetKey]: preview,
      }
      return preview
    } catch (err: unknown) {
      if (
        gen === workspaceGeneration &&
        workspace.activeWorkspaceId === wsId &&
        previewSeqByKey.get(assetKey) === seq
      ) {
        lastError.value = parseHostError(err)
      }
      return null
    }
  }

  async function saveCsvAsset(
    assetKey: string,
    filename: string,
    content: string,
  ): Promise<AssetManifestEntry | null> {
    const wsId = workspace.activeWorkspaceId
    if (!wsId) return null

    const gen = workspaceGeneration
    lastError.value = null

    try {
      const entry = await client.workspaceSaveCsvAsset(wsId, assetKey, filename, content)
      if (gen !== workspaceGeneration || workspace.activeWorkspaceId !== wsId) {
        return null
      }
      const wasClean = !workspace.isDirty
      const upserted = workspace.upsertAssetManifestEntry(entry)
      if (!upserted) {
        return null
      }
      if (entry.asset_key in csvPreviewsByKey.value) {
        const nextPreviews = { ...csvPreviewsByKey.value }
        delete nextPreviews[entry.asset_key]
        csvPreviewsByKey.value = nextPreviews
      }
      if (wasClean && workspace.activeWorkspaceId === wsId && gen === workspaceGeneration) {
        const saved = await workspace.saveWorkspace()
        if (!saved) {
          if (workspace.lastError) {
            lastError.value = workspace.lastError
          }
          return null
        }
      }
      return upserted
    } catch (err: unknown) {
      if (gen === workspaceGeneration && workspace.activeWorkspaceId === wsId) {
        lastError.value = parseHostError(err)
      }
      return null
    }
  }

  return {
    selectedPlanId,
    activeRun,
    liveTicks,
    lastCompletedReport,
    reportSummaries,
    selectedReport,
    comparison,
    csvPreviewsByKey,
    starting,
    stopping,
    loadingReports,
    comparing,
    mainBankWarnings,
    pendingNonLoopbackConfirm,
    lastError,
    setClient,
    clearError,
    resetForWorkspace,
    selectPlan,
    renamePlanState,
    deletePlanState,
    syncActiveRuns,
    startLoadRun,
    confirmAndStartNonLoopback,
    cancelNonLoopbackConfirm,
    stopActiveRun,
    refreshReports,
    loadReportDetail,
    deleteReport,
    compareReports,
    previewCsvAsset,
    saveCsvAsset,
  }
})

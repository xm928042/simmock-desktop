import { computed, ref, shallowRef } from 'vue'
import { defineStore } from 'pinia'
import { hostClient, type HostClient } from '../services/hostClient.ts'
import type {
  DesktopHostError,
  SimMockProjectEnvelope,
  SyncPlan,
  SyncPushOutcome,
  WorkspaceSnapshot,
} from '../types/host.ts'
import { defaultSyncTokenSecretRef } from '../utils/envBankDraft.ts'
import { parseHostError } from '../utils/hostError.ts'
import { applySyncMerge, type SyncResolutionChoice } from '../utils/syncDiff.ts'
import { useWorkspaceStore } from './workspace.ts'

interface RememberedSyncConfig {
  serverUrl: string
  projectId: string
  tokenSecretRef: string
  includeLocalEnvs: boolean
}

export const useSyncStore = defineStore('sync', () => {
  let client: HostClient = hostClient
  let workspaceGeneration = 0
  let pullSeq = 0
  let commitSeq = 0
  let pushSeq = 0
  const configByWorkspace = new Map<string, RememberedSyncConfig>()

  const workspace = useWorkspaceStore()

  const boundWorkspaceId = ref<string | null>(null)
  const serverUrl = ref<string>('')
  const projectId = ref<string>('')
  const tokenSecretRef = ref<string>('')
  const includeLocalEnvs = ref<boolean>(false)

  const pulling = ref<boolean>(false)
  const committing = ref<boolean>(false)
  const pushing = ref<boolean>(false)
  const remoteProject = shallowRef<SimMockProjectEnvelope | null>(null)
  const syncPlan = shallowRef<SyncPlan | null>(null)
  const planSnapshotRevision = ref<number | null>(null)
  const resolutions = ref<Record<string, SyncResolutionChoice>>({})
  const selectedEntityKey = ref<string | null>(null)
  const lastOutcome = shallowRef<SyncPushOutcome | null>(null)
  const lastError = ref<DesktopHostError | null>(null)

  const conflictKeys = computed<string[]>(() =>
    (syncPlan.value?.items ?? [])
      .filter((item) => item.status === 'conflict')
      .map((item) => item.entity_key),
  )

  const unresolvedConflictKeys = computed<string[]>(() =>
    conflictKeys.value.filter((key) => !resolutions.value[key]),
  )

  const isBusy = computed<boolean>(
    () => pulling.value || committing.value || pushing.value,
  )

  const isPlanCurrent = computed<boolean>(
    () =>
      syncPlan.value !== null &&
      planSnapshotRevision.value !== null &&
      planSnapshotRevision.value === workspace.persistedRevision,
  )

  const canApplyCommit = computed<boolean>(
    () =>
      Boolean(remoteProject.value && syncPlan.value) &&
      !workspace.isDirty &&
      isPlanCurrent.value &&
      !isBusy.value &&
      unresolvedConflictKeys.value.length === 0 &&
      ((syncPlan.value?.pull_count ?? 0) > 0 ||
        (syncPlan.value?.conflict_count ?? 0) > 0 ||
        (syncPlan.value?.converged_count ?? 0) > 0),
  )

  const canPush = computed<boolean>(
    () =>
      Boolean(workspace.activeWorkspaceId) &&
      syncPlan.value !== null &&
      !workspace.isDirty &&
      isPlanCurrent.value &&
      !isBusy.value &&
      syncPlan.value.conflict_count === 0 &&
      syncPlan.value.pull_count === 0,
  )

  function setClient(customClient: HostClient): void {
    client = customClient
  }

  function clearError(): void {
    lastError.value = null
  }

  function saveCurrentWorkspaceConfig(): void {
    if (!boundWorkspaceId.value) return
    configByWorkspace.set(boundWorkspaceId.value, {
      serverUrl: serverUrl.value,
      projectId: projectId.value,
      tokenSecretRef: tokenSecretRef.value,
      includeLocalEnvs: includeLocalEnvs.value,
    })
  }

  function clearAsyncState(): void {
    pulling.value = false
    committing.value = false
    pushing.value = false
    remoteProject.value = null
    syncPlan.value = null
    planSnapshotRevision.value = null
    resolutions.value = {}
    selectedEntityKey.value = null
    lastOutcome.value = null
    lastError.value = null
  }

  function syncFromActiveWorkspace(): void {
    const activeId = workspace.activeWorkspaceId
    const record = workspace.snapshot?.record ?? null

    if (boundWorkspaceId.value !== activeId) {
      saveCurrentWorkspaceConfig()
      workspaceGeneration += 1
      clearAsyncState()
      boundWorkspaceId.value = activeId

      if (!activeId) {
        serverUrl.value = ''
        projectId.value = ''
        tokenSecretRef.value = ''
        includeLocalEnvs.value = false
        return
      }

      const remembered = configByWorkspace.get(activeId)
      if (remembered) {
        serverUrl.value = remembered.serverUrl
        projectId.value = remembered.projectId
        tokenSecretRef.value = remembered.tokenSecretRef
        includeLocalEnvs.value = remembered.includeLocalEnvs
      } else {
        serverUrl.value = record?.remote_server_url ?? ''
        projectId.value = record?.remote_project_id ?? ''
        tokenSecretRef.value = defaultSyncTokenSecretRef(record?.project_code)
        includeLocalEnvs.value = false
      }
      return
    }

    if (activeId && record) {
      if (!serverUrl.value.trim() && record.remote_server_url) {
        serverUrl.value = record.remote_server_url
      }
      if (!projectId.value.trim() && record.remote_project_id) {
        projectId.value = record.remote_project_id
      }
      if (!tokenSecretRef.value.trim()) {
        tokenSecretRef.value = defaultSyncTokenSecretRef(record.project_code)
      }
    }
  }

  function resetForWorkspace(): void {
    workspaceGeneration += 1
    clearAsyncState()
    const activeId = workspace.activeWorkspaceId
    const record = workspace.snapshot?.record ?? null
    boundWorkspaceId.value = activeId
    if (!activeId) {
      serverUrl.value = ''
      projectId.value = ''
      tokenSecretRef.value = ''
      includeLocalEnvs.value = false
      return
    }
    configByWorkspace.delete(activeId)
    serverUrl.value = record?.remote_server_url ?? ''
    projectId.value = record?.remote_project_id ?? ''
    tokenSecretRef.value = defaultSyncTokenSecretRef(record?.project_code)
    includeLocalEnvs.value = false
  }

  function syncSelectionAndResolutions(plan: SyncPlan): void {
    const activeConflicts = new Set(
      plan.items.filter((item) => item.status === 'conflict').map((item) => item.entity_key),
    )
    const nextResolutions: Record<string, SyncResolutionChoice> = {}
    for (const [key, choice] of Object.entries(resolutions.value)) {
      if (activeConflicts.has(key)) {
        nextResolutions[key] = choice
      }
    }
    resolutions.value = nextResolutions

    if (
      selectedEntityKey.value &&
      plan.items.some((item) => item.entity_key === selectedEntityKey.value)
    ) {
      return
    }
    const firstPreferred =
      plan.items.find((item) => item.status === 'conflict') ??
      plan.items.find((item) => item.status !== 'unchanged') ??
      plan.items[0] ??
      null
    selectedEntityKey.value = firstPreferred?.entity_key ?? null
  }

  async function pullAndComputePlan(): Promise<SyncPlan | null> {
    const wsId = workspace.activeWorkspaceId
    if (!wsId) {
      lastError.value = {
        code: 'desktop.invalid_input',
        message_zh: '请先打开一个工作区后再执行同步拉取',
        message_en: 'Open a workspace before pulling remote sync state',
      }
      return null
    }
    const cleanUrl = serverUrl.value.trim()
    const cleanProj = projectId.value.trim()
    const cleanRef = tokenSecretRef.value.trim()
    if (!cleanUrl || !cleanProj || !cleanRef) {
      lastError.value = {
        code: 'desktop.invalid_input',
        message_zh: '请填写完整的 Server 地址、项目 ID 与同步令牌凭据引用',
        message_en: 'Server URL, Project ID, and Sync Token secret reference are required',
      }
      return null
    }

    const gen = workspaceGeneration
    const seq = ++pullSeq
    pulling.value = true
    lastError.value = null
    lastOutcome.value = null
    try {
      const remote = await client.syncPull(wsId, cleanUrl, cleanProj, cleanRef)
      if (gen !== workspaceGeneration || seq !== pullSeq || workspace.activeWorkspaceId !== wsId) {
        return null
      }
      const revBeforePlan = workspace.persistedRevision
      const plan = await client.syncComputePlan(wsId, remote, includeLocalEnvs.value)
      if (gen !== workspaceGeneration || seq !== pullSeq || workspace.activeWorkspaceId !== wsId) {
        return null
      }
      remoteProject.value = remote
      syncPlan.value = plan
      planSnapshotRevision.value = revBeforePlan
      syncSelectionAndResolutions(plan)
      return plan
    } catch (err: unknown) {
      if (gen === workspaceGeneration && seq === pullSeq && workspace.activeWorkspaceId === wsId) {
        lastError.value = parseHostError(err)
      }
      return null
    } finally {
      if (gen === workspaceGeneration && seq === pullSeq) {
        pulling.value = false
      }
    }
  }

  async function recomputePlan(): Promise<SyncPlan | null> {
    const wsId = workspace.activeWorkspaceId
    const remote = remoteProject.value
    if (!wsId || !remote) return null

    const gen = workspaceGeneration
    const seq = ++pullSeq
    pulling.value = true
    lastError.value = null
    lastOutcome.value = null
    try {
      const revBeforePlan = workspace.persistedRevision
      const plan = await client.syncComputePlan(wsId, remote, includeLocalEnvs.value)
      if (gen !== workspaceGeneration || seq !== pullSeq || workspace.activeWorkspaceId !== wsId) {
        return null
      }
      syncPlan.value = plan
      planSnapshotRevision.value = revBeforePlan
      syncSelectionAndResolutions(plan)
      return plan
    } catch (err: unknown) {
      if (gen === workspaceGeneration && seq === pullSeq && workspace.activeWorkspaceId === wsId) {
        lastError.value = parseHostError(err)
      }
      return null
    } finally {
      if (gen === workspaceGeneration && seq === pullSeq) {
        pulling.value = false
      }
    }
  }

  function setResolution(key: string, choice: SyncResolutionChoice): void {
    resolutions.value = {
      ...resolutions.value,
      [key]: choice,
    }
  }

  function resolveAllConflicts(choice: SyncResolutionChoice): void {
    if (!syncPlan.value) return
    const next: Record<string, SyncResolutionChoice> = { ...resolutions.value }
    for (const item of syncPlan.value.items) {
      if (item.status === 'conflict') {
        next[item.entity_key] = choice
      }
    }
    resolutions.value = next
  }

  async function applyPullAndResolutions(): Promise<WorkspaceSnapshot | null> {
    const wsId = workspace.activeWorkspaceId
    const local = workspace.snapshot?.project ?? null
    const remote = remoteProject.value
    const plan = syncPlan.value
    if (!wsId || !local || !remote || !plan) {
      return null
    }

    if (workspace.isDirty) {
      lastError.value = {
        code: 'desktop.sync_dirty_workspace',
        message_zh: '工作区存在未保存的草稿改动，请先保存后再提交同步合并',
        message_en: 'Workspace has unsaved draft changes; save before committing sync merge',
      }
      return null
    }

    if (planSnapshotRevision.value !== workspace.persistedRevision) {
      lastError.value = {
        code: 'desktop.sync_stale_plan',
        message_zh: '本地工作区快照已变更，当前同步计划已过期，请重新拉取或重算差异',
        message_en:
          'Workspace snapshot changed and the sync plan is stale; recompute or re-pull before committing',
      }
      return null
    }

    const mergeResult = applySyncMerge(
      local,
      remote,
      plan,
      resolutions.value,
      includeLocalEnvs.value,
    )
    if (mergeResult.unresolvedConflicts.length > 0) {
      lastError.value = {
        code: 'desktop.sync_unresolved_conflicts',
        message_zh: `仍有 ${mergeResult.unresolvedConflicts.length} 项冲突未裁决`,
        message_en: `${mergeResult.unresolvedConflicts.length} conflict(s) still require resolution`,
      }
      return null
    }

    const gen = workspaceGeneration
    const seq = ++commitSeq
    committing.value = true
    lastError.value = null
    lastOutcome.value = null
    try {
      const snap = await client.syncCommitResolution({
        workspace_id: wsId,
        merged_project: mergeResult.mergedProject,
        remote_project: remote,
        acknowledged_entity_keys: mergeResult.acknowledgedKeys,
        include_local_envs: includeLocalEnvs.value,
      })
      if (
        gen !== workspaceGeneration ||
        seq !== commitSeq ||
        workspace.activeWorkspaceId !== wsId
      ) {
        return null
      }
      workspace.applyCommittedSnapshot(snap)
      resolutions.value = {}
      const revBeforePlan = workspace.persistedRevision
      const refreshedPlan = await client.syncComputePlan(wsId, remote, includeLocalEnvs.value)
      if (
        gen !== workspaceGeneration ||
        seq !== commitSeq ||
        workspace.activeWorkspaceId !== wsId
      ) {
        return snap
      }
      syncPlan.value = refreshedPlan
      planSnapshotRevision.value = revBeforePlan
      syncSelectionAndResolutions(refreshedPlan)
      return snap
    } catch (err: unknown) {
      if (
        gen === workspaceGeneration &&
        seq === commitSeq &&
        workspace.activeWorkspaceId === wsId
      ) {
        lastError.value = parseHostError(err)
      }
      return null
    } finally {
      if (gen === workspaceGeneration && seq === commitSeq) {
        committing.value = false
      }
    }
  }

  async function pushToServer(): Promise<SyncPushOutcome | null> {
    const wsId = workspace.activeWorkspaceId
    if (!wsId) {
      return null
    }
    if (workspace.isDirty) {
      lastError.value = {
        code: 'desktop.sync_dirty_workspace',
        message_zh: '工作区存在未保存的草稿改动，请先保存后再推送至 Server',
        message_en: 'Workspace has unsaved draft changes; save before pushing to Server',
      }
      return null
    }
    const cleanUrl = serverUrl.value.trim()
    const cleanProj = projectId.value.trim()
    const cleanRef = tokenSecretRef.value.trim()
    if (!cleanUrl || !cleanProj || !cleanRef) {
      lastError.value = {
        code: 'desktop.invalid_input',
        message_zh: '请填写完整的 Server 地址、项目 ID 与同步令牌凭据引用',
        message_en: 'Server URL, Project ID, and Sync Token secret reference are required',
      }
      return null
    }

    const gen = workspaceGeneration
    const seq = ++pushSeq
    const revAtStart = workspace.persistedRevision
    pushing.value = true
    lastError.value = null
    try {
      const outcome = await client.syncPush(
        wsId,
        cleanUrl,
        cleanProj,
        cleanRef,
        includeLocalEnvs.value,
      )
      if (gen !== workspaceGeneration || seq !== pushSeq || workspace.activeWorkspaceId !== wsId) {
        return null
      }
      lastOutcome.value = outcome
      if (outcome.pushed) {
        remoteProject.value = null
        syncPlan.value = null
        planSnapshotRevision.value = null
        resolutions.value = {}
        selectedEntityKey.value = null
        if (!workspace.isDirty) {
          try {
            const fresh = await client.workspaceGetSnapshot(wsId)
            if (
              gen === workspaceGeneration &&
              seq === pushSeq &&
              workspace.activeWorkspaceId === wsId &&
              !workspace.isDirty
            ) {
              workspace.applyCommittedSnapshot(fresh)
            }
          } catch {
            // Non-fatal: `outcome` already reflects successful push.
          }
        }
      } else {
        remoteProject.value = null
        syncPlan.value = outcome.plan
        planSnapshotRevision.value = revAtStart
        syncSelectionAndResolutions(outcome.plan)
      }
      return outcome
    } catch (err: unknown) {
      if (gen === workspaceGeneration && seq === pushSeq && workspace.activeWorkspaceId === wsId) {
        lastError.value = parseHostError(err)
      }
      return null
    } finally {
      if (gen === workspaceGeneration && seq === pushSeq) {
        pushing.value = false
      }
    }
  }

  return {
    boundWorkspaceId,
    serverUrl,
    projectId,
    tokenSecretRef,
    includeLocalEnvs,
    pulling,
    committing,
    pushing,
    remoteProject,
    syncPlan,
    planSnapshotRevision,
    resolutions,
    selectedEntityKey,
    lastOutcome,
    lastError,
    conflictKeys,
    unresolvedConflictKeys,
    isBusy,
    isPlanCurrent,
    canApplyCommit,
    canPush,
    setClient,
    clearError,
    syncFromActiveWorkspace,
    resetForWorkspace,
    pullAndComputePlan,
    recomputePlan,
    setResolution,
    resolveAllConflicts,
    applyPullAndResolutions,
    pushToServer,
  }
})

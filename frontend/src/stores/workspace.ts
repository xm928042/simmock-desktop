import { computed, ref, shallowRef, triggerRef } from 'vue'
import { defineStore } from 'pinia'
import { hostClient, type HostClient } from '../services/hostClient.ts'
import type {
  ApiSpec,
  DesktopHostError,
  EnvironmentSpec,
  ImportReport,
  MockServerStatus,
  SimMockProjectEnvelope,
  WorkspaceParseError,
  WorkspaceRecord,
  WorkspaceReloadNotification,
  WorkspaceSnapshot,
  WorkspaceSummary,
} from '../types/host.ts'
import { cloneValue, computeApiKey } from '../utils/apiDraft.ts'
import { formatHostError, isPortInUseError, parseHostError } from '../utils/hostError.ts'

export interface PortConflictState {
  workspaceId: string
  port: number
  message: string
}

export interface MergeImportOutcome {
  addedApis: number
  updatedApis: number
  addedDirectories: number
  addedEnvironments: number
}

function normalizeDirectoryPath(dirPath: string): string {
  return dirPath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/+/g, '/')
}

function buildUniqueCopyPath(existingKeys: Set<string>, api: ApiSpec): { path: string; grpcMethodName?: string } {
  if (api.protocol === 'grpc' && api.grpc) {
    const baseMethod = api.grpc.method_name || 'Call'
    for (let i = 1; i <= 999; i += 1) {
      const suffix = i === 1 ? 'Copy' : `Copy${i}`
      const candidateMethod = `${baseMethod}${suffix}`
      const candidatePath = `/${api.grpc.service}/${candidateMethod}`
      const key = computeApiKey({ protocol: api.protocol, method: api.method, path: candidatePath })
      if (!existingKeys.has(key)) {
        return { path: candidatePath, grpcMethodName: candidateMethod }
      }
    }
  }

  const basePath = api.path.trim() || '/api/endpoint'
  const qIdx = basePath.indexOf('?')
  const pathOnly = qIdx >= 0 ? basePath.slice(0, qIdx) : basePath
  const querySuffix = qIdx >= 0 ? basePath.slice(qIdx) : ''

  for (let i = 1; i <= 999; i += 1) {
    const suffix = i === 1 ? '-copy' : `-copy-${i}`
    const candidatePath = `${pathOnly}${suffix}${querySuffix}`
    const key = computeApiKey({ protocol: api.protocol, method: api.method, path: candidatePath })
    if (!existingKeys.has(key)) {
      return { path: candidatePath }
    }
  }
  return { path: `${pathOnly}-copy-${Date.now()}${querySuffix}` }
}

export const useWorkspaceStore = defineStore('workspace', () => {
  let client: HostClient = hostClient

  const workspaces = ref<WorkspaceSummary[]>([])
  const activeWorkspaceId = ref<string | null>(null)
  const snapshot = shallowRef<WorkspaceSnapshot | null>(null)
  const draftProject = shallowRef<SimMockProjectEnvelope | null>(null)
  const isDirty = ref<boolean>(false)
  const loading = ref<boolean>(false)
  const saving = ref<boolean>(false)
  const mockStatuses = ref<MockServerStatus[]>([])
  const portConflict = ref<PortConflictState | null>(null)
  const externalChangeConflict = ref<WorkspaceReloadNotification | null>(null)
  const lastError = ref<DesktopHostError | null>(null)
  // Stores ONLY secret key names per scope; plaintext secret values are NEVER cached.
  const secretKeyCache = ref<Record<string, string[]>>({})

  const activeWorkspace = computed<WorkspaceSummary | null>(
    () => workspaces.value.find((w) => w.record.id === activeWorkspaceId.value) ?? null,
  )

  const activeApis = computed<ApiSpec[]>(() => draftProject.value?.apis ?? [])

  const activeEnvironments = computed<EnvironmentSpec[]>(
    () => draftProject.value?.environments ?? [],
  )

  const activeEnvSlug = computed<string | null>(
    () => snapshot.value?.record.active_env_slug ?? null,
  )

  const parseErrors = computed<WorkspaceParseError[]>(
    () => snapshot.value?.parse_errors ?? [],
  )

  const activeMockStatus = computed<MockServerStatus | null>(
    () =>
      mockStatuses.value.find((s) => s.workspace_id === activeWorkspaceId.value) ??
      snapshot.value?.mock_status ??
      null,
  )

  const effectivePort = computed<number>(
    () =>
      snapshot.value?.record.local_port_override ??
      draftProject.value?.project.default_port ??
      9000,
  )

  function setClient(customClient: HostClient): void {
    client = customClient
  }

  function clearError(): void {
    lastError.value = null
  }

  function dismissPortConflict(): void {
    portConflict.value = null
  }

  function applySnapshot(nextSnapshot: WorkspaceSnapshot): void {
    activeWorkspaceId.value = nextSnapshot.record.id
    snapshot.value = cloneValue(nextSnapshot)
    draftProject.value = cloneValue(nextSnapshot.project)
    isDirty.value = false
    externalChangeConflict.value = null
  }

  function syncMockStatusesIntoSummaries(): void {
    const byId = new Map<string, MockServerStatus>()
    for (const st of mockStatuses.value) {
      byId.set(st.workspace_id, st)
    }
    for (const summary of workspaces.value) {
      const running = byId.get(summary.record.id)
      summary.mock_running = Boolean(running?.running)
      summary.mock_port = running?.running ? running.port : null
    }
    if (snapshot.value) {
      const activeStatus = byId.get(snapshot.value.record.id) ?? null
      snapshot.value.mock_status = activeStatus ? cloneValue(activeStatus) : null
      triggerRef(snapshot)
    }
  }

  async function refreshMockStatuses(): Promise<MockServerStatus[]> {
    try {
      const statuses = await client.mockStatusList()
      mockStatuses.value = statuses
      syncMockStatusesIntoSummaries()
      return statuses
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return mockStatuses.value
    }
  }

  async function refreshWorkspaces(): Promise<WorkspaceSummary[]> {
    loading.value = true
    try {
      const list = await client.workspaceList()
      workspaces.value = list
      if (
        activeWorkspaceId.value &&
        !list.some((item) => item.record.id === activeWorkspaceId.value)
      ) {
        activeWorkspaceId.value = null
        snapshot.value = null
        draftProject.value = null
        isDirty.value = false
        externalChangeConflict.value = null
      }
      await refreshMockStatuses()
      return list
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return workspaces.value
    } finally {
      loading.value = false
    }
  }

  async function openWorkspace(rootPath: string): Promise<WorkspaceSnapshot | null> {
    loading.value = true
    lastError.value = null
    try {
      const snap = await client.workspaceOpen(rootPath)
      applySnapshot(snap)
      await refreshWorkspaces()
      return snap
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return null
    } finally {
      loading.value = false
    }
  }

  async function createWorkspace(
    rootPath: string,
    projectCode: string,
    name: string,
    defaultPort?: number | null,
  ): Promise<WorkspaceSnapshot | null> {
    loading.value = true
    lastError.value = null
    try {
      const snap = await client.workspaceCreate(rootPath, projectCode, name, defaultPort)
      applySnapshot(snap)
      await refreshWorkspaces()
      return snap
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return null
    } finally {
      loading.value = false
    }
  }

  async function selectWorkspace(workspaceId: string): Promise<WorkspaceSnapshot | null> {
    loading.value = true
    lastError.value = null
    try {
      const snap = await client.workspaceGetSnapshot(workspaceId)
      applySnapshot(snap)
      await refreshMockStatuses()
      return snap
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return null
    } finally {
      loading.value = false
    }
  }

  async function closeWorkspace(workspaceId: string): Promise<boolean> {
    loading.value = true
    lastError.value = null
    try {
      await client.workspaceClose(workspaceId)
      if (activeWorkspaceId.value === workspaceId) {
        activeWorkspaceId.value = null
        snapshot.value = null
        draftProject.value = null
        isDirty.value = false
        externalChangeConflict.value = null
      }
      if (portConflict.value?.workspaceId === workspaceId) {
        portConflict.value = null
      }
      await refreshWorkspaces()
      return true
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return false
    } finally {
      loading.value = false
    }
  }

  function mutateDraftProject(mutator: (project: SimMockProjectEnvelope) => void): void {
    if (!draftProject.value) return
    mutator(draftProject.value)
    triggerRef(draftProject)
    isDirty.value = true
  }

  function upsertApi(api: ApiSpec, originalApiKey?: string): ApiSpec | null {
    if (!draftProject.value) return null
    const cloned = cloneValue(api)
    const normalizedDir = normalizeDirectoryPath(cloned.directory_path)
    cloned.directory_path = normalizedDir
    const targetKey = originalApiKey ?? computeApiKey(cloned)

    mutateDraftProject((project) => {
      if (normalizedDir && !project.directories.includes(normalizedDir)) {
        project.directories.push(normalizedDir)
      }
      const existingIdx = project.apis.findIndex((item) => computeApiKey(item) === targetKey)
      if (existingIdx >= 0) {
        project.apis.splice(existingIdx, 1, cloned)
      } else {
        project.apis.push(cloned)
      }
    })
    return cloned
  }

  function deleteApi(apiKey: string): boolean {
    if (!draftProject.value) return false
    const idx = draftProject.value.apis.findIndex((item) => computeApiKey(item) === apiKey)
    if (idx < 0) return false
    mutateDraftProject((project) => {
      project.apis.splice(idx, 1)
    })
    return true
  }

  function duplicateApi(apiKey: string): ApiSpec | null {
    if (!draftProject.value) return null
    const source = draftProject.value.apis.find((item) => computeApiKey(item) === apiKey)
    if (!source) return null

    const existingKeys = new Set(draftProject.value.apis.map((item) => computeApiKey(item)))
    const copy = cloneValue(source)
    const unique = buildUniqueCopyPath(existingKeys, copy)
    copy.path = unique.path
    if (copy.grpc && unique.grpcMethodName) {
      copy.grpc.method_name = unique.grpcMethodName
    }
    copy.name = copy.name.trim() ? `${copy.name.trim()} (Copy)` : `${copy.path} (Copy)`

    mutateDraftProject((project) => {
      project.apis.push(copy)
    })
    return copy
  }

  function addDirectory(dirPath: string): boolean {
    if (!draftProject.value) return false
    const normalized = normalizeDirectoryPath(dirPath)
    if (!normalized) return false
    if (draftProject.value.directories.includes(normalized)) return false
    mutateDraftProject((project) => {
      project.directories.push(normalized)
    })
    return true
  }

  function deleteDirectory(dirPath: string): boolean {
    if (!draftProject.value) return false
    const normalized = normalizeDirectoryPath(dirPath)
    if (!normalized) return false

    const matchesDir = (value: string): boolean =>
      value === normalized || value.startsWith(`${normalized}/`)

    const hadDir = draftProject.value.directories.some(matchesDir)
    const hadApiInDir = draftProject.value.apis.some((api) => matchesDir(api.directory_path))
    if (!hadDir && !hadApiInDir) return false

    mutateDraftProject((project) => {
      project.directories = project.directories.filter((d) => !matchesDir(d))
      for (const api of project.apis) {
        if (matchesDir(api.directory_path)) {
          api.directory_path = ''
        }
      }
    })
    return true
  }

  function mergeImportedProject(report: ImportReport): MergeImportOutcome {
    const outcome: MergeImportOutcome = {
      addedApis: 0,
      updatedApis: 0,
      addedDirectories: 0,
      addedEnvironments: 0,
    }
    if (!draftProject.value) return outcome

    mutateDraftProject((project) => {
      for (const rawDir of report.project.directories) {
        const dir = normalizeDirectoryPath(rawDir)
        if (dir && !project.directories.includes(dir)) {
          project.directories.push(dir)
          outcome.addedDirectories += 1
        }
      }

      for (const importedEnv of report.project.environments) {
        const exists = project.environments.some((env) => env.slug === importedEnv.slug)
        if (!exists) {
          project.environments.push(cloneValue(importedEnv))
          outcome.addedEnvironments += 1
        }
      }

      for (const importedApi of report.project.apis) {
        const cloned = cloneValue(importedApi)
        cloned.directory_path = normalizeDirectoryPath(cloned.directory_path)
        if (cloned.directory_path && !project.directories.includes(cloned.directory_path)) {
          project.directories.push(cloned.directory_path)
          outcome.addedDirectories += 1
        }
        const key = computeApiKey(cloned)
        const idx = project.apis.findIndex((existing) => computeApiKey(existing) === key)
        if (idx >= 0) {
          project.apis.splice(idx, 1, cloned)
          outcome.updatedApis += 1
        } else {
          project.apis.push(cloned)
          outcome.addedApis += 1
        }
      }

      for (const asset of report.project.assets_manifest) {
        if (!project.assets_manifest.some((a) => a.asset_key === asset.asset_key)) {
          project.assets_manifest.push(cloneValue(asset))
        }
      }

      for (const scenario of report.project.scenarios) {
        if (!project.scenarios.some((s) => s.id === scenario.id)) {
          project.scenarios.push(cloneValue(scenario))
        }
      }

      for (const plan of report.project.load_plans) {
        if (!project.load_plans.some((p) => p.id === plan.id)) {
          project.load_plans.push(cloneValue(plan))
        }
      }
    })

    return outcome
  }

  async function saveWorkspace(): Promise<WorkspaceSnapshot | null> {
    if (!activeWorkspaceId.value || !draftProject.value) return null
    saving.value = true
    lastError.value = null
    try {
      const saved = await client.workspaceSave(
        activeWorkspaceId.value,
        cloneValue(draftProject.value),
      )
      applySnapshot(saved)
      const summary = workspaces.value.find((w) => w.record.id === saved.record.id)
      if (summary) {
        summary.record = cloneValue(saved.record)
        summary.parse_error_count = saved.parse_errors.length
      }
      return saved
    } catch (err: unknown) {
      // Preserve draftProject and isDirty intact on save failures (including secret_plaintext_forbidden).
      lastError.value = parseHostError(err)
      return null
    } finally {
      saving.value = false
    }
  }

  async function startMock(
    workspaceId?: string,
    portOverride?: number | null,
  ): Promise<MockServerStatus | null> {
    const targetId = workspaceId ?? activeWorkspaceId.value
    if (!targetId) return null
    lastError.value = null
    portConflict.value = null
    try {
      const status = await client.mockStart(targetId, portOverride ?? null)
      const idx = mockStatuses.value.findIndex((s) => s.workspace_id === targetId)
      if (idx >= 0) {
        mockStatuses.value.splice(idx, 1, status)
      } else {
        mockStatuses.value.push(status)
      }
      syncMockStatusesIntoSummaries()
      return status
    } catch (err: unknown) {
      const parsed = parseHostError(err)
      lastError.value = parsed
      const conflict = isPortInUseError(err)
      if (conflict) {
        const targetSummary = workspaces.value.find((w) => w.record.id === targetId)
        const fallbackPort =
          portOverride ??
          targetSummary?.record.local_port_override ??
          (targetId === activeWorkspaceId.value ? effectivePort.value : 9000)
        portConflict.value = {
          workspaceId: targetId,
          port: conflict.port ?? fallbackPort,
          message: formatHostError(parsed, 'zh-CN'),
        }
      }
      return null
    }
  }

  async function stopMock(workspaceId?: string): Promise<boolean> {
    const targetId = workspaceId ?? activeWorkspaceId.value
    if (!targetId) return false
    lastError.value = null
    try {
      await client.mockStop(targetId)
      mockStatuses.value = mockStatuses.value.filter((s) => s.workspace_id !== targetId)
      syncMockStatusesIntoSummaries()
      return true
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return false
    }
  }

  async function setActiveEnv(envSlug: string | null): Promise<WorkspaceRecord | null> {
    if (!activeWorkspaceId.value) return null
    lastError.value = null
    try {
      const record = await client.workspaceSetActiveEnv(activeWorkspaceId.value, envSlug)
      if (snapshot.value && snapshot.value.record.id === record.id) {
        snapshot.value.record = cloneValue(record)
        triggerRef(snapshot)
      }
      const summary = workspaces.value.find((w) => w.record.id === record.id)
      if (summary) {
        summary.record = cloneValue(record)
      }
      return record
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return null
    }
  }

  async function setPortOverride(portOverride: number | null): Promise<WorkspaceRecord | null> {
    if (!activeWorkspaceId.value) return null
    lastError.value = null
    try {
      const record = await client.workspaceSetPortOverride(activeWorkspaceId.value, portOverride)
      if (snapshot.value && snapshot.value.record.id === record.id) {
        snapshot.value.record = cloneValue(record)
        triggerRef(snapshot)
      }
      const summary = workspaces.value.find((w) => w.record.id === record.id)
      if (summary) {
        summary.record = cloneValue(record)
      }
      return record
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return null
    }
  }

  async function handleExternalWorkspaceChanged(
    notif: WorkspaceReloadNotification,
  ): Promise<void> {
    if (notif.workspace_id !== activeWorkspaceId.value) {
      await refreshWorkspaces()
      return
    }

    if (isDirty.value) {
      // Never silently overwrite unsaved local draft edits.
      externalChangeConflict.value = cloneValue(notif)
      return
    }

    try {
      const fresh = await client.workspaceGetSnapshot(notif.workspace_id)
      applySnapshot(fresh)
      await refreshWorkspaces()
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
    }
  }

  async function acceptExternalReload(): Promise<WorkspaceSnapshot | null> {
    const targetId = activeWorkspaceId.value
    if (!targetId) {
      externalChangeConflict.value = null
      return null
    }
    loading.value = true
    lastError.value = null
    try {
      const fresh = await client.workspaceGetSnapshot(targetId)
      applySnapshot(fresh)
      await refreshWorkspaces()
      return fresh
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return null
    } finally {
      loading.value = false
    }
  }

  function dismissExternalReload(): void {
    externalChangeConflict.value = null
  }

  async function refreshSecretKeys(scope: string): Promise<string[]> {
    try {
      const keys = await client.secretListKeys(scope)
      secretKeyCache.value = {
        ...secretKeyCache.value,
        [scope]: [...keys].sort(),
      }
      return secretKeyCache.value[scope]
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return secretKeyCache.value[scope] ?? []
    }
  }

  async function setSecretValue(scope: string, key: string, value: string): Promise<boolean> {
    lastError.value = null
    try {
      const fallbackActive = await client.secretSet(scope, key, value)
      await refreshSecretKeys(scope)
      return fallbackActive
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return false
    }
  }

  async function deleteSecretValue(scope: string, key: string): Promise<boolean> {
    lastError.value = null
    try {
      await client.secretDelete(scope, key)
      await refreshSecretKeys(scope)
      return true
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return false
    }
  }

  return {
    workspaces,
    activeWorkspaceId,
    snapshot,
    draftProject,
    isDirty,
    loading,
    saving,
    mockStatuses,
    portConflict,
    externalChangeConflict,
    lastError,
    secretKeyCache,
    activeWorkspace,
    activeApis,
    activeEnvironments,
    activeEnvSlug,
    parseErrors,
    activeMockStatus,
    effectivePort,
    setClient,
    clearError,
    dismissPortConflict,
    refreshWorkspaces,
    openWorkspace,
    createWorkspace,
    selectWorkspace,
    closeWorkspace,
    mutateDraftProject,
    upsertApi,
    deleteApi,
    duplicateApi,
    addDirectory,
    deleteDirectory,
    mergeImportedProject,
    saveWorkspace,
    startMock,
    stopMock,
    refreshMockStatuses,
    setActiveEnv,
    setPortOverride,
    handleExternalWorkspaceChanged,
    acceptExternalReload,
    dismissExternalReload,
    refreshSecretKeys,
    setSecretValue,
    deleteSecretValue,
  }
})

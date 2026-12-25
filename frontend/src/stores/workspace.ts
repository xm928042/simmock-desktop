import { computed, ref, shallowRef } from 'vue'
import { defineStore } from 'pinia'
import { hostClient, type HostClient } from '../services/hostClient.ts'
import type {
  ApiSpec,
  AssetManifestEntry,
  BankOperationSpec,
  BankSpec,
  BankVariableScope,
  BankVariableSpec,
  DataSourceSpec,
  DesktopHostError,
  EnvironmentSpec,
  ImportReport,
  LoadPlanSpec,
  MockServerStatus,
  ScenarioSpec,
  SimMockProjectEnvelope,
  WorkspaceParseError,
  WorkspaceRecord,
  WorkspaceReloadNotification,
  WorkspaceSnapshot,
  WorkspaceSummary,
} from '../types/host.ts'
import { cloneValue, computeApiKey, defaultMethodForProtocol } from '../utils/apiDraft.ts'
import { isValidEntityKey, isValidEnvSlug } from '../utils/envBankDraft.ts'
import { formatHostError, isPortInUseError, parseHostError } from '../utils/hostError.ts'
import { duplicateLoadPlanSpec } from '../utils/loadDraft.ts'
import { duplicateScenarioSpec } from '../utils/scenarioDraft.ts'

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
  addedDataSources: number
  addedBankVariables: number
  addedBankOperations: number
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

function matchesWorkspaceSecretScope(scope: string, workspaceId: string, projectCode?: string): boolean {
  if (scope === workspaceId) return true
  if (scope.startsWith(`${workspaceId}:`) || scope.includes(`:${workspaceId}:`) || scope.endsWith(`:${workspaceId}`)) {
    return true
  }
  if (projectCode) {
    if (
      scope === projectCode ||
      scope.startsWith(`${projectCode}:`) ||
      scope.includes(`:${projectCode}:`) ||
      scope.endsWith(`:${projectCode}`)
    ) {
      return true
    }
  }
  return false
}

function isIter3cSharedSecretScope(scope: string): boolean {
  return (
    scope === 'bank' ||
    scope === 'server-sync' ||
    scope.startsWith('env/') ||
    scope.startsWith('bank/')
  )
}

function pruneSecretKeyCacheForWorkspace(
  cache: Record<string, string[]>,
  workspaceId?: string | null,
  projectCode?: string | null,
): Record<string, string[]> {
  const nextCache: Record<string, string[]> = {}
  for (const [scope, keys] of Object.entries(cache)) {
    if (isIter3cSharedSecretScope(scope)) {
      continue
    }
    if (workspaceId && matchesWorkspaceSecretScope(scope, workspaceId, projectCode ?? undefined)) {
      continue
    }
    nextCache[scope] = keys
  }
  return nextCache
}

export const useWorkspaceStore = defineStore('workspace', () => {
  let client: HostClient = hostClient
  let workspaceOpSeq = 0
  let draftEditSeq = 0
  let pendingLoads = 0
  let pendingSaves = 0
  let pendingActiveEnvTarget: string | null | undefined = undefined

  const workspaces = ref<WorkspaceSummary[]>([])
  const activeWorkspaceId = ref<string | null>(null)
  const snapshot = shallowRef<WorkspaceSnapshot | null>(null)
  const snapshotRevision = ref<number>(0)
  const persistedRevision = ref<number>(0)
  const draftProject = shallowRef<SimMockProjectEnvelope | null>(null)
  const isDirty = ref<boolean>(false)
  const requestsDirty = ref<boolean>(false)
  const hasUnsavedChanges = computed<boolean>(() => isDirty.value || requestsDirty.value)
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

  const activeApis = computed<ApiSpec[]>(() =>
    draftProject.value ? [...draftProject.value.apis] : [],
  )

  const activeEnvironments = computed<EnvironmentSpec[]>(() =>
    draftProject.value ? [...draftProject.value.environments] : [],
  )

  const activeBank = computed<BankSpec>(() => {
    const bank = draftProject.value?.bank
    return bank
      ? {
          datasources: [...bank.datasources],
          variables: [...bank.variables],
          operations: [...bank.operations],
        }
      : { datasources: [], variables: [], operations: [] }
  })

  const activeScenarios = computed<ScenarioSpec[]>(() =>
    draftProject.value ? [...draftProject.value.scenarios] : [],
  )

  const activeLoadPlans = computed<LoadPlanSpec[]>(() =>
    draftProject.value ? [...draftProject.value.load_plans] : [],
  )

  const activeCsvAssets = computed<AssetManifestEntry[]>(
    () => (draftProject.value?.assets_manifest ?? []).filter((item) => item.kind === 'dataset_csv'),
  )

  const activeEnvSlug = computed<string | null>(
    () => snapshot.value?.record.active_env_slug ?? null,
  )

  const parseErrors = computed<WorkspaceParseError[]>(() =>
    snapshot.value ? [...snapshot.value.parse_errors] : [],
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

  const activeBaseUrl = computed<string>(() => {
    const slug = activeEnvSlug.value
    const env = activeEnvironments.value.find((e) => e.slug === slug)
    const baseVar = env?.variables.find(
      (v) => v.key.toUpperCase() === 'BASE_URL' && !v.is_secret && v.default_value,
    )
    if (baseVar?.default_value) {
      return baseVar.default_value.trim()
    }
    const port = activeMockStatus.value?.port ?? effectivePort.value
    return `http://127.0.0.1:${port}`
  })

  function setClient(customClient: HostClient): void {
    client = customClient
  }

  function clearError(): void {
    lastError.value = null
  }

  function dismissPortConflict(): void {
    portConflict.value = null
  }

  function beginLoad(): void {
    pendingLoads += 1
    loading.value = true
  }

  function endLoad(): void {
    pendingLoads = Math.max(0, pendingLoads - 1)
    loading.value = pendingLoads > 0
  }

  function beginSave(): void {
    pendingSaves += 1
    saving.value = true
  }

  function endSave(): void {
    pendingSaves = Math.max(0, pendingSaves - 1)
    saving.value = pendingSaves > 0
  }

  function applySnapshot(nextSnapshot: WorkspaceSnapshot): void {
    const prevWorkspaceId = activeWorkspaceId.value
    const prevProjectCode = snapshot.value?.record.project_code
    if (prevWorkspaceId && prevWorkspaceId !== nextSnapshot.record.id) {
      secretKeyCache.value = pruneSecretKeyCacheForWorkspace(
        secretKeyCache.value,
        prevWorkspaceId,
        prevProjectCode,
      )
    }
    activeWorkspaceId.value = nextSnapshot.record.id
    snapshot.value = cloneValue(nextSnapshot)
    draftProject.value = cloneValue(nextSnapshot.project)
    isDirty.value = false
    requestsDirty.value = false
    externalChangeConflict.value = null
    pendingActiveEnvTarget = undefined
    snapshotRevision.value += 1
    persistedRevision.value += 1
  }

  function setRequestsDirty(dirty: boolean): void {
    requestsDirty.value = dirty
  }

  function applyRequestsSnapshot(nextSnapshot: WorkspaceSnapshot): void {
    if (snapshot.value && snapshot.value.record.id === nextSnapshot.record.id) {
      snapshot.value = {
        ...snapshot.value,
        record: cloneValue(nextSnapshot.record),
        parse_errors: cloneValue(nextSnapshot.parse_errors),
        requests: cloneValue(nextSnapshot.requests ?? []),
        request_directories: cloneValue(nextSnapshot.request_directories ?? []),
      }
    } else {
      snapshot.value = cloneValue(nextSnapshot)
    }
    const summary = workspaces.value.find((w) => w.record.id === nextSnapshot.record.id)
    if (summary) {
      summary.record = cloneValue(nextSnapshot.record)
      summary.parse_error_count = nextSnapshot.parse_errors.length
    }
    externalChangeConflict.value = null
  }

  function applyCommittedSnapshot(snap: WorkspaceSnapshot): void {
    applySnapshot(snap)
    const summary = workspaces.value.find((w) => w.record.id === snap.record.id)
    if (summary) {
      summary.record = cloneValue(snap.record)
      summary.parse_error_count = snap.parse_errors.length
    }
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
      snapshot.value = {
        ...snapshot.value,
        mock_status: activeStatus ? cloneValue(activeStatus) : null,
      }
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
    beginLoad()
    const opSeqAtStart = workspaceOpSeq
    try {
      const list = await client.workspaceList()
      workspaces.value = list
      if (
        opSeqAtStart === workspaceOpSeq &&
        activeWorkspaceId.value &&
        !list.some((item) => item.record.id === activeWorkspaceId.value)
      ) {
        const removedId = activeWorkspaceId.value
        const removedCode = snapshot.value?.record.project_code
        activeWorkspaceId.value = null
        snapshot.value = null
        draftProject.value = null
        isDirty.value = false
        requestsDirty.value = false
        externalChangeConflict.value = null
        secretKeyCache.value = pruneSecretKeyCacheForWorkspace(
          secretKeyCache.value,
          removedId,
          removedCode,
        )
      }
      await refreshMockStatuses()
      return list
    } catch (err: unknown) {
      lastError.value = parseHostError(err)
      return workspaces.value
    } finally {
      endLoad()
    }
  }

  async function openWorkspace(rootPath: string): Promise<WorkspaceSnapshot | null> {
    const opSeq = ++workspaceOpSeq
    beginLoad()
    lastError.value = null
    try {
      const snap = await client.workspaceOpen(rootPath)
      if (opSeq !== workspaceOpSeq) {
        return null
      }
      applySnapshot(snap)
      await refreshWorkspaces()
      return snap
    } catch (err: unknown) {
      if (opSeq === workspaceOpSeq) {
        lastError.value = parseHostError(err)
      }
      return null
    } finally {
      endLoad()
    }
  }

  async function createWorkspace(
    rootPath: string,
    projectCode: string,
    name: string,
    defaultPort?: number | null,
  ): Promise<WorkspaceSnapshot | null> {
    const opSeq = ++workspaceOpSeq
    beginLoad()
    lastError.value = null
    try {
      const snap = await client.workspaceCreate(rootPath, projectCode, name, defaultPort)
      if (opSeq !== workspaceOpSeq) {
        return null
      }
      applySnapshot(snap)
      await refreshWorkspaces()
      return snap
    } catch (err: unknown) {
      if (opSeq === workspaceOpSeq) {
        lastError.value = parseHostError(err)
      }
      return null
    } finally {
      endLoad()
    }
  }

  async function selectWorkspace(workspaceId: string): Promise<WorkspaceSnapshot | null> {
    const opSeq = ++workspaceOpSeq
    beginLoad()
    lastError.value = null
    try {
      const snap = await client.workspaceGetSnapshot(workspaceId)
      if (opSeq !== workspaceOpSeq) {
        return null
      }
      applySnapshot(snap)
      await refreshMockStatuses()
      return snap
    } catch (err: unknown) {
      if (opSeq === workspaceOpSeq) {
        lastError.value = parseHostError(err)
      }
      return null
    } finally {
      endLoad()
    }
  }

  async function closeWorkspace(workspaceId: string): Promise<boolean> {
    const opSeq = ++workspaceOpSeq
    beginLoad()
    lastError.value = null
    const closingProjectCode =
      workspaces.value.find((w) => w.record.id === workspaceId)?.record.project_code ??
      (snapshot.value?.record.id === workspaceId ? snapshot.value.record.project_code : undefined)
    try {
      await client.workspaceClose(workspaceId)
      if (activeWorkspaceId.value === workspaceId) {
        activeWorkspaceId.value = null
        snapshot.value = null
        draftProject.value = null
        isDirty.value = false
        requestsDirty.value = false
        externalChangeConflict.value = null
      }
      pendingActiveEnvTarget = undefined
      if (portConflict.value?.workspaceId === workspaceId) {
        portConflict.value = null
      }
      secretKeyCache.value = pruneSecretKeyCacheForWorkspace(
        secretKeyCache.value,
        workspaceId,
        closingProjectCode,
      )
      await refreshWorkspaces()
      return true
    } catch (err: unknown) {
      if (opSeq === workspaceOpSeq) {
        lastError.value = parseHostError(err)
      }
      return false
    } finally {
      endLoad()
    }
  }

  async function removeWorkspace(workspaceId: string): Promise<boolean> {
    const opSeq = ++workspaceOpSeq
    beginLoad()
    lastError.value = null
    const removingProjectCode =
      workspaces.value.find((w) => w.record.id === workspaceId)?.record.project_code ??
      (snapshot.value?.record.id === workspaceId ? snapshot.value.record.project_code : undefined)
    try {
      await client.workspaceRemove(workspaceId)
      if (activeWorkspaceId.value === workspaceId) {
        activeWorkspaceId.value = null
        snapshot.value = null
        draftProject.value = null
        isDirty.value = false
        requestsDirty.value = false
        externalChangeConflict.value = null
        pendingActiveEnvTarget = undefined
      }
      if (portConflict.value?.workspaceId === workspaceId) {
        portConflict.value = null
      }
      secretKeyCache.value = pruneSecretKeyCacheForWorkspace(
        secretKeyCache.value,
        workspaceId,
        removingProjectCode,
      )
      await refreshWorkspaces()
      return true
    } catch (err: unknown) {
      if (opSeq === workspaceOpSeq) {
        lastError.value = parseHostError(err)
      }
      return false
    } finally {
      endLoad()
    }
  }

  function mutateDraftProject(mutator: (project: SimMockProjectEnvelope) => void): void {
    if (!draftProject.value) return
    mutator(draftProject.value)
    draftEditSeq += 1
    draftProject.value = { ...draftProject.value }
    isDirty.value = true
  }

  function upsertApi(api: ApiSpec, originalApiKey?: string): ApiSpec | null {
    if (!draftProject.value) return null
    const cloned = cloneValue(api)
    cloned.method = cloned.method.trim().toUpperCase() || defaultMethodForProtocol(cloned.protocol)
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

  function upsertEnvironment(
    env: EnvironmentSpec,
    originalSlug?: string,
  ): EnvironmentSpec | null {
    if (!draftProject.value) return null
    const slug = env.slug.trim()
    if (!isValidEnvSlug(slug)) return null
    const targetSlug = originalSlug?.trim() || slug
    const existingIdx = draftProject.value.environments.findIndex((e) => e.slug === targetSlug)
    const hasCollision = draftProject.value.environments.some(
      (e, idx) => idx !== existingIdx && e.slug === slug,
    )
    if (hasCollision) return null

    const cloned = cloneValue(env)
    cloned.slug = slug
    cloned.name = cloned.name.trim() || slug
    cloned.variables = cloned.variables.map((variable) => ({
      ...variable,
      key: variable.key.trim(),
      default_value: variable.is_secret ? null : variable.default_value,
    }))

    mutateDraftProject((project) => {
      if (cloned.is_default) {
        for (const existing of project.environments) {
          existing.is_default = false
        }
      }
      if (existingIdx >= 0) {
        project.environments.splice(existingIdx, 1, cloned)
      } else {
        project.environments.push(cloned)
      }
    })
    const activeSlug = snapshot.value?.record.active_env_slug ?? null
    if (existingIdx >= 0 && targetSlug !== slug) {
      if (pendingActiveEnvTarget === targetSlug) {
        pendingActiveEnvTarget = slug
      } else if (pendingActiveEnvTarget === undefined && activeSlug === targetSlug) {
        pendingActiveEnvTarget = slug
      }
    }
    return cloned
  }

  function deleteEnvironment(slug: string): boolean {
    if (!draftProject.value) return false
    const idx = draftProject.value.environments.findIndex((e) => e.slug === slug)
    if (idx < 0) return false
    mutateDraftProject((project) => {
      project.environments.splice(idx, 1)
    })
    const activeSlug = snapshot.value?.record.active_env_slug ?? null
    if (pendingActiveEnvTarget === slug) {
      pendingActiveEnvTarget = null
    } else if (pendingActiveEnvTarget === undefined && activeSlug === slug) {
      pendingActiveEnvTarget = null
    }
    return true
  }

  function setDefaultEnvironment(slug: string): boolean {
    if (!draftProject.value) return false
    if (!draftProject.value.environments.some((e) => e.slug === slug)) return false
    mutateDraftProject((project) => {
      for (const env of project.environments) {
        env.is_default = env.slug === slug
      }
    })
    return true
  }

  function upsertDatasource(
    ds: DataSourceSpec,
    originalKey?: string,
  ): DataSourceSpec | null {
    if (!draftProject.value) return null
    const key = ds.key.trim()
    if (!isValidEntityKey(key)) return null
    const targetKey = originalKey?.trim() || key
    const existingIdx = draftProject.value.bank.datasources.findIndex(
      (item) => item.key === targetKey,
    )
    if (existingIdx >= 0 && draftProject.value.bank.datasources[existingIdx].managed_by_server) {
      return null
    }
    if (ds.managed_by_server) {
      return null
    }
    const hasCollision = draftProject.value.bank.datasources.some(
      (item, idx) => idx !== existingIdx && item.key === key,
    )
    if (hasCollision) return null

    const cloned = cloneValue(ds)
    cloned.key = key
    cloned.name = cloned.name.trim() || key
    cloned.managed_by_server = false

    mutateDraftProject((project) => {
      if (existingIdx >= 0) {
        project.bank.datasources.splice(existingIdx, 1, cloned)
      } else {
        project.bank.datasources.push(cloned)
      }
    })
    return cloned
  }

  function deleteDatasource(key: string): boolean {
    if (!draftProject.value) return false
    const idx = draftProject.value.bank.datasources.findIndex((item) => item.key === key)
    if (idx < 0) return false
    if (draftProject.value.bank.datasources[idx].managed_by_server) {
      return false
    }
    mutateDraftProject((project) => {
      project.bank.datasources.splice(idx, 1)
    })
    return true
  }

  function upsertBankVariable(
    variable: BankVariableSpec,
    originalComposite?: { scope: BankVariableScope; api_key: string | null; key: string },
  ): BankVariableSpec | null {
    if (!draftProject.value) return null
    const key = variable.key.trim()
    if (!isValidEntityKey(key)) return null
    const nextApiKey = variable.scope === 'api' ? variable.api_key?.trim() || null : null
    const target = originalComposite ?? { scope: variable.scope, api_key: nextApiKey, key }
    const matchesTarget = (
      item: BankVariableSpec,
      comp: { scope: BankVariableScope; api_key: string | null; key: string },
    ): boolean =>
      item.scope === comp.scope &&
      (item.api_key ?? null) === (comp.api_key ?? null) &&
      item.key === comp.key

    const existingIdx = draftProject.value.bank.variables.findIndex((item) =>
      matchesTarget(item, target),
    )
    const nextComp = { scope: variable.scope, api_key: nextApiKey, key }
    const hasCollision = draftProject.value.bank.variables.some(
      (item, idx) => idx !== existingIdx && matchesTarget(item, nextComp),
    )
    if (hasCollision) return null

    const cloned = cloneValue(variable)
    cloned.key = key
    cloned.name = cloned.name.trim() || key
    cloned.api_key = nextApiKey
    if (cloned.is_secret) {
      cloned.value = null
    }

    mutateDraftProject((project) => {
      if (existingIdx >= 0) {
        project.bank.variables.splice(existingIdx, 1, cloned)
      } else {
        project.bank.variables.push(cloned)
      }
    })
    return cloned
  }

  function deleteBankVariable(
    scope: BankVariableScope,
    apiKey: string | null,
    key: string,
  ): boolean {
    if (!draftProject.value) return false
    const idx = draftProject.value.bank.variables.findIndex(
      (item) =>
        item.scope === scope &&
        (item.api_key ?? null) === (apiKey ?? null) &&
        item.key === key,
    )
    if (idx < 0) return false
    mutateDraftProject((project) => {
      project.bank.variables.splice(idx, 1)
    })
    return true
  }

  function upsertBankOperation(
    op: BankOperationSpec,
    originalKey?: string,
  ): BankOperationSpec | null {
    if (!draftProject.value) return null
    const key = op.key.trim()
    if (!isValidEntityKey(key)) return null
    const targetKey = originalKey?.trim() || key
    const existingIdx = draftProject.value.bank.operations.findIndex(
      (item) => item.key === targetKey,
    )
    const hasCollision = draftProject.value.bank.operations.some(
      (item, idx) => idx !== existingIdx && item.key === key,
    )
    if (hasCollision) return null

    const cloned = cloneValue(op)
    cloned.key = key
    cloned.name = cloned.name.trim() || key

    mutateDraftProject((project) => {
      if (existingIdx >= 0) {
        project.bank.operations.splice(existingIdx, 1, cloned)
      } else {
        project.bank.operations.push(cloned)
      }
    })
    return cloned
  }

  function deleteBankOperation(key: string): boolean {
    if (!draftProject.value) return false
    const idx = draftProject.value.bank.operations.findIndex((item) => item.key === key)
    if (idx < 0) return false
    mutateDraftProject((project) => {
      project.bank.operations.splice(idx, 1)
    })
    return true
  }

  function upsertScenario(
    scenario: ScenarioSpec,
    originalId?: string,
  ): ScenarioSpec | null {
    if (!draftProject.value) return null
    const id = scenario.id.trim()
    if (!isValidEntityKey(id)) return null
    const targetId = originalId?.trim() || id
    const existingIdx = draftProject.value.scenarios.findIndex((item) => item.id === targetId)
    const hasCollision = draftProject.value.scenarios.some(
      (item, idx) => idx !== existingIdx && item.id === id,
    )
    if (hasCollision) return null

    const cloned = cloneValue(scenario)
    cloned.id = id
    cloned.name = cloned.name.trim() || id

    mutateDraftProject((project) => {
      if (existingIdx >= 0) {
        project.scenarios.splice(existingIdx, 1, cloned)
      } else {
        project.scenarios.push(cloned)
      }
    })
    return cloned
  }

  function deleteScenario(id: string): boolean {
    if (!draftProject.value) return false
    const idx = draftProject.value.scenarios.findIndex((item) => item.id === id)
    if (idx < 0) return false
    mutateDraftProject((project) => {
      project.scenarios.splice(idx, 1)
    })
    return true
  }

  function duplicateScenario(id: string): ScenarioSpec | null {
    if (!draftProject.value) return null
    const source = draftProject.value.scenarios.find((item) => item.id === id)
    if (!source) return null
    const copy = duplicateScenarioSpec(
      source,
      draftProject.value.scenarios.map((s) => s.id),
    )
    mutateDraftProject((project) => {
      project.scenarios.push(copy)
    })
    return copy
  }

  function upsertLoadPlan(
    plan: LoadPlanSpec,
    originalId?: string,
  ): LoadPlanSpec | null {
    if (!draftProject.value) return null
    const id = plan.id.trim()
    if (!isValidEntityKey(id)) return null
    const targetId = originalId?.trim() || id
    const existingIdx = draftProject.value.load_plans.findIndex((item) => item.id === targetId)
    const hasCollision = draftProject.value.load_plans.some(
      (item, idx) => idx !== existingIdx && item.id === id,
    )
    if (hasCollision) return null

    const cloned = cloneValue(plan)
    cloned.id = id
    cloned.name = cloned.name.trim() || id

    mutateDraftProject((project) => {
      if (existingIdx >= 0) {
        project.load_plans.splice(existingIdx, 1, cloned)
      } else {
        project.load_plans.push(cloned)
      }
    })
    return cloned
  }

  function deleteLoadPlan(id: string): boolean {
    if (!draftProject.value) return false
    const idx = draftProject.value.load_plans.findIndex((item) => item.id === id)
    if (idx < 0) return false
    mutateDraftProject((project) => {
      project.load_plans.splice(idx, 1)
    })
    return true
  }

  function duplicateLoadPlan(id: string): LoadPlanSpec | null {
    if (!draftProject.value) return null
    const source = draftProject.value.load_plans.find((item) => item.id === id)
    if (!source) return null
    const copy = duplicateLoadPlanSpec(
      source,
      draftProject.value.load_plans.map((p) => p.id),
    )
    mutateDraftProject((project) => {
      project.load_plans.push(copy)
    })
    return copy
  }

  function upsertAssetManifestEntry(entry: AssetManifestEntry): AssetManifestEntry | null {
    if (!draftProject.value) return null
    const assetKey = entry.asset_key.trim()
    if (!isValidEntityKey(assetKey)) return null
    const cloned = cloneValue(entry)
    cloned.asset_key = assetKey
    const existingIdx = draftProject.value.assets_manifest.findIndex(
      (item) => item.asset_key === assetKey,
    )
    mutateDraftProject((project) => {
      if (existingIdx >= 0) {
        project.assets_manifest.splice(existingIdx, 1, cloned)
      } else {
        project.assets_manifest.push(cloned)
      }
    })
    return cloned
  }

  function deleteAssetManifestEntry(assetKey: string): boolean {
    if (!draftProject.value) return false
    const idx = draftProject.value.assets_manifest.findIndex((item) => item.asset_key === assetKey)
    if (idx < 0) return false
    mutateDraftProject((project) => {
      project.assets_manifest.splice(idx, 1)
    })
    return true
  }

  function mergeImportedProject(report: ImportReport): MergeImportOutcome {
    const outcome: MergeImportOutcome = {
      addedApis: 0,
      updatedApis: 0,
      addedDirectories: 0,
      addedEnvironments: 0,
      addedDataSources: 0,
      addedBankVariables: 0,
      addedBankOperations: 0,
    }
    if (!draftProject.value) return outcome

    mutateDraftProject((project) => {
      // Normalize existing directories first before deduplicating imported entries.
      const normalizedExistingDirs: string[] = []
      const existingDirSet = new Set<string>()
      for (const rawDir of project.directories) {
        const dir = normalizeDirectoryPath(rawDir)
        if (dir && !existingDirSet.has(dir)) {
          existingDirSet.add(dir)
          normalizedExistingDirs.push(dir)
        }
      }
      project.directories = normalizedExistingDirs

      for (const rawDir of report.project.directories) {
        const dir = normalizeDirectoryPath(rawDir)
        if (dir && !existingDirSet.has(dir)) {
          existingDirSet.add(dir)
          project.directories.push(dir)
          outcome.addedDirectories += 1
        }
      }

      let hasDefaultEnv = project.environments.some((env) => env.is_default)
      for (const importedEnv of report.project.environments) {
        const exists = project.environments.some((env) => env.slug === importedEnv.slug)
        if (!exists) {
          const clonedEnv = cloneValue(importedEnv)
          if (hasDefaultEnv) {
            clonedEnv.is_default = false
          } else if (clonedEnv.is_default) {
            hasDefaultEnv = true
          }
          project.environments.push(clonedEnv)
          outcome.addedEnvironments += 1
        }
      }

      for (const importedApi of report.project.apis) {
        const cloned = cloneValue(importedApi)
        cloned.method = cloned.method.trim().toUpperCase() || defaultMethodForProtocol(cloned.protocol)
        cloned.directory_path = normalizeDirectoryPath(cloned.directory_path)
        const key = computeApiKey(cloned)
        const idx = project.apis.findIndex((existing) => computeApiKey(existing) === key)
        if (idx >= 0) {
          const existing = project.apis[idx]
          const preservedExamples = cloneValue(existing.examples)
          const existingNames = new Set(preservedExamples.map((ex) => ex.name))
          let hasDefaultExample = preservedExamples.some((ex) => ex.is_default)
          for (const importedStub of cloned.examples) {
            if (!existingNames.has(importedStub.name)) {
              const stubCopy = cloneValue(importedStub)
              if (hasDefaultExample) {
                stubCopy.is_default = false
              } else if (stubCopy.is_default) {
                hasDefaultExample = true
              }
              preservedExamples.push(stubCopy)
              existingNames.add(stubCopy.name)
            }
          }

          const mergedDir = existing.directory_path
            ? normalizeDirectoryPath(existing.directory_path)
            : cloned.directory_path
          if (mergedDir && !existingDirSet.has(mergedDir)) {
            existingDirSet.add(mergedDir)
            project.directories.push(mergedDir)
            outcome.addedDirectories += 1
          }

          const mergedApi: ApiSpec = {
            ...cloned,
            directory_path: mergedDir,
            name: cloned.name.trim() ? cloned.name : existing.name,
            description: cloned.description.trim() ? cloned.description : existing.description,
            pre_steps:
              existing.pre_steps.length > 0 ? cloneValue(existing.pre_steps) : cloned.pre_steps,
            post_steps:
              existing.post_steps.length > 0 ? cloneValue(existing.post_steps) : cloned.post_steps,
            assertions:
              existing.assertions.length > 0 ? cloneValue(existing.assertions) : cloned.assertions,
            grpc: cloned.grpc ?? cloneValue(existing.grpc ?? null),
            examples: preservedExamples,
          }
          project.apis.splice(idx, 1, mergedApi)
          outcome.updatedApis += 1
        } else {
          if (cloned.directory_path && !existingDirSet.has(cloned.directory_path)) {
            existingDirSet.add(cloned.directory_path)
            project.directories.push(cloned.directory_path)
            outcome.addedDirectories += 1
          }
          project.apis.push(cloned)
          outcome.addedApis += 1
        }
      }

      // Incrementally merge Data Bank assets without duplicating existing entries.
      const existingDsKeys = new Set(project.bank.datasources.map((ds) => ds.key))
      for (const ds of report.project.bank.datasources) {
        if (!existingDsKeys.has(ds.key)) {
          existingDsKeys.add(ds.key)
          project.bank.datasources.push(cloneValue(ds))
          outcome.addedDataSources += 1
        }
      }

      const bankVarKey = (v: { scope: string; api_key: string | null; key: string }): string =>
        `${v.scope}\0${v.api_key ?? ''}\0${v.key}`
      const existingVarKeys = new Set(project.bank.variables.map(bankVarKey))
      for (const variable of report.project.bank.variables) {
        const composite = bankVarKey(variable)
        if (!existingVarKeys.has(composite)) {
          existingVarKeys.add(composite)
          project.bank.variables.push(cloneValue(variable))
          outcome.addedBankVariables += 1
        }
      }

      const existingOpKeys = new Set(project.bank.operations.map((op) => op.key))
      for (const op of report.project.bank.operations) {
        if (!existingOpKeys.has(op.key)) {
          existingOpKeys.add(op.key)
          project.bank.operations.push(cloneValue(op))
          outcome.addedBankOperations += 1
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
    const savingWorkspaceId = activeWorkspaceId.value
    const savingEditSeq = draftEditSeq
    const opSeqAtStart = workspaceOpSeq
    beginSave()
    lastError.value = null
    try {
      const saved = await client.workspaceSave(
        savingWorkspaceId,
        cloneValue(draftProject.value),
      )
      const summary = workspaces.value.find((w) => w.record.id === saved.record.id)
      if (summary) {
        summary.record = cloneValue(saved.record)
        summary.parse_error_count = saved.parse_errors.length
      }
      if (activeWorkspaceId.value === savingWorkspaceId && opSeqAtStart === workspaceOpSeq) {
        snapshot.value = cloneValue(saved)
        persistedRevision.value += 1
        if (draftEditSeq === savingEditSeq) {
          draftProject.value = cloneValue(saved.project)
          isDirty.value = false
          externalChangeConflict.value = null
        }

        const currentActiveSlug = saved.record.active_env_slug
        if (
          currentActiveSlug &&
          !saved.project.environments.some((env) => env.slug === currentActiveSlug)
        ) {
          const reconciledTarget =
            pendingActiveEnvTarget &&
            saved.project.environments.some((env) => env.slug === pendingActiveEnvTarget)
              ? pendingActiveEnvTarget
              : null
          const reconciledRecord = await setActiveEnv(reconciledTarget)
          if (reconciledRecord) {
            saved.record = cloneValue(reconciledRecord)
          }
        }
        pendingActiveEnvTarget = undefined
      }
      return saved
    } catch (err: unknown) {
      // Preserve draftProject and isDirty intact on save failures (including secret_plaintext_forbidden).
      if (activeWorkspaceId.value === savingWorkspaceId && opSeqAtStart === workspaceOpSeq) {
        lastError.value = parseHostError(err)
      }
      return null
    } finally {
      endSave()
    }
  }

  async function startMock(
    workspaceId?: string,
    portOverride?: number | null,
  ): Promise<MockServerStatus | null> {
    const targetId = workspaceId ?? activeWorkspaceId.value
    if (!targetId) return null
    lastError.value = null
    try {
      const status = await client.mockStart(targetId, portOverride ?? null)
      if (portConflict.value?.workspaceId === targetId) {
        portConflict.value = null
      }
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
      } else if (portConflict.value?.workspaceId === targetId) {
        portConflict.value = null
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
        snapshot.value = {
          ...snapshot.value,
          record: cloneValue(record),
        }
      }
      const summary = workspaces.value.find((w) => w.record.id === record.id)
      if (summary) {
        summary.record = cloneValue(record)
      }
      pendingActiveEnvTarget = undefined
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
        snapshot.value = {
          ...snapshot.value,
          record: cloneValue(record),
        }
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

    const paths = notif.changed_relative_paths ?? []
    const touchesRequests = paths.length === 0 || paths.some((p) => p.startsWith('requests/'))
    const touchesProject = paths.length === 0 || paths.some((p) => !p.startsWith('requests/'))

    if ((touchesProject && isDirty.value) || (touchesRequests && requestsDirty.value)) {
      // Never silently overwrite unsaved local draft edits in the affected domain.
      externalChangeConflict.value = cloneValue(notif)
      return
    }

    const opSeqAtStart = workspaceOpSeq
    try {
      const fresh = await client.workspaceGetSnapshot(notif.workspace_id)
      if (opSeqAtStart !== workspaceOpSeq || activeWorkspaceId.value !== notif.workspace_id) {
        return
      }
      if ((touchesProject && isDirty.value) || (touchesRequests && requestsDirty.value)) {
        // User edited draft while snapshot fetch was in flight; never clobber draft.
        externalChangeConflict.value = cloneValue(notif)
        return
      }
      if (touchesRequests && !touchesProject) {
        applyRequestsSnapshot(fresh)
      } else if (touchesProject && !touchesRequests && requestsDirty.value) {
        const currentRequests = snapshot.value?.requests ?? []
        const currentRequestDirs = snapshot.value?.request_directories ?? []
        snapshot.value = {
          ...cloneValue(fresh),
          requests: cloneValue(currentRequests),
          request_directories: cloneValue(currentRequestDirs),
        }
        draftProject.value = cloneValue(fresh.project)
        isDirty.value = false
        externalChangeConflict.value = null
        pendingActiveEnvTarget = undefined
        snapshotRevision.value += 1
        persistedRevision.value += 1
      } else {
        applySnapshot(fresh)
      }
      await refreshWorkspaces()
    } catch (err: unknown) {
      if (opSeqAtStart === workspaceOpSeq && activeWorkspaceId.value === notif.workspace_id) {
        lastError.value = parseHostError(err)
      }
    }
  }

  async function acceptExternalReload(): Promise<WorkspaceSnapshot | null> {
    const targetId = activeWorkspaceId.value
    if (!targetId) {
      externalChangeConflict.value = null
      return null
    }
    const opSeq = ++workspaceOpSeq
    beginLoad()
    lastError.value = null
    try {
      const fresh = await client.workspaceGetSnapshot(targetId)
      if (opSeq !== workspaceOpSeq || activeWorkspaceId.value !== targetId) {
        return null
      }
      applySnapshot(fresh)
      await refreshWorkspaces()
      return fresh
    } catch (err: unknown) {
      if (opSeq === workspaceOpSeq) {
        lastError.value = parseHostError(err)
      }
      return null
    } finally {
      endLoad()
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
    snapshotRevision,
    persistedRevision,
    draftProject,
    isDirty,
    apisDirty: isDirty,
    requestsDirty,
    hasUnsavedChanges,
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
    activeBank,
    activeScenarios,
    activeLoadPlans,
    activeCsvAssets,
    activeEnvSlug,
    parseErrors,
    activeMockStatus,
    effectivePort,
    activeBaseUrl,
    setClient,
    clearError,
    dismissPortConflict,
    refreshWorkspaces,
    openWorkspace,
    createWorkspace,
    selectWorkspace,
    closeWorkspace,
    removeWorkspace,
    applyCommittedSnapshot,
    setRequestsDirty,
    applyRequestsSnapshot,
    mutateDraftProject,
    upsertApi,
    deleteApi,
    duplicateApi,
    addDirectory,
    deleteDirectory,
    upsertEnvironment,
    deleteEnvironment,
    setDefaultEnvironment,
    upsertDatasource,
    deleteDatasource,
    upsertBankVariable,
    deleteBankVariable,
    upsertBankOperation,
    deleteBankOperation,
    upsertScenario,
    deleteScenario,
    duplicateScenario,
    upsertLoadPlan,
    deleteLoadPlan,
    duplicateLoadPlan,
    upsertAssetManifestEntry,
    deleteAssetManifestEntry,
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

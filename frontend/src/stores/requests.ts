import { computed, ref, shallowRef, watch } from 'vue'
import { defineStore } from 'pinia'
import { hostClient, type HostClient } from '../services/hostClient.ts'
import type {
  ApiSpec,
  DesktopHostError,
  ProtocolKind,
  SavedRequestSpec,
  WorkspaceSnapshot,
} from '../types/host.ts'
import { cloneValue, defaultMethodForProtocol } from '../utils/apiDraft.ts'
import { createDefaultAuthSpec, createDefaultSettingsSpec } from '../utils/httpDebugHelpers.ts'
import { parseHostError } from '../utils/hostError.ts'
import { useWorkspaceStore } from './workspace.ts'

let requestIdSeq = 1

function normalizeDirectoryPath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/+/g, '/')
}

function generateRequestId(): string {
  const uuid = globalThis.crypto?.randomUUID?.()
  if (uuid) {
    return `req-${uuid}`
  }
  return `req-${Date.now().toString(36)}-${requestIdSeq++}`
}

function buildLocalMockRequestUrl(api: ApiSpec, baseUrl: string): string {
  const rawPath = api.path.trim()
  const normalizedBase = baseUrl.trim().replace(/\/+$/, '')

  if (api.protocol === 'grpc') {
    return normalizedBase || 'http://127.0.0.1:9000'
  }
  if (
    rawPath.startsWith('http://') ||
    rawPath.startsWith('https://') ||
    rawPath.startsWith('ws://') ||
    rawPath.startsWith('wss://') ||
    rawPath.startsWith('${')
  ) {
    return rawPath
  }
  if (!normalizedBase) {
    return rawPath
  }
  const effectiveBase =
    api.protocol === 'websocket'
      ? normalizedBase.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://')
      : normalizedBase
  const joinedPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
  return `${effectiveBase}${joinedPath}`
}

function parseGrpcPath(path: string): { service: string; method: string } {
  const cleaned = path.trim().replace(/^\/+/, '')
  const slashIdx = cleaned.indexOf('/')
  if (slashIdx > 0 && slashIdx < cleaned.length - 1) {
    return {
      service: cleaned.slice(0, slashIdx),
      method: cleaned.slice(slashIdx + 1),
    }
  }
  return { service: '', method: '' }
}

export const useRequestsStore = defineStore('requests', () => {
  const workspace = useWorkspaceStore()

  let client: HostClient = hostClient
  let requestEditSeq = 0
  let lastSyncedWorkspaceId: string | null = null

  const draftRequests = shallowRef<SavedRequestSpec[]>([])
  const draftDirectories = ref<string[]>([])
  const isDirty = ref<boolean>(false)
  const saving = ref<boolean>(false)
  const lastError = ref<DesktopHostError | null>(null)
  const requestsRevision = ref<number>(0)

  const activeRequests = computed<SavedRequestSpec[]>(() => [...draftRequests.value])
  const activeDirectories = computed<string[]>(() => [...draftDirectories.value])

  function markDirty(dirty: boolean): void {
    isDirty.value = dirty
    workspace.setRequestsDirty(dirty)
  }

  function bumpEditSeq(): void {
    requestEditSeq += 1
    markDirty(true)
    requestsRevision.value += 1
  }

  function setClient(customClient: HostClient): void {
    client = customClient
  }

  function clearError(): void {
    lastError.value = null
  }

  function resetForWorkspace(): void {
    requestEditSeq += 1
    lastSyncedWorkspaceId = null
    draftRequests.value = []
    draftDirectories.value = []
    markDirty(false)
    saving.value = false
    lastError.value = null
    requestsRevision.value += 1
  }

  function syncFromSnapshot(snap: WorkspaceSnapshot | null, force = false): void {
    if (!snap) {
      resetForWorkspace()
      return
    }
    const wsChanged = snap.record.id !== lastSyncedWorkspaceId
    if (!wsChanged && !force && isDirty.value) {
      return
    }
    lastSyncedWorkspaceId = snap.record.id
    draftRequests.value = cloneValue(snap.requests ?? [])
    draftDirectories.value = cloneValue(snap.request_directories ?? [])
    markDirty(false)
    lastError.value = null
    requestsRevision.value += 1
  }

  watch(
    () => [workspace.activeWorkspaceId, workspace.snapshotRevision] as const,
    ([wsId]) => {
      if (!wsId) {
        resetForWorkspace()
        return
      }
      const force = wsId !== lastSyncedWorkspaceId || !workspace.requestsDirty
      syncFromSnapshot(workspace.snapshot, force)
    },
    { immediate: true },
  )

  function createDefaultSavedRequest(
    protocol: ProtocolKind = 'http',
    directoryPath = '',
  ): SavedRequestSpec {
    const normalizedDir = normalizeDirectoryPath(directoryPath)
    const method = defaultMethodForProtocol(protocol)
    const base: SavedRequestSpec = {
      id: generateRequestId(),
      name:
        protocol === 'graphql'
          ? 'New GraphQL Request'
          : protocol === 'sse'
            ? 'New SSE Request'
            : protocol === 'websocket'
              ? 'New WebSocket Request'
              : protocol === 'grpc'
                ? 'New gRPC Request'
                : 'New HTTP Request',
      directory_path: normalizedDir,
      sort_order: draftRequests.value.length,
      protocol,
      method,
      url:
        protocol === 'websocket'
          ? 'ws://127.0.0.1:9000/ws/channel'
          : protocol === 'grpc'
            ? 'http://127.0.0.1:9000'
            : protocol === 'graphql'
              ? 'http://127.0.0.1:9000/graphql'
              : 'http://127.0.0.1:9000/api/new-request',
      params: [],
      path_params: [],
      headers:
        protocol === 'graphql'
          ? [{ key: 'Content-Type', value: 'application/json', enabled: true, description: '' }]
          : [],
      disabled_auto_headers: [],
      body_mode: protocol === 'http' ? 'none' : 'json',
      body_text: '',
      multipart_fields: [],
      binary_file_path: '',
      auth: createDefaultAuthSpec(),
      graphql_query: 'query {\n  \n}',
      graphql_variables: '{}',
      graphql_operation_name: '',
      grpc_service: protocol === 'grpc' ? 'demo.Service' : '',
      grpc_method: protocol === 'grpc' ? 'UnaryCall' : '',
      grpc_call_type: 'unary',
      grpc_message_json: '{}',
      grpc_metadata: [],
      ws_send_text: '',
      ws_frame_type: 'text',
      assertions: [],
      extract_rules: [],
      settings: createDefaultSettingsSpec(),
      description: '',
    }
    return base
  }

  function upsertRequest(req: SavedRequestSpec): SavedRequestSpec | null {
    const trimmedId = req.id.trim()
    if (!trimmedId) return null

    const cloned = cloneValue(req)
    cloned.id = trimmedId
    cloned.directory_path = normalizeDirectoryPath(cloned.directory_path)

    const nextDirs = [...draftDirectories.value]
    if (cloned.directory_path && !nextDirs.includes(cloned.directory_path)) {
      nextDirs.push(cloned.directory_path)
      nextDirs.sort()
      draftDirectories.value = nextDirs
    }

    const nextList = [...draftRequests.value]
    const existingIdx = nextList.findIndex((item) => item.id === trimmedId)
    if (existingIdx >= 0) {
      nextList.splice(existingIdx, 1, cloned)
    } else {
      nextList.push(cloned)
    }
    draftRequests.value = nextList
    bumpEditSeq()
    return cloned
  }

  function deleteRequest(id: string): boolean {
    const idx = draftRequests.value.findIndex((item) => item.id === id)
    if (idx < 0) return false
    const nextList = [...draftRequests.value]
    nextList.splice(idx, 1)
    draftRequests.value = nextList
    bumpEditSeq()
    return true
  }

  function duplicateRequest(id: string): SavedRequestSpec | null {
    const source = draftRequests.value.find((item) => item.id === id)
    if (!source) return null
    const copy = cloneValue(source)
    copy.id = generateRequestId()
    copy.name = source.name.trim() ? `${source.name.trim()} (Copy)` : 'Request (Copy)'
    copy.sort_order = draftRequests.value.length
    draftRequests.value = [...draftRequests.value, copy]
    bumpEditSeq()
    return copy
  }

  function addDirectory(dirPath: string): boolean {
    const normalized = normalizeDirectoryPath(dirPath)
    if (!normalized) return false
    if (draftDirectories.value.includes(normalized)) return false
    draftDirectories.value = [...draftDirectories.value, normalized].sort()
    bumpEditSeq()
    return true
  }

  function renameDirectory(oldDirPath: string, newDirPath: string): boolean {
    const oldNorm = normalizeDirectoryPath(oldDirPath)
    const newNorm = normalizeDirectoryPath(newDirPath)
    if (!oldNorm || !newNorm || oldNorm === newNorm) return false

    const matchesDir = (value: string): boolean =>
      value === oldNorm || value.startsWith(`${oldNorm}/`)
    const rewriteDir = (value: string): string =>
      value === oldNorm ? newNorm : `${newNorm}${value.slice(oldNorm.length)}`

    const hadDir = draftDirectories.value.some(matchesDir)
    const hadReq = draftRequests.value.some((req) => matchesDir(req.directory_path))
    if (!hadDir && !hadReq) return false

    const nextDirs = new Set<string>()
    for (const dir of draftDirectories.value) {
      nextDirs.add(matchesDir(dir) ? rewriteDir(dir) : dir)
    }
    nextDirs.add(newNorm)
    draftDirectories.value = Array.from(nextDirs).sort()

    draftRequests.value = draftRequests.value.map((req) =>
      matchesDir(req.directory_path)
        ? { ...cloneValue(req), directory_path: rewriteDir(req.directory_path) }
        : req,
    )
    bumpEditSeq()
    return true
  }

  function deleteDirectory(dirPath: string): boolean {
    const normalized = normalizeDirectoryPath(dirPath)
    if (!normalized) return false

    const matchesDir = (value: string): boolean =>
      value === normalized || value.startsWith(`${normalized}/`)

    const hadDir = draftDirectories.value.some(matchesDir)
    const hadReq = draftRequests.value.some((req) => matchesDir(req.directory_path))
    if (!hadDir && !hadReq) return false

    draftDirectories.value = draftDirectories.value.filter((d) => !matchesDir(d))
    draftRequests.value = draftRequests.value.map((req) =>
      matchesDir(req.directory_path) ? { ...cloneValue(req), directory_path: '' } : req,
    )
    bumpEditSeq()
    return true
  }

  function copyFromMockApis(apis: ApiSpec[], baseUrl: string): SavedRequestSpec[] {
    if (apis.length === 0) return []

    const existingSignatures = new Set(
      draftRequests.value.map(
        (req) => `${req.protocol}:${req.method.trim().toUpperCase()}:${req.url.trim()}`,
      ),
    )
    const nextDirs = new Set(draftDirectories.value)
    const created: SavedRequestSpec[] = []

    for (const api of apis) {
      const method = (api.method || defaultMethodForProtocol(api.protocol)).toUpperCase()
      const url = buildLocalMockRequestUrl(api, baseUrl)
      const signature = `${api.protocol}:${method}:${url.trim()}`
      if (existingSignatures.has(signature)) {
        continue
      }
      existingSignatures.add(signature)

      const dir = normalizeDirectoryPath(api.directory_path)
      if (dir) {
        nextDirs.add(dir)
      }
      const grpcSegs = api.protocol === 'grpc' ? parseGrpcPath(api.path) : { service: '', method: '' }

      const req: SavedRequestSpec = {
        id: generateRequestId(),
        name: api.name.trim() || `${method} ${api.path}`,
        directory_path: dir,
        sort_order: draftRequests.value.length + created.length,
        protocol: api.protocol,
        method,
        url,
        params: [],
        headers:
          api.protocol === 'graphql' ||
          (api.protocol === 'http' && (method === 'POST' || method === 'PUT' || method === 'PATCH'))
            ? [{ key: 'Content-Type', value: 'application/json', enabled: true, description: '' }]
            : [],
        body_mode:
          api.protocol === 'http' && (method === 'POST' || method === 'PUT' || method === 'PATCH')
            ? 'json'
            : api.protocol === 'http'
              ? 'none'
              : 'json',
        body_text: '',
        graphql_query: 'query {\n  \n}',
        graphql_variables: '{}',
        graphql_operation_name: '',
        grpc_service: api.grpc?.service || grpcSegs.service,
        grpc_method: api.grpc?.method_name || grpcSegs.method,
        grpc_call_type: api.grpc?.call_type ?? 'unary',
        grpc_message_json: '{}',
        grpc_metadata: [],
        ws_send_text: '',
        ws_frame_type: 'text',
        assertions: cloneValue(api.assertions ?? []),
        description: api.description ?? '',
      }
      created.push(req)
    }

    if (created.length > 0) {
      draftDirectories.value = Array.from(nextDirs).sort()
      draftRequests.value = [...draftRequests.value, ...created]
      bumpEditSeq()
    }
    return created
  }

  async function saveRequests(): Promise<WorkspaceSnapshot | null> {
    const wsId = workspace.activeWorkspaceId
    if (!wsId) return null

    const savingEditSeq = requestEditSeq
    saving.value = true
    lastError.value = null
    try {
      const saved = await client.workspaceSaveRequests(
        wsId,
        cloneValue(draftRequests.value),
        [...draftDirectories.value],
      )
      if (workspace.activeWorkspaceId === wsId) {
        workspace.applyRequestsSnapshot(saved)
        if (requestEditSeq === savingEditSeq) {
          draftRequests.value = cloneValue(saved.requests ?? [])
          draftDirectories.value = cloneValue(saved.request_directories ?? [])
          markDirty(false)
          requestsRevision.value += 1
        }
      }
      return saved
    } catch (err: unknown) {
      // Keep draftRequests and isDirty intact on save failures (including secret-leak blocks).
      if (workspace.activeWorkspaceId === wsId) {
        lastError.value = parseHostError(err)
      }
      return null
    } finally {
      saving.value = false
    }
  }

  return {
    draftRequests,
    draftDirectories,
    activeRequests,
    activeDirectories,
    isDirty,
    saving,
    lastError,
    requestsRevision,
    setClient,
    clearError,
    resetForWorkspace,
    syncFromSnapshot,
    createDefaultSavedRequest,
    upsertRequest,
    deleteRequest,
    duplicateRequest,
    addDirectory,
    renameDirectory,
    deleteDirectory,
    copyFromMockApis,
    saveRequests,
  }
})

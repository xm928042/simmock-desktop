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
import {
  computeDirectoryMove,
  computeRequestMove,
  generateUniqueDirectoryPath,
  isSameOrDescendantDir,
  leafDirectoryName,
  normalizeDirectoryPath,
  parentDirectoryPath,
  type DirectoryMoveAnchor,
  type MoveDirectoryResult,
  type RequestMoveAnchor,
} from '../utils/requestTree.ts'
import { useWorkspaceStore } from './workspace.ts'

export interface RequestTreeSnapshot {
  requests: SavedRequestSpec[]
  directories: string[]
  dirtyContentRequestIds: string[]
  treeRenamedNames: Array<[string, string]>
}

let requestIdSeq = 1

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
  const dirtyContentRequestIds = new Set<string>()
  const treeRenamedNames = new Map<string, string>()
  let treeSavePromise: Promise<boolean> | null = null
  let treeSavePending = false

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

  function captureTreeSnapshot(): RequestTreeSnapshot {
    return {
      requests: cloneValue(draftRequests.value),
      directories: [...draftDirectories.value],
      dirtyContentRequestIds: Array.from(dirtyContentRequestIds),
      treeRenamedNames: Array.from(treeRenamedNames.entries()),
    }
  }

  function restoreTreeSnapshot(snap: RequestTreeSnapshot): void {
    draftRequests.value = cloneValue(snap.requests)
    draftDirectories.value = [...snap.directories]
    dirtyContentRequestIds.clear()
    for (const id of snap.dirtyContentRequestIds) {
      dirtyContentRequestIds.add(id)
    }
    treeRenamedNames.clear()
    for (const [id, name] of snap.treeRenamedNames) {
      treeRenamedNames.set(id, name)
    }
    bumpEditSeq()
  }

  function clearContentDirty(requestId: string): void {
    dirtyContentRequestIds.delete(requestId)
  }

  function resetForWorkspace(): void {
    requestEditSeq += 1
    lastSyncedWorkspaceId = null
    dirtyContentRequestIds.clear()
    treeRenamedNames.clear()
    treeSavePending = false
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
    dirtyContentRequestIds.clear()
    treeRenamedNames.clear()
    treeSavePending = false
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

  function upsertRequest(
    req: SavedRequestSpec,
    options?: { markContentDirty?: boolean },
  ): SavedRequestSpec | null {
    const trimmedId = req.id.trim()
    if (!trimmedId) return null

    const cloned = cloneValue(req)
    cloned.id = trimmedId
    cloned.directory_path = normalizeDirectoryPath(cloned.directory_path)

    const nextDirs = [...draftDirectories.value]
    if (cloned.directory_path && !nextDirs.includes(cloned.directory_path)) {
      nextDirs.push(cloned.directory_path)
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
    if (options?.markContentDirty !== false) {
      dirtyContentRequestIds.add(trimmedId)
      treeRenamedNames.delete(trimmedId)
    }
    bumpEditSeq()
    return cloned
  }

  function renameRequest(requestId: string, nextName: string): SavedRequestSpec | null {
    const trimmed = nextName.trim()
    if (!trimmed) return null
    const idx = draftRequests.value.findIndex((item) => item.id === requestId)
    if (idx < 0) return null
    const current = draftRequests.value[idx]
    if (current.name === trimmed) return null

    const updated = { ...cloneValue(current), name: trimmed }
    const nextList = [...draftRequests.value]
    nextList.splice(idx, 1, updated)
    draftRequests.value = nextList
    treeRenamedNames.set(requestId, trimmed)
    bumpEditSeq()
    return updated
  }

  function deleteRequest(id: string): boolean {
    const idx = draftRequests.value.findIndex((item) => item.id === id)
    if (idx < 0) return false
    const nextList = [...draftRequests.value]
    nextList.splice(idx, 1)
    draftRequests.value = nextList
    dirtyContentRequestIds.delete(id)
    treeRenamedNames.delete(id)
    bumpEditSeq()
    return true
  }

  function duplicateRequest(id: string): SavedRequestSpec | null {
    const source = draftRequests.value.find((item) => item.id === id)
    if (!source) return null
    const sourceDir = normalizeDirectoryPath(source.directory_path)
    const copy = cloneValue(source)
    copy.id = generateRequestId()
    copy.name = source.name.trim() ? `${source.name.trim()} (Copy)` : 'Request (Copy)'
    copy.directory_path = sourceDir

    const siblings = draftRequests.value
      .filter((item) => normalizeDirectoryPath(item.directory_path) === sourceDir)
      .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name))
    const srcPos = siblings.findIndex((item) => item.id === id)
    const orderedSiblings = [...siblings]
    orderedSiblings.splice(srcPos >= 0 ? srcPos + 1 : orderedSiblings.length, 0, copy)
    const orderById = new Map<string, number>()
    orderedSiblings.forEach((item, idx) => {
      orderById.set(item.id, idx)
    })
    copy.sort_order = orderById.get(copy.id) ?? draftRequests.value.length

    draftRequests.value = [
      ...draftRequests.value.map((item) => {
        const nextOrder = orderById.get(item.id)
        if (nextOrder === undefined || item.sort_order === nextOrder) return item
        return { ...item, sort_order: nextOrder }
      }),
      copy,
    ]
    bumpEditSeq()
    return copy
  }

  function duplicateDirectory(
    sourceDirPath: string,
    copySuffix = 'Copy',
  ): { ok: boolean; newDirPath?: string; createdRequestIds: string[] } {
    const src = normalizeDirectoryPath(sourceDirPath)
    if (!src) {
      return { ok: false, createdRequestIds: [] }
    }

    const inSubtree = (dir: string): boolean => {
      const norm = normalizeDirectoryPath(dir)
      return Boolean(norm) && isSameOrDescendantDir(norm, src)
    }

    const hasDir = draftDirectories.value.some(inSubtree)
    const hasReq = draftRequests.value.some((req) => inSubtree(req.directory_path))
    if (!hasDir && !hasReq) {
      return { ok: false, createdRequestIds: [] }
    }

    const parent = parentDirectoryPath(src)
    const leaf = leafDirectoryName(src)
    const suffix = copySuffix.trim() || 'Copy'
    const newRootPath = generateUniqueDirectoryPath(
      draftDirectories.value,
      draftRequests.value,
      parent,
      `${leaf} ${suffix}`,
    )

    const rewriteDir = (dir: string): string => {
      const norm = normalizeDirectoryPath(dir)
      return norm === src ? newRootPath : `${newRootPath}${norm.slice(src.length)}`
    }

    const clonedDirs: string[] = []
    let lastSubtreeIdx = -1
    draftDirectories.value.forEach((dir, idx) => {
      if (inSubtree(dir)) {
        lastSubtreeIdx = idx
        clonedDirs.push(rewriteDir(dir))
      }
    })
    if (!clonedDirs.includes(newRootPath)) {
      clonedDirs.unshift(newRootPath)
    }

    const nextDirs = [...draftDirectories.value]
    const insertIdx = lastSubtreeIdx >= 0 ? lastSubtreeIdx + 1 : nextDirs.length
    nextDirs.splice(insertIdx, 0, ...clonedDirs)

    const sourceRequests = draftRequests.value
      .filter((req) => inSubtree(req.directory_path))
      .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name))

    const createdRequestIds: string[] = []
    const clonedRequests: SavedRequestSpec[] = sourceRequests.map((req) => {
      const copy = cloneValue(req)
      copy.id = generateRequestId()
      copy.directory_path = rewriteDir(req.directory_path)
      createdRequestIds.push(copy.id)
      return copy
    })

    draftDirectories.value = nextDirs
    if (clonedRequests.length > 0) {
      draftRequests.value = [...draftRequests.value, ...clonedRequests]
    }
    bumpEditSeq()
    return { ok: true, newDirPath: newRootPath, createdRequestIds }
  }

  function duplicateRootDirectory(
    rootLabel: string,
    copySuffix = 'Copy',
  ): { ok: boolean; newDirPath?: string; createdRequestIds: string[] } {
    const cleanRoot = normalizeDirectoryPath(rootLabel) || 'New Folder'
    const suffix = copySuffix.trim() || 'Copy'
    const newRootPath = generateUniqueDirectoryPath(
      draftDirectories.value,
      draftRequests.value,
      '',
      `${cleanRoot} ${suffix}`,
    )

    const rootReqs = draftRequests.value
      .filter((req) => normalizeDirectoryPath(req.directory_path) === '')
      .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name))

    const createdRequestIds: string[] = []
    const clonedRequests: SavedRequestSpec[] = rootReqs.map((req) => {
      const copy = cloneValue(req)
      copy.id = generateRequestId()
      copy.directory_path = newRootPath
      createdRequestIds.push(copy.id)
      return copy
    })

    draftDirectories.value = [...draftDirectories.value, newRootPath]
    if (clonedRequests.length > 0) {
      draftRequests.value = [...draftRequests.value, ...clonedRequests]
    }
    bumpEditSeq()
    return { ok: true, newDirPath: newRootPath, createdRequestIds }
  }

  function addDirectory(dirPath: string): boolean {
    const normalized = normalizeDirectoryPath(dirPath)
    if (!normalized) return false
    if (draftDirectories.value.includes(normalized)) return false
    draftDirectories.value = [...draftDirectories.value, normalized]
    bumpEditSeq()
    return true
  }

  function renameDirectory(oldDirPath: string, newDirPath: string): boolean {
    const oldNorm = normalizeDirectoryPath(oldDirPath)
    const newNorm = normalizeDirectoryPath(newDirPath)
    if (!oldNorm || !newNorm || oldNorm === newNorm) return false

    const matchesDir = (value: string): boolean => isSameOrDescendantDir(value, oldNorm)
    const rewriteDir = (value: string): string =>
      value === oldNorm ? newNorm : `${newNorm}${value.slice(oldNorm.length)}`

    const hadDir = draftDirectories.value.some(matchesDir)
    const hadReq = draftRequests.value.some((req) => matchesDir(req.directory_path))
    if (!hadDir && !hadReq) return false

    const dirCollision = draftDirectories.value.some(
      (dir) => !matchesDir(dir) && isSameOrDescendantDir(dir, newNorm),
    )
    const reqCollision = draftRequests.value.some((req) => {
      const reqDir = normalizeDirectoryPath(req.directory_path)
      return Boolean(reqDir) && !matchesDir(reqDir) && isSameOrDescendantDir(reqDir, newNorm)
    })
    if (dirCollision || reqCollision) return false

    const seen = new Set<string>()
    const nextDirs: string[] = []
    for (const dir of draftDirectories.value) {
      const rewritten = matchesDir(dir) ? rewriteDir(dir) : dir
      if (!seen.has(rewritten)) {
        seen.add(rewritten)
        nextDirs.push(rewritten)
      }
    }
    if (!seen.has(newNorm)) {
      const firstChildIdx = nextDirs.findIndex((dir) => isSameOrDescendantDir(dir, newNorm))
      if (firstChildIdx >= 0) {
        nextDirs.splice(firstChildIdx, 0, newNorm)
      } else {
        nextDirs.push(newNorm)
      }
    }
    draftDirectories.value = nextDirs

    draftRequests.value = draftRequests.value.map((req) =>
      matchesDir(req.directory_path)
        ? { ...cloneValue(req), directory_path: rewriteDir(req.directory_path) }
        : req,
    )
    bumpEditSeq()
    return true
  }

  function moveRequest(
    requestId: string,
    targetDirPath: string,
    anchor?: RequestMoveAnchor,
  ): boolean {
    const out = computeRequestMove(
      draftRequests.value,
      draftDirectories.value,
      requestId,
      targetDirPath,
      anchor,
    )
    if (!out.changed) return false
    draftRequests.value = out.requests
    draftDirectories.value = out.directories
    bumpEditSeq()
    return true
  }

  function moveDirectory(
    sourceDirPath: string,
    targetParentDirPath: string,
    anchor?: DirectoryMoveAnchor,
  ): MoveDirectoryResult {
    const out = computeDirectoryMove(
      draftDirectories.value,
      draftRequests.value,
      sourceDirPath,
      targetParentDirPath,
      anchor,
    )
    if (!out.result.ok || out.result.reason === 'noop') {
      return out.result
    }
    draftDirectories.value = out.directories
    draftRequests.value = out.requests
    bumpEditSeq()
    return out.result
  }

  function materializeRootDirectory(
    targetName: string,
    options?: { autoDeduplicate?: boolean },
  ): { ok: boolean; dirPath?: string; reason?: 'invalid' | 'conflict' } {
    const normalized = normalizeDirectoryPath(targetName)
    if (!normalized || normalized.includes('/')) {
      return { ok: false, reason: 'invalid' }
    }

    const hasCollision = (candidate: string): boolean => {
      const dirHit = draftDirectories.value.some((dir) => isSameOrDescendantDir(dir, candidate))
      const reqHit = draftRequests.value.some((req) => {
        const reqDir = normalizeDirectoryPath(req.directory_path)
        return Boolean(reqDir) && isSameOrDescendantDir(reqDir, candidate)
      })
      return dirHit || reqHit
    }

    let finalPath = normalized
    if (hasCollision(normalized)) {
      if (!options?.autoDeduplicate) {
        return { ok: false, reason: 'conflict' }
      }
      finalPath = generateUniqueDirectoryPath(
        draftDirectories.value,
        draftRequests.value,
        '',
        normalized,
      )
    }

    const nextDirs = draftDirectories.value.includes(finalPath)
      ? [...draftDirectories.value]
      : [...draftDirectories.value, finalPath]
    draftDirectories.value = nextDirs
    draftRequests.value = draftRequests.value.map((req) =>
      normalizeDirectoryPath(req.directory_path) === ''
        ? { ...cloneValue(req), directory_path: finalPath }
        : req,
    )
    bumpEditSeq()
    return { ok: true, dirPath: finalPath }
  }

  function moveRootDirectory(
    defaultName: string,
    targetParentDirPath: string,
    anchor?: DirectoryMoveAnchor,
  ): MoveDirectoryResult {
    const cleanName = normalizeDirectoryPath(defaultName)
    if (!cleanName || cleanName.includes('/')) {
      return { ok: false, reason: 'invalid' }
    }
    const destParent = normalizeDirectoryPath(targetParentDirPath)
    const newPath = destParent ? `${destParent}/${cleanName}` : cleanName

    const dirCollision = draftDirectories.value.some((dir) => isSameOrDescendantDir(dir, newPath))
    const reqCollision = draftRequests.value.some((req) => {
      const reqDir = normalizeDirectoryPath(req.directory_path)
      return Boolean(reqDir) && isSameOrDescendantDir(reqDir, newPath)
    })
    if (dirCollision || reqCollision) {
      return { ok: false, reason: 'conflict' }
    }

    const tempDirs = draftDirectories.value.includes(cleanName)
      ? [...draftDirectories.value]
      : [...draftDirectories.value, cleanName]
    const tempReqs = draftRequests.value.map((req) =>
      normalizeDirectoryPath(req.directory_path) === ''
        ? { ...cloneValue(req), directory_path: cleanName }
        : req,
    )

    const out = computeDirectoryMove(tempDirs, tempReqs, cleanName, destParent, anchor)
    if (!out.result.ok) {
      return out.result
    }
    draftDirectories.value = out.directories
    draftRequests.value = out.requests
    bumpEditSeq()
    return out.result
  }

  function deleteDirectoryWithRequests(dirPath: string): string[] {
    const normalized = normalizeDirectoryPath(dirPath)
    if (!normalized) return []

    const matchesDir = (value: string): boolean => {
      const norm = normalizeDirectoryPath(value)
      return Boolean(norm) && isSameOrDescendantDir(norm, normalized)
    }

    const removedIds: string[] = []
    const nextReqs: SavedRequestSpec[] = []
    for (const req of draftRequests.value) {
      if (matchesDir(req.directory_path)) {
        removedIds.push(req.id)
      } else {
        nextReqs.push(req)
      }
    }
    const nextDirs = draftDirectories.value.filter((d) => !matchesDir(d))
    const changed = nextDirs.length !== draftDirectories.value.length || removedIds.length > 0
    if (!changed) return []

    draftDirectories.value = nextDirs
    draftRequests.value = nextReqs
    for (const id of removedIds) {
      dirtyContentRequestIds.delete(id)
      treeRenamedNames.delete(id)
    }
    bumpEditSeq()
    return removedIds
  }

  function deleteRootRequests(): string[] {
    const removedIds: string[] = []
    const nextReqs: SavedRequestSpec[] = []
    for (const req of draftRequests.value) {
      if (normalizeDirectoryPath(req.directory_path) === '') {
        removedIds.push(req.id)
      } else {
        nextReqs.push(req)
      }
    }
    if (removedIds.length === 0) return []
    draftRequests.value = nextReqs
    for (const id of removedIds) {
      dirtyContentRequestIds.delete(id)
      treeRenamedNames.delete(id)
    }
    bumpEditSeq()
    return removedIds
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
      draftDirectories.value = Array.from(nextDirs)
      draftRequests.value = [...draftRequests.value, ...created]
      bumpEditSeq()
    }
    return created
  }

  async function runSingleTreePersist(): Promise<boolean> {
    const wsId = workspace.activeWorkspaceId
    if (!wsId) return false

    const savingEditSeq = requestEditSeq
    const renamedSnapshot = new Map(treeRenamedNames)
    const persistedById = new Map<string, SavedRequestSpec>()
    for (const item of workspace.snapshot?.requests ?? []) {
      persistedById.set(item.id, item)
    }

    const payloadRequests: SavedRequestSpec[] = []
    for (const draft of draftRequests.value) {
      if (dirtyContentRequestIds.has(draft.id)) {
        const persisted = persistedById.get(draft.id)
        if (!persisted) {
          // Brand-new unsaved content draft stays in memory so it never blocks tree auto-save.
          continue
        }
        payloadRequests.push({
          ...cloneValue(persisted),
          directory_path: draft.directory_path,
          sort_order: draft.sort_order,
          name: renamedSnapshot.get(draft.id) ?? persisted.name,
        })
      } else {
        payloadRequests.push(cloneValue(draft))
      }
    }

    const payloadDirs = [...draftDirectories.value]
    lastError.value = null
    try {
      const saved = await client.workspaceSaveRequests(wsId, payloadRequests, payloadDirs)
      if (workspace.activeWorkspaceId !== wsId) {
        return true
      }
      workspace.applyRequestsSnapshot(saved)
      for (const [id, name] of renamedSnapshot.entries()) {
        if (treeRenamedNames.get(id) === name) {
          treeRenamedNames.delete(id)
        }
      }
      if (requestEditSeq === savingEditSeq) {
        if (dirtyContentRequestIds.size === 0) {
          draftRequests.value = cloneValue(saved.requests ?? [])
          draftDirectories.value = cloneValue(saved.request_directories ?? [])
          markDirty(false)
          requestsRevision.value += 1
        } else {
          draftDirectories.value = cloneValue(saved.request_directories ?? [])
          markDirty(true)
        }
      }
      return true
    } catch (err: unknown) {
      if (workspace.activeWorkspaceId === wsId) {
        lastError.value = parseHostError(err)
      }
      return false
    }
  }

  function persistTreeStructure(): Promise<boolean> {
    if (treeSavePromise) {
      treeSavePending = true
      return treeSavePromise
    }

    treeSavePromise = (async () => {
      let ok = await runSingleTreePersist()
      while (treeSavePending) {
        treeSavePending = false
        const nextOk = await runSingleTreePersist()
        ok = nextOk
      }
      treeSavePromise = null
      return ok
    })()

    return treeSavePromise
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
          dirtyContentRequestIds.clear()
          treeRenamedNames.clear()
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
    renameRequest,
    deleteRequest,
    duplicateRequest,
    addDirectory,
    renameDirectory,
    duplicateDirectory,
    duplicateRootDirectory,
    moveRequest,
    moveDirectory,
    materializeRootDirectory,
    moveRootDirectory,
    deleteDirectory,
    deleteDirectoryWithRequests,
    deleteRootRequests,
    copyFromMockApis,
    captureTreeSnapshot,
    restoreTreeSnapshot,
    clearContentDirty,
    persistTreeStructure,
    saveRequests,
  }
})

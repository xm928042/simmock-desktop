import type { SavedRequestSpec } from '../types/host.ts'

export interface RequestFolderNode {
  dirPath: string
  name: string
  parentPath: string
  depth: number
  subfolders: RequestFolderNode[]
  requests: SavedRequestSpec[]
  totalRequestCount: number
}

export interface RequestCollectionTree {
  folders: RequestFolderNode[]
  rootRequests: SavedRequestSpec[]
}

export type FlattenedTreeRow =
  | {
      kind: 'dir'
      key: string
      dirPath: string
      name: string
      parentPath: string
      depth: number
      isCollapsed: boolean
      totalRequestCount: number
      directRequestCount: number
    }
  | {
      kind: 'new_subdir'
      key: string
      parentPath: string
      depth: number
    }
  | {
      kind: 'root_group'
      key: '__root__'
      label: string
      depth: 0
      isCollapsed: boolean
      totalRequestCount: number
    }
  | {
      kind: 'request'
      key: string
      request: SavedRequestSpec
      dirPath: string
      depth: number
    }

export interface RequestMoveAnchor {
  requestId: string
  position: 'before' | 'after'
}

export interface DirectoryMoveAnchor {
  dirPath: string
  position: 'before' | 'after'
}

export interface MoveRequestResult {
  changed: boolean
  requests: SavedRequestSpec[]
  directories: string[]
}

export interface MoveDirectoryResult {
  ok: boolean
  newPath?: string
  reason?: 'invalid' | 'cycle' | 'conflict' | 'noop'
}

export interface ComputeDirectoryMoveOutput {
  result: MoveDirectoryResult
  directories: string[]
  requests: SavedRequestSpec[]
}

export function normalizeDirectoryPath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/+/g, '/')
}

export function parentDirectoryPath(dirPath: string): string {
  const normalized = normalizeDirectoryPath(dirPath)
  const lastSlash = normalized.lastIndexOf('/')
  return lastSlash === -1 ? '' : normalized.slice(0, lastSlash)
}

export function leafDirectoryName(dirPath: string): string {
  const normalized = normalizeDirectoryPath(dirPath)
  const lastSlash = normalized.lastIndexOf('/')
  return lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1)
}

export function isSameOrDescendantDir(candidate: string, ancestor: string): boolean {
  const candNorm = normalizeDirectoryPath(candidate)
  const ancNorm = normalizeDirectoryPath(ancestor)
  if (!ancNorm) return true
  return candNorm === ancNorm || candNorm.startsWith(`${ancNorm}/`)
}

export function generateUniqueDirectoryPath(
  existingDirectories: string[],
  requests: SavedRequestSpec[],
  parentPath: string,
  baseName: string,
): string {
  const normParent = normalizeDirectoryPath(parentPath)
  const cleanBase = normalizeDirectoryPath(baseName) || 'New Folder'
  const occupied = new Set<string>()

  const markWithAncestors = (rawDir: string): void => {
    let cursor = normalizeDirectoryPath(rawDir)
    while (cursor) {
      if (occupied.has(cursor)) break
      occupied.add(cursor)
      cursor = parentDirectoryPath(cursor)
    }
  }

  for (const dir of existingDirectories) {
    markWithAncestors(dir)
  }
  for (const req of requests) {
    if (req.directory_path) {
      markWithAncestors(req.directory_path)
    }
  }

  const firstCandidate = normParent ? `${normParent}/${cleanBase}` : cleanBase
  if (!occupied.has(firstCandidate)) {
    return firstCandidate
  }

  let suffix = 2
  while (true) {
    const candidate = normParent
      ? `${normParent}/${cleanBase} ${suffix}`
      : `${cleanBase} ${suffix}`
    if (!occupied.has(candidate)) {
      return candidate
    }
    suffix += 1
  }
}

function compareRequests(a: SavedRequestSpec, b: SavedRequestSpec): number {
  return a.sort_order - b.sort_order || a.name.localeCompare(b.name)
}

function ensureFolderNode(
  dirPath: string,
  nodeMap: Map<string, RequestFolderNode>,
  rootFolders: RequestFolderNode[],
): RequestFolderNode {
  const existing = nodeMap.get(dirPath)
  if (existing) return existing

  const segments = dirPath.split('/')
  let currentPath = ''
  let parentNode: RequestFolderNode | null = null

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]
    currentPath = currentPath ? `${currentPath}/${seg}` : seg
    let node = nodeMap.get(currentPath)
    if (!node) {
      node = {
        dirPath: currentPath,
        name: seg,
        parentPath: parentNode ? parentNode.dirPath : '',
        depth: i,
        subfolders: [],
        requests: [],
        totalRequestCount: 0,
      }
      nodeMap.set(currentPath, node)
      if (parentNode) {
        parentNode.subfolders.push(node)
      } else {
        rootFolders.push(node)
      }
    }
    parentNode = node
  }

  return parentNode!
}

function finalizeFolderNode(node: RequestFolderNode): number {
  node.requests.sort(compareRequests)
  let total = node.requests.length
  for (const child of node.subfolders) {
    total += finalizeFolderNode(child)
  }
  node.totalRequestCount = total
  return total
}

export function buildRequestCollectionTree(
  directories: string[],
  requests: SavedRequestSpec[],
  options?: { includeEmptyDirectories?: boolean },
): RequestCollectionTree {
  const includeEmpty = options?.includeEmptyDirectories ?? true
  const nodeMap = new Map<string, RequestFolderNode>()
  const folders: RequestFolderNode[] = []
  const rootRequests: SavedRequestSpec[] = []

  if (includeEmpty) {
    for (const rawDir of directories) {
      const normalized = normalizeDirectoryPath(rawDir)
      if (!normalized) continue
      ensureFolderNode(normalized, nodeMap, folders)
    }
  }

  for (const req of requests) {
    const dir = normalizeDirectoryPath(req.directory_path)
    if (!dir) {
      rootRequests.push(req)
    } else {
      const node = ensureFolderNode(dir, nodeMap, folders)
      node.requests.push(req)
    }
  }

  rootRequests.sort(compareRequests)
  for (const folder of folders) {
    finalizeFolderNode(folder)
  }

  return { folders, rootRequests }
}

export function flattenRequestTree(
  tree: RequestCollectionTree,
  collapsedDirs: Record<string, boolean>,
  options: {
    rootLabel: string
    creatingSubdirParent?: string | null
    showRootWhenEmpty?: boolean
  },
): FlattenedTreeRow[] {
  const rows: FlattenedTreeRow[] = []
  const creatingParent =
    options.creatingSubdirParent != null
      ? normalizeDirectoryPath(options.creatingSubdirParent)
      : null

  const visitFolder = (node: RequestFolderNode): void => {
    const isCollapsed = Boolean(collapsedDirs[node.dirPath])
    rows.push({
      kind: 'dir',
      key: `dir:${node.dirPath}`,
      dirPath: node.dirPath,
      name: node.name,
      parentPath: node.parentPath,
      depth: node.depth,
      isCollapsed,
      totalRequestCount: node.totalRequestCount,
      directRequestCount: node.requests.length,
    })

    if (isCollapsed) return

    if (creatingParent && creatingParent === node.dirPath) {
      rows.push({
        kind: 'new_subdir',
        key: `new_subdir:${node.dirPath}`,
        parentPath: node.dirPath,
        depth: node.depth + 1,
      })
    }

    for (const child of node.subfolders) {
      visitFolder(child)
    }

    for (const req of node.requests) {
      rows.push({
        kind: 'request',
        key: `req:${req.id}`,
        request: req,
        dirPath: node.dirPath,
        depth: node.depth + 1,
      })
    }
  }

  for (const folder of tree.folders) {
    visitFolder(folder)
  }

  if (tree.rootRequests.length > 0 || options.showRootWhenEmpty) {
    const rootCollapsed = Boolean(collapsedDirs['__root__'])
    rows.push({
      kind: 'root_group',
      key: '__root__',
      label: options.rootLabel,
      depth: 0,
      isCollapsed: rootCollapsed,
      totalRequestCount: tree.rootRequests.length,
    })
    if (!rootCollapsed) {
      for (const req of tree.rootRequests) {
        rows.push({
          kind: 'request',
          key: `req:${req.id}`,
          request: req,
          dirPath: '',
          depth: 1,
        })
      }
    }
  }

  return rows
}

function deduplicateNormalizedDirs(directories: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of directories) {
    const norm = normalizeDirectoryPath(raw)
    if (norm && !seen.has(norm)) {
      seen.add(norm)
      out.push(norm)
    }
  }
  return out
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function computeRequestMove(
  requests: SavedRequestSpec[],
  directories: string[],
  requestId: string,
  targetDirPath: string,
  anchor?: RequestMoveAnchor,
): MoveRequestResult {
  const movingReq = requests.find((item) => item.id === requestId)
  if (!movingReq) {
    return { changed: false, requests, directories }
  }

  const srcDir = normalizeDirectoryPath(movingReq.directory_path)
  const destDir = normalizeDirectoryPath(targetDirPath)
  const nextDirs = deduplicateNormalizedDirs(directories)
  let dirsChanged = false

  if (destDir && !nextDirs.includes(destDir)) {
    nextDirs.push(destDir)
    dirsChanged = true
  }

  const effectiveAnchor =
    anchor && anchor.requestId !== requestId ? anchor : undefined

  const getSortedBucket = (dir: string): SavedRequestSpec[] =>
    requests
      .filter((item) => normalizeDirectoryPath(item.directory_path) === dir)
      .sort(compareRequests)

  const prevTargetBucket = getSortedBucket(destDir)
  const nextTargetBucket = prevTargetBucket.filter((item) => item.id !== requestId)

  let insertIndex = nextTargetBucket.length
  if (effectiveAnchor) {
    const anchorIndex = nextTargetBucket.findIndex(
      (item) => item.id === effectiveAnchor.requestId,
    )
    if (anchorIndex >= 0) {
      insertIndex =
        effectiveAnchor.position === 'before' ? anchorIndex : anchorIndex + 1
    }
  }
  nextTargetBucket.splice(insertIndex, 0, movingReq)

  const isSameFolder = srcDir === destDir
  const sameIdOrder =
    isSameFolder &&
    prevTargetBucket.length === nextTargetBucket.length &&
    prevTargetBucket.every((item, idx) => item.id === nextTargetBucket[idx].id)
  const sortOrdersNormalized =
    isSameFolder &&
    prevTargetBucket.every((item, idx) => item.sort_order === idx)

  if (sameIdOrder && sortOrdersNormalized && !dirsChanged) {
    return { changed: false, requests, directories }
  }

  const updatedOrders = new Map<string, { directory_path: string; sort_order: number }>()
  nextTargetBucket.forEach((item, idx) => {
    updatedOrders.set(item.id, { directory_path: destDir, sort_order: idx })
  })

  if (!isSameFolder) {
    const nextSourceBucket = getSortedBucket(srcDir).filter(
      (item) => item.id !== requestId,
    )
    nextSourceBucket.forEach((item, idx) => {
      updatedOrders.set(item.id, { directory_path: srcDir, sort_order: idx })
    })
  }

  let anyReqChanged = false
  const nextRequests = requests.map((item) => {
    const patch = updatedOrders.get(item.id)
    if (!patch) return item
    if (
      item.directory_path === patch.directory_path &&
      item.sort_order === patch.sort_order
    ) {
      return item
    }
    anyReqChanged = true
    return {
      ...item,
      directory_path: patch.directory_path,
      sort_order: patch.sort_order,
    }
  })

  if (!anyReqChanged && !dirsChanged) {
    return { changed: false, requests, directories }
  }

  return {
    changed: true,
    requests: nextRequests,
    directories: dirsChanged ? nextDirs : directories,
  }
}

export function computeDirectoryMove(
  directories: string[],
  requests: SavedRequestSpec[],
  sourceDirPath: string,
  targetParentDirPath: string,
  anchor?: DirectoryMoveAnchor,
): ComputeDirectoryMoveOutput {
  const src = normalizeDirectoryPath(sourceDirPath)
  const destParent = normalizeDirectoryPath(targetParentDirPath)

  if (!src) {
    return {
      result: { ok: false, reason: 'invalid' },
      directories,
      requests,
    }
  }

  if (destParent && isSameOrDescendantDir(destParent, src)) {
    return {
      result: { ok: false, reason: 'cycle' },
      directories,
      requests,
    }
  }

  if (anchor) {
    const anchorNorm = normalizeDirectoryPath(anchor.dirPath)
    if (anchorNorm && isSameOrDescendantDir(anchorNorm, src)) {
      return {
        result: { ok: false, reason: 'cycle' },
        directories,
        requests,
      }
    }
  }

  const leaf = leafDirectoryName(src)
  const newPath = destParent ? `${destParent}/${leaf}` : leaf

  const isInSourceSubtree = (dir: string): boolean => isSameOrDescendantDir(dir, src)

  const originalDirs = deduplicateNormalizedDirs(directories)

  const hasSourceInDirs = originalDirs.some(isInSourceSubtree)
  const hasSourceInReqs = requests.some((req) =>
    isInSourceSubtree(normalizeDirectoryPath(req.directory_path)),
  )
  if (!hasSourceInDirs && !hasSourceInReqs) {
    return {
      result: { ok: false, reason: 'invalid' },
      directories,
      requests,
    }
  }

  if (newPath !== src) {
    const dirCollision = originalDirs.some(
      (dir) => !isInSourceSubtree(dir) && isSameOrDescendantDir(dir, newPath),
    )
    const reqCollision = requests.some((req) => {
      const reqDir = normalizeDirectoryPath(req.directory_path)
      return (
        Boolean(reqDir) &&
        !isInSourceSubtree(reqDir) &&
        isSameOrDescendantDir(reqDir, newPath)
      )
    })
    if (dirCollision || reqCollision) {
      return {
        result: { ok: false, reason: 'conflict' },
        directories,
        requests,
      }
    }
  }

  const rewriteDir = (dir: string): string =>
    dir === src ? newPath : `${newPath}${dir.slice(src.length)}`

  const movedBlock: string[] = []
  const remainingDirs: string[] = []

  for (const dir of originalDirs) {
    if (isInSourceSubtree(dir)) {
      movedBlock.push(rewriteDir(dir))
    } else {
      remainingDirs.push(dir)
    }
  }

  if (!movedBlock.includes(newPath)) {
    movedBlock.unshift(newPath)
  }

  // Materialize implicit ancestor nodes if the target parent or anchor only existed via requests/subfolders.
  const ensureDirInRemaining = (dirToEnsure: string): void => {
    if (!dirToEnsure) return
    if (remainingDirs.some((d) => isSameOrDescendantDir(d, dirToEnsure))) return
    remainingDirs.push(dirToEnsure)
  }

  let insertIndex = remainingDirs.length
  const anchorNorm = anchor ? normalizeDirectoryPath(anchor.dirPath) : ''

  if (anchorNorm) {
    ensureDirInRemaining(anchorNorm)
    if (anchor!.position === 'before') {
      const firstIdx = remainingDirs.findIndex((d) =>
        isSameOrDescendantDir(d, anchorNorm),
      )
      insertIndex = firstIdx >= 0 ? firstIdx : remainingDirs.length
    } else {
      let lastIdx = -1
      for (let i = 0; i < remainingDirs.length; i += 1) {
        if (isSameOrDescendantDir(remainingDirs[i], anchorNorm)) {
          lastIdx = i
        }
      }
      insertIndex = lastIdx >= 0 ? lastIdx + 1 : remainingDirs.length
    }
  } else if (destParent) {
    ensureDirInRemaining(destParent)
    let lastIdx = -1
    for (let i = 0; i < remainingDirs.length; i += 1) {
      if (isSameOrDescendantDir(remainingDirs[i], destParent)) {
        lastIdx = i
      }
    }
    insertIndex = lastIdx >= 0 ? lastIdx + 1 : remainingDirs.length
  } else {
    insertIndex = remainingDirs.length
  }

  const nextDirs = [...remainingDirs]
  nextDirs.splice(insertIndex, 0, ...movedBlock)

  const dedupedNextDirs = deduplicateNormalizedDirs(nextDirs)

  let reqsChanged = false
  const nextRequests = requests.map((req) => {
    const normReqDir = normalizeDirectoryPath(req.directory_path)
    if (!normReqDir || !isInSourceSubtree(normReqDir)) return req
    const rewritten = rewriteDir(normReqDir)
    if (rewritten === req.directory_path) return req
    reqsChanged = true
    return {
      ...req,
      directory_path: rewritten,
    }
  })

  if (newPath === src && !reqsChanged && arraysEqual(originalDirs, dedupedNextDirs)) {
    return {
      result: { ok: true, newPath, reason: 'noop' },
      directories,
      requests,
    }
  }

  return {
    result: { ok: true, newPath },
    directories: dedupedNextDirs,
    requests: reqsChanged ? nextRequests : requests,
  }
}

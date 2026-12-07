import type {
  ApiSpec,
  EnvironmentSpec,
  SimMockProjectEnvelope,
  SyncPlan,
} from '../types/contracts.ts'
import { cloneValue } from './apiDraft.ts'

export interface SyncDiffLine {
  kind: 'same' | 'removed' | 'added'
  localLine: number | null
  remoteLine: number | null
  text: string
}

export type SyncResolutionChoice = 'keep_local' | 'accept_remote'

export interface SyncMergeResult {
  mergedProject: SimMockProjectEnvelope
  acknowledgedKeys: string[]
  unresolvedConflicts: string[]
}

const MAX_LCS_LINES_PER_SIDE = 400

function parseApiEntityKey(
  entityKey: string,
): { protocol: string; method: string; path: string } | null {
  if (!entityKey.startsWith('api:')) return null
  const rest = entityKey.slice('api:'.length)
  const firstColon = rest.indexOf(':')
  if (firstColon < 0) return null
  const protocol = rest.slice(0, firstColon)
  const afterProto = rest.slice(firstColon + 1)
  const secondColon = afterProto.indexOf(':')
  if (secondColon < 0) return null
  const method = afterProto.slice(0, secondColon)
  const path = afterProto.slice(secondColon + 1)
  return { protocol, method, path }
}

function findMatchingApiIndex(apis: ApiSpec[], entityKey: string): number {
  const parsed = parseApiEntityKey(entityKey)
  if (!parsed) return -1
  const exactIdx = apis.findIndex(
    (api) =>
      api.protocol === parsed.protocol &&
      api.method === parsed.method &&
      api.path === parsed.path,
  )
  if (exactIdx >= 0) return exactIdx
  const upperMethod = parsed.method.toUpperCase()
  return apis.findIndex(
    (api) =>
      api.protocol === parsed.protocol &&
      api.method.toUpperCase() === upperMethod &&
      api.path === parsed.path,
  )
}

export function extractSyncEntity(
  project: SimMockProjectEnvelope | null | undefined,
  entityKey: string,
): unknown {
  if (!project) return undefined

  if (entityKey.startsWith('dir:')) {
    const targetDir = entityKey.slice('dir:'.length)
    return project.directories.find((dir) => dir === targetDir)
  }

  if (entityKey.startsWith('env:')) {
    const slug = entityKey.slice('env:'.length)
    return project.environments.find((env) => env.slug === slug)
  }

  if (entityKey === 'bank:bank') {
    const bank = project.bank
    if (
      bank.datasources.length === 0 &&
      bank.variables.length === 0 &&
      bank.operations.length === 0
    ) {
      return undefined
    }
    return bank
  }

  if (entityKey.startsWith('api:')) {
    const idx = findMatchingApiIndex(project.apis, entityKey)
    return idx >= 0 ? project.apis[idx] : undefined
  }

  if (entityKey.startsWith('scenario:')) {
    const id = entityKey.slice('scenario:'.length)
    return project.scenarios.find((s) => s.id === id)
  }

  if (entityKey.startsWith('load_plan:')) {
    const id = entityKey.slice('load_plan:'.length)
    return project.load_plans.find((p) => p.id === id)
  }

  if (entityKey.startsWith('asset:')) {
    const assetKey = entityKey.slice('asset:'.length)
    return project.assets_manifest.find((a) => a.asset_key === assetKey)
  }

  return undefined
}

function canonicalizeForDiff(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeForDiff(item))
  }
  const record = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(record).sort()) {
    const entry = record[key]
    if (entry !== undefined) {
      out[key] = canonicalizeForDiff(entry)
    }
  }
  return out
}

export function serializeSyncEntity(entity: unknown): string {
  if (entity === undefined || entity === null) {
    return ''
  }
  return JSON.stringify(canonicalizeForDiff(entity), null, 2)
}

export function computeLineDiff(localText: string, remoteText: string): SyncDiffLine[] {
  if (!localText && !remoteText) return []

  const a = localText === '' ? [] : localText.split('\n')
  const b = remoteText === '' ? [] : remoteText.split('\n')

  if (a.length === 0) {
    return b.map((text, idx) => ({
      kind: 'added',
      localLine: null,
      remoteLine: idx + 1,
      text,
    }))
  }
  if (b.length === 0) {
    return a.map((text, idx) => ({
      kind: 'removed',
      localLine: idx + 1,
      remoteLine: null,
      text,
    }))
  }

  // Trim identical prefix & suffix before running DP so large objects with localized edits still diff cleanly.
  let prefixLen = 0
  const minLen = Math.min(a.length, b.length)
  while (prefixLen < minLen && a[prefixLen] === b[prefixLen]) {
    prefixLen += 1
  }

  let suffixLen = 0
  while (
    suffixLen < minLen - prefixLen &&
    a[a.length - 1 - suffixLen] === b[b.length - 1 - suffixLen]
  ) {
    suffixLen += 1
  }

  const midA = a.slice(prefixLen, a.length - suffixLen)
  const midB = b.slice(prefixLen, b.length - suffixLen)

  const lines: SyncDiffLine[] = []
  for (let idx = 0; idx < prefixLen; idx += 1) {
    lines.push({
      kind: 'same',
      localLine: idx + 1,
      remoteLine: idx + 1,
      text: a[idx],
    })
  }

  const m = midA.length
  const n = midB.length
  if (m > MAX_LCS_LINES_PER_SIDE || n > MAX_LCS_LINES_PER_SIDE) {
    for (let idx = 0; idx < m; idx += 1) {
      lines.push({
        kind: 'removed',
        localLine: prefixLen + idx + 1,
        remoteLine: null,
        text: midA[idx],
      })
    }
    for (let idx = 0; idx < n; idx += 1) {
      lines.push({
        kind: 'added',
        localLine: null,
        remoteLine: prefixLen + idx + 1,
        text: midB[idx],
      })
    }
  } else if (m > 0 || n > 0) {
    const cols = n + 1
    const dp = new Int32Array((m + 1) * cols)
    for (let i = m - 1; i >= 0; i -= 1) {
      const rowOffset = i * cols
      const nextRowOffset = (i + 1) * cols
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midA[i] === midB[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1
        } else {
          const down = dp[nextRowOffset + j]
          const right = dp[rowOffset + j + 1]
          dp[rowOffset + j] = down >= right ? down : right
        }
      }
    }

    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        lines.push({
          kind: 'same',
          localLine: prefixLen + i + 1,
          remoteLine: prefixLen + j + 1,
          text: midA[i],
        })
        i += 1
        j += 1
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
        lines.push({
          kind: 'removed',
          localLine: prefixLen + i + 1,
          remoteLine: null,
          text: midA[i],
        })
        i += 1
      } else {
        lines.push({
          kind: 'added',
          localLine: null,
          remoteLine: prefixLen + j + 1,
          text: midB[j],
        })
        j += 1
      }
    }
    while (i < m) {
      lines.push({
        kind: 'removed',
        localLine: prefixLen + i + 1,
        remoteLine: null,
        text: midA[i],
      })
      i += 1
    }
    while (j < n) {
      lines.push({
        kind: 'added',
        localLine: null,
        remoteLine: prefixLen + j + 1,
        text: midB[j],
      })
      j += 1
    }
  }

  for (let k = 0; k < suffixLen; k += 1) {
    const aIdx = a.length - suffixLen + k
    const bIdx = b.length - suffixLen + k
    lines.push({
      kind: 'same',
      localLine: aIdx + 1,
      remoteLine: bIdx + 1,
      text: a[aIdx],
    })
  }

  return lines
}

function applyRemoteEntityToMerged(
  merged: SimMockProjectEnvelope,
  remoteProject: SimMockProjectEnvelope,
  entityKey: string,
): void {
  if (entityKey.startsWith('dir:')) {
    const targetDir = entityKey.slice('dir:'.length)
    const existsInRemote = remoteProject.directories.includes(targetDir)
    if (existsInRemote) {
      if (!merged.directories.includes(targetDir)) {
        merged.directories.push(targetDir)
      }
    } else {
      merged.directories = merged.directories.filter((d) => d !== targetDir)
    }
    return
  }

  if (entityKey.startsWith('env:')) {
    const slug = entityKey.slice('env:'.length)
    const remoteEnv = remoteProject.environments.find((e) => e.slug === slug)
    const localIdx = merged.environments.findIndex((e) => e.slug === slug)
    if (remoteEnv) {
      const clonedEnv = cloneValue(remoteEnv)
      if (localIdx >= 0) {
        merged.environments.splice(localIdx, 1, clonedEnv)
      } else {
        merged.environments.push(clonedEnv)
      }
    } else if (localIdx >= 0) {
      merged.environments.splice(localIdx, 1)
    }
    return
  }

  if (entityKey === 'bank:bank') {
    const remoteEmpty =
      remoteProject.bank.datasources.length === 0 &&
      remoteProject.bank.variables.length === 0 &&
      remoteProject.bank.operations.length === 0
    merged.bank = remoteEmpty
      ? { datasources: [], variables: [], operations: [] }
      : cloneValue(remoteProject.bank)
    return
  }

  if (entityKey.startsWith('api:')) {
    const remoteIdx = findMatchingApiIndex(remoteProject.apis, entityKey)
    const localIdx = findMatchingApiIndex(merged.apis, entityKey)
    if (remoteIdx >= 0) {
      const clonedApi = cloneValue(remoteProject.apis[remoteIdx])
      if (localIdx >= 0) {
        merged.apis.splice(localIdx, 1, clonedApi)
      } else {
        merged.apis.push(clonedApi)
      }
    } else if (localIdx >= 0) {
      merged.apis.splice(localIdx, 1)
    }
    return
  }

  if (entityKey.startsWith('scenario:')) {
    const id = entityKey.slice('scenario:'.length)
    const remoteScenario = remoteProject.scenarios.find((s) => s.id === id)
    const localIdx = merged.scenarios.findIndex((s) => s.id === id)
    if (remoteScenario) {
      const clonedScenario = cloneValue(remoteScenario)
      if (localIdx >= 0) {
        merged.scenarios.splice(localIdx, 1, clonedScenario)
      } else {
        merged.scenarios.push(clonedScenario)
      }
    } else if (localIdx >= 0) {
      merged.scenarios.splice(localIdx, 1)
    }
    return
  }

  if (entityKey.startsWith('load_plan:')) {
    const id = entityKey.slice('load_plan:'.length)
    const remotePlan = remoteProject.load_plans.find((p) => p.id === id)
    const localIdx = merged.load_plans.findIndex((p) => p.id === id)
    if (remotePlan) {
      const clonedPlan = cloneValue(remotePlan)
      if (localIdx >= 0) {
        merged.load_plans.splice(localIdx, 1, clonedPlan)
      } else {
        merged.load_plans.push(clonedPlan)
      }
    } else if (localIdx >= 0) {
      merged.load_plans.splice(localIdx, 1)
    }
    return
  }

  if (entityKey.startsWith('asset:')) {
    const assetKey = entityKey.slice('asset:'.length)
    const remoteAsset = remoteProject.assets_manifest.find((a) => a.asset_key === assetKey)
    const localIdx = merged.assets_manifest.findIndex((a) => a.asset_key === assetKey)
    if (remoteAsset) {
      const clonedAsset = cloneValue(remoteAsset)
      if (localIdx >= 0) {
        merged.assets_manifest.splice(localIdx, 1, clonedAsset)
      } else {
        merged.assets_manifest.push(clonedAsset)
      }
    } else if (localIdx >= 0) {
      merged.assets_manifest.splice(localIdx, 1)
    }
  }
}

export function applySyncMerge(
  localProject: SimMockProjectEnvelope,
  remoteProject: SimMockProjectEnvelope,
  plan: SyncPlan,
  resolutions: Record<string, SyncResolutionChoice | undefined>,
  includeLocalEnvs: boolean,
): SyncMergeResult {
  const mergedProject = cloneValue(localProject)
  const localEnvsSnapshot = includeLocalEnvs
    ? []
    : cloneValue(localProject.environments.filter((env) => env.scope === 'local'))

  const acknowledgedKeys: string[] = []
  const unresolvedConflicts: string[] = []

  for (const item of plan.items) {
    if (item.status === 'remote_modified') {
      applyRemoteEntityToMerged(mergedProject, remoteProject, item.entity_key)
      acknowledgedKeys.push(item.entity_key)
    } else if (item.status === 'converged') {
      acknowledgedKeys.push(item.entity_key)
    } else if (item.status === 'conflict') {
      const choice = resolutions[item.entity_key]
      if (choice === 'accept_remote') {
        applyRemoteEntityToMerged(mergedProject, remoteProject, item.entity_key)
        acknowledgedKeys.push(item.entity_key)
      } else if (choice === 'keep_local') {
        acknowledgedKeys.push(item.entity_key)
      } else {
        unresolvedConflicts.push(item.entity_key)
      }
    }
  }

  // Always preserve remote server-managed datasources intact.
  const remoteManaged = remoteProject.bank.datasources.filter((ds) => ds.managed_by_server)
  if (remoteManaged.length > 0) {
    const managedKeys = new Set(remoteManaged.map((ds) => ds.key))
    mergedProject.bank.datasources = [
      ...mergedProject.bank.datasources.filter((ds) => !managedKeys.has(ds.key)),
      ...remoteManaged.map((ds) => cloneValue(ds)),
    ]
  }

  // When local-scoped environments are excluded, guarantee they remain untouched.
  if (!includeLocalEnvs) {
    const localBySlug = new Map<string, EnvironmentSpec>(
      localEnvsSnapshot.map((env) => [env.slug, env]),
    )
    const nextEnvs: EnvironmentSpec[] = []
    const seenSlugs = new Set<string>()
    for (const env of mergedProject.environments) {
      if (env.scope === 'local') {
        const original = localBySlug.get(env.slug)
        if (original && !seenSlugs.has(original.slug)) {
          nextEnvs.push(cloneValue(original))
          seenSlugs.add(original.slug)
        }
      } else if (!localBySlug.has(env.slug) && !seenSlugs.has(env.slug)) {
        nextEnvs.push(env)
        seenSlugs.add(env.slug)
      }
    }
    for (const original of localEnvsSnapshot) {
      if (!seenSlugs.has(original.slug)) {
        nextEnvs.push(cloneValue(original))
        seenSlugs.add(original.slug)
      }
    }
    mergedProject.environments = nextEnvs
  }

  return {
    mergedProject,
    acknowledgedKeys,
    unresolvedConflicts,
  }
}

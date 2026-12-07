import type {
  ApiSpec,
  JsonValue,
  ScenarioSpec,
  ScenarioStepSpec,
  SimMockProjectEnvelope,
} from '../types/contracts.ts'
import type { ScenarioPhase } from '../types/host.ts'
import { cloneValue } from './apiDraft.ts'

function pickUniqueScenarioId(base: string, existingIds: Iterable<string>): string {
  const taken = new Set(existingIds)
  if (!taken.has(base)) return base
  for (let idx = 2; idx <= 9999; idx += 1) {
    const candidate = `${base}-${idx}`
    if (!taken.has(candidate)) return candidate
  }
  return `${base}-${Date.now()}`
}

function phaseSteps(scenario: ScenarioSpec, phase: ScenarioPhase): ScenarioStepSpec[] {
  switch (phase) {
    case 'setup':
      return scenario.setup_steps
    case 'main':
      return scenario.main_steps
    case 'teardown':
      return scenario.teardown_steps
  }
}

function grpcNormalizedPath(api: Pick<ApiSpec, 'path' | 'grpc'>): string {
  const trimmed = api.path.trim().replace(/^\/+/, '')
  if (trimmed) return trimmed
  if (api.grpc) {
    const service = api.grpc.service.trim().replace(/^\/+/, '')
    const method = api.grpc.method_name.trim().replace(/^\/+/, '')
    return `${service}/${method}`
  }
  return ''
}

/**
 * Canonical scenario step API key aligned 1:1 with `simmock-runner::scenario::canonical_api_key`:
 * `/pkg.Service/Method` for gRPC, and `METHOD:/path` for HTTP/GraphQL/SSE/WebSocket.
 */
export function scenarioApiKey(
  api: Pick<ApiSpec, 'protocol' | 'method' | 'path' | 'grpc'>,
): string {
  if (api.protocol === 'grpc') {
    return `/${grpcNormalizedPath(api)}`
  }
  const method = api.method.trim().toUpperCase()
  return method ? `${method}:${api.path}` : api.path
}

/**
 * Resolves a scenario `api_call` target key aligned 1:1 with `simmock-runner::scenario::resolve_api`.
 */
export function resolveScenarioApi(
  project: SimMockProjectEnvelope,
  rawKey: string,
): ApiSpec | undefined {
  const key = rawKey.trim()
  if (!key) return undefined

  // 1. Exact canonical key match (e.g. "POST:/orders" or "/demo.Commerce/GetQuote")
  const exact = project.apis.find((api) => scenarioApiKey(api) === key)
  if (exact) return exact

  // 2. Method-case-insensitive match for "METHOD:path"
  const colonIdx = key.indexOf(':')
  if (colonIdx >= 0) {
    const reqMethod = key.slice(0, colonIdx).trim().toUpperCase()
    const reqPath = key.slice(colonIdx + 1).trim()
    const matched = project.apis.find((api) => {
      if (api.protocol === 'grpc') {
        const norm = grpcNormalizedPath(api)
        return (
          (reqMethod === 'GRPC' || reqMethod === 'POST') &&
          reqPath.replace(/^\/+/, '') === norm
        )
      }
      return api.method.trim().toUpperCase() === reqMethod && api.path.trim() === reqPath
    })
    if (matched) return matched
  }

  // 3. Normalized gRPC path match without leading '/'
  const trimmedKey = key.replace(/^\/+/, '')
  const byGrpc = project.apis.find(
    (api) => api.protocol === 'grpc' && grpcNormalizedPath(api) === trimmedKey,
  )
  if (byGrpc) return byGrpc

  // 4. Fallback match by API display name
  return project.apis.find((api) => api.name.length > 0 && api.name === key)
}

function collectBankOpsRecursive(
  steps: ScenarioStepSpec[],
  project: SimMockProjectEnvelope,
  ops: Set<string>,
  visitedApis: Set<string>,
): void {
  for (const step of steps) {
    if (step.kind === 'bank_op') {
      const opKey = step.operation_key?.trim()
      if (opKey) {
        ops.add(opKey)
      }
    } else if (step.kind === 'api_call') {
      const apiKey = step.api_key?.trim()
      if (!apiKey) continue
      const api = resolveScenarioApi(project, apiKey)
      if (!api) continue
      const canonical = scenarioApiKey(api)
      if (visitedApis.has(canonical)) continue
      visitedApis.add(canonical)

      collectBankOpsRecursive(api.pre_steps, project, ops, visitedApis)
      collectBankOpsRecursive(api.post_steps, project, ops, visitedApis)
    }
  }
}

export function createDefaultScenario(
  existingIds: Iterable<string> = [],
): ScenarioSpec {
  const id = pickUniqueScenarioId('new-scenario', existingIds)
  const suffix = id === 'new-scenario' ? '' : ` ${id.slice('new-scenario-'.length)}`
  return {
    id,
    name: `New Scenario${suffix}`,
    description: '',
    variables: {},
    setup_steps: [],
    main_steps: [],
    teardown_steps: [],
  }
}

export function duplicateScenarioSpec(
  source: ScenarioSpec,
  existingIds: Iterable<string> = [],
): ScenarioSpec {
  const copy = cloneValue(source)
  const id = pickUniqueScenarioId(`${source.id}-copy`, existingIds)
  copy.id = id
  copy.name = source.name.trim() ? `${source.name.trim()} (Copy)` : `${id} (Copy)`
  return copy
}

export function moveScenarioStep(
  scenario: ScenarioSpec,
  fromPhase: ScenarioPhase,
  index: number,
  toPhase: ScenarioPhase,
  targetIndex?: number,
): ScenarioSpec {
  const next = cloneValue(scenario)
  const fromList = phaseSteps(next, fromPhase)
  if (!Number.isInteger(index) || index < 0 || index >= fromList.length) {
    return next
  }

  const [moved] = fromList.splice(index, 1)
  const toList = phaseSteps(next, toPhase)

  if (typeof targetIndex !== 'number' || !Number.isFinite(targetIndex)) {
    toList.push(moved)
    return next
  }

  let insertAt = Math.max(0, Math.min(toList.length, Math.trunc(targetIndex)))
  if (fromPhase === toPhase && targetIndex > index) {
    insertAt = Math.max(0, Math.min(toList.length, Math.trunc(targetIndex) - 1))
  }
  toList.splice(insertAt, 0, moved)
  return next
}

export function reorderScenarioStep(
  scenario: ScenarioSpec,
  phase: ScenarioPhase,
  index: number,
  delta: number,
): ScenarioSpec {
  const next = cloneValue(scenario)
  const list = phaseSteps(next, phase)
  if (!Number.isInteger(index) || index < 0 || index >= list.length) {
    return next
  }
  const targetIndex = Math.max(0, Math.min(list.length - 1, index + Math.trunc(delta)))
  if (targetIndex === index) {
    return next
  }
  const [item] = list.splice(index, 1)
  list.splice(targetIndex, 0, item)
  return next
}

export function detectMainBankOps(
  scenario: ScenarioSpec,
  project: SimMockProjectEnvelope,
): string[] {
  const ops = new Set<string>()
  const visitedApis = new Set<string>()
  collectBankOpsRecursive(scenario.main_steps, project, ops, visitedApis)
  return Array.from(ops).sort()
}

export function parseScenarioVariablesJson(
  raw: string,
): { ok: true; variables: Record<string, JsonValue> } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { ok: true, variables: {} }
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        error: 'Variables JSON must be a JSON object',
      }
    }
    return { ok: true, variables: parsed as Record<string, JsonValue> }
  } catch (err: unknown) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export function formatScenarioVariablesJson(
  vars: Record<string, JsonValue> | undefined | null,
): string {
  return JSON.stringify(vars ?? {}, null, 2)
}

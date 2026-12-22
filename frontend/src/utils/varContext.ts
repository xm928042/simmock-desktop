import type { ApiSpec, EnvironmentSpec, SimMockProjectEnvelope } from '../types/host.ts'
import { computeApiKey } from './apiDraft.ts'
import type { VarSuggestBankEntry, VarSuggestEnvEntry } from './varSuggest.ts'

export interface WorkspaceVarCatalog {
  activeEnvSlug: string | null
  activeEnvName: string | null
  envVars: VarSuggestEnvEntry[]
  globalVars: VarSuggestBankEntry[]
  interfaceVars: VarSuggestBankEntry[]
}

/**
 * Selects the active environment using the same precedence as Rust `select_environment`:
 * explicit active slug -> default environment -> first environment.
 */
export function resolveActiveEnvironment(
  project: SimMockProjectEnvelope | null | undefined,
  activeEnvSlug: string | null | undefined,
): EnvironmentSpec | null {
  if (!project || !project.environments.length) {
    return null
  }
  const slug = activeEnvSlug?.trim()
  if (slug) {
    const matched = project.environments.find((env) => env.slug === slug)
    if (matched) return matched
  }
  return project.environments.find((env) => env.is_default) ?? project.environments[0] ?? null
}

/**
 * Collects variable metadata for autocomplete and hover preview.
 * SECURITY: Secret variables ONLY expose their key name and `isSecret: true`; plaintext values are never included.
 */
export function collectWorkspaceVarCatalog(
  project: SimMockProjectEnvelope | null | undefined,
  activeEnvSlug: string | null | undefined,
  secretKeyCache: Record<string, string[]> = {},
  extraInterfaceVars: string[] = [],
  activeApiKey?: string | null,
): WorkspaceVarCatalog {
  if (!project) {
    return {
      activeEnvSlug: null,
      activeEnvName: null,
      envVars: [],
      globalVars: [],
      interfaceVars: dedupeInterfaceNames(extraInterfaceVars, [], []).map((name) => ({
        name,
        description: null,
        valuePreview: null,
        isSecret: false,
      })),
    }
  }

  const activeEnv = resolveActiveEnvironment(project, activeEnvSlug)
  const envMap = new Map<string, VarSuggestEnvEntry>()

  if (activeEnv) {
    const envLabel = activeEnv.name || activeEnv.slug
    for (const variable of activeEnv.variables) {
      const key = variable.key.trim()
      if (!key) continue
      envMap.set(key, {
        key,
        envName: envLabel,
        valuePreview: variable.is_secret ? null : (variable.default_value ?? null),
        isSecret: Boolean(variable.is_secret),
      })
    }
    const cachedEnvSecrets = secretKeyCache[`env/${activeEnv.slug}`] ?? []
    for (const secretKey of cachedEnvSecrets) {
      const key = secretKey.trim()
      if (!key) continue
      envMap.set(key, {
        key,
        envName: envLabel,
        valuePreview: null,
        isSecret: true,
      })
    }
  }

  const globalMap = new Map<string, VarSuggestBankEntry>()
  const apiBankNames: string[] = []
  const apiBankEntries = new Map<string, VarSuggestBankEntry>()

  for (const bankVar of project.bank.variables) {
    const symbol = (bankVar.name?.trim() || bankVar.key?.trim() || '').trim()
    if (!symbol) continue
    if (bankVar.scope === 'global') {
      globalMap.set(symbol, {
        name: symbol,
        description: bankVar.source?.trim() ? bankVar.source.trim() : null,
        valuePreview: bankVar.is_secret ? null : (bankVar.value ?? null),
        isSecret: Boolean(bankVar.is_secret),
      })
    } else if (bankVar.scope === 'api') {
      if (!activeApiKey || !bankVar.api_key || bankVar.api_key === activeApiKey) {
        apiBankNames.push(symbol)
        apiBankEntries.set(symbol, {
          name: symbol,
          description: bankVar.source?.trim() ? bankVar.source.trim() : null,
          valuePreview: bankVar.is_secret ? null : (bankVar.value ?? null),
          isSecret: Boolean(bankVar.is_secret),
        })
      }
    }
  }

  const cachedBankSecrets = secretKeyCache.bank ?? []
  for (const secretKey of cachedBankSecrets) {
    const name = secretKey.trim()
    if (!name) continue
    globalMap.set(name, {
      name,
      description: globalMap.get(name)?.description ?? null,
      valuePreview: null,
      isSecret: true,
    })
  }

  const captureNames = collectApiCaptureVarNames(project, activeApiKey)
  const interfaceVars = dedupeInterfaceNames(extraInterfaceVars, apiBankNames, captureNames).map(
    (name) => apiBankEntries.get(name) ?? { name, description: null, valuePreview: null, isSecret: false },
  )

  return {
    activeEnvSlug: activeEnv?.slug ?? null,
    activeEnvName: activeEnv ? (activeEnv.name || activeEnv.slug) : null,
    envVars: Array.from(envMap.values()),
    globalVars: Array.from(globalMap.values()),
    interfaceVars,
  }
}

function dedupeInterfaceNames(...lists: string[][]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const list of lists) {
    for (const raw of list) {
      const name = raw.trim()
      if (!name || seen.has(name)) continue
      seen.add(name)
      out.push(name)
    }
  }
  return out
}

export function collectApiCaptureVarNames(
  project: SimMockProjectEnvelope | null | undefined,
  apiKey: string | null | undefined,
): string[] {
  if (!project || !apiKey) return []
  const api: ApiSpec | undefined = project.apis.find((item) => computeApiKey(item) === apiKey)
  if (!api) return []

  const names: string[] = []
  const opMap = new Map(project.bank.operations.map((op) => [op.key, op]))

  const visitSteps = (steps: ApiSpec['pre_steps'] | undefined) => {
    for (const step of steps ?? []) {
      if (step.kind === 'set_var' && step.var_name?.trim()) {
        names.push(step.var_name.trim())
      }
      if (step.kind === 'bank_op' && step.operation_key) {
        const op = opMap.get(step.operation_key)
        for (const rule of op?.capture_rules ?? []) {
          if (rule.var?.trim()) {
            names.push(rule.var.trim())
          }
        }
      }
      for (const rule of step.extract ?? []) {
        if (rule.var?.trim()) {
          names.push(rule.var.trim())
        }
      }
    }
  }

  visitSteps(api.pre_steps)
  visitSteps(api.post_steps)
  for (const stub of api.examples) {
    visitSteps(stub.pre_steps)
  }

  return dedupeInterfaceNames(names)
}

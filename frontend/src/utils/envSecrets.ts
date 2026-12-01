import {
  deleteSecret,
  listSecretKeys,
  setSecret,
} from '../services/desktopBridge.ts'
import type { ProjectEnvironmentItem } from '../services/sidecarClient.ts'

export interface SecretBridge {
  setSecret: (scope: string, key: string, value: string) => Promise<boolean>
  deleteSecret: (scope: string, key: string) => Promise<void>
  listSecretKeys: (scope: string) => Promise<string[]>
}

export function envSecretScope(workspaceCode: string, envId: string): string {
  const safeWs = (workspaceCode || 'default').replace(/[^a-zA-Z0-9_-]/g, '_')
  const safeEnv = (envId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_')
  return `simmock:${safeWs}:${safeEnv}`
}

export function maskSecretValue(value?: string): string {
  if (!value) return ''
  return '••••••••'
}

export async function persistEnvironmentWithSecrets(params: {
  workspaceCode: string
  env: ProjectEnvironmentItem
  secretValues: Record<string, string>
  removedSecretKeys?: string[]
  bridge?: SecretBridge
}): Promise<{ sanitizedEnv: ProjectEnvironmentItem; keyringFallbackUsed: boolean }> {
  const bridge = params.bridge ?? { setSecret, deleteSecret, listSecretKeys }
  const scope = envSecretScope(params.workspaceCode, params.env.id)
  let fallbackUsed = false

  for (const oldKey of params.removedSecretKeys ?? []) {
    if (oldKey) {
      await bridge.deleteSecret(scope, oldKey)
    }
  }

  const secretKeySet = new Set<string>(
    (params.env.secret_keys ?? []).filter((k) => !(params.removedSecretKeys ?? []).includes(k)),
  )

  for (const [key, val] of Object.entries(params.secretValues)) {
    const cleanKey = key.trim()
    if (!cleanKey) continue
    secretKeySet.add(cleanKey)
    if (val !== '') {
      const storedInOs = await bridge.setSecret(scope, cleanKey, val)
      if (!storedInOs) {
        fallbackUsed = true
      }
    }
  }

  const cleanVariables: Record<string, string> = {}
  for (const [k, v] of Object.entries(params.env.variables ?? {})) {
    const ck = k.trim()
    if (!ck || secretKeySet.has(ck)) continue
    cleanVariables[ck] = String(v)
  }

  return {
    sanitizedEnv: {
      id: params.env.id,
      name: params.env.name,
      base_url: params.env.base_url ?? '',
      variables: cleanVariables,
      secret_keys: Array.from(secretKeySet),
    },
    keyringFallbackUsed: fallbackUsed,
  }
}

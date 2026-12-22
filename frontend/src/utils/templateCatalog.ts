import { hostClient, type HostClient } from '../services/hostClient.ts'
import type { FunctionMeta } from './fnText.ts'

let cachedFunctions: FunctionMeta[] | null = null
let inflightPromise: Promise<FunctionMeta[]> | null = null

export function getCachedTemplateFunctions(): FunctionMeta[] {
  return cachedFunctions ?? []
}

export function resetTemplateFunctionCatalogCache(): void {
  cachedFunctions = null
  inflightPromise = null
}

/**
 * Loads the authoritative template function + Faker method catalog from the Rust host.
 * Deduplicates concurrent callers and avoids poisoning the cache on failure.
 */
export async function loadTemplateFunctionCatalog(
  client: HostClient = hostClient,
): Promise<FunctionMeta[]> {
  if (cachedFunctions) {
    return cachedFunctions
  }
  if (!inflightPromise) {
    inflightPromise = client
      .templateListFunctions()
      .then((items) => {
        const normalized = Array.isArray(items) ? items : []
        if (normalized.length > 0) {
          cachedFunctions = normalized
        }
        return normalized
      })
      .catch(() => [])
      .finally(() => {
        inflightPromise = null
      })
  }
  return inflightPromise
}

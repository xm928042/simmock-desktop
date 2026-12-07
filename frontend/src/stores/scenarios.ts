import { ref, shallowRef } from 'vue'
import { defineStore } from 'pinia'
import { hostClient, type HostClient } from '../services/hostClient.ts'
import type {
  DesktopHostError,
  JsonValue,
  ScenarioExecutionBundle,
} from '../types/host.ts'
import { parseHostError } from '../utils/hostError.ts'
import { useWorkspaceStore } from './workspace.ts'

export const useScenariosStore = defineStore('scenarios', () => {
  let client: HostClient = hostClient
  let resetGeneration = 0
  const perScenarioSeq = new Map<string, number>()

  const workspace = useWorkspaceStore()

  const selectedScenarioId = ref<string | null>(null)
  const runningById = ref<Record<string, boolean>>({})
  const bundleById = shallowRef<Record<string, ScenarioExecutionBundle>>({})
  const errorById = ref<Record<string, DesktopHostError | null>>({})
  const overrideVarsDraftById = ref<Record<string, string>>({})
  const lastError = ref<DesktopHostError | null>(null)

  function setClient(customClient: HostClient): void {
    client = customClient
  }

  function clearError(): void {
    lastError.value = null
  }

  function resetForWorkspace(): void {
    resetGeneration += 1
    perScenarioSeq.clear()
    selectedScenarioId.value = null
    runningById.value = {}
    bundleById.value = {}
    errorById.value = {}
    overrideVarsDraftById.value = {}
    lastError.value = null
  }

  function selectScenario(id: string | null): void {
    selectedScenarioId.value = id
  }

  function setOverrideVarsDraft(scenarioId: string, jsonText: string): void {
    overrideVarsDraftById.value = {
      ...overrideVarsDraftById.value,
      [scenarioId]: jsonText,
    }
  }

  function renameScenarioState(oldId: string, newId: string): void {
    if (!oldId || !newId || oldId === newId) return

    if (oldId in overrideVarsDraftById.value) {
      const nextDrafts = { ...overrideVarsDraftById.value }
      nextDrafts[newId] = nextDrafts[oldId]
      delete nextDrafts[oldId]
      overrideVarsDraftById.value = nextDrafts
    }

    if (oldId in bundleById.value) {
      const nextBundles = { ...bundleById.value }
      nextBundles[newId] = nextBundles[oldId]
      delete nextBundles[oldId]
      bundleById.value = nextBundles
    }

    if (oldId in errorById.value) {
      const nextErrors = { ...errorById.value }
      nextErrors[newId] = nextErrors[oldId]
      delete nextErrors[oldId]
      errorById.value = nextErrors
    }

    if (oldId in runningById.value) {
      const nextRunning = { ...runningById.value }
      nextRunning[newId] = nextRunning[oldId]
      delete nextRunning[oldId]
      runningById.value = nextRunning
    }

    if (selectedScenarioId.value === oldId) {
      selectedScenarioId.value = newId
    }
  }

  function deleteScenarioState(scenarioId: string): void {
    if (!scenarioId) return
    perScenarioSeq.delete(scenarioId)

    if (scenarioId in overrideVarsDraftById.value) {
      const nextDrafts = { ...overrideVarsDraftById.value }
      delete nextDrafts[scenarioId]
      overrideVarsDraftById.value = nextDrafts
    }

    if (scenarioId in bundleById.value) {
      const nextBundles = { ...bundleById.value }
      delete nextBundles[scenarioId]
      bundleById.value = nextBundles
    }

    if (scenarioId in errorById.value) {
      const nextErrors = { ...errorById.value }
      delete nextErrors[scenarioId]
      errorById.value = nextErrors
    }

    if (scenarioId in runningById.value) {
      const nextRunning = { ...runningById.value }
      delete nextRunning[scenarioId]
      runningById.value = nextRunning
    }

    if (selectedScenarioId.value === scenarioId) {
      selectedScenarioId.value = null
    }
  }

  async function runScenario(
    scenarioId: string,
    envSlug?: string | null,
    overrideVars?: Record<string, JsonValue>,
  ): Promise<ScenarioExecutionBundle | null> {
    const wsId = workspace.activeWorkspaceId
    if (!wsId) return null

    const gen = resetGeneration
    const seq = (perScenarioSeq.get(scenarioId) ?? 0) + 1
    perScenarioSeq.set(scenarioId, seq)

    runningById.value = { ...runningById.value, [scenarioId]: true }
    errorById.value = { ...errorById.value, [scenarioId]: null }
    lastError.value = null

    try {
      const bundle = await client.scenarioExecute({
        workspace_id: wsId,
        scenario_id: scenarioId,
        env_slug: envSlug ?? null,
        override_vars: overrideVars,
      })
      if (
        gen !== resetGeneration ||
        workspace.activeWorkspaceId !== wsId ||
        perScenarioSeq.get(scenarioId) !== seq
      ) {
        return null
      }
      bundleById.value = {
        ...bundleById.value,
        [scenarioId]: bundle,
      }
      return bundle
    } catch (err: unknown) {
      if (
        gen === resetGeneration &&
        workspace.activeWorkspaceId === wsId &&
        perScenarioSeq.get(scenarioId) === seq
      ) {
        const parsed = parseHostError(err)
        errorById.value = {
          ...errorById.value,
          [scenarioId]: parsed,
        }
        lastError.value = parsed
      }
      return null
    } finally {
      if (
        gen === resetGeneration &&
        perScenarioSeq.get(scenarioId) === seq
      ) {
        runningById.value = { ...runningById.value, [scenarioId]: false }
      }
    }
  }

  return {
    selectedScenarioId,
    runningById,
    bundleById,
    errorById,
    overrideVarsDraftById,
    lastError,
    setClient,
    clearError,
    resetForWorkspace,
    selectScenario,
    setOverrideVarsDraft,
    renameScenarioState,
    deleteScenarioState,
    runScenario,
  }
})

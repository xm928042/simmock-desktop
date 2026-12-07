import { ref, shallowRef } from 'vue'
import { defineStore } from 'pinia'
import { hostClient, type HostClient } from '../services/hostClient.ts'
import type {
  DesktopHostError,
  JsonValue,
  RequestLogFilter,
  RequestLogRecord,
  SchemaDiffResult,
  TemplatizeResult,
} from '../types/host.ts'
import { parseHostError } from '../utils/hostError.ts'
import { useWorkspaceStore } from './workspace.ts'

export const useTrafficStore = defineStore('traffic', () => {
  let client: HostClient = hostClient
  let workspaceGeneration = 0
  let querySeq = 0
  let templatizeSeq = 0
  let diffSeq = 0

  const workspace = useWorkspaceStore()

  const persistedLogs = shallowRef<RequestLogRecord[]>([])
  const schemaDiffResult = shallowRef<SchemaDiffResult | null>(null)
  const loadingLogs = ref<boolean>(false)
  const clearingLogs = ref<boolean>(false)
  const templatizing = ref<boolean>(false)
  const diffing = ref<boolean>(false)
  const lastError = ref<DesktopHostError | null>(null)

  function setClient(customClient: HostClient): void {
    client = customClient
  }

  function clearError(): void {
    lastError.value = null
  }

  function clearSchemaDiff(): void {
    diffSeq += 1
    diffing.value = false
    schemaDiffResult.value = null
  }

  function resetForWorkspace(): void {
    workspaceGeneration += 1
    querySeq += 1
    templatizeSeq += 1
    diffSeq += 1

    persistedLogs.value = []
    schemaDiffResult.value = null
    loadingLogs.value = false
    clearingLogs.value = false
    templatizing.value = false
    diffing.value = false
    lastError.value = null
  }

  async function queryPersistedLogs(filter?: RequestLogFilter): Promise<RequestLogRecord[]> {
    const wsId = workspace.activeWorkspaceId
    if (!wsId) return []

    const gen = workspaceGeneration
    const seq = ++querySeq
    loadingLogs.value = true
    lastError.value = null

    try {
      const records = await client.mockLogsQuery({
        workspace_id: wsId,
        ...filter,
      })
      if (
        gen !== workspaceGeneration ||
        workspace.activeWorkspaceId !== wsId ||
        seq !== querySeq
      ) {
        return []
      }
      persistedLogs.value = records
      return records
    } catch (err: unknown) {
      if (
        gen === workspaceGeneration &&
        workspace.activeWorkspaceId === wsId &&
        seq === querySeq
      ) {
        lastError.value = parseHostError(err)
      }
      return []
    } finally {
      if (gen === workspaceGeneration && seq === querySeq) {
        loadingLogs.value = false
      }
    }
  }

  async function clearPersistedLogs(): Promise<number> {
    const wsId = workspace.activeWorkspaceId
    if (!wsId) return 0

    const gen = workspaceGeneration
    querySeq += 1
    loadingLogs.value = false
    clearingLogs.value = true
    lastError.value = null

    try {
      const removed = await client.mockLogsClear(wsId)
      if (gen !== workspaceGeneration || workspace.activeWorkspaceId !== wsId) {
        return 0
      }
      querySeq += 1
      loadingLogs.value = false
      persistedLogs.value = []
      return removed
    } catch (err: unknown) {
      if (gen === workspaceGeneration && workspace.activeWorkspaceId === wsId) {
        lastError.value = parseHostError(err)
      }
      return 0
    } finally {
      if (gen === workspaceGeneration) {
        clearingLogs.value = false
      }
    }
  }

  async function templatizePayload(inputJson: JsonValue): Promise<TemplatizeResult | null> {
    const wsId = workspace.activeWorkspaceId
    const gen = workspaceGeneration
    const seq = ++templatizeSeq
    templatizing.value = true
    lastError.value = null

    try {
      const result = await client.matcherTemplatize({ input: inputJson })
      if (gen !== workspaceGeneration || workspace.activeWorkspaceId !== wsId || seq !== templatizeSeq) {
        return null
      }
      return result
    } catch (err: unknown) {
      if (gen === workspaceGeneration && workspace.activeWorkspaceId === wsId && seq === templatizeSeq) {
        lastError.value = parseHostError(err)
      }
      return null
    } finally {
      if (gen === workspaceGeneration && seq === templatizeSeq) {
        templatizing.value = false
      }
    }
  }

  async function computeSchemaDiff(
    expectedJson: JsonValue,
    actualJson: JsonValue,
    reportExtraFields = true,
  ): Promise<SchemaDiffResult | null> {
    const wsId = workspace.activeWorkspaceId
    const gen = workspaceGeneration
    const seq = ++diffSeq
    diffing.value = true
    lastError.value = null

    try {
      const result = await client.matcherSchemaDiff({
        expected: expectedJson,
        actual: actualJson,
        options: { report_extra_fields: reportExtraFields },
      })
      if (gen !== workspaceGeneration || workspace.activeWorkspaceId !== wsId || seq !== diffSeq) {
        return null
      }
      schemaDiffResult.value = result
      return result
    } catch (err: unknown) {
      if (gen === workspaceGeneration && workspace.activeWorkspaceId === wsId && seq === diffSeq) {
        lastError.value = parseHostError(err)
      }
      return null
    } finally {
      if (gen === workspaceGeneration && seq === diffSeq) {
        diffing.value = false
      }
    }
  }

  return {
    persistedLogs,
    schemaDiffResult,
    loadingLogs,
    clearingLogs,
    templatizing,
    diffing,
    lastError,
    setClient,
    clearError,
    clearSchemaDiff,
    resetForWorkspace,
    queryPersistedLogs,
    clearPersistedLogs,
    templatizePayload,
    computeSchemaDiff,
  }
})

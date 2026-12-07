import { ref, shallowRef } from 'vue'
import { defineStore } from 'pinia'
import { hostClient, type HostClient } from '../services/hostClient.ts'
import type {
  BankOperationResult,
  DataSourceHealthReport,
  DesktopHostError,
  JsonValue,
} from '../types/host.ts'
import { parseHostError } from '../utils/hostError.ts'
import { useWorkspaceStore } from './workspace.ts'

export const useBankStore = defineStore('bank', () => {
  let client: HostClient = hostClient
  let resetGeneration = 0
  const perDatasourceSeq = new Map<string, number>()
  const perOperationSeq = new Map<string, number>()

  const workspace = useWorkspaceStore()

  const testingByKey = ref<Record<string, boolean>>({})
  const healthByKey = ref<Record<string, DataSourceHealthReport>>({})
  const testErrorByKey = ref<Record<string, DesktopHostError | null>>({})
  const executingByKey = ref<Record<string, boolean>>({})
  const execResultByKey = shallowRef<Record<string, BankOperationResult>>({})
  const execErrorByKey = ref<Record<string, DesktopHostError | null>>({})
  const opVarsDraftByKey = ref<Record<string, string>>({})
  const lastError = ref<DesktopHostError | null>(null)

  function setClient(customClient: HostClient): void {
    client = customClient
  }

  function clearError(): void {
    lastError.value = null
  }

  function resetForWorkspace(): void {
    resetGeneration += 1
    perDatasourceSeq.clear()
    perOperationSeq.clear()
    testingByKey.value = {}
    healthByKey.value = {}
    testErrorByKey.value = {}
    executingByKey.value = {}
    execResultByKey.value = {}
    execErrorByKey.value = {}
    opVarsDraftByKey.value = {}
    lastError.value = null
  }

  function setOpVarsDraft(operationKey: string, jsonText: string): void {
    opVarsDraftByKey.value = {
      ...opVarsDraftByKey.value,
      [operationKey]: jsonText,
    }
  }

  async function testDatasource(
    datasourceKey: string,
  ): Promise<DataSourceHealthReport | null> {
    const wsId = workspace.activeWorkspaceId
    if (!wsId) return null

    const gen = resetGeneration
    const keySeq = (perDatasourceSeq.get(datasourceKey) ?? 0) + 1
    perDatasourceSeq.set(datasourceKey, keySeq)

    testingByKey.value = { ...testingByKey.value, [datasourceKey]: true }
    testErrorByKey.value = { ...testErrorByKey.value, [datasourceKey]: null }
    lastError.value = null

    try {
      const report = await client.bankTestDatasource(wsId, datasourceKey)
      if (
        gen !== resetGeneration ||
        workspace.activeWorkspaceId !== wsId ||
        perDatasourceSeq.get(datasourceKey) !== keySeq
      ) {
        return null
      }
      healthByKey.value = {
        ...healthByKey.value,
        [datasourceKey]: report,
      }
      return report
    } catch (err: unknown) {
      if (
        gen === resetGeneration &&
        workspace.activeWorkspaceId === wsId &&
        perDatasourceSeq.get(datasourceKey) === keySeq
      ) {
        const parsed = parseHostError(err)
        testErrorByKey.value = {
          ...testErrorByKey.value,
          [datasourceKey]: parsed,
        }
        lastError.value = parsed
      }
      return null
    } finally {
      if (
        gen === resetGeneration &&
        perDatasourceSeq.get(datasourceKey) === keySeq
      ) {
        testingByKey.value = { ...testingByKey.value, [datasourceKey]: false }
      }
    }
  }

  async function executeOperation(
    operationKey: string,
    vars?: Record<string, JsonValue>,
  ): Promise<BankOperationResult | null> {
    const wsId = workspace.activeWorkspaceId
    if (!wsId) return null

    const gen = resetGeneration
    const keySeq = (perOperationSeq.get(operationKey) ?? 0) + 1
    perOperationSeq.set(operationKey, keySeq)

    executingByKey.value = { ...executingByKey.value, [operationKey]: true }
    execErrorByKey.value = { ...execErrorByKey.value, [operationKey]: null }
    lastError.value = null

    try {
      const result = await client.bankExecuteOperation({
        workspace_id: wsId,
        operation_key: operationKey,
        vars,
      })
      if (
        gen !== resetGeneration ||
        workspace.activeWorkspaceId !== wsId ||
        perOperationSeq.get(operationKey) !== keySeq
      ) {
        return null
      }
      execResultByKey.value = {
        ...execResultByKey.value,
        [operationKey]: result,
      }
      return result
    } catch (err: unknown) {
      if (
        gen === resetGeneration &&
        workspace.activeWorkspaceId === wsId &&
        perOperationSeq.get(operationKey) === keySeq
      ) {
        const parsed = parseHostError(err)
        execErrorByKey.value = {
          ...execErrorByKey.value,
          [operationKey]: parsed,
        }
        lastError.value = parsed
      }
      return null
    } finally {
      if (
        gen === resetGeneration &&
        perOperationSeq.get(operationKey) === keySeq
      ) {
        executingByKey.value = { ...executingByKey.value, [operationKey]: false }
      }
    }
  }

  return {
    testingByKey,
    healthByKey,
    testErrorByKey,
    executingByKey,
    execResultByKey,
    execErrorByKey,
    opVarsDraftByKey,
    lastError,
    setClient,
    clearError,
    resetForWorkspace,
    setOpVarsDraft,
    testDatasource,
    executeOperation,
  }
})

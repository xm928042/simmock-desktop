import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import {
  PortConflictError,
  sidecarClient,
  type ApiDefinition,
  type ParseErrorItem,
  type ProjectConfig,
  type SidecarClient,
  type WorkspaceSummary,
  type WorkspaceTreeResponse,
} from '../services/sidecarClient.ts'
import { updateTrayServices } from '../services/desktopBridge.ts'

export interface PortConflictState {
  workspaceId: number
  port: number
  suggestedPort: number | null
  message: string
}

export const useWorkspacesStore = defineStore('workspaces', () => {
  let client: SidecarClient = sidecarClient

  const workspaces = ref<WorkspaceSummary[]>([])
  const activeWorkspaceId = ref<number | null>(null)
  const activeTree = ref<WorkspaceTreeResponse | null>(null)
  const selectedApiSlug = ref<string | null>(null)
  const loading = ref<boolean>(false)
  const error = ref<string | null>(null)
  const portConflict = ref<PortConflictState | null>(null)

  const activeWorkspace = computed<WorkspaceSummary | null>(
    () => workspaces.value.find((w) => w.id === activeWorkspaceId.value) ?? null,
  )

  const activeApis = computed<ApiDefinition[]>(() => activeTree.value?.apis ?? [])

  const selectedApi = computed<ApiDefinition | null>(
    () => activeApis.value.find((a) => a.slug === selectedApiSlug.value) ?? null,
  )

  const activeParseErrors = computed<ParseErrorItem[]>(
    () => activeTree.value?.parse_errors ?? activeWorkspace.value?.parse_errors ?? [],
  )

  function setClient(customClient: SidecarClient): void {
    client = customClient
  }

  async function syncTray(): Promise<void> {
    await updateTrayServices(
      workspaces.value.map((w) => ({
        id: w.id,
        name: w.name,
        port: w.effective_port,
        running: w.running,
        request_count: 0,
      })),
    )
  }

  async function loadWorkspaces(autoInitDemo = true): Promise<void> {
    loading.value = true
    error.value = null
    try {
      const res = await client.listWorkspaces()
      if (res.items.length === 0 && autoInitDemo) {
        const demoRes = await client.initDemoWorkspace()
        workspaces.value = demoRes.items
      } else {
        workspaces.value = res.items
      }
      if (workspaces.value.length > 0) {
        const stillExists = workspaces.value.some((w) => w.id === activeWorkspaceId.value)
        if (!stillExists) {
          activeWorkspaceId.value = workspaces.value[0].id
        }
        await refreshActiveTree()
      } else {
        activeWorkspaceId.value = null
        activeTree.value = null
      }
      await syncTray()
    } catch (e: unknown) {
      error.value = e instanceof Error ? e.message : String(e)
    } finally {
      loading.value = false
    }
  }

  async function refreshActiveTree(): Promise<void> {
    const id = activeWorkspaceId.value
    if (id == null) {
      activeTree.value = null
      return
    }
    const tree = await client.getWorkspaceTree(id)
    activeTree.value = tree
    if (tree.apis.length > 0 && !tree.apis.some((a) => a.slug === selectedApiSlug.value)) {
      selectedApiSlug.value = tree.apis[0].slug
    } else if (tree.apis.length === 0) {
      selectedApiSlug.value = null
    }
  }

  async function selectWorkspace(id: number): Promise<void> {
    activeWorkspaceId.value = id
    selectedApiSlug.value = null
    await refreshActiveTree()
  }

  function selectApi(slug: string | null): void {
    selectedApiSlug.value = slug
  }

  async function createWorkspace(payload: {
    name: string
    folder_path?: string
    default_port?: number
  }): Promise<WorkspaceSummary> {
    const created = await client.createWorkspace(payload)
    await loadWorkspaces(false)
    await selectWorkspace(created.id)
    return created
  }

  async function openWorkspace(folderPath: string): Promise<WorkspaceSummary> {
    const opened = await client.openWorkspace(folderPath)
    await loadWorkspaces(false)
    await selectWorkspace(opened.id)
    return opened
  }

  async function startService(id: number): Promise<boolean> {
    portConflict.value = null
    try {
      const res = await client.startWorkspace(id)
      const target = workspaces.value.find((w) => w.id === id)
      if (target) {
        target.running = res.running
        target.effective_port = res.port
        target.effective_lan = res.lan_enabled
      }
      await syncTray()
      return true
    } catch (e: unknown) {
      if (e instanceof PortConflictError) {
        portConflict.value = {
          workspaceId: id,
          port: e.port,
          suggestedPort: e.suggestedPort,
          message: e.message,
        }
        return false
      }
      throw e
    }
  }

  async function stopService(id: number): Promise<void> {
    const res = await client.stopWorkspace(id)
    const target = workspaces.value.find((w) => w.id === id)
    if (target) {
      target.running = res.running
    }
    await syncTray()
  }

  async function resolvePortConflict(newPort: number, persistToProject = false): Promise<boolean> {
    const conflict = portConflict.value
    if (!conflict) return false
    const updated = await client.updateWorkspacePort(conflict.workspaceId, {
      port: newPort,
      persist_to_project: persistToProject,
    })
    const idx = workspaces.value.findIndex((w) => w.id === conflict.workspaceId)
    if (idx >= 0) {
      workspaces.value[idx] = updated
    }
    portConflict.value = null
    return startService(conflict.workspaceId)
  }

  function dismissPortConflict(): void {
    portConflict.value = null
  }

  async function updateProjectConfig(project: Partial<ProjectConfig>): Promise<void> {
    const id = activeWorkspaceId.value
    if (id == null) return
    const updated = await client.updateWorkspaceProject(id, project)
    const idx = workspaces.value.findIndex((w) => w.id === id)
    if (idx >= 0) {
      workspaces.value[idx] = updated
    }
    await refreshActiveTree()
  }

  return {
    workspaces,
    activeWorkspaceId,
    activeWorkspace,
    activeTree,
    activeApis,
    selectedApiSlug,
    selectedApi,
    activeParseErrors,
    loading,
    error,
    portConflict,
    setClient,
    loadWorkspaces,
    refreshActiveTree,
    selectWorkspace,
    selectApi,
    createWorkspace,
    openWorkspace,
    startService,
    stopService,
    resolvePortConflict,
    dismissPortConflict,
    updateProjectConfig,
  }
})

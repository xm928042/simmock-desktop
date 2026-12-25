import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import type { ApiSpec, ProtocolKind, SavedRequestSpec } from '../types/host.ts'
import { computeApiKey, defaultMethodForProtocol, protocolDisplayBadge } from '../utils/apiDraft.ts'

export type WorkbenchTabKind = 'saved_request' | 'quick_request' | 'api'

export interface WorkbenchTab {
  id: string
  kind: WorkbenchTabKind
  workspaceId: string | null
  apiKey: string | null
  requestId?: string | null
  historyId?: string | null
  protocol: ProtocolKind
  method: string
  title: string
  customTitle?: boolean
  tooltip?: string | null
  dirty: boolean
  pinned?: boolean
}

export interface OpenHistoryTabResult {
  tab: WorkbenchTab
  hydratedNeeded: boolean
}

export type TabsClosedListener = (closedTabIds: string[]) => void

export interface ReconcileWorkspaceTabsResult {
  closedTabIds: string[]
  syncedTabs: Array<{ tabId: string; api: ApiSpec }>
}

export interface ReconcileWorkspaceRequestsResult {
  closedTabIds: string[]
  syncedTabs: Array<{ tabId: string; request: SavedRequestSpec }>
}

let tabSeq = 1

export const useTabsStore = defineStore('tabs', () => {
  const tabs = ref<WorkbenchTab[]>([])
  const activeTabId = ref<string | null>(null)
  const closedListeners = new Set<TabsClosedListener>()

  const activeTab = computed<WorkbenchTab | null>(
    () => tabs.value.find((t) => t.id === activeTabId.value) ?? null,
  )

  function onTabsClosed(listener: TabsClosedListener): () => void {
    closedListeners.add(listener)
    return () => {
      closedListeners.delete(listener)
    }
  }

  function emitTabsClosed(closedTabIds: string[]): void {
    if (closedTabIds.length === 0) return
    const snapshotIds = [...closedTabIds]
    for (const listener of Array.from(closedListeners)) {
      try {
        listener(snapshotIds)
      } catch {
        // Isolate subscriber errors so all cleanup listeners still run.
      }
    }
  }

  function openRequestTab(workspaceId: string, req: SavedRequestSpec): WorkbenchTab {
    const existing = tabs.value.find(
      (t) =>
        t.kind === 'saved_request' &&
        t.workspaceId === workspaceId &&
        t.requestId === req.id,
    )
    const method = (req.method || defaultMethodForProtocol(req.protocol)).toUpperCase()
    const title = req.name.trim() || req.url.trim() || req.id
    if (existing) {
      existing.protocol = req.protocol
      existing.method = method
      existing.title = title
      activeTabId.value = existing.id
      return existing
    }

    const tab: WorkbenchTab = {
      id: `tab-req-${tabSeq++}`,
      kind: 'saved_request',
      workspaceId,
      apiKey: null,
      requestId: req.id,
      protocol: req.protocol,
      method,
      title,
      dirty: false,
      pinned: false,
    }
    tabs.value.push(tab)
    activeTabId.value = tab.id
    return tab
  }

  function openApiTab(workspaceId: string, api: ApiSpec): WorkbenchTab {
    const apiKey = computeApiKey(api)
    const existing = tabs.value.find(
      (t) => t.kind === 'api' && t.workspaceId === workspaceId && t.apiKey === apiKey,
    )
    if (existing) {
      existing.protocol = api.protocol
      existing.method = (api.method || defaultMethodForProtocol(api.protocol)).toUpperCase()
      existing.title = api.name.trim() || api.path || apiKey
      activeTabId.value = existing.id
      return existing
    }

    const tab: WorkbenchTab = {
      id: `tab-api-${tabSeq++}`,
      kind: 'api',
      workspaceId,
      apiKey,
      protocol: api.protocol,
      method: (api.method || defaultMethodForProtocol(api.protocol)).toUpperCase(),
      title: api.name.trim() || api.path || apiKey,
      dirty: false,
      pinned: false,
    }
    tabs.value.push(tab)
    activeTabId.value = tab.id
    return tab
  }

  function openQuickRequestTab(
    protocol: ProtocolKind = 'http',
    options?: {
      title?: string
      method?: string
      workspaceId?: string | null
    },
  ): WorkbenchTab {
    const method = (options?.method?.trim() || defaultMethodForProtocol(protocol)).toUpperCase()
    const badge = protocolDisplayBadge(protocol, method)
    const tab: WorkbenchTab = {
      id: `tab-quick-${tabSeq++}`,
      kind: 'quick_request',
      workspaceId: options?.workspaceId ?? null,
      apiKey: null,
      protocol,
      method,
      title: options?.title?.trim() || `Quick ${badge.label}`,
      dirty: false,
      pinned: false,
    }
    tabs.value.push(tab)
    activeTabId.value = tab.id
    return tab
  }

  function openHistoryTab(
    historyId: string,
    protocol: ProtocolKind = 'http',
    options?: {
      title?: string
      tooltip?: string | null
      method?: string
      workspaceId?: string | null
    },
  ): OpenHistoryTabResult {
    const existing = tabs.value.find(
      (t) => t.kind === 'quick_request' && t.historyId === historyId,
    )
    if (existing) {
      if (options?.tooltip && !existing.tooltip) {
        existing.tooltip = options.tooltip
      }
      activeTabId.value = existing.id
      return { tab: existing, hydratedNeeded: false }
    }

    const method = (options?.method?.trim() || defaultMethodForProtocol(protocol)).toUpperCase()
    const badge = protocolDisplayBadge(protocol, method)
    const title = options?.title?.trim() || `Quick ${badge.label}`
    const isReusableHistoryTab = (t: WorkbenchTab): boolean =>
      t.kind === 'quick_request' && Boolean(t.historyId) && !t.dirty && !t.pinned
    const reusable =
      activeTab.value && isReusableHistoryTab(activeTab.value)
        ? activeTab.value
        : tabs.value.find(isReusableHistoryTab)

    if (reusable) {
      reusable.historyId = historyId
      reusable.workspaceId = options?.workspaceId ?? null
      reusable.protocol = protocol
      reusable.method = method
      reusable.title = title
      reusable.tooltip = options?.tooltip ?? null
      reusable.dirty = false
      activeTabId.value = reusable.id
      return { tab: reusable, hydratedNeeded: true }
    }

    const tab: WorkbenchTab = {
      id: `tab-hist-${tabSeq++}`,
      kind: 'quick_request',
      workspaceId: options?.workspaceId ?? null,
      apiKey: null,
      historyId,
      protocol,
      method,
      title,
      tooltip: options?.tooltip ?? null,
      dirty: false,
      pinned: false,
    }
    tabs.value.push(tab)
    activeTabId.value = tab.id
    return { tab, hydratedNeeded: true }
  }

  function setActiveTab(tabId: string): void {
    if (tabs.value.some((t) => t.id === tabId)) {
      activeTabId.value = tabId
    }
  }

  function closeTab(tabId: string): void {
    const idx = tabs.value.findIndex((t) => t.id === tabId)
    if (idx < 0) return
    tabs.value.splice(idx, 1)
    if (activeTabId.value === tabId) {
      const next = tabs.value[idx] ?? tabs.value[idx - 1] ?? null
      activeTabId.value = next ? next.id : null
    }
    emitTabsClosed([tabId])
  }

  function closeOtherTabs(tabId: string): void {
    const target = tabs.value.find((t) => t.id === tabId)
    if (!target) return
    const closedIds: string[] = []
    const kept: WorkbenchTab[] = []
    for (const tab of tabs.value) {
      if (tab.id === tabId || Boolean(tab.pinned)) {
        kept.push(tab)
      } else {
        closedIds.push(tab.id)
      }
    }
    tabs.value = kept
    activeTabId.value = tabId
    emitTabsClosed(closedIds)
  }

  function closeAllTabs(includePinned = false): void {
    if (includePinned) {
      const closedIds = tabs.value.map((t) => t.id)
      tabs.value = []
      activeTabId.value = null
      emitTabsClosed(closedIds)
      return
    }
    const closedIds: string[] = []
    const kept: WorkbenchTab[] = []
    for (const tab of tabs.value) {
      if (tab.pinned) {
        kept.push(tab)
      } else {
        closedIds.push(tab.id)
      }
    }
    tabs.value = kept
    if (!tabs.value.some((t) => t.id === activeTabId.value)) {
      activeTabId.value = tabs.value[0]?.id ?? null
    }
    emitTabsClosed(closedIds)
  }

  function togglePinTab(tabId: string): void {
    const tab = tabs.value.find((t) => t.id === tabId)
    if (!tab) return
    tab.pinned = !tab.pinned
  }

  function pinTab(tabId: string): void {
    const tab = tabs.value.find((t) => t.id === tabId)
    if (!tab) return
    tab.pinned = true
  }

  function renameTab(tabId: string, nextTitle: string): boolean {
    const trimmed = nextTitle.trim()
    if (!trimmed) return false
    const tab = tabs.value.find((t) => t.id === tabId)
    if (!tab) return false
    tab.title = trimmed
    tab.customTitle = true
    return true
  }

  function syncTabFromRequest(
    requestId: string,
    updatedReq: SavedRequestSpec,
    workspaceId?: string,
  ): void {
    const method = (
      updatedReq.method || defaultMethodForProtocol(updatedReq.protocol)
    ).toUpperCase()
    const title = updatedReq.name.trim() || updatedReq.url.trim() || updatedReq.id
    for (const tab of tabs.value) {
      if (tab.kind !== 'saved_request' || tab.requestId !== requestId) continue
      if (workspaceId !== undefined && tab.workspaceId !== workspaceId) continue
      tab.requestId = updatedReq.id
      tab.protocol = updatedReq.protocol
      tab.method = method
      tab.title = title
    }
  }

  function syncTabFromApi(
    apiKey: string,
    updatedApi: ApiSpec,
    newApiKey?: string,
    workspaceId?: string,
  ): void {
    const resolvedNewKey = newApiKey ?? computeApiKey(updatedApi)
    const method = (updatedApi.method || defaultMethodForProtocol(updatedApi.protocol)).toUpperCase()
    const title = updatedApi.name.trim() || updatedApi.path || resolvedNewKey
    for (const tab of tabs.value) {
      if (tab.kind !== 'api' || tab.apiKey !== apiKey) continue
      if (workspaceId !== undefined && tab.workspaceId !== workspaceId) continue
      tab.apiKey = resolvedNewKey
      tab.protocol = updatedApi.protocol
      tab.method = method
      tab.title = title
    }
  }

  function markTabDirty(tabId: string, dirty: boolean): void {
    const tab = tabs.value.find((t) => t.id === tabId)
    if (!tab) return
    tab.dirty = dirty
  }

  function closeWorkspaceTabs(workspaceId: string): void {
    const closedIds: string[] = []
    const kept: WorkbenchTab[] = []
    for (const tab of tabs.value) {
      if (tab.workspaceId === workspaceId) {
        closedIds.push(tab.id)
      } else {
        kept.push(tab)
      }
    }
    tabs.value = kept
    if (activeTabId.value && !tabs.value.some((t) => t.id === activeTabId.value)) {
      activeTabId.value = tabs.value[0]?.id ?? null
    }
    emitTabsClosed(closedIds)
  }

  function reconcileWorkspaceApis(
    workspaceId: string,
    apis: ApiSpec[],
  ): ReconcileWorkspaceTabsResult {
    const apiByKey = new Map<string, ApiSpec>()
    for (const api of apis) {
      apiByKey.set(computeApiKey(api), api)
    }

    const closedTabIds: string[] = []
    const syncedTabs: Array<{ tabId: string; api: ApiSpec }> = []
    const kept: WorkbenchTab[] = []

    for (const tab of tabs.value) {
      if (tab.kind !== 'api' || tab.workspaceId !== workspaceId) {
        kept.push(tab)
        continue
      }
      const matched = tab.apiKey ? apiByKey.get(tab.apiKey) : undefined
      if (!matched) {
        closedTabIds.push(tab.id)
        continue
      }
      const resolvedKey = computeApiKey(matched)
      tab.apiKey = resolvedKey
      tab.protocol = matched.protocol
      tab.method = (matched.method || defaultMethodForProtocol(matched.protocol)).toUpperCase()
      tab.title = matched.name.trim() || matched.path || resolvedKey
      tab.dirty = false
      kept.push(tab)
      syncedTabs.push({ tabId: tab.id, api: matched })
    }

    if (closedTabIds.length > 0) {
      const prevActiveId = activeTabId.value
      const prevActiveIdx = prevActiveId
        ? tabs.value.findIndex((t) => t.id === prevActiveId)
        : -1
      tabs.value = kept
      if (prevActiveId && !tabs.value.some((t) => t.id === prevActiveId)) {
        const next =
          tabs.value[Math.min(Math.max(prevActiveIdx, 0), Math.max(tabs.value.length - 1, 0))] ??
          null
        activeTabId.value = next ? next.id : null
      }
      emitTabsClosed(closedTabIds)
    }

    return { closedTabIds, syncedTabs }
  }

  function reconcileWorkspaceRequests(
    workspaceId: string,
    requests: SavedRequestSpec[],
  ): ReconcileWorkspaceRequestsResult {
    const reqById = new Map<string, SavedRequestSpec>()
    for (const req of requests) {
      reqById.set(req.id, req)
    }

    const closedTabIds: string[] = []
    const syncedTabs: Array<{ tabId: string; request: SavedRequestSpec }> = []
    const kept: WorkbenchTab[] = []

    for (const tab of tabs.value) {
      if (tab.kind !== 'saved_request' || tab.workspaceId !== workspaceId) {
        kept.push(tab)
        continue
      }
      const matched = tab.requestId ? reqById.get(tab.requestId) : undefined
      if (!matched) {
        closedTabIds.push(tab.id)
        continue
      }
      tab.requestId = matched.id
      tab.protocol = matched.protocol
      tab.method = (matched.method || defaultMethodForProtocol(matched.protocol)).toUpperCase()
      tab.title = matched.name.trim() || matched.url.trim() || matched.id
      tab.dirty = false
      kept.push(tab)
      syncedTabs.push({ tabId: tab.id, request: matched })
    }

    if (closedTabIds.length > 0) {
      const prevActiveId = activeTabId.value
      const prevActiveIdx = prevActiveId
        ? tabs.value.findIndex((t) => t.id === prevActiveId)
        : -1
      tabs.value = kept
      if (prevActiveId && !tabs.value.some((t) => t.id === prevActiveId)) {
        const next =
          tabs.value[Math.min(Math.max(prevActiveIdx, 0), Math.max(tabs.value.length - 1, 0))] ??
          null
        activeTabId.value = next ? next.id : null
      }
      emitTabsClosed(closedTabIds)
    }

    return { closedTabIds, syncedTabs }
  }

  return {
    tabs,
    activeTabId,
    activeTab,
    onTabsClosed,
    openRequestTab,
    openApiTab,
    openQuickRequestTab,
    openHistoryTab,
    setActiveTab,
    closeTab,
    closeOtherTabs,
    closeAllTabs,
    togglePinTab,
    pinTab,
    renameTab,
    syncTabFromRequest,
    syncTabFromApi,
    markTabDirty,
    closeWorkspaceTabs,
    reconcileWorkspaceApis,
    reconcileWorkspaceRequests,
  }
})

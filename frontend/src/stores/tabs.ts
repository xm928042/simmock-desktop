import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import type { ApiSpec, ProtocolKind } from '../types/contracts.ts'
import { computeApiKey, defaultMethodForProtocol, protocolDisplayBadge } from '../utils/apiDraft.ts'

export type WorkbenchTabKind = 'api' | 'quick_request'

export interface WorkbenchTab {
  id: string
  kind: WorkbenchTabKind
  workspaceId: string | null
  apiKey: string | null
  protocol: ProtocolKind
  method: string
  title: string
  dirty: boolean
  pinned?: boolean
}

let tabSeq = 1

export const useTabsStore = defineStore('tabs', () => {
  const tabs = ref<WorkbenchTab[]>([])
  const activeTabId = ref<string | null>(null)

  const activeTab = computed<WorkbenchTab | null>(
    () => tabs.value.find((t) => t.id === activeTabId.value) ?? null,
  )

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

  function openQuickRequestTab(protocol: ProtocolKind = 'http'): WorkbenchTab {
    const method = defaultMethodForProtocol(protocol)
    const badge = protocolDisplayBadge(protocol, method)
    const tab: WorkbenchTab = {
      id: `tab-quick-${tabSeq++}`,
      kind: 'quick_request',
      workspaceId: null,
      apiKey: null,
      protocol,
      method,
      title: `Quick ${badge.label}`,
      dirty: false,
      pinned: false,
    }
    tabs.value.push(tab)
    activeTabId.value = tab.id
    return tab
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
  }

  function closeOtherTabs(tabId: string): void {
    const target = tabs.value.find((t) => t.id === tabId)
    if (!target) return
    tabs.value = tabs.value.filter((t) => t.id === tabId || Boolean(t.pinned))
    activeTabId.value = tabId
  }

  function closeAllTabs(includePinned = false): void {
    if (includePinned) {
      tabs.value = []
      activeTabId.value = null
      return
    }
    tabs.value = tabs.value.filter((t) => Boolean(t.pinned))
    if (!tabs.value.some((t) => t.id === activeTabId.value)) {
      activeTabId.value = tabs.value[0]?.id ?? null
    }
  }

  function togglePinTab(tabId: string): void {
    const tab = tabs.value.find((t) => t.id === tabId)
    if (!tab) return
    tab.pinned = !tab.pinned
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
    tabs.value = tabs.value.filter((t) => t.workspaceId !== workspaceId)
    if (activeTabId.value && !tabs.value.some((t) => t.id === activeTabId.value)) {
      activeTabId.value = tabs.value[0]?.id ?? null
    }
  }

  return {
    tabs,
    activeTabId,
    activeTab,
    openApiTab,
    openQuickRequestTab,
    setActiveTab,
    closeTab,
    closeOtherTabs,
    closeAllTabs,
    togglePinTab,
    syncTabFromApi,
    markTabDirty,
    closeWorkspaceTabs,
  }
})

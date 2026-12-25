import { ref } from 'vue'
import { defineStore } from 'pinia'
import { hostClient, type HostClient } from '../services/hostClient.ts'
import type { AssertionSpec, DebugHistoryRecord, ProtocolKind } from '../types/host.ts'
import { cloneValue } from '../utils/apiDraft.ts'
import { buildSavedRequestFromDebugState } from '../utils/requestDraft.ts'
import {
  createUndoStack,
  DEFAULT_COALESCE_MS,
  DEFAULT_UNDO_LIMIT,
  estimateDebugHistoryRecordsBytes,
  estimateTabSnapshotBytes,
  HISTORY_UNDO_MAX_BYTES,
  LARGE_SNAPSHOT_BYTES,
  LARGE_SNAPSHOT_LIMIT,
  pushUndoEntry,
  redoStackStep,
  resolveUndoRoute,
  trimUndoStackByBytes,
  undoStackStep,
  type SidebarUndoScope,
  type UndoEntry,
  type UndoRoute,
  type UndoStackState,
} from '../utils/undoStack.ts'
import {
  applyEditableDebugFields,
  useDebugStore,
  type EditableDebugFields,
} from './debug.ts'
import { useRequestsStore, type RequestTreeSnapshot } from './requests.ts'
import { useTabsStore } from './tabs.ts'
import { useWorkspaceStore } from './workspace.ts'

export interface TabEditSnapshot {
  fields: EditableDebugFields
  assertions: AssertionSpec[]
  tabTitle?: string
  tabProtocol: ProtocolKind
  tabMethod: string
}

export interface QuickAssertionsHooks {
  get: (tabId: string) => AssertionSpec[]
  set: (tabId: string, next: AssertionSpec[]) => void
}

export interface UndoToastState {
  tone: 'info' | 'danger'
  text: string
}

export interface DebugHistoryDeletionSnapshot {
  records: DebugHistoryRecord[]
}

export interface UndoNextAction {
  scope: UndoRoute
  labelKey: string
  labelParams?: Record<string, string | number>
}

export type UndoTranslateFn = (key: string, params?: Record<string, string | number>) => string

function serializeTabSnapshot(snap: TabEditSnapshot): string {
  return JSON.stringify({
    fields: snap.fields,
    assertions: snap.assertions,
    tabTitle: snap.tabTitle,
    tabProtocol: snap.tabProtocol,
    tabMethod: snap.tabMethod,
  })
}

function cloneTabSnapshot(snap: TabEditSnapshot): TabEditSnapshot {
  return {
    fields: cloneValue(snap.fields),
    assertions: cloneValue(snap.assertions),
    tabTitle: snap.tabTitle,
    tabProtocol: snap.tabProtocol,
    tabMethod: snap.tabMethod,
  }
}

function serializeTreeSnapshot(snap: RequestTreeSnapshot): string {
  return JSON.stringify({
    requests: snap.requests,
    directories: snap.directories,
  })
}

function cloneTreeSnapshot(snap: RequestTreeSnapshot): RequestTreeSnapshot {
  return {
    requests: cloneValue(snap.requests),
    directories: [...snap.directories],
    dirtyContentRequestIds: [...snap.dirtyContentRequestIds],
    treeRenamedNames: snap.treeRenamedNames.map(([id, name]) => [id, name]),
  }
}

export const useUndoHistoryStore = defineStore('undoHistory', () => {
  const debug = useDebugStore()
  const requests = useRequestsStore()
  const tabs = useTabsStore()
  const workspace = useWorkspaceStore()

  let client: HostClient = hostClient
  let entryIdSeq = 0
  let globalTimelineSeq = 0
  let toastTimer: ReturnType<typeof setTimeout> | null = null
  let quickAssertionsHooks: QuickAssertionsHooks | null = null

  const tabStacks = new Map<string, UndoStackState<TabEditSnapshot>>()
  const lastCommittedByTab = new Map<string, TabEditSnapshot>()
  const baselineSignatureByTab = new Map<string, string>()
  const sealedTabs = new Set<string>()

  let treeWorkspaceId: string | null = null
  let treeStack: UndoStackState<RequestTreeSnapshot> = createUndoStack<RequestTreeSnapshot>()

  let debugHistoryScopeWorkspaceId: string | null = workspace.activeWorkspaceId ?? null
  let debugHistoryStack: UndoStackState<DebugHistoryDeletionSnapshot> =
    createUndoStack<DebugHistoryDeletionSnapshot>()

  const historyVersion = ref(0)
  const treeUndoBusy = ref(false)
  const historyUndoBusy = ref(false)
  const debugHistoryRevision = ref(0)
  const isReplaying = ref(false)
  const toast = ref<UndoToastState | null>(null)

  function setClient(nextClient: HostClient): void {
    client = nextClient
  }

  function bumpVersion(): void {
    historyVersion.value += 1
  }

  function showUndoToast(tone: 'info' | 'danger', text: string, durationMs = 2500): void {
    toast.value = { tone, text }
    if (toastTimer) {
      clearTimeout(toastTimer)
      toastTimer = null
    }
    if (durationMs > 0) {
      toastTimer = setTimeout(() => {
        toast.value = null
        toastTimer = null
      }, durationMs)
    }
  }

  function dismissToast(): void {
    toast.value = null
    if (toastTimer) {
      clearTimeout(toastTimer)
      toastTimer = null
    }
  }

  function setQuickAssertionsHooks(hooks: QuickAssertionsHooks | null): void {
    quickAssertionsHooks = hooks
  }

  function getOrCreateTabStack(tabId: string): UndoStackState<TabEditSnapshot> {
    let stack = tabStacks.get(tabId)
    if (!stack) {
      stack = createUndoStack<TabEditSnapshot>()
      tabStacks.set(tabId, stack)
    }
    return stack
  }

  function initTabBaseline(
    tabId: string,
    snapshot: TabEditSnapshot,
    markSavedBaseline = true,
  ): void {
    const cloned = cloneTabSnapshot(snapshot)
    lastCommittedByTab.set(tabId, cloned)
    if (markSavedBaseline || !baselineSignatureByTab.has(tabId)) {
      baselineSignatureByTab.set(tabId, serializeTabSnapshot(cloned))
    }
    sealedTabs.add(tabId)
  }

  function hasTabBaseline(tabId: string): boolean {
    return lastCommittedByTab.has(tabId)
  }

  function markTabSaved(tabId: string, snapshot: TabEditSnapshot): void {
    const cloned = cloneTabSnapshot(snapshot)
    lastCommittedByTab.set(tabId, cloned)
    baselineSignatureByTab.set(tabId, serializeTabSnapshot(cloned))
    sealedTabs.add(tabId)
  }

  function sealCoalesce(tabId?: string): void {
    if (tabId) {
      sealedTabs.add(tabId)
    } else {
      for (const id of lastCommittedByTab.keys()) {
        sealedTabs.add(id)
      }
    }
  }

  function recordTabEdit(
    tabId: string,
    nextSnapshot: TabEditSnapshot,
    options: {
      labelKey: string
      labelParams?: Record<string, string | number>
      coalesceKey?: string
      discrete?: boolean
      timestamp?: number
    },
  ): void {
    if (isReplaying.value) return
    const clonedNext = cloneTabSnapshot(nextSnapshot)
    const before = lastCommittedByTab.get(tabId)
    if (!before) {
      initTabBaseline(tabId, clonedNext, true)
      return
    }
    if (serializeTabSnapshot(before) === serializeTabSnapshot(clonedNext)) {
      return
    }

    const bytes = estimateTabSnapshotBytes(
      clonedNext.fields.bodyText,
      clonedNext.fields.graphqlQuery,
      clonedNext.fields.grpcMessageJson,
    )
    const maxSteps = bytes > LARGE_SNAPSHOT_BYTES ? LARGE_SNAPSHOT_LIMIT : DEFAULT_UNDO_LIMIT
    const canCoalesce = Boolean(
      !options.discrete && options.coalesceKey && !sealedTabs.has(tabId),
    )

    const stack = getOrCreateTabStack(tabId)
    const entry: UndoEntry<TabEditSnapshot> = {
      id: ++entryIdSeq,
      seq: ++globalTimelineSeq,
      labelKey: options.labelKey,
      labelParams: options.labelParams,
      before: cloneTabSnapshot(before),
      after: clonedNext,
      coalesceKey: options.discrete ? undefined : options.coalesceKey,
      timestamp: options.timestamp ?? Date.now(),
    }

    const nextStack = pushUndoEntry(stack, entry, {
      maxSteps,
      coalesceWindowMs: DEFAULT_COALESCE_MS,
      canCoalesce,
    })
    tabStacks.set(tabId, nextStack)
    lastCommittedByTab.set(tabId, cloneTabSnapshot(clonedNext))
    if (options.discrete || !options.coalesceKey) {
      sealedTabs.add(tabId)
    } else {
      sealedTabs.delete(tabId)
    }
    bumpVersion()
  }

  function recordTreeMutation(
    workspaceId: string,
    before: RequestTreeSnapshot,
    after: RequestTreeSnapshot,
    labelKey: string,
    labelParams?: Record<string, string | number>,
  ): void {
    if (isReplaying.value || !workspaceId) return
    if (treeWorkspaceId !== workspaceId) {
      treeWorkspaceId = workspaceId
      treeStack = createUndoStack<RequestTreeSnapshot>()
    }
    if (serializeTreeSnapshot(before) === serializeTreeSnapshot(after)) {
      return
    }
    const entry: UndoEntry<RequestTreeSnapshot> = {
      id: ++entryIdSeq,
      seq: ++globalTimelineSeq,
      labelKey,
      labelParams,
      before: cloneTreeSnapshot(before),
      after: cloneTreeSnapshot(after),
      timestamp: Date.now(),
    }
    treeStack = pushUndoEntry(treeStack, entry, {
      maxSteps: DEFAULT_UNDO_LIMIT,
      canCoalesce: false,
    })
    bumpVersion()
  }

  function recordDebugHistoryDeletion(
    workspaceId: string | null,
    deletedRecords: DebugHistoryRecord[],
    labelKey: string,
    labelParams?: Record<string, string | number>,
  ): void {
    if (isReplaying.value || deletedRecords.length === 0) return
    const scopeWs = workspaceId ?? null
    if (debugHistoryScopeWorkspaceId !== scopeWs) {
      debugHistoryScopeWorkspaceId = scopeWs
      debugHistoryStack = createUndoStack<DebugHistoryDeletionSnapshot>()
    }
    const entry: UndoEntry<DebugHistoryDeletionSnapshot> = {
      id: ++entryIdSeq,
      seq: ++globalTimelineSeq,
      labelKey,
      labelParams,
      before: { records: cloneValue(deletedRecords) },
      after: { records: [] },
      timestamp: Date.now(),
    }
    const pushed = pushUndoEntry(debugHistoryStack, entry, {
      maxSteps: DEFAULT_UNDO_LIMIT,
      canCoalesce: false,
    })
    debugHistoryStack = trimUndoStackByBytes(
      pushed,
      (item) => estimateDebugHistoryRecordsBytes(item.before.records),
      HISTORY_UNDO_MAX_BYTES,
    )
    bumpVersion()
  }

  function peekSeq(
    stack: UndoStackState<unknown>,
    direction: 'undo' | 'redo',
  ): number | null {
    const arr = direction === 'undo' ? stack.past : stack.future
    if (arr.length === 0) return null
    return arr[arr.length - 1].seq
  }

  function peekEntry<T>(
    stack: UndoStackState<T>,
    direction: 'undo' | 'redo',
  ): UndoEntry<T> | null {
    const arr = direction === 'undo' ? stack.past : stack.future
    return arr.length > 0 ? arr[arr.length - 1] : null
  }

  function getNextAction(
    direction: 'undo' | 'redo',
    options: {
      activeTabId: string | null
      focusInSidebar: boolean
      sidebarScope?: SidebarUndoScope
    },
  ): UndoNextAction | null {
    void historyVersion.value
    const tabStack = options.activeTabId ? tabStacks.get(options.activeTabId) ?? null : null
    const tabTopSeq = tabStack ? peekSeq(tabStack, direction) : null
    const activeWs = workspace.activeWorkspaceId ?? null
    const treeTopSeq =
      activeWs && treeWorkspaceId === activeWs ? peekSeq(treeStack, direction) : null
    const historyTopSeq =
      activeWs === debugHistoryScopeWorkspaceId ? peekSeq(debugHistoryStack, direction) : null

    const route = resolveUndoRoute({
      focusInSidebar: options.focusInSidebar,
      sidebarScope: options.sidebarScope,
      tabTopSeq,
      treeTopSeq,
      historyTopSeq,
      direction,
    })
    if (route === 'tab' && tabStack) {
      const top = peekEntry(tabStack, direction)
      return top ? { scope: 'tab', labelKey: top.labelKey, labelParams: top.labelParams } : null
    }
    if (route === 'debug_history') {
      const top = peekEntry(debugHistoryStack, direction)
      return top
        ? { scope: 'debug_history', labelKey: top.labelKey, labelParams: top.labelParams }
        : null
    }
    if (route === 'tree') {
      const top = peekEntry(treeStack, direction)
      return top ? { scope: 'tree', labelKey: top.labelKey, labelParams: top.labelParams } : null
    }
    return null
  }

  function applyTabSnapshot(tabId: string, targetSnap: TabEditSnapshot): void {
    const tab = tabs.tabs.find((item) => item.id === tabId)
    const state = debug.getTabState(tabId)
    if (!tab || !state) return

    isReplaying.value = true
    try {
      applyEditableDebugFields(state, targetSnap.fields)
      const isAtBaseline =
        baselineSignatureByTab.get(tabId) === serializeTabSnapshot(targetSnap)

      if (tab.kind === 'saved_request' && tab.requestId && workspace.activeWorkspaceId) {
        const currentReq = requests.activeRequests.find((r) => r.id === tab.requestId)
        if (currentReq) {
          const nextReq = buildSavedRequestFromDebugState(
            currentReq,
            state,
            cloneValue(targetSnap.assertions),
          )
          const saved = requests.upsertRequest(nextReq, {
            markContentDirty: !isAtBaseline,
          })
          if (saved) {
            if (isAtBaseline) {
              requests.clearContentDirty(saved.id)
            }
            tabs.syncTabFromRequest(saved.id, saved, workspace.activeWorkspaceId)
            tabs.markTabDirty(tab.id, !isAtBaseline)
          }
        }
      } else {
        quickAssertionsHooks?.set(tabId, cloneValue(targetSnap.assertions))
        tab.protocol = targetSnap.tabProtocol
        tab.method = targetSnap.tabMethod
        if (targetSnap.tabTitle !== undefined) {
          tab.title = targetSnap.tabTitle
        }
        tabs.markTabDirty(tabId, !isAtBaseline)
      }
      lastCommittedByTab.set(tabId, cloneTabSnapshot(targetSnap))
      sealedTabs.add(tabId)
    } finally {
      isReplaying.value = false
    }
  }

  function reconcileTabsWithTreeSnapshot(wsId: string, snap: RequestTreeSnapshot): void {
    const byId = new Map(snap.requests.map((r) => [r.id, r]))
    const currentTabs = [...tabs.tabs]
    for (const tab of currentTabs) {
      if (tab.kind !== 'saved_request' || tab.workspaceId !== wsId || !tab.requestId) {
        continue
      }
      const match = byId.get(tab.requestId)
      if (match) {
        tabs.syncTabFromRequest(match.id, match, wsId)
      } else {
        tabs.closeTab(tab.id)
      }
    }
  }

  async function applyTreeStep(
    direction: 'undo' | 'redo',
    translate: UndoTranslateFn,
  ): Promise<boolean> {
    const wsId = workspace.activeWorkspaceId
    if (!wsId || treeWorkspaceId !== wsId || treeUndoBusy.value) return false

    const prevTreeStack = treeStack
    const stepped =
      direction === 'undo' ? undoStackStep(treeStack) : redoStackStep(treeStack)
    if (!stepped.entry) return false

    const prevSnap = requests.captureTreeSnapshot()
    const targetSnap = direction === 'undo' ? stepped.entry.before : stepped.entry.after

    treeUndoBusy.value = true
    isReplaying.value = true
    try {
      treeStack = stepped.nextStack
      requests.restoreTreeSnapshot(cloneTreeSnapshot(targetSnap))
      reconcileTabsWithTreeSnapshot(wsId, targetSnap)
      bumpVersion()

      const ok = await requests.persistTreeStructure()
      if (!ok) {
        treeStack = prevTreeStack
        requests.restoreTreeSnapshot(prevSnap)
        reconcileTabsWithTreeSnapshot(wsId, prevSnap)
        bumpVersion()
        showUndoToast(
          'danger',
          translate(direction === 'undo' ? 'undo.persistFailed' : 'undo.redoPersistFailed'),
          4000,
        )
        return false
      }

      const actionLabel = translate(stepped.entry.labelKey, stepped.entry.labelParams)
      showUndoToast(
        'info',
        translate(direction === 'undo' ? 'undo.undoneToast' : 'undo.redoneToast', {
          action: actionLabel,
        }),
      )
      return true
    } finally {
      isReplaying.value = false
      treeUndoBusy.value = false
    }
  }

  async function applyDebugHistoryStep(
    direction: 'undo' | 'redo',
    translate: UndoTranslateFn,
  ): Promise<boolean> {
    const activeWs = workspace.activeWorkspaceId ?? null
    if (activeWs !== debugHistoryScopeWorkspaceId || historyUndoBusy.value) return false

    const prevStack = debugHistoryStack
    const stepped =
      direction === 'undo'
        ? undoStackStep(debugHistoryStack)
        : redoStackStep(debugHistoryStack)
    if (!stepped.entry) return false

    historyUndoBusy.value = true
    isReplaying.value = true
    try {
      debugHistoryStack = stepped.nextStack
      bumpVersion()

      if (direction === 'undo') {
        await client.debugHistoryRestore(stepped.entry.before.records)
      } else {
        await client.debugHistoryDeleteBatch(stepped.entry.before.records.map((r) => r.id))
      }

      debugHistoryRevision.value += 1
      const actionLabel = translate(stepped.entry.labelKey, stepped.entry.labelParams)
      showUndoToast(
        'info',
        translate(direction === 'undo' ? 'undo.undoneToast' : 'undo.redoneToast', {
          action: actionLabel,
        }),
      )
      return true
    } catch {
      debugHistoryStack = prevStack
      bumpVersion()
      showUndoToast(
        'danger',
        translate(
          direction === 'undo' ? 'undo.historyPersistFailed' : 'undo.historyRedoPersistFailed',
        ),
        4000,
      )
      return false
    } finally {
      isReplaying.value = false
      historyUndoBusy.value = false
    }
  }

  async function runDirection(
    direction: 'undo' | 'redo',
    options: {
      activeTabId: string | null
      focusInSidebar: boolean
      sidebarScope?: SidebarUndoScope
      translate: UndoTranslateFn
    },
  ): Promise<boolean> {
    const tabStack = options.activeTabId ? tabStacks.get(options.activeTabId) ?? null : null
    const tabTopSeq = tabStack ? peekSeq(tabStack, direction) : null
    const activeWs = workspace.activeWorkspaceId ?? null
    const treeTopSeq =
      activeWs && treeWorkspaceId === activeWs ? peekSeq(treeStack, direction) : null
    const historyTopSeq =
      activeWs === debugHistoryScopeWorkspaceId ? peekSeq(debugHistoryStack, direction) : null

    const route = resolveUndoRoute({
      focusInSidebar: options.focusInSidebar,
      sidebarScope: options.sidebarScope,
      tabTopSeq,
      treeTopSeq,
      historyTopSeq,
      direction,
    })
    if (!route) return false

    if (route === 'tab' && options.activeTabId && tabStack) {
      const stepped =
        direction === 'undo' ? undoStackStep(tabStack) : redoStackStep(tabStack)
      if (!stepped.entry) return false
      tabStacks.set(options.activeTabId, stepped.nextStack)
      const targetSnap = direction === 'undo' ? stepped.entry.before : stepped.entry.after
      applyTabSnapshot(options.activeTabId, targetSnap)
      bumpVersion()
      const actionLabel = options.translate(stepped.entry.labelKey, stepped.entry.labelParams)
      showUndoToast(
        'info',
        options.translate(direction === 'undo' ? 'undo.undoneToast' : 'undo.redoneToast', {
          action: actionLabel,
        }),
      )
      return true
    }

    if (route === 'debug_history') {
      return applyDebugHistoryStep(direction, options.translate)
    }

    return applyTreeStep(direction, options.translate)
  }

  function executeUndo(options: {
    activeTabId: string | null
    focusInSidebar: boolean
    sidebarScope?: SidebarUndoScope
    translate: UndoTranslateFn
  }): Promise<boolean> {
    return runDirection('undo', options)
  }

  function executeRedo(options: {
    activeTabId: string | null
    focusInSidebar: boolean
    sidebarScope?: SidebarUndoScope
    translate: UndoTranslateFn
  }): Promise<boolean> {
    return runDirection('redo', options)
  }

  function disposeTab(tabId: string): void {
    tabStacks.delete(tabId)
    lastCommittedByTab.delete(tabId)
    baselineSignatureByTab.delete(tabId)
    sealedTabs.delete(tabId)
    bumpVersion()
  }

  function clearTreeHistory(): void {
    treeStack = createUndoStack<RequestTreeSnapshot>()
    bumpVersion()
  }

  function clearAll(): void {
    tabStacks.clear()
    lastCommittedByTab.clear()
    baselineSignatureByTab.clear()
    sealedTabs.clear()
    treeWorkspaceId = workspace.activeWorkspaceId
    treeStack = createUndoStack<RequestTreeSnapshot>()
    debugHistoryScopeWorkspaceId = workspace.activeWorkspaceId ?? null
    debugHistoryStack = createUndoStack<DebugHistoryDeletionSnapshot>()
    dismissToast()
    bumpVersion()
  }

  return {
    historyVersion,
    treeUndoBusy,
    historyUndoBusy,
    debugHistoryRevision,
    isReplaying,
    toast,
    setClient,
    setQuickAssertionsHooks,
    initTabBaseline,
    hasTabBaseline,
    markTabSaved,
    sealCoalesce,
    recordTabEdit,
    recordTreeMutation,
    recordDebugHistoryDeletion,
    getNextAction,
    executeUndo,
    executeRedo,
    disposeTab,
    clearTreeHistory,
    clearAll,
    showUndoToast,
    dismissToast,
  }
})

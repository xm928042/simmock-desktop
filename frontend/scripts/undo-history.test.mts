import assert from 'node:assert/strict'
import test from 'node:test'
import { createPinia, setActivePinia } from 'pinia'

import {
  HostClient,
  HOST_IPC_COMMANDS,
  createBrowserDemoTransport,
  type HostTransport,
} from '../src/services/hostClient.ts'
import {
  extractEditableDebugFields,
  useDebugStore,
} from '../src/stores/debug.ts'
import { useRequestsStore } from '../src/stores/requests.ts'
import { useTabsStore } from '../src/stores/tabs.ts'
import { useUndoHistoryStore, type TabEditSnapshot } from '../src/stores/undoHistory.ts'
import { useWorkspaceStore } from '../src/stores/workspace.ts'
import { createKvRow } from '../src/utils/apiDraft.ts'
import {
  createUndoStack,
  DEFAULT_UNDO_LIMIT,
  estimateTabSnapshotBytes,
  LARGE_SNAPSHOT_BYTES,
  pushUndoEntry,
  redoStackStep,
  resolveUndoRoute,
  shouldHandleGlobalUndoShortcut,
  undoStackStep,
} from '../src/utils/undoStack.ts'

function setupStores() {
  setActivePinia(createPinia())
  const demoTransport = createBrowserDemoTransport()
  let failSaveRequests = false

  const transport: HostTransport = {
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      if (cmd === HOST_IPC_COMMANDS.workspaceSaveRequests && failSaveRequests) {
        throw {
          code: 'IO_ERROR',
          message_zh: '模拟写入失败',
          message_en: 'Simulated write failure',
        }
      }
      return demoTransport.invoke<T>(cmd, args)
    },
    createChannel: demoTransport.createChannel,
    listen: demoTransport.listen,
  }

  const client = new HostClient(transport)
  const workspace = useWorkspaceStore()
  const requests = useRequestsStore()
  const tabs = useTabsStore()
  const debug = useDebugStore()
  const undoHistory = useUndoHistoryStore()

  workspace.setClient(client)
  requests.setClient(client)
  debug.setClient(client)

  return {
    workspace,
    requests,
    tabs,
    debug,
    undoHistory,
    setFailSaveRequests(val: boolean) {
      failSaveRequests = val
    },
  }
}

const translate = (key: string, params?: Record<string, string | number>) =>
  params ? `${key}:${JSON.stringify(params)}` : key

test('undoStack supports push/undo/redo, 50-step FIFO eviction, and clearing redo branch', () => {
  let stack = createUndoStack<number>()
  for (let i = 1; i <= DEFAULT_UNDO_LIMIT + 5; i += 1) {
    stack = pushUndoEntry(stack, {
      id: i,
      seq: i,
      labelKey: 'undo.genericEdit',
      before: i - 1,
      after: i,
      timestamp: i * 1000,
    })
  }
  assert.equal(stack.past.length, DEFAULT_UNDO_LIMIT)
  assert.equal(stack.past[0].before, 5)
  assert.equal(stack.past[stack.past.length - 1].after, DEFAULT_UNDO_LIMIT + 5)

  const u1 = undoStackStep(stack)
  assert.equal(u1.entry?.after, DEFAULT_UNDO_LIMIT + 5)
  assert.equal(u1.nextStack.future.length, 1)

  const r1 = redoStackStep(u1.nextStack)
  assert.equal(r1.entry?.after, DEFAULT_UNDO_LIMIT + 5)
  assert.equal(r1.nextStack.future.length, 0)

  const u2 = undoStackStep(r1.nextStack)
  const branched = pushUndoEntry(u2.nextStack, {
    id: 999,
    seq: 999,
    labelKey: 'undo.genericEdit',
    before: 54,
    after: 1000,
    timestamp: 999_000,
  })
  assert.equal(branched.future.length, 0)
  assert.equal(branched.past[branched.past.length - 1].after, 1000)
})

test('undoStack coalesces consecutive edits within 600ms and respects seal/window break', () => {
  let stack = createUndoStack<string>()
  stack = pushUndoEntry(
    stack,
    {
      id: 1,
      seq: 1,
      labelKey: 'undo.editUrl',
      before: 'http://a',
      after: 'http://ab',
      coalesceKey: 'url',
      timestamp: 1000,
    },
    { canCoalesce: true },
  )
  stack = pushUndoEntry(
    stack,
    {
      id: 2,
      seq: 2,
      labelKey: 'undo.editUrl',
      before: 'http://ab',
      after: 'http://abc',
      coalesceKey: 'url',
      timestamp: 1400,
    },
    { canCoalesce: true },
  )
  assert.equal(stack.past.length, 1)
  assert.equal(stack.past[0].before, 'http://a')
  assert.equal(stack.past[0].after, 'http://abc')
  assert.equal(stack.past[0].seq, 2)

  // Window expired (> 600ms) creates a new entry
  stack = pushUndoEntry(
    stack,
    {
      id: 3,
      seq: 3,
      labelKey: 'undo.editUrl',
      before: 'http://abc',
      after: 'http://abcd',
      coalesceKey: 'url',
      timestamp: 2500,
    },
    { canCoalesce: true },
  )
  assert.equal(stack.past.length, 2)

  // Sealed (canCoalesce: false) creates a new entry even within 600ms
  stack = pushUndoEntry(
    stack,
    {
      id: 4,
      seq: 4,
      labelKey: 'undo.editUrl',
      before: 'http://abcd',
      after: 'http://abcde',
      coalesceKey: 'url',
      timestamp: 2600,
    },
    { canCoalesce: false },
  )
  assert.equal(stack.past.length, 3)
})

test('resolveUndoRoute prioritizes sidebar focus, timeline seq, and single-side fallback', () => {
  assert.equal(
    resolveUndoRoute({ focusInSidebar: true, tabTopSeq: 10, treeTopSeq: 2, direction: 'undo' }),
    'tree',
  )
  assert.equal(
    resolveUndoRoute({ focusInSidebar: false, tabTopSeq: 10, treeTopSeq: 2, direction: 'undo' }),
    'tab',
  )
  assert.equal(
    resolveUndoRoute({ focusInSidebar: false, tabTopSeq: 2, treeTopSeq: 10, direction: 'undo' }),
    'tree',
  )
  // Redo selects the earlier-seq entry first
  assert.equal(
    resolveUndoRoute({ focusInSidebar: false, tabTopSeq: 2, treeTopSeq: 10, direction: 'redo' }),
    'tab',
  )
  assert.equal(
    resolveUndoRoute({ focusInSidebar: false, tabTopSeq: null, treeTopSeq: 5, direction: 'undo' }),
    'tree',
  )
  assert.equal(
    resolveUndoRoute({ focusInSidebar: false, tabTopSeq: 5, treeTopSeq: null, direction: 'undo' }),
    'tab',
  )
  assert.equal(
    resolveUndoRoute({ focusInSidebar: false, tabTopSeq: null, treeTopSeq: null, direction: 'undo' }),
    null,
  )
})

test('shouldHandleGlobalUndoShortcut guards IME, modal, Monaco, and active local input edits', () => {
  const base = {
    key: 'z',
    metaKey: true,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    isComposing: false,
    hasBlockingModal: false,
    inMonaco: false,
    inEditableTextControl: false,
    activeInputHasLocalEdits: false,
  }

  assert.equal(shouldHandleGlobalUndoShortcut(base), 'undo')
  assert.equal(shouldHandleGlobalUndoShortcut({ ...base, shiftKey: true }), 'redo')
  assert.equal(
    shouldHandleGlobalUndoShortcut({ ...base, metaKey: false, ctrlKey: true, key: 'y' }),
    'redo',
  )
  assert.equal(shouldHandleGlobalUndoShortcut({ ...base, isComposing: true }), null)
  assert.equal(shouldHandleGlobalUndoShortcut({ ...base, hasBlockingModal: true }), null)
  assert.equal(shouldHandleGlobalUndoShortcut({ ...base, inMonaco: true }), null)
  assert.equal(
    shouldHandleGlobalUndoShortcut({
      ...base,
      inEditableTextControl: true,
      activeInputHasLocalEdits: true,
    }),
    null,
  )
  assert.equal(
    shouldHandleGlobalUndoShortcut({
      ...base,
      inEditableTextControl: true,
      activeInputHasLocalEdits: false,
    }),
    'undo',
  )
  assert.ok(estimateTabSnapshotBytes('a'.repeat(LARGE_SNAPSHOT_BYTES), '', '') > LARGE_SNAPSHOT_BYTES)
})

test('undoHistory store undoes/redoes tab clear while preserving runtime result and resetting dirty baseline', async () => {
  const { workspace, requests, tabs, debug, undoHistory } = setupStores()
  const list = await workspace.refreshWorkspaces()
  await workspace.selectWorkspace(list[0].record.id)

  const req = requests.createDefaultSavedRequest('http', '')
  req.params = [{ key: 'page', value: '1', enabled: true, description: '' }]
  const inserted = requests.upsertRequest(req, { markContentDirty: false })!
  const tab = tabs.openRequestTab(workspace.activeWorkspaceId!, inserted)
  const state = debug.hydrateFromSavedRequest(tab.id, inserted)

  const snap = (): TabEditSnapshot => ({
    fields: extractEditableDebugFields(state),
    assertions: [],
    tabProtocol: tab.protocol,
    tabMethod: tab.method,
  })

  undoHistory.initTabBaseline(tab.id, snap(), true)

  // Simulate an existing response result that must NOT be lost on undo
  state.httpResult = {
    status: 200,
    status_text: 'OK',
    elapsed_ms: 12,
    size_bytes: 2,
    body_text: '{}',
    body_base64: '',
    is_binary: false,
    content_type: 'application/json',
    response_headers: [],
    set_cookies: [],
    assertions: [],
    extracted_vars: [],
    sent_url: req.url,
    sent_method: 'GET',
    sent_headers: [],
  }

  // Simulate clicking Clear Params
  state.params = []
  tabs.markTabDirty(tab.id, true)
  undoHistory.recordTabEdit(tab.id, snap(), {
    labelKey: 'undo.clearParams',
    discrete: true,
  })

  const undone = await undoHistory.executeUndo({
    activeTabId: tab.id,
    focusInSidebar: false,
    translate,
  })
  assert.equal(undone, true)
  assert.equal(state.params.length, 1)
  assert.equal(state.params[0].key, 'page')
  assert.equal(tab.dirty, false)
  assert.equal(state.httpResult?.status, 200)
  assert.match(undoHistory.toast?.text ?? '', /undo\.clearParams/)

  const redone = await undoHistory.executeRedo({
    activeTabId: tab.id,
    focusInSidebar: false,
    translate,
  })
  assert.equal(redone, true)
  assert.equal(state.params.length, 0)
  assert.equal(tab.dirty, true)
  assert.equal(state.httpResult?.status, 200)

  // Disposing tab clears its stack
  undoHistory.disposeTab(tab.id)
  assert.equal(undoHistory.getNextAction('undo', { activeTabId: tab.id, focusInSidebar: false }), null)

  // Also test quick_request tab row edit
  const quickTab = tabs.openQuickRequestTab('http')
  const quickState = debug.ensureTabState(quickTab.id)
  undoHistory.initTabBaseline(quickTab.id, {
    fields: extractEditableDebugFields(quickState),
    assertions: [],
    tabTitle: quickTab.title,
    tabProtocol: quickTab.protocol,
    tabMethod: quickTab.method,
  })
  quickState.headers = [createKvRow('X-Test', '1', true)]
  undoHistory.recordTabEdit(
    quickTab.id,
    {
      fields: extractEditableDebugFields(quickState),
      assertions: [],
      tabTitle: quickTab.title,
      tabProtocol: quickTab.protocol,
      tabMethod: quickTab.method,
    },
    { labelKey: 'undo.editHeaders', coalesceKey: 'headers' },
  )
  await undoHistory.executeUndo({
    activeTabId: quickTab.id,
    focusInSidebar: false,
    translate,
  })
  assert.equal(quickState.headers.length, 0)
})

test('undoHistory store undoes/redoes tree mutations and rolls back on persist failure', async () => {
  const { workspace, requests, tabs, undoHistory, setFailSaveRequests } = setupStores()
  const list = await workspace.refreshWorkspaces()
  const wsId = list[0].record.id
  await workspace.selectWorkspace(wsId)

  const beforeDir = requests.captureTreeSnapshot()
  assert.equal(requests.addDirectory('orders'), true)
  undoHistory.recordTreeMutation(wsId, beforeDir, requests.captureTreeSnapshot(), 'undo.createDirectory')
  assert.equal(await requests.persistTreeStructure(), true)

  const req = requests.createDefaultSavedRequest('http', 'orders')
  req.name = 'List Orders'
  const beforeReq = requests.captureTreeSnapshot()
  const created = requests.upsertRequest(req, { markContentDirty: false })!
  tabs.openRequestTab(wsId, created)
  undoHistory.recordTreeMutation(wsId, beforeReq, requests.captureTreeSnapshot(), 'undo.createRequest')
  assert.equal(await requests.persistTreeStructure(), true)

  // Undo createRequest closes its open tab and removes it from tree
  const undoOk = await undoHistory.executeUndo({
    activeTabId: tabs.activeTab?.id ?? null,
    focusInSidebar: true,
    translate,
  })
  assert.equal(undoOk, true)
  assert.equal(requests.activeRequests.length, 0)
  assert.equal(tabs.tabs.length, 0)

  // Simulate persist failure on redo -> rolls back memory & stack cleanly
  setFailSaveRequests(true)
  const redoFail = await undoHistory.executeRedo({
    activeTabId: null,
    focusInSidebar: true,
    translate,
  })
  assert.equal(redoFail, false)
  assert.equal(requests.activeRequests.length, 0)
  assert.equal(undoHistory.toast?.tone, 'danger')
  assert.equal(
    undoHistory.getNextAction('redo', { activeTabId: null, focusInSidebar: true })?.labelKey,
    'undo.createRequest',
  )

  // Succeed once write failure clears
  setFailSaveRequests(false)
  const redoOk = await undoHistory.executeRedo({
    activeTabId: null,
    focusInSidebar: true,
    translate,
  })
  assert.equal(redoOk, true)
  assert.equal(requests.activeRequests.length, 1)
  assert.equal(requests.activeRequests[0].name, 'List Orders')

  // Switching/clearing clears tree history
  undoHistory.clearAll()
  assert.equal(undoHistory.getNextAction('undo', { activeTabId: null, focusInSidebar: true }), null)
})

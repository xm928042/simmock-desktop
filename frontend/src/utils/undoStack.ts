export const DEFAULT_UNDO_LIMIT = 50
export const LARGE_SNAPSHOT_BYTES = 512 * 1024
export const LARGE_SNAPSHOT_LIMIT = 5
export const DEFAULT_COALESCE_MS = 600
export const HISTORY_UNDO_MAX_BYTES = 16 * 1024 * 1024

export type SidebarUndoScope = 'tree' | 'debug_history'
export type UndoRoute = 'tab' | 'tree' | 'debug_history'

export interface UndoEntry<T> {
  id: number
  seq: number
  labelKey: string
  labelParams?: Record<string, string | number>
  before: T
  after: T
  coalesceKey?: string
  timestamp: number
}

export interface UndoStackState<T> {
  past: UndoEntry<T>[]
  future: UndoEntry<T>[]
}

export interface PushUndoOptions {
  maxSteps?: number
  coalesceWindowMs?: number
  canCoalesce?: boolean
}

export interface UndoShortcutContext {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
  isComposing: boolean
  hasBlockingModal: boolean
  inMonaco: boolean
  inEditableTextControl: boolean
  activeInputHasLocalEdits: boolean
}

export function createUndoStack<T>(): UndoStackState<T> {
  return {
    past: [],
    future: [],
  }
}

export function pushUndoEntry<T>(
  stack: UndoStackState<T>,
  entry: UndoEntry<T>,
  options?: PushUndoOptions,
): UndoStackState<T> {
  const maxSteps = Math.max(1, options?.maxSteps ?? DEFAULT_UNDO_LIMIT)
  const coalesceWindowMs = options?.coalesceWindowMs ?? DEFAULT_COALESCE_MS
  const canCoalesce = options?.canCoalesce ?? true

  const past = [...stack.past]
  const top = past[past.length - 1]
  if (
    canCoalesce &&
    top &&
    entry.coalesceKey &&
    top.coalesceKey === entry.coalesceKey &&
    entry.timestamp - top.timestamp <= coalesceWindowMs
  ) {
    past[past.length - 1] = {
      ...top,
      seq: entry.seq,
      labelKey: entry.labelKey,
      labelParams: entry.labelParams,
      after: entry.after,
      timestamp: entry.timestamp,
    }
  } else {
    past.push(entry)
  }

  const trimmedPast = past.length > maxSteps ? past.slice(past.length - maxSteps) : past
  return {
    past: trimmedPast,
    future: [],
  }
}

export function undoStackStep<T>(
  stack: UndoStackState<T>,
): { nextStack: UndoStackState<T>; entry: UndoEntry<T> | null } {
  if (stack.past.length === 0) {
    return { nextStack: stack, entry: null }
  }
  const past = [...stack.past]
  const entry = past.pop()!
  const future = [...stack.future, entry]
  return {
    nextStack: { past, future },
    entry,
  }
}

export function redoStackStep<T>(
  stack: UndoStackState<T>,
): { nextStack: UndoStackState<T>; entry: UndoEntry<T> | null } {
  if (stack.future.length === 0) {
    return { nextStack: stack, entry: null }
  }
  const future = [...stack.future]
  const entry = future.pop()!
  const past = [...stack.past, entry]
  return {
    nextStack: { past, future },
    entry,
  }
}

export function resolveUndoRoute(params: {
  focusInSidebar: boolean
  sidebarScope?: SidebarUndoScope
  tabTopSeq: number | null
  treeTopSeq: number | null
  historyTopSeq?: number | null
  direction: 'undo' | 'redo'
}): UndoRoute | null {
  const { focusInSidebar, sidebarScope, tabTopSeq, treeTopSeq, direction } = params
  const historyTopSeq = params.historyTopSeq ?? null

  if (focusInSidebar) {
    if (sidebarScope === 'debug_history' && historyTopSeq !== null) {
      return 'debug_history'
    }
    if ((sidebarScope === 'tree' || sidebarScope === undefined) && treeTopSeq !== null) {
      return 'tree'
    }
  }

  const candidates: Array<{ route: UndoRoute; seq: number }> = []
  if (tabTopSeq !== null) candidates.push({ route: 'tab', seq: tabTopSeq })
  if (historyTopSeq !== null) candidates.push({ route: 'debug_history', seq: historyTopSeq })
  if (treeTopSeq !== null) candidates.push({ route: 'tree', seq: treeTopSeq })

  if (candidates.length === 0) return null
  if (candidates.length === 1) return candidates[0].route

  let best = candidates[0]
  for (let i = 1; i < candidates.length; i += 1) {
    const cur = candidates[i]
    if (direction === 'undo' ? cur.seq > best.seq : cur.seq < best.seq) {
      best = cur
    }
  }
  return best.route
}

export function trimUndoStackByBytes<T>(
  stack: UndoStackState<T>,
  getBytes: (entry: UndoEntry<T>) => number,
  maxBytes: number,
): UndoStackState<T> {
  if (stack.past.length <= 1) return stack
  const limit = Math.max(0, maxBytes)
  const past = [...stack.past]
  let totalBytes = past.reduce((sum, entry) => sum + Math.max(0, getBytes(entry)), 0)
  while (past.length > 1 && totalBytes > limit) {
    const evicted = past.shift()!
    totalBytes -= Math.max(0, getBytes(evicted))
  }
  if (past.length === stack.past.length) {
    return stack
  }
  return {
    past,
    future: stack.future,
  }
}

export function estimateDebugHistoryRecordsBytes(
  records: ReadonlyArray<{
    request_snapshot_json: string
    response_snapshot_json: string
    error_json?: string | null
    url: string
  }>,
): number {
  let total = 0
  for (const rec of records) {
    total +=
      (rec.request_snapshot_json.length +
        rec.response_snapshot_json.length +
        (rec.error_json?.length ?? 0) +
        rec.url.length) *
        2 +
      256
  }
  return total
}

export function shouldHandleGlobalUndoShortcut(
  ctx: UndoShortcutContext,
): 'undo' | 'redo' | null {
  if (ctx.altKey) return null
  const lowerKey = ctx.key.toLowerCase()
  let direction: 'undo' | 'redo' | null = null
  if ((ctx.metaKey || ctx.ctrlKey) && lowerKey === 'z') {
    direction = ctx.shiftKey ? 'redo' : 'undo'
  } else if (ctx.ctrlKey && !ctx.metaKey && !ctx.shiftKey && lowerKey === 'y') {
    direction = 'redo'
  }
  if (!direction) return null

  if (ctx.isComposing || ctx.hasBlockingModal || ctx.inMonaco) {
    return null
  }
  if (ctx.inEditableTextControl && ctx.activeInputHasLocalEdits) {
    return null
  }
  return direction
}

const NON_TEXT_INPUT_TYPES = new Set([
  'checkbox',
  'radio',
  'button',
  'submit',
  'reset',
  'file',
  'range',
  'color',
  'image',
  'hidden',
])

export function isEditableTextElement(el: EventTarget | null): boolean {
  if (!el || typeof Element === 'undefined' || !(el instanceof Element)) {
    return false
  }
  if (el instanceof HTMLTextAreaElement) {
    return !el.readOnly && !el.disabled
  }
  if (el instanceof HTMLInputElement) {
    if (el.readOnly || el.disabled) return false
    const inputType = (el.type || 'text').toLowerCase()
    return !NON_TEXT_INPUT_TYPES.has(inputType)
  }
  if (el instanceof HTMLElement && el.isContentEditable) {
    return true
  }
  return false
}

export function isInsideMonacoElement(el: EventTarget | null): boolean {
  return Boolean(el && typeof Element !== 'undefined' && el instanceof Element && el.closest('.monaco-editor'))
}

export function getSidebarUndoScope(el: EventTarget | null): SidebarUndoScope | null {
  if (!el || typeof Element === 'undefined' || !(el instanceof Element)) {
    return null
  }
  const sidebar = el.closest('.collection-sidebar')
  if (!sidebar) return null
  return sidebar.getAttribute('data-sidebar-view') === 'history' ? 'debug_history' : 'tree'
}

export function isInsideCollectionSidebar(el: EventTarget | null): boolean {
  return getSidebarUndoScope(el) !== null
}

export function estimateTabSnapshotBytes(
  bodyText: string,
  graphqlQuery: string,
  grpcMessageJson: string,
): number {
  return (bodyText.length + graphqlQuery.length + grpcMessageJson.length) * 2
}

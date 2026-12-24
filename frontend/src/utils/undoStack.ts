export const DEFAULT_UNDO_LIMIT = 50
export const LARGE_SNAPSHOT_BYTES = 512 * 1024
export const LARGE_SNAPSHOT_LIMIT = 5
export const DEFAULT_COALESCE_MS = 600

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
  tabTopSeq: number | null
  treeTopSeq: number | null
  direction: 'undo' | 'redo'
}): 'tab' | 'tree' | null {
  const { focusInSidebar, tabTopSeq, treeTopSeq, direction } = params
  if (focusInSidebar && treeTopSeq !== null) {
    return 'tree'
  }
  if (tabTopSeq === null && treeTopSeq === null) {
    return null
  }
  if (tabTopSeq === null) {
    return 'tree'
  }
  if (treeTopSeq === null) {
    return 'tab'
  }
  if (direction === 'undo') {
    return tabTopSeq >= treeTopSeq ? 'tab' : 'tree'
  }
  return tabTopSeq <= treeTopSeq ? 'tab' : 'tree'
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

export function isInsideCollectionSidebar(el: EventTarget | null): boolean {
  return Boolean(
    el && typeof Element !== 'undefined' && el instanceof Element && el.closest('.collection-sidebar'),
  )
}

export function estimateTabSnapshotBytes(
  bodyText: string,
  graphqlQuery: string,
  grpcMessageJson: string,
): number {
  return (bodyText.length + graphqlQuery.length + grpcMessageJson.length) * 2
}

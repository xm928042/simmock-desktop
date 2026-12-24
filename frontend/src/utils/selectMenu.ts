export type SmSelectTone =
  | 'get'
  | 'post'
  | 'put'
  | 'patch'
  | 'delete'
  | 'head'
  | 'options'
  | 'graphql'
  | 'sse'
  | 'websocket'
  | 'grpc'
  | 'accent'
  | 'success'
  | 'warning'
  | 'danger'
  | 'neutral'

export interface SmSelectOption {
  value: string
  label: string
  disabled?: boolean
  tone?: SmSelectTone
  description?: string
}

export interface SelectTriggerRect {
  left: number
  top: number
  bottom: number
  width: number
}

export interface SelectViewport {
  width: number
  height: number
}

export interface SelectMenuPosition {
  left: number
  top: number
  width: number
  maxWidth: number
  maxHeight: number
  placement: 'bottom' | 'top'
}

const VIEWPORT_MARGIN = 8
const MENU_GAP = 4
const MENU_VERTICAL_PADDING = 10
const ESTIMATED_ITEM_HEIGHT = 29
const MAX_MENU_HEIGHT = 280
const MIN_MENU_HEIGHT = 96
const MIN_ESTIMATED_MENU_WIDTH = 96
const MAX_ESTIMATED_MENU_WIDTH = 420
const MENU_CHROME_WIDTH = 56

function estimateTextWidth(text: string, asciiWidth: number, wideWidth: number): number {
  let width = 0
  for (const ch of text) {
    width += (ch.codePointAt(0) ?? 0) <= 0x7f ? asciiWidth : wideWidth
  }
  return width
}

export function estimateSelectMenuMinWidth(options: readonly SmSelectOption[]): number {
  if (options.length === 0) return MIN_ESTIMATED_MENU_WIDTH
  let maxTextWidth = 0
  for (const opt of options) {
    const labelWidth = estimateTextWidth(opt.label, 7.5, 13)
    const descWidth = opt.description ? estimateTextWidth(opt.description, 6.8, 11.5) : 0
    if (labelWidth > maxTextWidth) maxTextWidth = labelWidth
    if (descWidth > maxTextWidth) maxTextWidth = descWidth
  }
  return Math.min(
    MAX_ESTIMATED_MENU_WIDTH,
    Math.max(MIN_ESTIMATED_MENU_WIDTH, Math.ceil(maxTextWidth + MENU_CHROME_WIDTH)),
  )
}

export function httpMethodTone(method: string): SmSelectTone {
  switch (method.trim().toUpperCase()) {
    case 'GET':
      return 'get'
    case 'POST':
      return 'post'
    case 'PUT':
      return 'put'
    case 'PATCH':
      return 'patch'
    case 'DELETE':
      return 'delete'
    case 'HEAD':
      return 'head'
    case 'OPTIONS':
      return 'options'
    default:
      return 'neutral'
  }
}

export function protocolTone(protocol: string): SmSelectTone {
  switch (protocol.trim().toLowerCase()) {
    case 'graphql':
      return 'graphql'
    case 'sse':
      return 'sse'
    case 'websocket':
    case 'ws':
      return 'websocket'
    case 'grpc':
      return 'grpc'
    default:
      return 'neutral'
  }
}

export function findSelectedIndex(
  options: readonly SmSelectOption[],
  value: string,
): number {
  return options.findIndex((opt) => opt.value === value)
}

export function findNextEnabledIndex(
  options: readonly SmSelectOption[],
  startIndex: number,
  direction: 1 | -1,
): number {
  const len = options.length
  if (len === 0) return -1
  const normalizedStart =
    startIndex >= 0 && startIndex < len ? startIndex : direction === 1 ? -1 : 0
  for (let step = 1; step <= len; step += 1) {
    const idx = (normalizedStart + direction * step + len * 2) % len
    if (!options[idx].disabled) {
      return idx
    }
  }
  return -1
}

export function findEdgeEnabledIndex(
  options: readonly SmSelectOption[],
  edge: 'first' | 'last',
): number {
  if (edge === 'first') {
    for (let i = 0; i < options.length; i += 1) {
      if (!options[i].disabled) return i
    }
    return -1
  }
  for (let i = options.length - 1; i >= 0; i -= 1) {
    if (!options[i].disabled) return i
  }
  return -1
}

export function findTypeaheadIndex(
  options: readonly SmSelectOption[],
  query: string,
  fromIndex: number,
): number {
  const needle = query.trim().toLowerCase()
  const len = options.length
  if (!needle || len === 0) return -1
  const start = fromIndex >= 0 && fromIndex < len ? fromIndex : -1
  for (let step = 1; step <= len; step += 1) {
    const idx = (start + step) % len
    const opt = options[idx]
    if (!opt.disabled && opt.label.trim().toLowerCase().startsWith(needle)) {
      return idx
    }
  }
  return -1
}

export function computeSelectMenuPosition(
  triggerRect: SelectTriggerRect,
  viewport: SelectViewport,
  itemCount: number,
  minWidth = 0,
): SelectMenuPosition {
  const safeVw = Math.max(120, viewport.width)
  const safeVh = Math.max(120, viewport.height)
  const maxAllowedWidth = Math.max(80, safeVw - VIEWPORT_MARGIN * 2)
  const width = Math.min(Math.max(triggerRect.width, minWidth), maxAllowedWidth)

  let left = triggerRect.left
  if (left + width > safeVw - VIEWPORT_MARGIN) {
    left = safeVw - VIEWPORT_MARGIN - width
  }
  left = Math.max(VIEWPORT_MARGIN, left)

  const estimatedHeight = Math.min(
    MAX_MENU_HEIGHT,
    Math.max(40, itemCount * ESTIMATED_ITEM_HEIGHT + MENU_VERTICAL_PADDING),
  )

  const spaceBelow = Math.max(0, safeVh - triggerRect.bottom - MENU_GAP - VIEWPORT_MARGIN)
  const spaceAbove = Math.max(0, triggerRect.top - MENU_GAP - VIEWPORT_MARGIN)

  let placement: 'bottom' | 'top' = 'bottom'
  if (spaceBelow < estimatedHeight && spaceAbove > spaceBelow) {
    placement = 'top'
  }

  const availableSpace = placement === 'bottom' ? spaceBelow : spaceAbove
  const maxHeight = Math.min(
    MAX_MENU_HEIGHT,
    Math.max(Math.min(MIN_MENU_HEIGHT, availableSpace || MIN_MENU_HEIGHT), availableSpace),
  )
  const renderedHeight = Math.min(estimatedHeight, maxHeight)

  let top =
    placement === 'bottom'
      ? triggerRect.bottom + MENU_GAP
      : triggerRect.top - MENU_GAP - renderedHeight

  if (top + renderedHeight > safeVh - VIEWPORT_MARGIN) {
    top = safeVh - VIEWPORT_MARGIN - renderedHeight
  }
  top = Math.max(VIEWPORT_MARGIN, top)

  return {
    left: Math.round(left),
    top: Math.round(top),
    width: Math.round(width),
    maxWidth: Math.round(maxAllowedWidth),
    maxHeight: Math.round(maxHeight),
    placement,
  }
}

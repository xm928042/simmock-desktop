import { normalizeDirectoryPath } from './requestTree.ts'

export interface TabTooltipRect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export interface TabTooltipPosition {
  left: number
  top: number
}

export interface BuildTabBreadcrumbInput {
  kind: 'saved_request' | 'quick_request' | 'api'
  directoryPath?: string | null
  rootDirectoryLabel?: string | null
  hasHistoryId?: boolean
  quickLabel: string
  historyLabel: string
}

export function buildTabBreadcrumbSegments(input: BuildTabBreadcrumbInput): string[] {
  if (input.kind === 'quick_request') {
    const label = (input.hasHistoryId ? input.historyLabel : input.quickLabel).trim()
    return label ? [label] : []
  }

  const normalizedDir = normalizeDirectoryPath(input.directoryPath ?? '')
  if (normalizedDir) {
    return normalizedDir
      .split('/')
      .map((part) => part.trim())
      .filter(Boolean)
  }

  const rootLabel = input.rootDirectoryLabel?.trim() || ''
  return rootLabel ? [rootLabel] : []
}

export function placeTabTooltip(
  anchorRect: TabTooltipRect,
  viewportWidth: number,
  viewportHeight: number,
  tooltipWidth: number,
  tooltipHeight: number,
  padding = 8,
  gap = 6,
): TabTooltipPosition {
  const maxLeft = Math.max(padding, viewportWidth - tooltipWidth - padding)
  const left = Math.round(Math.max(padding, Math.min(anchorRect.left, maxLeft)))

  const belowTop = anchorRect.bottom + gap
  const aboveTop = anchorRect.top - tooltipHeight - gap
  const overflowsBottom = belowTop + tooltipHeight > viewportHeight - padding
  const spaceBelow = viewportHeight - padding - belowTop
  const spaceAbove = anchorRect.top - gap - padding

  const useAbove = overflowsBottom && spaceAbove > spaceBelow
  const rawTop = useAbove ? aboveTop : belowTop
  const maxTop = Math.max(padding, viewportHeight - tooltipHeight - padding)
  const top = Math.round(Math.max(padding, Math.min(rawTop, maxTop)))

  return { left, top }
}

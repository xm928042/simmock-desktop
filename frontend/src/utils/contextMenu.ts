export const ALLOW_NATIVE_CONTEXT_MENU_ATTR = 'data-allow-native-contextmenu'

export interface ContextMenuTargetLike {
  closest?: (selector: string) => unknown
}

export interface ContextMenuEventLike {
  defaultPrevented: boolean
  preventDefault: () => void
  target: unknown
}

export interface ContextMenuHostLike {
  addEventListener: (type: 'contextmenu', listener: (event: MouseEvent) => void) => void
  removeEventListener: (type: 'contextmenu', listener: (event: MouseEvent) => void) => void
}

export interface FloatingMenuAnchor {
  left: number
  top: number
  bottom: number
}

export interface FloatingMenuPosition {
  top: number
  left: number
}

export interface FloatingMenuPositionOptions {
  menuWidth: number
  menuHeight: number
  viewportWidth: number
  viewportHeight: number
  gap?: number
  padding?: number
  rightPadding?: number
}

export interface ContextMenuPointer {
  x: number
  y: number
}

export interface ContextMenuPositionOptions {
  menuWidth: number
  menuHeight: number
  viewportWidth: number
  viewportHeight: number
  padding?: number
}

export interface ContextMenuPosition {
  left: number
  top: number
  maxWidth: number
  maxHeight: number
}

export interface MenuNaturalSizeTarget {
  offsetWidth: number
  offsetHeight: number
  clientHeight: number
  scrollHeight: number
}

export function measureMenuNaturalSize(
  el: MenuNaturalSizeTarget,
): { width: number; height: number } {
  const width = Math.max(0, el.offsetWidth)
  const borderY = Math.max(0, el.offsetHeight - el.clientHeight)
  const height = Math.max(0, el.offsetHeight, el.scrollHeight + borderY)
  return { width, height }
}

export function computeContextMenuPosition(
  pointer: ContextMenuPointer,
  options: ContextMenuPositionOptions,
): ContextMenuPosition {
  const padding = Math.max(0, options.padding ?? 8)
  const availWidth = Math.max(0, options.viewportWidth - padding * 2)
  const availHeight = Math.max(0, options.viewportHeight - padding * 2)
  const effectiveWidth = Math.min(Math.max(0, options.menuWidth), availWidth)
  const effectiveHeight = Math.min(Math.max(0, options.menuHeight), availHeight)
  const maxRight = options.viewportWidth - padding
  const maxBottom = options.viewportHeight - padding

  let left: number
  if (pointer.x >= padding && pointer.x + effectiveWidth <= maxRight) {
    left = pointer.x
  } else if (pointer.x - effectiveWidth >= padding && pointer.x <= maxRight) {
    left = pointer.x - effectiveWidth
  } else {
    left = Math.max(padding, Math.min(pointer.x, Math.max(padding, maxRight - effectiveWidth)))
  }

  let top: number
  if (pointer.y >= padding && pointer.y + effectiveHeight <= maxBottom) {
    top = pointer.y
  } else if (pointer.y - effectiveHeight >= padding && pointer.y <= maxBottom) {
    top = pointer.y - effectiveHeight
  } else {
    top = Math.max(padding, Math.min(pointer.y, Math.max(padding, maxBottom - effectiveHeight)))
  }

  return {
    left,
    top,
    maxWidth: Math.max(0, maxRight - left),
    maxHeight: Math.max(0, maxBottom - top),
  }
}

export function computeFloatingMenuPosition(
  anchor: FloatingMenuAnchor,
  options: FloatingMenuPositionOptions,
): FloatingMenuPosition {
  const gap = options.gap ?? 0
  const padding = options.padding ?? 8
  const rightPadding = options.rightPadding ?? 12
  const maxLeft = Math.max(padding, options.viewportWidth - options.menuWidth - rightPadding)
  const left = Math.max(padding, Math.min(anchor.left, maxLeft))
  const openDownTop = anchor.bottom + gap
  const openUpTop = anchor.top - options.menuHeight - gap
  const maxTop = Math.max(padding, options.viewportHeight - padding - options.menuHeight)
  const top =
    openDownTop + options.menuHeight <= options.viewportHeight - padding
      ? Math.max(padding, openDownTop)
      : openUpTop >= padding
        ? openUpTop
        : Math.max(padding, Math.min(openDownTop, maxTop))
  return { top, left }
}

export function hasAllowNativeContextMenuAttr(target: unknown): boolean {
  if (typeof target !== 'object' || target === null || !('closest' in target)) {
    return false
  }
  const candidate = target as ContextMenuTargetLike
  if (typeof candidate.closest !== 'function') {
    return false
  }
  return Boolean(candidate.closest(`[${ALLOW_NATIVE_CONTEXT_MENU_ATTR}="true"]`))
}

export function handleGlobalContextMenu(event: ContextMenuEventLike): boolean {
  if (event.defaultPrevented) return false
  if (hasAllowNativeContextMenuAttr(event.target)) return false
  event.preventDefault()
  return true
}

export function installGlobalContextMenuGuard(host?: ContextMenuHostLike): () => void {
  const resolvedHost: ContextMenuHostLike | undefined =
    host ?? (typeof window !== 'undefined' ? window : undefined)
  if (!resolvedHost) return () => {}

  const listener = (event: MouseEvent): void => {
    handleGlobalContextMenu(event)
  }

  resolvedHost.addEventListener('contextmenu', listener)
  return () => {
    resolvedHost.removeEventListener('contextmenu', listener)
  }
}

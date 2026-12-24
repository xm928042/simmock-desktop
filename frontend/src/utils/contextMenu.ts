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
  const top =
    openDownTop + options.menuHeight > options.viewportHeight
      ? Math.max(padding, anchor.top - options.menuHeight - gap)
      : Math.max(padding, openDownTop)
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

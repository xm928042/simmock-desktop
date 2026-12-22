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

export type DocumentTheme = 'dark' | 'light'

export const THEME_TRANSITION_CLASS = 'sm-theme-transitioning'
export const THEME_TRANSITION_DURATION_MS = 280
export const THEME_TRANSITION_CLEANUP_MS = 320

export interface ApplyThemeOptions {
  animate?: boolean
  root?: HTMLElement | null
  cleanupMs?: number
}

let themeTransitionTimer: ReturnType<typeof setTimeout> | null = null

export function clearThemeTransitionTimer(): void {
  if (themeTransitionTimer !== null) {
    clearTimeout(themeTransitionTimer)
    themeTransitionTimer = null
  }
}

export function applyThemeToDocument(
  nextTheme: DocumentTheme,
  options: ApplyThemeOptions = {},
): boolean {
  const root =
    options.root !== undefined
      ? options.root
      : typeof document !== 'undefined'
        ? document.documentElement
        : null
  if (!root) return false

  const prevTheme = root.dataset.theme
  const isThemeChange =
    (prevTheme === 'dark' || prevTheme === 'light') && prevTheme !== nextTheme

  // Clear inline startup background set by index.html so html can transition smoothly.
  root.style?.removeProperty?.('background-color')

  if (options.animate === true && isThemeChange) {
    clearThemeTransitionTimer()
    root.classList.add(THEME_TRANSITION_CLASS)
    // Force style recalc so transition properties apply before theme tokens swap.
    void root.offsetHeight
    root.dataset.theme = nextTheme
    root.classList.toggle('dark', nextTheme === 'dark')

    const cleanupMs = options.cleanupMs ?? THEME_TRANSITION_CLEANUP_MS
    const timer = setTimeout(() => {
      themeTransitionTimer = null
      root.classList.remove(THEME_TRANSITION_CLASS)
    }, cleanupMs)
    const timerHandle: unknown = timer
    if (
      typeof timerHandle === 'object' &&
      timerHandle !== null &&
      'unref' in timerHandle &&
      typeof (timerHandle as { unref?: () => void }).unref === 'function'
    ) {
      ;(timerHandle as { unref: () => void }).unref()
    }
    themeTransitionTimer = timer
    return true
  }

  root.dataset.theme = nextTheme
  root.classList.toggle('dark', nextTheme === 'dark')
  return false
}

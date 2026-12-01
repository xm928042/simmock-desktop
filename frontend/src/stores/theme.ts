import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { getPlatformInfo, setWindowThemeBg } from '../services/desktopBridge.ts'
import type { PlatformOS } from '../utils/shortcut.ts'

export type ThemeMode = 'light' | 'dark' | 'system'

function readSavedThemeMode(): ThemeMode {
  if (typeof localStorage !== 'undefined') {
    const saved = localStorage.getItem('simmock.theme')
    if (saved === 'light' || saved === 'dark' || saved === 'system') {
      return saved
    }
  }
  return 'system'
}

function readSystemDark(): boolean {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches
  }
  return false
}

export const useThemeStore = defineStore('theme', () => {
  const mode = ref<ThemeMode>(readSavedThemeMode())
  const systemIsDark = ref<boolean>(readSystemDark())
  const platform = ref<PlatformOS>('macos')
  const keyringFallbackActive = ref<boolean>(false)

  const resolvedTheme = computed<'light' | 'dark'>(() => {
    if (mode.value === 'dark') return 'dark'
    if (mode.value === 'light') return 'light'
    return systemIsDark.value ? 'dark' : 'light'
  })

  function applyDomTheme(resolved: 'light' | 'dark'): void {
    if (typeof document === 'undefined') return
    const root = document.documentElement
    root.dataset.theme = resolved
    if (resolved === 'dark') {
      root.classList.add('dark')
      root.style.backgroundColor = '#17181b'
    } else {
      root.classList.remove('dark')
      root.style.backgroundColor = '#f8fafc'
    }
    void setWindowThemeBg(resolved)
  }

  function setMode(next: ThemeMode): void {
    mode.value = next
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('simmock.theme', next)
    }
    applyDomTheme(resolvedTheme.value)
  }

  function toggleTheme(): void {
    setMode(resolvedTheme.value === 'dark' ? 'light' : 'dark')
  }

  async function init(): Promise<void> {
    applyDomTheme(resolvedTheme.value)
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      const mql = window.matchMedia('(prefers-color-scheme: dark)')
      mql.addEventListener('change', (ev) => {
        systemIsDark.value = ev.matches
        if (mode.value === 'system') {
          applyDomTheme(resolvedTheme.value)
        }
      })
    }
    const info = await getPlatformInfo()
    platform.value = info.os
    keyringFallbackActive.value = info.keyring_fallback_active
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.platform = info.os
    }
  }

  return {
    mode,
    platform,
    keyringFallbackActive,
    resolvedTheme,
    setMode,
    toggleTheme,
    init,
  }
})

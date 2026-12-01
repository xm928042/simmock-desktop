export type PlatformOS = 'macos' | 'windows' | 'linux'

export function detectClientPlatform(): PlatformOS {
  if (typeof document !== 'undefined') {
    const attr = document.documentElement.dataset.platform
    if (attr === 'macos' || attr === 'windows' || attr === 'linux') {
      return attr
    }
  }
  if (typeof navigator !== 'undefined') {
    const ua = navigator.userAgent.toLowerCase()
    if (ua.includes('mac')) return 'macos'
    if (ua.includes('win')) return 'windows'
  }
  return 'linux'
}

export function formatShortcut(key: string, platform?: PlatformOS): string {
  const os = platform ?? detectClientPlatform()
  const normalizedKey =
    key === 'Enter'
      ? os === 'macos'
        ? '↵'
        : 'Enter'
      : key.length === 1
        ? key.toUpperCase()
        : key
  return os === 'macos' ? `⌘${normalizedKey}` : `Ctrl+${normalizedKey}`
}

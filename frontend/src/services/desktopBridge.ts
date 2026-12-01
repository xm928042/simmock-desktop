export interface SidecarConnection {
  port: number
  token: string
  status: string
  last_error?: string | null
}

export interface PlatformInfo {
  os: 'macos' | 'windows' | 'linux'
  keyring_fallback_active: boolean
}

export interface TrayServiceSummary {
  id: number
  name: string
  port: number
  running: boolean
  request_count: number
}

let memoryConnectionOverride: SidecarConnection | null = null
const memorySecretsFallback = new Map<string, Map<string, string>>()

export function setMemoryConnectionOverride(conn: SidecarConnection): void {
  memoryConnectionOverride = { ...conn }
}

export function clearMemoryConnectionOverride(): void {
  memoryConnectionOverride = null
}

export function isTauriRuntime(): boolean {
  const g = globalThis as Record<string, unknown>
  return (
    typeof g.window !== 'undefined' &&
    (Boolean((g as { isTauri?: unknown }).isTauri) ||
      typeof (g as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== 'undefined')
  )
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const mod = await import('@tauri-apps/api/core')
  return mod.invoke<T>(cmd, args)
}

function readViteEnvConn(): SidecarConnection | null {
  try {
    const metaEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env
    const portStr = metaEnv?.VITE_SIDECAR_PORT
    const token = metaEnv?.VITE_SIDECAR_TOKEN
    if (portStr && token) {
      const port = Number(portStr)
      if (Number.isInteger(port) && port > 0) {
        return { port, token, status: 'running', last_error: null }
      }
    }
  } catch {
    // Non-Vite Node environment
  }
  return null
}

function detectBrowserPlatform(): PlatformInfo['os'] {
  const nav = typeof navigator !== 'undefined' ? navigator.userAgent.toLowerCase() : ''
  if (nav.includes('mac')) return 'macos'
  if (nav.includes('win')) return 'windows'
  const nodeProc = (globalThis as { process?: { platform?: string } }).process
  if (nodeProc?.platform === 'darwin') return 'macos'
  if (nodeProc?.platform === 'win32') return 'windows'
  return 'linux'
}

export async function getSidecarConnection(): Promise<SidecarConnection> {
  if (memoryConnectionOverride) {
    return { ...memoryConnectionOverride }
  }
  if (isTauriRuntime()) {
    return tauriInvoke<SidecarConnection>('get_sidecar_connection')
  }
  const viteConn = readViteEnvConn()
  if (viteConn) return viteConn
  return {
    port: 19200,
    token: '',
    status: 'disconnected',
    last_error: 'Sidecar connection not configured',
  }
}

export async function waitForSidecarReady(options: {
  timeoutMs?: number
  pollMs?: number
  getConn?: () => Promise<SidecarConnection>
} = {}): Promise<SidecarConnection> {
  const timeoutMs = options.timeoutMs ?? 25_000
  const pollMs = options.pollMs ?? 150
  const getConn = options.getConn ?? getSidecarConnection
  const deadline = Date.now() + timeoutMs
  let lastSnapshot: SidecarConnection | null = null

  while (Date.now() <= deadline) {
    const conn = await getConn()
    lastSnapshot = conn
    if (conn.status === 'error' || conn.status === 'stopped') {
      throw new Error(conn.last_error || `Sidecar status: ${conn.status}`)
    }
    const readyStatus = conn.status === 'running' || conn.status === 'dev_external'
    if (readyStatus && conn.port > 0 && (conn.token.length > 0 || !isTauriRuntime())) {
      return conn
    }
    if (Date.now() >= deadline) break
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }

  throw new Error(
    lastSnapshot?.last_error ||
      `Timed out waiting for sidecar ready (status=${lastSnapshot?.status ?? 'unknown'}, port=${lastSnapshot?.port ?? 0})`,
  )
}

export async function getPlatformInfo(): Promise<PlatformInfo> {
  if (isTauriRuntime()) {
    return tauriInvoke<PlatformInfo>('get_platform_info')
  }
  return {
    os: detectBrowserPlatform(),
    keyring_fallback_active: false,
  }
}

export async function setWindowThemeBg(theme: 'light' | 'dark'): Promise<void> {
  if (isTauriRuntime()) {
    await tauriInvoke<void>('set_window_theme_bg', { theme })
  }
}

export async function openLogsDir(): Promise<void> {
  if (isTauriRuntime()) {
    await tauriInvoke<void>('open_logs_dir')
  }
}

export async function setSecret(scope: string, key: string, value: string): Promise<boolean> {
  if (isTauriRuntime()) {
    return tauriInvoke<boolean>('set_secret', { scope, key, value })
  }
  let bucket = memorySecretsFallback.get(scope)
  if (!bucket) {
    bucket = new Map<string, string>()
    memorySecretsFallback.set(scope, bucket)
  }
  bucket.set(key, value)
  return false
}

export async function deleteSecret(scope: string, key: string): Promise<void> {
  if (isTauriRuntime()) {
    await tauriInvoke<void>('delete_secret', { scope, key })
    return
  }
  memorySecretsFallback.get(scope)?.delete(key)
}

export async function listSecretKeys(scope: string): Promise<string[]> {
  if (isTauriRuntime()) {
    return tauriInvoke<string[]>('list_secret_keys', { scope })
  }
  const bucket = memorySecretsFallback.get(scope)
  return bucket ? Array.from(bucket.keys()) : []
}

export function clearMemorySecretsFallback(): void {
  memorySecretsFallback.clear()
}

export async function pickFolder(): Promise<string | null> {
  if (isTauriRuntime()) {
    return tauriInvoke<string | null>('pick_folder')
  }
  return null
}

export async function pickFile(filters?: Array<{ name: string; extensions: string[] }>): Promise<string | null> {
  if (isTauriRuntime()) {
    return tauriInvoke<string | null>('pick_file', { filters })
  }
  return null
}

export async function saveFile(defaultName?: string): Promise<string | null> {
  if (isTauriRuntime()) {
    return tauriInvoke<string | null>('save_file', { defaultName })
  }
  return null
}

export async function updateTrayServices(services: TrayServiceSummary[]): Promise<void> {
  if (isTauriRuntime()) {
    await tauriInvoke<void>('update_tray_services', { services })
  }
}

export async function setCloseBehavior(minimizeToTray: boolean): Promise<void> {
  if (isTauriRuntime()) {
    await tauriInvoke<void>('set_close_behavior', { minimizeToTray })
  }
}

import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { hostClient, type HostClient } from '../services/hostClient.ts'
import type { WorkspaceTrafficNotification } from '../types/host.ts'
import { applyThemeToDocument } from '../utils/themeTransition.ts'

export type ActivityModule =
  | 'api_caller'
  | 'mock_service'
  | 'traffic_capture'
  | 'scenarios'
  | 'load'
  | 'bank'
  | 'sync'
export type SettingsModalTab = 'general' | 'capture' | 'keychain' | 'shortcuts'
export type SplitDirection = 'horizontal' | 'vertical'
export type WorkbenchTheme = 'dark' | 'light'
export type WorkbenchLocale = 'zh-CN' | 'en-US'
export type ConfirmDialogTone = 'danger' | 'warning' | 'primary'

export interface ConfirmDialogOptions {
  title: string
  message: string
  detail?: string
  confirmText?: string
  cancelText?: string
  tone?: ConfirmDialogTone
}

export interface ConfirmDialogState {
  title: string
  message: string
  detail: string
  confirmText: string
  cancelText: string
  tone: ConfirmDialogTone
}

export const MAX_LIVE_TRAFFIC = 500
export const SIDEBAR_MIN_WIDTH = 210
export const SIDEBAR_MAX_WIDTH = 440
export const SIDEBAR_DEFAULT_WIDTH = 276
export const SPLIT_MIN_RATIO = 0.25
export const SPLIT_MAX_RATIO = 0.75
export const SPLIT_DEFAULT_RATIO = 0.55
export const TRAFFIC_DRAWER_MIN_HEIGHT = 140
export const TRAFFIC_DRAWER_MAX_HEIGHT = 460
export const TRAFFIC_DRAWER_DEFAULT_HEIGHT = 240
export const WORKBENCH_PREFS_STORAGE_KEY = 'simmock.workbench.prefs'

interface PersistedWorkbenchPrefs {
  sidebarCollapsed: boolean
  sidebarWidth: number
  splitDirection: SplitDirection
  splitDirectionCustomized: boolean
  splitRatio: number
  trafficDrawerHeight: number
  theme: WorkbenchTheme
  locale: WorkbenchLocale
}

export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT_WIDTH
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, Math.round(width)))
}

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return SPLIT_DEFAULT_RATIO
  return Math.max(SPLIT_MIN_RATIO, Math.min(SPLIT_MAX_RATIO, Math.round(ratio * 1000) / 1000))
}

export function clampTrafficDrawerHeight(height: number): number {
  if (!Number.isFinite(height)) return TRAFFIC_DRAWER_DEFAULT_HEIGHT
  return Math.max(
    TRAFFIC_DRAWER_MIN_HEIGHT,
    Math.min(TRAFFIC_DRAWER_MAX_HEIGHT, Math.round(height)),
  )
}

function readPersistedPrefs(): Partial<PersistedWorkbenchPrefs> {
  if (typeof localStorage === 'undefined') return {}
  try {
    const raw = localStorage.getItem(WORKBENCH_PREFS_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const obj = parsed as Record<string, unknown>
    const out: Partial<PersistedWorkbenchPrefs> = {}
    if (typeof obj.sidebarCollapsed === 'boolean') {
      out.sidebarCollapsed = obj.sidebarCollapsed
    }
    if (typeof obj.sidebarWidth === 'number') {
      out.sidebarWidth = clampSidebarWidth(obj.sidebarWidth)
    }
    if (typeof obj.splitDirectionCustomized === 'boolean') {
      out.splitDirectionCustomized = obj.splitDirectionCustomized
    }
    if (
      out.splitDirectionCustomized === true &&
      (obj.splitDirection === 'horizontal' || obj.splitDirection === 'vertical')
    ) {
      out.splitDirection = obj.splitDirection
    }
    if (typeof obj.splitRatio === 'number') {
      out.splitRatio = clampSplitRatio(obj.splitRatio)
    }
    if (typeof obj.trafficDrawerHeight === 'number') {
      out.trafficDrawerHeight = clampTrafficDrawerHeight(obj.trafficDrawerHeight)
    }
    if (obj.theme === 'dark' || obj.theme === 'light') {
      out.theme = obj.theme
    }
    if (obj.locale === 'zh-CN' || obj.locale === 'en-US') {
      out.locale = obj.locale
    }
    return out
  } catch {
    return {}
  }
}

function writePersistedPrefs(prefs: PersistedWorkbenchPrefs): void {
  if (typeof localStorage === 'undefined') return
  try {
    // Allowlist strictly non-sensitive UI preferences only; never persist secrets or traffic.
    const safePayload: PersistedWorkbenchPrefs = {
      sidebarCollapsed: prefs.sidebarCollapsed,
      sidebarWidth: clampSidebarWidth(prefs.sidebarWidth),
      splitDirection: prefs.splitDirection,
      splitDirectionCustomized: prefs.splitDirectionCustomized,
      splitRatio: clampSplitRatio(prefs.splitRatio),
      trafficDrawerHeight: clampTrafficDrawerHeight(prefs.trafficDrawerHeight),
      theme: prefs.theme,
      locale: prefs.locale,
    }
    localStorage.setItem(WORKBENCH_PREFS_STORAGE_KEY, JSON.stringify(safePayload))
  } catch {
    // Ignore restricted WebView / headless storage errors.
  }
}

export const useWorkbenchStore = defineStore('workbench', () => {
  let client: HostClient = hostClient
  let localeListener: ((next: WorkbenchLocale) => void) | null = null

  const initial = readPersistedPrefs()

  const activeModule = ref<ActivityModule>('api_caller')
  const selectedMockApiKey = ref<string | null>(null)
  const selectedMockStubName = ref<string | null>(null)
  const sidebarCollapsed = ref<boolean>(initial.sidebarCollapsed ?? false)
  const sidebarWidth = ref<number>(initial.sidebarWidth ?? SIDEBAR_DEFAULT_WIDTH)
  const splitDirectionCustomized = ref<boolean>(initial.splitDirectionCustomized ?? false)
  const splitDirection = ref<SplitDirection>(initial.splitDirection ?? 'vertical')
  const splitRatio = ref<number>(initial.splitRatio ?? SPLIT_DEFAULT_RATIO)
  const trafficDrawerOpen = ref<boolean>(false)
  const trafficDrawerHeight = ref<number>(
    initial.trafficDrawerHeight ?? TRAFFIC_DRAWER_DEFAULT_HEIGHT,
  )
  const commandPaletteOpen = ref<boolean>(false)
  const importExportModalOpen = ref<boolean>(false)
  const parseErrorDrawerOpen = ref<boolean>(false)
  const settingsModalOpen = ref<boolean>(false)
  const settingsModalTab = ref<SettingsModalTab>('general')
  const createWorkspaceModalOpen = ref<boolean>(false)
  const envManagerModalOpen = ref<boolean>(false)
  const saveToMockModalOpen = ref<boolean>(false)
  const aboutModalOpen = ref<boolean>(false)
  const confirmDialog = ref<ConfirmDialogState | null>(null)
  let confirmResolver: ((accepted: boolean) => void) | null = null

  const hasOpenModal = computed<boolean>(
    () =>
      commandPaletteOpen.value ||
      importExportModalOpen.value ||
      parseErrorDrawerOpen.value ||
      settingsModalOpen.value ||
      createWorkspaceModalOpen.value ||
      envManagerModalOpen.value ||
      saveToMockModalOpen.value ||
      aboutModalOpen.value ||
      confirmDialog.value !== null,
  )

  const theme = ref<WorkbenchTheme>(initial.theme ?? 'dark')
  const locale = ref<WorkbenchLocale>(initial.locale ?? 'zh-CN')

  const liveTraffic = ref<WorkspaceTrafficNotification[]>([])
  const liveTrafficPaused = ref<boolean>(false)
  const bufferedLiveTraffic = ref<WorkspaceTrafficNotification[]>([])
  const pausedDroppedCount = ref<number>(0)

  function persist(): void {
    writePersistedPrefs({
      sidebarCollapsed: sidebarCollapsed.value,
      sidebarWidth: sidebarWidth.value,
      splitDirection: splitDirection.value,
      splitDirectionCustomized: splitDirectionCustomized.value,
      splitRatio: splitRatio.value,
      trafficDrawerHeight: trafficDrawerHeight.value,
      theme: theme.value,
      locale: locale.value,
    })
  }

  function setClient(customClient: HostClient): void {
    client = customClient
  }

  function onLocaleChange(listener: ((next: WorkbenchLocale) => void) | null): void {
    localeListener = listener
  }

  function setActiveModule(mod: ActivityModule): void {
    activeModule.value = mod
  }

  function selectMockApiKey(apiKey: string | null): void {
    selectedMockApiKey.value = apiKey
    selectedMockStubName.value = null
  }

  function selectMockRoute(apiKey: string | null, stubName: string | null = null): void {
    selectedMockApiKey.value = apiKey
    selectedMockStubName.value = stubName
  }

  function toggleSidebar(collapsed?: boolean): void {
    sidebarCollapsed.value = typeof collapsed === 'boolean' ? collapsed : !sidebarCollapsed.value
    persist()
  }

  function setSidebarWidth(width: number): void {
    sidebarWidth.value = clampSidebarWidth(width)
    persist()
  }

  function setSplitDirection(direction: SplitDirection): void {
    splitDirection.value = direction
    splitDirectionCustomized.value = true
    persist()
  }

  function toggleSplitDirection(): void {
    splitDirection.value = splitDirection.value === 'horizontal' ? 'vertical' : 'horizontal'
    splitDirectionCustomized.value = true
    persist()
  }

  function setSplitRatio(ratio: number): void {
    splitRatio.value = clampSplitRatio(ratio)
    persist()
  }

  function toggleTrafficDrawer(open?: boolean): void {
    trafficDrawerOpen.value = typeof open === 'boolean' ? open : !trafficDrawerOpen.value
  }

  function setTrafficDrawerHeight(height: number): void {
    trafficDrawerHeight.value = clampTrafficDrawerHeight(height)
    persist()
  }

  function setCommandPaletteOpen(open: boolean): void {
    commandPaletteOpen.value = open
  }

  function setImportExportModalOpen(open: boolean): void {
    importExportModalOpen.value = open
  }

  function setParseErrorDrawerOpen(open: boolean): void {
    parseErrorDrawerOpen.value = open
  }

  function setSettingsModalOpen(open: boolean): void {
    settingsModalOpen.value = open
  }

  function openSettingsModal(tab: SettingsModalTab = 'general'): void {
    settingsModalTab.value = tab
    settingsModalOpen.value = true
  }

  function setSettingsModalTab(tab: SettingsModalTab): void {
    settingsModalTab.value = tab
  }

  function setCreateWorkspaceModalOpen(open: boolean): void {
    createWorkspaceModalOpen.value = open
  }

  function openCreateWorkspaceModal(): void {
    createWorkspaceModalOpen.value = true
  }

  function closeCreateWorkspaceModal(): void {
    createWorkspaceModalOpen.value = false
  }

  function setEnvManagerModalOpen(open: boolean): void {
    envManagerModalOpen.value = open
  }

  function setSaveToMockModalOpen(open: boolean): void {
    saveToMockModalOpen.value = open
  }

  function setAboutModalOpen(open: boolean): void {
    aboutModalOpen.value = open
  }

  function requestConfirm(options: ConfirmDialogOptions): Promise<boolean> {
    if (confirmResolver) {
      const prev = confirmResolver
      confirmResolver = null
      prev(false)
    }
    confirmDialog.value = {
      title: options.title,
      message: options.message,
      detail: options.detail ?? '',
      confirmText: options.confirmText ?? '',
      cancelText: options.cancelText ?? '',
      tone: options.tone ?? 'danger',
    }
    return new Promise<boolean>((resolve) => {
      confirmResolver = resolve
    })
  }

  function resolveConfirm(accepted: boolean): void {
    confirmDialog.value = null
    const resolver = confirmResolver
    confirmResolver = null
    resolver?.(accepted)
  }

  async function hydratePreferences(): Promise<void> {
    const saved = readPersistedPrefs()
    if (saved.sidebarCollapsed !== undefined) sidebarCollapsed.value = saved.sidebarCollapsed
    if (saved.sidebarWidth !== undefined) sidebarWidth.value = saved.sidebarWidth
    splitDirectionCustomized.value = saved.splitDirectionCustomized ?? false
    splitDirection.value = saved.splitDirection ?? 'vertical'
    if (saved.splitRatio !== undefined) splitRatio.value = saved.splitRatio
    if (saved.trafficDrawerHeight !== undefined) {
      trafficDrawerHeight.value = saved.trafficDrawerHeight
    }
    if (saved.theme !== undefined) theme.value = saved.theme
    if (saved.locale !== undefined) locale.value = saved.locale

    applyThemeToDocument(theme.value, { animate: false })
    localeListener?.(locale.value)
    try {
      await client.setWindowThemeBg(theme.value)
    } catch {
      // Non-fatal in browser preview or headless test environments.
    }
    try {
      await client.setAppLocale(locale.value)
    } catch {
      // Non-fatal in browser preview or headless test environments.
    }
  }

  async function setTheme(nextTheme: WorkbenchTheme): Promise<void> {
    const changed = theme.value !== nextTheme
    theme.value = nextTheme
    applyThemeToDocument(nextTheme, { animate: changed })
    persist()
    try {
      await client.setWindowThemeBg(nextTheme)
    } catch {
      // Non-fatal in browser preview or headless test environments.
    }
  }

  async function toggleTheme(): Promise<void> {
    await setTheme(theme.value === 'dark' ? 'light' : 'dark')
  }

  function setLocale(nextLocale: WorkbenchLocale): void {
    locale.value = nextLocale
    persist()
    localeListener?.(nextLocale)
    void client.setAppLocale(nextLocale).catch(() => {
      // Non-fatal in browser preview or headless test environments.
    })
  }

  function pushTrafficEvent(notif: WorkspaceTrafficNotification): void {
    if (liveTrafficPaused.value) {
      bufferedLiveTraffic.value.unshift(notif)
      if (bufferedLiveTraffic.value.length > MAX_LIVE_TRAFFIC) {
        const overflow = bufferedLiveTraffic.value.length - MAX_LIVE_TRAFFIC
        bufferedLiveTraffic.value.length = MAX_LIVE_TRAFFIC
        pausedDroppedCount.value += overflow
      }
      return
    }
    liveTraffic.value.unshift(notif)
    if (liveTraffic.value.length > MAX_LIVE_TRAFFIC) {
      liveTraffic.value.length = MAX_LIVE_TRAFFIC
    }
  }

  function setLiveTrafficPaused(paused: boolean): void {
    if (!paused && liveTrafficPaused.value) {
      if (bufferedLiveTraffic.value.length > 0) {
        const merged = [...bufferedLiveTraffic.value, ...liveTraffic.value]
        if (merged.length > MAX_LIVE_TRAFFIC) {
          merged.length = MAX_LIVE_TRAFFIC
        }
        liveTraffic.value = merged
      }
      bufferedLiveTraffic.value = []
      pausedDroppedCount.value = 0
    }
    liveTrafficPaused.value = paused
  }

  function clearLiveTraffic(): void {
    liveTraffic.value = []
    bufferedLiveTraffic.value = []
    pausedDroppedCount.value = 0
  }

  return {
    activeModule,
    selectedMockApiKey,
    selectedMockStubName,
    sidebarCollapsed,
    sidebarWidth,
    splitDirection,
    splitDirectionCustomized,
    splitRatio,
    trafficDrawerOpen,
    trafficDrawerHeight,
    commandPaletteOpen,
    importExportModalOpen,
    parseErrorDrawerOpen,
    settingsModalOpen,
    settingsModalTab,
    createWorkspaceModalOpen,
    envManagerModalOpen,
    saveToMockModalOpen,
    aboutModalOpen,
    confirmDialog,
    hasOpenModal,
    theme,
    locale,
    liveTraffic,
    liveTrafficPaused,
    bufferedLiveTraffic,
    pausedDroppedCount,
    setClient,
    onLocaleChange,
    setActiveModule,
    selectMockApiKey,
    selectMockRoute,
    toggleSidebar,
    setSidebarWidth,
    setSplitDirection,
    toggleSplitDirection,
    setSplitRatio,
    toggleTrafficDrawer,
    setTrafficDrawerHeight,
    setCommandPaletteOpen,
    setImportExportModalOpen,
    setParseErrorDrawerOpen,
    setSettingsModalOpen,
    openSettingsModal,
    setSettingsModalTab,
    setCreateWorkspaceModalOpen,
    openCreateWorkspaceModal,
    closeCreateWorkspaceModal,
    setEnvManagerModalOpen,
    setSaveToMockModalOpen,
    setAboutModalOpen,
    requestConfirm,
    resolveConfirm,
    hydratePreferences,
    setTheme,
    toggleTheme,
    setLocale,
    pushTrafficEvent,
    setLiveTrafficPaused,
    clearLiveTraffic,
  }
})

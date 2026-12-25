<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  AlertTriangle,
  Copy,
  FolderPlus,
  Layers,
  Plus,
  RefreshCw,
  Search,
  Send,
  Zap,
} from 'lucide-vue-next'
import CaptureCertGuideModal from './components/capture/CaptureCertGuideModal.vue'
import ApiWorkbenchPane from './components/api/ApiWorkbenchPane.vue'
import DataBankWorkbenchPane from './components/bank/DataBankWorkbenchPane.vue'
import LoadNonLoopbackConfirmModal from './components/load/LoadNonLoopbackConfirmModal.vue'
import LoadRunnerWorkbenchPane from './components/load/LoadRunnerWorkbenchPane.vue'
import MockRoutesSidebar from './components/mock/MockRoutesSidebar.vue'
import MockServiceWorkbenchPane from './components/mock/MockServiceWorkbenchPane.vue'
import CommandPaletteModal from './components/modals/CommandPaletteModal.vue'
import AboutModal from './components/modals/AboutModal.vue'
import ConfirmDialogModal from './components/modals/ConfirmDialogModal.vue'
import CreateWorkspaceModal from './components/modals/CreateWorkspaceModal.vue'
import EnvironmentManagerModal from './components/modals/EnvironmentManagerModal.vue'
import ImportExportModal from './components/modals/ImportExportModal.vue'
import ParseErrorDrawer from './components/modals/ParseErrorDrawer.vue'
import PortConflictDialog from './components/modals/PortConflictDialog.vue'
import SettingsModal from './components/modals/SettingsModal.vue'
import ScenarioWorkbenchPane from './components/scenarios/ScenarioWorkbenchPane.vue'
import SyncWorkbenchPane from './components/sync/SyncWorkbenchPane.vue'
import ActivityRail from './components/workbench/ActivityRail.vue'
import DesktopWindowBar from './components/workbench/DesktopWindowBar.vue'
import RequestCollectionSidebar from './components/workbench/RequestCollectionSidebar.vue'
import StatusBar from './components/workbench/StatusBar.vue'
import TopWorkbenchBar from './components/workbench/TopWorkbenchBar.vue'
import WorkbenchTabStrip from './components/workbench/WorkbenchTabStrip.vue'
import { setLocale as setI18nLocale } from './i18n/index.ts'
import { hostClient, isTauriRuntime } from './services/hostClient.ts'
import { useBankStore } from './stores/bank.ts'
import { useCaptureStore } from './stores/capture.ts'
import { useDebugStore } from './stores/debug.ts'
import { useLoadStore } from './stores/load.ts'
import { useRequestsStore } from './stores/requests.ts'
import { useScenariosStore } from './stores/scenarios.ts'
import { useSyncStore } from './stores/sync.ts'
import { useTabsStore } from './stores/tabs.ts'
import { useTrafficStore } from './stores/traffic.ts'
import { useUndoHistoryStore } from './stores/undoHistory.ts'
import { useWorkbenchStore } from './stores/workbench.ts'
import { useWorkspaceStore } from './stores/workspace.ts'
import type { ProtocolKind, SavedRequestSpec, UnlistenFn } from './types/host.ts'
import { protocolDisplayBadge } from './utils/apiDraft.ts'
import { installGlobalContextMenuGuard } from './utils/contextMenu.ts'
import { formatHostError } from './utils/hostError.ts'
import { detectClientPlatform, formatShortcut, type PlatformOS } from './utils/shortcut.ts'
import type { DesktopMenuAction } from './utils/appMenuModel.ts'
import {
  getSidebarUndoScope,
  isEditableTextElement,
  isInsideMonacoElement,
  shouldHandleGlobalUndoShortcut,
} from './utils/undoStack.ts'
import { formatCaptureUndoLabel } from './utils/captureHelpers.ts'
import { applyThemeToDocument } from './utils/themeTransition.ts'
import {
  setCompletionCaptureVars,
  setCompletionEnvVars,
  setCompletionWorkspaceVars,
} from './utils/tplCompletionProvider.ts'
import { collectWorkspaceVarCatalog } from './utils/varContext.ts'

const { t } = useI18n()
const TrafficCaptureWorkbenchPane = defineAsyncComponent(
  () => import('./components/capture/TrafficCaptureWorkbenchPane.vue'),
)
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()
const requests = useRequestsStore()
const tabs = useTabsStore()
const debug = useDebugStore()
const sync = useSyncStore()
const bank = useBankStore()
const capture = useCaptureStore()
const scenarios = useScenariosStore()
const load = useLoadStore()
const traffic = useTrafficStore()
const undoHistory = useUndoHistoryStore()

let activeInputEl: EventTarget | null = null
let activeInputHasLocalEdits = false

function handleDocumentFocusIn(event: FocusEvent): void {
  activeInputEl = event.target
  activeInputHasLocalEdits = false
}

function handleDocumentInput(event: Event): void {
  if (event.target === activeInputEl && isEditableTextElement(event.target)) {
    activeInputHasLocalEdits = true
  }
}

function handleDocumentFocusOut(event: FocusEvent): void {
  if (event.target === activeInputEl) {
    undoHistory.sealCoalesce(tabs.activeTab?.id)
    activeInputEl = null
    activeInputHasLocalEdits = false
  }
}

watch(
  () => workspace.activeWorkspaceId,
  () => {
    undoHistory.clearAll()
  },
)

watch(
  () => capture.mutationSeq,
  () => {
    activeInputHasLocalEdits = false
  },
)

const welcomeError = ref('')
const reloadingExternal = ref(false)
const clientPlatform = ref<PlatformOS>(detectClientPlatform())

let unmounted = false
let offTabsClosed: (() => void) | null = null
let offContextMenuGuard: (() => void) | null = null
const unlistenFns: UnlistenFn[] = []

const commandShortcut = computed(() => formatShortcut('K'))

const hasWorkbenchSidebar = computed(
  () =>
    Boolean(workspace.activeWorkspaceId) &&
    (workbench.activeModule === 'api_caller' || workbench.activeModule === 'mock_service'),
)

const hasSidebar = computed(
  () => workbench.activeModule === 'traffic_capture' || hasWorkbenchSidebar.value,
)

const SIDEBAR_ANIMATION_FALLBACK_MS = 300
const SIDEBAR_REDUCED_FALLBACK_MS = 140
const sidebarAnimating = ref(false)
let sidebarAnimTimer: ReturnType<typeof setTimeout> | null = null

function clearSidebarAnimTimer(): void {
  if (sidebarAnimTimer !== null) {
    clearTimeout(sidebarAnimTimer)
    sidebarAnimTimer = null
  }
}

function handleSidebarTransitionEnd(event: TransitionEvent): void {
  if (event.target !== event.currentTarget || event.propertyName !== 'width') return
  clearSidebarAnimTimer()
  sidebarAnimating.value = false
}

watch(
  () => workbench.sidebarCollapsed,
  () => {
    if (!hasWorkbenchSidebar.value) {
      clearSidebarAnimTimer()
      sidebarAnimating.value = false
      return
    }
    clearSidebarAnimTimer()
    sidebarAnimating.value = true
    const prefersReduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const fallbackMs = prefersReduced
      ? SIDEBAR_REDUCED_FALLBACK_MS
      : SIDEBAR_ANIMATION_FALLBACK_MS
    sidebarAnimTimer = setTimeout(() => {
      sidebarAnimTimer = null
      sidebarAnimating.value = false
    }, fallbackMs)
  },
)

watch(hasWorkbenchSidebar, (visible) => {
  if (!visible) {
    clearSidebarAnimTimer()
    sidebarAnimating.value = false
  }
})

const showSidebar = computed(() => {
  if (!hasSidebar.value) return false
  if (workbench.activeModule === 'traffic_capture') {
    return capture.showDomainTree
  }
  return !workbench.sidebarCollapsed
})

function handleToggleActiveSidebar(): void {
  if (!hasSidebar.value) return
  if (workbench.activeModule === 'traffic_capture') {
    capture.toggleDomainTree()
  } else {
    workbench.toggleSidebar()
  }
}

const showWelcome = computed(
  () =>
    (workbench.activeModule === 'api_caller' || workbench.activeModule === 'mock_service') &&
    !workspace.activeWorkspaceId &&
    tabs.tabs.length === 0,
)

const externalConflictPaths = computed(() => {
  const conflict = workspace.externalChangeConflict
  if (!conflict) return ''
  return conflict.changed_relative_paths.length > 0
    ? conflict.changed_relative_paths.join(', ')
    : conflict.root_path
})

const quickCreateProtocols: Array<{
  protocol: ProtocolKind
  labelKey: string
  badgeClass: string
  badgeLabel: string
}> = [
  { protocol: 'http', labelKey: 'api.protocolHttp', badgeClass: 'sm-proto-badge--get', badgeLabel: 'HTTP' },
  {
    protocol: 'graphql',
    labelKey: 'api.protocolGraphql',
    badgeClass: 'sm-proto-badge--graphql',
    badgeLabel: 'GQL',
  },
  { protocol: 'sse', labelKey: 'api.protocolSse', badgeClass: 'sm-proto-badge--sse', badgeLabel: 'SSE' },
  {
    protocol: 'websocket',
    labelKey: 'api.protocolWebsocket',
    badgeClass: 'sm-proto-badge--websocket',
    badgeLabel: 'WS',
  },
  { protocol: 'grpc', labelKey: 'api.protocolGrpc', badgeClass: 'sm-proto-badge--grpc', badgeLabel: 'gRPC' },
]

function hasBlockingModalOpen(): boolean {
  return (
    workbench.hasOpenModal ||
    capture.hasOpenModal ||
    Boolean(workspace.portConflict) ||
    Boolean(load.pendingNonLoopbackConfirm)
  )
}

watch(
  () => workbench.locale,
  (nextLocale) => {
    setI18nLocale(nextLocale)
  },
)

watch(
  () => workbench.theme,
  (nextTheme) => {
    applyThemeToDocument(nextTheme, { animate: true })
  },
)

watch(
  () => workspace.snapshotRevision,
  () => {
    const wsId = workspace.activeWorkspaceId
    if (!wsId || !workspace.snapshot) return
    const { syncedTabs } = tabs.reconcileWorkspaceRequests(wsId, requests.activeRequests)
    for (const item of syncedTabs) {
      debug.hydrateFromSavedRequest(item.tabId, item.request)
    }
  },
)

watch(
  () => workspace.activeWorkspaceId,
  (nextWsId, prevWsId) => {
    if (nextWsId !== prevWsId) {
      workbench.selectMockApiKey(null)
      sync.syncFromActiveWorkspace()
      bank.resetForWorkspace()
      scenarios.resetForWorkspace()
      load.resetForWorkspace()
      traffic.resetForWorkspace()
      setCompletionEnvVars([])
      setCompletionWorkspaceVars([])
      setCompletionCaptureVars([])
    }
  },
)

const activeTabExtractVarNames = computed<string[]>(() => {
  const tabId = tabs.activeTabId
  if (!tabId) return []
  const rules = debug.tabStates[tabId]?.extractRules ?? []
  const seen = new Set<string>()
  const names: string[] = []
  for (const rule of rules) {
    const name = rule.variable_name?.trim()
    if (!name || seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  return names
})

watch(
  () => [
    workspace.draftProject,
    workspace.activeEnvSlug,
    workspace.secretKeyCache,
    workbench.selectedMockApiKey,
    activeTabExtractVarNames.value,
  ] as const,
  ([project, envSlug, secretKeys, mockApiKey, extractVars]) => {
    const catalog = collectWorkspaceVarCatalog(project, envSlug, secretKeys, extractVars, mockApiKey)
    setCompletionEnvVars(
      catalog.envVars.map((item) => ({
        key: item.key,
        envName: item.envName,
        isSecret: item.isSecret,
      })),
    )
    setCompletionWorkspaceVars(
      catalog.globalVars.map((item) => ({
        name: item.name,
        description: item.description,
        isSecret: item.isSecret,
      })),
    )
    setCompletionCaptureVars(catalog.interfaceVars.map((item) => item.name))
  },
  { immediate: true, deep: true },
)

function handleQuickCreateRequest(protocol: ProtocolKind): void {
  const wsId = workspace.activeWorkspaceId
  if (!wsId) {
    tabs.openQuickRequestTab(protocol)
    return
  }
  const draft = requests.createDefaultSavedRequest(protocol)
  const port = workspace.activeMockStatus?.port ?? workspace.effectivePort
  if (draft.url.includes('127.0.0.1:9000')) {
    draft.url = draft.url.replace('127.0.0.1:9000', `127.0.0.1:${port}`)
  }
  const beforeTree = requests.captureTreeSnapshot()
  const created = requests.upsertRequest(draft)
  if (created) {
    undoHistory.recordTreeMutation(
      wsId,
      beforeTree,
      requests.captureTreeSnapshot(),
      'undo.createRequest',
    )
    workbench.setActiveModule('api_caller')
    const opened = tabs.openRequestTab(wsId, created)
    tabs.markTabDirty(opened.id, true)
  }
}

function handleCopyFromMockInEmptyState(): void {
  const wsId = workspace.activeWorkspaceId
  if (!wsId || workspace.activeApis.length === 0) return
  const beforeTree = requests.captureTreeSnapshot()
  const copied = requests.copyFromMockApis(workspace.activeApis, workspace.activeBaseUrl)
  if (copied.length > 0) {
    undoHistory.recordTreeMutation(
      wsId,
      beforeTree,
      requests.captureTreeSnapshot(),
      'undo.copyFromMockRoutes',
    )
    const firstTab = tabs.openRequestTab(wsId, copied[0])
    tabs.markTabDirty(firstTab.id, true)
  }
}

async function handleOpenLocalFolder(): Promise<void> {
  welcomeError.value = ''
  if (!isTauriRuntime()) {
    welcomeError.value = t('workbench.browserPreviewPickFolderHint')
    return
  }
  try {
    const picked = await hostClient.pickFolder()
    if (!picked) return
    const prevWorkspaceId = workspace.activeWorkspaceId
    const snap = await workspace.openWorkspace(picked)
    if (snap) {
      if (prevWorkspaceId && prevWorkspaceId !== snap.record.id) {
        tabs.closeWorkspaceTabs(prevWorkspaceId)
      }
      workbench.setActiveModule('api_caller')
    } else if (workspace.lastError) {
      welcomeError.value = formatHostError(workspace.lastError, workbench.locale)
    }
  } catch (err: unknown) {
    welcomeError.value = formatHostError(err, workbench.locale)
  }
}

async function handleOpenFirstRegisteredWorkspace(): Promise<void> {
  welcomeError.value = ''
  const first = workspace.workspaces[0]
  if (!first) return
  const snap = await workspace.selectWorkspace(first.record.id)
  if (snap) {
    workbench.setActiveModule('api_caller')
  } else if (workspace.lastError) {
    welcomeError.value = formatHostError(workspace.lastError, workbench.locale)
  }
}

async function handleAcceptExternalReload(): Promise<void> {
  if (reloadingExternal.value) return
  reloadingExternal.value = true
  try {
    await workspace.acceptExternalReload()
    undoHistory.clearTreeHistory()
  } finally {
    reloadingExternal.value = false
  }
}

function handleDismissExternalReload(): void {
  workspace.dismissExternalReload()
}

async function executeCaptureUndoOrRedo(direction: 'undo' | 'redo'): Promise<void> {
  const translate = (k: string, params?: Record<string, string | number>) =>
    params ? t(k, params) : t(k)
  const res =
    direction === 'undo' ? await capture.undoEntries() : await capture.redoEntries()
  if (!res) {
    if (capture.lastError) {
      undoHistory.showUndoToast(
        'danger',
        t(direction === 'undo' ? 'undo.capturePersistFailed' : 'undo.captureRedoPersistFailed'),
        4000,
      )
    }
    return
  }
  if (!res.performed || !res.action_kind) return
  const actionLabel = formatCaptureUndoLabel(
    {
      action_kind: res.action_kind,
      affected_count: res.affected_count,
      host: res.host,
    },
    translate,
  )
  undoHistory.showUndoToast(
    'info',
    t(direction === 'undo' ? 'undo.undoneToast' : 'undo.redoneToast', { action: actionLabel }),
  )
}

function handleGlobalKeyDown(event: KeyboardEvent): void {
  if (workbench.activeModule === 'api_caller' || workbench.activeModule === 'traffic_capture') {
    const undoDir = shouldHandleGlobalUndoShortcut({
      key: event.key,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      isComposing: event.isComposing,
      hasBlockingModal: hasBlockingModalOpen(),
      inMonaco: isInsideMonacoElement(event.target),
      inEditableTextControl: isEditableTextElement(event.target),
      activeInputHasLocalEdits:
        event.target === activeInputEl && activeInputHasLocalEdits,
    })
    if (undoDir) {
      if (workbench.activeModule === 'traffic_capture') {
        const canRun = undoDir === 'undo' ? capture.canUndo : capture.canRedo
        if (canRun) {
          event.preventDefault()
          void executeCaptureUndoOrRedo(undoDir)
        }
        return
      }
      const sidebarScope = getSidebarUndoScope(event.target)
      const opts = {
        activeTabId: tabs.activeTab?.id ?? null,
        focusInSidebar: sidebarScope !== null,
        sidebarScope: sidebarScope ?? undefined,
        translate: (k: string, params?: Record<string, string | number>) =>
          params ? t(k, params) : t(k),
      }
      if (undoHistory.getNextAction(undoDir, opts)) {
        event.preventDefault()
        if (undoDir === 'undo') {
          void undoHistory.executeUndo(opts)
        } else {
          void undoHistory.executeRedo(opts)
        }
      }
      return
    }
  }

  const isMod = event.metaKey || event.ctrlKey
  if (!isMod) return

  const key = event.key.toLowerCase()
  const inEditableOrMonaco =
    event.isComposing ||
    isInsideMonacoElement(event.target) ||
    isEditableTextElement(event.target)
  if (event.shiftKey && !event.altKey && !hasBlockingModalOpen() && !inEditableOrMonaco) {
    if (key === 'c') {
      event.preventDefault()
      workbench.setActiveModule('traffic_capture')
      return
    }
    if (key === 'p') {
      event.preventDefault()
      void capture.toggleProxy().then((ok) => {
        if (!ok && capture.lastError && workbench.activeModule !== 'traffic_capture') {
          undoHistory.showUndoToast('danger', formatHostError(capture.lastError, workbench.locale), 4000)
        }
      })
      return
    }
    if (key === 'y') {
      event.preventDefault()
      void capture.setSystemProxy(!capture.status.system_proxy_enabled).then((ok) => {
        if (!ok && capture.lastError && workbench.activeModule !== 'traffic_capture') {
          undoHistory.showUndoToast('danger', formatHostError(capture.lastError, workbench.locale), 4000)
        }
      })
      return
    }
    if (key === 'b') {
      event.preventDefault()
      void capture.setBreakpointsEnabled(!capture.status.breakpoints_enabled).then((ok) => {
        if (!ok && capture.lastError && workbench.activeModule !== 'traffic_capture') {
          undoHistory.showUndoToast('danger', formatHostError(capture.lastError, workbench.locale), 4000)
        }
      })
      return
    }
  }

  if (key === ',') {
    if (capture.hasOpenModal) return
    event.preventDefault()
    workbench.setSettingsModalOpen(!workbench.settingsModalOpen)
    return
  }

  if (key === '\\') {
    event.preventDefault()
    handleToggleActiveSidebar()
    return
  }

  if (key === 'k') {
    if (capture.hasOpenModal) return
    event.preventDefault()
    workbench.setCommandPaletteOpen(!workbench.commandPaletteOpen)
    return
  }

  if (key === 'j') {
    if (capture.hasOpenModal) return
    event.preventDefault()
    workbench.toggleTrafficDrawer()
    return
  }

  if (key === 'n') {
    if (hasBlockingModalOpen()) return
    event.preventDefault()
    handleQuickCreateRequest('http')
    return
  }

  if (key === 'q' && clientPlatform.value !== 'macos' && !event.shiftKey && !event.altKey) {
    event.preventDefault()
    void hostClient.appQuit().catch(() => {})
    return
  }

  if (key === 'w') {
    if (hasBlockingModalOpen()) return
    const active = tabs.activeTab
    if (!active || active.pinned) return
    event.preventDefault()
    tabs.closeTab(active.id)
  }
}

async function executeMenuUndoOrRedo(direction: 'undo' | 'redo'): Promise<void> {
  const active = document.activeElement
  const hasLocalInputEdits =
    isEditableTextElement(active) &&
    (active !== activeInputEl || activeInputHasLocalEdits)
  if (isInsideMonacoElement(active) || hasLocalInputEdits) {
    try {
      document.execCommand(direction)
    } catch {
      // Ignore unsupported execCommand fallbacks.
    }
    return
  }
  if (workbench.activeModule === 'traffic_capture') {
    const canRun = direction === 'undo' ? capture.canUndo : capture.canRedo
    if (canRun) {
      await executeCaptureUndoOrRedo(direction)
    }
    return
  }
  if (workbench.activeModule === 'api_caller') {
    const sidebarScope = getSidebarUndoScope(active)
    const opts = {
      activeTabId: tabs.activeTab?.id ?? null,
      focusInSidebar: sidebarScope !== null,
      sidebarScope: sidebarScope ?? undefined,
      translate: (k: string, params?: Record<string, string | number>) =>
        params ? t(k, params) : t(k),
    }
    if (undoHistory.getNextAction(direction, opts)) {
      if (direction === 'undo') {
        await undoHistory.executeUndo(opts)
      } else {
        await undoHistory.executeRedo(opts)
      }
    }
  }
}

async function handleDesktopMenuAction(action: DesktopMenuAction): Promise<void> {
  switch (action) {
    case 'edit_undo':
      await executeMenuUndoOrRedo('undo')
      return
    case 'edit_redo':
      await executeMenuUndoOrRedo('redo')
      return
    case 'edit_cut':
      try {
        document.execCommand('cut')
      } catch {
        // Ignore unsupported execCommand fallbacks.
      }
      return
    case 'edit_copy':
      try {
        document.execCommand('copy')
      } catch {
        // Ignore unsupported execCommand fallbacks.
      }
      return
    case 'edit_paste': {
      const active = document.activeElement
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
        try {
          const text = await navigator.clipboard.readText()
          const start = active.selectionStart ?? active.value.length
          const end = active.selectionEnd ?? active.value.length
          active.setRangeText(text, start, end, 'end')
          active.dispatchEvent(new Event('input', { bubbles: true }))
          return
        } catch {
          // Fall back to execCommand when clipboard readText is blocked.
        }
      }
      try {
        document.execCommand('paste')
      } catch {
        // Ignore unsupported execCommand fallbacks.
      }
      return
    }
    case 'edit_select_all': {
      const active = document.activeElement
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
        active.select()
        return
      }
      try {
        document.execCommand('selectAll')
      } catch {
        // Ignore unsupported execCommand fallbacks.
      }
      return
    }
    case 'toggle_theme':
      await workbench.toggleTheme()
      return
    case 'open_logs_dir':
      try {
        await hostClient.openLogsDir()
      } catch {
        // Non-fatal in browser preview environments.
      }
      return
    case 'open_shortcuts':
      workbench.openSettingsModal('shortcuts')
      return
    case 'open_about':
      workbench.setAboutModalOpen(true)
      return
    case 'app_quit':
      try {
        await hostClient.appQuit()
      } catch {
        // Non-fatal in browser preview environments.
      }
      return
    case 'window_minimize':
    case 'window_toggle_maximize':
    case 'window_close':
      return
    default:
      await handleMenuAction(action)
      break
  }
}

async function handleMenuAction(action: string): Promise<void> {
  switch (action) {
    case 'settings':
      workbench.openSettingsModal('general')
      break
    case 'new_request':
      if (!hasBlockingModalOpen()) handleQuickCreateRequest('http')
      break
    case 'open_folder':
      await handleOpenLocalFolder()
      break
    case 'import_export':
      workbench.setImportExportModalOpen(true)
      break
    case 'command_palette':
      workbench.setCommandPaletteOpen(true)
      break
    case 'toggle_sidebar':
      handleToggleActiveSidebar()
      break
    case 'toggle_traffic':
      workbench.toggleTrafficDrawer()
      break
    case 'toggle_mock': {
      if (!workspace.activeWorkspaceId) break
      if (workspace.activeMockStatus?.running) {
        await workspace.stopMock()
      } else {
        await workspace.startMock()
      }
      break
    }
    case 'capture_open_module':
      workbench.setActiveModule('traffic_capture')
      break
    case 'capture_toggle_proxy':
      await capture.toggleProxy()
      break
    case 'capture_toggle_system_proxy':
      await capture.setSystemProxy(!capture.status.system_proxy_enabled)
      break
    case 'capture_toggle_recording':
      await capture.toggleRecording()
      break
    case 'capture_toggle_breakpoints':
      await capture.setBreakpointsEnabled(!capture.status.breakpoints_enabled)
      break
    case 'capture_resume_all':
      await capture.resumeAllIntercepts()
      break
    case 'capture_clear':
      await capture.clearEntries()
      break
    case 'capture_cert_guide':
      workbench.setActiveModule('traffic_capture')
      capture.certGuideOpen = true
      break
    case 'capture_settings':
      workbench.openSettingsModal('capture')
      break
    default:
      break
  }
}

async function registerHostListeners(): Promise<void> {
  try {
    const unlistenTraffic = await hostClient.onMockTraffic((notif) => {
      workbench.pushTrafficEvent(notif)
    })
    if (unmounted) {
      unlistenTraffic()
    } else {
      unlistenFns.push(unlistenTraffic)
    }
  } catch {
    // Non-fatal outside Tauri runtime.
  }

  try {
    const unlistenChanged = await hostClient.onWorkspaceChanged((notif) => {
      void workspace.handleExternalWorkspaceChanged(notif)
    })
    if (unmounted) {
      unlistenChanged()
    } else {
      unlistenFns.push(unlistenChanged)
    }
  } catch {
    // Non-fatal outside Tauri runtime.
  }

  try {
    const unlistenMenu = await hostClient.onMenuAction((evt) => {
      void handleMenuAction(evt.action)
    })
    if (unmounted) {
      unlistenMenu()
    } else {
      unlistenFns.push(unlistenMenu)
    }
  } catch {
    // Non-fatal outside Tauri runtime.
  }
}

onMounted(async () => {
  if (typeof document !== 'undefined' && document.documentElement && !document.documentElement.dataset.platform) {
    document.documentElement.dataset.platform = detectClientPlatform()
  }
  window.addEventListener('keydown', handleGlobalKeyDown)
  document.addEventListener('focusin', handleDocumentFocusIn, true)
  document.addEventListener('input', handleDocumentInput, true)
  document.addEventListener('focusout', handleDocumentFocusOut, true)
  offContextMenuGuard = installGlobalContextMenuGuard(window)
  offTabsClosed = tabs.onTabsClosed((closedTabIds) => {
    for (const tabId of closedTabIds) {
      debug.disposeTabState(tabId)
      undoHistory.disposeTab(tabId)
    }
  })
  workbench.onLocaleChange((nextLocale) => {
    setI18nLocale(nextLocale)
  })

  await workbench.hydratePreferences()
  applyThemeToDocument(workbench.theme, { animate: false })
  setI18nLocale(workbench.locale)

  try {
    const platform = await hostClient.getPlatformInfo()
    clientPlatform.value = platform.os
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.dataset.platform = platform.os
    }
  } catch {
    // Fallback to navigator detection in shortcut helper.
  }

  await registerHostListeners()
  void capture.hydrate()
  void capture.subscribeEvents()

  const list = await workspace.refreshWorkspaces()
  await workspace.refreshMockStatuses()
  if (!unmounted && !workspace.activeWorkspaceId && list.length > 0) {
    await workspace.selectWorkspace(list[0].record.id)
  }
})

onBeforeUnmount(() => {
  unmounted = true
  clearSidebarAnimTimer()
  window.removeEventListener('keydown', handleGlobalKeyDown)
  document.removeEventListener('focusin', handleDocumentFocusIn, true)
  document.removeEventListener('input', handleDocumentInput, true)
  document.removeEventListener('focusout', handleDocumentFocusOut, true)
  offContextMenuGuard?.()
  offContextMenuGuard = null
  offTabsClosed?.()
  offTabsClosed = null
  capture.unsubscribeEvents()
  workbench.onLocaleChange(null)
  while (unlistenFns.length > 0) {
    const dispose = unlistenFns.pop()
    try {
      dispose?.()
    } catch {
      // Ignore cleanup errors.
    }
  }
})

function badgeForRequest(req: SavedRequestSpec) {
  return protocolDisplayBadge(req.protocol, req.method)
}
</script>

<template>
  <div class="sm-workbench-shell" data-testid="workbench-shell">
    <!-- Zone 0: Integrated Frameless Title + Menu Bar (Windows & Linux only) -->
    <DesktopWindowBar
      v-if="clientPlatform !== 'macos'"
      :has-sidebar="hasSidebar"
      :sidebar-visible="showSidebar"
      @action="handleDesktopMenuAction"
    />

    <!-- Zone 1: Top Workbench Bar -->
    <TopWorkbenchBar />

    <!-- Non-blocking Workspace Parse Error Banner (surfaces critical errors above bottom status bar) -->
    <div
      v-if="workspace.parseErrors.length > 0"
      class="parse-error-banner"
      role="alert"
      data-testid="parse-error-banner"
    >
      <div class="conflict-copy">
        <AlertTriangle :size="15" class="conflict-icon" />
        <div class="conflict-text">
          <strong class="conflict-title">
            {{ t('workbench.parseErrorBannerTitle', { n: workspace.parseErrors.length }) }}
          </strong>
        </div>
      </div>
      <div class="conflict-actions">
        <button
          type="button"
          class="sm-btn sm-btn--sm sm-btn--danger"
          data-testid="parse-error-banner-open"
          @click="workbench.setParseErrorDrawerOpen(true)"
        >
          <span>{{ t('workbench.parseErrorBannerAction') }}</span>
        </button>
      </div>
    </div>

    <!-- Non-blocking External Disk Change Draft Conflict Banner -->
    <div
      v-if="workspace.externalChangeConflict"
      class="external-conflict-banner"
      role="alert"
      data-testid="external-conflict-banner"
    >
      <div class="conflict-copy">
        <AlertTriangle :size="15" class="conflict-icon" />
        <div class="conflict-text">
          <strong class="conflict-title">{{ t('workbench.externalReloadTitle') }}</strong>
          <span class="conflict-desc">
            {{ t('workbench.externalReloadDesc', { paths: externalConflictPaths }) }}
          </span>
        </div>
      </div>
      <div class="conflict-actions">
        <button
          type="button"
          class="sm-btn sm-btn--sm sm-btn--primary"
          :disabled="reloadingExternal"
          data-testid="external-reload-accept"
          @click="handleAcceptExternalReload"
        >
          <RefreshCw :size="12" />
          <span>{{ t('workbench.externalReloadAccept') }}</span>
        </button>
        <button
          type="button"
          class="sm-btn sm-btn--sm"
          :disabled="reloadingExternal"
          data-testid="external-reload-keep"
          @click="handleDismissExternalReload"
        >
          <span>{{ t('workbench.externalReloadKeep') }}</span>
        </button>
      </div>
    </div>

    <!-- Zones 2, 3 & 4: Activity Rail + Collapsible Collection Sidebar + Main Canvas -->
    <div class="sm-workbench-body">
      <ActivityRail :show-sidebar-toggle="hasSidebar" />

      <div
        v-if="hasWorkbenchSidebar"
        class="sm-sidebar-slot"
        :class="{
          'is-collapsed': workbench.sidebarCollapsed,
          'is-animating': sidebarAnimating,
        }"
        :style="{ '--sm-sidebar-w': `${workbench.sidebarWidth}px` }"
        :inert="workbench.sidebarCollapsed || undefined"
        :aria-hidden="workbench.sidebarCollapsed ? 'true' : undefined"
        data-testid="workbench-sidebar-slot"
        data-sm-motion-preserve
        @transitionend="handleSidebarTransitionEnd"
      >
        <div class="sm-sidebar-slot-inner" data-sm-motion-preserve>
          <RequestCollectionSidebar v-if="workbench.activeModule === 'api_caller'" />
          <MockRoutesSidebar v-else-if="workbench.activeModule === 'mock_service'" />
        </div>
      </div>

      <main class="sm-workbench-main" data-testid="workbench-main">
        <!-- Three-Way Sync & Conflict Diff Workbench -->
        <SyncWorkbenchPane v-if="workbench.activeModule === 'sync'" />

        <!-- Data Bank Manager Workbench -->
        <DataBankWorkbenchPane v-else-if="workbench.activeModule === 'bank'" />

        <!-- Three-Phase Scenario Orchestration Workbench -->
        <ScenarioWorkbenchPane v-else-if="workbench.activeModule === 'scenarios'" />

        <!-- Load Runner Module -->
        <LoadRunnerWorkbenchPane v-else-if="workbench.activeModule === 'load'" />

        <!-- HTTP/HTTPS Traffic Capture Workbench (independent of active workspace) -->
        <TrafficCaptureWorkbenchPane v-else-if="workbench.activeModule === 'traffic_capture'" />

        <!-- Welcome Onboarding Screen (No Active Workspace & No Open Tabs) -->
        <section v-else-if="showWelcome" class="welcome-pane sm-scroll" data-testid="welcome-pane">
          <div class="welcome-card">
            <div class="welcome-badge">
              <Layers :size="24" />
            </div>
            <h1 class="welcome-title">{{ t('workbench.workspaceEmptyTitle') }}</h1>
            <p class="welcome-desc">{{ t('workbench.workspaceEmptyDesc') }}</p>
            <p class="welcome-hint">{{ t('workbench.workspaceEmptyHint') }}</p>

            <div v-if="welcomeError" class="sm-alert sm-alert--danger welcome-error">
              <AlertTriangle :size="14" />
              <span>{{ welcomeError }}</span>
            </div>

            <div class="welcome-actions">
              <button
                type="button"
                class="sm-btn sm-btn--primary"
                data-testid="welcome-create-workspace"
                @click="workbench.openCreateWorkspaceModal()"
              >
                <FolderPlus :size="14" />
                <span>{{ t('workbench.workspaceCreate') }}</span>
              </button>
              <button
                v-if="workspace.workspaces.length > 0"
                type="button"
                class="sm-btn"
                data-testid="welcome-open-demo"
                @click="handleOpenFirstRegisteredWorkspace"
              >
                <Layers :size="14" />
                <span>{{ t('workbench.openDemoWorkspace') }}</span>
              </button>
              <button
                type="button"
                class="sm-btn"
                data-testid="welcome-quick-request"
                @click="tabs.openQuickRequestTab('http')"
              >
                <Zap :size="14" />
                <span>{{ t('workbench.quickRequest') }}</span>
              </button>
            </div>

            <div class="welcome-shortcut-row">
              <button
                type="button"
                class="sm-btn sm-btn--ghost sm-btn--sm"
                @click="workbench.setCommandPaletteOpen(true)"
              >
                <Search :size="13" />
                <span>{{ t('workbench.commandSearch') }}</span>
                <kbd class="sm-kbd">{{ commandShortcut }}</kbd>
              </button>
            </div>
          </div>
        </section>

        <!-- Standalone Mock Service Workbench -->
        <MockServiceWorkbenchPane
          v-else-if="workbench.activeModule === 'mock_service' && workspace.activeWorkspaceId"
        />

        <!-- Active Workspace or Open Request Tabs (API Caller) -->
        <template v-else>
          <WorkbenchTabStrip />

          <ApiWorkbenchPane v-if="tabs.activeTab" />

          <!-- Workspace Ready Empty State (Workspace Open, Zero Open Tabs) -->
          <section
            v-else
            class="workspace-empty-pane sm-scroll"
            data-testid="workspace-empty-tabs"
          >
            <div class="workspace-empty-card">
              <div class="empty-header">
                <Send :size="24" class="empty-icon" />
                <h2 class="empty-title">{{ t('api.noActiveTabTitle') }}</h2>
                <p class="empty-desc">{{ t('api.noActiveTabDesc') }}</p>
              </div>

              <div class="protocol-quick-grid">
                <button
                  v-for="item in quickCreateProtocols"
                  :key="item.protocol"
                  type="button"
                  class="protocol-quick-btn"
                  @click="handleQuickCreateRequest(item.protocol)"
                >
                  <span class="sm-proto-badge" :class="item.badgeClass">
                    {{ item.badgeLabel }}
                  </span>
                  <span class="protocol-quick-label">
                    <Plus :size="12" />
                    <span>{{ t(item.labelKey) }}</span>
                  </span>
                </button>
              </div>

              <div
                v-if="requests.activeRequests.length === 0 && workspace.activeApis.length > 0"
                class="empty-secondary-actions"
              >
                <button
                  type="button"
                  class="sm-btn"
                  @click="handleCopyFromMockInEmptyState"
                >
                  <Copy :size="14" />
                  <span>{{ t('workbench.copyFromMockRoutes') }}</span>
                </button>
              </div>

              <div v-if="requests.activeRequests.length > 0" class="recent-apis-block">
                <div class="recent-apis-heading">{{ t('workbench.commandGroupRequests') }}</div>
                <div class="recent-apis-list">
                  <button
                    v-for="req in requests.activeRequests.slice(0, 6)"
                    :key="req.id"
                    type="button"
                    class="recent-api-chip"
                    @click="
                      workspace.activeWorkspaceId &&
                        tabs.openRequestTab(workspace.activeWorkspaceId, req)
                    "
                  >
                    <span
                      class="sm-proto-badge sm-proto-badge--sm"
                      :class="`sm-proto-badge--${badgeForRequest(req).tone}`"
                    >
                      {{ badgeForRequest(req).label }}
                    </span>
                    <span class="recent-api-name">{{ req.name || req.url }}</span>
                    <span class="recent-api-path sm-mono">{{ req.url }}</span>
                  </button>
                </div>
              </div>
            </div>
          </section>
        </template>
      </main>
    </div>

    <!-- Zone 5: Bottom Status Bar & Collapsible Live Traffic Drawer -->
    <StatusBar />

    <!-- Global Modals & Drawers -->
    <CreateWorkspaceModal />
    <PortConflictDialog />
    <ParseErrorDrawer />
    <CommandPaletteModal />
    <SettingsModal />
    <AboutModal />
    <ImportExportModal />
    <EnvironmentManagerModal />
    <LoadNonLoopbackConfirmModal />
    <ConfirmDialogModal />
    <CaptureCertGuideModal />

    <div
      v-if="undoHistory.toast"
      class="undo-toast"
      :class="`undo-toast--${undoHistory.toast.tone}`"
      role="status"
      aria-live="polite"
      data-testid="undo-toast"
    >
      {{ undoHistory.toast.text }}
    </div>
  </div>
</template>

<style scoped>
.parse-error-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 7px 14px;
  background: var(--sm-wb-danger-soft);
  border-bottom: 1px solid var(--sm-wb-danger-border);
  color: var(--sm-wb-danger);
  flex-shrink: 0;
}

.external-conflict-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 14px;
  background: var(--sm-wb-warning-soft);
  border-bottom: 1px solid var(--sm-wb-warning-border);
  color: var(--sm-wb-warning);
  flex-shrink: 0;
}

.conflict-copy {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 auto;
}

.conflict-icon {
  flex-shrink: 0;
}

.conflict-text {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  font-size: 12px;
  line-height: 1.4;
}

.conflict-title {
  font-weight: 600;
  white-space: nowrap;
}

.conflict-desc {
  color: var(--sm-wb-text-regular);
  word-break: break-all;
}

.conflict-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.welcome-pane,
.workspace-empty-pane {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 28px 24px;
  background: var(--sm-wb-bg);
}

.welcome-card,
.workspace-empty-card {
  width: 100%;
  max-width: 620px;
  padding: 28px 30px;
  border-radius: var(--sm-wb-radius-lg);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 12px;
}

.welcome-badge {
  width: 48px;
  height: 48px;
  border-radius: var(--sm-wb-radius-lg);
  background: var(--sm-wb-accent-soft);
  border: 1px solid var(--sm-wb-accent-border);
  color: var(--sm-wb-accent);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.welcome-title,
.empty-title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.welcome-desc,
.empty-desc {
  margin: 0;
  max-width: 480px;
  font-size: 13px;
  line-height: 1.6;
  color: var(--sm-wb-text-secondary);
}

.welcome-hint {
  margin: 0;
  font-size: 12px;
  color: var(--sm-wb-text-muted);
}

.welcome-error {
  width: 100%;
  text-align: left;
}

.welcome-actions,
.empty-secondary-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 8px;
  margin-top: 6px;
}

.welcome-shortcut-row {
  margin-top: 4px;
}

.empty-header {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}

.empty-icon {
  color: var(--sm-wb-accent);
}

.protocol-quick-grid {
  width: 100%;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(104px, 1fr));
  gap: 8px;
  margin-top: 6px;
}

.protocol-quick-btn {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 10px 8px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  color: var(--sm-wb-text-regular);
  font-size: 12px;
  cursor: pointer;
  transition:
    background var(--sm-wb-ease),
    border-color var(--sm-wb-ease),
    color var(--sm-wb-ease);
}

.protocol-quick-btn:hover {
  background: var(--sm-wb-hover);
  border-color: var(--sm-wb-accent-border);
  color: var(--sm-wb-text);
}

.protocol-quick-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-weight: 500;
}

.recent-apis-block {
  width: 100%;
  margin-top: 8px;
  padding-top: 14px;
  border-top: 1px solid var(--sm-wb-border-subtle);
  display: flex;
  flex-direction: column;
  gap: 8px;
  text-align: left;
}

.recent-apis-heading {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--sm-wb-text-muted);
}

.recent-apis-list {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 6px;
}

.recent-api-chip {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 6px 8px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  color: var(--sm-wb-text-regular);
  font-size: 12px;
  cursor: pointer;
  text-align: left;
  transition:
    background var(--sm-wb-ease),
    border-color var(--sm-wb-ease);
}

.recent-api-chip:hover {
  background: var(--sm-wb-hover);
  border-color: var(--sm-wb-border-strong);
}

.recent-api-name {
  font-weight: 500;
  color: var(--sm-wb-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.recent-api-path {
  margin-left: auto;
  font-size: 11px;
  color: var(--sm-wb-text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.undo-toast {
  position: fixed;
  left: 50%;
  bottom: 40px;
  transform: translateX(-50%);
  z-index: var(--sm-wb-z-toast);
  max-width: min(460px, calc(100vw - 32px));
  padding: 6px 14px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border-strong);
  background: var(--sm-wb-elevated);
  color: var(--sm-wb-text);
  box-shadow: var(--sm-wb-shadow-popover);
  font-size: 12px;
  font-weight: 500;
  pointer-events: none;
}

.undo-toast--danger {
  border-color: var(--sm-wb-danger-border);
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
}
</style>

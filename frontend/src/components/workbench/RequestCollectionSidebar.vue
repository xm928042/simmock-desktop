<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  List,
  MoreHorizontal,
  Pencil,
  Plus,
  Save,
  Search,
  Trash2,
  X,
  Zap,
} from 'lucide-vue-next'
import { hostClient } from '../../services/hostClient.ts'
import { useDebugStore } from '../../stores/debug.ts'
import { useRequestsStore } from '../../stores/requests.ts'
import { useTabsStore } from '../../stores/tabs.ts'
import { useUndoHistoryStore } from '../../stores/undoHistory.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type { DebugHistoryRecord, ProtocolKind, SavedRequestSpec } from '../../types/host.ts'
import {
  parseQueryParamsFromUrl,
  protocolDisplayBadge,
} from '../../utils/apiDraft.ts'
import { formatDurationMs } from '../../utils/durationFormat.ts'
import {
  computeContextMenuPosition,
  computeFloatingMenuPosition,
  measureMenuNaturalSize,
} from '../../utils/contextMenu.ts'
import { formatHostError } from '../../utils/hostError.ts'
import { formatShortcut } from '../../utils/shortcut.ts'
import {
  buildHistoryTabTitle,
  buildHistoryTooltip,
  formatHistoryFullTime,
  formatHistoryShortId,
  formatHistoryTime,
  inferBodyModeFromContentType,
  isMaskedSecretPlaceholder,
  parseHistorySnapshot,
  type HistoryDayGroupKey,
} from '../../utils/historyHelpers.ts'
import {
  buildCollectionHoverSummary,
  formatCompactBytes,
  parseHistoryErrorSummary,
  type SidebarHoverCardPayload,
  type SidebarHoverRect,
} from '../../utils/sidebarHoverCard.ts'
import { normalizeBodyMode } from '../../utils/httpDebugHelpers.ts'
import { httpMethodTone, protocolTone, type SmSelectOption } from '../../utils/selectMenu.ts'
import SmSelect from '../common/SmSelect.vue'
import SidebarItemHoverCard from './SidebarItemHoverCard.vue'
import {
  buildRequestCollectionTree,
  flattenRequestTree,
  generateUniqueDirectoryPath,
  isSameOrDescendantDir,
  leafDirectoryName,
  normalizeDirectoryPath,
  parentDirectoryPath,
  type FlattenedTreeRow,
} from '../../utils/requestTree.ts'

type ProtocolFilter = 'all' | ProtocolKind
type SidebarView = 'collections' | 'history'

interface HistoryListItem {
  rec: DebugHistoryRecord
  urlLabel: string
  timeLabel: string
  fullTime: string
  shortId: string
  requestId: string | null
  tooltip: string
}

interface HistoryDayGroup {
  key: HistoryDayGroupKey
  label: string
  items: HistoryListItem[]
}

interface TreeDragPayload {
  kind: 'dir' | 'request'
  isRoot: boolean
  dirPath: string
  requestId: string
  label: string
  badgeLabel: string
  badgeTone: string
  startX: number
  startY: number
  currentX: number
  currentY: number
  active: boolean
}

interface TreeDropTarget {
  kind: 'dir' | 'root_group' | 'request' | 'root'
  dirPath: string
  requestId: string
  position: 'before' | 'inside' | 'after'
  invalid: boolean
}

interface DirActionMenuState {
  dirPath: string
  isRoot: boolean
  mode: 'pointer' | 'anchor'
  anchorLeft: number
  anchorTop: number
  anchorBottom: number
  top: number
  left: number
}

interface RequestActionMenuState {
  request: SavedRequestSpec
  mode: 'pointer' | 'anchor'
  anchorLeft: number
  anchorTop: number
  anchorBottom: number
  top: number
  left: number
}

const DRAG_THRESHOLD_PX = 5
const HOVER_EXPAND_MS = 450
const AUTO_SCROLL_EDGE_PX = 24
const AUTO_SCROLL_STEP_PX = 8
const BODY_DRAGGING_CLASS = 'sm-tree-dragging-active'
const DIR_MENU_WIDTH_PX = 160
const DIR_MENU_EST_HEIGHT_PX = 184
const REQ_MENU_EST_HEIGHT_PX = 120

const { t } = useI18n()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()
const requests = useRequestsStore()
const tabs = useTabsStore()
const debug = useDebugStore()
const undoHistory = useUndoHistoryStore()

function recordTreeChange(
  before: ReturnType<typeof requests.captureTreeSnapshot>,
  labelKey: string,
): void {
  if (!workspace.activeWorkspaceId) return
  undoHistory.recordTreeMutation(
    workspace.activeWorkspaceId,
    before,
    requests.captureTreeSnapshot(),
    labelKey,
  )
}

const sidebarView = ref<SidebarView>('collections')
const historyRecords = ref<DebugHistoryRecord[]>([])
const historyLoading = ref(false)
const historySearch = ref('')
const historyMethodFilter = ref<string>('ALL')
const HISTORY_METHODS = ['ALL', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const

const historyMethodOptions = computed<SmSelectOption[]>(() =>
  HISTORY_METHODS.map((m) => ({
    value: m,
    label: m === 'ALL' ? t('workbench.allProtocolsShort') : m,
    tone: m === 'ALL' ? undefined : httpMethodTone(m),
  })),
)
let historySeq = 0
let historyDebounceTimer: ReturnType<typeof setTimeout> | null = null

const searchQuery = ref('')
const debouncedQuery = ref('')
const protocolFilter = ref<ProtocolFilter>('all')
const remoteMatchedRequestIds = ref<Set<string> | null>(null)
const createMenuOpen = ref(false)
const protocolSubmenuOpen = ref(false)
const dirActionMenu = ref<DirActionMenuState | null>(null)
const dirActionSubmenuOpen = ref(false)
const requestActionMenu = shallowRef<RequestActionMenuState | null>(null)
const renamingDirPath = ref<string | null>(null)
const renameDirInput = ref('')
const renamingRequestId = ref<string | null>(null)
const renameRequestInput = ref('')
const collapsedDirs = reactive<Record<string, boolean>>({})
const isResizing = ref(false)
const sidebarError = ref('')

const createMenuRef = ref<HTMLElement | null>(null)
const dirActionMenuRef = ref<HTMLElement | null>(null)
const dirSubmenuRef = ref<HTMLElement | null>(null)
const dirSubmenuStyle = ref<Record<string, string>>({})
const requestActionMenuRef = ref<HTMLElement | null>(null)
const sidebarRootRef = ref<HTMLElement | null>(null)
const sidebarTreeRef = ref<HTMLElement | null>(null)
const hoverCardPayload = ref<SidebarHoverCardPayload | null>(null)
const hoverCardAnchorRect = ref<SidebarHoverRect | null>(null)
const hoverCardSidebarRight = ref(0)
let hoverShowTimer: ReturnType<typeof setTimeout> | null = null
let hoverHideTimer: ReturnType<typeof setTimeout> | null = null

function clearHoverTimers(): void {
  if (hoverShowTimer) {
    clearTimeout(hoverShowTimer)
    hoverShowTimer = null
  }
  if (hoverHideTimer) {
    clearTimeout(hoverHideTimer)
    hoverHideTimer = null
  }
}

function hideHoverCard(): void {
  clearHoverTimers()
  hoverCardPayload.value = null
  hoverCardAnchorRect.value = null
}

function scheduleHideHoverCard(): void {
  if (hoverShowTimer) {
    clearTimeout(hoverShowTimer)
    hoverShowTimer = null
  }
  if (hoverHideTimer) clearTimeout(hoverHideTimer)
  hoverHideTimer = setTimeout(() => {
    hoverHideTimer = null
    hoverCardPayload.value = null
    hoverCardAnchorRect.value = null
  }, 80)
}

function scheduleHoverCard(payload: SidebarHoverCardPayload, event: MouseEvent): void {
  if (
    isDraggingActive.value ||
    dirActionMenu.value ||
    requestActionMenu.value ||
    createMenuOpen.value
  ) {
    return
  }
  const target = event.currentTarget
  if (!(target instanceof HTMLElement)) return
  clearHoverTimers()
  const rect = target.getBoundingClientRect()
  const sidebarRight = sidebarRootRef.value?.getBoundingClientRect().right ?? rect.right
  const delay = hoverCardPayload.value ? 30 : 240
  hoverShowTimer = setTimeout(() => {
    hoverShowTimer = null
    if (
      isDraggingActive.value ||
      dirActionMenu.value ||
      requestActionMenu.value ||
      createMenuOpen.value
    ) {
      return
    }
    hoverCardPayload.value = payload
    hoverCardAnchorRect.value = {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
    }
    hoverCardSidebarRight.value = sidebarRight
  }, delay)
}

function scheduleHistoryHover(item: HistoryListItem, event: MouseEvent): void {
  scheduleHoverCard(
    {
      kind: 'history',
      method: item.rec.method,
      url: item.rec.url,
      statusCode: item.rec.status_code ?? null,
      statusTone: historyStatusTone(item.rec.status_code),
      latencyText:
        item.rec.latency_ms !== null && item.rec.latency_ms !== undefined
          ? formatDurationMs(item.rec.latency_ms)
          : null,
      sizeText: formatCompactBytes(item.rec.response_size_bytes),
      fullTime: item.fullTime,
      requestId: item.requestId || item.rec.id,
      errorSummary: parseHistoryErrorSummary(item.rec.error_json, workbench.locale),
    },
    event,
  )
}

function scheduleCollectionHover(req: SavedRequestSpec, event: MouseEvent): void {
  const badge = protocolDisplayBadge(req.protocol, req.method)
  const summary = buildCollectionHoverSummary(req, {
    params: t('api.tabParams'),
    headers: t('api.tabHeaders'),
    body: t('api.tabBody'),
    auth: t('api.tabAuth'),
    assertions: t('api.tabAssertions'),
  })
  const protocolLabelKey =
    req.protocol === 'http'
      ? 'api.protocolHttp'
      : req.protocol === 'graphql'
        ? 'api.protocolGraphql'
        : req.protocol === 'sse'
          ? 'api.protocolSse'
          : req.protocol === 'websocket'
            ? 'api.protocolWebsocket'
            : 'api.protocolGrpc'
  scheduleHoverCard(
    {
      kind: 'collection',
      protocol: req.protocol,
      method: req.method,
      badgeLabel: badge.label,
      badgeTone: badge.tone,
      name: req.name || req.url || req.id,
      urlText: summary.urlText,
      directoryPath: req.directory_path,
      protocolLabel: t(protocolLabelKey),
      configChips: summary.configChips,
    },
    event,
  )
}
const renameDirInputRef = ref<HTMLInputElement | null>(null)
const renameRequestInputRef = ref<HTMLInputElement | null>(null)

function bindRenameDirInput(el: unknown): void {
  renameDirInputRef.value = el instanceof HTMLInputElement ? el : null
}

function bindRenameRequestInput(el: unknown): void {
  renameRequestInputRef.value = el instanceof HTMLInputElement ? el : null
}

const dragState = ref<TreeDragPayload | null>(null)
const dropTarget = ref<TreeDropTarget | null>(null)

let debounceTimer: ReturnType<typeof setTimeout> | null = null
let searchSeq = 0
let errorTimer: ReturnType<typeof setTimeout> | null = null
let hoverExpandTimer: ReturnType<typeof setTimeout> | null = null
let hoverExpandDirKey: string | null = null
let suppressNextClick = false
let suppressClickTimer: ReturnType<typeof setTimeout> | null = null

const protocolFilters: Array<{ id: ProtocolFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'http', label: 'HTTP' },
  { id: 'graphql', label: 'GQL' },
  { id: 'sse', label: 'SSE' },
  { id: 'websocket', label: 'WS' },
  { id: 'grpc', label: 'gRPC' },
]

const protocolFilterOptions = computed<SmSelectOption[]>(() =>
  protocolFilters.map((pill) => ({
    value: pill.id,
    label: pill.id === 'all' ? t('workbench.allProtocolsShort') : pill.label,
    tone:
      pill.id === 'all'
        ? undefined
        : pill.id === 'http'
          ? 'accent'
          : protocolTone(pill.id),
  })),
)

const protocolCreateOptions: Array<{ protocol: ProtocolKind; labelKey: string; badge: string }> = [
  { protocol: 'http', labelKey: 'api.protocolHttp', badge: 'GET' },
  { protocol: 'graphql', labelKey: 'api.protocolGraphql', badge: 'GQL' },
  { protocol: 'sse', labelKey: 'api.protocolSse', badge: 'SSE' },
  { protocol: 'websocket', labelKey: 'api.protocolWebsocket', badge: 'WS' },
  { protocol: 'grpc', labelKey: 'api.protocolGrpc', badge: 'gRPC' },
]

function showSidebarError(message: string, autoDismissMs = 3500): void {
  sidebarError.value = message
  if (errorTimer) {
    clearTimeout(errorTimer)
    errorTimer = null
  }
  if (autoDismissMs > 0) {
    errorTimer = setTimeout(() => {
      sidebarError.value = ''
      errorTimer = null
    }, autoDismissMs)
  }
}

function clearSidebarError(): void {
  sidebarError.value = ''
  if (errorTimer) {
    clearTimeout(errorTimer)
    errorTimer = null
  }
}

async function autoSaveTree(): Promise<void> {
  const ok = await requests.persistTreeStructure()
  if (!ok && requests.lastError) {
    showSidebarError(formatHostError(requests.lastError, workbench.locale), 5000)
  }
}

watch(
  () => workspace.activeWorkspaceId,
  () => {
    searchSeq += 1
    remoteMatchedRequestIds.value = null
    renamingDirPath.value = null
    renamingRequestId.value = null
    closeCreateMenu()
    closeDirActionMenu()
    closeRequestActionMenu()
    clearSidebarError()
    cancelTreeDrag()
  },
)

watch([searchQuery, protocolFilter, () => workspace.activeWorkspaceId], () => {
  if (debounceTimer) clearTimeout(debounceTimer)
  const trimmed = searchQuery.value.trim()
  if (!trimmed) {
    searchSeq += 1
    debouncedQuery.value = ''
    remoteMatchedRequestIds.value = null
    return
  }
  debounceTimer = setTimeout(() => {
    void runSearch()
  }, 150)
})

async function runSearch(): Promise<void> {
  const q = searchQuery.value.trim()
  debouncedQuery.value = q
  const wsId = workspace.activeWorkspaceId
  if (!q || !wsId) {
    remoteMatchedRequestIds.value = null
    return
  }
  const seq = ++searchSeq
  try {
    const protoArg = protocolFilter.value === 'all' ? null : protocolFilter.value
    const entries = await hostClient.workspaceSearch(wsId, q, protoArg, 200)
    if (seq !== searchSeq) return
    const idSet = new Set<string>()
    for (const entry of entries) {
      if (entry.entity_kind === 'request') {
        idSet.add(entry.entity_key)
      }
    }
    remoteMatchedRequestIds.value = idSet
  } catch {
    if (seq === searchSeq) {
      remoteMatchedRequestIds.value = null
    }
  }
}

const isFiltering = computed<boolean>(
  () => Boolean(debouncedQuery.value) || protocolFilter.value !== 'all',
)

const filteredRequests = computed<SavedRequestSpec[]>(() => {
  const all = requests.activeRequests
  const proto = protocolFilter.value
  const q = debouncedQuery.value.toLowerCase()
  const remoteIds = remoteMatchedRequestIds.value

  return all.filter((req) => {
    if (proto !== 'all' && req.protocol !== proto) return false
    if (!q) return true
    if (remoteIds && remoteIds.has(req.id)) {
      return true
    }
    const haystack = `${req.name} ${req.url} ${req.method} ${req.protocol} ${req.directory_path}`.toLowerCase()
    return haystack.includes(q)
  })
})

const requestTree = computed(() =>
  buildRequestCollectionTree(requests.activeDirectories, filteredRequests.value, {
    includeEmptyDirectories: !isFiltering.value,
  }),
)

const flattenedRows = computed<FlattenedTreeRow[]>(() =>
  flattenRequestTree(requestTree.value, collapsedDirs, {
    rootLabel: t('workbench.ungroupedRequests'),
    showRootWhenEmpty:
      requestTree.value.folders.length === 0 &&
      !isFiltering.value &&
      requests.activeRequests.length > 0,
  }),
)

const isDraggingActive = computed<boolean>(() => Boolean(dragState.value?.active))

const ghostStyle = computed(() => {
  const state = dragState.value
  if (!state || !state.active) return {}
  return {
    transform: `translate3d(${state.currentX + 12}px, ${state.currentY + 12}px, 0)`,
  }
})

const dirActionMenuStyle = computed<Record<string, string> | undefined>(() => {
  const menu = dirActionMenu.value
  if (!menu) return undefined
  return {
    top: `${menu.top}px`,
    left: `${menu.left}px`,
  }
})

const requestActionMenuStyle = computed<Record<string, string> | undefined>(() => {
  const menu = requestActionMenu.value
  if (!menu) return undefined
  return {
    top: `${menu.top}px`,
    left: `${menu.left}px`,
  }
})

function rowIndentStyle(depth: number): Record<string, string> {
  return { paddingLeft: `${6 + depth * 14}px` }
}

function isDirCollapsed(dirKey: string): boolean {
  return Boolean(collapsedDirs[dirKey])
}

function toggleDir(dirKey: string): void {
  if (suppressNextClick) return
  collapsedDirs[dirKey] = !collapsedDirs[dirKey]
}

function expandDirAndAncestors(dirPath: string): void {
  let cursor = normalizeDirectoryPath(dirPath)
  while (cursor) {
    collapsedDirs[cursor] = false
    cursor = parentDirectoryPath(cursor)
  }
}

function migrateCollapsedDirKeys(oldPrefix: string, newPrefix: string): void {
  const oldNorm = normalizeDirectoryPath(oldPrefix)
  const newNorm = normalizeDirectoryPath(newPrefix)
  if (!oldNorm || !newNorm || oldNorm === newNorm) return

  const updates: Array<[string, boolean]> = []
  for (const key of Object.keys(collapsedDirs)) {
    if (key === '__root__') continue
    if (isSameOrDescendantDir(key, oldNorm)) {
      const nextKey = key === oldNorm ? newNorm : `${newNorm}${key.slice(oldNorm.length)}`
      updates.push([nextKey, collapsedDirs[key]])
      delete collapsedDirs[key]
    }
  }
  for (const [key, val] of updates) {
    collapsedDirs[key] = val
  }
}

function isRequestActive(req: SavedRequestSpec): boolean {
  const active = tabs.activeTab
  if (!active || active.kind !== 'saved_request') return false
  return active.workspaceId === workspace.activeWorkspaceId && active.requestId === req.id
}

function handleSelectRequest(req: SavedRequestSpec): void {
  hideHoverCard()
  if (suppressNextClick) return
  if (!workspace.activeWorkspaceId) return
  workbench.setActiveModule('api_caller')
  tabs.openRequestTab(workspace.activeWorkspaceId, req)
}

function toggleCreateMenu(): void {
  closeDirActionMenu()
  closeRequestActionMenu()
  createMenuOpen.value = !createMenuOpen.value
  if (!createMenuOpen.value) {
    protocolSubmenuOpen.value = false
  }
}

function closeCreateMenu(): void {
  createMenuOpen.value = false
  protocolSubmenuOpen.value = false
}

function closeDirActionMenu(): void {
  dirActionMenu.value = null
  dirActionSubmenuOpen.value = false
  dirSubmenuStyle.value = {}
}

function repositionDirActionMenu(): void {
  const menu = dirActionMenu.value
  const el = dirActionMenuRef.value
  if (!menu || !el) return
  const { width, height } = measureMenuNaturalSize(el)
  if (menu.mode === 'pointer') {
    const pos = computeContextMenuPosition(
      { x: menu.anchorLeft, y: menu.anchorTop },
      {
        menuWidth: width,
        menuHeight: height,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        padding: 8,
      },
    )
    menu.left = pos.left
    menu.top = pos.top
  } else {
    const pos = computeFloatingMenuPosition(
      { left: menu.anchorLeft, top: menu.anchorTop, bottom: menu.anchorBottom },
      {
        menuWidth: width,
        menuHeight: height,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        gap: 4,
      },
    )
    menu.left = pos.left
    menu.top = pos.top
  }
  if (dirActionSubmenuOpen.value) {
    void repositionDirSubmenu()
  }
}

function repositionRequestActionMenu(): void {
  const menu = requestActionMenu.value
  const el = requestActionMenuRef.value
  if (!menu || !el) return
  const { width, height } = measureMenuNaturalSize(el)
  if (menu.mode === 'pointer') {
    const pos = computeContextMenuPosition(
      { x: menu.anchorLeft, y: menu.anchorTop },
      {
        menuWidth: width,
        menuHeight: height,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        padding: 8,
      },
    )
    menu.left = pos.left
    menu.top = pos.top
  } else {
    const pos = computeFloatingMenuPosition(
      { left: menu.anchorLeft, top: menu.anchorTop, bottom: menu.anchorBottom },
      {
        menuWidth: width,
        menuHeight: height,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        gap: 4,
      },
    )
    menu.left = pos.left
    menu.top = pos.top
  }
}

function repositionOpenMenus(): void {
  repositionDirActionMenu()
  repositionRequestActionMenu()
}

async function repositionDirSubmenu(): Promise<void> {
  dirSubmenuStyle.value = {}
  await nextTick()
  const el = dirSubmenuRef.value
  if (!el || !dirActionSubmenuOpen.value) return
  const rect = el.getBoundingClientRect()
  const style: Record<string, string> = {}
  const padding = 8
  if (rect.right > window.innerWidth - padding) {
    style.left = 'auto'
    style.right = '100%'
    style.paddingLeft = '0'
    style.paddingRight = '6px'
  }
  if (rect.bottom > window.innerHeight - padding) {
    const rawShift = rect.bottom - (window.innerHeight - padding)
    const maxShift = Math.max(0, rect.top - padding)
    const shiftY = Math.min(rawShift, maxShift)
    if (shiftY > 0) {
      style.top = `${-4 - shiftY}px`
    }
  }
  dirSubmenuStyle.value = style
}

watch(dirActionSubmenuOpen, (open) => {
  if (open) {
    void repositionDirSubmenu()
  } else {
    dirSubmenuStyle.value = {}
  }
})

function closeRequestActionMenu(): void {
  requestActionMenu.value = null
}

function closeAllRowMenus(): void {
  hideHoverCard()
  closeDirActionMenu()
  closeRequestActionMenu()
}

function isDirMenuOpen(dirPath: string, isRoot: boolean): boolean {
  const menu = dirActionMenu.value
  if (!menu) return false
  return menu.isRoot === isRoot && menu.dirPath === dirPath
}

function isRequestMenuOpen(requestId: string): boolean {
  return requestActionMenu.value?.request.id === requestId
}

function toggleDirActionMenu(dirPath: string, isRoot: boolean, event: MouseEvent): void {
  closeCreateMenu()
  closeRequestActionMenu()
  if (isDirMenuOpen(dirPath, isRoot)) {
    closeDirActionMenu()
    return
  }
  const triggerEl = event.currentTarget as HTMLElement | null
  if (!triggerEl) return
  const rect = triggerEl.getBoundingClientRect()
  const { top, left } = computeFloatingMenuPosition(
    { left: rect.left, top: rect.top, bottom: rect.bottom },
    {
      menuWidth: DIR_MENU_WIDTH_PX,
      menuHeight: DIR_MENU_EST_HEIGHT_PX,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      gap: 4,
    },
  )
  dirActionSubmenuOpen.value = false
  dirActionMenu.value = {
    dirPath,
    isRoot,
    mode: 'anchor',
    anchorLeft: rect.left,
    anchorTop: rect.top,
    anchorBottom: rect.bottom,
    top,
    left,
  }
  void nextTick(() => repositionDirActionMenu())
}

function openDirContextMenu(dirPath: string, isRoot: boolean, event: MouseEvent): void {
  if (isDraggingActive.value) return
  closeCreateMenu()
  closeRequestActionMenu()
  const { top, left } = computeContextMenuPosition(
    { x: event.clientX, y: event.clientY },
    {
      menuWidth: DIR_MENU_WIDTH_PX,
      menuHeight: DIR_MENU_EST_HEIGHT_PX,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      padding: 8,
    },
  )
  dirActionSubmenuOpen.value = false
  dirActionMenu.value = {
    dirPath,
    isRoot,
    mode: 'pointer',
    anchorLeft: event.clientX,
    anchorTop: event.clientY,
    anchorBottom: event.clientY,
    top,
    left,
  }
  void nextTick(() => repositionDirActionMenu())
}

function toggleRequestActionMenu(req: SavedRequestSpec, event: MouseEvent): void {
  hideHoverCard()
  closeCreateMenu()
  closeDirActionMenu()
  if (isRequestMenuOpen(req.id)) {
    closeRequestActionMenu()
    return
  }
  const triggerEl = event.currentTarget as HTMLElement | null
  if (!triggerEl) return
  const rect = triggerEl.getBoundingClientRect()
  const { top, left } = computeFloatingMenuPosition(
    { left: rect.left, top: rect.top, bottom: rect.bottom },
    {
      menuWidth: DIR_MENU_WIDTH_PX,
      menuHeight: REQ_MENU_EST_HEIGHT_PX,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      gap: 4,
    },
  )
  requestActionMenu.value = {
    request: req,
    mode: 'anchor',
    anchorLeft: rect.left,
    anchorTop: rect.top,
    anchorBottom: rect.bottom,
    top,
    left,
  }
  void nextTick(() => repositionRequestActionMenu())
}

function openRequestContextMenu(req: SavedRequestSpec, event: MouseEvent): void {
  hideHoverCard()
  if (isDraggingActive.value) return
  closeCreateMenu()
  closeDirActionMenu()
  const { top, left } = computeContextMenuPosition(
    { x: event.clientX, y: event.clientY },
    {
      menuWidth: DIR_MENU_WIDTH_PX,
      menuHeight: REQ_MENU_EST_HEIGHT_PX,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      padding: 8,
    },
  )
  requestActionMenu.value = {
    request: req,
    mode: 'pointer',
    anchorLeft: event.clientX,
    anchorTop: event.clientY,
    anchorBottom: event.clientY,
    top,
    left,
  }
  void nextTick(() => repositionRequestActionMenu())
}

function handleCreateRequest(protocol: ProtocolKind, directoryPath = ''): void {
  closeCreateMenu()
  closeAllRowMenus()
  if (!workspace.activeWorkspaceId) return
  let normalizedDir = normalizeDirectoryPath(directoryPath)
  if (!normalizedDir) {
    const defaultRootName = normalizeDirectoryPath(t('workbench.ungroupedRequests'))
    const hasRealRootNamedDir =
      Boolean(defaultRootName) &&
      requests.activeDirectories.some((d) => normalizeDirectoryPath(d) === defaultRootName)
    const hasVirtualRootReqs = requests.activeRequests.some(
      (r) => normalizeDirectoryPath(r.directory_path) === '',
    )
    if (hasRealRootNamedDir && !hasVirtualRootReqs) {
      normalizedDir = defaultRootName
    }
  }
  const draft = requests.createDefaultSavedRequest(protocol, normalizedDir)
  const port = workspace.activeMockStatus?.port ?? workspace.effectivePort
  if (draft.url.includes('127.0.0.1:9000')) {
    draft.url = draft.url.replace('127.0.0.1:9000', `127.0.0.1:${port}`)
  }
  const beforeTree = requests.captureTreeSnapshot()
  const inserted = requests.upsertRequest(draft, { markContentDirty: false })
  if (inserted) {
    recordTreeChange(beforeTree, 'undo.createRequest')
    if (normalizedDir) {
      expandDirAndAncestors(normalizedDir)
    } else {
      collapsedDirs['__root__'] = false
    }
    if (protocolFilter.value !== 'all' && protocolFilter.value !== protocol) {
      protocolFilter.value = 'all'
    }
    if (searchQuery.value.trim()) {
      searchSeq += 1
      searchQuery.value = ''
      debouncedQuery.value = ''
      remoteMatchedRequestIds.value = null
    }
    workbench.setActiveModule('api_caller')
    tabs.openRequestTab(workspace.activeWorkspaceId, inserted)
    void autoSaveTree()
    void nextTick(() => {
      sidebarTreeRef.value?.querySelector('.api-row.is-active')?.scrollIntoView({ block: 'nearest' })
    })
  }
}

function handleCreateDirectory(
  parentPath = '',
  preSnapshot?: ReturnType<typeof requests.captureTreeSnapshot>,
): void {
  closeCreateMenu()
  closeAllRowMenus()
  if (!workspace.activeWorkspaceId) return
  const nextPath = generateUniqueDirectoryPath(
    requests.activeDirectories,
    requests.activeRequests,
    parentPath,
    t('workbench.defaultFolderName'),
  )
  const beforeTree = preSnapshot ?? requests.captureTreeSnapshot()
  const added = requests.addDirectory(nextPath)
  if (added) {
    recordTreeChange(beforeTree, 'undo.createDirectory')
    expandDirAndAncestors(nextPath)
    if (protocolFilter.value !== 'all') {
      protocolFilter.value = 'all'
    }
    if (searchQuery.value.trim()) {
      searchSeq += 1
      searchQuery.value = ''
      debouncedQuery.value = ''
      remoteMatchedRequestIds.value = null
    }
    clearSidebarError()
    void autoSaveTree()
  } else {
    showSidebarError(t('workbench.dirConflictError'))
  }
}

function handleDuplicateRequest(req: SavedRequestSpec): void {
  closeRequestActionMenu()
  if (!workspace.activeWorkspaceId) return
  const beforeTree = requests.captureTreeSnapshot()
  const copy = requests.duplicateRequest(req.id)
  if (copy) {
    recordTreeChange(beforeTree, 'undo.duplicateRequest')
    workbench.setActiveModule('api_caller')
    tabs.openRequestTab(workspace.activeWorkspaceId, copy)
    void autoSaveTree()
  }
}

async function handleDeleteRequest(req: SavedRequestSpec): Promise<void> {
  closeRequestActionMenu()
  const accepted = await workbench.requestConfirm({
    title: t('confirm.deleteRequestTitle'),
    message: t('confirm.deleteRequestMessage', { shortcut: formatShortcut('Z') }),
    detail: req.url ? `${req.method} ${req.url}` : req.name || req.id,
    confirmText: t('confirm.deleteAction'),
    tone: 'danger',
  })
  if (!accepted) return
  const beforeTree = requests.captureTreeSnapshot()
  const deleted = requests.deleteRequest(req.id)
  if (deleted) {
    recordTreeChange(beforeTree, 'undo.deleteRequest')
    const matching = tabs.tabs.filter(
      (tab) =>
        tab.kind === 'saved_request' &&
        tab.workspaceId === workspace.activeWorkspaceId &&
        tab.requestId === req.id,
    )
    for (const tab of matching) {
      tabs.closeTab(tab.id)
    }
    void autoSaveTree()
  }
}

function startRenameRequest(req: SavedRequestSpec): void {
  closeRequestActionMenu()
  renamingDirPath.value = null
  renamingRequestId.value = req.id
  renameRequestInput.value = req.name || ''
  void nextTick(() => {
    renameRequestInputRef.value?.focus()
    renameRequestInputRef.value?.select()
  })
}

function cancelRenameRequest(): void {
  renamingRequestId.value = null
  renameRequestInput.value = ''
}

function commitRenameRequest(reqId: string): void {
  const beforeTree = requests.captureTreeSnapshot()
  const updated = requests.renameRequest(reqId, renameRequestInput.value)
  if (updated && workspace.activeWorkspaceId) {
    recordTreeChange(beforeTree, 'undo.renameRequest')
    tabs.syncTabFromRequest(updated.id, updated, workspace.activeWorkspaceId)
    void autoSaveTree()
  }
  cancelRenameRequest()
}

function handleDuplicateDirRow(dirPath: string, isRoot: boolean): void {
  closeDirActionMenu()
  const beforeTree = requests.captureTreeSnapshot()
  const res = isRoot
    ? requests.duplicateRootDirectory(
        t('workbench.ungroupedRequests'),
        t('workbench.folderCopySuffix'),
      )
    : requests.duplicateDirectory(dirPath, t('workbench.folderCopySuffix'))
  if (res.ok && res.newDirPath) {
    recordTreeChange(beforeTree, 'undo.duplicateDirectory')
    expandDirAndAncestors(res.newDirPath)
    clearSidebarError()
    void autoSaveTree()
  }
}

function handleCreateSubdirInRoot(): void {
  closeCreateMenu()
  closeAllRowMenus()
  if (!workspace.activeWorkspaceId) return
  const beforeTree = requests.captureTreeSnapshot()
  const mat = requests.materializeRootDirectory(t('workbench.ungroupedRequests'), {
    autoDeduplicate: true,
  })
  if (!mat.ok || !mat.dirPath) {
    showSidebarError(t('workbench.dirConflictError'))
    return
  }
  collapsedDirs[mat.dirPath] = Boolean(collapsedDirs['__root__'])
  delete collapsedDirs['__root__']
  handleCreateDirectory(mat.dirPath, beforeTree)
}

function closeTabsForRequestIds(removedIds: string[]): void {
  if (removedIds.length === 0) return
  const idSet = new Set(removedIds)
  const matching = tabs.tabs.filter(
    (tab) =>
      tab.kind === 'saved_request' &&
      tab.workspaceId === workspace.activeWorkspaceId &&
      Boolean(tab.requestId && idSet.has(tab.requestId)),
  )
  for (const tab of matching) {
    tabs.closeTab(tab.id)
  }
}

function startRenameRootDir(): void {
  closeDirActionMenu()
  renamingDirPath.value = '__root__'
  renameDirInput.value = t('workbench.ungroupedRequests')
  void nextTick(() => {
    renameDirInputRef.value?.focus()
    renameDirInputRef.value?.select()
  })
}

function commitRenameRootDir(): void {
  const rawNextLeaf = renameDirInput.value.trim()
  if (!rawNextLeaf || rawNextLeaf === t('workbench.ungroupedRequests')) {
    cancelRenameDir()
    return
  }
  if (rawNextLeaf.includes('/') || rawNextLeaf.includes('\\')) {
    showSidebarError(t('workbench.dirConflictError'))
    return
  }
  const beforeTree = requests.captureTreeSnapshot()
  const res = requests.materializeRootDirectory(rawNextLeaf)
  if (res.ok && res.dirPath) {
    recordTreeChange(beforeTree, 'undo.renameDirectory')
    collapsedDirs[res.dirPath] = false
    delete collapsedDirs['__root__']
    clearSidebarError()
    cancelRenameDir()
    void autoSaveTree()
  } else {
    showSidebarError(t('workbench.dirConflictError'))
  }
}

function startRenameDir(dirPath: string): void {
  closeDirActionMenu()
  renamingRequestId.value = null
  renamingDirPath.value = dirPath
  renameDirInput.value = leafDirectoryName(dirPath)
  void nextTick(() => {
    renameDirInputRef.value?.focus()
    renameDirInputRef.value?.select()
  })
}

function cancelRenameDir(): void {
  renamingDirPath.value = null
  renameDirInput.value = ''
}

function commitRenameDir(oldDirPath: string): void {
  const rawNextLeaf = renameDirInput.value.trim()
  if (!rawNextLeaf) {
    cancelRenameDir()
    return
  }
  if (rawNextLeaf.includes('/') || rawNextLeaf.includes('\\')) {
    showSidebarError(t('workbench.dirConflictError'))
    return
  }
  const parent = parentDirectoryPath(oldDirPath)
  const nextPath = normalizeDirectoryPath(parent ? `${parent}/${rawNextLeaf}` : rawNextLeaf)
  if (!nextPath || nextPath === oldDirPath) {
    cancelRenameDir()
    return
  }
  const beforeTree = requests.captureTreeSnapshot()
  const renamed = requests.renameDirectory(oldDirPath, nextPath)
  if (renamed) {
    recordTreeChange(beforeTree, 'undo.renameDirectory')
    migrateCollapsedDirKeys(oldDirPath, nextPath)
    collapsedDirs[nextPath] = false
    clearSidebarError()
    cancelRenameDir()
    void autoSaveTree()
  } else {
    showSidebarError(t('workbench.dirConflictError'))
  }
}

async function handleDeleteDirRow(dirPath: string, isRoot: boolean): Promise<void> {
  closeDirActionMenu()
  const row = flattenedRows.value.find((item) =>
    isRoot ? item.kind === 'root_group' : item.kind === 'dir' && item.dirPath === dirPath,
  )
  const count = row && (row.kind === 'dir' || row.kind === 'root_group') ? row.totalRequestCount : 0
  const displayName = isRoot ? t('workbench.ungroupedRequests') : leafDirectoryName(dirPath)
  const accepted = await workbench.requestConfirm({
    title: t('confirm.deleteFolderTitle'),
    message:
      count > 0
        ? t('workbench.confirmDeleteFolderWithRequests', { name: displayName, n: count })
        : t('confirm.deleteEmptyFolderMessage', { name: displayName }),
    confirmText: t('confirm.deleteAction'),
    tone: 'danger',
  })
  if (!accepted) return
  const beforeTree = requests.captureTreeSnapshot()
  const removedIds = isRoot
    ? requests.deleteRootRequests()
    : requests.deleteDirectoryWithRequests(dirPath)
  recordTreeChange(beforeTree, isRoot ? 'undo.deleteRootRequests' : 'undo.deleteDirectory')
  closeTabsForRequestIds(removedIds)
  if (isRoot) {
    delete collapsedDirs['__root__']
  } else {
    for (const key of Object.keys(collapsedDirs)) {
      if (key !== '__root__' && isSameOrDescendantDir(key, dirPath)) {
        delete collapsedDirs[key]
      }
    }
  }
  void autoSaveTree()
}

function handleCopyFromMockApis(): void {
  const wsId = workspace.activeWorkspaceId
  if (!wsId || workspace.activeApis.length === 0) return
  const beforeTree = requests.captureTreeSnapshot()
  const copied = requests.copyFromMockApis(workspace.activeApis, workspace.activeBaseUrl)
  if (copied.length > 0) {
    recordTreeChange(beforeTree, 'undo.copyFromMockRoutes')
    const firstTab = tabs.openRequestTab(wsId, copied[0])
    tabs.markTabDirty(firstTab.id, true)
  }
}

// =============================================================================
// Pointer-Event Drag-and-Drop (WKWebView-safe, zero text-selection bleed)
// =============================================================================

function clearHoverExpandTimer(): void {
  if (hoverExpandTimer) {
    clearTimeout(hoverExpandTimer)
    hoverExpandTimer = null
  }
  hoverExpandDirKey = null
}

function scheduleHoverExpand(dirPath: string): void {
  if (!dirPath || !isDirCollapsed(dirPath)) {
    clearHoverExpandTimer()
    return
  }
  if (hoverExpandDirKey === dirPath) return
  clearHoverExpandTimer()
  hoverExpandDirKey = dirPath
  hoverExpandTimer = setTimeout(() => {
    collapsedDirs[dirPath] = false
    hoverExpandTimer = null
    hoverExpandDirKey = null
  }, HOVER_EXPAND_MS)
}

function detachDragListeners(): void {
  window.removeEventListener('pointermove', onTreePointerMove)
  window.removeEventListener('pointerup', onTreePointerUp)
  window.removeEventListener('pointercancel', cancelTreeDrag)
  window.removeEventListener('keydown', onDragKeyDown)
  window.removeEventListener('blur', cancelTreeDrag)
}

function cancelTreeDrag(): void {
  clearHoverExpandTimer()
  detachDragListeners()
  document.body.classList.remove(BODY_DRAGGING_CLASS)
  dragState.value = null
  dropTarget.value = null
}

function onDragKeyDown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    cancelTreeDrag()
  }
}

function isInteractiveDragOrigin(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return Boolean(target.closest('button, input, select, textarea, a, .row-actions'))
}

function preventRowSelection(event: MouseEvent): void {
  if (event.button !== 0) return
  if (isInteractiveDragOrigin(event.target)) return
  event.preventDefault()
}

function startRowPointerDrag(row: FlattenedTreeRow, event: PointerEvent): void {
  if (
    event.button !== 0 ||
    event.ctrlKey ||
    isFiltering.value ||
    renamingDirPath.value !== null ||
    renamingRequestId.value !== null
  ) {
    return
  }
  if (row.kind !== 'dir' && row.kind !== 'root_group' && row.kind !== 'request') return
  if (isInteractiveDragOrigin(event.target)) return

  event.preventDefault()
  window.getSelection()?.removeAllRanges()
  hideHoverCard()
  closeCreateMenu()
  closeAllRowMenus()
  clearHoverExpandTimer()

  if (row.kind === 'dir') {
    dragState.value = {
      kind: 'dir',
      isRoot: false,
      dirPath: row.dirPath,
      requestId: '',
      label: row.name,
      badgeLabel: '',
      badgeTone: '',
      startX: event.clientX,
      startY: event.clientY,
      currentX: event.clientX,
      currentY: event.clientY,
      active: false,
    }
  } else if (row.kind === 'root_group') {
    dragState.value = {
      kind: 'dir',
      isRoot: true,
      dirPath: '__root__',
      requestId: '',
      label: row.label,
      badgeLabel: '',
      badgeTone: '',
      startX: event.clientX,
      startY: event.clientY,
      currentX: event.clientX,
      currentY: event.clientY,
      active: false,
    }
  } else {
    const badge = protocolDisplayBadge(row.request.protocol, row.request.method)
    dragState.value = {
      kind: 'request',
      isRoot: false,
      dirPath: row.dirPath,
      requestId: row.request.id,
      label: row.request.name || row.request.url || row.request.id,
      badgeLabel: badge.label,
      badgeTone: badge.tone,
      startX: event.clientX,
      startY: event.clientY,
      currentX: event.clientX,
      currentY: event.clientY,
      active: false,
    }
  }

  window.addEventListener('pointermove', onTreePointerMove)
  window.addEventListener('pointerup', onTreePointerUp)
  window.addEventListener('pointercancel', cancelTreeDrag)
  window.addEventListener('keydown', onDragKeyDown)
  window.addEventListener('blur', cancelTreeDrag)
}

function computeDropTargetAt(clientX: number, clientY: number, state: TreeDragPayload): TreeDropTarget | null {
  const treeEl = sidebarTreeRef.value
  if (!treeEl) return null

  const hitEl = document.elementFromPoint(clientX, clientY)
  if (!hitEl || !treeEl.contains(hitEl)) {
    return null
  }

  const rowEl = hitEl.closest('[data-tree-kind]') as HTMLElement | null
  if (!rowEl) {
    return { kind: 'root', dirPath: '', requestId: '', position: 'inside', invalid: false }
  }

  const kind = rowEl.dataset.treeKind
  const rect = rowEl.getBoundingClientRect()
  const relY = rect.height > 0 ? (clientY - rect.top) / rect.height : 0.5

  if (kind === 'root-dropzone') {
    return { kind: 'root', dirPath: '', requestId: '', position: 'inside', invalid: false }
  }

  if (kind === 'root-group') {
    if (state.kind === 'dir') {
      const position: 'before' | 'inside' | 'after' =
        relY < 0.25 ? 'before' : relY > 0.75 ? 'after' : 'inside'
      return {
        kind: 'root_group',
        dirPath: '__root__',
        requestId: '',
        position,
        invalid: state.isRoot,
      }
    }
    return { kind: 'root_group', dirPath: '__root__', requestId: '', position: 'inside', invalid: false }
  }

  if (kind === 'dir') {
    const targetDirPath = rowEl.dataset.dirPath ?? ''
    if (state.kind === 'dir') {
      const position: 'before' | 'inside' | 'after' =
        relY < 0.25 ? 'before' : relY > 0.75 ? 'after' : 'inside'
      const invalid = !state.isRoot && isSameOrDescendantDir(targetDirPath, state.dirPath)
      return { kind: 'dir', dirPath: targetDirPath, requestId: '', position, invalid }
    }
    return { kind: 'dir', dirPath: targetDirPath, requestId: '', position: 'inside', invalid: false }
  }

  if (kind === 'request') {
    const targetReqId = rowEl.dataset.requestId ?? ''
    const targetDirPath = rowEl.dataset.dirPath ?? ''
    if (state.kind === 'request') {
      if (targetReqId === state.requestId) return null
      const position: 'before' | 'after' = relY < 0.5 ? 'before' : 'after'
      return { kind: 'request', dirPath: targetDirPath, requestId: targetReqId, position, invalid: false }
    }
    if (!targetDirPath) {
      return {
        kind: 'root_group',
        dirPath: '__root__',
        requestId: '',
        position: 'inside',
        invalid: state.isRoot,
      }
    }
    const invalid = !state.isRoot && isSameOrDescendantDir(targetDirPath, state.dirPath)
    return { kind: 'dir', dirPath: targetDirPath, requestId: '', position: 'inside', invalid }
  }

  return { kind: 'root', dirPath: '', requestId: '', position: 'inside', invalid: false }
}

function autoScrollTree(clientY: number): void {
  const treeEl = sidebarTreeRef.value
  if (!treeEl) return
  const rect = treeEl.getBoundingClientRect()
  if (clientY < rect.top + AUTO_SCROLL_EDGE_PX) {
    treeEl.scrollTop -= AUTO_SCROLL_STEP_PX
  } else if (clientY > rect.bottom - AUTO_SCROLL_EDGE_PX) {
    treeEl.scrollTop += AUTO_SCROLL_STEP_PX
  }
}

function onTreePointerMove(event: PointerEvent): void {
  const state = dragState.value
  if (!state) return

  const dx = event.clientX - state.startX
  const dy = event.clientY - state.startY
  if (!state.active) {
    if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return
    state.active = true
    window.getSelection()?.removeAllRanges()
    document.body.classList.add(BODY_DRAGGING_CLASS)
  }

  state.currentX = event.clientX
  state.currentY = event.clientY
  autoScrollTree(event.clientY)

  const target = computeDropTargetAt(event.clientX, event.clientY, state)
  dropTarget.value = target

  if (
    target &&
    (target.kind === 'dir' || target.kind === 'root_group') &&
    target.position === 'inside' &&
    !target.invalid
  ) {
    scheduleHoverExpand(target.dirPath)
  } else {
    clearHoverExpandTimer()
  }
}

function onTreePointerUp(): void {
  const state = dragState.value
  const target = dropTarget.value
  const wasActive = Boolean(state?.active)

  clearHoverExpandTimer()
  detachDragListeners()
  document.body.classList.remove(BODY_DRAGGING_CLASS)
  dragState.value = null
  dropTarget.value = null

  if (!wasActive || !state) return

  suppressNextClick = true
  if (suppressClickTimer) clearTimeout(suppressClickTimer)
  suppressClickTimer = setTimeout(() => {
    suppressNextClick = false
    suppressClickTimer = null
  }, 0)

  if (!target) return
  if (target.invalid) {
    if (state.kind === 'dir' && !state.isRoot) {
      showSidebarError(t('workbench.dirMoveCycleError'))
    }
    return
  }

  if (state.kind === 'request') {
    const beforeTree = requests.captureTreeSnapshot()
    if (target.kind === 'root' || target.kind === 'root_group') {
      const moved = requests.moveRequest(state.requestId, '')
      if (moved) {
        recordTreeChange(beforeTree, 'undo.moveRequest')
        collapsedDirs['__root__'] = false
        void autoSaveTree()
      }
    } else if (target.kind === 'dir') {
      const moved = requests.moveRequest(state.requestId, target.dirPath)
      if (moved) {
        recordTreeChange(beforeTree, 'undo.moveRequest')
        expandDirAndAncestors(target.dirPath)
        void autoSaveTree()
      }
    } else if (target.kind === 'request') {
      const pos: 'before' | 'after' = target.position === 'before' ? 'before' : 'after'
      const moved = requests.moveRequest(state.requestId, target.dirPath, {
        requestId: target.requestId,
        position: pos,
      })
      if (moved) {
        recordTreeChange(beforeTree, 'undo.moveRequest')
        if (target.dirPath) {
          expandDirAndAncestors(target.dirPath)
        } else {
          collapsedDirs['__root__'] = false
        }
        void autoSaveTree()
      }
    }
    return
  }

  if (state.kind === 'dir') {
    if (state.isRoot) {
      if (target.kind === 'root' || target.kind === 'root_group') {
        return
      }
      if (target.kind === 'dir') {
        const destParent =
          target.position === 'inside' ? target.dirPath : parentDirectoryPath(target.dirPath)
        const anchor =
          target.position === 'inside'
            ? undefined
            : { dirPath: target.dirPath, position: target.position }
        const beforeTree = requests.captureTreeSnapshot()
        const res = requests.moveRootDirectory(
          t('workbench.ungroupedRequests'),
          destParent,
          anchor,
        )
        if (res.ok && res.newPath) {
          recordTreeChange(beforeTree, 'undo.moveDirectory')
          collapsedDirs[res.newPath] = Boolean(collapsedDirs['__root__'])
          delete collapsedDirs['__root__']
          if (destParent) {
            expandDirAndAncestors(destParent)
          }
          clearSidebarError()
          void autoSaveTree()
        } else if (res.reason === 'conflict') {
          showSidebarError(t('workbench.dirConflictError'))
        }
      }
      return
    }

    if (target.kind === 'root_group') {
      const beforeTree = requests.captureTreeSnapshot()
      const mat = requests.materializeRootDirectory(t('workbench.ungroupedRequests'), {
        autoDeduplicate: true,
      })
      if (!mat.ok || !mat.dirPath) {
        showSidebarError(t('workbench.dirConflictError'))
        return
      }
      collapsedDirs[mat.dirPath] = Boolean(collapsedDirs['__root__'])
      delete collapsedDirs['__root__']
      const destParent = target.position === 'inside' ? mat.dirPath : ''
      const anchor =
        target.position === 'inside'
          ? undefined
          : { dirPath: mat.dirPath, position: target.position }
      const res = requests.moveDirectory(state.dirPath, destParent, anchor)
      if (res.ok && res.newPath) {
        if (res.reason !== 'noop') {
          migrateCollapsedDirKeys(state.dirPath, res.newPath)
          if (target.position === 'inside') {
            expandDirAndAncestors(mat.dirPath)
          }
          clearSidebarError()
        }
      } else if (res.reason === 'cycle') {
        showSidebarError(t('workbench.dirMoveCycleError'))
      } else if (res.reason === 'conflict') {
        showSidebarError(t('workbench.dirConflictError'))
      }
      recordTreeChange(beforeTree, 'undo.moveDirectory')
      void autoSaveTree()
      return
    }

    let destParent = ''
    let anchor: { dirPath: string; position: 'before' | 'after' } | undefined
    if (target.kind === 'root') {
      destParent = ''
    } else if (target.kind === 'dir') {
      if (target.position === 'inside') {
        destParent = target.dirPath
      } else {
        destParent = parentDirectoryPath(target.dirPath)
        anchor = { dirPath: target.dirPath, position: target.position }
      }
    }

    const beforeTree = requests.captureTreeSnapshot()
    const res = requests.moveDirectory(state.dirPath, destParent, anchor)
    if (res.ok && res.newPath) {
      if (res.reason !== 'noop') {
        recordTreeChange(beforeTree, 'undo.moveDirectory')
        migrateCollapsedDirKeys(state.dirPath, res.newPath)
        if (destParent) {
          expandDirAndAncestors(destParent)
        }
        clearSidebarError()
        void autoSaveTree()
      }
    } else if (res.reason === 'cycle') {
      showSidebarError(t('workbench.dirMoveCycleError'))
    } else if (res.reason === 'conflict') {
      showSidebarError(t('workbench.dirConflictError'))
    }
  }
}

function isRowDraggingSource(row: FlattenedTreeRow): boolean {
  const state = dragState.value
  if (!state || !state.active) return false
  if (row.kind === 'dir' && state.kind === 'dir' && !state.isRoot) {
    return isSameOrDescendantDir(row.dirPath, state.dirPath)
  }
  if (row.kind === 'root_group' && state.kind === 'dir' && state.isRoot) {
    return true
  }
  if (row.kind === 'request' && state.kind === 'request') {
    return row.request.id === state.requestId
  }
  return false
}

function getRowDropClasses(row: FlattenedTreeRow): Record<string, boolean> {
  const target = dropTarget.value
  if (!target) return {}
  if (row.kind === 'dir' && target.kind === 'dir' && target.dirPath === row.dirPath) {
    return {
      'is-drop-before': !target.invalid && target.position === 'before',
      'is-drop-after': !target.invalid && target.position === 'after',
      'is-drop-inside': !target.invalid && target.position === 'inside',
      'is-drop-invalid': target.invalid,
    }
  }
  if (row.kind === 'root_group' && target.kind === 'root_group') {
    return {
      'is-drop-before': !target.invalid && target.position === 'before',
      'is-drop-after': !target.invalid && target.position === 'after',
      'is-drop-inside': !target.invalid && target.position === 'inside',
      'is-drop-invalid': target.invalid,
    }
  }
  if (row.kind === 'request' && target.kind === 'request' && target.requestId === row.request.id) {
    return {
      'is-drop-before': target.position === 'before',
      'is-drop-after': target.position === 'after',
    }
  }
  return {}
}

// Resizable Sidebar Handle
let startX = 0
let startWidth = 0

function onResizeStart(event: MouseEvent): void {
  isResizing.value = true
  startX = event.clientX
  startWidth = workbench.sidebarWidth
  document.addEventListener('mousemove', onResizeMove)
  document.addEventListener('mouseup', onResizeEnd)
}

function onResizeMove(event: MouseEvent): void {
  if (!isResizing.value) return
  const delta = event.clientX - startX
  workbench.setSidebarWidth(startWidth + delta)
}

function onResizeEnd(): void {
  isResizing.value = false
  document.removeEventListener('mousemove', onResizeMove)
  document.removeEventListener('mouseup', onResizeEnd)
}

function handleDocumentClick(event: MouseEvent): void {
  const target = event.target as Node | null
  if (
    createMenuOpen.value &&
    createMenuRef.value &&
    target &&
    !createMenuRef.value.contains(target)
  ) {
    closeCreateMenu()
  }
  if (dirActionMenu.value && target) {
    const insideMenu = dirActionMenuRef.value?.contains(target) ?? false
    const onTrigger = target instanceof Element && Boolean(target.closest('[data-dir-menu-trigger]'))
    if (!insideMenu && !onTrigger) {
      closeDirActionMenu()
    }
  }
  if (requestActionMenu.value && target) {
    const insideMenu = requestActionMenuRef.value?.contains(target) ?? false
    const onTrigger = target instanceof Element && Boolean(target.closest('[data-req-menu-trigger]'))
    if (!insideMenu && !onTrigger) {
      closeRequestActionMenu()
    }
  }
}

function handleDocumentKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    if (createMenuOpen.value) closeCreateMenu()
    if (dirActionMenu.value) closeDirActionMenu()
    if (requestActionMenu.value) closeRequestActionMenu()
  }
}

onMounted(() => {
  document.addEventListener('mousedown', handleDocumentClick)
  document.addEventListener('keydown', handleDocumentKeydown)
  window.addEventListener('resize', repositionOpenMenus)
  window.addEventListener('blur', closeAllRowMenus)
})

watch(
  () => workbench.sidebarCollapsed,
  (collapsed) => {
    if (collapsed) {
      closeCreateMenu()
      closeAllRowMenus()
    }
  },
)

async function loadHistory(): Promise<void> {
  const seq = ++historySeq
  historyLoading.value = true
  try {
    const rows = await hostClient.debugHistoryList({
      workspace_id: workspace.activeWorkspaceId,
      search: historySearch.value.trim() || null,
      method: historyMethodFilter.value === 'ALL' ? null : historyMethodFilter.value,
      limit: 200,
    })
    if (seq !== historySeq) return
    historyRecords.value = rows
  } catch {
    if (seq === historySeq) historyRecords.value = []
  } finally {
    if (seq === historySeq) historyLoading.value = false
  }
}

watch(sidebarView, (view) => {
  hideHoverCard()
  if (view === 'history') {
    closeCreateMenu()
    closeAllRowMenus()
    void loadHistory()
  }
})

watch(
  () => [workspace.activeWorkspaceId, debug.outboundConsole.length],
  () => {
    if (sidebarView.value === 'history') {
      void loadHistory()
    }
  },
)

watch(
  () => undoHistory.debugHistoryRevision,
  () => {
    if (sidebarView.value === 'history') {
      void loadHistory()
    }
  },
)

watch([historySearch, historyMethodFilter], () => {
  if (sidebarView.value !== 'history') return
  if (historyDebounceTimer) clearTimeout(historyDebounceTimer)
  historyDebounceTimer = setTimeout(() => {
    void loadHistory()
  }, 150)
})

const historyGroups = computed<HistoryDayGroup[]>(() => {
  const now = new Date()
  const todayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  const yesterdayKey = `${yesterday.getFullYear()}-${yesterday.getMonth()}-${yesterday.getDate()}`

  const buckets: Record<'today' | 'yesterday' | 'earlier', DebugHistoryRecord[]> = {
    today: [],
    yesterday: [],
    earlier: [],
  }
  for (const rec of historyRecords.value) {
    const d = new Date(rec.created_at_utc)
    if (Number.isNaN(d.getTime())) {
      buckets.earlier.push(rec)
      continue
    }
    const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
    if (key === todayKey) buckets.today.push(rec)
    else if (key === yesterdayKey) buckets.yesterday.push(rec)
    else buckets.earlier.push(rec)
  }

  const toListItems = (recs: DebugHistoryRecord[], groupKey: HistoryDayGroupKey): HistoryListItem[] =>
    recs.map((rec) => {
      const snap = parseHistorySnapshot(rec)
      return {
        rec,
        urlLabel: rec.url || t('workbench.hoverCardEmptyUrl'),
        timeLabel: formatHistoryTime(rec.created_at_utc, groupKey),
        fullTime: formatHistoryFullTime(rec.created_at_utc),
        shortId: formatHistoryShortId(rec, snap.requestId),
        requestId: snap.requestId,
        tooltip: buildHistoryTooltip(rec, snap.requestId, formatDurationMs),
      }
    })

  const out: HistoryDayGroup[] = []
  if (buckets.today.length > 0) {
    out.push({
      key: 'today',
      label: t('workbench.historyToday'),
      items: toListItems(buckets.today, 'today'),
    })
  }
  if (buckets.yesterday.length > 0) {
    out.push({
      key: 'yesterday',
      label: t('workbench.historyYesterday'),
      items: toListItems(buckets.yesterday, 'yesterday'),
    })
  }
  if (buckets.earlier.length > 0) {
    out.push({
      key: 'earlier',
      label: t('workbench.historyEarlier'),
      items: toListItems(buckets.earlier, 'earlier'),
    })
  }
  return out
})

function isHistoryActive(rec: DebugHistoryRecord): boolean {
  const active = tabs.activeTab
  return Boolean(active && active.kind === 'quick_request' && active.historyId === rec.id)
}

function historyStatusTone(code: number | null | undefined): string {
  if (!code) return 'danger'
  if (code >= 200 && code < 300) return 'success'
  if (code >= 300 && code < 400) return 'accent'
  if (code >= 400 && code < 500) return 'warning'
  return 'danger'
}

function handleReplayHistory(rec: DebugHistoryRecord, pin = false): void {
  hideHoverCard()
  const snap = parseHistorySnapshot(rec)
  const tooltip = buildHistoryTooltip(rec, snap.requestId, formatDurationMs)
  const { tab, hydratedNeeded } = tabs.openHistoryTab(rec.id, 'http', {
    method: rec.method || 'GET',
    title: buildHistoryTabTitle(rec),
    tooltip,
    workspaceId: workspace.activeWorkspaceId,
  })
  if (hydratedNeeded || !debug.getTabState(tab.id)) {
    debug.hydrateFromHistory(tab.id, rec)
  }
  if (pin) {
    tabs.pinTab(tab.id)
  }
  workbench.setActiveModule('api_caller')
}

function handleSaveHistoryToCollection(rec: DebugHistoryRecord): void {
  if (!workspace.activeWorkspaceId) return
  const snap = parseHistorySnapshot(rec)
  const draft = requests.createDefaultSavedRequest('http', '')
  draft.name = rec.url.replace(/^https?:\/\//i, '').slice(0, 48) || `${rec.method} Request`
  draft.method = (rec.method || 'GET').toUpperCase()
  draft.url = rec.url
  draft.params = parseQueryParamsFromUrl(rec.url).map((r) => ({
    key: r.key,
    value: r.value,
    enabled: r.enabled,
    description: r.description ?? '',
  }))
  draft.headers = snap.headers.map(([k, v]) => ({
    key: k,
    value: v,
    enabled: true,
    description: '',
  }))
  if (snap.bodyPreview && !isMaskedSecretPlaceholder(snap.bodyPreview)) {
    draft.body_mode = normalizeBodyMode(inferBodyModeFromContentType(snap.contentType))
    draft.body_text = snap.bodyPreview
  }
  const beforeTree = requests.captureTreeSnapshot()
  const inserted = requests.upsertRequest(draft, { markContentDirty: false })
  if (inserted) {
    recordTreeChange(beforeTree, 'undo.createRequest')
    workbench.setActiveModule('api_caller')
    tabs.openRequestTab(workspace.activeWorkspaceId, inserted)
    void autoSaveTree()
  }
}

async function handleDeleteHistory(rec: DebugHistoryRecord): Promise<void> {
  if (undoHistory.historyUndoBusy) return
  const targetWorkspaceId = workspace.activeWorkspaceId
  hideHoverCard()
  const accepted = await workbench.requestConfirm({
    title: t('confirm.deleteHistoryTitle'),
    message: t('confirm.deleteHistoryMessage', { shortcut: formatShortcut('Z') }),
    detail: `${rec.method} ${rec.url || t('workbench.hoverCardEmptyUrl')}`,
    confirmText: t('confirm.deleteAction'),
    tone: 'danger',
  })
  if (!accepted) return
  try {
    const ok = await hostClient.debugHistoryDelete(rec.id)
    if (ok) {
      if (workspace.activeWorkspaceId === targetWorkspaceId) {
        historyRecords.value = historyRecords.value.filter((r) => r.id !== rec.id)
        undoHistory.recordDebugHistoryDeletion(
          targetWorkspaceId,
          [rec],
          'undo.deleteHistory',
        )
      }
    }
  } catch {
    // Keep UI state intact if delete fails.
  }
}

async function handleClearHistory(): Promise<void> {
  if (historyRecords.value.length === 0 || undoHistory.historyUndoBusy) return
  const targetWorkspaceId = workspace.activeWorkspaceId
  hideHoverCard()
  const count = historyRecords.value.length
  const shortcut = formatShortcut('Z')
  const accepted = await workbench.requestConfirm({
    title: t('confirm.clearHistoryTitle'),
    message: targetWorkspaceId
      ? t('confirm.clearHistoryWorkspaceMessage', { n: count, shortcut })
      : t('confirm.clearHistoryAllMessage', { n: count, shortcut }),
    confirmText: t('confirm.clearAction'),
    tone: 'danger',
  })
  if (!accepted) return
  try {
    const deleted = await hostClient.debugHistoryClearReturning(targetWorkspaceId)
    if (workspace.activeWorkspaceId === targetWorkspaceId) {
      historyRecords.value = []
      if (deleted.length > 0) {
        undoHistory.recordDebugHistoryDeletion(
          targetWorkspaceId,
          deleted,
          'undo.clearHistory',
          { count: deleted.length },
        )
      }
    }
  } catch {
    // Keep UI state intact if clear fails.
  }
}

onBeforeUnmount(() => {
  clearHoverTimers()
  if (debounceTimer) clearTimeout(debounceTimer)
  if (historyDebounceTimer) clearTimeout(historyDebounceTimer)
  if (errorTimer) clearTimeout(errorTimer)
  if (suppressClickTimer) clearTimeout(suppressClickTimer)
  cancelTreeDrag()
  document.body.classList.remove(BODY_DRAGGING_CLASS)
  document.removeEventListener('mousedown', handleDocumentClick)
  document.removeEventListener('keydown', handleDocumentKeydown)
  window.removeEventListener('resize', repositionOpenMenus)
  window.removeEventListener('blur', closeAllRowMenus)
  document.removeEventListener('mousemove', onResizeMove)
  document.removeEventListener('mouseup', onResizeEnd)
})
</script>

<template>
  <aside
    ref="sidebarRootRef"
    class="collection-sidebar"
    :class="{ 'has-open-menu': createMenuOpen }"
    :style="{ width: `${workbench.sidebarWidth}px` }"
    :data-sidebar-view="sidebarView"
    data-testid="request-collection-sidebar"
  >
    <!-- Parse Error Diagnostic Banner -->
    <button
      v-if="workspace.parseErrors.length > 0"
      type="button"
      class="parse-error-banner"
      @click="workbench.setParseErrorDrawerOpen(true)"
    >
      <AlertTriangle :size="14" class="parse-error-icon" />
      <span class="truncate">
        {{ t('workbench.statusParseErrors', { n: workspace.parseErrors.length }) }}
      </span>
      <ChevronRight :size="13" />
    </button>

    <!-- Top Search & Create Actions -->
    <div class="sidebar-header">
      <div class="sidebar-title-row">
        <span class="sidebar-title truncate">{{ t('workbench.moduleApiCaller') }}</span>
        <span v-if="requests.isDirty && sidebarView === 'collections'" class="sidebar-dirty-pill">
          {{ t('editor.dirty') }}
        </span>
      </div>

      <div class="sidebar-view-switch" role="tablist">
        <button
          type="button"
          role="tab"
          class="view-switch-btn"
          :class="{ 'is-active': sidebarView === 'collections' }"
          :aria-selected="sidebarView === 'collections'"
          @click="sidebarView = 'collections'"
        >
          <List :size="12" />
          <span>{{ t('workbench.sidebarCollections') }}</span>
        </button>
        <button
          type="button"
          role="tab"
          class="view-switch-btn"
          :class="{ 'is-active': sidebarView === 'history' }"
          :aria-selected="sidebarView === 'history'"
          @click="sidebarView = 'history'"
        >
          <Clock :size="12" />
          <span>{{ t('workbench.sidebarHistory') }}</span>
        </button>
      </div>

      <template v-if="sidebarView === 'collections'">
        <div class="search-action-row">
          <div
            class="search-box search-box--with-filter"
            :class="{ 'is-disabled': !workspace.activeWorkspaceId }"
          >
            <SmSelect
              class="search-proto-select"
              :class="{ 'is-filtered': protocolFilter !== 'all' }"
              :model-value="protocolFilter"
              :options="protocolFilterOptions"
              :disabled="!workspace.activeWorkspaceId"
              :menu-min-width="104"
              :aria-label="t('workbench.filterByProtocol')"
              data-testid="sidebar-protocol-filter"
              @update:model-value="protocolFilter = $event as ProtocolFilter"
            />
            <span class="search-divider" aria-hidden="true" />
            <div class="search-input-wrap">
              <Search :size="12" class="search-icon" />
              <input
                v-model="searchQuery"
                type="text"
                class="search-input"
                :class="{ 'has-value': Boolean(searchQuery) }"
                :disabled="!workspace.activeWorkspaceId"
                :placeholder="t('workbench.filterRequestsPlaceholder')"
              />
              <button
                v-if="searchQuery"
                type="button"
                class="search-clear"
                @click="searchQuery = ''"
              >
                <X :size="12" />
              </button>
            </div>
          </div>

          <div ref="createMenuRef" class="create-menu-anchor">
            <button
              type="button"
              class="search-add-btn"
              :class="{ 'is-open': createMenuOpen }"
              :disabled="!workspace.activeWorkspaceId"
              :title="t('workbench.createAction')"
              :aria-label="t('workbench.createAction')"
              :aria-expanded="createMenuOpen"
              aria-haspopup="menu"
              data-testid="sidebar-create-btn"
              @click="toggleCreateMenu"
            >
              <Plus :size="13" />
            </button>

            <div v-if="createMenuOpen" class="create-menu" role="menu">
              <div
                class="create-menu-sub-anchor"
                @mouseenter="protocolSubmenuOpen = true"
                @mouseleave="protocolSubmenuOpen = false"
                @focusin="protocolSubmenuOpen = true"
                @focusout="
                  (e) => {
                    const next = e.relatedTarget as Node | null
                    const cur = e.currentTarget as HTMLElement | null
                    if (!cur || !next || !cur.contains(next)) protocolSubmenuOpen = false
                  }
                "
              >
                <button
                  type="button"
                  class="new-api-menu-item has-submenu"
                  role="menuitem"
                  aria-haspopup="menu"
                  data-testid="sidebar-create-endpoint-btn"
                  @click="handleCreateRequest('http')"
                >
                  <FilePlus :size="13" class="menu-item-icon" />
                  <span class="menu-item-label">{{ t('workbench.newEndpoint') }}</span>
                  <ChevronRight :size="12" class="menu-item-arrow" />
                </button>

                <div v-if="protocolSubmenuOpen" class="new-api-submenu-bridge">
                  <div class="new-api-submenu" role="menu">
                    <button
                      v-for="opt in protocolCreateOptions"
                      :key="opt.protocol"
                      type="button"
                      class="new-api-menu-item"
                      role="menuitem"
                      @click="handleCreateRequest(opt.protocol)"
                    >
                      <span
                        class="sm-proto-badge sm-proto-badge--sm"
                        :class="`sm-proto-badge--${protocolDisplayBadge(opt.protocol).tone}`"
                      >
                        {{ opt.badge }}
                      </span>
                      <span>{{ t(opt.labelKey) }}</span>
                    </button>
                  </div>
                </div>
              </div>

              <button
                type="button"
                class="new-api-menu-item"
                role="menuitem"
                data-testid="sidebar-create-folder-btn"
                @click="handleCreateDirectory('')"
              >
                <FolderPlus :size="13" class="menu-item-icon" />
                <span class="menu-item-label">{{ t('workbench.newDirectory') }}</span>
              </button>
            </div>
          </div>
        </div>

        <!-- Inline Sidebar Error Notice -->
        <div
          v-if="sidebarError && workspace.activeWorkspaceId"
          class="sidebar-inline-error"
          role="alert"
        >
          <span class="truncate">{{ sidebarError }}</span>
          <button
            type="button"
            class="row-action-btn"
            :aria-label="t('modals.cancel')"
            @click="clearSidebarError"
          >
            <X :size="11" />
          </button>
        </div>
      </template>

      <template v-else>
        <div class="search-action-row">
          <div class="search-box search-box--with-filter">
            <SmSelect
              v-model="historyMethodFilter"
              class="search-proto-select"
              :class="{ 'is-filtered': historyMethodFilter !== 'ALL' }"
              :options="historyMethodOptions"
              :menu-min-width="104"
              :aria-label="t('workbench.filterByMethod')"
              data-testid="sidebar-history-method-filter"
            />
            <span class="search-divider" aria-hidden="true" />
            <div class="search-input-wrap">
              <Search :size="12" class="search-icon" />
              <input
                v-model="historySearch"
                type="text"
                class="search-input"
                :class="{ 'has-value': Boolean(historySearch) }"
                :placeholder="t('workbench.historySearchPlaceholder')"
              />
              <button
                v-if="historySearch"
                type="button"
                class="search-clear"
                @click="historySearch = ''"
              >
                <X :size="12" />
              </button>
            </div>
          </div>

          <button
            type="button"
            class="search-add-btn search-add-btn--danger"
            :disabled="historyRecords.length === 0"
            :title="t('workbench.historyClear')"
            :aria-label="t('workbench.historyClear')"
            @click="handleClearHistory"
          >
            <Trash2 :size="13" />
          </button>
        </div>
      </template>
    </div>

    <!-- History View -->
    <div v-if="sidebarView === 'history'" class="sidebar-tree sm-scroll" @scroll.passive="hideHoverCard">
      <div v-if="!historyLoading && historyGroups.length === 0" class="sm-empty-state">
        <Clock :size="24" class="empty-icon" />
        <p class="empty-text">{{ t('workbench.historyEmpty') }}</p>
      </div>
      <div v-else class="tree-groups">
        <div v-for="group in historyGroups" :key="group.key" class="tree-group">
          <div class="history-day-label">{{ group.label }}</div>
          <div
            v-for="item in group.items"
            :key="item.rec.id"
            v-memo="[
              item.rec.id,
              item.urlLabel,
              item.rec.status_code,
              item.rec.latency_ms,
              item.timeLabel,
              item.shortId,
              isHistoryActive(item.rec),
            ]"
            class="api-row history-row"
            :class="{ 'is-active': isHistoryActive(item.rec) }"
            @mouseenter="scheduleHistoryHover(item, $event)"
            @mouseleave="scheduleHideHoverCard()"
            @click="handleReplayHistory(item.rec)"
            @dblclick="handleReplayHistory(item.rec, true)"
          >
            <span
              class="sm-proto-badge sm-proto-badge--sm"
              :class="`sm-proto-badge--${protocolDisplayBadge('http', item.rec.method).tone}`"
            >
              {{ item.rec.method }}
            </span>

            <div class="api-row-meta">
              <div
                class="api-row-name sm-mono truncate"
                :class="{ 'is-empty-url': !item.rec.url }"
              >
                {{ item.urlLabel }}
              </div>
              <div class="history-row-meta">
                <span
                  class="history-status-pill sm-mono"
                  :class="`history-status-pill--${historyStatusTone(item.rec.status_code)}`"
                >
                  {{ item.rec.status_code ?? 'ERR' }}
                </span>
                <span
                  v-if="item.rec.latency_ms !== null && item.rec.latency_ms !== undefined"
                  class="api-row-path history-meta-text sm-mono"
                >
                  {{ formatDurationMs(item.rec.latency_ms) }}
                </span>
                <template v-if="item.timeLabel">
                  <span class="history-meta-sep" aria-hidden="true">·</span>
                  <span class="api-row-path history-meta-text sm-mono">
                    {{ item.timeLabel }}
                  </span>
                </template>
                <template v-if="item.shortId">
                  <span class="history-meta-sep" aria-hidden="true">·</span>
                  <span class="history-req-id sm-mono truncate">
                    #{{ item.shortId }}
                  </span>
                </template>
              </div>
            </div>

            <div class="row-actions" @click.stop @mouseenter="hideHoverCard">
              <button
                v-if="workspace.activeWorkspaceId"
                type="button"
                class="row-action-btn"
                :title="t('workbench.historySaveToCollection')"
                @click="handleSaveHistoryToCollection(item.rec)"
              >
                <Save :size="12" />
              </button>
              <button
                type="button"
                class="row-action-btn row-action-btn--danger"
                :title="t('workbench.historyDelete')"
                @click="handleDeleteHistory(item.rec)"
              >
                <Trash2 :size="12" />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Directory Tree / Empty States -->
    <div
      v-else
      ref="sidebarTreeRef"
      class="sidebar-tree sm-scroll"
      :class="{ 'is-tree-dragging': isDraggingActive }"
      @scroll.passive="closeAllRowMenus"
    >
      <!-- No workspace open -->
      <div v-if="!workspace.activeWorkspaceId" class="sm-empty-state">
        <FolderOpen :size="26" class="empty-icon" />
        <p class="empty-text">{{ t('tree.noWorkspaceSelected') }}</p>
        <div v-if="sidebarError" class="sm-alert sm-alert--danger" role="alert">
          <span>{{ sidebarError }}</span>
        </div>
        <div class="empty-actions">
          <button
            type="button"
            class="sm-btn sm-btn--primary sm-btn--sm"
            @click="workbench.openCreateWorkspaceModal()"
          >
            <Plus :size="13" />
            <span>{{ t('workbench.workspaceCreate') }}</span>
          </button>
        </div>
      </div>

      <!-- Workspace has zero saved requests -->
      <div
        v-else-if="requests.activeRequests.length === 0 && requests.activeDirectories.length === 0"
        class="sm-empty-state"
      >
        <Folder :size="26" class="empty-icon" />
        <p class="empty-text">{{ t('workbench.noRequestsInWorkspace') }}</p>
        <div class="empty-actions">
          <button
            type="button"
            class="sm-btn sm-btn--primary sm-btn--sm"
            @click="handleCreateRequest('http')"
          >
            <Plus :size="13" />
            <span>{{ t('workbench.newRequest') }}</span>
          </button>
          <button
            type="button"
            class="sm-btn sm-btn--sm"
            @click="tabs.openQuickRequestTab('http')"
          >
            <Zap :size="13" />
            <span>{{ t('workbench.quickRequest') }}</span>
          </button>
          <button
            v-if="workspace.activeApis.length > 0"
            type="button"
            class="sm-btn sm-btn--sm"
            data-testid="copy-from-mock-apis-btn"
            @click="handleCopyFromMockApis"
          >
            <Copy :size="13" />
            <span>{{ t('workbench.copyFromMockRoutes') }}</span>
          </button>
        </div>
      </div>

      <!-- Filtered empty -->
      <div v-else-if="flattenedRows.length === 0" class="sm-empty-state">
        <Search :size="22" class="empty-icon" />
        <p class="empty-text">{{ t('modals.commandEmpty') }}</p>
      </div>

      <!-- Nested Flattened Directory Tree -->
      <div v-else class="tree-groups">
        <template v-for="row in flattenedRows" :key="row.key">
          <!-- Folder rename inline row -->
          <div
            v-if="row.kind === 'dir' && renamingDirPath === row.dirPath"
            class="new-dir-row rename-dir-row"
            :style="rowIndentStyle(row.depth)"
          >
            <input
              :ref="bindRenameDirInput"
              v-model="renameDirInput"
              type="text"
              class="sm-input new-dir-input"
              @keydown.enter.prevent="commitRenameDir(row.dirPath)"
              @keydown.esc.prevent="cancelRenameDir"
            />
            <button
              type="button"
              class="row-action-btn"
              :title="t('api.save')"
              @click="commitRenameDir(row.dirPath)"
            >
              <Check :size="12" />
            </button>
            <button
              type="button"
              class="row-action-btn"
              :title="t('modals.cancel')"
              @click="cancelRenameDir"
            >
              <X :size="12" />
            </button>
          </div>

          <!-- Folder row -->
          <div
            v-else-if="row.kind === 'dir'"
            class="dir-row tree-drop-row"
            :class="[
              {
                'is-dragging-source': isRowDraggingSource(row),
                'is-menu-open': isDirMenuOpen(row.dirPath, false),
              },
              getRowDropClasses(row),
            ]"
            :style="rowIndentStyle(row.depth)"
            :title="row.dirPath"
            data-tree-kind="dir"
            :data-dir-path="row.dirPath"
            @mousedown="preventRowSelection($event)"
            @pointerdown="startRowPointerDrag(row, $event)"
            @click="toggleDir(row.dirPath)"
            @contextmenu.prevent="openDirContextMenu(row.dirPath, false, $event)"
          >
            <ChevronRight v-if="row.isCollapsed" :size="13" class="dir-chevron" />
            <ChevronDown v-else :size="13" class="dir-chevron" />
            <FolderOpen v-if="!row.isCollapsed" :size="14" class="dir-icon" />
            <Folder v-else :size="14" class="dir-icon" />
            <span class="dir-name truncate">{{ row.name }}</span>
            <span class="dir-count sm-mono">{{ row.totalRequestCount }}</span>

            <div class="row-actions" @click.stop @pointerdown.stop @mousedown.stop>
              <button
                type="button"
                class="row-action-btn"
                data-dir-menu-trigger
                :title="t('workbench.directoryMoreActions')"
                :aria-label="t('workbench.directoryMoreActions')"
                :aria-expanded="isDirMenuOpen(row.dirPath, false)"
                aria-haspopup="menu"
                @click="toggleDirActionMenu(row.dirPath, false, $event)"
              >
                <MoreHorizontal :size="14" />
              </button>
            </div>
          </div>

          <!-- Root requests group inline rename row -->
          <div
            v-else-if="row.kind === 'root_group' && renamingDirPath === '__root__'"
            class="new-dir-row rename-dir-row"
            :style="rowIndentStyle(row.depth)"
          >
            <input
              :ref="bindRenameDirInput"
              v-model="renameDirInput"
              type="text"
              class="sm-input new-dir-input"
              @keydown.enter.prevent="commitRenameRootDir"
              @keydown.esc.prevent="cancelRenameDir"
            />
            <button
              type="button"
              class="row-action-btn"
              :title="t('api.save')"
              @click="commitRenameRootDir"
            >
              <Check :size="12" />
            </button>
            <button
              type="button"
              class="row-action-btn"
              :title="t('modals.cancel')"
              @click="cancelRenameDir"
            >
              <X :size="12" />
            </button>
          </div>

          <!-- Root requests group header -->
          <div
            v-else-if="row.kind === 'root_group'"
            class="dir-row tree-drop-row"
            :class="[
              {
                'is-dragging-source': isRowDraggingSource(row),
                'is-menu-open': isDirMenuOpen('', true),
              },
              getRowDropClasses(row),
            ]"
            :style="rowIndentStyle(row.depth)"
            data-tree-kind="root-group"
            data-dir-path=""
            @mousedown="preventRowSelection($event)"
            @pointerdown="startRowPointerDrag(row, $event)"
            @click="toggleDir('__root__')"
            @contextmenu.prevent="openDirContextMenu('', true, $event)"
          >
            <ChevronRight v-if="row.isCollapsed" :size="13" class="dir-chevron" />
            <ChevronDown v-else :size="13" class="dir-chevron" />
            <FolderOpen v-if="!row.isCollapsed" :size="14" class="dir-icon" />
            <Folder v-else :size="14" class="dir-icon" />
            <span class="dir-name truncate">{{ row.label }}</span>
            <span class="dir-count sm-mono">{{ row.totalRequestCount }}</span>

            <div class="row-actions" @click.stop @pointerdown.stop @mousedown.stop>
              <button
                type="button"
                class="row-action-btn"
                data-dir-menu-trigger
                :title="t('workbench.directoryMoreActions')"
                :aria-label="t('workbench.directoryMoreActions')"
                :aria-expanded="isDirMenuOpen('', true)"
                aria-haspopup="menu"
                @click="toggleDirActionMenu('', true, $event)"
              >
                <MoreHorizontal :size="14" />
              </button>
            </div>
          </div>

          <!-- Request inline rename row -->
          <div
            v-else-if="row.kind === 'request' && renamingRequestId === row.request.id"
            class="new-dir-row rename-dir-row"
            :style="rowIndentStyle(row.depth)"
          >
            <span
              class="sm-proto-badge sm-proto-badge--sm"
              :class="`sm-proto-badge--${protocolDisplayBadge(row.request.protocol, row.request.method).tone}`"
            >
              {{ protocolDisplayBadge(row.request.protocol, row.request.method).label }}
            </span>
            <input
              :ref="bindRenameRequestInput"
              v-model="renameRequestInput"
              type="text"
              class="sm-input new-dir-input"
              @keydown.enter.prevent="commitRenameRequest(row.request.id)"
              @keydown.esc.prevent="cancelRenameRequest"
            />
            <button
              type="button"
              class="row-action-btn"
              :title="t('api.save')"
              @click="commitRenameRequest(row.request.id)"
            >
              <Check :size="12" />
            </button>
            <button
              type="button"
              class="row-action-btn"
              :title="t('modals.cancel')"
              @click="cancelRenameRequest"
            >
              <X :size="12" />
            </button>
          </div>

          <!-- Request row -->
          <div
            v-else-if="row.kind === 'request'"
            class="api-row tree-drop-row"
            :class="[
              {
                'is-active': isRequestActive(row.request),
                'is-dragging-source': isRowDraggingSource(row),
                'is-menu-open': isRequestMenuOpen(row.request.id),
              },
              getRowDropClasses(row),
            ]"
            :style="rowIndentStyle(row.depth)"
            data-tree-kind="request"
            :data-dir-path="row.dirPath"
            :data-request-id="row.request.id"
            @mouseenter="scheduleCollectionHover(row.request, $event)"
            @mouseleave="scheduleHideHoverCard()"
            @mousedown="preventRowSelection($event)"
            @pointerdown="startRowPointerDrag(row, $event)"
            @click="handleSelectRequest(row.request)"
            @contextmenu.prevent="openRequestContextMenu(row.request, $event)"
          >
            <span
              class="sm-proto-badge sm-proto-badge--sm"
              :class="`sm-proto-badge--${protocolDisplayBadge(row.request.protocol, row.request.method).tone}`"
            >
              {{ protocolDisplayBadge(row.request.protocol, row.request.method).label }}
            </span>

            <div class="api-row-meta">
              <div class="api-row-name truncate">{{ row.request.name || row.request.url || row.request.id }}</div>
              <div class="api-row-path sm-mono truncate">{{ row.request.url || row.request.id }}</div>
            </div>

            <div class="row-actions" @click.stop @pointerdown.stop @mousedown.stop @mouseenter="hideHoverCard">
              <button
                type="button"
                class="row-action-btn"
                data-req-menu-trigger
                :title="t('workbench.requestMoreActions')"
                :aria-label="t('workbench.requestMoreActions')"
                :aria-expanded="isRequestMenuOpen(row.request.id)"
                aria-haspopup="menu"
                @click="toggleRequestActionMenu(row.request, $event)"
              >
                <MoreHorizontal :size="14" />
              </button>
            </div>
          </div>
        </template>

        <!-- Bottom Root Drop Zone (visible while dragging) -->
        <div
          v-if="isDraggingActive"
          class="root-dropzone"
          :class="{ 'is-active-drop': dropTarget?.kind === 'root' }"
          data-tree-kind="root-dropzone"
        >
          {{ t('workbench.dropToRootHint') }}
        </div>
      </div>
    </div>

    <!-- Teleported Directory "..." Action Menu -->
    <Teleport to="body">
      <div
        v-if="dirActionMenu"
        ref="dirActionMenuRef"
        class="dir-action-menu"
        :style="dirActionMenuStyle"
        role="menu"
        @mousedown.stop
      >
        <button
          type="button"
          class="dir-menu-item"
          role="menuitem"
          data-testid="dir-menu-rename-btn"
          @click="dirActionMenu.isRoot ? startRenameRootDir() : startRenameDir(dirActionMenu.dirPath)"
        >
          <Pencil :size="13" class="dir-menu-icon" />
          <span class="dir-menu-label">{{ t('workbench.rename') }}</span>
        </button>

        <div
          class="dir-menu-sub-anchor"
          @mouseenter="dirActionSubmenuOpen = true"
          @mouseleave="dirActionSubmenuOpen = false"
          @focusin="dirActionSubmenuOpen = true"
          @focusout="
            (e) => {
              const next = e.relatedTarget as Node | null
              const cur = e.currentTarget as HTMLElement | null
              if (!cur || !next || !cur.contains(next)) dirActionSubmenuOpen = false
            }
          "
        >
          <button
            type="button"
            class="dir-menu-item"
            role="menuitem"
            aria-haspopup="menu"
            data-testid="dir-menu-new-endpoint-btn"
            @click="handleCreateRequest('http', dirActionMenu.isRoot ? '' : dirActionMenu.dirPath)"
          >
            <FilePlus :size="13" class="dir-menu-icon" />
            <span class="dir-menu-label">{{ t('workbench.newEndpoint') }}</span>
            <ChevronRight :size="12" class="dir-menu-arrow" />
          </button>

          <div
            v-if="dirActionSubmenuOpen"
            ref="dirSubmenuRef"
            class="dir-menu-submenu-bridge"
            :style="dirSubmenuStyle"
          >
            <div class="dir-menu-submenu" role="menu">
              <button
                v-for="opt in protocolCreateOptions"
                :key="opt.protocol"
                type="button"
                class="dir-menu-item"
                role="menuitem"
                @click="handleCreateRequest(opt.protocol, dirActionMenu.isRoot ? '' : dirActionMenu.dirPath)"
              >
                <span
                  class="sm-proto-badge sm-proto-badge--sm"
                  :class="`sm-proto-badge--${protocolDisplayBadge(opt.protocol).tone}`"
                >
                  {{ opt.badge }}
                </span>
                <span>{{ t(opt.labelKey) }}</span>
              </button>
            </div>
          </div>
        </div>

        <button
          type="button"
          class="dir-menu-item"
          role="menuitem"
          data-testid="dir-menu-new-folder-btn"
          @click="dirActionMenu.isRoot ? handleCreateSubdirInRoot() : handleCreateDirectory(dirActionMenu.dirPath)"
        >
          <FolderPlus :size="13" class="dir-menu-icon" />
          <span class="dir-menu-label">{{ t('workbench.newDirectory') }}</span>
        </button>

        <button
          type="button"
          class="dir-menu-item"
          role="menuitem"
          data-testid="dir-menu-duplicate-btn"
          @click="handleDuplicateDirRow(dirActionMenu.dirPath, dirActionMenu.isRoot)"
        >
          <Copy :size="13" class="dir-menu-icon" />
          <span class="dir-menu-label">{{ t('workbench.duplicate') }}</span>
        </button>

        <div class="dir-menu-divider" />
        <button
          type="button"
          class="dir-menu-item dir-menu-item--danger"
          role="menuitem"
          data-testid="dir-menu-delete-btn"
          @click="handleDeleteDirRow(dirActionMenu.dirPath, dirActionMenu.isRoot)"
        >
          <Trash2 :size="13" class="dir-menu-icon" />
          <span class="dir-menu-label">{{ t('workbench.deleteDirectory') }}</span>
        </button>
      </div>
    </Teleport>

    <!-- Teleported Request "..." Action Menu -->
    <Teleport to="body">
      <div
        v-if="requestActionMenu"
        ref="requestActionMenuRef"
        class="dir-action-menu"
        :style="requestActionMenuStyle"
        role="menu"
        @mousedown.stop
      >
        <button
          type="button"
          class="dir-menu-item"
          role="menuitem"
          data-testid="req-menu-rename-btn"
          @click="startRenameRequest(requestActionMenu.request)"
        >
          <Pencil :size="13" class="dir-menu-icon" />
          <span class="dir-menu-label">{{ t('workbench.rename') }}</span>
        </button>

        <button
          type="button"
          class="dir-menu-item"
          role="menuitem"
          data-testid="req-menu-duplicate-btn"
          @click="handleDuplicateRequest(requestActionMenu.request)"
        >
          <Copy :size="13" class="dir-menu-icon" />
          <span class="dir-menu-label">{{ t('workbench.duplicate') }}</span>
        </button>

        <div class="dir-menu-divider" />
        <button
          type="button"
          class="dir-menu-item dir-menu-item--danger"
          role="menuitem"
          data-testid="req-menu-delete-btn"
          @click="handleDeleteRequest(requestActionMenu.request)"
        >
          <Trash2 :size="13" class="dir-menu-icon" />
          <span class="dir-menu-label">{{ t('workbench.delete') }}</span>
        </button>
      </div>
    </Teleport>

    <!-- Floating Drag Ghost -->
    <Teleport to="body">
      <div
        v-if="dragState && dragState.active"
        class="tree-drag-ghost"
        :style="ghostStyle"
      >
        <Folder v-if="dragState.kind === 'dir'" :size="13" class="ghost-folder-icon" />
        <span
          v-else
          class="sm-proto-badge sm-proto-badge--sm"
          :class="`sm-proto-badge--${dragState.badgeTone}`"
        >
          {{ dragState.badgeLabel }}
        </span>
        <span class="truncate">{{ dragState.label }}</span>
      </div>
    </Teleport>

    <SidebarItemHoverCard
      :payload="hoverCardPayload"
      :anchor-rect="hoverCardAnchorRect"
      :sidebar-right="hoverCardSidebarRight"
    />

    <!-- Draggable Right Resize Handle -->
    <div
      class="sm-split-handle sm-split-handle--vertical sidebar-resizer"
      :class="{ 'is-dragging': isResizing }"
      @mousedown.prevent="onResizeStart"
    />
  </aside>
</template>

<style scoped>
.collection-sidebar {
  position: relative;
  flex: 0 0 auto;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--sm-wb-panel);
  border-right: 1px solid var(--sm-wb-border);
  min-width: 210px;
  max-width: 440px;
  -webkit-user-select: none;
  user-select: none;
}

.collection-sidebar.has-open-menu {
  z-index: var(--sm-wb-z-popover);
}

.sidebar-resizer {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
}

.parse-error-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 10px;
  border: none;
  border-bottom: 1px solid var(--sm-wb-danger-border);
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
  font-size: 12px;
  font-weight: 600;
  text-align: left;
  transition: background var(--sm-wb-ease);
}

.parse-error-banner:hover {
  background: var(--sm-wb-hover);
}

.parse-error-icon {
  flex-shrink: 0;
}

.sidebar-header {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 10px 8px;
  border-bottom: 1px solid var(--sm-wb-border);
}

.sidebar-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 20px;
  gap: 6px;
}

.sidebar-title {
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.02em;
  color: var(--sm-wb-text-secondary);
  text-transform: uppercase;
}

.sidebar-dirty-pill {
  padding: 1px 6px;
  border-radius: var(--sm-wb-radius-pill);
  background: var(--sm-wb-warning-soft);
  border: 1px solid var(--sm-wb-warning-border);
  color: var(--sm-wb-warning);
  font-size: 10px;
  font-weight: 600;
  flex-shrink: 0;
}

.search-action-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.search-box {
  position: relative;
  display: flex;
  align-items: center;
  flex: 1 1 auto;
  min-width: 0;
}

.search-icon {
  position: absolute;
  left: 9px;
  color: var(--sm-wb-text-muted);
  pointer-events: none;
}

.search-input {
  width: 100%;
  height: 28px;
  padding: 0 26px 0 28px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-input-bg);
  color: var(--sm-wb-text);
  font-size: 12px;
  -webkit-user-select: text;
  user-select: text;
}

.search-input:focus-visible {
  outline: none;
  border-color: var(--sm-wb-accent);
  box-shadow: 0 0 0 2px var(--sm-wb-accent-soft);
}

@media (forced-colors: active) {
  .search-input:focus-visible {
    outline: 2px solid Highlight;
    outline-offset: 1px;
  }
}

.search-clear {
  position: absolute;
  right: 6px;
  width: 18px;
  height: 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--sm-wb-radius-xs);
  background: transparent;
  color: var(--sm-wb-text-muted);
}

.search-clear:hover {
  color: var(--sm-wb-text);
}

.search-box--with-filter {
  height: 28px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-input-bg);
  overflow: hidden;
  transition:
    border-color var(--sm-wb-ease),
    box-shadow var(--sm-wb-ease);
}

.search-box--with-filter:focus-within,
.search-box--with-filter:has(.sm-select-trigger.is-open) {
  border-color: var(--sm-wb-accent);
  box-shadow: 0 0 0 2px var(--sm-wb-accent-soft);
}

.search-box--with-filter.is-disabled {
  opacity: 0.65;
}

.search-box--with-filter .search-proto-select {
  height: 100%;
  width: auto;
  min-width: 48px;
  max-width: 74px;
  padding: 0 4px 0 7px;
  gap: 2px;
  border: none;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  font-size: 11px;
  font-weight: 600;
  color: var(--sm-wb-text-secondary);
  flex: 0 0 auto;
}

.search-box--with-filter .search-proto-select:hover:not(:disabled),
.search-box--with-filter .search-proto-select.is-open {
  border: none;
  box-shadow: none;
  outline: none;
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.search-box--with-filter .search-proto-select:focus-visible {
  border: none;
  box-shadow: none;
  outline: none;
}

.search-box--with-filter .search-proto-select :deep(.sm-select-chevron) {
  width: 11px;
  height: 11px;
}

.search-divider {
  width: 1px;
  height: 14px;
  flex: 0 0 auto;
  background: var(--sm-wb-border);
  pointer-events: none;
}

.search-input-wrap {
  position: relative;
  display: flex;
  align-items: center;
  flex: 1 1 auto;
  min-width: 0;
  height: 100%;
}

.search-box--with-filter .search-icon {
  left: 6px;
}

.search-box--with-filter .search-input {
  flex: 1 1 auto;
  min-width: 0;
  width: 100%;
  height: 100%;
  padding: 0 6px 0 21px;
  border: none;
  border-radius: 0;
  background: transparent;
  text-overflow: ellipsis;
}

.search-box--with-filter .search-input.has-value {
  padding-right: 22px;
}

.search-box--with-filter .search-input:focus-visible {
  outline: none;
  border: none;
  box-shadow: none;
}

.search-box--with-filter .search-clear {
  right: 4px;
}

@media (forced-colors: active) {
  .search-box--with-filter:focus-within {
    outline: 2px solid Highlight;
    outline-offset: 1px;
  }

  .search-box--with-filter .search-input:focus-visible {
    outline: none;
    outline-offset: 0;
  }
}

.create-menu-anchor {
  position: relative;
  flex: 0 0 auto;
}

.search-add-btn {
  width: 24px;
  height: 24px;
  padding: 0;
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  color: var(--sm-wb-text-secondary);
  cursor: pointer;
  transition:
    background var(--sm-wb-ease),
    border-color var(--sm-wb-ease),
    color var(--sm-wb-ease);
}

.search-add-btn:hover:not(:disabled),
.search-add-btn.is-open:not(:disabled) {
  background: var(--sm-wb-accent-soft);
  border-color: var(--sm-wb-accent-border);
  color: var(--sm-wb-accent);
}

.search-add-btn--danger:hover:not(:disabled) {
  background: var(--sm-wb-danger-soft);
  border-color: var(--sm-wb-danger-border);
  color: var(--sm-wb-danger);
}

.search-add-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

.create-menu {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  z-index: var(--sm-wb-z-popover);
  min-width: 156px;
  padding: 4px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-elevated);
  box-shadow: var(--sm-wb-shadow-popover);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.create-menu-sub-anchor {
  position: relative;
}

.new-api-submenu-bridge {
  position: absolute;
  top: -4px;
  left: 100%;
  padding-left: 6px;
  z-index: var(--sm-wb-z-popover);
}

.new-api-submenu {
  min-width: 164px;
  padding: 4px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-elevated);
  box-shadow: var(--sm-wb-shadow-popover);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.new-api-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border: none;
  border-radius: var(--sm-wb-radius-sm);
  background: transparent;
  color: var(--sm-wb-text-regular);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.new-api-menu-item:hover {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.menu-item-icon {
  color: var(--sm-wb-text-muted);
  flex-shrink: 0;
}

.new-api-menu-item:hover .menu-item-icon {
  color: var(--sm-wb-accent);
}

.menu-item-label {
  flex: 1 1 auto;
}

.menu-item-arrow {
  color: var(--sm-wb-text-muted);
  flex-shrink: 0;
}

.header-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.new-dir-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.rename-dir-row {
  padding: 2px 6px;
}

.new-dir-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 26px;
  font-size: 12px;
  -webkit-user-select: text;
  user-select: text;
}

.sidebar-inline-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 4px 8px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-danger-border);
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
  font-size: 11px;
  line-height: 1.3;
}

.sidebar-tree {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 6px 6px 14px;
}

.sidebar-tree.is-tree-dragging {
  cursor: grabbing;
}

.empty-icon {
  color: var(--sm-wb-text-muted);
}

.empty-text {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--sm-wb-text-secondary);
}

.empty-actions {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  width: 100%;
  max-width: 196px;
  gap: 6px;
}

.empty-actions .sm-btn {
  width: 100%;
  justify-content: flex-start;
  padding: 0 12px;
}

.tree-groups {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.tree-drop-row {
  position: relative;
}

.tree-drop-row.is-dragging-source {
  opacity: 0.42;
}

.tree-drop-row.is-drop-before::before,
.tree-drop-row.is-drop-after::after {
  content: '';
  position: absolute;
  left: 4px;
  right: 4px;
  height: 2px;
  border-radius: 2px;
  background: var(--sm-wb-accent);
  pointer-events: none;
  z-index: 2;
}

.tree-drop-row.is-drop-before::before {
  top: -1px;
}

.tree-drop-row.is-drop-after::after {
  bottom: -1px;
}

.tree-drop-row.is-drop-inside {
  background: var(--sm-wb-accent-soft);
  outline: 1px solid var(--sm-wb-accent-border);
  outline-offset: -1px;
}

.tree-drop-row.is-drop-invalid {
  background: var(--sm-wb-danger-soft);
  outline: 1px dashed var(--sm-wb-danger-border);
  outline-offset: -1px;
}

.root-dropzone {
  margin-top: 8px;
  padding: 10px 8px;
  border: 1px dashed var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-sm);
  color: var(--sm-wb-text-muted);
  font-size: 11px;
  text-align: center;
  transition: background var(--sm-wb-ease), border-color var(--sm-wb-ease), color var(--sm-wb-ease);
}

.root-dropzone.is-active-drop {
  border-color: var(--sm-wb-accent);
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
}

.dir-row {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding-right: 6px;
  border-radius: var(--sm-wb-radius-sm);
  cursor: pointer;
  color: var(--sm-wb-text-regular);
  font-size: 12px;
  font-weight: 600;
}

.dir-row:hover,
.dir-row.is-menu-open {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.dir-chevron,
.dir-icon {
  color: var(--sm-wb-text-muted);
  flex-shrink: 0;
}

.dir-name {
  flex: 1 1 auto;
  min-width: 0;
}

.dir-count {
  font-size: 10.5px;
  color: var(--sm-wb-text-muted);
  flex-shrink: 0;
}

.api-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 6px;
  border-radius: var(--sm-wb-radius-sm);
  cursor: pointer;
  border: 1px solid transparent;
  transition: background var(--sm-wb-ease), border-color var(--sm-wb-ease);
}

.api-row:hover,
.api-row.is-menu-open {
  background: var(--sm-wb-hover);
}

.api-row.is-active {
  background: var(--sm-wb-accent-soft);
  border-color: var(--sm-wb-accent-border);
}

.api-row-meta {
  flex: 1 1 auto;
  min-width: 0;
}

.api-row-name {
  font-size: 12px;
  font-weight: 500;
  color: var(--sm-wb-text);
  line-height: 1.3;
}

.api-row-path {
  font-size: 10.5px;
  color: var(--sm-wb-text-muted);
  line-height: 1.25;
}

.row-actions {
  display: none;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.dir-row:hover .row-actions,
.dir-row.is-menu-open .row-actions,
.api-row:hover .row-actions,
.api-row.is-menu-open .row-actions {
  display: inline-flex;
}

.dir-row:hover .dir-count,
.dir-row.is-menu-open .dir-count {
  display: none;
}

.row-action-btn {
  width: 20px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--sm-wb-radius-xs);
  background: transparent;
  color: var(--sm-wb-text-muted);
  cursor: pointer;
}

.row-action-btn:hover {
  background: var(--sm-wb-active);
  color: var(--sm-wb-text);
}

.row-action-btn--danger:hover {
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
}

.truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sidebar-view-switch {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 2px;
  padding: 2px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
}

.view-switch-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 0;
  height: 24px;
  padding: 0 8px;
  border: none;
  border-radius: var(--sm-wb-radius-xs);
  background: transparent;
  color: var(--sm-wb-text-secondary);
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
  transition: background 0.14s ease, color 0.14s ease;
}

.view-switch-btn:hover:not(.is-active) {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.view-switch-btn.is-active {
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
  font-weight: 600;
}

.history-day-label {
  padding: 6px 6px 2px;
  font-size: 10.5px;
  font-weight: 700;
  color: var(--sm-wb-text-muted);
  text-transform: uppercase;
}

.api-row-name.is-empty-url {
  color: var(--sm-wb-text-muted);
  font-style: italic;
  font-weight: 400;
}

.history-row-meta {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 2px;
  min-width: 0;
  overflow: hidden;
}

.history-status-pill {
  flex-shrink: 0;
  padding: 0 5px;
  border-radius: var(--sm-wb-radius-xs);
  font-size: 10px;
  font-weight: 600;
}

.history-meta-text {
  flex-shrink: 0;
}

.history-meta-sep {
  flex-shrink: 0;
  font-size: 10px;
  color: var(--sm-wb-text-muted);
  opacity: 0.65;
}

.history-req-id {
  font-size: 10.5px;
  color: var(--sm-wb-text-muted);
  opacity: 0.8;
  min-width: 0;
  line-height: 1.25;
}

.history-status-pill--success {
  background: var(--sm-wb-success-soft);
  color: var(--sm-wb-success);
}

.history-status-pill--accent {
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
}

.history-status-pill--warning {
  background: var(--sm-wb-warning-soft);
  color: var(--sm-wb-warning);
}

.history-status-pill--danger {
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
}
</style>

<style>
body.sm-tree-dragging-active,
body.sm-tree-dragging-active * {
  -webkit-user-select: none !important;
  user-select: none !important;
  cursor: grabbing !important;
}

.dir-action-menu {
  position: fixed;
  z-index: calc(var(--sm-z-menubar) + 5);
  min-width: 160px;
  padding: 4px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-elevated);
  box-shadow: var(--sm-wb-shadow-popover);
  display: flex;
  flex-direction: column;
  gap: 2px;
  -webkit-user-select: none;
  user-select: none;
}

.dir-menu-sub-anchor {
  position: relative;
}

.dir-menu-submenu-bridge {
  position: absolute;
  top: -4px;
  left: 100%;
  padding-left: 6px;
  z-index: calc(var(--sm-z-menubar) + 5);
}

.dir-menu-submenu {
  min-width: 164px;
  padding: 4px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-elevated);
  box-shadow: var(--sm-wb-shadow-popover);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.dir-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border: none;
  border-radius: var(--sm-wb-radius-sm);
  background: transparent;
  color: var(--sm-wb-text-regular);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.dir-menu-item:hover {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.dir-menu-item--danger {
  color: var(--sm-wb-danger);
}

.dir-menu-item--danger:hover {
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
}

.dir-menu-icon {
  color: var(--sm-wb-text-muted);
  flex-shrink: 0;
}

.dir-menu-item:hover .dir-menu-icon {
  color: var(--sm-wb-accent);
}

.dir-menu-item--danger .dir-menu-icon,
.dir-menu-item--danger:hover .dir-menu-icon {
  color: var(--sm-wb-danger);
}

.dir-menu-label {
  flex: 1 1 auto;
}

.dir-menu-arrow {
  color: var(--sm-wb-text-muted);
  flex-shrink: 0;
}

.dir-menu-divider {
  height: 1px;
  margin: 2px 4px;
  background: var(--sm-wb-border);
}

.tree-drag-ghost {
  position: fixed;
  top: 0;
  left: 0;
  z-index: var(--sm-wb-z-toast);
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 220px;
  padding: 4px 10px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-accent-border);
  background: var(--sm-wb-elevated);
  color: var(--sm-wb-text);
  box-shadow: var(--sm-wb-shadow-popover);
  font-size: 12px;
  font-weight: 500;
  pointer-events: none;
  -webkit-user-select: none;
  user-select: none;
}

.tree-drag-ghost .ghost-folder-icon {
  color: var(--sm-wb-accent);
  flex-shrink: 0;
}

.tree-drag-ghost .truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>

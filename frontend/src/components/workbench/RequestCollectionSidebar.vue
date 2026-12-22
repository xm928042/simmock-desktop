<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Folder,
  FolderOpen,
  FolderPlus,
  List,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Search,
  Trash2,
  X,
  Zap,
} from 'lucide-vue-next'
import { hostClient, isTauriRuntime } from '../../services/hostClient.ts'
import { useDebugStore } from '../../stores/debug.ts'
import { useRequestsStore } from '../../stores/requests.ts'
import { useTabsStore } from '../../stores/tabs.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type { DebugHistoryRecord, ProtocolKind, SavedRequestSpec } from '../../types/host.ts'
import {
  createKvRow,
  parseQueryParamsFromUrl,
  protocolDisplayBadge,
} from '../../utils/apiDraft.ts'
import { formatDurationMs } from '../../utils/durationFormat.ts'
import { formatHostError } from '../../utils/hostError.ts'
import { normalizeBodyMode } from '../../utils/httpDebugHelpers.ts'

type ProtocolFilter = 'all' | ProtocolKind
type SidebarView = 'collections' | 'history'

interface HistoryDayGroup {
  key: 'today' | 'yesterday' | 'earlier'
  label: string
  items: DebugHistoryRecord[]
}

interface RequestDirectoryGroup {
  dirPath: string
  label: string
  isRoot: boolean
  requests: SavedRequestSpec[]
}

const { t } = useI18n()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()
const requests = useRequestsStore()
const tabs = useTabsStore()
const debug = useDebugStore()

const sidebarView = ref<SidebarView>('collections')
const historyRecords = ref<DebugHistoryRecord[]>([])
const historyLoading = ref(false)
const historySearch = ref('')
const historyMethodFilter = ref<string>('ALL')
const HISTORY_METHODS = ['ALL', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const
let historySeq = 0
let historyDebounceTimer: ReturnType<typeof setTimeout> | null = null

const searchQuery = ref('')
const debouncedQuery = ref('')
const protocolFilter = ref<ProtocolFilter>('all')
const remoteMatchedRequestIds = ref<Set<string> | null>(null)
const newRequestMenuOpen = ref(false)
const creatingDir = ref(false)
const newDirPath = ref('')
const renamingDirPath = ref<string | null>(null)
const renameDirInput = ref('')
const collapsedDirs = reactive<Record<string, boolean>>({})
const isResizing = ref(false)
const sidebarError = ref('')

const newRequestMenuRef = ref<HTMLElement | null>(null)
const sidebarTreeRef = ref<HTMLElement | null>(null)

let debounceTimer: ReturnType<typeof setTimeout> | null = null
let searchSeq = 0

const protocolFilters: Array<{ id: ProtocolFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'http', label: 'HTTP' },
  { id: 'graphql', label: 'GQL' },
  { id: 'sse', label: 'SSE' },
  { id: 'websocket', label: 'WS' },
  { id: 'grpc', label: 'gRPC' },
]

const protocolCreateOptions: Array<{ protocol: ProtocolKind; labelKey: string; badge: string }> = [
  { protocol: 'http', labelKey: 'api.protocolHttp', badge: 'GET' },
  { protocol: 'graphql', labelKey: 'api.protocolGraphql', badge: 'GQL' },
  { protocol: 'sse', labelKey: 'api.protocolSse', badge: 'SSE' },
  { protocol: 'websocket', labelKey: 'api.protocolWebsocket', badge: 'WS' },
  { protocol: 'grpc', labelKey: 'api.protocolGrpc', badge: 'gRPC' },
]

function normalizeDir(dirPath: string): string {
  return dirPath.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/')
}

watch(
  () => workspace.activeWorkspaceId,
  () => {
    searchSeq += 1
    remoteMatchedRequestIds.value = null
    renamingDirPath.value = null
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

const directoryGroups = computed<RequestDirectoryGroup[]>(() => {
  const isFiltering = Boolean(debouncedQuery.value) || protocolFilter.value !== 'all'
  const dirMap = new Map<string, SavedRequestSpec[]>()

  if (!isFiltering) {
    for (const rawDir of requests.activeDirectories) {
      const normalized = normalizeDir(rawDir)
      if (normalized && !dirMap.has(normalized)) {
        dirMap.set(normalized, [])
      }
    }
  }

  const rootReqs: SavedRequestSpec[] = []
  for (const req of filteredRequests.value) {
    const dir = normalizeDir(req.directory_path)
    if (!dir) {
      rootReqs.push(req)
    } else {
      const bucket = dirMap.get(dir) ?? []
      bucket.push(req)
      dirMap.set(dir, bucket)
    }
  }

  const groups: RequestDirectoryGroup[] = []
  const sortedDirs = [...dirMap.keys()].sort((a, b) => a.localeCompare(b))
  for (const dirPath of sortedDirs) {
    const items = dirMap.get(dirPath) ?? []
    items.sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name))
    groups.push({
      dirPath,
      label: dirPath,
      isRoot: false,
      requests: items,
    })
  }

  if (rootReqs.length > 0 || (groups.length === 0 && !isFiltering && requests.activeRequests.length > 0)) {
    rootReqs.sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name))
    groups.push({
      dirPath: '',
      label: t('workbench.ungroupedRequests'),
      isRoot: true,
      requests: rootReqs,
    })
  }

  return groups
})

function isDirCollapsed(dirKey: string): boolean {
  return Boolean(collapsedDirs[dirKey])
}

function toggleDir(dirKey: string): void {
  collapsedDirs[dirKey] = !collapsedDirs[dirKey]
}

function isRequestActive(req: SavedRequestSpec): boolean {
  const active = tabs.activeTab
  if (!active || active.kind !== 'saved_request') return false
  return active.workspaceId === workspace.activeWorkspaceId && active.requestId === req.id
}

function handleSelectRequest(req: SavedRequestSpec): void {
  if (!workspace.activeWorkspaceId) return
  workbench.setActiveModule('api_caller')
  tabs.openRequestTab(workspace.activeWorkspaceId, req)
}

function handleCreateRequest(protocol: ProtocolKind, directoryPath = ''): void {
  newRequestMenuOpen.value = false
  if (!workspace.activeWorkspaceId) return
  const normalizedDir = normalizeDir(directoryPath)
  const draft = requests.createDefaultSavedRequest(protocol, normalizedDir)
  const port = workspace.activeMockStatus?.port ?? workspace.effectivePort
  if (draft.url.includes('127.0.0.1:9000')) {
    draft.url = draft.url.replace('127.0.0.1:9000', `127.0.0.1:${port}`)
  }
  const inserted = requests.upsertRequest(draft)
  if (inserted) {
    collapsedDirs[normalizedDir || '__root__'] = false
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
    const opened = tabs.openRequestTab(workspace.activeWorkspaceId, inserted)
    tabs.markTabDirty(opened.id, true)
    void nextTick(() => {
      sidebarTreeRef.value?.querySelector('.api-row.is-active')?.scrollIntoView({ block: 'nearest' })
    })
  }
}

function handleDuplicateRequest(req: SavedRequestSpec): void {
  if (!workspace.activeWorkspaceId) return
  const copy = requests.duplicateRequest(req.id)
  if (copy) {
    workbench.setActiveModule('api_caller')
    const opened = tabs.openRequestTab(workspace.activeWorkspaceId, copy)
    tabs.markTabDirty(opened.id, true)
  }
}

function handleDeleteRequest(req: SavedRequestSpec): void {
  const deleted = requests.deleteRequest(req.id)
  if (deleted) {
    const matching = tabs.tabs.filter(
      (tab) =>
        tab.kind === 'saved_request' &&
        tab.workspaceId === workspace.activeWorkspaceId &&
        tab.requestId === req.id,
    )
    for (const tab of matching) {
      tabs.closeTab(tab.id)
    }
  }
}

function handleCommitNewDir(): void {
  const trimmed = normalizeDir(newDirPath.value)
  if (trimmed) {
    requests.addDirectory(trimmed)
    collapsedDirs[trimmed] = false
  }
  newDirPath.value = ''
  creatingDir.value = false
}

function startRenameDir(dirPath: string): void {
  renamingDirPath.value = dirPath
  renameDirInput.value = dirPath
}

function cancelRenameDir(): void {
  renamingDirPath.value = null
  renameDirInput.value = ''
}

function commitRenameDir(oldDirPath: string): void {
  const next = normalizeDir(renameDirInput.value)
  if (next && next !== oldDirPath) {
    requests.renameDirectory(oldDirPath, next)
    collapsedDirs[next] = false
  }
  cancelRenameDir()
}

function handleDeleteDir(dirPath: string): void {
  requests.deleteDirectory(dirPath)
}

function handleCopyFromMockApis(): void {
  const wsId = workspace.activeWorkspaceId
  if (!wsId || workspace.activeApis.length === 0) return
  const copied = requests.copyFromMockApis(workspace.activeApis, workspace.activeBaseUrl)
  if (copied.length > 0) {
    const firstTab = tabs.openRequestTab(wsId, copied[0])
    tabs.markTabDirty(firstTab.id, true)
  }
}

async function handleOpenFolderQuick(): Promise<void> {
  sidebarError.value = ''
  if (!isTauriRuntime()) {
    sidebarError.value = t('workbench.browserPreviewPickFolderHint')
    return
  }
  if (
    workspace.hasUnsavedChanges &&
    typeof window !== 'undefined' &&
    !window.confirm(t('workbench.confirmDiscardUnsavedSwitch'))
  ) {
    return
  }
  const prevWorkspaceId = workspace.activeWorkspaceId
  try {
    const picked = await hostClient.pickFolder()
    if (!picked) return
    const snap = await workspace.openWorkspace(picked)
    if (snap) {
      if (prevWorkspaceId && prevWorkspaceId !== snap.record.id) {
        tabs.closeWorkspaceTabs(prevWorkspaceId)
      }
    } else if (workspace.lastError) {
      sidebarError.value = formatHostError(workspace.lastError, workbench.locale)
    }
  } catch (err: unknown) {
    sidebarError.value = formatHostError(err, workbench.locale)
  }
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
    newRequestMenuOpen.value &&
    newRequestMenuRef.value &&
    target &&
    !newRequestMenuRef.value.contains(target)
  ) {
    newRequestMenuOpen.value = false
  }
}

onMounted(() => {
  document.addEventListener('mousedown', handleDocumentClick)
})

const AUTO_HEADER_SKIP = new Set(['host', 'content-length', 'simmock-request-id'])

function isMaskedSecretPlaceholder(val: string): boolean {
  const trimmed = val.trim()
  return (
    trimmed === '[REDACTED]' ||
    trimmed === '***' ||
    trimmed === '••••••' ||
    trimmed.includes('[REDACTED]')
  )
}

function parseHistorySnapshot(rec: DebugHistoryRecord): {
  headers: Array<[string, string]>
  bodyPreview: string
  contentType: string
} {
  try {
    const parsed = JSON.parse(rec.request_snapshot_json) as Record<string, unknown>
    const rawHeaders =
      parsed && typeof parsed.headers === 'object' && parsed.headers && !Array.isArray(parsed.headers)
        ? (parsed.headers as Record<string, unknown>)
        : {}
    let contentType = ''
    const headers: Array<[string, string]> = []
    for (const [k, v] of Object.entries(rawHeaders)) {
      const val = typeof v === 'string' ? v : String(v ?? '')
      const lower = k.toLowerCase()
      if (lower === 'content-type') contentType = val.toLowerCase()
      if (AUTO_HEADER_SKIP.has(lower)) continue
      if (isMaskedSecretPlaceholder(val)) continue
      if (val.trim().length === 0) continue
      headers.push([k, val])
    }
    const bodyPreview = typeof parsed.body_preview === 'string' ? parsed.body_preview : ''
    return { headers, bodyPreview, contentType }
  } catch {
    return { headers: [], bodyPreview: '', contentType: '' }
  }
}

function inferBodyModeFromContentType(ct: string): 'json' | 'xml' | 'html' | 'text' | 'raw' {
  if (ct.includes('json')) return 'json'
  if (ct.includes('xml')) return 'xml'
  if (ct.includes('html')) return 'html'
  if (ct.includes('text/plain')) return 'text'
  return 'raw'
}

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
  if (view === 'history') {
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

  const out: HistoryDayGroup[] = []
  if (buckets.today.length > 0) {
    out.push({ key: 'today', label: t('workbench.historyToday'), items: buckets.today })
  }
  if (buckets.yesterday.length > 0) {
    out.push({ key: 'yesterday', label: t('workbench.historyYesterday'), items: buckets.yesterday })
  }
  if (buckets.earlier.length > 0) {
    out.push({ key: 'earlier', label: t('workbench.historyEarlier'), items: buckets.earlier })
  }
  return out
})

function historyStatusTone(code: number | null | undefined): string {
  if (!code) return 'danger'
  if (code >= 200 && code < 300) return 'success'
  if (code >= 300 && code < 400) return 'accent'
  if (code >= 400 && code < 500) return 'warning'
  return 'danger'
}

function handleReplayHistory(rec: DebugHistoryRecord): void {
  const snap = parseHistorySnapshot(rec)
  const shortUrl = rec.url.replace(/^https?:\/\//i, '').slice(0, 36)
  const tab = tabs.openQuickRequestTab('http', {
    method: rec.method || 'GET',
    title: shortUrl || rec.method,
    workspaceId: workspace.activeWorkspaceId,
  })
  const state = debug.ensureTabState(tab.id, { protocol: 'http', method: rec.method || 'GET' })
  state.protocol = 'http'
  state.method = (rec.method || 'GET').toUpperCase()
  state.url = rec.url
  state.params = parseQueryParamsFromUrl(rec.url)
  state.headers = snap.headers.map(([k, v]) => createKvRow(k, v, true))
  if (snap.bodyPreview && !isMaskedSecretPlaceholder(snap.bodyPreview)) {
    state.bodyMode = normalizeBodyMode(inferBodyModeFromContentType(snap.contentType))
    state.bodyText = snap.bodyPreview
  } else {
    state.bodyMode = 'none'
    state.bodyText = ''
  }
  tabs.markTabDirty(tab.id, true)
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
  const inserted = requests.upsertRequest(draft)
  if (inserted) {
    workbench.setActiveModule('api_caller')
    const opened = tabs.openRequestTab(workspace.activeWorkspaceId, inserted)
    tabs.markTabDirty(opened.id, true)
  }
}

async function handleDeleteHistory(id: string): Promise<void> {
  try {
    const ok = await hostClient.debugHistoryDelete(id)
    if (ok) {
      historyRecords.value = historyRecords.value.filter((r) => r.id !== id)
    }
  } catch {
    // Keep UI state intact if delete fails.
  }
}

async function handleClearHistory(): Promise<void> {
  try {
    await hostClient.debugHistoryClear(workspace.activeWorkspaceId)
    historyRecords.value = []
  } catch {
    // Keep UI state intact if clear fails.
  }
}

onBeforeUnmount(() => {
  if (debounceTimer) clearTimeout(debounceTimer)
  if (historyDebounceTimer) clearTimeout(historyDebounceTimer)
  document.removeEventListener('mousedown', handleDocumentClick)
  document.removeEventListener('mousemove', onResizeMove)
  document.removeEventListener('mouseup', onResizeEnd)
})
</script>

<template>
  <aside
    class="collection-sidebar"
    :style="{ width: `${workbench.sidebarWidth}px` }"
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

      <div class="search-box">
        <Search :size="13" class="search-icon" />
        <input
          v-model="searchQuery"
          type="text"
          class="search-input"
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

      <div class="header-actions">
        <div ref="newRequestMenuRef" class="new-api-anchor">
          <button
            type="button"
            class="sm-btn sm-btn--primary sm-btn--sm"
            :disabled="!workspace.activeWorkspaceId"
            @click="newRequestMenuOpen = !newRequestMenuOpen"
          >
            <Plus :size="13" />
            <span>{{ t('workbench.newRequest') }}</span>
            <ChevronDown :size="12" />
          </button>

          <div v-if="newRequestMenuOpen" class="new-api-menu" role="menu">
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

        <button
          type="button"
          class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
          :disabled="!workspace.activeWorkspaceId"
          :title="t('workbench.newDirectory')"
          :aria-label="t('workbench.newDirectory')"
          @click="creatingDir = !creatingDir"
        >
          <FolderPlus :size="14" />
        </button>
      </div>

      <!-- Inline New Folder Input -->
      <div v-if="creatingDir" class="new-dir-row">
        <input
          v-model="newDirPath"
          type="text"
          class="sm-input new-dir-input"
          :placeholder="t('workbench.newFolderPlaceholder')"
          @keydown.enter.prevent="handleCommitNewDir"
          @keydown.esc.prevent="creatingDir = false"
        />
        <button
          type="button"
          class="sm-btn sm-btn--primary sm-btn--sm"
          @click="handleCommitNewDir"
        >
          {{ t('modals.create') }}
        </button>
      </div>

      <!-- Protocol Filter Pills -->
      <div class="proto-pills">
        <button
          v-for="pill in protocolFilters"
          :key="pill.id"
          type="button"
          class="proto-pill"
          :class="{ 'is-active': protocolFilter === pill.id }"
          :disabled="!workspace.activeWorkspaceId"
          @click="protocolFilter = pill.id"
        >
          {{ pill.id === 'all' ? t('workbench.allProtocolsShort') : pill.label }}
        </button>
      </div>
      </template>

      <template v-else>
        <div class="search-box">
          <Search :size="13" class="search-icon" />
          <input
            v-model="historySearch"
            type="text"
            class="search-input"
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

        <div class="header-actions">
          <select v-model="historyMethodFilter" class="sm-select history-method-select sm-mono">
            <option v-for="m in HISTORY_METHODS" :key="m" :value="m">
              {{ m === 'ALL' ? t('workbench.historyAllMethods') : m }}
            </option>
          </select>

          <div class="history-toolbar-btns">
            <button
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
              :title="t('workbench.refreshList')"
              :aria-label="t('workbench.refreshList')"
              @click="loadHistory"
            >
              <RefreshCw :size="13" />
            </button>
            <button
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--sm"
              :disabled="historyRecords.length === 0"
              :title="t('workbench.historyClear')"
              @click="handleClearHistory"
            >
              <Trash2 :size="12" />
              <span>{{ t('workbench.historyClear') }}</span>
            </button>
          </div>
        </div>
      </template>
    </div>

    <!-- History View -->
    <div v-if="sidebarView === 'history'" class="sidebar-tree sm-scroll">
      <div v-if="!historyLoading && historyGroups.length === 0" class="sm-empty-state">
        <Clock :size="24" class="empty-icon" />
        <p class="empty-text">{{ t('workbench.historyEmpty') }}</p>
      </div>
      <div v-else class="tree-groups">
        <div v-for="group in historyGroups" :key="group.key" class="tree-group">
          <div class="history-day-label">{{ group.label }}</div>
          <div
            v-for="rec in group.items"
            :key="rec.id"
            v-memo="[rec.id, rec.status_code, rec.latency_ms]"
            class="api-row history-row"
            :title="`${rec.method} ${rec.url}`"
            @click="handleReplayHistory(rec)"
          >
            <span
              class="sm-proto-badge sm-proto-badge--sm"
              :class="`sm-proto-badge--${protocolDisplayBadge('http', rec.method).tone}`"
            >
              {{ rec.method }}
            </span>

            <div class="api-row-meta">
              <div class="api-row-name sm-mono truncate">{{ rec.url }}</div>
              <div class="history-row-meta">
                <span
                  class="history-status-pill sm-mono"
                  :class="`history-status-pill--${historyStatusTone(rec.status_code)}`"
                >
                  {{ rec.status_code ?? 'ERR' }}
                </span>
                <span v-if="rec.latency_ms !== null && rec.latency_ms !== undefined" class="api-row-path sm-mono">
                  {{ formatDurationMs(rec.latency_ms) }}
                </span>
              </div>
            </div>

            <div class="row-actions" @click.stop>
              <button
                v-if="workspace.activeWorkspaceId"
                type="button"
                class="row-action-btn"
                :title="t('workbench.historySaveToCollection')"
                @click="handleSaveHistoryToCollection(rec)"
              >
                <Save :size="12" />
              </button>
              <button
                type="button"
                class="row-action-btn row-action-btn--danger"
                :title="t('workbench.historyDelete')"
                @click="handleDeleteHistory(rec.id)"
              >
                <Trash2 :size="12" />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Directory Tree / Empty States -->
    <div v-else ref="sidebarTreeRef" class="sidebar-tree sm-scroll">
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
          <button
            type="button"
            class="sm-btn sm-btn--sm"
            @click="handleOpenFolderQuick"
          >
            <FolderOpen :size="13" />
            <span>{{ t('workbench.workspaceOpen') }}</span>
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
      <div v-else-if="directoryGroups.length === 0" class="sm-empty-state">
        <Search :size="22" class="empty-icon" />
        <p class="empty-text">{{ t('modals.commandEmpty') }}</p>
      </div>

      <!-- Directory Tree Groups -->
      <div v-else class="tree-groups">
        <div
          v-for="group in directoryGroups"
          :key="group.dirPath || '__root__'"
          class="tree-group"
        >
          <div
            v-if="renamingDirPath === group.dirPath && !group.isRoot"
            class="new-dir-row rename-dir-row"
          >
            <input
              v-model="renameDirInput"
              type="text"
              class="sm-input new-dir-input"
              @keydown.enter.prevent="commitRenameDir(group.dirPath)"
              @keydown.esc.prevent="cancelRenameDir"
            />
            <button
              type="button"
              class="row-action-btn"
              :title="t('api.save')"
              @click="commitRenameDir(group.dirPath)"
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

          <div
            v-else
            class="dir-row"
            @click="toggleDir(group.dirPath || '__root__')"
          >
            <ChevronRight
              v-if="isDirCollapsed(group.dirPath || '__root__')"
              :size="13"
              class="dir-chevron"
            />
            <ChevronDown v-else :size="13" class="dir-chevron" />
            <FolderOpen
              v-if="!isDirCollapsed(group.dirPath || '__root__')"
              :size="14"
              class="dir-icon"
            />
            <Folder v-else :size="14" class="dir-icon" />
            <span class="dir-name truncate">{{ group.label }}</span>
            <span class="dir-count sm-mono">{{ group.requests.length }}</span>

            <div class="row-actions" @click.stop>
              <button
                type="button"
                class="row-action-btn"
                :title="t('workbench.newRequest')"
                @click="handleCreateRequest('http', group.isRoot ? '' : group.dirPath)"
              >
                <Plus :size="12" />
              </button>
              <button
                v-if="!group.isRoot"
                type="button"
                class="row-action-btn"
                :title="t('workbench.renameDirectory')"
                @click="startRenameDir(group.dirPath)"
              >
                <Pencil :size="11" />
              </button>
              <button
                v-if="!group.isRoot"
                type="button"
                class="row-action-btn row-action-btn--danger"
                :title="t('workbench.deleteDirectory')"
                @click="handleDeleteDir(group.dirPath)"
              >
                <Trash2 :size="12" />
              </button>
            </div>
          </div>

          <div
            v-if="!isDirCollapsed(group.dirPath || '__root__')"
            class="dir-children"
          >
            <div
              v-for="req in group.requests"
              :key="req.id"
              class="api-row"
              :class="{ 'is-active': isRequestActive(req) }"
              :title="`${req.name || req.url}\n${req.method} ${req.url}`"
              @click="handleSelectRequest(req)"
            >
              <span
                class="sm-proto-badge sm-proto-badge--sm"
                :class="`sm-proto-badge--${protocolDisplayBadge(req.protocol, req.method).tone}`"
              >
                {{ protocolDisplayBadge(req.protocol, req.method).label }}
              </span>

              <div class="api-row-meta">
                <div class="api-row-name truncate">{{ req.name || req.url || req.id }}</div>
                <div class="api-row-path sm-mono truncate">{{ req.url || req.id }}</div>
              </div>

              <div class="row-actions" @click.stop>
                <button
                  type="button"
                  class="row-action-btn"
                  :title="t('workbench.duplicateRequest')"
                  @click="handleDuplicateRequest(req)"
                >
                  <Copy :size="12" />
                </button>
                <button
                  type="button"
                  class="row-action-btn row-action-btn--danger"
                  :title="t('workbench.deleteRequest')"
                  @click="handleDeleteRequest(req)"
                >
                  <Trash2 :size="12" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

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
  user-select: none;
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

.search-box {
  position: relative;
  display: flex;
  align-items: center;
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
}

.search-input:focus {
  outline: none;
  border-color: var(--sm-wb-accent);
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

.header-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.new-api-anchor {
  position: relative;
}

.new-api-menu {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  z-index: var(--sm-wb-z-popover);
  min-width: 170px;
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
}

.new-api-menu-item:hover {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.new-dir-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.rename-dir-row {
  padding: 2px 4px;
}

.new-dir-input {
  flex: 1 1 auto;
  height: 26px;
  font-size: 12px;
}

.proto-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.proto-pill {
  height: 20px;
  padding: 0 7px;
  border-radius: var(--sm-wb-radius-pill);
  border: 1px solid var(--sm-wb-border);
  background: transparent;
  color: var(--sm-wb-text-secondary);
  font-size: 10.5px;
  font-weight: 600;
  transition:
    background var(--sm-wb-ease),
    color var(--sm-wb-ease),
    border-color var(--sm-wb-ease);
}

.proto-pill:hover:not(:disabled) {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.proto-pill.is-active {
  background: var(--sm-wb-accent-soft);
  border-color: var(--sm-wb-accent-border);
  color: var(--sm-wb-accent);
}

.sidebar-tree {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 6px 6px 14px;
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
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px;
}

.tree-groups {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.dir-row {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 6px;
  border-radius: var(--sm-wb-radius-sm);
  cursor: pointer;
  color: var(--sm-wb-text-regular);
  font-size: 12px;
  font-weight: 600;
}

.dir-row:hover {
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

.dir-children {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding-left: 10px;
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

.api-row:hover {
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
.api-row:hover .row-actions {
  display: inline-flex;
}

.dir-row:hover .dir-count {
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
  height: 24px;
  border: none;
  border-radius: var(--sm-wb-radius-xs);
  background: transparent;
  color: var(--sm-wb-text-secondary);
  font-size: 11.5px;
  font-weight: 500;
}

.view-switch-btn.is-active {
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
  font-weight: 600;
}

.history-method-select {
  height: 25px;
  padding: 0 6px;
  font-size: 11px;
  min-width: 78px;
}

.history-toolbar-btns {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.history-day-label {
  padding: 6px 6px 2px;
  font-size: 10.5px;
  font-weight: 700;
  color: var(--sm-wb-text-muted);
  text-transform: uppercase;
}

.history-row-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 2px;
}

.history-status-pill {
  padding: 0 5px;
  border-radius: var(--sm-wb-radius-xs);
  font-size: 10px;
  font-weight: 600;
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

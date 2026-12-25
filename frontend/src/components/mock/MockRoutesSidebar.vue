<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Copy,
  Folder,
  FolderOpen,
  FolderPlus,
  Plus,
  Search,
  Send,
  Trash2,
  Upload,
  X,
} from 'lucide-vue-next'
import { hostClient } from '../../services/hostClient.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type { ApiSpec, ProtocolKind } from '../../types/host.ts'
import {
  computeApiKey,
  createDefaultApiSpec,
  protocolDisplayBadge,
} from '../../utils/apiDraft.ts'
import { openMockRouteInApiCaller } from '../../utils/apiCallerLaunch.ts'
import { protocolTone, type SmSelectOption } from '../../utils/selectMenu.ts'
import SmSelect from '../common/SmSelect.vue'

type ProtocolFilter = 'all' | ProtocolKind

interface DirectoryGroup {
  dirPath: string
  label: string
  isRoot: boolean
  apis: ApiSpec[]
}

const { t } = useI18n()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()

const searchQuery = ref('')
const debouncedQuery = ref('')
const protocolFilter = ref<ProtocolFilter>('all')
const remoteMatchedApiKeys = ref<Set<string> | null>(null)
const newRouteMenuOpen = ref(false)
const creatingDir = ref(false)
const newDirPath = ref('')
const collapsedDirs = reactive<Record<string, boolean>>({})
const isResizing = ref(false)

const newRouteMenuRef = ref<HTMLElement | null>(null)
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

function normalizeDir(dirPath: string): string {
  return dirPath.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/')
}

watch(
  () => workspace.activeWorkspaceId,
  () => {
    searchSeq += 1
    remoteMatchedApiKeys.value = null
  },
)

watch([searchQuery, protocolFilter, () => workspace.activeWorkspaceId], () => {
  if (debounceTimer) clearTimeout(debounceTimer)
  const trimmed = searchQuery.value.trim()
  if (!trimmed) {
    searchSeq += 1
    debouncedQuery.value = ''
    remoteMatchedApiKeys.value = null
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
    remoteMatchedApiKeys.value = null
    return
  }
  const seq = ++searchSeq
  try {
    const protoArg = protocolFilter.value === 'all' ? null : protocolFilter.value
    const entries = await hostClient.workspaceSearch(wsId, q, protoArg, 200)
    if (seq !== searchSeq) return
    const keySet = new Set<string>()
    for (const entry of entries) {
      if (entry.entity_kind === 'api') {
        keySet.add(entry.entity_key)
      }
    }
    remoteMatchedApiKeys.value = keySet
  } catch {
    if (seq === searchSeq) {
      remoteMatchedApiKeys.value = null
    }
  }
}

const filteredApis = computed<ApiSpec[]>(() => {
  const all = workspace.activeApis
  const proto = protocolFilter.value
  const q = debouncedQuery.value.toLowerCase()
  const remoteKeys = remoteMatchedApiKeys.value

  return all.filter((api) => {
    if (proto !== 'all' && api.protocol !== proto) return false
    if (!q) return true
    const key = computeApiKey(api)
    const legacyKey = `${api.method.toUpperCase()}:${api.path}`
    if (remoteKeys && (remoteKeys.has(key) || remoteKeys.has(legacyKey))) {
      return true
    }
    const haystack = `${api.name} ${api.path} ${api.method} ${api.protocol} ${api.directory_path}`.toLowerCase()
    return haystack.includes(q)
  })
})

const directoryGroups = computed<DirectoryGroup[]>(() => {
  const project = workspace.draftProject
  if (!project) return []

  const isFiltering = Boolean(debouncedQuery.value) || protocolFilter.value !== 'all'
  const dirMap = new Map<string, ApiSpec[]>()

  if (!isFiltering) {
    for (const rawDir of project.directories) {
      const normalized = normalizeDir(rawDir)
      if (normalized && !dirMap.has(normalized)) {
        dirMap.set(normalized, [])
      }
    }
  }

  const rootApis: ApiSpec[] = []
  for (const api of filteredApis.value) {
    const dir = normalizeDir(api.directory_path)
    if (!dir) {
      rootApis.push(api)
    } else {
      const bucket = dirMap.get(dir) ?? []
      bucket.push(api)
      dirMap.set(dir, bucket)
    }
  }

  const groups: DirectoryGroup[] = []
  const sortedDirs = [...dirMap.keys()].sort((a, b) => a.localeCompare(b))
  for (const dirPath of sortedDirs) {
    const apis = dirMap.get(dirPath) ?? []
    apis.sort((a, b) => a.sort_order - b.sort_order || a.path.localeCompare(b.path))
    groups.push({
      dirPath,
      label: dirPath,
      isRoot: false,
      apis,
    })
  }

  if (rootApis.length > 0 || (groups.length === 0 && !isFiltering && project.apis.length > 0)) {
    rootApis.sort((a, b) => a.sort_order - b.sort_order || a.path.localeCompare(b.path))
    groups.push({
      dirPath: '',
      label: t('workbench.ungroupedApis'),
      isRoot: true,
      apis: rootApis,
    })
  }

  return groups
})

const effectiveSelectedKey = computed<string | null>(() => {
  const apis = workspace.activeApis
  if (apis.length === 0) return null
  const current = workbench.selectedMockApiKey
  if (current && apis.some((item) => computeApiKey(item) === current)) {
    return current
  }
  return computeApiKey(apis[0])
})

function isDirCollapsed(dirKey: string): boolean {
  return Boolean(collapsedDirs[dirKey])
}

function toggleDir(dirKey: string): void {
  collapsedDirs[dirKey] = !collapsedDirs[dirKey]
}

function isRouteActive(api: ApiSpec): boolean {
  return effectiveSelectedKey.value === computeApiKey(api)
}

function handleSelectRoute(api: ApiSpec): void {
  workbench.setActiveModule('mock_service')
  workbench.selectMockApiKey(computeApiKey(api))
}

function buildUniqueNewRoute(protocol: ProtocolKind, directoryPath = ''): ApiSpec {
  const spec = createDefaultApiSpec(protocol, directoryPath)
  const existingKeys = new Set(workspace.activeApis.map((item) => computeApiKey(item)))
  let candidateKey = computeApiKey(spec)
  if (!existingKeys.has(candidateKey)) {
    return spec
  }
  const basePath = spec.path
  const baseGrpcMethod = spec.grpc?.method_name ?? 'UnaryCall'
  for (let i = 2; i <= 999; i += 1) {
    if (protocol === 'grpc' && spec.grpc) {
      const nextMethod = `${baseGrpcMethod}${i}`
      spec.grpc.method_name = nextMethod
      spec.path = `/${spec.grpc.service}/${nextMethod}`
    } else {
      spec.path = `${basePath}-${i}`
    }
    candidateKey = computeApiKey(spec)
    if (!existingKeys.has(candidateKey)) {
      spec.name = `${spec.name} ${i}`
      return spec
    }
  }
  return spec
}

function handleCreateRoute(protocol: ProtocolKind, directoryPath = ''): void {
  newRouteMenuOpen.value = false
  if (!workspace.activeWorkspaceId) return
  const normalizedTargetDir = normalizeDir(directoryPath)
  const draft = buildUniqueNewRoute(protocol, normalizedTargetDir)
  const inserted = workspace.upsertApi(draft)
  if (inserted) {
    collapsedDirs[normalizedTargetDir || '__root__'] = false
    if (protocolFilter.value !== 'all' && protocolFilter.value !== protocol) {
      protocolFilter.value = 'all'
    }
    if (searchQuery.value.trim()) {
      searchSeq += 1
      searchQuery.value = ''
      debouncedQuery.value = ''
      remoteMatchedApiKeys.value = null
    }
    workbench.setActiveModule('mock_service')
    workbench.selectMockApiKey(computeApiKey(inserted))
    void nextTick(() => {
      sidebarTreeRef.value?.querySelector('.api-row.is-active')?.scrollIntoView({ block: 'nearest' })
    })
  }
}

function handleDuplicateRoute(api: ApiSpec): void {
  if (!workspace.activeWorkspaceId) return
  const copy = workspace.duplicateApi(computeApiKey(api))
  if (copy) {
    workbench.setActiveModule('mock_service')
    workbench.selectMockApiKey(computeApiKey(copy))
  }
}

async function handleDeleteRoute(api: ApiSpec): Promise<void> {
  const accepted = await workbench.requestConfirm({
    title: t('confirm.deleteApiTitle'),
    message: t('confirm.deleteApiMessage'),
    detail: `${api.method} ${api.path}`,
    confirmText: t('confirm.deleteAction'),
    tone: 'danger',
  })
  if (!accepted) return
  const key = computeApiKey(api)
  const deleted = workspace.deleteApi(key)
  if (deleted && workbench.selectedMockApiKey === key) {
    const firstRemaining = workspace.activeApis[0]
    workbench.selectMockApiKey(firstRemaining ? computeApiKey(firstRemaining) : null)
  }
}

function handleDebugRouteInApiCaller(api: ApiSpec): void {
  openMockRouteInApiCaller(api)
}

function handleCommitNewDir(): void {
  const trimmed = normalizeDir(newDirPath.value)
  if (trimmed) {
    workspace.addDirectory(trimmed)
    collapsedDirs[trimmed] = false
  }
  newDirPath.value = ''
  creatingDir.value = false
}

async function handleDeleteDir(dirPath: string): Promise<void> {
  const accepted = await workbench.requestConfirm({
    title: t('confirm.deleteFolderTitle'),
    message: t('confirm.deleteMockDirMessage', { name: dirPath }),
    confirmText: t('confirm.deleteAction'),
    tone: 'danger',
  })
  if (!accepted) return
  workspace.deleteDirectory(dirPath)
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
    newRouteMenuOpen.value &&
    newRouteMenuRef.value &&
    target &&
    !newRouteMenuRef.value.contains(target)
  ) {
    newRouteMenuOpen.value = false
  }
}

onMounted(() => {
  document.addEventListener('mousedown', handleDocumentClick)
})

watch(
  () => workbench.sidebarCollapsed,
  (collapsed) => {
    if (collapsed) {
      newRouteMenuOpen.value = false
    }
  },
)

onBeforeUnmount(() => {
  if (debounceTimer) clearTimeout(debounceTimer)
  document.removeEventListener('mousedown', handleDocumentClick)
  document.removeEventListener('mousemove', onResizeMove)
  document.removeEventListener('mouseup', onResizeEnd)
})
</script>

<template>
  <aside
    class="collection-sidebar"
    :style="{ width: `${workbench.sidebarWidth}px` }"
    data-testid="mock-routes-sidebar"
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
        <span class="sidebar-title truncate">{{ t('mockService.routesSidebarTitle') }}</span>
        <span v-if="workspace.apisDirty" class="sidebar-dirty-pill">
          {{ t('editor.dirty') }}
        </span>
      </div>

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
          data-testid="mock-sidebar-protocol-filter"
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
            :placeholder="t('workbench.filterApisPlaceholder')"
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

      <div class="header-actions">
        <div ref="newRouteMenuRef" class="new-api-anchor">
          <button
            type="button"
            class="sm-btn sm-btn--primary sm-btn--sm"
            :disabled="!workspace.activeWorkspaceId"
            @click="newRouteMenuOpen = !newRouteMenuOpen"
          >
            <Plus :size="13" />
            <span>{{ t('mockService.newRoute') }}</span>
            <ChevronDown :size="12" />
          </button>

          <div v-if="newRouteMenuOpen" class="new-api-menu" role="menu">
            <button
              v-for="opt in protocolCreateOptions"
              :key="opt.protocol"
              type="button"
              class="new-api-menu-item"
              role="menuitem"
              @click="handleCreateRoute(opt.protocol)"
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
    </div>

    <!-- Directory Tree / Empty States -->
    <div ref="sidebarTreeRef" class="sidebar-tree sm-scroll">
      <div v-if="workspace.activeApis.length === 0" class="sm-empty-state">
        <Folder :size="26" class="empty-icon" />
        <p class="empty-text">{{ t('workbench.noApisInWorkspace') }}</p>
        <div class="empty-actions">
          <button
            type="button"
            class="sm-btn sm-btn--primary sm-btn--sm"
            @click="handleCreateRoute('http')"
          >
            <Plus :size="13" />
            <span>{{ t('mockService.newRoute') }}</span>
          </button>
          <button
            type="button"
            class="sm-btn sm-btn--sm"
            @click="workbench.setImportExportModalOpen(true)"
          >
            <Upload :size="13" />
            <span>{{ t('modals.importTab') }}</span>
          </button>
        </div>
      </div>

      <div v-else-if="directoryGroups.length === 0" class="sm-empty-state">
        <Search :size="22" class="empty-icon" />
        <p class="empty-text">{{ t('modals.commandEmpty') }}</p>
      </div>

      <div v-else class="tree-groups">
        <div
          v-for="group in directoryGroups"
          :key="group.dirPath || '__root__'"
          class="tree-group"
        >
          <div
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
            <span class="dir-count sm-mono">{{ group.apis.length }}</span>

            <div class="row-actions" @click.stop>
              <button
                type="button"
                class="row-action-btn"
                :title="t('mockService.newRoute')"
                @click="handleCreateRoute('http', group.isRoot ? '' : group.dirPath)"
              >
                <Plus :size="12" />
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
              v-for="api in group.apis"
              :key="computeApiKey(api)"
              class="api-row"
              :class="{ 'is-active': isRouteActive(api) }"
              :title="`${api.name || api.path}\n${api.method} ${api.path}`"
              @click="handleSelectRoute(api)"
            >
              <span
                class="sm-proto-badge sm-proto-badge--sm"
                :class="`sm-proto-badge--${protocolDisplayBadge(api.protocol, api.method).tone}`"
              >
                {{ protocolDisplayBadge(api.protocol, api.method).label }}
              </span>

              <div class="api-row-meta">
                <div class="api-row-name truncate">{{ api.name || api.path }}</div>
                <div class="api-row-path sm-mono truncate">{{ api.path }}</div>
              </div>

              <span
                v-if="api.examples.length > 0"
                class="stub-badge sm-mono"
                :title="t('workbench.stubCount', { n: api.examples.length })"
              >
                {{ api.examples.length }}
              </span>

              <div class="row-actions" @click.stop>
                <button
                  type="button"
                  class="row-action-btn"
                  :title="t('mockService.debugInApiCaller')"
                  @click="handleDebugRouteInApiCaller(api)"
                >
                  <Send :size="12" />
                </button>
                <button
                  type="button"
                  class="row-action-btn"
                  :title="t('workbench.duplicateApi')"
                  @click="handleDuplicateRoute(api)"
                >
                  <Copy :size="12" />
                </button>
                <button
                  type="button"
                  class="row-action-btn row-action-btn--danger"
                  :title="t('workbench.deleteApi')"
                  @click="handleDeleteRoute(api)"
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
  max-width: 68px;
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

.new-dir-input {
  flex: 1 1 auto;
  height: 26px;
  font-size: 12px;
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

.stub-badge {
  min-width: 18px;
  height: 16px;
  padding: 0 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--sm-wb-radius-pill);
  background: var(--sm-wb-bg);
  border: 1px solid var(--sm-wb-border);
  color: var(--sm-wb-text-muted);
  font-size: 10px;
  flex-shrink: 0;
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

.dir-row:hover .dir-count,
.api-row:hover .stub-badge {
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
</style>

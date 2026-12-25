<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Clock, Columns2, MoreHorizontal, Pencil, Pin, PinOff, Plus, Rows2, X, Zap } from 'lucide-vue-next'
import { useRequestsStore } from '../../stores/requests.ts'
import { useTabsStore, type WorkbenchTab } from '../../stores/tabs.ts'
import { useUndoHistoryStore } from '../../stores/undoHistory.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import { computeApiKey, protocolDisplayBadge } from '../../utils/apiDraft.ts'
import {
  computeContextMenuPosition,
  measureMenuNaturalSize,
} from '../../utils/contextMenu.ts'
import {
  buildTabBreadcrumbSegments,
  placeTabTooltip,
  type TabTooltipRect,
} from '../../utils/tabTooltip.ts'

const TOOLTIP_INITIAL_DELAY_MS = 220
const TOOLTIP_SWITCH_GRACE_MS = 180

const { t } = useI18n()
const tabs = useTabsStore()
const requests = useRequestsStore()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()
const undoHistory = useUndoHistoryStore()

const scrollerRef = ref<HTMLElement | null>(null)
const overflowMenuRef = ref<HTMLElement | null>(null)
const overflowOpen = ref(false)

const renamingTabId = ref<string | null>(null)
const renameInputValue = ref('')
const renameInputRef = ref<HTMLInputElement | null>(null)

const hoveredTabId = ref<string | null>(null)
const hoverAnchorRect = ref<TabTooltipRect | null>(null)
const tooltipRef = ref<HTMLElement | null>(null)
const tooltipInstant = ref(false)
const tooltipPos = ref({ left: 0, top: 0 })

let tooltipShowTimer: ReturnType<typeof setTimeout> | null = null
let tooltipGraceTimer: ReturnType<typeof setTimeout> | null = null

const contextMenuRef = ref<HTMLElement | null>(null)
const contextMenu = ref<{
  open: boolean
  anchorX: number
  anchorY: number
  x: number
  y: number
  maxWidth: number
  maxHeight: number
  tabId: string
}>({
  open: false,
  anchorX: 0,
  anchorY: 0,
  x: 0,
  y: 0,
  maxWidth: 0,
  maxHeight: 0,
  tabId: '',
})

const visibleTooltipTab = computed<WorkbenchTab | null>(() => {
  if (!hoveredTabId.value) return null
  return tabs.tabs.find((item) => item.id === hoveredTabId.value) ?? null
})

const visibleTooltipTitle = computed<string>(() => {
  const tab = visibleTooltipTab.value
  if (!tab) return ''
  if (renamingTabId.value === tab.id) {
    return renameInputValue.value || formatTabTitle(tab)
  }
  return formatTabTitle(tab)
})

const visibleTooltipBadge = computed(() => {
  const tab = visibleTooltipTab.value
  if (!tab) return null
  return protocolDisplayBadge(tab.protocol, tab.method)
})

const visibleTooltipPathSegments = computed<string[]>(() => {
  const tab = visibleTooltipTab.value
  if (!tab) return []

  let directoryPath = ''
  if (tab.workspaceId && tab.workspaceId === workspace.activeWorkspaceId) {
    if (tab.kind === 'saved_request' && tab.requestId) {
      directoryPath =
        requests.activeRequests.find((item) => item.id === tab.requestId)?.directory_path ?? ''
    } else if (tab.kind === 'api' && tab.apiKey) {
      directoryPath =
        workspace.activeApis.find((item) => computeApiKey(item) === tab.apiKey)?.directory_path ?? ''
    }
  }

  return buildTabBreadcrumbSegments({
    kind: tab.kind,
    directoryPath,
    rootDirectoryLabel:
      tab.kind === 'api' ? t('workbench.ungroupedApis') : t('workbench.ungroupedRequests'),
    hasHistoryId: Boolean(tab.historyId),
    quickLabel: t('workbench.quickRequest'),
    historyLabel: t('workbench.sidebarHistory'),
  })
})

const visibleTooltipSubtitle = computed<string>(() => {
  const tab = visibleTooltipTab.value
  if (!tab || renamingTabId.value === tab.id) return ''
  const sub = tab.tooltip?.trim() || ''
  return sub && sub !== visibleTooltipTitle.value ? sub : ''
})

function bindRenameInput(el: unknown): void {
  renameInputRef.value = el instanceof HTMLInputElement ? el : null
}

function clearTooltipShowTimer(): void {
  if (tooltipShowTimer !== null) {
    clearTimeout(tooltipShowTimer)
    tooltipShowTimer = null
  }
}

function clearTooltipGraceTimer(): void {
  if (tooltipGraceTimer !== null) {
    clearTimeout(tooltipGraceTimer)
    tooltipGraceTimer = null
  }
}

function clearHoverTooltip(): void {
  clearTooltipShowTimer()
  clearTooltipGraceTimer()
  tooltipInstant.value = false
  hoveredTabId.value = null
  hoverAnchorRect.value = null
}

function updateTooltipPosition(useEstimate = false): void {
  if (!hoverAnchorRect.value || !visibleTooltipTab.value) return
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  const measured = useEstimate ? null : tooltipRef.value?.getBoundingClientRect()
  const width = measured && measured.width > 0 ? measured.width : 280
  const height = measured && measured.height > 0 ? measured.height : 40
  tooltipPos.value = placeTabTooltip(hoverAnchorRect.value, vw, vh, width, height, 8, 4)
}

function handleTabMouseEnter(tabId: string, event: MouseEvent): void {
  if (contextMenu.value.open || overflowOpen.value) return
  const el = event.currentTarget as HTMLElement | null
  if (!el) return
  const rect = el.getBoundingClientRect()
  hoverAnchorRect.value = {
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  }

  clearTooltipShowTimer()
  const instant = hoveredTabId.value !== null || tooltipGraceTimer !== null
  clearTooltipGraceTimer()

  if (instant) {
    tooltipInstant.value = true
    hoveredTabId.value = tabId
    updateTooltipPosition(true)
    void nextTick(() => updateTooltipPosition())
    return
  }

  tooltipInstant.value = false
  tooltipShowTimer = setTimeout(() => {
    tooltipShowTimer = null
    if (contextMenu.value.open || overflowOpen.value) return
    hoveredTabId.value = tabId
    updateTooltipPosition(true)
    void nextTick(() => updateTooltipPosition())
  }, TOOLTIP_INITIAL_DELAY_MS)
}

function handleTabMouseLeave(tabId: string): void {
  clearTooltipShowTimer()
  if (hoveredTabId.value === tabId) {
    hoveredTabId.value = null
    clearTooltipGraceTimer()
    tooltipGraceTimer = setTimeout(() => {
      tooltipGraceTimer = null
    }, TOOLTIP_SWITCH_GRACE_MS)
  }
}

function handleTabClick(tabId: string): void {
  tabs.setActiveTab(tabId)
}

function formatTabTitle(tab: WorkbenchTab): string {
  if (!tab.customTitle && tab.kind === 'quick_request' && !tab.historyId && /^Quick\s+/.test(tab.title)) {
    return t('workbench.quickTabTitle', { badge: protocolDisplayBadge(tab.protocol, tab.method).label })
  }
  return tab.title
}

function handleTabAuxClick(event: MouseEvent, tabId: string): void {
  if (event.button === 1) {
    event.preventDefault()
    tabs.closeTab(tabId)
  }
}

function startRenameTab(tab: WorkbenchTab): void {
  closeContextMenu()
  overflowOpen.value = false
  tabs.setActiveTab(tab.id)
  renamingTabId.value = tab.id
  renameInputValue.value = formatTabTitle(tab)
  void nextTick(() => {
    renameInputRef.value?.focus()
    renameInputRef.value?.select()
  })
}

function cancelRenameTab(): void {
  renamingTabId.value = null
  renameInputValue.value = ''
}

function commitRenameTab(tab: WorkbenchTab): void {
  if (renamingTabId.value !== tab.id) return
  const trimmed = renameInputValue.value.trim()
  renamingTabId.value = null
  renameInputValue.value = ''
  if (!trimmed) return

  if (
    tab.kind === 'saved_request' &&
    tab.requestId &&
    tab.workspaceId &&
    tab.workspaceId === workspace.activeWorkspaceId
  ) {
    const beforeTree = requests.captureTreeSnapshot()
    const updated = requests.renameRequest(tab.requestId, trimmed)
    if (updated) {
      undoHistory.recordTreeMutation(
        workspace.activeWorkspaceId,
        beforeTree,
        requests.captureTreeSnapshot(),
        'undo.renameRequest',
      )
      tabs.syncTabFromRequest(updated.id, updated, workspace.activeWorkspaceId)
      void requests.persistTreeStructure()
    }
    return
  }

  if (trimmed !== formatTabTitle(tab)) {
    tabs.renameTab(tab.id, trimmed)
  }
}

function handleRenameEnter(event: KeyboardEvent, tab: WorkbenchTab): void {
  if (event.isComposing) return
  event.preventDefault()
  event.stopPropagation()
  commitRenameTab(tab)
}

function handleTabDblClick(tab: WorkbenchTab): void {
  startRenameTab(tab)
}

function repositionContextMenu(): void {
  const menu = contextMenu.value
  const el = contextMenuRef.value
  if (!menu.open || !el || typeof window === 'undefined') return
  const { width, height } = measureMenuNaturalSize(el)
  const pos = computeContextMenuPosition(
    { x: menu.anchorX, y: menu.anchorY },
    {
      menuWidth: width,
      menuHeight: height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      padding: 8,
    },
  )
  menu.x = pos.left
  menu.y = pos.top
  menu.maxWidth = pos.maxWidth
  menu.maxHeight = pos.maxHeight
}

function handleTabContextMenu(event: MouseEvent, tab: WorkbenchTab): void {
  clearHoverTooltip()
  overflowOpen.value = false
  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : event.clientX + 188 + 8
  const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : event.clientY + 184 + 8
  const pos = computeContextMenuPosition(
    { x: event.clientX, y: event.clientY },
    {
      menuWidth: 188,
      menuHeight: 184,
      viewportWidth,
      viewportHeight,
      padding: 8,
    },
  )
  contextMenu.value = {
    open: true,
    anchorX: event.clientX,
    anchorY: event.clientY,
    x: pos.left,
    y: pos.top,
    maxWidth: pos.maxWidth,
    maxHeight: pos.maxHeight,
    tabId: tab.id,
  }
  void nextTick(() => repositionContextMenu())
}

function toggleOverflowMenu(): void {
  overflowOpen.value = !overflowOpen.value
  if (overflowOpen.value) {
    clearHoverTooltip()
  }
}

function closeContextMenu(): void {
  contextMenu.value.open = false
}

function getContextTab(): WorkbenchTab | null {
  return tabs.tabs.find((item) => item.id === contextMenu.value.tabId) ?? null
}

function handleWheel(event: WheelEvent): void {
  if (!scrollerRef.value) return
  clearHoverTooltip()
  if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
    scrollerRef.value.scrollLeft += event.deltaY
  }
}

function handleNewQuickTab(): void {
  tabs.openQuickRequestTab('http')
}

function handleContextRename(): void {
  const target = getContextTab()
  if (target) {
    startRenameTab(target)
    return
  }
  closeContextMenu()
}

function handleContextPin(): void {
  if (contextMenu.value.tabId) {
    tabs.togglePinTab(contextMenu.value.tabId)
  }
  closeContextMenu()
}

function handleContextClose(): void {
  if (contextMenu.value.tabId) {
    tabs.closeTab(contextMenu.value.tabId)
  }
  closeContextMenu()
}

function handleContextCloseOthers(): void {
  if (contextMenu.value.tabId) {
    tabs.closeOtherTabs(contextMenu.value.tabId)
  }
  closeContextMenu()
}

function handleContextCloseAll(): void {
  tabs.closeAllTabs(false)
  closeContextMenu()
}

function handleOverflowCloseOthers(): void {
  if (tabs.activeTabId) {
    tabs.closeOtherTabs(tabs.activeTabId)
  }
  overflowOpen.value = false
}

function handleOverflowCloseAll(): void {
  tabs.closeAllTabs(false)
  overflowOpen.value = false
}

function handleDocumentClick(event: MouseEvent): void {
  const target = event.target as Node | null
  if (contextMenu.value.open) {
    closeContextMenu()
  }
  if (overflowOpen.value && overflowMenuRef.value && target && !overflowMenuRef.value.contains(target)) {
    overflowOpen.value = false
  }
}

function handleKeyDown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    closeContextMenu()
    overflowOpen.value = false
  }
}

watch(
  () => tabs.tabs.map((item) => item.id),
  (ids) => {
    if (renamingTabId.value && !ids.includes(renamingTabId.value)) {
      cancelRenameTab()
    }
    if (hoveredTabId.value && !ids.includes(hoveredTabId.value)) {
      clearHoverTooltip()
    }
  },
)

watch([visibleTooltipPathSegments, visibleTooltipTitle, visibleTooltipSubtitle], () => {
  if (visibleTooltipTab.value) {
    void nextTick(() => updateTooltipPosition())
  }
})

onMounted(() => {
  document.addEventListener('mousedown', handleDocumentClick)
  document.addEventListener('keydown', handleKeyDown)
  window.addEventListener('resize', repositionContextMenu)
  window.addEventListener('blur', closeContextMenu)
})

onBeforeUnmount(() => {
  clearHoverTooltip()
  document.removeEventListener('mousedown', handleDocumentClick)
  document.removeEventListener('keydown', handleKeyDown)
  window.removeEventListener('resize', repositionContextMenu)
  window.removeEventListener('blur', closeContextMenu)
})
</script>

<template>
  <div class="tab-strip">
    <div
      ref="scrollerRef"
      class="tab-scroller sm-scroll"
      role="tablist"
      @wheel.passive="handleWheel"
      @mouseleave="clearHoverTooltip"
    >
      <div
        v-for="tab in tabs.tabs"
        :key="tab.id"
        class="tab-item"
        :class="{
          'is-active': tab.id === tabs.activeTabId,
          'is-pinned': Boolean(tab.pinned),
          'is-renaming': renamingTabId === tab.id,
        }"
        role="tab"
        :aria-selected="tab.id === tabs.activeTabId"
        @click="handleTabClick(tab.id)"
        @auxclick="handleTabAuxClick($event, tab.id)"
        @dblclick="handleTabDblClick(tab)"
        @mouseenter="handleTabMouseEnter(tab.id, $event)"
        @mouseleave="handleTabMouseLeave(tab.id)"
        @contextmenu.prevent="handleTabContextMenu($event, tab)"
      >
        <Clock
          v-if="tab.kind === 'quick_request' && tab.historyId"
          :size="11"
          class="tab-history-icon"
        />
        <Zap
          v-else-if="tab.kind === 'quick_request'"
          :size="11"
          class="tab-quick-icon"
        />
        <span
          class="sm-proto-badge sm-proto-badge--sm"
          :class="`sm-proto-badge--${protocolDisplayBadge(tab.protocol, tab.method).tone}`"
        >
          {{ protocolDisplayBadge(tab.protocol, tab.method).label }}
        </span>

        <input
          v-if="renamingTabId === tab.id"
          :ref="bindRenameInput"
          v-model="renameInputValue"
          type="text"
          class="tab-rename-input"
          :placeholder="t('api.requestNamePlaceholder')"
          :aria-label="t('workbench.tabRename')"
          data-testid="tab-rename-input"
          @click.stop
          @dblclick.stop
          @mousedown.stop
          @keydown.enter="handleRenameEnter($event, tab)"
          @keydown.esc.prevent.stop="cancelRenameTab()"
          @blur="commitRenameTab(tab)"
        />
        <span v-else class="tab-title truncate">{{ formatTabTitle(tab) }}</span>

        <span
          v-if="tab.dirty"
          class="tab-dirty-dot"
          :title="t('workbench.tabUnsaved')"
        />

        <button
          v-if="tab.pinned"
          type="button"
          class="tab-pin-btn"
          :title="t('workbench.tabUnpin')"
          :aria-label="t('workbench.tabUnpin')"
          @click.stop="tabs.togglePinTab(tab.id)"
          @dblclick.stop
        >
          <Pin :size="11" />
        </button>

        <button
          type="button"
          class="tab-close-btn"
          :title="t('workbench.tabClose')"
          :aria-label="t('workbench.tabClose')"
          @click.stop="tabs.closeTab(tab.id)"
          @dblclick.stop
        >
          <X :size="12" />
        </button>
      </div>

      <button
        type="button"
        class="tab-add-btn"
        :title="t('workbench.quickRequest')"
        :aria-label="t('workbench.quickRequest')"
        @click="handleNewQuickTab"
      >
        <Plus :size="14" />
      </button>
    </div>

    <div class="tab-actions">
      <button
        type="button"
        class="tab-action-btn"
        data-testid="tab-strip-split-toggle"
        :disabled="!tabs.activeTab"
        :title="
          workbench.splitDirection === 'horizontal'
            ? t('workbench.splitVertical')
            : t('workbench.splitHorizontal')
        "
        :aria-label="
          workbench.splitDirection === 'horizontal'
            ? t('workbench.splitVertical')
            : t('workbench.splitHorizontal')
        "
        @click="workbench.toggleSplitDirection()"
      >
        <Rows2 v-if="workbench.splitDirection === 'horizontal'" :size="14" />
        <Columns2 v-else :size="14" />
      </button>

      <div ref="overflowMenuRef" class="tab-overflow">
        <button
          type="button"
          class="tab-overflow-btn"
          :disabled="tabs.tabs.length === 0"
          :title="t('workbench.tabMoreActions')"
          :aria-label="t('workbench.tabMoreActions')"
          @click="toggleOverflowMenu"
        >
          <MoreHorizontal :size="14" />
        </button>

        <div v-if="overflowOpen" class="tab-menu tab-menu--right" role="menu">
          <button
            type="button"
            class="tab-menu-item"
            role="menuitem"
            :disabled="!tabs.activeTabId"
            @click="handleOverflowCloseOthers"
          >
            {{ t('workbench.tabCloseOthers') }}
          </button>
          <button
            type="button"
            class="tab-menu-item tab-menu-item--danger"
            role="menuitem"
            @click="handleOverflowCloseAll"
          >
            {{ t('workbench.tabCloseAll') }}
          </button>
        </div>
      </div>
    </div>

    <!-- Context Menu -->
    <Teleport to="body">
      <div
        v-if="contextMenu.open"
        ref="contextMenuRef"
        class="tab-menu tab-menu--context"
        :style="{
          left: `${contextMenu.x}px`,
          top: `${contextMenu.y}px`,
          maxWidth: `${contextMenu.maxWidth}px`,
          maxHeight: `${contextMenu.maxHeight}px`,
        }"
        role="menu"
        @mousedown.stop
      >
        <button type="button" class="tab-menu-item" role="menuitem" @click="handleContextRename">
          <Pencil :size="13" />
          <span>{{ t('workbench.tabRename') }}</span>
        </button>
        <button type="button" class="tab-menu-item" role="menuitem" @click="handleContextPin">
          <PinOff v-if="getContextTab()?.pinned" :size="13" />
          <Pin v-else :size="13" />
          <span>
            {{ getContextTab()?.pinned ? t('workbench.tabUnpin') : t('workbench.tabPin') }}
          </span>
        </button>
        <button type="button" class="tab-menu-item" role="menuitem" @click="handleContextClose">
          <X :size="13" />
          <span>{{ t('workbench.tabClose') }}</span>
        </button>
        <button type="button" class="tab-menu-item" role="menuitem" @click="handleContextCloseOthers">
          <span>{{ t('workbench.tabCloseOthers') }}</span>
        </button>
        <button
          type="button"
          class="tab-menu-item tab-menu-item--danger"
          role="menuitem"
          @click="handleContextCloseAll"
        >
          <span>{{ t('workbench.tabCloseAll') }}</span>
        </button>
      </div>
    </Teleport>

    <Teleport to="body">
      <Transition name="tab-tooltip">
        <div
          v-if="visibleTooltipTab && hoverAnchorRect && visibleTooltipBadge"
          ref="tooltipRef"
          class="tab-hover-tooltip"
          role="tooltip"
          :data-instant="tooltipInstant ? 'true' : undefined"
          :style="{ left: `${tooltipPos.left}px`, top: `${tooltipPos.top}px` }"
        >
          <div class="tab-hover-tooltip-row">
            <span
              class="sm-proto-badge sm-proto-badge--sm tab-hover-tooltip-badge"
              :class="`sm-proto-badge--${visibleTooltipBadge.tone}`"
            >
              {{ visibleTooltipBadge.label }}
            </span>
            <div class="tab-hover-tooltip-crumb">
              <template v-for="(seg, idx) in visibleTooltipPathSegments" :key="`${idx}-${seg}`">
                <span class="tab-hover-crumb-seg">{{ seg }}</span>
                <span class="tab-hover-crumb-sep" aria-hidden="true">/</span>
              </template>
              <strong class="tab-hover-crumb-name">{{ visibleTooltipTitle }}</strong>
            </div>
          </div>
          <div v-if="visibleTooltipSubtitle" class="tab-hover-tooltip-sub sm-mono">
            {{ visibleTooltipSubtitle }}
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<style scoped>
.tab-strip {
  position: relative;
  height: var(--sm-tabstrip-h);
  flex: 0 0 var(--sm-tabstrip-h);
  display: flex;
  align-items: stretch;
  background: var(--sm-wb-panel-alt);
  border-bottom: 1px solid var(--sm-wb-border);
  user-select: none;
}

.tab-scroller {
  flex: 1 1 auto;
  display: flex;
  align-items: stretch;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
}

.tab-scroller::-webkit-scrollbar {
  display: none;
}

.tab-item {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 118px;
  max-width: 210px;
  padding: 0 8px 0 10px;
  border-right: 1px solid var(--sm-wb-border-subtle);
  background: transparent;
  color: var(--sm-wb-text-secondary);
  font-size: 12px;
  cursor: pointer;
  flex-shrink: 0;
  transition: background var(--sm-wb-ease), color var(--sm-wb-ease);
}

.tab-item:hover {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.tab-item.is-active {
  background: var(--sm-wb-bg);
  color: var(--sm-wb-text);
  font-weight: 500;
}

.tab-item.is-active::before {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 2px;
  background: var(--sm-wb-accent);
}

.tab-history-icon {
  color: var(--sm-wb-accent);
  flex-shrink: 0;
}

.tab-quick-icon {
  color: var(--sm-wb-warning);
  flex-shrink: 0;
}

.tab-item.is-renaming {
  max-width: 260px;
}

.tab-title {
  flex: 1 1 auto;
  min-width: 0;
}

.tab-rename-input {
  flex: 1 1 auto;
  min-width: 72px;
  height: 22px;
  padding: 0 5px;
  border: 1px solid var(--sm-wb-accent);
  border-radius: var(--sm-wb-radius-xs);
  background: var(--sm-wb-input-bg);
  color: var(--sm-wb-text);
  font-family: var(--sm-font-sans);
  font-size: 12px;
  font-weight: 500;
  line-height: 20px;
  outline: none;
  user-select: text;
}

.tab-dirty-dot {
  width: 6px;
  height: 6px;
  border-radius: var(--sm-wb-radius-pill);
  background: var(--sm-wb-warning);
  flex-shrink: 0;
}

.tab-pin-btn {
  width: 20px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--sm-wb-radius-xs);
  background: transparent;
  color: var(--sm-wb-accent);
  flex-shrink: 0;
  cursor: pointer;
}

.tab-pin-btn:hover {
  background: var(--sm-wb-accent-soft);
}

.tab-close-btn {
  width: 22px;
  height: 22px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--sm-wb-radius-xs);
  background: transparent;
  color: var(--sm-wb-text-muted);
  opacity: 0.65;
  flex-shrink: 0;
}

.tab-item:hover .tab-close-btn,
.tab-item.is-active .tab-close-btn,
.tab-close-btn:focus-visible {
  opacity: 1;
}

@media (hover: none) {
  .tab-close-btn {
    opacity: 1;
  }
}

.tab-close-btn:hover {
  background: var(--sm-wb-active);
  color: var(--sm-wb-text);
}

.tab-add-btn {
  width: 34px;
  flex: 0 0 34px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  color: var(--sm-wb-text-muted);
  transition: background var(--sm-wb-ease), color var(--sm-wb-ease);
}

.tab-add-btn:hover {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.tab-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 0 4px;
  border-left: 1px solid var(--sm-wb-border);
  flex-shrink: 0;
}

.tab-overflow {
  position: relative;
  display: flex;
  align-items: center;
}

.tab-action-btn,
.tab-overflow-btn {
  width: 26px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--sm-wb-radius-xs);
  background: transparent;
  color: var(--sm-wb-text-muted);
}

.tab-action-btn:hover:not(:disabled),
.tab-overflow-btn:hover:not(:disabled) {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.tab-action-btn:disabled,
.tab-overflow-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.tab-menu {
  z-index: var(--sm-wb-z-popover);
  min-width: 168px;
  padding: 4px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-elevated);
  box-shadow: var(--sm-wb-shadow-popover);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.tab-menu--right {
  position: absolute;
  top: calc(100% + 4px);
  right: 4px;
}

.tab-menu--context {
  position: fixed;
  z-index: calc(var(--sm-z-menubar) + 5);
  max-width: calc(100vw - 16px);
  max-height: calc(100vh - 16px);
  overflow-y: auto;
}

.tab-menu--context > * {
  flex-shrink: 0;
}

.tab-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 10px;
  border: none;
  border-radius: var(--sm-wb-radius-sm);
  background: transparent;
  color: var(--sm-wb-text-regular);
  font-size: 12px;
  text-align: left;
}

.tab-menu-item:hover:not(:disabled) {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.tab-menu-item--danger:hover:not(:disabled) {
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
}

.truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tab-hover-tooltip {
  position: fixed;
  z-index: var(--sm-wb-z-popover);
  max-width: min(520px, calc(100vw - 24px));
  padding: 7px 11px;
  border: 1px solid var(--sm-wb-border-strong);
  border-radius: var(--sm-wb-radius-md);
  background: var(--sm-wb-elevated);
  color: var(--sm-wb-text);
  box-shadow: var(--sm-wb-shadow-popover);
  pointer-events: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.tab-hover-tooltip-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
}

.tab-hover-tooltip-badge {
  margin-top: 2px;
  flex-shrink: 0;
}

.tab-hover-tooltip-crumb {
  min-width: 0;
  font-family: var(--sm-font-sans);
  font-size: 12.5px;
  line-height: 1.45;
  white-space: normal;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.tab-hover-crumb-seg {
  color: var(--sm-wb-text-secondary);
  font-weight: 400;
}

.tab-hover-crumb-sep {
  color: var(--sm-wb-text-muted);
  margin: 0 5px;
}

.tab-hover-crumb-name {
  color: var(--sm-wb-text);
  font-weight: 600;
  white-space: pre-wrap;
}

.tab-hover-tooltip-sub {
  padding-top: 4px;
  border-top: 1px solid var(--sm-wb-border-subtle);
  font-size: 11px;
  line-height: 1.35;
  color: var(--sm-wb-text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.tab-tooltip-enter-active,
.tab-tooltip-leave-active {
  transition:
    opacity 120ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform 120ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.tab-hover-tooltip[data-instant='true'] {
  transition-duration: 0ms !important;
}

.tab-tooltip-enter-from,
.tab-tooltip-leave-to {
  opacity: 0;
  transform: translateY(-2px);
}
</style>

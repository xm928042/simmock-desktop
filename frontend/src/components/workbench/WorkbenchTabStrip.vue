<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Clock, MoreHorizontal, Pin, PinOff, Plus, X, Zap } from 'lucide-vue-next'
import { useTabsStore, type WorkbenchTab } from '../../stores/tabs.ts'
import { protocolDisplayBadge } from '../../utils/apiDraft.ts'

const { t } = useI18n()
const tabs = useTabsStore()

const scrollerRef = ref<HTMLElement | null>(null)
const overflowMenuRef = ref<HTMLElement | null>(null)
const overflowOpen = ref(false)

const contextMenu = ref<{
  open: boolean
  x: number
  y: number
  tabId: string
}>({
  open: false,
  x: 0,
  y: 0,
  tabId: '',
})

function handleTabClick(tabId: string): void {
  tabs.setActiveTab(tabId)
}

function formatTabTitle(tab: WorkbenchTab): string {
  if (tab.kind === 'quick_request' && !tab.historyId && /^Quick\s+/.test(tab.title)) {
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

function handleTabDblClick(tabId: string): void {
  tabs.togglePinTab(tabId)
}

function handleTabContextMenu(event: MouseEvent, tab: WorkbenchTab): void {
  overflowOpen.value = false
  const menuWidth = 188
  const menuHeight = 152
  const padding = 8
  const maxX =
    typeof window !== 'undefined' ? Math.max(padding, window.innerWidth - menuWidth - padding) : event.clientX
  const maxY =
    typeof window !== 'undefined' ? Math.max(padding, window.innerHeight - menuHeight - padding) : event.clientY
  contextMenu.value = {
    open: true,
    x: Math.max(padding, Math.min(event.clientX, maxX)),
    y: Math.max(padding, Math.min(event.clientY, maxY)),
    tabId: tab.id,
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
  if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
    scrollerRef.value.scrollLeft += event.deltaY
  }
}

function handleNewQuickTab(): void {
  tabs.openQuickRequestTab('http')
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

onMounted(() => {
  document.addEventListener('mousedown', handleDocumentClick)
  document.addEventListener('keydown', handleKeyDown)
})

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', handleDocumentClick)
  document.removeEventListener('keydown', handleKeyDown)
})
</script>

<template>
  <div class="tab-strip">
    <div
      ref="scrollerRef"
      class="tab-scroller sm-scroll"
      role="tablist"
      @wheel.passive="handleWheel"
    >
      <div
        v-for="tab in tabs.tabs"
        :key="tab.id"
        class="tab-item"
        :class="{
          'is-active': tab.id === tabs.activeTabId,
          'is-pinned': Boolean(tab.pinned),
        }"
        role="tab"
        :aria-selected="tab.id === tabs.activeTabId"
        :title="tab.tooltip || formatTabTitle(tab)"
        @click="handleTabClick(tab.id)"
        @auxclick="handleTabAuxClick($event, tab.id)"
        @dblclick="handleTabDblClick(tab.id)"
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

        <span class="tab-title truncate">{{ formatTabTitle(tab) }}</span>

        <span
          v-if="tab.dirty"
          class="tab-dirty-dot"
          :title="t('workbench.tabUnsaved')"
        />

        <Pin
          v-if="tab.pinned"
          :size="11"
          class="tab-pin-icon"
          :title="t('workbench.tabUnpin')"
        />

        <button
          type="button"
          class="tab-close-btn"
          :title="t('workbench.tabClose')"
          :aria-label="t('workbench.tabClose')"
          @click.stop="tabs.closeTab(tab.id)"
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

    <div ref="overflowMenuRef" class="tab-overflow">
      <button
        type="button"
        class="tab-overflow-btn"
        :disabled="tabs.tabs.length === 0"
        :title="t('workbench.tabMoreActions')"
        :aria-label="t('workbench.tabMoreActions')"
        @click="overflowOpen = !overflowOpen"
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

    <!-- Context Menu -->
    <div
      v-if="contextMenu.open"
      class="tab-menu tab-menu--context"
      :style="{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }"
      role="menu"
      @mousedown.stop
    >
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

.tab-title {
  flex: 1 1 auto;
  min-width: 0;
}

.tab-dirty-dot {
  width: 6px;
  height: 6px;
  border-radius: var(--sm-wb-radius-pill);
  background: var(--sm-wb-warning);
  flex-shrink: 0;
}

.tab-pin-icon {
  color: var(--sm-wb-accent);
  flex-shrink: 0;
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

.tab-overflow {
  position: relative;
  display: flex;
  align-items: center;
  padding: 0 4px;
  border-left: 1px solid var(--sm-wb-border);
}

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

.tab-overflow-btn:hover:not(:disabled) {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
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
</style>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  AlertTriangle,
  ArrowLeftRight,
  Check,
  ChevronDown,
  Cloud,
  FolderOpen,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Square,
  X,
} from 'lucide-vue-next'
import { hostClient, isTauriRuntime } from '../../services/hostClient.ts'
import { useSyncStore } from '../../stores/sync.ts'
import { useTabsStore } from '../../stores/tabs.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type { EnvironmentSpec } from '../../types/host.ts'
import { isValidMockPort } from '../../utils/apiDraft.ts'
import { formatHostError } from '../../utils/hostError.ts'
import { formatShortcut, detectClientPlatform } from '../../utils/shortcut.ts'
import { formatDisplayPath } from '../../utils/workspacePath.ts'

interface HoveredWorkspaceTooltip {
  id: string
  rootPath: string
  top: number
  left: number
}

const WS_PATH_TOOLTIP_WIDTH = 300
const WS_PATH_TOOLTIP_HEIGHT = 64
const WS_PATH_TOOLTIP_GAP = 8
const WS_PATH_TOOLTIP_MARGIN = 10

const { t } = useI18n()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()
const tabs = useTabsStore()
const sync = useSyncStore()

const wsMenuOpen = ref(false)
const envMenuOpen = ref(false)
const portPopoverOpen = ref(false)
const portInput = ref('')
const portError = ref('')
const busyMock = ref(false)
const actionError = ref('')

const wsDropdownRef = ref<HTMLElement | null>(null)
const wsMenuRef = ref<HTMLElement | null>(null)
const envDropdownRef = ref<HTMLElement | null>(null)
const portDropdownRef = ref<HTMLElement | null>(null)
const hoveredWorkspace = ref<HoveredWorkspaceTooltip | null>(null)

const searchShortcut = computed(() => formatShortcut('K'))

const revealDirLabel = computed(() => {
  const os = detectClientPlatform()
  if (os === 'macos') return t('workbench.workspaceRevealInFinder')
  if (os === 'windows') return t('workbench.workspaceRevealInExplorer')
  return t('workbench.workspaceRevealInFileManager')
})

const activeWorkspaceLabel = computed(() => {
  if (workspace.snapshot) {
    return workspace.snapshot.record.name || workspace.snapshot.record.project_code
  }
  return t('workbench.workspaceSelect')
})

const isMockRunning = computed(() => Boolean(workspace.activeMockStatus?.running))

const displayMockPort = computed(() => {
  if (workspace.activeMockStatus?.running) {
    return workspace.activeMockStatus.port
  }
  return workspace.effectivePort
})

const activeEnv = computed<EnvironmentSpec | null>(() => {
  const slug = workspace.activeEnvSlug
  if (!slug) return null
  return workspace.activeEnvironments.find((env) => env.slug === slug) ?? null
})

const localEnvs = computed(() =>
  workspace.activeEnvironments.filter((env) => env.scope === 'local'),
)

const serverEnvs = computed(() =>
  workspace.activeEnvironments.filter((env) => env.scope === 'server'),
)

const syncPillState = computed(() => {
  const plan = sync.syncPlan
  if (plan) {
    if (!sync.isPlanCurrent) {
      return {
        tone: 'warning' as const,
        icon: 'stale' as const,
        label: t('sync.topbarStale'),
      }
    }
    if (plan.conflict_count > 0) {
      return {
        tone: 'danger' as const,
        icon: 'conflict' as const,
        label: t('sync.topbarConflicts', { n: plan.conflict_count }),
      }
    }
    const pending = plan.pull_count + plan.push_count
    if (pending > 0) {
      return {
        tone: 'accent' as const,
        icon: 'pending' as const,
        label: t('sync.topbarPending', { n: pending }),
      }
    }
    return {
      tone: 'success' as const,
      icon: 'clean' as const,
      label: t('sync.topbarClean'),
    }
  }
  const hasRemote = Boolean(
    workspace.snapshot?.record.remote_server_url?.trim() || sync.serverUrl.trim(),
  )
  return {
    tone: 'neutral' as const,
    icon: hasRemote ? ('bound' as const) : ('unbound' as const),
    label: hasRemote ? t('sync.topbarBound') : t('sync.topbarUnbound'),
  }
})

watch(
  () => workspace.activeWorkspaceId,
  () => {
    sync.syncFromActiveWorkspace()
  },
  { immediate: true },
)

function clearHoveredWorkspace(): void {
  hoveredWorkspace.value = null
}

function showWorkspacePathTooltip(event: MouseEvent | FocusEvent, workspaceId: string, rootPath: string): void {
  const itemEl = event.currentTarget as HTMLElement | null
  if (!itemEl || !rootPath) {
    clearHoveredWorkspace()
    return
  }
  const itemRect = itemEl.getBoundingClientRect()
  const menuRect = wsMenuRef.value?.getBoundingClientRect()
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  const anchorRight = menuRect ? menuRect.right : itemRect.right
  const anchorLeft = menuRect ? menuRect.left : itemRect.left
  const left =
    anchorRight + WS_PATH_TOOLTIP_GAP + WS_PATH_TOOLTIP_WIDTH <= vw - WS_PATH_TOOLTIP_MARGIN
      ? anchorRight + WS_PATH_TOOLTIP_GAP
      : Math.max(WS_PATH_TOOLTIP_MARGIN, anchorLeft - WS_PATH_TOOLTIP_WIDTH - WS_PATH_TOOLTIP_GAP)
  const top = Math.max(
    WS_PATH_TOOLTIP_MARGIN,
    Math.min(vh - WS_PATH_TOOLTIP_HEIGHT - WS_PATH_TOOLTIP_MARGIN, itemRect.top),
  )
  hoveredWorkspace.value = { id: workspaceId, rootPath: formatDisplayPath(rootPath), top, left }
}

function handleWorkspaceFocusOut(event: FocusEvent): void {
  const itemEl = event.currentTarget as HTMLElement | null
  const nextTarget = event.relatedTarget as Node | null
  if (itemEl && nextTarget && itemEl.contains(nextTarget)) {
    return
  }
  clearHoveredWorkspace()
}

function closeAllMenus(): void {
  wsMenuOpen.value = false
  envMenuOpen.value = false
  portPopoverOpen.value = false
  clearHoveredWorkspace()
}

watch(wsMenuOpen, (open) => {
  if (!open) {
    clearHoveredWorkspace()
  }
})

function handleDocumentClick(event: MouseEvent): void {
  const target = event.target as Node | null
  if (!target) return
  if (wsMenuOpen.value && wsDropdownRef.value && !wsDropdownRef.value.contains(target)) {
    wsMenuOpen.value = false
  }
  if (envMenuOpen.value && envDropdownRef.value && !envDropdownRef.value.contains(target)) {
    envMenuOpen.value = false
  }
  if (portPopoverOpen.value && portDropdownRef.value && !portDropdownRef.value.contains(target)) {
    portPopoverOpen.value = false
  }
}

onMounted(() => {
  document.addEventListener('mousedown', handleDocumentClick)
})

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', handleDocumentClick)
  clearHoveredWorkspace()
})

function toggleWsMenu(): void {
  const next = !wsMenuOpen.value
  closeAllMenus()
  wsMenuOpen.value = next
}

function toggleEnvMenu(): void {
  if (!workspace.activeWorkspaceId) return
  const next = !envMenuOpen.value
  closeAllMenus()
  envMenuOpen.value = next
}

function togglePortPopover(): void {
  if (!workspace.activeWorkspaceId) return
  const next = !portPopoverOpen.value
  closeAllMenus()
  if (next) {
    portInput.value = String(workspace.effectivePort)
    portError.value = ''
  }
  portPopoverOpen.value = next
}

async function handleSelectWorkspace(workspaceId: string): Promise<void> {
  wsMenuOpen.value = false
  clearHoveredWorkspace()
  actionError.value = ''
  if (workspaceId === workspace.activeWorkspaceId) {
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
  const snap = await workspace.selectWorkspace(workspaceId)
  if (snap) {
    if (prevWorkspaceId && prevWorkspaceId !== snap.record.id) {
      tabs.closeWorkspaceTabs(prevWorkspaceId)
    }
  } else if (workspace.lastError) {
    actionError.value = formatHostError(workspace.lastError, workbench.locale)
  }
}

async function handleRemoveWorkspace(workspaceId: string): Promise<void> {
  actionError.value = ''
  const target = workspace.workspaces.find((w) => w.record.id === workspaceId)
  const wsName = target?.record.name || target?.record.project_code || workspaceId
  const wsPath = target?.record.root_path || ''
  const wasActive = workspaceId === workspace.activeWorkspaceId
  clearHoveredWorkspace()
  wsMenuOpen.value = false
  const accepted = await workbench.requestConfirm({
    title: t('confirm.removeWorkspaceTitle'),
    message:
      wasActive && workspace.hasUnsavedChanges
        ? t('confirm.removeWorkspaceUnsavedMessage', { name: wsName })
        : t('confirm.removeWorkspaceMessage', { name: wsName }),
    detail: wsPath || undefined,
    confirmText: t('confirm.removeAction'),
    tone: 'danger',
  })
  if (!accepted) {
    return
  }
  const ok = await workspace.removeWorkspace(workspaceId)
  if (ok) {
    tabs.closeWorkspaceTabs(workspaceId)
    if (wasActive) {
      if (workspace.workspaces.length > 0) {
        const nextSnap = await workspace.selectWorkspace(workspace.workspaces[0].record.id)
        if (!nextSnap && workspace.lastError) {
          actionError.value = formatHostError(workspace.lastError, workbench.locale)
        }
      } else {
        wsMenuOpen.value = false
      }
    }
  } else if (workspace.lastError) {
    actionError.value = formatHostError(workspace.lastError, workbench.locale)
  }
}

async function handleRevealWorkspaceDir(workspaceId: string): Promise<void> {
  actionError.value = ''
  if (!isTauriRuntime()) {
    actionError.value = t('workbench.browserPreviewRevealDirHint')
    return
  }
  try {
    await hostClient.workspaceOpenInFileManager(workspaceId)
  } catch (err: unknown) {
    actionError.value = formatHostError(err, workbench.locale)
  }
}

async function handleToggleMock(): Promise<void> {
  if (!workspace.activeWorkspaceId || busyMock.value) return
  busyMock.value = true
  actionError.value = ''
  try {
    if (isMockRunning.value) {
      const ok = await workspace.stopMock()
      if (!ok && workspace.lastError) {
        actionError.value = formatHostError(workspace.lastError, workbench.locale)
      }
    } else {
      const status = await workspace.startMock()
      if (!status && !workspace.portConflict && workspace.lastError) {
        actionError.value = formatHostError(workspace.lastError, workbench.locale)
      }
    }
  } finally {
    busyMock.value = false
  }
}

async function handleSavePortOverride(): Promise<void> {
  portError.value = ''
  const trimmed = portInput.value.trim()
  const parsed = Number(trimmed)
  if (!trimmed || !isValidMockPort(parsed)) {
    portError.value = t('modals.portInvalid')
    return
  }
  const rec = await workspace.setPortOverride(parsed)
  if (!rec && workspace.lastError) {
    portError.value = formatHostError(workspace.lastError, workbench.locale)
    return
  }
  portPopoverOpen.value = false
}

async function handleResetPortOverride(): Promise<void> {
  portError.value = ''
  const rec = await workspace.setPortOverride(null)
  if (!rec && workspace.lastError) {
    portError.value = formatHostError(workspace.lastError, workbench.locale)
    return
  }
  portPopoverOpen.value = false
}

async function handleSelectEnv(slug: string | null): Promise<void> {
  envMenuOpen.value = false
  actionError.value = ''
  const rec = await workspace.setActiveEnv(slug)
  if (!rec && workspace.lastError) {
    actionError.value = formatHostError(workspace.lastError, workbench.locale)
  }
}

function handleOpenEnvManager(): void {
  envMenuOpen.value = false
  workbench.setEnvManagerModalOpen(true)
}
</script>

<template>
  <header class="top-workbench-bar" data-tauri-drag-region="deep">
    <!-- Left: Workspace selector + New / Open -->
    <div class="bar-section bar-section--left">
      <div ref="wsDropdownRef" class="dropdown-anchor">
        <button
          type="button"
          class="ws-trigger"
          :title="formatDisplayPath(workspace.snapshot?.record.root_path ?? '') || t('workbench.workspaceSelect')"
          @click="toggleWsMenu"
        >
          <span
            class="sm-status-dot"
            :class="{ 'sm-status-dot--running': isMockRunning }"
          />
          <span class="ws-trigger-name">{{ activeWorkspaceLabel }}</span>
          <ChevronDown :size="14" class="ws-chevron" />
        </button>

        <Transition name="sm-popover">
          <div
            v-if="wsMenuOpen"
            ref="wsMenuRef"
            class="popover-menu popover-menu--ws sm-scroll"
            role="menu"
            data-tauri-drag-region="false"
            @scroll="clearHoveredWorkspace"
          >
          <div v-if="workspace.workspaces.length === 0" class="popover-empty">
            {{ t('workbench.noRegisteredWorkspaces') }}
          </div>
          <div
            v-for="item in workspace.workspaces"
            :key="item.record.id"
            class="popover-item"
            :class="{ 'is-selected': item.record.id === workspace.activeWorkspaceId }"
            role="menuitem"
            @click="handleSelectWorkspace(item.record.id)"
            @mouseenter="showWorkspacePathTooltip($event, item.record.id, item.record.root_path)"
            @mouseleave="clearHoveredWorkspace"
            @focusin="showWorkspacePathTooltip($event, item.record.id, item.record.root_path)"
            @focusout="handleWorkspaceFocusOut"
          >
            <span
              class="sm-status-dot"
              :class="{ 'sm-status-dot--running': item.mock_running }"
            />
            <div class="popover-item-meta" :title="formatDisplayPath(item.record.root_path)">
              <div class="popover-item-title">
                <span class="truncate">{{ item.record.name || item.record.project_code }}</span>
                <span v-if="item.mock_running && item.mock_port !== null" class="port-tag sm-mono">
                  :{{ item.mock_port }}
                </span>
              </div>
              <div class="popover-item-sub sm-mono truncate">
                {{ item.record.project_code }}
              </div>
            </div>
            <Check
              v-if="item.record.id === workspace.activeWorkspaceId"
              :size="14"
              class="check-icon"
            />
            <div class="popover-item-actions">
              <button
                type="button"
                class="item-action-btn"
                data-testid="ws-reveal-dir-btn"
                :title="revealDirLabel"
                :aria-label="revealDirLabel"
                @click.stop="handleRevealWorkspaceDir(item.record.id)"
              >
                <FolderOpen :size="13" />
              </button>
              <button
                type="button"
                class="item-close-btn"
                data-testid="ws-remove-btn"
                :title="t('workbench.workspaceRemove')"
                :aria-label="t('workbench.workspaceRemove')"
                @click.stop="handleRemoveWorkspace(item.record.id)"
              >
                <X :size="13" />
              </button>
            </div>
          </div>
          </div>
        </Transition>

        <Teleport to="body">
          <div
            v-if="wsMenuOpen && hoveredWorkspace"
            class="ws-path-tooltip"
            role="tooltip"
            data-tauri-drag-region="false"
            :style="{ left: `${hoveredWorkspace.left}px`, top: `${hoveredWorkspace.top}px` }"
          >
            <div class="ws-path-tooltip-label">{{ t('workbench.workspacePathLabel') }}</div>
            <div class="ws-path-tooltip-value sm-mono">{{ hoveredWorkspace.rootPath }}</div>
          </div>
        </Teleport>
      </div>

      <button
        type="button"
        class="sm-btn sm-btn--ghost sm-btn--icon"
        :title="t('workbench.workspaceCreate')"
        :aria-label="t('workbench.workspaceCreate')"
        @click="workbench.openCreateWorkspaceModal()"
      >
        <Plus :size="15" />
      </button>

      <span class="bar-divider" aria-hidden="true" />

      <!-- Center-Left: Local Single-Port Mock Start/Stop + Port Badge -->
      <div ref="portDropdownRef" class="mock-control dropdown-anchor">
        <button
          type="button"
          class="mock-toggle-btn"
          :class="{ 'is-running': isMockRunning }"
          :disabled="!workspace.activeWorkspaceId || busyMock"
          :title="isMockRunning ? t('mock.stop') : t('mock.start')"
          @click="handleToggleMock"
        >
          <span
            class="sm-status-dot"
            :class="{ 'sm-status-dot--running': isMockRunning }"
          />
          <Square v-if="isMockRunning" :size="11" />
          <Play v-else :size="11" />
          <span>{{ isMockRunning ? t('topbar.stop') : t('topbar.start') }}</span>
        </button>

        <button
          type="button"
          class="mock-port-btn sm-mono"
          :class="{ 'is-running': isMockRunning }"
          :disabled="!workspace.activeWorkspaceId"
          :title="t('mock.portOverrideTitle')"
          @click="togglePortPopover"
        >
          :{{ displayMockPort }}
        </button>

        <Transition name="sm-popover">
          <div v-if="portPopoverOpen" class="popover-menu popover-menu--port" data-tauri-drag-region="false">
          <div class="popover-section-label">{{ t('mock.portOverrideTitle') }}</div>
          <p class="popover-hint">{{ t('mock.portOverrideHint') }}</p>
          <div class="port-edit-row">
            <input
              v-model="portInput"
              type="number"
              min="0"
              max="65535"
              class="sm-input sm-mono port-edit-input"
              @keydown.enter.prevent="handleSavePortOverride"
            />
            <button
              type="button"
              class="sm-btn sm-btn--primary sm-btn--sm"
              @click="handleSavePortOverride"
            >
              {{ t('mock.portOverrideSave') }}
            </button>
          </div>
          <div v-if="portError" class="popover-error">{{ portError }}</div>
          <div class="port-edit-actions">
            <button
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--sm"
              @click="handleResetPortOverride"
            >
              {{ t('mock.portOverrideReset') }}
            </button>
          </div>
          </div>
        </Transition>
      </div>
    </div>

    <!-- Center: Global Command / API Search Trigger -->
    <div class="bar-section bar-section--center">
      <button
        type="button"
        class="command-trigger"
        :title="t('workbench.commandSearch')"
        @click="workbench.setCommandPaletteOpen(true)"
      >
        <Search :size="13" class="command-trigger-icon" />
        <span class="command-trigger-text truncate">{{ t('workbench.commandSearch') }}</span>
        <kbd class="sm-kbd">{{ searchShortcut }}</kbd>
      </button>
    </div>

    <!-- Right: Dual-Track Env Switcher + Import/Export + Split Toggle -->
    <div class="bar-section bar-section--right">
      <div ref="envDropdownRef" class="dropdown-anchor">
        <button
          type="button"
          class="env-trigger"
          :disabled="!workspace.activeWorkspaceId"
          :title="t('debug.environment')"
          @click="toggleEnvMenu"
        >
          <span
            v-if="activeEnv"
            class="sm-env-pill"
            :class="activeEnv.scope === 'server' ? 'sm-env-pill--server' : 'sm-env-pill--local'"
          >
            {{ activeEnv.scope === 'server' ? t('workbench.envScopeServer') : t('workbench.envScopeLocal') }}
          </span>
          <span class="env-trigger-name truncate">
            {{ activeEnv ? activeEnv.name : t('workbench.noEnvSelected') }}
          </span>
          <ChevronDown :size="13" class="ws-chevron" />
        </button>

        <Transition name="sm-popover">
          <div v-if="envMenuOpen" class="popover-menu popover-menu--env sm-scroll" role="menu" data-tauri-drag-region="false">
          <div
            class="popover-item"
            :class="{ 'is-selected': workspace.activeEnvSlug === null }"
            role="menuitem"
            @click="handleSelectEnv(null)"
          >
            <span class="popover-item-title">{{ t('workbench.noEnvSelected') }}</span>
            <Check v-if="workspace.activeEnvSlug === null" :size="14" class="check-icon" />
          </div>

          <template v-if="localEnvs.length > 0">
            <div class="popover-section-label">{{ t('workbench.syncLocalEnvs') }}</div>
            <div
              v-for="env in localEnvs"
              :key="env.slug"
              class="popover-item"
              :class="{ 'is-selected': workspace.activeEnvSlug === env.slug }"
              role="menuitem"
              @click="handleSelectEnv(env.slug)"
            >
              <span class="sm-env-pill sm-env-pill--local">{{ t('workbench.envScopeLocal') }}</span>
              <div class="popover-item-meta">
                <div class="popover-item-title truncate">{{ env.name }}</div>
                <div class="popover-item-sub sm-mono">{{ env.slug }} ({{ env.variables.length }})</div>
              </div>
              <Check v-if="workspace.activeEnvSlug === env.slug" :size="14" class="check-icon" />
            </div>
          </template>

          <template v-if="serverEnvs.length > 0">
            <div class="popover-section-label">{{ t('workbench.syncServerEnvs') }}</div>
            <div
              v-for="env in serverEnvs"
              :key="env.slug"
              class="popover-item"
              :class="{ 'is-selected': workspace.activeEnvSlug === env.slug }"
              role="menuitem"
              @click="handleSelectEnv(env.slug)"
            >
              <span class="sm-env-pill sm-env-pill--server">{{ t('workbench.envScopeServer') }}</span>
              <div class="popover-item-meta">
                <div class="popover-item-title truncate">{{ env.name }}</div>
                <div class="popover-item-sub sm-mono">{{ env.slug }} ({{ env.variables.length }})</div>
              </div>
              <Check v-if="workspace.activeEnvSlug === env.slug" :size="14" class="check-icon" />
            </div>
          </template>

          <div v-if="workspace.activeWorkspaceId" class="popover-footer">
            <button
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--sm popover-footer-btn"
              data-testid="env-manage-btn"
              @click="handleOpenEnvManager"
            >
              <Settings2 :size="13" />
              <span>{{ t('envManager.manageAction') }}</span>
            </button>
          </div>
          </div>
        </Transition>
      </div>

      <button
        v-if="workspace.activeWorkspaceId"
        type="button"
        class="sync-status-pill"
        :class="[
          `sync-status-pill--${syncPillState.tone}`,
          { 'is-active': workbench.activeModule === 'sync' },
        ]"
        :title="workspace.snapshot?.record.remote_server_url || t('sync.topbarTooltip')"
        data-testid="topbar-sync-pill"
        @click="workbench.setActiveModule('sync')"
      >
        <AlertTriangle
          v-if="syncPillState.icon === 'conflict' || syncPillState.icon === 'stale'"
          :size="12"
        />
        <Cloud v-else-if="syncPillState.icon === 'bound'" :size="12" />
        <RefreshCw v-else :size="12" />
        <span class="btn-label">{{ syncPillState.label }}</span>
      </button>

      <button
        type="button"
        class="sm-btn sm-btn--ghost import-export-btn"
        :disabled="!workspace.activeWorkspaceId"
        :title="t('topbar.importExport')"
        @click="workbench.setImportExportModalOpen(true)"
      >
        <ArrowLeftRight :size="14" />
        <span class="btn-label">{{ t('topbar.importExport') }}</span>
      </button>
    </div>

    <div v-if="actionError" class="bar-error-toast" role="alert" data-tauri-drag-region="false">
      <span class="truncate">{{ actionError }}</span>
      <button type="button" class="item-close-btn" @click="actionError = ''">
        <X :size="12" />
      </button>
    </div>
  </header>
</template>

<style scoped>
.top-workbench-bar {
  position: relative;
  height: var(--sm-topbar-h);
  flex: 0 0 var(--sm-topbar-h);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 0 12px 0 var(--sm-topbar-left-inset, 12px);
  background: var(--sm-wb-panel);
  border-bottom: 1px solid var(--sm-wb-border);
  user-select: none;
}

.bar-section {
  height: 100%;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.bar-section--left {
  flex: 1 1 0;
  min-width: 0;
}

.bar-section--left > .dropdown-anchor:first-child {
  min-width: 0;
  max-width: 210px;
}

.bar-section--left > .sm-btn--icon {
  flex-shrink: 0;
}

.bar-section--center {
  flex: 0 0 260px;
  min-width: 120px;
  justify-content: center;
}

.bar-section--right {
  flex: 1 1 0;
  min-width: 0;
  justify-content: flex-end;
}

.bar-section--right > .dropdown-anchor {
  min-width: 0;
  max-width: 210px;
}

.bar-section--right > .sm-btn {
  flex-shrink: 0;
}

.bar-divider {
  width: 1px;
  height: 18px;
  flex-shrink: 0;
  background: var(--sm-wb-border);
  margin: 0 2px;
}

.dropdown-anchor {
  position: relative;
}

.ws-trigger {
  height: 30px;
  max-width: 100%;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 0 10px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-input-bg);
  color: var(--sm-wb-text);
  font-size: 12.5px;
  font-weight: 600;
  transition:
    border-color var(--sm-wb-ease),
    background var(--sm-wb-ease),
    transform var(--sm-wb-ease);
}

.ws-trigger:hover {
  border-color: var(--sm-wb-border-strong);
  background: var(--sm-wb-hover);
}

.ws-trigger:active:not(:disabled) {
  transform: scale(0.97);
}

.ws-trigger-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ws-chevron {
  color: var(--sm-wb-text-muted);
  flex-shrink: 0;
}

.mock-control {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-input-bg);
  overflow: visible;
}

.mock-toggle-btn {
  height: 28px;
  min-width: 82px;
  display: inline-flex;
  align-items: center;
  justify-content: flex-start;
  gap: 6px;
  padding: 0 9px;
  border: none;
  border-radius: var(--sm-wb-radius-sm) 0 0 var(--sm-wb-radius-sm);
  background: transparent;
  color: var(--sm-wb-text-regular);
  font-size: 12px;
  font-weight: 500;
  transition:
    background var(--sm-wb-ease),
    color var(--sm-wb-ease),
    transform var(--sm-wb-ease);
}

.mock-toggle-btn:hover:not(:disabled) {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.mock-toggle-btn:active:not(:disabled) {
  transform: scale(0.97);
}

.mock-toggle-btn.is-running {
  background: var(--sm-wb-success-soft);
  color: var(--sm-wb-success);
}

.mock-port-btn {
  height: 28px;
  padding: 0 8px;
  border: none;
  border-left: 1px solid var(--sm-wb-border);
  border-radius: 0 var(--sm-wb-radius-sm) var(--sm-wb-radius-sm) 0;
  background: transparent;
  color: var(--sm-wb-text-secondary);
  font-size: 11.5px;
  font-weight: 600;
  transition:
    background var(--sm-wb-ease),
    color var(--sm-wb-ease),
    transform var(--sm-wb-ease);
}

.mock-port-btn:hover:not(:disabled) {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.mock-port-btn:active:not(:disabled) {
  transform: scale(0.97);
}

.mock-port-btn.is-running {
  color: var(--sm-wb-success);
}

.command-trigger {
  width: 100%;
  max-width: 260px;
  min-width: 0;
  height: 30px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-input-bg);
  color: var(--sm-wb-text-muted);
  font-size: 12px;
  transition:
    border-color var(--sm-wb-ease),
    background var(--sm-wb-ease),
    transform var(--sm-wb-ease);
}

.command-trigger:hover {
  border-color: var(--sm-wb-border-strong);
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text-secondary);
}

.command-trigger:active:not(:disabled) {
  transform: scale(0.98);
}

.command-trigger-icon {
  flex-shrink: 0;
}

.command-trigger-text {
  flex: 1 1 auto;
  text-align: left;
}

.env-trigger {
  height: 30px;
  max-width: 100%;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 9px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-input-bg);
  color: var(--sm-wb-text-regular);
  font-size: 12px;
  font-weight: 500;
  transition:
    border-color var(--sm-wb-ease),
    background var(--sm-wb-ease),
    transform var(--sm-wb-ease);
}

.env-trigger:hover:not(:disabled) {
  border-color: var(--sm-wb-border-strong);
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.env-trigger:active:not(:disabled) {
  transform: scale(0.97);
}

.env-trigger-name {
  max-width: 118px;
}

.popover-menu {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: var(--sm-wb-z-popover);
  min-width: 250px;
  max-height: 340px;
  overflow-y: auto;
  padding: 6px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-elevated);
  box-shadow: var(--sm-wb-shadow-popover);
  transform-origin: top left;
}

.popover-menu--ws {
  min-width: 280px;
  max-width: 340px;
}

.popover-menu--env {
  left: auto;
  right: 0;
  min-width: 260px;
  transform-origin: top right;
}

.popover-menu--port {
  min-width: 260px;
  padding: 10px;
  transform-origin: top left;
}

.popover-footer {
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--sm-wb-border);
}

.popover-footer-btn {
  width: 100%;
  justify-content: flex-start;
}

.sync-status-pill {
  height: 28px;
  min-width: 72px;
  display: inline-flex;
  align-items: center;
  justify-content: flex-start;
  flex-shrink: 0;
  gap: 5px;
  padding: 0 9px;
  border-radius: var(--sm-wb-radius-pill);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-input-bg);
  color: var(--sm-wb-text-secondary);
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
  transition:
    border-color var(--sm-wb-ease),
    background var(--sm-wb-ease),
    color var(--sm-wb-ease),
    transform var(--sm-wb-ease);
}

.import-export-btn {
  min-width: 126px;
  justify-content: flex-start;
}

.sync-status-pill:hover {
  border-color: var(--sm-wb-border-strong);
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.sync-status-pill:active:not(:disabled) {
  transform: scale(0.97);
}

.sync-status-pill.is-active {
  border-color: var(--sm-wb-accent-border);
  box-shadow: 0 0 0 1px var(--sm-wb-accent-border);
}

.sync-status-pill--danger {
  color: var(--sm-wb-danger);
  background: var(--sm-wb-danger-soft);
  border-color: var(--sm-wb-danger-border);
}

.sync-status-pill--warning {
  color: var(--sm-wb-warning);
  background: var(--sm-wb-warning-soft);
  border-color: var(--sm-wb-warning-border);
}

.sync-status-pill--accent {
  color: var(--sm-wb-accent);
  background: var(--sm-wb-accent-soft);
  border-color: var(--sm-wb-accent-border);
}

.sync-status-pill--success {
  color: var(--sm-wb-success);
  background: var(--sm-wb-success-soft);
  border-color: var(--sm-wb-success-border);
}

.popover-section-label {
  padding: 6px 8px 4px;
  font-size: 10.5px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--sm-wb-text-muted);
}

.popover-hint {
  margin: 0 0 8px;
  padding: 0 2px;
  font-size: 11.5px;
  color: var(--sm-wb-text-secondary);
  line-height: 1.45;
}

.popover-empty {
  padding: 12px 10px;
  font-size: 12px;
  color: var(--sm-wb-text-muted);
  text-align: center;
}

.popover-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 8px;
  border-radius: var(--sm-wb-radius-sm);
  cursor: pointer;
  color: var(--sm-wb-text-regular);
  transition: background var(--sm-wb-ease);
}

.popover-item:hover {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.popover-item.is-selected {
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-text);
}

.popover-item-meta {
  flex: 1 1 auto;
  min-width: 0;
}

.popover-item-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  font-weight: 500;
}

.popover-item-sub {
  font-size: 11px;
  color: var(--sm-wb-text-muted);
}

.port-tag {
  font-size: 11px;
  color: var(--sm-wb-success);
}

.check-icon {
  color: var(--sm-wb-accent);
  flex-shrink: 0;
}

.popover-item-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.item-action-btn,
.item-close-btn {
  width: 24px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--sm-wb-radius-xs);
  background: transparent;
  color: var(--sm-wb-text-muted);
  flex-shrink: 0;
}

.item-action-btn:hover {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.item-close-btn:hover {
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
}

.ws-path-tooltip {
  position: fixed;
  z-index: var(--sm-wb-z-popover);
  width: 300px;
  max-width: calc(100vw - 24px);
  padding: 8px 10px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border-strong);
  background: var(--sm-wb-elevated);
  box-shadow: var(--sm-wb-shadow-popover);
  color: var(--sm-wb-text);
  pointer-events: none;
}

.ws-path-tooltip-label {
  font-size: 10.5px;
  font-weight: 600;
  color: var(--sm-wb-text-muted);
  margin-bottom: 3px;
}

.ws-path-tooltip-value {
  font-size: 11px;
  line-height: 1.45;
  color: var(--sm-wb-text-regular);
  word-break: break-all;
}

.port-edit-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.port-edit-input {
  flex: 1 1 auto;
  height: 28px;
}

.port-edit-actions {
  margin-top: 8px;
  display: flex;
  justify-content: flex-end;
}

.popover-error {
  margin-top: 6px;
  font-size: 11.5px;
  color: var(--sm-wb-danger);
}

.bar-error-toast {
  position: absolute;
  top: calc(100% + 6px);
  right: 12px;
  z-index: var(--sm-wb-z-toast);
  max-width: 420px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-danger-border);
  background: var(--sm-wb-elevated);
  color: var(--sm-wb-danger);
  font-size: 12px;
  box-shadow: var(--sm-wb-shadow-popover);
}

.truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 1080px) {
  .bar-section--center {
    flex: 0 0 190px;
    min-width: 108px;
  }
}

@media (max-width: 980px) {
  .btn-label {
    display: none;
  }

  .sync-status-pill,
  .import-export-btn {
    min-width: 0;
    justify-content: center;
  }

  .command-trigger .sm-kbd {
    display: none;
  }
}
</style>

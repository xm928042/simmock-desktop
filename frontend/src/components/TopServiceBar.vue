<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ElMessage } from 'element-plus'
import {
  AlertTriangle,
  ArrowUpDown,
  ChevronDown,
  FolderOpen,
  Moon,
  Play,
  Plus,
  Search,
  SlidersHorizontal,
  Square,
  Sun,
  Terminal,
} from 'lucide-vue-next'
import { useLayoutStore, computeVisibleServices } from '../stores/layout.ts'
import { useThemeStore } from '../stores/theme.ts'
import { useWorkspacesStore } from '../stores/workspaces.ts'
import { formatShortcut } from '../utils/shortcut.ts'
import type { WorkspaceSummary } from '../services/sidecarClient.ts'

const emit = defineEmits<{
  (e: 'openCommandPalette'): void
  (e: 'openCurlImport'): void
  (e: 'openImportExport'): void
  (e: 'openEnvManager'): void
  (e: 'openParseErrors'): void
  (e: 'openCreateWorkspace'): void
  (e: 'openFolderWorkspace'): void
}>()

const { t } = useI18n()
const layout = useLayoutStore()
const theme = useThemeStore()
const wsStore = useWorkspacesStore()

const overflowOpen = ref(false)

const serviceSplit = computed(() =>
  computeVisibleServices(wsStore.workspaces, layout.tier, wsStore.activeWorkspaceId),
)

const cmdShortcut = computed(() => formatShortcut('K', theme.platform))

async function onSelectService(ws: WorkspaceSummary): Promise<void> {
  overflowOpen.value = false
  try {
    await wsStore.selectWorkspace(ws.id)
  } catch (e: unknown) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  }
}

async function onToggleRunning(ws: WorkspaceSummary): Promise<void> {
  try {
    if (ws.running) {
      await wsStore.stopService(ws.id)
    } else {
      await wsStore.startService(ws.id)
    }
  } catch (e: unknown) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  }
}
</script>

<template>
  <header class="top-service-bar" data-testid="top-service-bar">
    <div class="bar-left">
      <span class="brand-mark" title="SimMock" data-tauri-drag-region>SimMock</span>
      <div class="service-pills" role="tablist" aria-label="Services">
        <div
          v-for="ws in serviceSplit.visible"
          :key="ws.id"
          class="service-pill"
          :class="{ 'is-active': ws.id === wsStore.activeWorkspaceId }"
          :data-testid="`service-pill-${ws.id}`"
        >
          <button
            type="button"
            class="pill-main"
            role="tab"
            :aria-selected="ws.id === wsStore.activeWorkspaceId"
            :title="`${ws.name} :${ws.effective_port}`"
            @click="onSelectService(ws)"
          >
            <span
              class="status-dot"
              :class="ws.running ? 'is-running' : 'is-stopped'"
              aria-hidden="true"
            />
            <span class="pill-name sm-truncate">{{ ws.name }}</span>
            <span class="pill-port sm-mono-num">:{{ ws.effective_port }}</span>
          </button>
          <button
            type="button"
            class="pill-toggle"
            :data-testid="`service-toggle-${ws.id}`"
            :aria-label="ws.running ? t('topbar.stop') : t('topbar.start')"
            :aria-pressed="ws.running"
            :title="ws.running ? t('topbar.stop') : t('topbar.start')"
            @click.stop="onToggleRunning(ws)"
          >
            <Square v-if="ws.running" :size="12" :stroke-width="1.75" aria-hidden="true" />
            <Play v-else :size="12" :stroke-width="1.75" aria-hidden="true" />
          </button>
        </div>

        <el-popover
          v-if="serviceSplit.overflow.length > 0"
          v-model:visible="overflowOpen"
          placement="bottom-start"
          :width="240"
          trigger="click"
        >
          <template #reference>
            <button
              type="button"
              class="overflow-pill sm-mono-num"
              data-testid="overflow-services-btn"
              :aria-expanded="overflowOpen"
            >
              <span>{{ t('topbar.moreServices', { n: serviceSplit.overflow.length }) }}</span>
              <ChevronDown :size="14" :stroke-width="1.75" aria-hidden="true" />
            </button>
          </template>
          <div class="overflow-list">
            <div v-for="ws in serviceSplit.overflow" :key="ws.id" class="overflow-item">
              <button type="button" class="overflow-item-btn" @click="onSelectService(ws)">
                <span
                  class="status-dot"
                  :class="ws.running ? 'is-running' : 'is-stopped'"
                  aria-hidden="true"
                />
                <span class="sm-truncate">{{ ws.name }}</span>
                <span class="pill-port sm-mono-num">:{{ ws.effective_port }}</span>
              </button>
              <button
                type="button"
                class="pill-toggle"
                :aria-label="ws.running ? t('topbar.stop') : t('topbar.start')"
                @click="onToggleRunning(ws)"
              >
                <Square v-if="ws.running" :size="12" :stroke-width="1.75" aria-hidden="true" />
                <Play v-else :size="12" :stroke-width="1.75" aria-hidden="true" />
              </button>
            </div>
          </div>
        </el-popover>
      </div>
    </div>

    <div class="bar-spacer" data-tauri-drag-region />

    <div class="bar-actions">
      <button
        v-if="wsStore.activeParseErrors.length > 0"
        type="button"
        class="action-btn is-warning"
        :title="t('topbar.parseErrors')"
        :aria-label="t('topbar.parseErrors')"
        @click="emit('openParseErrors')"
      >
        <AlertTriangle :size="14" :stroke-width="1.75" aria-hidden="true" />
        <span class="sm-mono-num">{{ wsStore.activeParseErrors.length }}</span>
      </button>

      <button
        type="button"
        class="action-btn"
        data-testid="new-workspace-btn"
        :title="t('topbar.newService')"
        :aria-label="t('topbar.newService')"
        @click="emit('openCreateWorkspace')"
      >
        <Plus :size="14" :stroke-width="1.75" aria-hidden="true" />
      </button>

      <button
        type="button"
        class="action-btn"
        :title="t('topbar.openFolder')"
        :aria-label="t('topbar.openFolder')"
        @click="emit('openFolderWorkspace')"
      >
        <FolderOpen :size="14" :stroke-width="1.75" aria-hidden="true" />
      </button>

      <button
        type="button"
        class="action-btn"
        data-testid="curl-import-btn"
        :title="t('topbar.curlImport')"
        :aria-label="t('topbar.curlImport')"
        @click="emit('openCurlImport')"
      >
        <Terminal :size="14" :stroke-width="1.75" aria-hidden="true" />
      </button>

      <button
        type="button"
        class="action-btn"
        :title="t('topbar.importExport')"
        :aria-label="t('topbar.importExport')"
        @click="emit('openImportExport')"
      >
        <ArrowUpDown :size="14" :stroke-width="1.75" aria-hidden="true" />
      </button>

      <button
        type="button"
        class="action-btn"
        :title="t('topbar.envManager')"
        :aria-label="t('topbar.envManager')"
        @click="emit('openEnvManager')"
      >
        <SlidersHorizontal :size="14" :stroke-width="1.75" aria-hidden="true" />
      </button>

      <button
        type="button"
        class="cmd-btn"
        data-testid="command-palette-trigger"
        :aria-label="t('nav.commandPalette')"
        :title="`${t('nav.commandPalette')} (${cmdShortcut})`"
        @click="emit('openCommandPalette')"
      >
        <Search :size="14" :stroke-width="1.75" aria-hidden="true" />
        <span class="cmd-shortcut sm-mono-num">{{ cmdShortcut }}</span>
      </button>

      <button
        type="button"
        class="action-btn"
        data-testid="theme-toggle-btn"
        :aria-label="theme.resolvedTheme === 'dark' ? t('topbar.themeLight') : t('topbar.themeDark')"
        :title="theme.resolvedTheme === 'dark' ? t('topbar.themeLight') : t('topbar.themeDark')"
        @click="theme.toggleTheme()"
      >
        <Sun v-if="theme.resolvedTheme === 'dark'" :size="15" :stroke-width="1.75" aria-hidden="true" />
        <Moon v-else :size="15" :stroke-width="1.75" aria-hidden="true" />
      </button>
    </div>
  </header>
</template>

<style scoped>
.top-service-bar {
  height: var(--sm-topbar-h);
  min-height: var(--sm-topbar-h);
  display: flex;
  align-items: center;
  gap: var(--sm-space-2);
  padding-left: var(--sm-topbar-left-inset);
  padding-right: var(--sm-space-3);
  background-color: var(--sm-bg-canvas);
  border-bottom: 1px solid var(--sm-border);
  user-select: none;
}

.bar-left {
  display: flex;
  align-items: center;
  gap: var(--sm-space-3);
  min-width: 0;
  flex-shrink: 1;
}

.brand-mark {
  font-size: 13px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--sm-text-primary);
  white-space: nowrap;
  flex-shrink: 0;
}

.service-pills {
  display: flex;
  align-items: center;
  gap: var(--sm-space-1);
  min-width: 0;
}

.service-pill {
  display: inline-flex;
  align-items: center;
  height: var(--sm-compact-h);
  border-radius: var(--sm-radius-md);
  border: 1px solid var(--sm-border);
  background-color: var(--sm-bg-surface);
  overflow: hidden;
  max-width: 200px;
  min-width: 0;
  flex-shrink: 0;
}

.service-pill.is-active {
  border-color: var(--sm-primary);
  background-color: var(--sm-primary-soft);
}

.pill-main {
  display: inline-flex;
  align-items: center;
  gap: var(--sm-space-1);
  height: 100%;
  padding: 0 var(--sm-space-2);
  border: none;
  background: transparent;
  min-width: 0;
  color: var(--sm-text-primary);
}

.pill-name {
  font-weight: 500;
  font-size: 12px;
}

.pill-port {
  font-size: 11px;
  color: var(--sm-text-secondary);
  white-space: nowrap;
  flex-shrink: 0;
}

.status-dot {
  width: 7px;
  height: 7px;
  border-radius: var(--sm-radius-pill);
  flex-shrink: 0;
}

.status-dot.is-running {
  background-color: var(--sm-success-dot);
}

.status-dot.is-stopped {
  background-color: var(--sm-text-muted);
}

.pill-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 100%;
  border: none;
  border-left: 1px solid var(--sm-border-subtle);
  background: transparent;
  color: var(--sm-text-secondary);
  flex-shrink: 0;
}

.pill-toggle:hover {
  color: var(--sm-text-primary);
  background-color: var(--sm-bg-subtle);
}

.overflow-pill {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: var(--sm-compact-h);
  padding: 0 var(--sm-space-2);
  border-radius: var(--sm-radius-md);
  border: 1px solid var(--sm-border);
  background-color: var(--sm-bg-surface);
  color: var(--sm-text-secondary);
  font-size: 12px;
  white-space: nowrap;
  flex-shrink: 0;
}

.overflow-list {
  display: flex;
  flex-direction: column;
  gap: var(--sm-space-1);
}

.overflow-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  border-radius: var(--sm-radius-sm);
  border: 1px solid var(--sm-border-subtle);
}

.overflow-item-btn {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: var(--sm-space-2);
  padding: var(--sm-space-1) var(--sm-space-2);
  border: none;
  background: transparent;
  text-align: left;
}

.bar-spacer {
  flex: 1;
  min-width: 12px;
  height: 100%;
}

.bar-actions {
  display: flex;
  align-items: center;
  gap: var(--sm-space-1);
  flex-shrink: 0;
}

.action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-width: var(--sm-icon-btn);
  height: var(--sm-compact-h);
  padding: 0 6px;
  border-radius: var(--sm-radius-md);
  border: 1px solid transparent;
  background: transparent;
  color: var(--sm-text-secondary);
}

.action-btn:hover {
  background-color: var(--sm-bg-subtle);
  color: var(--sm-text-primary);
}

.action-btn.is-warning {
  color: var(--sm-warning);
  background-color: var(--sm-warning-soft);
}

.cmd-btn {
  display: inline-flex;
  align-items: center;
  gap: var(--sm-space-1);
  height: var(--sm-compact-h);
  padding: 0 var(--sm-space-2);
  border-radius: var(--sm-radius-md);
  border: 1px solid var(--sm-border);
  background-color: var(--sm-bg-surface);
  color: var(--sm-text-secondary);
}

.cmd-btn:hover {
  border-color: var(--sm-border-strong);
  color: var(--sm-text-primary);
}

.cmd-shortcut {
  font-size: 11px;
}
</style>

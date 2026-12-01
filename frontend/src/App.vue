<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import TopServiceBar from './components/TopServiceBar.vue'
import NavRail from './components/NavRail.vue'
import SplitResizer from './components/SplitResizer.vue'
import PortConflictDialog from './components/PortConflictDialog.vue'
import WorkspaceTree from './components/WorkspaceTree.vue'
import CommandPaletteModal from './components/CommandPaletteModal.vue'
import CurlImportModal from './components/CurlImportModal.vue'
import ImportExportModal from './components/ImportExportModal.vue'
import ParseErrorDrawer from './components/ParseErrorDrawer.vue'
import UnifiedRequestBar from './components/UnifiedRequestBar.vue'
import DebugTab from './components/DebugTab.vue'
import QuickDebugView from './components/QuickDebugView.vue'
import EnvironmentManagerModal from './components/EnvironmentManagerModal.vue'
import LiveTrafficDrawer from './components/LiveTrafficDrawer.vue'
import LogsView from './components/LogsView.vue'
import SettingsView from './components/SettingsView.vue'
import { pickFolder } from './services/desktopBridge.ts'
import { useLayoutStore } from './stores/layout.ts'
import { useThemeStore } from './stores/theme.ts'
import { useWorkspacesStore } from './stores/workspaces.ts'
import { useTrafficStore } from './stores/traffic.ts'
import { formatShortcut } from './utils/shortcut.ts'

const { t } = useI18n()
const layout = useLayoutStore()
const theme = useThemeStore()
const wsStore = useWorkspacesStore()
const traffic = useTrafficStore()

const shellRef = ref<HTMLElement | null>(null)
const mainRef = ref<HTMLElement | null>(null)
const statusNotice = ref('')
const commandPaletteOpen = ref(false)
const curlImportOpen = ref(false)
const importExportOpen = ref(false)
const parseErrorsOpen = ref(false)
const envManagerOpen = ref(false)
const createWsOpen = ref(false)
const newWsName = ref('')
const newWsFolder = ref('')
const newWsPort = ref(9005)

function onPaletteAction(actionId: string): void {
  if (actionId === 'toggle-theme') theme.toggleTheme()
  else if (actionId === 'toggle-sidebar') layout.toggleSidebar()
  else if (actionId === 'toggle-traffic') layout.toggleDrawer()
  else if (actionId === 'open-curl-import') curlImportOpen.value = true
  else if (actionId === 'open-import-export') importExportOpen.value = true
  else if (actionId === 'open-env-manager') envManagerOpen.value = true
}

async function onOpenFolderWorkspace(): Promise<void> {
  const folder = await pickFolder()
  if (folder) {
    await wsStore.openWorkspace(folder)
  }
}

async function onCreateWorkspace(): Promise<void> {
  if (!newWsName.value.trim() || !newWsFolder.value.trim()) return
  await wsStore.createWorkspace({
    name: newWsName.value.trim(),
    folder_path: newWsFolder.value.trim(),
    default_port: newWsPort.value,
  })
  createWsOpen.value = false
  newWsName.value = ''
  newWsFolder.value = ''
}

let roShell: ResizeObserver | null = null
let roMain: ResizeObserver | null = null

const shortcutHint = computed(() => formatShortcut('K', theme.platform))

function onKeyDown(ev: KeyboardEvent): void {
  const isMod = ev.metaKey || ev.ctrlKey
  if (isMod && ev.key.toLowerCase() === 'k') {
    ev.preventDefault()
    commandPaletteOpen.value = !commandPaletteOpen.value
  } else if (isMod && ev.key === '\\') {
    ev.preventDefault()
    layout.toggleSidebar()
  }
}

onMounted(async () => {
  await theme.init()
  await wsStore.loadWorkspaces(true)
  traffic.onWorkspaceReloaded((workspaceId) => {
    if (workspaceId === wsStore.activeWorkspaceId) {
      void wsStore.refreshActiveTree()
    } else {
      void wsStore.loadWorkspaces(false)
    }
  })
  traffic.connect()

  if (typeof ResizeObserver !== 'undefined') {
    if (shellRef.value) {
      layout.setShellWidth(shellRef.value.clientWidth, shellRef.value.clientHeight)
      roShell = new ResizeObserver((entries) => {
        for (const entry of entries) {
          layout.setShellWidth(entry.contentRect.width, entry.contentRect.height)
        }
      })
      roShell.observe(shellRef.value)
    }
    if (mainRef.value) {
      layout.setMainWidth(mainRef.value.clientWidth)
      roMain = new ResizeObserver((entries) => {
        for (const entry of entries) {
          layout.setMainWidth(entry.contentRect.width)
        }
      })
      roMain.observe(mainRef.value)
    }
  }

  window.addEventListener('keydown', onKeyDown)
})

onBeforeUnmount(() => {
  traffic.disconnect()
  roShell?.disconnect()
  roMain?.disconnect()
  window.removeEventListener('keydown', onKeyDown)
})
</script>

<template>
  <div ref="shellRef" class="ide-shell" data-testid="ide-shell">
    <TopServiceBar
      @open-command-palette="commandPaletteOpen = true"
      @open-curl-import="curlImportOpen = true"
      @open-import-export="importExportOpen = true"
      @open-env-manager="envManagerOpen = true"
      @open-parse-errors="parseErrorsOpen = true"
      @open-create-workspace="createWsOpen = true"
      @open-folder-workspace="onOpenFolderWorkspace"
    />

    <div class="ide-body">
      <NavRail />

      <aside
        v-if="layout.activeNav === 'apis' && !layout.sidebarCollapsed"
        class="ide-sidebar"
        data-testid="ide-sidebar"
        :style="{ width: `${layout.sidebarWidth}px` }"
      >
        <WorkspaceTree @open-parse-errors="parseErrorsOpen = true" />
      </aside>

      <SplitResizer
        v-if="layout.activeNav === 'apis' && !layout.sidebarCollapsed"
        orientation="vertical"
        label="Resize workspace sidebar"
        @resize-delta="(d) => layout.setSidebarWidth(layout.sidebarWidth + d)"
      />

      <div class="ide-center">
        <main ref="mainRef" class="ide-main" data-testid="ide-main">
          <UnifiedRequestBar v-if="layout.activeNav === 'apis' && wsStore.selectedApi">
            <template #debug>
              <DebugTab />
            </template>
          </UnifiedRequestBar>
          <QuickDebugView v-else-if="layout.activeNav === 'debug'" />
          <LogsView v-else-if="layout.activeNav === 'logs'" />
          <SettingsView v-else-if="layout.activeNav === 'settings'" />
          <div v-else-if="layout.activeNav === 'apis'" class="placeholder-main">
            <p class="empty-hint">
              {{ t('editor.selectApiPrompt', { shortcut: shortcutHint }) }}
            </p>
          </div>
        </main>

        <SplitResizer
          v-if="layout.drawerOpen"
          orientation="horizontal"
          label="Resize traffic drawer"
          @resize-delta="(d) => layout.setDrawerHeight(layout.drawerHeight - d)"
        />

        <section
          v-if="layout.drawerOpen"
          class="ide-drawer"
          data-testid="traffic-drawer"
          :style="{ height: `${layout.drawerHeight}px` }"
        >
          <LiveTrafficDrawer />
        </section>

        <footer
          v-else
          class="drawer-collapsed-bar"
          data-testid="traffic-collapsed-bar"
          @click="layout.toggleDrawer()"
        >
          <span>{{ t('traffic.title') }}</span>
        </footer>
      </div>
    </div>

    <div class="sr-only" role="status" aria-atomic="true">{{ statusNotice }}</div>

    <PortConflictDialog
      :conflict="wsStore.portConflict"
      @resolve="(p) => wsStore.resolvePortConflict(p, false)"
      @cancel="wsStore.dismissPortConflict()"
    />

    <CommandPaletteModal v-model:visible="commandPaletteOpen" @run-action="onPaletteAction" />
    <CurlImportModal v-model:visible="curlImportOpen" />
    <ImportExportModal v-model:visible="importExportOpen" />
    <ParseErrorDrawer v-model:visible="parseErrorsOpen" :errors="wsStore.activeParseErrors" />
    <EnvironmentManagerModal v-model:visible="envManagerOpen" />

    <el-dialog v-model="createWsOpen" :title="t('modals.createWorkspaceTitle')" width="460px">
      <div class="ws-form">
        <label class="ws-field">
          <span>{{ t('modals.workspaceName') }}</span>
          <el-input v-model="newWsName" size="small" />
        </label>
        <label class="ws-field">
          <span>{{ t('modals.workspaceFolder') }}</span>
          <el-input v-model="newWsFolder" size="small" />
        </label>
        <label class="ws-field">
          <span>{{ t('modals.defaultPort') }}</span>
          <el-input-number v-model="newWsPort" :min="1024" :max="65535" size="small" />
        </label>
      </div>
      <template #footer>
        <el-button @click="createWsOpen = false">{{ t('modals.cancel') }}</el-button>
        <el-button type="primary" @click="onCreateWorkspace">{{ t('modals.create') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.ide-shell {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  background-color: var(--sm-bg-canvas);
  color: var(--sm-text-primary);
  container-type: inline-size;
  container-name: ide-shell;
  overflow: hidden;
}

.ide-body {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  overflow: hidden;
}

.ide-sidebar {
  height: 100%;
  flex-shrink: 0;
  min-width: 0;
  min-height: 0;
  background-color: var(--sm-bg-surface);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.ide-center {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.ide-main {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background-color: var(--sm-bg-surface);
  container-type: inline-size;
  container-name: ide-main;
  overflow: hidden;
}

.ide-drawer {
  flex-shrink: 0;
  min-width: 0;
  min-height: 0;
  background-color: var(--sm-bg-canvas);
  border-top: 1px solid var(--sm-border);
  z-index: var(--sm-z-drawer);
  display: flex;
  flex-direction: column;
}

.drawer-collapsed-bar {
  height: 30px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  padding: 0 var(--sm-space-3);
  border-top: 1px solid var(--sm-border);
  background-color: var(--sm-bg-canvas);
  color: var(--sm-text-secondary);
  font-size: 12px;
  cursor: pointer;
}

.placeholder-panel,
.placeholder-main {
  padding: var(--sm-space-4);
}

.empty-hint {
  color: var(--sm-text-muted);
}

.drawer-header {
  padding: var(--sm-space-2) var(--sm-space-3);
  font-weight: 600;
  font-size: 12px;
  border-bottom: 1px solid var(--sm-border);
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
}

.ws-form {
  display: flex;
  flex-direction: column;
  gap: var(--sm-space-3);
}

.ws-field {
  display: flex;
  flex-direction: column;
  gap: var(--sm-space-1);
  font-size: 12px;
}
</style>

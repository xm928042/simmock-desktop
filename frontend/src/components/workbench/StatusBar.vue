<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Activity,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Folder,
  Play,
  Radar,
  Square,
  Terminal,
} from 'lucide-vue-next'
import LiveTrafficDrawer from '../traffic/LiveTrafficDrawer.vue'
import OutboundConsoleDrawer from '../traffic/OutboundConsoleDrawer.vue'
import { useCaptureStore } from '../../stores/capture.ts'
import { useDebugStore } from '../../stores/debug.ts'
import { useLoadStore } from '../../stores/load.ts'
import { useUndoHistoryStore } from '../../stores/undoHistory.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import { formatHostError } from '../../utils/hostError.ts'
import { formatShortcut } from '../../utils/shortcut.ts'
import { formatDisplayPath } from '../../utils/workspacePath.ts'

const { t } = useI18n()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()
const capture = useCaptureStore()
const load = useLoadStore()
const debug = useDebugStore()
const undoHistory = useUndoHistoryStore()

const activeDrawerTab = ref<'traffic' | 'console'>('traffic')
const isResizing = ref(false)

function openDrawerOnTab(tab: 'traffic' | 'console'): void {
  if (workbench.trafficDrawerOpen && activeDrawerTab.value === tab) {
    workbench.toggleTrafficDrawer()
  } else {
    activeDrawerTab.value = tab
    if (!workbench.trafficDrawerOpen) {
      workbench.toggleTrafficDrawer()
    }
  }
}
let startY = 0
let startHeight = 0

const trafficShortcut = computed(() => formatShortcut('J'))

const runningMocks = computed(() => workspace.mockStatuses.filter((s) => s.running))

const runningPortsText = computed(() => {
  if (runningMocks.value.length === 0) return ''
  return runningMocks.value.map((s) => `:${s.port}`).join(', ')
})

const workspacePath = computed(() => formatDisplayPath(workspace.snapshot?.record.root_path ?? ''))

const latestLoadTick = computed(() => {
  const ticks = load.liveTicks
  return ticks.length > 0 ? ticks[ticks.length - 1] : null
})

async function handleToggleCaptureFromStatus(): Promise<void> {
  const ok = await capture.toggleProxy()
  if (!ok && capture.lastError && workbench.activeModule !== 'traffic_capture') {
    undoHistory.showUndoToast('danger', formatHostError(capture.lastError, workbench.locale), 4000)
  }
}

function formatRps(rps: number): string {
  if (!Number.isFinite(rps) || rps < 0) return '0'
  return rps >= 100 ? String(Math.round(rps)) : rps.toFixed(1)
}

function handleOpenLoadRunner(): void {
  workbench.setActiveModule('load')
  if (load.activeRun?.plan_id) {
    load.selectPlan(load.activeRun.plan_id)
  }
}

function onDrawerResizeStart(event: MouseEvent): void {
  isResizing.value = true
  startY = event.clientY
  startHeight = workbench.trafficDrawerHeight
  document.addEventListener('mousemove', onDrawerResizeMove)
  document.addEventListener('mouseup', onDrawerResizeEnd)
}

function onDrawerResizeMove(event: MouseEvent): void {
  if (!isResizing.value) return
  const delta = startY - event.clientY
  workbench.setTrafficDrawerHeight(startHeight + delta)
}

function onDrawerResizeEnd(): void {
  isResizing.value = false
  document.removeEventListener('mousemove', onDrawerResizeMove)
  document.removeEventListener('mouseup', onDrawerResizeEnd)
}

onBeforeUnmount(() => {
  document.removeEventListener('mousemove', onDrawerResizeMove)
  document.removeEventListener('mouseup', onDrawerResizeEnd)
})
</script>

<template>
  <div class="status-shell">
    <!-- Built-in Collapsible Live Traffic / Outbound Console Drawer -->
    <section
      v-if="workbench.trafficDrawerOpen"
      class="traffic-drawer"
      :style="{ height: `${workbench.trafficDrawerHeight}px` }"
      :aria-label="t('traffic.title')"
    >
      <div
        class="sm-split-handle sm-split-handle--horizontal traffic-resizer"
        :class="{ 'is-dragging': isResizing }"
        @mousedown.prevent="onDrawerResizeStart"
      />
      <div class="drawer-tabs-bar" role="tablist">
        <button
          type="button"
          role="tab"
          class="drawer-tab-btn"
          :class="{ 'is-active': activeDrawerTab === 'traffic' }"
          :aria-selected="activeDrawerTab === 'traffic'"
          @click="activeDrawerTab = 'traffic'"
        >
          <Activity :size="12" />
          <span>{{ t('statusBar.drawerTabTraffic') }}</span>
          <span class="drawer-tab-count sm-mono">{{ workbench.liveTraffic.length }}</span>
        </button>
        <button
          type="button"
          role="tab"
          class="drawer-tab-btn"
          :class="{ 'is-active': activeDrawerTab === 'console' }"
          :aria-selected="activeDrawerTab === 'console'"
          @click="activeDrawerTab = 'console'"
        >
          <Terminal :size="12" />
          <span>{{ t('statusBar.drawerTabConsole') }}</span>
          <span class="drawer-tab-count sm-mono">{{ debug.outboundConsole.length }}</span>
        </button>
      </div>
      <div class="drawer-body-wrap">
        <LiveTrafficDrawer v-if="activeDrawerTab === 'traffic'" />
        <OutboundConsoleDrawer v-else />
      </div>
    </section>

    <!-- Bottom 26px Status Bar -->
    <footer class="status-bar">
      <div class="status-left">
        <span
          class="status-item status-path"
          :title="workspacePath || t('workbench.statusNoWorkspace')"
        >
          <Folder :size="12" class="status-icon" />
          <span class="sm-mono truncate">
            {{ workspacePath || t('workbench.statusNoWorkspace') }}
          </span>
        </span>

        <span class="status-sep" aria-hidden="true" />

        <button
          type="button"
          class="status-btn status-mock-btn"
          :title="t('workbench.commandGoMockService')"
          @click="workbench.setActiveModule('mock_service')"
        >
          <span
            class="sm-status-dot"
            :class="{ 'sm-status-dot--running': runningMocks.length > 0 }"
          />
          <span>{{ t('workbench.statusMocksRunning', { n: runningMocks.length }) }}</span>
          <span v-if="runningPortsText" class="status-ports sm-mono">{{ runningPortsText }}</span>
        </button>

        <span class="status-sep" aria-hidden="true" />

        <div class="status-capture-group" data-testid="status-capture-group">
          <button
            type="button"
            class="status-btn status-capture-btn"
            :class="{
              'status-btn--danger': Boolean(capture.status.stale_proxy_snapshot),
              'is-running': capture.status.running,
            }"
            :title="t('capture.toolbar.statusTooltip')"
            data-testid="status-capture-btn"
            @click="workbench.setActiveModule('traffic_capture')"
          >
            <AlertTriangle v-if="capture.status.stale_proxy_snapshot" :size="12" />
            <Radar v-else :size="12" />
            <span v-if="capture.status.stale_proxy_snapshot">
              {{ t('capture.toolbar.statusStaleAlert') }}
            </span>
            <template v-else>
              <span class="sm-mono">
                {{
                  t('capture.toolbar.statusRunningCount', {
                    port: capture.status.port,
                    n: capture.status.total_captured,
                  })
                }}
              </span>
              <span v-if="capture.status.system_proxy_enabled" class="status-capture-tag">
                {{ t('capture.toolbar.statusSysProxy') }}
              </span>
              <span
                v-if="capture.status.pending_intercept_count > 0"
                class="status-paused-pill sm-mono"
              >
                {{
                  t('capture.toolbar.statusHeld', {
                    n: capture.status.pending_intercept_count,
                  })
                }}
              </span>
            </template>
          </button>
          <button
            type="button"
            class="status-btn status-capture-toggle"
            :disabled="capture.busy"
            :aria-label="
              capture.status.running
                ? t('capture.toolbar.stopProxy')
                : t('capture.toolbar.startProxy')
            "
            :title="
              capture.status.running
                ? t('capture.toolbar.stopProxy')
                : t('capture.toolbar.startProxy')
            "
            data-testid="status-capture-toggle"
            @click="handleToggleCaptureFromStatus"
          >
            <Square v-if="capture.status.running" :size="10" />
            <Play v-else :size="10" />
          </button>
        </div>

        <span v-if="workspace.hasUnsavedChanges" class="status-item status-dirty">
          <span class="dirty-dot" />
          <span>{{ t('editor.dirty') }}</span>
        </span>

        <button
          v-if="workspace.parseErrors.length > 0"
          type="button"
          class="status-btn status-btn--danger"
          @click="workbench.setParseErrorDrawerOpen(true)"
        >
          <AlertTriangle :size="12" />
          <span>{{ t('workbench.statusParseErrors', { n: workspace.parseErrors.length }) }}</span>
        </button>
      </div>

      <div class="status-right">
        <button
          v-if="load.activeRun"
          type="button"
          class="status-btn status-load-btn"
          :title="t('statusBar.loadOpenTooltip')"
          @click="handleOpenLoadRunner"
        >
          <span class="sm-status-dot sm-status-dot--running" />
          <span class="sm-mono truncate status-load-plan">
            {{ t('statusBar.loadRunning', { plan: load.activeRun.plan_id }) }}
          </span>
          <span v-if="latestLoadTick" class="status-load-metrics sm-mono">
            {{
              t('statusBar.loadMetrics', {
                rps: formatRps(latestLoadTick.rps),
                vus: latestLoadTick.active_vus,
              })
            }}
          </span>
        </button>

        <button
          type="button"
          class="status-btn status-traffic-btn status-console-btn"
          :class="{ 'is-open': workbench.trafficDrawerOpen && activeDrawerTab === 'console' }"
          :aria-expanded="workbench.trafficDrawerOpen && activeDrawerTab === 'console'"
          :title="t('statusBar.drawerTabConsole')"
          @click="openDrawerOnTab('console')"
        >
          <Terminal :size="12" />
          <span>{{ t('statusBar.statusConsole', { n: debug.outboundConsole.length }) }}</span>
        </button>

        <button
          type="button"
          class="status-btn status-traffic-btn status-live-traffic-btn"
          :class="{ 'is-open': workbench.trafficDrawerOpen && activeDrawerTab === 'traffic' }"
          :aria-expanded="workbench.trafficDrawerOpen && activeDrawerTab === 'traffic'"
          :title="`${t('nav.traffic')} (${trafficShortcut})`"
          @click="openDrawerOnTab('traffic')"
        >
          <Activity :size="12" />
          <span>{{ t('workbench.statusLiveTraffic', { n: workbench.liveTraffic.length }) }}</span>
          <span v-if="workbench.liveTrafficPaused" class="status-paused-pill sm-mono">
            {{
              workbench.bufferedLiveTraffic.length > 0
                ? t('statusBar.trafficBufferedBadge', { n: workbench.bufferedLiveTraffic.length })
                : t('statusBar.trafficPausedBadge')
            }}
          </span>
          <kbd class="status-kbd sm-mono">{{ trafficShortcut }}</kbd>
          <ChevronDown v-if="workbench.trafficDrawerOpen" :size="12" />
          <ChevronUp v-else :size="12" />
        </button>
      </div>
    </footer>
  </div>
</template>

<style scoped>
.status-shell {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  user-select: none;
}

.traffic-drawer {
  position: relative;
  display: flex;
  flex-direction: column;
  background: var(--sm-wb-panel);
  border-top: 1px solid var(--sm-wb-border);
  min-height: 140px;
  max-height: 460px;
}

.traffic-resizer {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
}

.drawer-tabs-bar {
  display: flex;
  align-items: center;
  gap: 2px;
  height: 28px;
  padding: 0 8px;
  border-bottom: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  flex-shrink: 0;
}

.drawer-tab-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 8px;
  border: none;
  border-radius: var(--sm-wb-radius-xs);
  background: transparent;
  color: var(--sm-wb-text-secondary);
  font-size: 11.5px;
  font-weight: 500;
}

.drawer-tab-btn:hover {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.drawer-tab-btn.is-active {
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
  font-weight: 600;
}

.drawer-tab-count {
  font-size: 10.5px;
  color: var(--sm-wb-text-muted);
}

.drawer-body-wrap {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.status-bar {
  height: var(--sm-statusbar-h);
  flex: 0 0 var(--sm-statusbar-h);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 10px;
  background: var(--sm-wb-panel-alt);
  border-top: 1px solid var(--sm-wb-border);
  font-size: 11px;
  color: var(--sm-wb-text-secondary);
}

.status-left,
.status-right {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.status-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  white-space: nowrap;
}

.status-path {
  max-width: 340px;
}

.status-icon {
  color: var(--sm-wb-text-muted);
  flex-shrink: 0;
}

.status-sep {
  width: 1px;
  height: 12px;
  background: var(--sm-wb-border);
  flex-shrink: 0;
}

.status-ports {
  color: var(--sm-wb-success);
  font-weight: 600;
}

.status-dirty {
  color: var(--sm-wb-warning);
  font-weight: 500;
}

.dirty-dot {
  width: 6px;
  height: 6px;
  border-radius: var(--sm-wb-radius-pill);
  background: var(--sm-wb-warning);
}

.status-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 20px;
  padding: 0 7px;
  border: none;
  border-radius: var(--sm-wb-radius-xs);
  background: transparent;
  color: var(--sm-wb-text-secondary);
  font-size: 11px;
  font-weight: 500;
  transition: background var(--sm-wb-ease), color var(--sm-wb-ease);
}

.status-btn:hover {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.status-btn--danger {
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
}

.status-btn--danger:hover {
  background: var(--sm-wb-danger-border);
  color: var(--sm-wb-text);
}

.status-load-btn {
  background: var(--sm-wb-success-soft);
  color: var(--sm-wb-success);
  border: 1px solid var(--sm-wb-success-border);
  max-width: 280px;
}

.status-load-btn:hover {
  background: var(--sm-wb-success-border);
  color: var(--sm-wb-text);
}

.status-load-plan {
  max-width: 140px;
}

.status-load-metrics {
  padding-left: 4px;
  border-left: 1px solid var(--sm-wb-success-border);
  font-weight: 600;
}

.status-mock-btn {
  min-width: 134px;
}

.status-capture-group {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.status-capture-btn.is-running {
  color: var(--sm-wb-success);
}

.status-capture-tag {
  padding: 0 4px;
  border-radius: var(--sm-wb-radius-xs);
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
  font-size: 10px;
  font-weight: 600;
}

.status-capture-toggle {
  padding: 0 4px;
}

.status-console-btn {
  min-width: 100px;
}

.status-live-traffic-btn {
  min-width: 162px;
  justify-content: flex-start;
}

.status-live-traffic-btn .status-kbd {
  margin-left: auto;
}

.status-traffic-btn.is-open {
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
}

.status-paused-pill {
  padding: 0 5px;
  border-radius: var(--sm-wb-radius-xs);
  background: var(--sm-wb-warning-soft);
  color: var(--sm-wb-warning);
  font-size: 10px;
  font-weight: 600;
}

.status-kbd {
  padding: 0 4px;
  border-radius: var(--sm-wb-radius-xs);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-bg);
  font-size: 10px;
  color: var(--sm-wb-text-muted);
}

.truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>

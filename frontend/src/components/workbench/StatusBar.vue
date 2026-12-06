<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Activity,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Folder,
  Radio,
  Trash2,
  X,
} from 'lucide-vue-next'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type { MockMatchSource, ProtocolKind } from '../../types/host.ts'
import { protocolDisplayBadge } from '../../utils/apiDraft.ts'
import { formatShortcut } from '../../utils/shortcut.ts'

const { t } = useI18n()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()

const isResizing = ref(false)
let startY = 0
let startHeight = 0

const trafficShortcut = computed(() => formatShortcut('J'))

const runningMocks = computed(() => workspace.mockStatuses.filter((s) => s.running))

const runningPortsText = computed(() => {
  if (runningMocks.value.length === 0) return ''
  return runningMocks.value.map((s) => `:${s.port}`).join(', ')
})

const workspacePath = computed(() => workspace.snapshot?.record.root_path ?? '')

function formatTimestamp(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  const ms = String(date.getMilliseconds()).padStart(3, '0')
  return `${hh}:${mm}:${ss}.${ms}`
}

function statusCodeClass(status: number): string {
  if (status >= 200 && status < 300) return 'status-code--ok'
  if (status >= 300 && status < 400) return 'status-code--redirect'
  if (status >= 400 && status < 500) return 'status-code--client'
  if (status >= 500) return 'status-code--server'
  return ''
}

function sourceLabel(source: MockMatchSource): string {
  switch (source) {
    case 'stub':
      return t('workbench.trafficSourceStub')
    case 'proxy':
      return t('workbench.trafficSourceProxy')
    case 'miss':
    default:
      return t('workbench.trafficSourceMiss')
  }
}

function sourceClass(source: MockMatchSource): string {
  switch (source) {
    case 'stub':
      return 'source-pill--stub'
    case 'proxy':
      return 'source-pill--proxy'
    case 'miss':
    default:
      return 'source-pill--miss'
  }
}

function badgeForTraffic(protocol: ProtocolKind, method: string) {
  return protocolDisplayBadge(protocol, method)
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
    <!-- Built-in Collapsible Live Traffic Preview Drawer -->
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

      <div class="traffic-header">
        <div class="traffic-header-left">
          <Activity :size="14" class="traffic-title-icon" />
          <span class="traffic-title">{{ t('traffic.title') }}</span>
          <span class="traffic-count sm-mono">
            {{ t('api.streamCount', { n: workbench.liveTraffic.length }) }}
          </span>
        </div>

        <div class="traffic-header-right">
          <button
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--sm"
            :disabled="workbench.liveTraffic.length === 0"
            @click="workbench.clearLiveTraffic()"
          >
            <Trash2 :size="12" />
            <span>{{ t('traffic.clear') }}</span>
          </button>
          <button
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
            :aria-label="t('workbench.tabClose')"
            @click="workbench.toggleTrafficDrawer(false)"
          >
            <X :size="13" />
          </button>
        </div>
      </div>

      <div class="traffic-body sm-scroll">
        <div v-if="workbench.liveTraffic.length === 0" class="sm-empty-state traffic-empty">
          <Radio :size="20" class="empty-icon" />
          <span>{{ t('traffic.empty') }}</span>
        </div>

        <table v-else class="sm-table traffic-table">
          <thead>
            <tr>
              <th class="col-time">{{ t('workbench.trafficTime') }}</th>
              <th class="col-method">{{ t('workbench.trafficMethod') }}</th>
              <th class="col-path">{{ t('workbench.trafficPath') }}</th>
              <th class="col-status">{{ t('workbench.trafficStatus') }}</th>
              <th class="col-source">{{ t('workbench.trafficSource') }}</th>
              <th class="col-latency">{{ t('workbench.trafficLatency') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in workbench.liveTraffic" :key="item.event.id">
              <td class="col-time sm-mono">{{ formatTimestamp(item.event.timestamp_utc) }}</td>
              <td class="col-method">
                <span
                  class="sm-proto-badge sm-proto-badge--sm"
                  :class="`sm-proto-badge--${badgeForTraffic(item.event.protocol, item.event.method).tone}`"
                >
                  {{ badgeForTraffic(item.event.protocol, item.event.method).label }}
                </span>
              </td>
              <td class="col-path sm-mono" :title="item.event.path">
                <span class="path-ellipsis">{{ item.event.path }}</span>
              </td>
              <td class="col-status sm-mono">
                <span class="status-code" :class="statusCodeClass(item.event.status_code)">
                  {{ item.event.status_code }}
                </span>
              </td>
              <td class="col-source">
                <span class="source-pill" :class="sourceClass(item.event.match_source)">
                  {{ sourceLabel(item.event.match_source) }}
                </span>
              </td>
              <td class="col-latency sm-mono">{{ item.event.latency_ms }} ms</td>
            </tr>
          </tbody>
        </table>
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

        <span class="status-item">
          <span
            class="sm-status-dot"
            :class="{ 'sm-status-dot--running': runningMocks.length > 0 }"
          />
          <span>{{ t('workbench.statusMocksRunning', { n: runningMocks.length }) }}</span>
          <span v-if="runningPortsText" class="status-ports sm-mono">{{ runningPortsText }}</span>
        </span>

        <span v-if="workspace.isDirty" class="status-item status-dirty">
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
          type="button"
          class="status-btn status-traffic-btn"
          :class="{ 'is-open': workbench.trafficDrawerOpen }"
          :title="`${t('nav.traffic')} (${trafficShortcut})`"
          @click="workbench.toggleTrafficDrawer()"
        >
          <Activity :size="12" />
          <span>{{ t('workbench.statusLiveTraffic', { n: workbench.liveTraffic.length }) }}</span>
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

.traffic-header {
  height: 32px;
  flex: 0 0 32px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 12px;
  border-bottom: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
}

.traffic-header-left,
.traffic-header-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.traffic-title-icon {
  color: var(--sm-wb-accent);
}

.traffic-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.traffic-count {
  font-size: 11px;
  color: var(--sm-wb-text-muted);
}

.traffic-body {
  flex: 1 1 auto;
  overflow: auto;
  user-select: text;
}

.traffic-empty {
  height: 100%;
  font-size: 12px;
}

.empty-icon {
  color: var(--sm-wb-text-muted);
}

.traffic-table {
  table-layout: fixed;
}

.col-time {
  width: 104px;
  color: var(--sm-wb-text-muted);
  font-size: 11px;
}

.col-method {
  width: 78px;
}

.col-path {
  width: auto;
}

.path-ellipsis {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.col-status {
  width: 74px;
  font-weight: 600;
}

.col-source {
  width: 84px;
}

.col-latency {
  width: 86px;
  text-align: right;
  color: var(--sm-wb-text-secondary);
}

.status-code--ok {
  color: var(--sm-wb-success);
}

.status-code--redirect {
  color: var(--sm-wb-accent);
}

.status-code--client {
  color: var(--sm-wb-warning);
}

.status-code--server {
  color: var(--sm-wb-danger);
}

.source-pill {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 6px;
  border-radius: var(--sm-wb-radius-xs);
  font-size: 10.5px;
  font-weight: 600;
}

.source-pill--stub {
  background: var(--sm-wb-success-soft);
  color: var(--sm-wb-success);
}

.source-pill--proxy {
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
}

.source-pill--miss {
  background: var(--sm-wb-warning-soft);
  color: var(--sm-wb-warning);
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

.status-traffic-btn.is-open {
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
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

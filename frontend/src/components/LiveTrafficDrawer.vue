<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { ElMessage } from 'element-plus'
import { Copy, Pause, Play, Trash2, X } from 'lucide-vue-next'
import { buildCurlCommand, useTrafficStore } from '../stores/traffic.ts'
import { useLayoutStore } from '../stores/layout.ts'
import { useWorkspacesStore } from '../stores/workspaces.ts'
import { matchRuleLabel } from '../utils/matchRuleLabel.ts'
import type { TrafficLogEntry } from '../services/sidecarClient.ts'

const { t } = useI18n()
const traffic = useTrafficStore()
const layout = useLayoutStore()
const wsStore = useWorkspacesStore()

async function onCopyCurl(ev: TrafficLogEntry): Promise<void> {
  const ws = wsStore.workspaces.find((w) => w.id === ev.workspace_id)
  const curl = buildCurlCommand(ev, ws?.effective_port ?? 9001)
  if (typeof navigator !== 'undefined' && navigator.clipboard) {
    await navigator.clipboard.writeText(curl)
    ElMessage.success(t('traffic.copyCurl'))
  }
}
</script>

<template>
  <div class="live-drawer">
    <div class="drawer-toolbar">
      <div class="toolbar-left">
        <span class="drawer-title">{{ t('traffic.title') }}</span>
        <span class="conn-badge" :data-state="traffic.connectionState">
          {{ t(`traffic.${traffic.connectionState}`) }}
        </span>
      </div>

      <div class="toolbar-right">
        <button
          type="button"
          class="tb-btn"
          :title="traffic.paused ? t('traffic.resume') : t('traffic.pause')"
          @click="traffic.setPaused(!traffic.paused)"
        >
          <Play v-if="traffic.paused" :size="13" :stroke-width="1.75" aria-hidden="true" />
          <Pause v-else :size="13" :stroke-width="1.75" aria-hidden="true" />
          <span>{{ traffic.paused ? t('traffic.resume') : t('traffic.pause') }}</span>
        </button>

        <button type="button" class="tb-btn" @click="traffic.clear()">
          <Trash2 :size="13" :stroke-width="1.75" aria-hidden="true" />
          <span>{{ t('traffic.clear') }}</span>
        </button>

        <button
          type="button"
          class="tb-btn"
          aria-label="Close"
          @click="layout.toggleDrawer()"
        >
          <X :size="14" :stroke-width="1.75" aria-hidden="true" />
        </button>
      </div>
    </div>

    <div class="drawer-table sm-scroll">
      <div v-if="traffic.events.length === 0" class="drawer-empty">
        {{ t('traffic.empty') }}
      </div>

      <div
        v-for="(ev, idx) in traffic.events"
        :key="`${ev.created_at ?? idx}-${ev.path}-${idx}`"
        class="traffic-row"
      >
        <span class="sm-method-chip" :data-method="ev.method.toUpperCase()">
          {{ ev.method.toUpperCase() }}
        </span>
        <span class="row-path sm-mono-num sm-truncate" :title="ev.path">{{ ev.path }}</span>
        <span class="row-status sm-mono-num">{{ ev.status_code }}</span>
        <span class="row-source sm-truncate">{{ matchRuleLabel(ev.match_source) }}</span>
        <span class="row-latency sm-mono-num">{{ ev.latency_ms }}ms</span>
        <button
          type="button"
          class="copy-btn"
          :title="t('traffic.copyCurl')"
          :aria-label="t('traffic.copyCurl')"
          @click="onCopyCurl(ev)"
        >
          <Copy :size="13" :stroke-width="1.75" aria-hidden="true" />
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.live-drawer {
  height: 100%;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}

.drawer-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--sm-space-1) var(--sm-space-3);
  border-bottom: 1px solid var(--sm-border);
  background-color: var(--sm-bg-canvas);
}

.toolbar-left,
.toolbar-right {
  display: flex;
  align-items: center;
  gap: var(--sm-space-2);
}

.drawer-title {
  font-size: 12px;
  font-weight: 600;
}

.conn-badge {
  padding: 1px 6px;
  border-radius: var(--sm-radius-pill);
  font-size: 11px;
  background-color: var(--sm-bg-subtle);
  color: var(--sm-text-secondary);
}

.conn-badge[data-state='connected'] {
  background-color: var(--sm-success-soft);
  color: var(--sm-success);
}

.conn-badge[data-state='reconnecting'] {
  background-color: var(--sm-warning-soft);
  color: var(--sm-warning);
}

.tb-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border-radius: var(--sm-radius-sm);
  border: 1px solid var(--sm-border);
  background-color: var(--sm-bg-surface);
  color: var(--sm-text-regular);
  font-size: 12px;
}

.drawer-table {
  flex: 1;
  min-height: 0;
  padding: var(--sm-space-1) var(--sm-space-2);
}

.drawer-empty {
  padding: var(--sm-space-4);
  color: var(--sm-text-muted);
  font-size: 12px;
}

.traffic-row {
  display: grid;
  grid-template-columns: 56px minmax(0, 1fr) 54px 120px 64px 28px;
  align-items: center;
  gap: var(--sm-space-2);
  height: var(--sm-row-h);
  padding: 0 var(--sm-space-2);
  border-bottom: 1px solid var(--sm-border-subtle);
  font-size: 12px;
}

.row-status {
  color: var(--sm-success);
  font-weight: 600;
}

.row-source {
  color: var(--sm-text-secondary);
}

.row-latency {
  color: var(--sm-text-muted);
  text-align: right;
}

.copy-btn {
  border: none;
  background: transparent;
  color: var(--sm-text-muted);
}

.copy-btn:hover {
  color: var(--sm-primary);
}
</style>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { RefreshCw, Trash2 } from 'lucide-vue-next'
import { sidecarClient, type TrafficLogEntry } from '../services/sidecarClient.ts'
import { useWorkspacesStore } from '../stores/workspaces.ts'
import { matchRuleLabel } from '../utils/matchRuleLabel.ts'

const { t } = useI18n()
const wsStore = useWorkspacesStore()

const logs = ref<TrafficLogEntry[]>([])
const filterMethod = ref('')
const pathContains = ref('')
const loading = ref(false)

async function loadLogs(): Promise<void> {
  loading.value = true
  try {
    const res = await sidecarClient.getLogs({
      workspace_id: wsStore.activeWorkspaceId,
      method: filterMethod.value || undefined,
      path_contains: pathContains.value.trim() || undefined,
      limit: 100,
    })
    logs.value = res.items
  } finally {
    loading.value = false
  }
}

async function onClearLogs(): Promise<void> {
  await sidecarClient.clearLogs(wsStore.activeWorkspaceId)
  logs.value = []
}

onMounted(() => {
  void loadLogs()
})
</script>

<template>
  <div class="logs-view" data-testid="logs-view">
    <div class="logs-header">
      <h2 class="logs-title">{{ t('logs.title') }}</h2>
      <div class="logs-filters">
        <el-select v-model="filterMethod" size="small" clearable style="width: 110px" :placeholder="t('logs.filterMethod')">
          <el-option v-for="m in ['GET', 'POST', 'PUT', 'DELETE', 'PATCH']" :key="m" :label="m" :value="m" />
        </el-select>
        <el-input
          v-model="pathContains"
          size="small"
          style="width: 220px"
          :placeholder="t('logs.searchPath')"
          @keyup.enter="loadLogs"
        />
        <el-button size="small" :loading="loading" @click="loadLogs">
          <RefreshCw :size="13" :stroke-width="1.75" aria-hidden="true" />
          <span style="margin-left: 4px">{{ t('logs.refresh') }}</span>
        </el-button>
        <el-button size="small" @click="onClearLogs">
          <Trash2 :size="13" :stroke-width="1.75" aria-hidden="true" />
          <span style="margin-left: 4px">{{ t('logs.clearLogs') }}</span>
        </el-button>
      </div>
    </div>

    <div class="logs-table sm-scroll">
      <div v-if="logs.length === 0" class="logs-empty">
        {{ t('logs.empty') }}
      </div>
      <div v-for="(item, idx) in logs" :key="item.id ?? idx" class="log-row">
        <span class="sm-method-chip" :data-method="item.method.toUpperCase()">
          {{ item.method.toUpperCase() }}
        </span>
        <span class="sm-mono-num sm-truncate">{{ item.path }}</span>
        <span class="sm-mono-num">{{ item.status_code }}</span>
        <span class="log-source sm-truncate">{{ matchRuleLabel(item.match_source) }}</span>
        <span class="log-latency sm-mono-num">{{ item.latency_ms }}ms</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.logs-view {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: var(--sm-space-4);
  gap: var(--sm-space-3);
}

.logs-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--sm-space-3);
}

.logs-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}

.logs-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sm-space-2);
}

.logs-table {
  flex: 1;
  min-height: 0;
  border: 1px solid var(--sm-border);
  border-radius: var(--sm-radius-lg);
  background-color: var(--sm-bg-canvas);
}

.logs-empty {
  padding: var(--sm-space-5);
  color: var(--sm-text-muted);
}

.log-row {
  display: grid;
  grid-template-columns: 56px minmax(0, 1fr) 60px 140px 72px;
  align-items: center;
  gap: var(--sm-space-2);
  height: var(--sm-row-h);
  padding: 0 var(--sm-space-3);
  border-bottom: 1px solid var(--sm-border-subtle);
  font-size: 12px;
}

.log-source {
  color: var(--sm-text-secondary);
}

.log-latency {
  text-align: right;
  color: var(--sm-text-muted);
}
</style>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Trash2 } from 'lucide-vue-next'
import DebugTab from './DebugTab.vue'
import { sidecarClient } from '../services/sidecarClient.ts'

const { t } = useI18n()
const history = ref<Array<Record<string, unknown>>>([])

async function loadHistory(): Promise<void> {
  const res = await sidecarClient.getDebugHistory(null, 30)
  history.value = res.items
}

async function onDeleteHistory(id: number): Promise<void> {
  await sidecarClient.deleteDebugHistory(id)
  await loadHistory()
}

onMounted(() => {
  void loadHistory()
})
</script>

<template>
  <div class="quick-debug" data-testid="quick-debug-view">
    <div class="qd-main">
      <div class="qd-header">
        <h2 class="qd-title">{{ t('debug.quickDebugTitle') }}</h2>
      </div>
      <DebugTab />
    </div>

    <aside class="qd-history sm-scroll">
      <div class="history-title">{{ t('debug.history') }}</div>
      <div v-for="item in history" :key="String(item.id)" class="history-item">
        <span class="sm-method-chip" :data-method="String(item.method || 'GET').toUpperCase()">
          {{ String(item.method || 'GET').toUpperCase() }}
        </span>
        <span class="history-url sm-truncate sm-mono-num">{{ String(item.url || '') }}</span>
        <button
          type="button"
          class="hist-del"
          aria-label="Delete"
          @click="onDeleteHistory(Number(item.id))"
        >
          <Trash2 :size="13" :stroke-width="1.75" aria-hidden="true" />
        </button>
      </div>
    </aside>
  </div>
</template>

<style scoped>
.quick-debug {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 260px;
}

.qd-main {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.qd-header {
  padding: var(--sm-space-3) var(--sm-space-3) 0;
}

.qd-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}

.qd-history {
  border-left: 1px solid var(--sm-border);
  padding: var(--sm-space-3);
  background-color: var(--sm-bg-canvas);
}

.history-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-text-secondary);
  margin-bottom: var(--sm-space-2);
}

.history-item {
  display: flex;
  align-items: center;
  gap: var(--sm-space-2);
  padding: 4px 0;
}

.history-url {
  flex: 1;
  font-size: 12px;
}

.hist-del {
  border: none;
  background: transparent;
  color: var(--sm-text-muted);
}

.hist-del:hover {
  color: var(--sm-danger);
}
</style>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Search, Terminal, Trash2, X, XCircle } from 'lucide-vue-next'
import { useDebugStore, type OutboundConsoleEntry } from '../../stores/debug.ts'
import { protocolDisplayBadge } from '../../utils/apiDraft.ts'
import { formatDurationMs } from '../../utils/durationFormat.ts'

const { t } = useI18n()
const debug = useDebugStore()

const searchQuery = ref('')
const selectedId = ref<string | null>(null)
const detailTab = ref<'request' | 'response' | 'body'>('request')

const filteredEntries = computed<OutboundConsoleEntry[]>(() => {
  const q = searchQuery.value.trim().toLowerCase()
  if (!q) return debug.outboundConsole
  return debug.outboundConsole.filter((item) => {
    const statusStr = item.status !== null ? String(item.status) : 'err'
    return (
      item.method.toLowerCase().includes(q) ||
      item.url.toLowerCase().includes(q) ||
      statusStr.includes(q)
    )
  })
})

const selectedEntry = computed<OutboundConsoleEntry | null>(
  () => filteredEntries.value.find((e) => e.id === selectedId.value) ?? filteredEntries.value[0] ?? null,
)

watch(
  () => filteredEntries.value.length,
  () => {
    if (!selectedId.value && filteredEntries.value.length > 0) {
      selectedId.value = filteredEntries.value[0].id
    }
  },
)

function formatTimestamp(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  const ms = String(d.getMilliseconds()).padStart(3, '0')
  return `${hh}:${mm}:${ss}.${ms}`
}

function statusTone(status: number | null): string {
  if (status === null) return 'danger'
  if (status >= 200 && status < 300) return 'success'
  if (status >= 300 && status < 400) return 'accent'
  if (status >= 400 && status < 500) return 'warning'
  return 'danger'
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) return '-'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function handleClear(): void {
  debug.clearOutboundConsole()
  selectedId.value = null
}
</script>

<template>
  <div class="console-drawer">
    <div class="console-toolbar">
      <div class="console-search-wrap">
        <Search :size="12" class="console-search-icon" />
        <input
          v-model="searchQuery"
          type="text"
          class="sm-input console-search-input"
          :placeholder="t('statusBar.consoleSearchPlaceholder')"
        />
        <button
          v-if="searchQuery"
          type="button"
          class="console-search-clear"
          @click="searchQuery = ''"
        >
          <X :size="11" />
        </button>
      </div>

      <span class="console-count sm-mono">{{ filteredEntries.length }}</span>

      <button
        type="button"
        class="sm-btn sm-btn--ghost sm-btn--sm"
        :disabled="debug.outboundConsole.length === 0"
        @click="handleClear"
      >
        <Trash2 :size="12" />
        <span>{{ t('statusBar.consoleClear') }}</span>
      </button>
    </div>

    <div v-if="filteredEntries.length === 0" class="sm-empty-state console-empty">
      <Terminal :size="22" class="empty-icon" />
      <span class="empty-text">{{ t('statusBar.consoleEmpty') }}</span>
    </div>

    <div v-else class="console-split">
      <div class="console-list sm-scroll">
        <button
          v-for="entry in filteredEntries"
          :key="entry.id"
          v-memo="[entry.id, selectedEntry?.id === entry.id]"
          type="button"
          class="console-row"
          :class="{ 'is-active': selectedEntry?.id === entry.id }"
          @click="selectedId = entry.id"
        >
          <span class="console-time sm-mono">{{ formatTimestamp(entry.timestamp) }}</span>
          <span
            class="sm-proto-badge sm-proto-badge--sm"
            :class="`sm-proto-badge--${protocolDisplayBadge('http', entry.method).tone}`"
          >
            {{ entry.method }}
          </span>
          <span
            class="sm-pill-badge sm-mono"
            :class="`sm-pill-badge--${statusTone(entry.status)}`"
          >
            {{ entry.status ?? 'ERR' }}
          </span>
          <span class="console-url sm-mono truncate">{{ entry.url }}</span>
          <span class="console-meta sm-mono">
            {{ entry.latencyMs !== null ? formatDurationMs(entry.latencyMs) : '-' }}
          </span>
          <span class="console-meta sm-mono">{{ formatBytes(entry.sizeBytes) }}</span>
        </button>
      </div>

      <div v-if="selectedEntry" class="console-detail sm-scroll">
        <div class="detail-header">
          <span
            class="sm-proto-badge sm-proto-badge--sm"
            :class="`sm-proto-badge--${protocolDisplayBadge('http', selectedEntry.method).tone}`"
          >
            {{ selectedEntry.method }}
          </span>
          <span class="detail-url sm-mono">{{ selectedEntry.url }}</span>
          <span
            class="sm-pill-badge sm-mono"
            :class="`sm-pill-badge--${statusTone(selectedEntry.status)}`"
          >
            {{ selectedEntry.status ?? 'ERR' }}
          </span>
          <span v-if="selectedEntry.decompressedFrom" class="sm-pill-badge sm-pill-badge--neutral sm-mono">
            {{ t('statusBar.consoleDecompressed', { enc: selectedEntry.decompressedFrom }) }}
          </span>
          <span v-if="selectedEntry.redirectCount > 0" class="sm-pill-badge sm-pill-badge--neutral sm-mono">
            {{ t('statusBar.consoleRedirects', { n: selectedEntry.redirectCount }) }}
          </span>
        </div>

        <div v-if="selectedEntry.errorMessage" class="sm-alert sm-alert--danger detail-error" role="alert">
          <XCircle :size="13" />
          <span>{{ t('statusBar.consoleError') }}: {{ selectedEntry.errorMessage }}</span>
        </div>

        <div class="sm-subtabs detail-tabs">
          <button
            type="button"
            class="sm-subtab"
            :class="{ 'is-active': detailTab === 'request' }"
            @click="detailTab = 'request'"
          >
            {{ t('statusBar.consoleRequestHeaders') }}
          </button>
          <button
            type="button"
            class="sm-subtab"
            :class="{ 'is-active': detailTab === 'response' }"
            @click="detailTab = 'response'"
          >
            {{ t('statusBar.consoleResponseHeaders') }}
          </button>
          <button
            type="button"
            class="sm-subtab"
            :class="{ 'is-active': detailTab === 'body' }"
            @click="detailTab = 'body'"
          >
            {{ t('statusBar.consoleBodyPreview') }}
          </button>
        </div>

        <table v-if="detailTab === 'request'" class="sm-table">
          <tbody>
            <tr v-if="Object.keys(selectedEntry.requestHeaders).length === 0">
              <td class="empty-muted">-</td>
            </tr>
            <tr v-for="(val, key) in selectedEntry.requestHeaders" :key="key">
              <td class="sm-mono header-key">{{ key }}</td>
              <td class="sm-mono header-val">{{ val }}</td>
            </tr>
          </tbody>
        </table>

        <table v-else-if="detailTab === 'response'" class="sm-table">
          <tbody>
            <tr v-if="Object.keys(selectedEntry.responseHeaders).length === 0">
              <td class="empty-muted">-</td>
            </tr>
            <tr v-for="(val, key) in selectedEntry.responseHeaders" :key="key">
              <td class="sm-mono header-key">{{ key }}</td>
              <td class="sm-mono header-val">{{ val }}</td>
            </tr>
          </tbody>
        </table>

        <pre v-else class="sm-code-pre sm-scroll detail-pre">{{ selectedEntry.bodyPreview || '-' }}</pre>
      </div>
    </div>
  </div>
</template>

<style scoped>
.console-drawer {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
  background: var(--sm-wb-bg);
}

.console-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px;
  border-bottom: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  flex-shrink: 0;
}

.console-search-wrap {
  position: relative;
  display: flex;
  align-items: center;
  flex: 1 1 200px;
  max-width: 340px;
}

.console-search-icon {
  position: absolute;
  left: 8px;
  color: var(--sm-wb-text-muted);
  pointer-events: none;
}

.console-search-input {
  width: 100%;
  height: 24px;
  padding: 0 22px 0 26px;
  font-size: 11.5px;
}

.console-search-clear {
  position: absolute;
  right: 4px;
  border: none;
  background: transparent;
  color: var(--sm-wb-text-muted);
  display: inline-flex;
  align-items: center;
}

.console-count {
  margin-left: auto;
  font-size: 11px;
  color: var(--sm-wb-text-muted);
}

.console-empty {
  flex: 1 1 auto;
  padding: 20px;
}

.empty-icon {
  color: var(--sm-wb-text-muted);
}

.empty-text {
  font-size: 12px;
  color: var(--sm-wb-text-secondary);
}

.console-split {
  display: grid;
  grid-template-columns: minmax(280px, 48%) 1fr;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

.console-list {
  overflow-y: auto;
  border-right: 1px solid var(--sm-wb-border);
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.console-row {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 5px 8px;
  border: 1px solid transparent;
  border-radius: var(--sm-wb-radius-xs);
  background: transparent;
  color: var(--sm-wb-text-regular);
  font-size: 11.5px;
  text-align: left;
}

.console-row:hover {
  background: var(--sm-wb-hover);
}

.console-row.is-active {
  background: var(--sm-wb-accent-soft);
  border-color: var(--sm-wb-accent-border);
  color: var(--sm-wb-text);
}

.console-time {
  font-size: 10.5px;
  color: var(--sm-wb-text-muted);
  flex-shrink: 0;
}

.console-url {
  flex: 1 1 auto;
  min-width: 0;
}

.console-meta {
  font-size: 10.5px;
  color: var(--sm-wb-text-muted);
  flex-shrink: 0;
}

.console-detail {
  overflow-y: auto;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.detail-header {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.detail-url {
  font-size: 11.5px;
  color: var(--sm-wb-text);
  word-break: break-all;
}

.detail-error {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
}

.detail-tabs {
  margin: 0 -10px;
  padding: 0 10px;
}

.header-key {
  width: 34%;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.header-val {
  word-break: break-all;
}

.detail-pre {
  max-height: 160px;
}

.empty-muted {
  color: var(--sm-wb-text-muted);
  font-size: 11.5px;
}

.truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>

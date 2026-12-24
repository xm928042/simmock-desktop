<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { protocolDisplayBadge } from '../../utils/apiDraft.ts'
import {
  placeSidebarHoverCard,
  type SidebarHoverCardPayload,
  type SidebarHoverRect,
} from '../../utils/sidebarHoverCard.ts'

const props = defineProps<{
  payload: SidebarHoverCardPayload | null
  anchorRect: SidebarHoverRect | null
  sidebarRight: number
}>()

const { t } = useI18n()
const cardRef = ref<HTMLElement | null>(null)
const pos = ref<{ left: number; top: number }>({ left: 0, top: 0 })

function updatePosition(estimatedHeight = 168): void {
  if (!props.payload || !props.anchorRect) return
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  const width = cardRef.value?.getBoundingClientRect().width || 340
  pos.value = placeSidebarHoverCard(
    props.anchorRect,
    props.sidebarRight,
    vw,
    vh,
    width,
    estimatedHeight,
  )
}

watch(
  [() => props.payload, () => props.anchorRect, () => props.sidebarRight],
  async () => {
    if (!props.payload || !props.anchorRect) return
    updatePosition(168)
    await nextTick()
    if (!cardRef.value || !props.payload || !props.anchorRect) return
    const rect = cardRef.value.getBoundingClientRect()
    if (rect.height > 0) {
      updatePosition(rect.height)
    }
  },
  { immediate: true },
)
</script>

<template>
  <Teleport to="body">
    <div
      v-if="payload && anchorRect"
      ref="cardRef"
      class="sm-sidebar-hover-card"
      role="tooltip"
      :style="{ left: `${pos.left}px`, top: `${pos.top}px` }"
    >
      <template v-if="payload.kind === 'history'">
        <div class="hover-head">
          <span
            class="sm-proto-badge sm-proto-badge--sm"
            :class="`sm-proto-badge--${protocolDisplayBadge('http', payload.method).tone}`"
          >
            {{ payload.method }}
          </span>
          <span
            class="hover-status sm-mono"
            :class="`hover-status--${payload.statusTone}`"
          >
            {{ payload.statusCode ?? 'ERR' }}
          </span>
          <span v-if="payload.latencyText" class="hover-latency sm-mono">
            {{ payload.latencyText }}
          </span>
          <span v-if="payload.sizeText" class="hover-size sm-mono">
            {{ payload.sizeText }}
          </span>
        </div>

        <div class="hover-url-box sm-mono" :class="{ 'is-empty': !payload.url }">
          {{ payload.url || t('workbench.hoverCardEmptyUrl') }}
        </div>

        <div class="hover-meta-grid">
          <span class="hover-meta-label">{{ t('workbench.hoverCardTime') }}</span>
          <span class="hover-meta-value sm-mono">{{ payload.fullTime || '-' }}</span>

          <span class="hover-meta-label">{{ t('workbench.hoverCardRequestId') }}</span>
          <span class="hover-meta-value hover-meta-value--break sm-mono">
            {{ payload.requestId }}
          </span>

          <template v-if="payload.errorSummary">
            <span class="hover-meta-label">{{ t('workbench.hoverCardError') }}</span>
            <span class="hover-meta-value hover-meta-value--error">
              {{ payload.errorSummary }}
            </span>
          </template>
        </div>
      </template>

      <template v-else>
        <div class="hover-head">
          <span
            class="sm-proto-badge sm-proto-badge--sm"
            :class="`sm-proto-badge--${payload.badgeTone}`"
          >
            {{ payload.badgeLabel }}
          </span>
          <span class="hover-title">{{ payload.name }}</span>
        </div>

        <div class="hover-url-box sm-mono" :class="{ 'is-empty': !payload.urlText }">
          {{ payload.urlText || t('workbench.hoverCardEmptyUrl') }}
        </div>

        <div class="hover-meta-grid">
          <span class="hover-meta-label">{{ t('workbench.hoverCardDirectory') }}</span>
          <span class="hover-meta-value sm-mono hover-meta-value--break">
            {{ payload.directoryPath || t('workbench.rootDirectory') }}
          </span>

          <span class="hover-meta-label">{{ t('workbench.hoverCardProtocol') }}</span>
          <span class="hover-meta-value">{{ payload.protocolLabel }}</span>

          <template v-if="payload.configChips.length > 0">
            <span class="hover-meta-label">{{ t('workbench.hoverCardConfig') }}</span>
            <div class="hover-chips">
              <span
                v-for="chip in payload.configChips"
                :key="chip"
                class="hover-chip sm-mono"
              >
                {{ chip }}
              </span>
            </div>
          </template>
        </div>
      </template>
    </div>
  </Teleport>
</template>

<style scoped>
.sm-sidebar-hover-card {
  position: fixed;
  z-index: var(--sm-wb-z-popover);
  width: 340px;
  max-width: calc(100vw - 24px);
  padding: 10px 12px;
  border: 1px solid var(--sm-wb-border-strong);
  border-radius: var(--sm-wb-radius-md);
  background: var(--sm-wb-elevated);
  box-shadow: var(--sm-wb-shadow-popover);
  color: var(--sm-wb-text);
  pointer-events: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.hover-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.hover-title {
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.35;
  color: var(--sm-wb-text);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

.hover-status {
  padding: 0 6px;
  border-radius: var(--sm-wb-radius-xs);
  font-size: 11px;
  font-weight: 600;
  line-height: 18px;
  flex-shrink: 0;
}

.hover-status--success {
  background: var(--sm-wb-success-soft);
  color: var(--sm-wb-success);
}

.hover-status--accent {
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
}

.hover-status--warning {
  background: var(--sm-wb-warning-soft);
  color: var(--sm-wb-warning);
}

.hover-status--danger {
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
}

.hover-latency {
  font-size: 11px;
  color: var(--sm-wb-text-secondary);
  flex-shrink: 0;
}

.hover-size {
  margin-left: auto;
  font-size: 10.5px;
  color: var(--sm-wb-text-muted);
  flex-shrink: 0;
}

.hover-url-box {
  padding: 6px 8px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border-subtle);
  background: var(--sm-wb-input-bg);
  color: var(--sm-wb-text-regular);
  font-size: 11px;
  line-height: 1.45;
  word-break: break-all;
}

.hover-url-box.is-empty {
  color: var(--sm-wb-text-muted);
  font-style: italic;
}

.hover-meta-grid {
  display: grid;
  grid-template-columns: 74px minmax(0, 1fr);
  column-gap: 8px;
  row-gap: 4px;
  align-items: start;
}

.hover-meta-label {
  font-size: 11px;
  line-height: 1.4;
  color: var(--sm-wb-text-muted);
  white-space: nowrap;
}

.hover-meta-value {
  font-size: 11px;
  line-height: 1.4;
  color: var(--sm-wb-text-regular);
  min-width: 0;
}

.hover-meta-value--break {
  word-break: break-all;
}

.hover-meta-value--error {
  color: var(--sm-wb-danger);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

.hover-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.hover-chip {
  padding: 1px 6px;
  border-radius: var(--sm-wb-radius-xs);
  border: 1px solid var(--sm-wb-border-subtle);
  background: var(--sm-wb-panel-alt);
  color: var(--sm-wb-text-secondary);
  font-size: 10px;
  line-height: 1.4;
}
</style>

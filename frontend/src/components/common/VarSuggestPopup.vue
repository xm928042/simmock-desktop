<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Info, Lock } from 'lucide-vue-next'
import {
  placeSuggestDetailCard,
  translateEngineDetailKey,
  type VarSuggestionItem,
  type VarSuggestionKind,
} from '../../utils/varSuggest.ts'

const props = defineProps<{
  items: VarSuggestionItem[]
  activeIndex: number
  pos: { left: number; top: number; width: number }
}>()

const emit = defineEmits<{
  (e: 'update:activeIndex', index: number): void
  (e: 'pick', index: number): void
  (e: 'scrollbar-mousedown'): void
}>()

const { t, te } = useI18n()
const popupRef = ref<HTMLElement | null>(null)
const listRef = ref<HTMLElement | null>(null)
const detailCardRef = ref<HTMLElement | null>(null)

const detailPinned = ref(false)
const hoveringList = ref(false)
const hoveringCard = ref(false)
const detailPos = ref({ left: 0, top: 0, width: 288 })
let hoverCloseTimer: ReturnType<typeof setTimeout> | null = null

const activeItem = computed<VarSuggestionItem | null>(() => props.items[props.activeIndex] ?? null)

function clearHoverTimer(): void {
  if (hoverCloseTimer) {
    clearTimeout(hoverCloseTimer)
    hoverCloseTimer = null
  }
}

function badgeLabel(kind: VarSuggestionKind): string {
  switch (kind) {
    case 'env':
      return t('varSuggest.badgeEnv')
    case 'global':
      return t('varSuggest.badgeGlobal')
    case 'interface':
      return t('varSuggest.badgeInterface')
    case 'context':
      return t('varSuggest.badgeContext')
    case 'faker':
      return t('varSuggest.badgeFaker')
    case 'function':
      return t('varSuggest.badgeFunction')
    case 'preset':
      return t('varSuggest.badgePreset')
  }
}

function detailText(item: VarSuggestionItem): string {
  if (item.correctedFromAlias) return t('varSuggest.aliasCorrected')
  if (item.detail && item.detail.trim()) return item.detail
  if (item.detailKey) return t(translateEngineDetailKey(item.detailKey))
  return ''
}

function fullDescription(item: VarSuggestionItem): string {
  if (item.isSecret) return t('varSuggest.secretMasked')
  if (item.detail && item.detail.trim()) return item.detail.trim()
  if (item.detailKey) return t(translateEngineDetailKey(item.detailKey))
  return ''
}

function extraDocumentation(item: VarSuggestionItem): string {
  if (item.isSecret || !item.documentation?.trim()) return ''
  const raw = item.documentation.trim()
  const mappedKey = translateEngineDetailKey(raw)
  const resolved = te(mappedKey) ? t(mappedKey) : te(raw) ? t(raw) : raw
  if (!resolved) return ''
  const sig = item.signature || item.label
  if (resolved === sig || resolved === fullDescription(item)) return ''
  return resolved
}

function hasDetailContent(item: VarSuggestionItem): boolean {
  if (item.isSecret) return true
  if (fullDescription(item)) return true
  if (extraDocumentation(item)) return true
  if (item.example?.trim()) return true
  if (item.returns?.trim()) return true
  if (item.correctedFromAlias) return true
  if (item.signature && item.signature !== item.label) return true
  return (item.signature || item.label).length > 18
}

const detailItem = computed<VarSuggestionItem | null>(() => {
  if (!hoveringList.value && !hoveringCard.value && !detailPinned.value) return null
  const item = activeItem.value
  if (!item || !hasDetailContent(item)) return null
  return item
})

function updateDetailPos(): void {
  if (typeof window === 'undefined' || !detailItem.value) return
  const popupRect = popupRef.value?.getBoundingClientRect()
  const popup = popupRect
    ? {
        left: popupRect.left,
        top: popupRect.top,
        width: popupRect.width,
        height: popupRect.height,
      }
    : {
        left: props.pos.left,
        top: props.pos.top,
        width: props.pos.width,
        height: popupRef.value?.offsetHeight || 220,
      }
  const card = {
    width: 288,
    height: detailCardRef.value?.offsetHeight || 140,
  }
  const placed = placeSuggestDetailCard(popup, card, {
    width: window.innerWidth,
    height: window.innerHeight,
  })
  detailPos.value = { left: placed.left, top: placed.top, width: placed.width }
}

function onRowEnter(idx: number): void {
  clearHoverTimer()
  hoveringList.value = true
  emit('update:activeIndex', idx)
}

function onListLeave(): void {
  clearHoverTimer()
  hoverCloseTimer = setTimeout(() => {
    hoveringList.value = false
    hoverCloseTimer = null
  }, 150)
}

function onCardEnter(): void {
  clearHoverTimer()
  hoveringCard.value = true
}

function onCardLeave(): void {
  clearHoverTimer()
  hoverCloseTimer = setTimeout(() => {
    hoveringCard.value = false
    hoverCloseTimer = null
  }, 150)
}

function onTogglePin(idx: number): void {
  clearHoverTimer()
  if (idx !== props.activeIndex) {
    emit('update:activeIndex', idx)
    detailPinned.value = true
    return
  }
  detailPinned.value = !detailPinned.value
}

watch(
  () => props.items.length,
  (len) => {
    if (len === 0) {
      clearHoverTimer()
      hoveringList.value = false
      hoveringCard.value = false
      detailPinned.value = false
    }
  },
)

watch(
  [() => props.pos.left, () => props.pos.top, () => props.pos.width, () => detailItem.value?.id],
  () => {
    if (detailItem.value) void nextTick(updateDetailPos)
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  clearHoverTimer()
})

function scrollActiveIntoView(): void {
  const container = listRef.value
  if (!container) return
  const el = container.querySelector('.is-active') as HTMLElement | null
  el?.scrollIntoView({ block: 'nearest' })
}

function getHeight(): number {
  return popupRef.value?.offsetHeight || 0
}

function handlePopupMousedown(ev: MouseEvent): void {
  const list = listRef.value
  if (
    list &&
    ev.target === list &&
    (ev.offsetX >= list.clientWidth || ev.offsetY >= list.clientHeight)
  ) {
    emit('scrollbar-mousedown')
    return
  }
  ev.preventDefault()
}

defineExpose({
  scrollActiveIntoView,
  getHeight,
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="items.length > 0"
      ref="popupRef"
      class="sm-var-suggest"
      role="listbox"
      :style="{
        left: `${pos.left}px`,
        top: `${pos.top}px`,
        width: `${pos.width}px`,
      }"
      @mousedown="handlePopupMousedown"
    >
      <div ref="listRef" class="sm-var-suggest-list sm-scroll" @mouseleave="onListLeave">
        <div
          v-for="(item, idx) in items"
          :key="item.id"
          role="option"
          tabindex="-1"
          :aria-selected="idx === activeIndex"
          class="sm-var-suggest-item"
          :class="{ 'is-active': idx === activeIndex }"
          @mouseenter="onRowEnter(idx)"
          @mousedown.prevent.stop="emit('pick', idx)"
          @click.prevent.stop
        >
          <span class="sm-var-suggest-main">
            <span class="sm-var-suggest-badge" :class="`is-${item.kind}`">
              {{ badgeLabel(item.kind) }}
            </span>
            <span class="sm-var-suggest-label">{{ item.signature || item.label }}</span>
            <Lock v-if="item.isSecret" :size="11" class="sm-var-suggest-lock" aria-hidden="true" />
          </span>
          <span class="sm-var-suggest-aside">
            <span v-if="item.isSecret" class="sm-var-suggest-detail">
              {{ t('varSuggest.secretMasked') }}
            </span>
            <span v-else-if="detailText(item)" class="sm-var-suggest-detail">
              {{ detailText(item) }}
            </span>
            <button
              v-if="hasDetailContent(item)"
              type="button"
              class="sm-var-suggest-info-btn"
              :class="{ 'is-pinned': detailPinned && idx === activeIndex }"
              :title="t('varSuggest.detailToggleTip')"
              :aria-label="t('varSuggest.detailToggleTip')"
              :aria-pressed="detailPinned && idx === activeIndex"
              tabindex="-1"
              @mousedown.stop.prevent="onTogglePin(idx)"
              @click.stop.prevent
            >
              <Info :size="12" aria-hidden="true" />
            </button>
          </span>
        </div>
      </div>
      <div class="sm-var-suggest-footer">
        <span class="sm-var-suggest-footer-hint">{{ t('varSuggest.kbdHint') }}</span>
        <button
          v-if="activeItem && hasDetailContent(activeItem)"
          type="button"
          class="sm-var-suggest-footer-toggle"
          :class="{ 'is-pinned': detailPinned }"
          :title="t('varSuggest.detailToggleTip')"
          :aria-pressed="detailPinned"
          tabindex="-1"
          @mousedown.stop.prevent="onTogglePin(activeIndex)"
          @click.stop.prevent
        >
          <Info :size="11" aria-hidden="true" />
          <span>{{ t('varSuggest.detailToggle') }}</span>
        </button>
      </div>
    </div>

    <div
      v-if="detailItem"
      ref="detailCardRef"
      class="sm-var-suggest-detail-card sm-scroll"
      role="region"
      :aria-label="t('varSuggest.detailToggle')"
      :style="{
        left: `${detailPos.left}px`,
        top: `${detailPos.top}px`,
        width: `${detailPos.width}px`,
      }"
      @mouseenter="onCardEnter"
      @mouseleave="onCardLeave"
      @mousedown.prevent
    >
      <div class="sm-var-suggest-card-head">
        <span class="sm-var-suggest-badge" :class="`is-${detailItem.kind}`">
          {{ badgeLabel(detailItem.kind) }}
        </span>
        <span class="sm-var-suggest-card-title">{{ detailItem.signature || detailItem.label }}</span>
        <span v-if="detailItem.returns && !detailItem.isSecret" class="sm-var-suggest-card-returns">
          {{ t('varSuggest.detailReturns') }}: {{ detailItem.returns }}
        </span>
      </div>

      <div v-if="detailItem.isSecret" class="sm-var-suggest-card-secret">
        <Lock :size="12" class="sm-var-suggest-lock" aria-hidden="true" />
        <span>{{ t('varSuggest.secretMasked') }}</span>
      </div>
      <template v-else>
        <div v-if="detailItem.correctedFromAlias" class="sm-var-suggest-card-note">
          {{ t('varSuggest.aliasCorrected') }}
        </div>
        <div v-if="fullDescription(detailItem)" class="sm-var-suggest-card-desc">
          {{ fullDescription(detailItem) }}
        </div>
        <div v-if="extraDocumentation(detailItem)" class="sm-var-suggest-card-doc">
          {{ extraDocumentation(detailItem) }}
        </div>
        <div v-if="detailItem.example && detailItem.example.trim()" class="sm-var-suggest-card-example">
          <span class="sm-var-suggest-card-example-label">{{ t('varSuggest.detailExample') }}</span>
          <pre class="sm-var-suggest-card-code"><code>{{ detailItem.example.trim() }}</code></pre>
        </div>
      </template>
    </div>
  </Teleport>
</template>

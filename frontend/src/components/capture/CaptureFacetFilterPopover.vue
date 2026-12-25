<script lang="ts">
let facetPopoverInstanceSeq = 0
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, ChevronRight, Filter } from 'lucide-vue-next'
import {
  computeFacetPopoverPosition,
  countActiveCaptureFacets,
  type CaptureFacetKey,
} from '../../utils/captureHelpers.ts'
import { httpMethodTone, type SmSelectTone } from '../../utils/selectMenu.ts'

interface FacetOption {
  value: string
  label: string
  tone?: SmSelectTone
  mono: boolean
}

interface FacetCategoryDef {
  key: CaptureFacetKey
  label: string
  tip: string
  allLabel: string
  options: readonly FacetOption[]
}

const props = defineProps<{
  open: boolean
  protocols: readonly string[]
  resourceTypes: readonly string[]
  statusGroups: readonly string[]
  methods: readonly string[]
}>()

const emit = defineEmits<{
  (event: 'update:open', value: boolean): void
  (event: 'open-request'): void
  (event: 'toggle-option', key: CaptureFacetKey, value: string): void
  (event: 'clear-category', key: CaptureFacetKey): void
  (event: 'clear-all'): void
}>()

const { t } = useI18n()

const uid = `capture-facet-${++facetPopoverInstanceSeq}`
const popoverId = `${uid}-popover`
const panelId = `${uid}-panel`

const triggerRef = ref<HTMLButtonElement | null>(null)
const popoverRef = ref<HTMLElement | null>(null)
const activeCategory = ref<CaptureFacetKey>('protocols')
const categoryRefs = ref<Array<HTMLButtonElement | null>>([])
const allOptionRef = ref<HTMLButtonElement | null>(null)
const optionsListRef = ref<HTMLElement | null>(null)
const optionRefs = ref<Array<HTMLButtonElement | null>>([])

const popoverPos = ref<{
  left: number
  top: number
  placement: 'bottom' | 'top'
}>({
  left: 8,
  top: 40,
  placement: 'bottom',
})

let listenersAttached = false

const categories = computed<readonly FacetCategoryDef[]>(() => [
  {
    key: 'protocols',
    label: t('capture.filter.facetCategoryProtocol'),
    tip: t('capture.filter.protocolFilterTip'),
    allLabel: t('capture.filter.allProtocols'),
    options: [
      { value: 'http', label: 'HTTP', mono: true },
      { value: 'https', label: 'HTTPS', mono: true },
      { value: 'ws', label: 'WS', mono: true },
      { value: 'wss', label: 'WSS', mono: true },
    ],
  },
  {
    key: 'resourceTypes',
    label: t('capture.filter.facetCategoryType'),
    tip: t('capture.filter.typeFilterTip'),
    allLabel: t('capture.filter.allTypes'),
    options: [
      { value: 'xhr', label: 'Fetch/XHR', mono: false },
      { value: 'doc', label: 'Doc', mono: false },
      { value: 'css', label: 'CSS', mono: true },
      { value: 'js', label: 'JS', mono: true },
      { value: 'font', label: 'Font', mono: false },
      { value: 'img', label: 'Img', mono: false },
      { value: 'media', label: 'Media', mono: false },
      { value: 'manifest', label: 'Manifest', mono: false },
      { value: 'ws', label: 'WS', mono: true },
      { value: 'sse', label: 'SSE', mono: true },
      { value: 'wasm', label: 'Wasm', mono: false },
      { value: 'tunnel', label: 'Tunnel', mono: false },
      { value: 'other', label: 'Other', mono: false },
    ],
  },
  {
    key: 'statusGroups',
    label: t('capture.filter.facetCategoryStatus'),
    tip: t('capture.filter.statusFilterTip'),
    allLabel: t('capture.filter.allStatuses'),
    options: [
      { value: '2xx', label: '2xx', tone: 'success', mono: true },
      { value: '3xx', label: '3xx', tone: 'accent', mono: true },
      { value: '4xx', label: '4xx', tone: 'warning', mono: true },
      { value: '5xx', label: '5xx', tone: 'danger', mono: true },
      { value: 'err', label: t('capture.table.errorStatus'), tone: 'danger', mono: false },
    ],
  },
  {
    key: 'methods',
    label: t('capture.filter.facetCategoryMethod'),
    tip: t('capture.filter.methodFilterTip'),
    allLabel: t('capture.filter.allMethods'),
    options: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'CONNECT'].map((m) => ({
      value: m,
      label: m,
      tone: httpMethodTone(m),
      mono: true,
    })),
  },
])

function getSelectedValues(key: CaptureFacetKey): readonly string[] {
  if (key === 'protocols') return props.protocols
  if (key === 'resourceTypes') return props.resourceTypes
  if (key === 'statusGroups') return props.statusGroups
  return props.methods
}

const activeCategoryDef = computed<FacetCategoryDef>(
  () => categories.value.find((cat) => cat.key === activeCategory.value) ?? categories.value[0],
)

const activeSelected = computed<readonly string[]>(() => getSelectedValues(activeCategory.value))

const totalSelectedCount = computed<number>(() =>
  countActiveCaptureFacets({
    protocols: [...props.protocols],
    resourceTypes: [...props.resourceTypes],
    statusGroups: [...props.statusGroups],
    methods: [...props.methods],
  }),
)

const triggerAriaLabel = computed<string>(() =>
  totalSelectedCount.value > 0
    ? t('capture.filter.facetTriggerActiveLabel', { n: totalSelectedCount.value })
    : t('capture.filter.facetTriggerLabel'),
)

const triggerTooltip = computed<string>(() => {
  if (totalSelectedCount.value === 0) {
    return t('capture.filter.facetTriggerTip')
  }
  const parts: string[] = []
  for (const cat of categories.value) {
    const selected = getSelectedValues(cat.key)
    if (selected.length === 0) continue
    const labelMap = new Map(cat.options.map((opt) => [opt.value, opt.label]))
    const labels = selected.map((v) => labelMap.get(v) ?? v)
    parts.push(`${cat.label}: ${labels.join(', ')}`)
  }
  return parts.join(' · ')
})

function isOptionSelected(key: CaptureFacetKey, value: string): boolean {
  return getSelectedValues(key).includes(value)
}

function setCategoryRef(el: unknown, idx: number): void {
  categoryRefs.value[idx] = el instanceof HTMLButtonElement ? el : null
}

function setOptionRef(el: unknown, idx: number): void {
  optionRefs.value[idx] = el instanceof HTMLButtonElement ? el : null
}

function updatePosition(): boolean {
  const trigger = triggerRef.value
  if (!trigger || typeof window === 'undefined') return false
  const rect = trigger.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  if (rect.bottom < 0 || rect.top > vh || rect.right < 0 || rect.left > vw) {
    return false
  }
  const popRect = popoverRef.value?.getBoundingClientRect()
  const popoverSize = {
    width: popRect?.width && popRect.width > 0 ? popRect.width : 316,
    height: popRect?.height && popRect.height > 0 ? popRect.height : 316,
  }
  popoverPos.value = computeFacetPopoverPosition(
    { left: rect.left, top: rect.top, bottom: rect.bottom, width: rect.width },
    { width: vw, height: vh },
    popoverSize,
  )
  return true
}

function closePopover(restoreFocus = false): void {
  if (!props.open) return
  emit('update:open', false)
  if (restoreFocus) {
    void nextTick(() => {
      triggerRef.value?.focus()
    })
  }
}

function toggleOpen(): void {
  if (props.open) {
    closePopover(false)
    return
  }
  emit('open-request')
  emit('update:open', true)
}

function handleOutsideMousedown(event: MouseEvent): void {
  const target = event.target as Node | null
  if (!target) return
  if (triggerRef.value?.contains(target) || popoverRef.value?.contains(target)) {
    return
  }
  closePopover(false)
}

function handleDocumentKeydown(event: KeyboardEvent): void {
  if (!props.open) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    closePopover(true)
  }
}

function handleViewportChange(): void {
  if (!props.open) return
  if (!updatePosition()) {
    closePopover(false)
  }
}

function handleScroll(event: Event): void {
  if (!props.open) return
  const target = event.target as Node | null
  if (target && popoverRef.value?.contains(target)) {
    return
  }
  if (!updatePosition()) {
    closePopover(false)
  }
}

function attachListeners(): void {
  if (listenersAttached || typeof document === 'undefined' || typeof window === 'undefined') return
  document.addEventListener('mousedown', handleOutsideMousedown, true)
  document.addEventListener('keydown', handleDocumentKeydown, true)
  window.addEventListener('resize', handleViewportChange)
  window.addEventListener('scroll', handleScroll, true)
  listenersAttached = true
}

function detachListeners(): void {
  if (!listenersAttached || typeof document === 'undefined' || typeof window === 'undefined') return
  document.removeEventListener('mousedown', handleOutsideMousedown, true)
  document.removeEventListener('keydown', handleDocumentKeydown, true)
  window.removeEventListener('resize', handleViewportChange)
  window.removeEventListener('scroll', handleScroll, true)
  listenersAttached = false
}

function handleCategoryKeydown(event: KeyboardEvent, idx: number): void {
  const list = categories.value
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    const nextIdx = (idx + 1) % list.length
    activeCategory.value = list[nextIdx].key
    void nextTick(() => categoryRefs.value[nextIdx]?.focus())
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    const prevIdx = (idx - 1 + list.length) % list.length
    activeCategory.value = list[prevIdx].key
    void nextTick(() => categoryRefs.value[prevIdx]?.focus())
  } else if (event.key === 'Home') {
    event.preventDefault()
    activeCategory.value = list[0].key
    void nextTick(() => categoryRefs.value[0]?.focus())
  } else if (event.key === 'End') {
    event.preventDefault()
    const lastIdx = list.length - 1
    activeCategory.value = list[lastIdx].key
    void nextTick(() => categoryRefs.value[lastIdx]?.focus())
  } else if (event.key === 'ArrowRight') {
    event.preventDefault()
    void nextTick(() => {
      allOptionRef.value?.focus()
    })
  }
}

function handleOptionKeydown(event: KeyboardEvent, idx: number): void {
  const opts = activeCategoryDef.value.options
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    if (idx < 0) {
      optionRefs.value[0]?.focus()
    } else if (idx + 1 < opts.length) {
      optionRefs.value[idx + 1]?.focus()
    } else {
      allOptionRef.value?.focus()
    }
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    if (idx < 0) {
      optionRefs.value[opts.length - 1]?.focus()
    } else if (idx === 0) {
      allOptionRef.value?.focus()
    } else {
      optionRefs.value[idx - 1]?.focus()
    }
  } else if (event.key === 'ArrowLeft') {
    event.preventDefault()
    const catIdx = categories.value.findIndex((cat) => cat.key === activeCategory.value)
    if (catIdx >= 0) {
      categoryRefs.value[catIdx]?.focus()
    }
  }
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      updatePosition()
      attachListeners()
      void nextTick(() => {
        updatePosition()
      })
    } else {
      detachListeners()
    }
  },
  { immediate: true },
)

watch(activeCategory, () => {
  optionRefs.value = []
  if (optionsListRef.value) {
    optionsListRef.value.scrollTop = 0
  }
})

onBeforeUnmount(() => {
  detachListeners()
})
</script>

<template>
  <button
    ref="triggerRef"
    type="button"
    class="filter-facet-trigger"
    :class="{ 'is-open': open, 'has-active': totalSelectedCount > 0 }"
    data-testid="capture-facet-filter-trigger"
    aria-haspopup="dialog"
    :aria-expanded="open"
    :aria-controls="popoverId"
    :aria-label="triggerAriaLabel"
    :title="triggerTooltip"
    @click.stop="toggleOpen"
  >
    <Filter :size="12" class="facet-trigger-icon" aria-hidden="true" />
    <span
      v-if="totalSelectedCount > 0"
      class="facet-trigger-badge sm-tabular"
      data-testid="capture-facet-filter-badge"
    >
      {{ totalSelectedCount }}
    </span>
  </button>

  <Teleport to="body">
    <Transition name="sm-popover">
      <div
        v-if="open"
        :id="popoverId"
        ref="popoverRef"
        role="dialog"
        :aria-label="t('capture.filter.facetPanelLabel')"
        class="facet-popover"
        data-testid="capture-facet-filter-popover"
        data-tauri-drag-region="false"
        :style="{
          left: `${popoverPos.left}px`,
          top: `${popoverPos.top}px`,
          transformOrigin: popoverPos.placement === 'top' ? 'bottom left' : 'top left',
        }"
        @click.stop
      >
        <div class="facet-body">
          <div
            class="facet-categories"
            role="tablist"
            aria-orientation="vertical"
            :aria-label="t('capture.filter.facetCategoryListLabel')"
          >
            <button
              v-for="(cat, idx) in categories"
              :id="`${uid}-tab-${cat.key}`"
              :key="cat.key"
              :ref="(el) => setCategoryRef(el, idx)"
              type="button"
              role="tab"
              class="facet-cat-item"
              :class="{ 'is-active': activeCategory === cat.key }"
              :aria-selected="activeCategory === cat.key"
              :aria-controls="panelId"
              :tabindex="activeCategory === cat.key ? 0 : -1"
              :data-testid="`capture-facet-cat-${cat.key}`"
              :title="cat.tip"
              @click="activeCategory = cat.key"
              @keydown="handleCategoryKeydown($event, idx)"
            >
              <span class="facet-cat-label">{{ cat.label }}</span>
              <span class="facet-cat-tail">
                <span
                  v-if="getSelectedValues(cat.key).length > 0"
                  class="facet-cat-count sm-tabular"
                >
                  {{ getSelectedValues(cat.key).length }}
                </span>
                <ChevronRight :size="12" class="facet-cat-chevron" aria-hidden="true" />
              </span>
            </button>
          </div>

          <div
            :id="panelId"
            class="facet-options-pane"
            role="tabpanel"
            :aria-labelledby="`${uid}-tab-${activeCategory}`"
          >
            <button
              ref="allOptionRef"
              type="button"
              role="checkbox"
              class="facet-option-row facet-option-row--all"
              :class="{ 'is-checked': activeSelected.length === 0 }"
              :aria-checked="activeSelected.length === 0"
              :data-testid="`capture-facet-all-${activeCategory}`"
              @click="emit('clear-category', activeCategory)"
              @keydown="handleOptionKeydown($event, -1)"
            >
              <span class="facet-checkbox" :class="{ 'is-checked': activeSelected.length === 0 }" aria-hidden="true">
                <Check v-if="activeSelected.length === 0" :size="10" :stroke-width="2.5" />
              </span>
              <span class="facet-option-label">{{ activeCategoryDef.allLabel }}</span>
            </button>

            <div class="facet-options-divider" aria-hidden="true" />

            <div ref="optionsListRef" class="facet-options-list sm-scroll">
              <button
                v-for="(opt, idx) in activeCategoryDef.options"
                :key="opt.value"
                :ref="(el) => setOptionRef(el, idx)"
                type="button"
                role="checkbox"
                class="facet-option-row"
                :class="{ 'is-checked': isOptionSelected(activeCategory, opt.value) }"
                :aria-checked="isOptionSelected(activeCategory, opt.value)"
                :data-testid="`capture-facet-opt-${activeCategory}-${opt.value}`"
                @click="emit('toggle-option', activeCategory, opt.value)"
                @keydown="handleOptionKeydown($event, idx)"
              >
                <span
                  class="facet-checkbox"
                  :class="{ 'is-checked': isOptionSelected(activeCategory, opt.value) }"
                  aria-hidden="true"
                >
                  <Check
                    v-if="isOptionSelected(activeCategory, opt.value)"
                    :size="10"
                    :stroke-width="2.5"
                  />
                </span>
                <span
                  class="facet-option-label"
                  :class="[
                    opt.mono ? 'sm-mono' : '',
                    opt.tone && opt.tone !== 'neutral' ? `sm-select-tone--${opt.tone}` : '',
                  ]"
                >
                  {{ opt.label }}
                </span>
              </button>
            </div>
          </div>
        </div>

        <div class="facet-footer">
          <span
            class="facet-footer-status sm-tabular"
            :class="{ 'is-active': totalSelectedCount > 0 }"
          >
            {{
              totalSelectedCount > 0
                ? t('capture.filter.facetSelectedCount', { n: totalSelectedCount })
                : t('capture.filter.facetMultiHint')
            }}
          </span>
          <button
            type="button"
            class="facet-clear-btn"
            data-testid="capture-facet-clear-all"
            :disabled="totalSelectedCount === 0"
            @click="emit('clear-all')"
          >
            {{ t('capture.filter.facetClearAll') }}
          </button>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.filter-facet-trigger {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  flex: 0 0 44px;
  height: 100%;
  padding: 0;
  border: 0;
  border-right: 1px solid var(--sm-border-subtle);
  border-radius: calc(var(--sm-radius-sm) - 1px) 0 0 calc(var(--sm-radius-sm) - 1px);
  background: transparent;
  color: var(--sm-text-muted);
  cursor: pointer;
  transition:
    background 150ms var(--sm-ease-out),
    color 150ms var(--sm-ease-out);
}

.filter-facet-trigger:hover {
  background: var(--sm-bg-subtle);
  color: var(--sm-text-primary);
}

.filter-facet-trigger.is-open,
.filter-facet-trigger.has-active {
  background: var(--sm-primary-soft);
  color: var(--sm-primary);
}

.filter-facet-trigger:focus-visible {
  outline: 2px solid var(--sm-primary);
  outline-offset: -2px;
}

.facet-trigger-icon {
  flex-shrink: 0;
}

.facet-trigger-badge {
  position: absolute;
  top: 2px;
  left: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: var(--sm-radius-pill);
  background: var(--sm-primary);
  color: var(--sm-on-primary);
  box-shadow: 0 0 0 1px var(--sm-bg-surface);
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  transform: scale(0.75);
  transform-origin: top left;
  pointer-events: none;
}

.facet-popover {
  position: fixed;
  z-index: var(--sm-z-popover);
  display: flex;
  flex-direction: column;
  width: min(316px, calc(100vw - 16px));
  max-height: calc(100vh - 16px);
  border: 1px solid var(--sm-border-strong);
  border-radius: var(--sm-radius-lg);
  background: var(--sm-bg-elevated);
  box-shadow: var(--sm-shadow-popover);
  overflow: hidden;
}

.facet-body {
  display: flex;
  min-height: 0;
}

.facet-categories {
  display: flex;
  flex-direction: column;
  width: 112px;
  padding: 4px 0;
  background: var(--sm-bg-canvas);
  border-right: 1px solid var(--sm-border);
  flex-shrink: 0;
}

.facet-cat-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  width: 100%;
  height: 30px;
  padding: 0 8px 0 10px;
  border: 0;
  background: transparent;
  color: var(--sm-text-regular);
  font-size: 12px;
  font-weight: 500;
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background 120ms var(--sm-ease-out),
    color 120ms var(--sm-ease-out);
}

.facet-cat-item:hover {
  background: var(--sm-bg-subtle);
  color: var(--sm-text-primary);
}

.facet-cat-item.is-active {
  background: var(--sm-primary-soft);
  color: var(--sm-primary);
  font-weight: 600;
  box-shadow: inset 2px 0 0 var(--sm-primary);
}

.facet-cat-item:focus-visible {
  outline: 2px solid var(--sm-primary);
  outline-offset: -2px;
}

.facet-cat-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.facet-cat-tail {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.facet-cat-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: var(--sm-radius-pill);
  background: var(--sm-primary);
  color: var(--sm-on-primary);
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  transform: scale(0.75);
  transform-origin: right center;
}

.facet-cat-chevron {
  color: var(--sm-text-muted);
}

.facet-cat-item.is-active .facet-cat-chevron {
  color: var(--sm-primary);
}

.facet-options-pane {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  padding: 4px;
  background: var(--sm-bg-elevated);
}

.facet-options-divider {
  height: 1px;
  margin: 3px 4px;
  background: var(--sm-border-subtle);
}

.facet-options-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
  height: min(236px, calc(100vh - 140px));
  min-height: 120px;
  overflow-y: auto;
  scrollbar-gutter: stable;
}

.facet-option-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 28px;
  flex-shrink: 0;
  padding: 4px 8px;
  border: 0;
  border-radius: var(--sm-radius-sm);
  background: transparent;
  color: var(--sm-text-regular);
  font-size: 12px;
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background 120ms var(--sm-ease-out),
    color 120ms var(--sm-ease-out);
}

.facet-option-row:hover {
  background: var(--sm-bg-subtle);
  color: var(--sm-text-primary);
}

.facet-option-row.is-checked {
  box-shadow: inset 2px 0 0 var(--sm-primary);
  font-weight: 600;
}

.facet-option-row--all {
  color: var(--sm-text-secondary);
}

.facet-option-row:focus-visible {
  outline: 2px solid var(--sm-primary);
  outline-offset: -2px;
}

.facet-checkbox {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  border-radius: var(--sm-radius-sm);
  border: 1px solid var(--sm-border-strong);
  background: var(--sm-bg-surface);
  color: var(--sm-on-primary);
  flex-shrink: 0;
}

.facet-checkbox.is-checked {
  border-color: var(--sm-primary);
  background: var(--sm-primary);
}

.facet-option-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.facet-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 10px;
  border-top: 1px solid var(--sm-border);
  background: var(--sm-bg-canvas);
}

.facet-footer-status {
  font-size: 11px;
  color: var(--sm-text-muted);
  white-space: nowrap;
}

.facet-footer-status.is-active {
  color: var(--sm-primary);
  font-weight: 600;
}

.facet-clear-btn {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border: 1px solid var(--sm-border);
  border-radius: var(--sm-radius-sm);
  background: var(--sm-bg-surface);
  color: var(--sm-text-secondary);
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background 120ms var(--sm-ease-out),
    border-color 120ms var(--sm-ease-out),
    color 120ms var(--sm-ease-out);
}

.facet-clear-btn:hover:not(:disabled) {
  background: var(--sm-bg-subtle);
  border-color: var(--sm-border-strong);
  color: var(--sm-text-primary);
}

.facet-clear-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.facet-clear-btn:focus-visible {
  outline: 2px solid var(--sm-primary);
  outline-offset: 1px;
}
</style>

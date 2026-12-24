<script lang="ts">
let selectInstanceSeq = 0
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useAttrs, watch } from 'vue'
import { Check, ChevronDown } from 'lucide-vue-next'
import {
  computeSelectMenuPosition,
  estimateSelectMenuMinWidth,
  findEdgeEnabledIndex,
  findNextEnabledIndex,
  findSelectedIndex,
  findTypeaheadIndex,
  type SmSelectOption,
} from '../../utils/selectMenu.ts'

const props = withDefaults(
  defineProps<{
    modelValue?: string
    options: readonly SmSelectOption[]
    id?: string
    disabled?: boolean
    placeholder?: string
    ariaLabel?: string
    dataTestid?: string
    menuMinWidth?: number
    mono?: boolean
  }>(),
  {
    modelValue: '',
    id: undefined,
    disabled: false,
    placeholder: '',
    ariaLabel: undefined,
    dataTestid: undefined,
    menuMinWidth: 0,
    mono: false,
  },
)

const emit = defineEmits<{
  (event: 'update:modelValue', value: string): void
  (event: 'change', value: string): void
}>()

const attrs = useAttrs()

const uid = `sm-select-${++selectInstanceSeq}`
const listboxId = `${uid}-listbox`

const triggerRef = ref<HTMLButtonElement | null>(null)
const menuRef = ref<HTMLElement | null>(null)
const isOpen = ref(false)
const highlightedIndex = ref(-1)
const menuPos = ref({
  left: 0,
  top: 0,
  width: 120,
  maxWidth: 320,
  maxHeight: 280,
  placement: 'bottom' as 'bottom' | 'top',
})

let typeaheadBuffer = ''
let typeaheadTimer: ReturnType<typeof setTimeout> | null = null
let listenersAttached = false

const currentValue = computed(() => props.modelValue ?? '')

const selectedIndex = computed(() => findSelectedIndex(props.options, currentValue.value))

const selectedOption = computed<SmSelectOption | null>(() => {
  const idx = selectedIndex.value
  return idx >= 0 ? props.options[idx] : null
})

const displayLabel = computed(() => {
  if (selectedOption.value) return selectedOption.value.label
  if (props.placeholder) return props.placeholder
  return currentValue.value
})

const isPlaceholder = computed(() => !selectedOption.value && Boolean(props.placeholder))

const isMono = computed(() => {
  if (props.mono) return true
  const rawClass = attrs.class
  if (typeof rawClass === 'string') return /\bsm-mono\b/.test(rawClass)
  if (Array.isArray(rawClass)) {
    return rawClass.some((item) => typeof item === 'string' && /\bsm-mono\b/.test(item))
  }
  if (rawClass && typeof rawClass === 'object') {
    return Boolean((rawClass as Record<string, unknown>)['sm-mono'])
  }
  return false
})

function clearTypeahead(): void {
  typeaheadBuffer = ''
  if (typeaheadTimer) {
    clearTimeout(typeaheadTimer)
    typeaheadTimer = null
  }
}

function updatePosition(measuredWidth = 0): boolean {
  const el = triggerRef.value
  if (!el || typeof window === 'undefined') return false
  const rect = el.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  if (rect.bottom < 0 || rect.top > vh || rect.right < 0 || rect.left > vw) {
    return false
  }
  const effectiveMinWidth = Math.max(
    props.menuMinWidth,
    estimateSelectMenuMinWidth(props.options),
    measuredWidth,
  )
  menuPos.value = computeSelectMenuPosition(
    { left: rect.left, top: rect.top, bottom: rect.bottom, width: rect.width },
    { width: vw, height: vh },
    props.options.length,
    effectiveMinWidth,
  )
  return true
}

function scrollHighlightedIntoView(): void {
  const container = menuRef.value
  if (!container || highlightedIndex.value < 0) return
  const active = container.querySelector(
    `[data-option-index="${highlightedIndex.value}"]`,
  ) as HTMLElement | null
  active?.scrollIntoView({ block: 'nearest' })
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

function openMenu(): void {
  if (props.disabled || isOpen.value) return
  if (!updatePosition()) return
  const selIdx = selectedIndex.value
  if (selIdx >= 0 && !props.options[selIdx]?.disabled) {
    highlightedIndex.value = selIdx
  } else {
    highlightedIndex.value = findEdgeEnabledIndex(props.options, 'first')
  }
  isOpen.value = true
  attachListeners()
  void nextTick(() => {
    updatePosition(menuRef.value?.getBoundingClientRect().width ?? 0)
    scrollHighlightedIntoView()
  })
}

function closeMenu(restoreFocus = false): void {
  if (!isOpen.value) return
  isOpen.value = false
  clearTypeahead()
  detachListeners()
  if (restoreFocus) {
    triggerRef.value?.focus()
  }
}

function toggleMenu(): void {
  if (props.disabled) return
  if (isOpen.value) {
    closeMenu(false)
  } else {
    openMenu()
  }
}

function selectOption(opt: SmSelectOption | undefined): void {
  if (!opt || opt.disabled) return
  const changed = opt.value !== currentValue.value
  closeMenu(true)
  if (changed) {
    emit('update:modelValue', opt.value)
    emit('change', opt.value)
  }
}

function handleOutsideMousedown(event: MouseEvent): void {
  const target = event.target as Node | null
  if (!target) return
  if (triggerRef.value?.contains(target) || menuRef.value?.contains(target)) {
    return
  }
  closeMenu(false)
}

function handleViewportChange(): void {
  if (!isOpen.value) return
  if (!updatePosition()) {
    closeMenu(false)
  }
}

function handleScroll(event: Event): void {
  if (!isOpen.value) return
  const target = event.target as Node | null
  if (target && menuRef.value && menuRef.value.contains(target)) {
    return
  }
  if (!updatePosition()) {
    closeMenu(false)
  }
}

function handleTypeahead(char: string): void {
  typeaheadBuffer += char
  if (typeaheadTimer) clearTimeout(typeaheadTimer)
  typeaheadTimer = setTimeout(() => {
    typeaheadBuffer = ''
    typeaheadTimer = null
  }, 500)
  const searchFrom = isOpen.value ? highlightedIndex.value : selectedIndex.value
  const matchIdx = findTypeaheadIndex(props.options, typeaheadBuffer, searchFrom)
  if (matchIdx >= 0) {
    if (isOpen.value) {
      highlightedIndex.value = matchIdx
      void nextTick(scrollHighlightedIntoView)
    } else {
      selectOption(props.options[matchIdx])
    }
  }
}

function handleDocumentKeydown(event: KeyboardEvent): void {
  if (!isOpen.value) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    closeMenu(true)
    return
  }
  if (event.key === 'Tab') {
    closeMenu(false)
  }
}

function handleTriggerKeydown(event: KeyboardEvent): void {
  if (props.disabled) return
  switch (event.key) {
    case 'ArrowDown': {
      event.preventDefault()
      if (!isOpen.value) {
        openMenu()
      } else {
        const next = findNextEnabledIndex(props.options, highlightedIndex.value, 1)
        if (next >= 0) {
          highlightedIndex.value = next
          void nextTick(scrollHighlightedIntoView)
        }
      }
      return
    }
    case 'ArrowUp': {
      event.preventDefault()
      if (!isOpen.value) {
        openMenu()
      } else {
        const prev = findNextEnabledIndex(props.options, highlightedIndex.value, -1)
        if (prev >= 0) {
          highlightedIndex.value = prev
          void nextTick(scrollHighlightedIntoView)
        }
      }
      return
    }
    case 'Home': {
      if (!isOpen.value) return
      event.preventDefault()
      const first = findEdgeEnabledIndex(props.options, 'first')
      if (first >= 0) {
        highlightedIndex.value = first
        void nextTick(scrollHighlightedIntoView)
      }
      return
    }
    case 'End': {
      if (!isOpen.value) return
      event.preventDefault()
      const last = findEdgeEnabledIndex(props.options, 'last')
      if (last >= 0) {
        highlightedIndex.value = last
        void nextTick(scrollHighlightedIntoView)
      }
      return
    }
    case 'Enter':
    case ' ': {
      event.preventDefault()
      if (!isOpen.value) {
        openMenu()
      } else if (highlightedIndex.value >= 0) {
        selectOption(props.options[highlightedIndex.value])
      } else {
        closeMenu(true)
      }
      return
    }
    case 'Escape': {
      if (isOpen.value) {
        event.preventDefault()
        event.stopPropagation()
        closeMenu(true)
      }
      return
    }
    default: {
      if (
        event.key.length === 1 &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        handleTypeahead(event.key)
      }
    }
  }
}

watch(
  () => props.disabled,
  (disabled) => {
    if (disabled && isOpen.value) {
      closeMenu(false)
    }
  },
)

watch(
  () => props.options,
  (opts) => {
    if (!isOpen.value) return
    if (highlightedIndex.value >= opts.length || opts[highlightedIndex.value]?.disabled) {
      const selIdx = findSelectedIndex(opts, currentValue.value)
      highlightedIndex.value =
        selIdx >= 0 && !opts[selIdx]?.disabled
          ? selIdx
          : findEdgeEnabledIndex(opts, 'first')
    }
    void nextTick(() => {
      updatePosition(menuRef.value?.getBoundingClientRect().width ?? 0)
    })
  },
)

onBeforeUnmount(() => {
  clearTypeahead()
  detachListeners()
})
</script>

<template>
  <button
    :id="id"
    ref="triggerRef"
    type="button"
    role="combobox"
    class="sm-select sm-select-trigger"
    :class="{ 'is-open': isOpen }"
    aria-haspopup="listbox"
    :aria-expanded="isOpen"
    :aria-controls="listboxId"
    :aria-label="ariaLabel"
    :aria-activedescendant="
      isOpen && highlightedIndex >= 0 ? `${listboxId}-opt-${highlightedIndex}` : undefined
    "
    :data-testid="dataTestid"
    :disabled="disabled"
    @click.stop.prevent="toggleMenu"
    @keydown="handleTriggerKeydown"
  >
    <span
      class="sm-select-value"
      :class="[
        selectedOption?.tone && selectedOption.tone !== 'neutral'
          ? `sm-select-tone--${selectedOption.tone}`
          : '',
        { 'is-placeholder': isPlaceholder },
      ]"
    >
      {{ displayLabel }}
    </span>
    <ChevronDown :size="12" class="sm-select-chevron" aria-hidden="true" />

    <Teleport to="body">
      <Transition name="sm-popover">
        <div
          v-if="isOpen"
          :id="listboxId"
          ref="menuRef"
          role="listbox"
          class="sm-select-menu sm-scroll"
          :class="{ 'sm-mono': isMono }"
          data-tauri-drag-region="false"
          :style="{
            left: `${menuPos.left}px`,
            top: `${menuPos.top}px`,
            minWidth: `${menuPos.width}px`,
            width: 'max-content',
            maxWidth: `${menuPos.maxWidth}px`,
            maxHeight: `${menuPos.maxHeight}px`,
            transformOrigin: menuPos.placement === 'top' ? 'bottom left' : 'top left',
          }"
        >
          <div v-if="options.length === 0" class="sm-select-empty">—</div>
          <div
            v-for="(opt, idx) in options"
            :key="`${opt.value}::${idx}`"
            :id="`${listboxId}-opt-${idx}`"
            role="option"
            :data-option-index="idx"
            :aria-selected="opt.value === currentValue"
            :aria-disabled="opt.disabled ? 'true' : undefined"
            class="sm-select-option"
            :class="{
              'is-selected': opt.value === currentValue,
              'is-highlighted': idx === highlightedIndex,
              'is-disabled': opt.disabled,
            }"
            @mouseenter="!opt.disabled && (highlightedIndex = idx)"
            @mousedown.prevent="selectOption(opt)"
            @click.stop.prevent
          >
            <span class="sm-select-option-main">
              <span
                class="sm-select-option-label"
                :class="opt.tone && opt.tone !== 'neutral' ? `sm-select-tone--${opt.tone}` : ''"
              >
                {{ opt.label }}
              </span>
              <span v-if="opt.description" class="sm-select-option-desc">
                {{ opt.description }}
              </span>
            </span>
            <Check
              v-if="opt.value === currentValue"
              :size="13"
              class="sm-select-check"
              aria-hidden="true"
            />
          </div>
        </div>
      </Transition>
    </Teleport>
  </button>
</template>

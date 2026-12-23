<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Lock } from 'lucide-vue-next'
import { useTemplateVarContext } from '../../composables/useTemplateVarContext.ts'
import {
  autoCloseTemplateBrace,
  buildVarSuggestions,
  insertSuggestion,
  resolveVarPreview,
  typedTemplateFragment,
  type ResolvedVarPreview,
  type VarSuggestionItem,
  type VarSuggestionKind,
  type VarSuggestMode,
} from '../../utils/varSuggest.ts'

defineOptions({ inheritAttrs: false })

const props = withDefaults(
  defineProps<{
    modelValue: string
    id?: string
    rows?: number
    placeholder?: string
    readonly?: boolean
    disabled?: boolean
    textareaClass?: string
    ariaLabel?: string
    dataTestid?: string
    mode?: VarSuggestMode
    interfaceVars?: string[]
    apiKey?: string | null
  }>(),
  {
    id: undefined,
    rows: 4,
    placeholder: '',
    readonly: false,
    disabled: false,
    textareaClass: 'sm-textarea sm-mono',
    ariaLabel: undefined,
    dataTestid: undefined,
    mode: 'request',
    interfaceVars: () => [],
    apiKey: null,
  },
)

const emit = defineEmits<{
  (event: 'update:modelValue', value: string): void
  (event: 'keydown', ev: KeyboardEvent): void
}>()

const { t } = useI18n()
const { suggestContext, ensureLoaded } = useTemplateVarContext({
  mode: () => props.mode,
  interfaceVars: () => props.interfaceVars,
  apiKey: () => props.apiKey,
})

const textareaRef = ref<HTMLTextAreaElement | null>(null)
const suggestEl = ref<HTMLElement | null>(null)
const listEl = ref<HTMLElement | null>(null)
const suggestions = ref<VarSuggestionItem[]>([])
const activeIndex = ref(0)
const isFocused = ref(false)
const suggestPos = ref({ left: 0, top: 0, width: 320 })

let localText = props.modelValue ?? ''
let lastCaret = localText.length
let lastSelEnd = lastCaret
let blurTimer: ReturnType<typeof setTimeout> | null = null
let hoverTimer: ReturnType<typeof setTimeout> | null = null

const hoverPreview = ref<ResolvedVarPreview | null>(null)
const hoverPos = ref({ left: 0, top: 0 })

watch(
  () => props.modelValue,
  (val) => {
    localText = val ?? ''
    if (!localText) hideHover()
  },
)

watch(
  () => suggestContext.value.functions.length,
  () => {
    if (isFocused.value && suggestions.value.length > 0) {
      refreshSuggestions(localText)
    }
  },
)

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

function updateSuggestPos(): void {
  const el = textareaRef.value
  if (!el || typeof window === 'undefined') return
  const rect = el.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  const width = Math.max(280, Math.min(rect.width, vw - 16))
  const left = Math.max(8, Math.min(rect.left, vw - width - 8))
  const estHeight = Math.min(268, suggestions.value.length * 29 + 34)
  const h = suggestEl.value?.offsetHeight || estHeight
  let top = rect.bottom + 4
  if (top + h > vh - 8 && rect.top - h - 4 >= 8) {
    top = rect.top - h - 4
  }
  top = Math.max(8, Math.min(top, vh - h - 8))
  suggestPos.value = { left, top, width }
}

function scrollActiveIntoView(): void {
  const container = listEl.value
  if (!container) return
  const el = container.querySelector('.is-active') as HTMLElement | null
  el?.scrollIntoView({ block: 'nearest' })
}

function closeSuggest(): void {
  suggestions.value = []
  activeIndex.value = 0
}

function refreshSuggestions(text = localText): void {
  if (props.readonly || props.disabled) {
    closeSuggest()
    return
  }
  const el = textareaRef.value
  const caret = el?.selectionStart ?? text.length
  const selEnd = el?.selectionEnd ?? caret
  lastCaret = caret
  lastSelEnd = selEnd
  const fragment = typedTemplateFragment(text.slice(0, caret))
  if (fragment === null) {
    closeSuggest()
    return
  }
  hideHover()
  void ensureLoaded()
  const items = buildVarSuggestions(fragment, suggestContext.value)
  suggestions.value = items
  activeIndex.value = 0
  if (items.length > 0) {
    void nextTick(updateSuggestPos)
  }
}

function handleInput(ev: Event): void {
  const el = ev.target as HTMLTextAreaElement
  const raw = el.value
  const caret = el.selectionStart ?? raw.length
  const closed = autoCloseTemplateBrace(localText, raw, caret)
  if (closed) {
    localText = closed.text
    el.value = closed.text
    el.setSelectionRange(closed.caret, closed.caret)
    hideHover()
    emit('update:modelValue', localText)
    refreshSuggestions(localText)
    return
  }
  localText = raw
  hideHover()
  emit('update:modelValue', localText)
  refreshSuggestions(localText)
}

function handleFocus(): void {
  if (blurTimer) {
    clearTimeout(blurTimer)
    blurTimer = null
  }
  isFocused.value = true
}

function handleBlur(): void {
  isFocused.value = false
  hideHover()
  if (blurTimer) clearTimeout(blurTimer)
  blurTimer = setTimeout(() => {
    closeSuggest()
    blurTimer = null
  }, 120)
}

function handleClick(): void {
  if (props.readonly || props.disabled) return
  refreshSuggestions(localText)
}

function handleKeyup(ev: KeyboardEvent): void {
  if (
    ev.key === 'ArrowDown' ||
    ev.key === 'ArrowUp' ||
    ev.key === 'Enter' ||
    ev.key === 'Tab' ||
    ev.key === 'Escape' ||
    ev.key === 'Shift' ||
    ev.key === 'Meta' ||
    ev.key === 'Control' ||
    ev.key === 'Alt'
  ) {
    return
  }
  refreshSuggestions(localText)
}

function handleKeydown(ev: KeyboardEvent): void {
  if (props.readonly || props.disabled) {
    emit('keydown', ev)
    return
  }

  if (suggestions.value.length > 0) {
    if (ev.key === 'ArrowDown') {
      ev.preventDefault()
      ev.stopPropagation()
      activeIndex.value = (activeIndex.value + 1) % suggestions.value.length
      void nextTick(scrollActiveIntoView)
      return
    }
    if (ev.key === 'ArrowUp') {
      ev.preventDefault()
      ev.stopPropagation()
      activeIndex.value = (activeIndex.value - 1 + suggestions.value.length) % suggestions.value.length
      void nextTick(scrollActiveIntoView)
      return
    }
    if (ev.key === 'Enter' || ev.key === 'Tab') {
      ev.preventDefault()
      ev.stopPropagation()
      pickSuggestion(activeIndex.value)
      return
    }
    if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopPropagation()
      closeSuggest()
      return
    }
  }

  if ((ev.ctrlKey || ev.metaKey) && ev.key === ' ') {
    ev.preventDefault()
    refreshSuggestions(localText)
    return
  }

  emit('keydown', ev)
}

function pickSuggestion(index: number): void {
  const item = suggestions.value[index]
  if (!item || props.readonly || props.disabled) return

  const el = textareaRef.value
  const hasDomFocus = el && document.activeElement === el
  const caret = hasDomFocus ? (el.selectionStart ?? lastCaret) : lastCaret
  const selEnd = hasDomFocus ? (el.selectionEnd ?? lastSelEnd) : lastSelEnd
  const res = insertSuggestion(localText, caret, item, selEnd)
  localText = res.text
  emit('update:modelValue', res.text)
  closeSuggest()

  void nextTick(() => {
    const target = textareaRef.value
    if (!target) return
    target.focus()
    target.setSelectionRange(res.caret, res.caret)
    if (res.reopenSuggest) {
      refreshSuggestions(res.text)
    }
  })
}

function hideHover(): void {
  if (hoverTimer) {
    clearTimeout(hoverTimer)
    hoverTimer = null
  }
  hoverPreview.value = null
}

function handleMouseMove(ev: MouseEvent): void {
  if (suggestions.value.length > 0 || !localText.includes('${')) {
    hideHover()
    return
  }
  if (hoverTimer) clearTimeout(hoverTimer)
  const clientX = ev.clientX
  const clientY = ev.clientY
  hoverTimer = setTimeout(() => {
    hoverTimer = null
    const open = localText.indexOf('${')
    const close = open >= 0 ? localText.indexOf('}', open + 2) : -1
    if (open < 0 || close < 0) {
      hoverPreview.value = null
      return
    }
    const pv = resolveVarPreview(localText.slice(open + 2, close), suggestContext.value)
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1024
    const vh = typeof window !== 'undefined' ? window.innerHeight : 768
    hoverPos.value = {
      left: Math.max(8, Math.min(clientX + 12, vw - 350)),
      top: Math.max(8, Math.min(clientY + 14, vh - 110)),
    }
    hoverPreview.value = pv
  }, 250)
}

function hoverSourceText(pv: ResolvedVarPreview): string {
  switch (pv.kind) {
    case 'env':
      return pv.sourceLabel ? t('varSuggest.envSource', { name: pv.sourceLabel }) : t('varSuggest.badgeEnv')
    case 'global':
      return pv.detail || t('varSuggest.globalSource')
    case 'interface':
      return pv.detail || t('varSuggest.interfaceSource')
    case 'context':
      return t('varSuggest.badgeContext')
    case 'faker':
      return pv.detail || t('varSuggest.badgeFaker')
    case 'function':
      return pv.detail || t('varSuggest.badgeFunction')
    case 'unknown':
      return t('varSuggest.undefinedVar')
  }
}

function onViewportChange(): void {
  hideHover()
  if (suggestions.value.length > 0) {
    updateSuggestPos()
  }
}

onMounted(() => {
  if (typeof window !== 'undefined') {
    window.addEventListener('scroll', onViewportChange, true)
    window.addEventListener('resize', onViewportChange)
  }
})

onBeforeUnmount(() => {
  if (blurTimer) clearTimeout(blurTimer)
  hideHover()
  if (typeof window !== 'undefined') {
    window.removeEventListener('scroll', onViewportChange, true)
    window.removeEventListener('resize', onViewportChange)
  }
})

defineExpose({
  focus: () => textareaRef.value?.focus(),
})
</script>

<template>
  <div class="sm-var-textarea-wrap" @mousemove="handleMouseMove" @mouseleave="hideHover">
    <textarea
      :id="id"
      ref="textareaRef"
      :rows="rows"
      :class="textareaClass"
      :value="modelValue"
      :placeholder="placeholder"
      :readonly="readonly"
      :disabled="disabled"
      :aria-label="ariaLabel"
      :data-testid="dataTestid"
      spellcheck="false"
      @input="handleInput"
      @focus="handleFocus"
      @blur="handleBlur"
      @click="handleClick"
      @keyup="handleKeyup"
      @keydown="handleKeydown"
    />

    <Teleport to="body">
      <div
        v-if="suggestions.length > 0"
        ref="suggestEl"
        class="sm-var-suggest"
        role="listbox"
        :style="{
          left: `${suggestPos.left}px`,
          top: `${suggestPos.top}px`,
          width: `${suggestPos.width}px`,
        }"
      >
        <div ref="listEl" class="sm-var-suggest-list sm-scroll">
          <button
            v-for="(item, idx) in suggestions"
            :key="item.id"
            type="button"
            role="option"
            :aria-selected="idx === activeIndex"
            class="sm-var-suggest-item"
            :class="{ 'is-active': idx === activeIndex }"
            @mouseenter="activeIndex = idx"
            @mousedown.prevent="pickSuggestion(idx)"
          >
            <span class="sm-var-suggest-main">
              <span class="sm-var-suggest-badge" :class="`is-${item.kind}`">
                {{ badgeLabel(item.kind) }}
              </span>
              <span class="sm-var-suggest-label">{{ item.label }}</span>
              <Lock v-if="item.isSecret" :size="11" class="sm-var-suggest-lock" aria-hidden="true" />
            </span>
            <span v-if="item.isSecret" class="sm-var-suggest-detail">
              {{ t('varSuggest.secretMasked') }}
            </span>
            <span v-else-if="item.signature" class="sm-var-suggest-detail sm-mono">
              {{ item.signature }}
            </span>
            <span v-else-if="item.detail" class="sm-var-suggest-detail">
              {{ item.detail }}
            </span>
          </button>
        </div>
        <div class="sm-var-suggest-footer">
          <span>{{ t('varSuggest.kbdHint') }}</span>
        </div>
      </div>

      <div
        v-if="hoverPreview"
        class="sm-var-hover-card"
        :style="{ left: `${hoverPos.left}px`, top: `${hoverPos.top}px` }"
      >
        <div class="sm-var-hover-head">
          <span class="sm-var-hover-expr">${{ '{' }}{{ hoverPreview.expr }}{{ '}' }}</span>
        </div>
        <span class="sm-var-hover-meta">{{ hoverSourceText(hoverPreview) }}</span>
        <span v-if="hoverPreview.isSecret" class="sm-var-hover-value is-secret">
          <Lock :size="11" aria-hidden="true" />
          <span>{{ t('varSuggest.secretMasked') }}</span>
        </span>
        <span v-else-if="hoverPreview.value !== null && hoverPreview.value !== undefined" class="sm-var-hover-value">
          {{ hoverPreview.value }}
        </span>
      </div>
    </Teleport>
  </div>
</template>

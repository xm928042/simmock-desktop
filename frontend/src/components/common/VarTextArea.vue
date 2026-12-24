<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Lock } from 'lucide-vue-next'
import { useTemplateVarContext } from '../../composables/useTemplateVarContext.ts'
import VarSuggestPopup from './VarSuggestPopup.vue'
import { charOffsetAt, placeHoverCard, spanAtOffset } from '../../utils/varHover.ts'
import {
  autoCloseTemplateBrace,
  buildVarSuggestions,
  insertSuggestion,
  resolveVarPreview,
  typedTemplateFragment,
  type ResolvedVarPreview,
  type VarSuggestionItem,
  type VarSuggestMode,
  type VarSuggestScene,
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
    scene?: VarSuggestScene
    interfaceVars?: string[]
    apiKey?: string | null
    templateSuggest?: boolean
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
    scene: undefined,
    interfaceVars: () => [],
    apiKey: null,
    templateSuggest: true,
  },
)

const emit = defineEmits<{
  (event: 'update:modelValue', value: string): void
  (event: 'keydown', ev: KeyboardEvent): void
}>()

const { t } = useI18n()
const { suggestContext, ensureLoaded } = useTemplateVarContext({
  mode: () => props.mode,
  scene: () => props.scene,
  interfaceVars: () => props.interfaceVars,
  apiKey: () => props.apiKey,
})

const textareaRef = ref<HTMLTextAreaElement | null>(null)
const popupRef = ref<InstanceType<typeof VarSuggestPopup> | null>(null)
const suggestions = ref<VarSuggestionItem[]>([])
const activeIndex = ref(0)
const isFocused = ref(false)
const suggestPos = ref({ left: 0, top: 0, width: 320 })

let localText = props.modelValue ?? ''
let lastCaret = localText.length
let lastSelEnd = lastCaret
let blurTimer: ReturnType<typeof setTimeout> | null = null
let hoverTimer: ReturnType<typeof setTimeout> | null = null
let isComposing = false
let isPopupScrollbarDragging = false

function clearBlurTimer(): void {
  if (blurTimer) {
    clearTimeout(blurTimer)
    blurTimer = null
  }
}

function handlePopupScrollbarMouseUp(): void {
  isPopupScrollbarDragging = false
  void nextTick(() => {
    const target = textareaRef.value
    if (!target || props.readonly || props.disabled) return
    target.focus({ preventScroll: true })
    const maxLen = target.value.length
    const start = Math.max(0, Math.min(lastCaret, maxLen))
    const end = Math.max(start, Math.min(lastSelEnd, maxLen))
    target.setSelectionRange(start, end)
  })
}

function cleanupScrollbarDrag(): void {
  isPopupScrollbarDragging = false
  if (typeof window !== 'undefined') {
    window.removeEventListener('mouseup', handlePopupScrollbarMouseUp)
  }
}

function handlePopupScrollbarMousedown(): void {
  isPopupScrollbarDragging = true
  clearBlurTimer()
  if (typeof window !== 'undefined') {
    window.removeEventListener('mouseup', handlePopupScrollbarMouseUp)
    window.addEventListener('mouseup', handlePopupScrollbarMouseUp, { once: true })
  }
}

function handleCompositionStart(): void {
  isComposing = true
}

function handleCompositionEnd(ev: Event): void {
  isComposing = false
  const el = ev.target as HTMLTextAreaElement
  localText = el.value
  refreshSuggestions(localText)
}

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

function updateSuggestPos(): void {
  const el = textareaRef.value
  if (!el || typeof window === 'undefined') return
  const rect = el.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  const width = Math.max(280, Math.min(rect.width, vw - 16))
  const left = Math.max(8, Math.min(rect.left, vw - width - 8))
  const estHeight = Math.min(268, suggestions.value.length * 29 + 34)
  const h = popupRef.value?.getHeight() || estHeight
  let top = rect.bottom + 4
  if (top + h > vh - 8 && rect.top - h - 4 >= 8) {
    top = rect.top - h - 4
  }
  top = Math.max(8, Math.min(top, vh - h - 8))
  suggestPos.value = { left, top, width }
}

function closeSuggest(): void {
  suggestions.value = []
  activeIndex.value = 0
}

function refreshSuggestions(text = localText): void {
  if (props.readonly || props.disabled || !props.templateSuggest) {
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
  const composing = isComposing || Boolean((ev as InputEvent).isComposing)
  const closed =
    !composing && props.templateSuggest ? autoCloseTemplateBrace(localText, raw, caret) : null
  if (closed) {
    const hadFocus = document.activeElement === el
    localText = closed.text
    lastCaret = closed.caret
    lastSelEnd = closed.caret
    el.value = closed.text
    el.setSelectionRange(closed.caret, closed.caret)
    hideHover()
    emit('update:modelValue', localText)
    refreshSuggestions(localText)
    void nextTick(() => {
      const target = textareaRef.value
      if (!target) return
      if (hadFocus && document.activeElement !== target) {
        target.focus({ preventScroll: true })
      }
      if (
        document.activeElement === target &&
        target.value === closed.text &&
        (target.selectionStart !== closed.caret || target.selectionEnd !== closed.caret)
      ) {
        target.setSelectionRange(closed.caret, closed.caret)
        refreshSuggestions(closed.text)
      }
    })
    return
  }
  localText = raw
  hideHover()
  emit('update:modelValue', localText)
  refreshSuggestions(localText)
}

function handleInsertVarTrigger(): void {
  if (props.readonly || props.disabled || !props.templateSuggest) return
  clearBlurTimer()
  const el = textareaRef.value
  const hasDomFocus = el && document.activeElement === el
  const caret = hasDomFocus ? (el.selectionStart ?? localText.length) : localText.length
  const selEnd = hasDomFocus ? (el.selectionEnd ?? caret) : caret
  if (typedTemplateFragment(localText.slice(0, caret)) !== null) {
    if (el) el.focus({ preventScroll: true })
    refreshSuggestions(localText)
    return
  }
  const nextText = `${localText.slice(0, caret)}\${}${localText.slice(selEnd)}`
  const nextCaret = caret + 2
  localText = nextText
  lastCaret = nextCaret
  lastSelEnd = nextCaret
  hideHover()
  emit('update:modelValue', nextText)
  void nextTick(() => {
    const target = textareaRef.value
    if (!target) return
    target.focus({ preventScroll: true })
    target.setSelectionRange(nextCaret, nextCaret)
    refreshSuggestions(nextText)
  })
}

function handleFocus(): void {
  clearBlurTimer()
  isFocused.value = true
}

function handleBlur(): void {
  if (isPopupScrollbarDragging) return
  isFocused.value = false
  hideHover()
  clearBlurTimer()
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
  if (isComposing || ev.isComposing || ev.keyCode === 229) return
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
  if (isComposing || ev.isComposing || ev.keyCode === 229) return
  if (props.readonly || props.disabled) {
    emit('keydown', ev)
    return
  }

  if (suggestions.value.length > 0) {
    if (ev.key === 'ArrowDown') {
      ev.preventDefault()
      ev.stopPropagation()
      activeIndex.value = (activeIndex.value + 1) % suggestions.value.length
      void nextTick(() => popupRef.value?.scrollActiveIntoView())
      return
    }
    if (ev.key === 'ArrowUp') {
      ev.preventDefault()
      ev.stopPropagation()
      activeIndex.value = (activeIndex.value - 1 + suggestions.value.length) % suggestions.value.length
      void nextTick(() => popupRef.value?.scrollActiveIntoView())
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
  clearBlurTimer()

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
    target.focus({ preventScroll: true })
    target.setSelectionRange(res.caret, res.selectEnd ?? res.caret)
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
    const el = textareaRef.value
    if (!el) {
      hoverPreview.value = null
      return
    }
    const offset = charOffsetAt(el, { clientX, clientY })
    if (offset === null) {
      hoverPreview.value = null
      return
    }
    const span = spanAtOffset(localText, offset)
    if (!span || !span.closed) {
      hoverPreview.value = null
      return
    }
    const pv = resolveVarPreview(span.inner, suggestContext.value)
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1024
    const vh = typeof window !== 'undefined' ? window.innerHeight : 768
    hoverPos.value = placeHoverCard(clientX, clientY, vw, vh)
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
  clearBlurTimer()
  cleanupScrollbarDrag()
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
  <div
    class="sm-var-textarea-wrap"
    :class="{ 'has-var-trigger': templateSuggest && !readonly && !disabled }"
    @mousemove="handleMouseMove"
    @mouseleave="hideHover"
  >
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
      @compositionstart="handleCompositionStart"
      @compositionend="handleCompositionEnd"
    />
    <button
      v-if="templateSuggest && !readonly && !disabled"
      type="button"
      class="sm-var-trigger-btn sm-var-textarea-trigger sm-mono"
      :title="t('varSuggest.insertVarTrigger')"
      :aria-label="t('varSuggest.insertVarTrigger')"
      tabindex="-1"
      @mousedown.prevent="handleInsertVarTrigger"
      @click.stop.prevent
    >{x}</button>

    <VarSuggestPopup
      ref="popupRef"
      :items="suggestions"
      :active-index="activeIndex"
      :pos="suggestPos"
      @update:active-index="activeIndex = $event"
      @pick="pickSuggestion"
      @scrollbar-mousedown="handlePopupScrollbarMousedown"
    />

    <Teleport to="body">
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

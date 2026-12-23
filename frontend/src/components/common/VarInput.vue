<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Lock } from 'lucide-vue-next'
import { useTemplateVarContext } from '../../composables/useTemplateVarContext.ts'
import {
  autoCloseTemplateBrace,
  buildVarSuggestions,
  findVarSpanAtOffset,
  insertSuggestion,
  resolveStaticSuggestions,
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
    type?: string
    placeholder?: string
    readonly?: boolean
    disabled?: boolean
    inputClass?: string
    ariaLabel?: string
    dataTestid?: string
    mode?: VarSuggestMode
    interfaceVars?: string[]
    apiKey?: string | null
    staticSuggestions?: string[]
    openStaticOnFocus?: boolean
    templateSuggest?: boolean
  }>(),
  {
    id: undefined,
    type: 'text',
    placeholder: '',
    readonly: false,
    disabled: false,
    inputClass: 'sm-input sm-mono',
    ariaLabel: undefined,
    dataTestid: undefined,
    mode: 'request',
    interfaceVars: () => [],
    apiKey: null,
    staticSuggestions: () => [],
    openStaticOnFocus: false,
    templateSuggest: true,
  },
)

const emit = defineEmits<{
  (event: 'update:modelValue', value: string): void
  (event: 'enter', ev: KeyboardEvent): void
  (event: 'focus', ev: FocusEvent): void
  (event: 'blur', ev: FocusEvent): void
}>()

const { t } = useI18n()
const { suggestContext, ensureLoaded } = useTemplateVarContext({
  mode: () => props.mode,
  interfaceVars: () => props.interfaceVars,
  apiKey: () => props.apiKey,
})

const inputRef = ref<HTMLInputElement | null>(null)
const suggestEl = ref<HTMLElement | null>(null)
const listEl = ref<HTMLElement | null>(null)
const suggestions = ref<VarSuggestionItem[]>([])
const activeIndex = ref(0)
const isFocused = ref(false)
const suggestPos = ref({ left: 0, top: 0, width: 280 })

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
  const el = inputRef.value
  if (!el || typeof window === 'undefined') return
  const rect = el.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  const width = Math.max(280, Math.min(Math.max(rect.width, 320), vw - 16))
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

function refreshSuggestions(text = localText, allowStaticOnFocus = false): void {
  if (props.readonly || props.disabled) {
    closeSuggest()
    return
  }
  const el = inputRef.value
  const caret = el?.selectionStart ?? text.length
  const selEnd = el?.selectionEnd ?? caret
  lastCaret = caret
  lastSelEnd = selEnd
  const beforeCaret = text.slice(0, caret)
  const fragment = props.templateSuggest ? typedTemplateFragment(beforeCaret) : null
  if (fragment !== null) {
    hideHover()
    void ensureLoaded()
    const items = buildVarSuggestions(fragment, suggestContext.value)
    suggestions.value = items
    activeIndex.value = 0
    if (items.length > 0) {
      void nextTick(updateSuggestPos)
    }
    return
  }

  if (
    (allowStaticOnFocus || isFocused.value) &&
    props.staticSuggestions.length > 0 &&
    (!props.templateSuggest || !text.includes('${'))
  ) {
    hideHover()
    const items = resolveStaticSuggestions(text, props.staticSuggestions)
    suggestions.value = items
    activeIndex.value = 0
    if (items.length > 0) {
      void nextTick(updateSuggestPos)
    }
    return
  }

  closeSuggest()
}

function handleInput(ev: Event): void {
  const el = ev.target as HTMLInputElement
  const raw = el.value
  const caret = el.selectionStart ?? raw.length
  const closed =
    props.templateSuggest ? autoCloseTemplateBrace(localText, raw, caret) : null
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

function handleInsertVarTrigger(): void {
  if (props.readonly || props.disabled || !props.templateSuggest) return
  const el = inputRef.value
  const hasDomFocus = el && document.activeElement === el
  const caret = hasDomFocus ? (el.selectionStart ?? localText.length) : localText.length
  const selEnd = hasDomFocus ? (el.selectionEnd ?? caret) : caret
  if (typedTemplateFragment(localText.slice(0, caret)) !== null) {
    if (el) el.focus()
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
    const target = inputRef.value
    if (!target) return
    target.focus()
    target.setSelectionRange(nextCaret, nextCaret)
    refreshSuggestions(nextText)
  })
}

function handleFocus(ev: FocusEvent): void {
  if (blurTimer) {
    clearTimeout(blurTimer)
    blurTimer = null
  }
  isFocused.value = true
  emit('focus', ev)
  const el = inputRef.value
  const caret = el?.selectionStart ?? localText.length
  if (props.templateSuggest && typedTemplateFragment(localText.slice(0, caret)) !== null) {
    refreshSuggestions(localText)
  } else if (props.openStaticOnFocus && props.staticSuggestions.length > 0) {
    refreshSuggestions(localText, true)
  }
}

function handleBlur(ev: FocusEvent): void {
  isFocused.value = false
  hideHover()
  if (blurTimer) clearTimeout(blurTimer)
  blurTimer = setTimeout(() => {
    closeSuggest()
    blurTimer = null
  }, 120)
  emit('blur', ev)
}

function handleClick(): void {
  if (props.readonly || props.disabled) return
  const el = inputRef.value
  const caret = el?.selectionStart ?? localText.length
  if (props.templateSuggest && typedTemplateFragment(localText.slice(0, caret)) !== null) {
    refreshSuggestions(localText)
  } else if (props.openStaticOnFocus && props.staticSuggestions.length > 0) {
    refreshSuggestions(localText, true)
  } else {
    closeSuggest()
  }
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
  if (props.readonly || props.disabled) return

  if (ev.key === 'Escape' && suggestions.value.length > 0) {
    ev.preventDefault()
    ev.stopPropagation()
    closeSuggest()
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
  }

  if ((ev.ctrlKey || ev.metaKey) && ev.key === ' ') {
    ev.preventDefault()
    refreshSuggestions(localText, true)
    return
  }

  if (ev.key === 'Enter') {
    emit('enter', ev)
  }
}

function pickSuggestion(index: number): void {
  const item = suggestions.value[index]
  if (!item || props.readonly || props.disabled) return

  if (item.isPreset) {
    localText = item.insertText
    closeSuggest()
    emit('update:modelValue', localText)
    void nextTick(() => {
      const el = inputRef.value
      if (!el) return
      el.focus()
      el.setSelectionRange(localText.length, localText.length)
    })
    return
  }

  const el = inputRef.value
  const hasDomFocus = el && document.activeElement === el
  const caret = hasDomFocus ? (el.selectionStart ?? lastCaret) : lastCaret
  const selEnd = hasDomFocus ? (el.selectionEnd ?? lastSelEnd) : lastSelEnd
  const res = insertSuggestion(localText, caret, item, selEnd)
  localText = res.text
  emit('update:modelValue', res.text)
  closeSuggest()

  void nextTick(() => {
    const target = inputRef.value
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
    const span = findVarSpanAtOffset(localText, Math.floor(localText.length / 2))
    const firstClosed =
      span && span.closed
        ? span
        : (() => {
            const open = localText.indexOf('${')
            const close = open >= 0 ? localText.indexOf('}', open + 2) : -1
            if (open < 0 || close < 0) return null
            return { inner: localText.slice(open + 2, close), closed: true }
          })()
    if (!firstClosed || !firstClosed.closed) {
      hoverPreview.value = null
      return
    }
    const pv = resolveVarPreview(firstClosed.inner, suggestContext.value)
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
  focus: () => inputRef.value?.focus(),
})
</script>

<template>
  <div
    class="sm-var-input-wrap"
    :class="{ 'has-var-trigger': templateSuggest && !readonly && !disabled }"
    @mousemove="handleMouseMove"
    @mouseleave="hideHover"
  >
    <input
      :id="id"
      ref="inputRef"
      :type="type"
      :class="inputClass"
      :value="modelValue"
      :placeholder="placeholder"
      :readonly="readonly"
      :disabled="disabled"
      :aria-label="ariaLabel"
      :data-testid="dataTestid"
      autocomplete="off"
      spellcheck="false"
      @input="handleInput"
      @focus="handleFocus"
      @blur="handleBlur"
      @click="handleClick"
      @keyup="handleKeyup"
      @keydown="handleKeydown"
    />
    <button
      v-if="templateSuggest && !readonly && !disabled"
      type="button"
      class="sm-var-trigger-btn sm-mono"
      :title="t('varSuggest.insertVarTrigger')"
      :aria-label="t('varSuggest.insertVarTrigger')"
      tabindex="-1"
      @mousedown.prevent="handleInsertVarTrigger"
    >{x}</button>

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

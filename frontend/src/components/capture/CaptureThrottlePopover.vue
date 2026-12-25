<script lang="ts">
let throttlePopoverInstanceSeq = 0
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, ChevronDown, Gauge, RotateCcw } from 'lucide-vue-next'
import type { ThrottleProfile } from '../../types/host.ts'
import {
  CAPTURE_THROTTLE_PRESET_SPECS,
  THROTTLE_MAX_KBPS,
  THROTTLE_MAX_LATENCY_MS,
  computeFacetPopoverPosition,
  formatCustomThrottleCompactSummary,
  formatCustomThrottleSummary,
  parseCustomThrottleDraft,
  type CustomThrottleValidationError,
  type CustomThrottleValues,
} from '../../utils/captureHelpers.ts'

const props = withDefaults(
  defineProps<{
    open: boolean
    profile: ThrottleProfile
    latencyMs: number
    downloadKbps: number
    uploadKbps: number
    disabled?: boolean
  }>(),
  {
    disabled: false,
  },
)

const emit = defineEmits<{
  (event: 'update:open', value: boolean): void
  (event: 'open-request'): void
  (event: 'select-preset', profile: Exclude<ThrottleProfile, 'custom'>): void
  (event: 'apply-custom', values: CustomThrottleValues): void
}>()

const { t } = useI18n()

const uid = `capture-throttle-${++throttlePopoverInstanceSeq}`
const popoverId = `${uid}-popover`

const triggerRef = ref<HTMLButtonElement | null>(null)
const popoverRef = ref<HTMLElement | null>(null)
const latencyInputRef = ref<HTMLInputElement | null>(null)

const customExpanded = ref(false)
const draftLatency = ref('0')
const draftDown = ref('0')
const draftUp = ref('0')
const validationError = ref<CustomThrottleValidationError | null>(null)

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

const customSummary = computed<string>(() =>
  formatCustomThrottleSummary({
    latencyMs: props.latencyMs,
    downloadKbps: props.downloadKbps,
    uploadKbps: props.uploadKbps,
  }),
)

const customCompactSummary = computed<string>(() =>
  formatCustomThrottleCompactSummary({
    latencyMs: props.latencyMs,
    downloadKbps: props.downloadKbps,
    uploadKbps: props.uploadKbps,
  }),
)

const presetOptions = computed<
  Array<{ key: Exclude<ThrottleProfile, 'custom'>; label: string; spec: string }>
>(() => [
  { key: 'off', label: t('capture.toolbar.throttleOff'), spec: '' },
  {
    key: 'fast4g',
    label: t('capture.toolbar.throttleFast4g'),
    spec: formatCustomThrottleSummary(CAPTURE_THROTTLE_PRESET_SPECS.fast4g),
  },
  {
    key: 'regular3g',
    label: t('capture.toolbar.throttleRegular3g'),
    spec: formatCustomThrottleSummary(CAPTURE_THROTTLE_PRESET_SPECS.regular3g),
  },
  {
    key: 'slow3g',
    label: t('capture.toolbar.throttleSlow3g'),
    spec: formatCustomThrottleSummary(CAPTURE_THROTTLE_PRESET_SPECS.slow3g),
  },
  {
    key: 'high_latency',
    label: t('capture.toolbar.throttleHighLatency'),
    spec: formatCustomThrottleSummary(CAPTURE_THROTTLE_PRESET_SPECS.high_latency),
  },
])

const triggerLabel = computed<string>(() => {
  switch (props.profile) {
    case 'fast4g':
      return t('capture.toolbar.throttleFast4g')
    case 'regular3g':
      return t('capture.toolbar.throttleRegular3g')
    case 'slow3g':
      return t('capture.toolbar.throttleSlow3g')
    case 'high_latency':
      return t('capture.toolbar.throttleHighLatency')
    case 'custom':
      return customCompactSummary.value
        ? `${t('capture.toolbar.throttleCustomShort')} · ${customCompactSummary.value}`
        : t('capture.toolbar.throttleCustom')
    default:
      return t('capture.toolbar.throttleOff')
  }
})

const triggerTitle = computed<string>(() => {
  if (props.profile === 'custom' && customSummary.value) {
    return `${t('capture.toolbar.throttleCustom')} (${customSummary.value})`
  }
  return t('capture.toolbar.throttleTip')
})

const validationMessage = computed<string>(() => {
  if (validationError.value === 'invalid_latency') {
    return t('capture.toolbar.throttleInvalidLatency', { max: THROTTLE_MAX_LATENCY_MS })
  }
  if (validationError.value === 'invalid_download') {
    return t('capture.toolbar.throttleInvalidDownload', { max: THROTTLE_MAX_KBPS })
  }
  if (validationError.value === 'invalid_upload') {
    return t('capture.toolbar.throttleInvalidUpload', { max: THROTTLE_MAX_KBPS })
  }
  return ''
})

function syncDraftFromProps(): void {
  draftLatency.value = String(Math.max(0, Math.round(props.latencyMs || 0)))
  draftDown.value = String(Math.max(0, Math.round(props.downloadKbps || 0)))
  draftUp.value = String(Math.max(0, Math.round(props.uploadKbps || 0)))
  validationError.value = null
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
    width: popRect?.width && popRect.width > 0 ? popRect.width : 304,
    height: popRect?.height && popRect.height > 0 ? popRect.height : customExpanded.value ? 390 : 230,
  }
  popoverPos.value = computeFacetPopoverPosition(
    { left: rect.left, top: rect.top, bottom: rect.bottom, width: rect.width },
    { width: vw, height: vh },
    popoverSize,
    { align: 'center' },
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
  if (props.disabled) return
  if (props.open) {
    closePopover(false)
    return
  }
  emit('open-request')
  emit('update:open', true)
}

function handleSelectPreset(key: Exclude<ThrottleProfile, 'custom'>): void {
  closePopover(true)
  emit('select-preset', key)
}

function handleSelectCustom(): void {
  if (!customExpanded.value) {
    syncDraftFromProps()
    customExpanded.value = true
  }
  void nextTick(() => {
    updatePosition()
    latencyInputRef.value?.focus()
    latencyInputRef.value?.select()
  })
}

function handleResetDraft(): void {
  draftLatency.value = '0'
  draftDown.value = '0'
  draftUp.value = '0'
  validationError.value = null
  latencyInputRef.value?.focus()
}

function handleApplyCustom(): void {
  const parsed = parseCustomThrottleDraft({
    latencyMs: draftLatency.value,
    downloadKbps: draftDown.value,
    uploadKbps: draftUp.value,
  })
  if (!parsed.ok) {
    validationError.value = parsed.error
    return
  }
  validationError.value = null
  closePopover(true)
  emit('apply-custom', parsed.value)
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

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      syncDraftFromProps()
      customExpanded.value = props.profile === 'custom'
      updatePosition()
      attachListeners()
      void nextTick(() => {
        updatePosition()
        if (customExpanded.value) {
          latencyInputRef.value?.focus()
        }
      })
    } else {
      detachListeners()
    }
  },
)

watch(
  () => props.disabled,
  (disabled) => {
    if (disabled && props.open) {
      closePopover(false)
    }
  },
)

onBeforeUnmount(() => {
  detachListeners()
})
</script>

<template>
  <button
    ref="triggerRef"
    type="button"
    class="throttle-trigger"
    :class="{
      'is-open': open,
      'is-active': profile !== 'off',
    }"
    :disabled="disabled"
    aria-haspopup="dialog"
    :aria-expanded="open"
    :aria-controls="popoverId"
    :aria-label="t('capture.toolbar.throttleLabel')"
    :title="triggerTitle"
    data-testid="capture-throttle-trigger"
    @click.stop="toggleOpen"
  >
    <Gauge :size="12" class="throttle-trigger-icon" aria-hidden="true" />
    <span class="throttle-trigger-label sm-tabular">{{ triggerLabel }}</span>
    <ChevronDown :size="11" class="throttle-trigger-chevron" aria-hidden="true" />
  </button>

  <Teleport to="body">
    <Transition name="sm-popover">
      <div
        v-if="open"
        :id="popoverId"
        ref="popoverRef"
        role="dialog"
        :aria-label="t('capture.toolbar.throttlePanelLabel')"
        class="throttle-popover"
        data-testid="capture-throttle-popover"
        data-tauri-drag-region="false"
        :style="{
          left: `${popoverPos.left}px`,
          top: `${popoverPos.top}px`,
          transformOrigin: popoverPos.placement === 'top' ? 'bottom center' : 'top center',
        }"
        @click.stop
      >
        <div class="throttle-preset-list" role="group" :aria-label="t('capture.toolbar.throttleLabel')">
          <button
            v-for="opt in presetOptions"
            :key="opt.key"
            type="button"
            class="throttle-option"
            :class="{ 'is-selected': profile === opt.key }"
            :aria-pressed="profile === opt.key"
            :data-testid="`capture-throttle-opt-${opt.key}`"
            @click="handleSelectPreset(opt.key)"
          >
            <span class="throttle-option-main">
              <span class="throttle-option-check" aria-hidden="true">
                <Check v-if="profile === opt.key" :size="13" />
              </span>
              <span class="throttle-option-label">{{ opt.label }}</span>
            </span>
            <span class="throttle-option-tail">
              <span
                v-if="opt.spec"
                class="throttle-option-spec sm-mono sm-tabular"
                :title="opt.spec || undefined"
              >
                {{ opt.spec }}
              </span>
            </span>
          </button>

          <div class="throttle-divider" role="separator" aria-hidden="true" />

          <button
            type="button"
            class="throttle-option"
            :class="{
              'is-selected': profile === 'custom',
              'is-expanded': customExpanded,
            }"
            :aria-expanded="customExpanded"
            data-testid="capture-throttle-opt-custom"
            @click="handleSelectCustom"
          >
            <span class="throttle-option-main">
              <span class="throttle-option-check" aria-hidden="true">
                <Check v-if="profile === 'custom'" :size="13" />
              </span>
              <span class="throttle-option-label">{{ t('capture.toolbar.throttleCustom') }}</span>
            </span>
            <span class="throttle-option-tail">
              <span
                class="throttle-option-spec sm-mono sm-tabular"
                :title="customSummary || undefined"
              >
                {{ customSummary || t('capture.toolbar.throttleCustomConfigure') }}
              </span>
            </span>
          </button>
        </div>

        <form
          v-if="customExpanded"
          class="throttle-custom-form"
          data-testid="capture-throttle-custom-form"
          @submit.prevent="handleApplyCustom"
        >
          <div class="throttle-custom-head">
            <span class="throttle-custom-title">{{ t('capture.toolbar.throttleCustomTitle') }}</span>
            <button
              type="button"
              class="throttle-reset-btn"
              @click="handleResetDraft"
            >
              <RotateCcw :size="11" aria-hidden="true" />
              <span>{{ t('capture.toolbar.throttleCustomReset') }}</span>
            </button>
          </div>

          <label class="throttle-field">
            <span class="throttle-field-label">{{ t('capture.toolbar.throttleLatencyShort') }}</span>
            <span class="throttle-field-input-wrap">
              <input
                ref="latencyInputRef"
                v-model="draftLatency"
                type="number"
                inputmode="numeric"
                min="0"
                :max="THROTTLE_MAX_LATENCY_MS"
                step="1"
                class="sm-input sm-mono sm-tabular throttle-input"
                data-testid="capture-throttle-latency-input"
                @input="validationError = null"
              />
              <span class="throttle-unit sm-mono">ms</span>
            </span>
          </label>

          <label class="throttle-field">
            <span class="throttle-field-label">{{ t('capture.toolbar.throttleDownShort') }}</span>
            <span class="throttle-field-input-wrap">
              <input
                v-model="draftDown"
                type="number"
                inputmode="numeric"
                min="0"
                :max="THROTTLE_MAX_KBPS"
                step="1"
                class="sm-input sm-mono sm-tabular throttle-input"
                data-testid="capture-throttle-down-input"
                @input="validationError = null"
              />
              <span class="throttle-unit sm-mono">KB/s</span>
            </span>
          </label>

          <label class="throttle-field">
            <span class="throttle-field-label">{{ t('capture.toolbar.throttleUpShort') }}</span>
            <span class="throttle-field-input-wrap">
              <input
                v-model="draftUp"
                type="number"
                inputmode="numeric"
                min="0"
                :max="THROTTLE_MAX_KBPS"
                step="1"
                class="sm-input sm-mono sm-tabular throttle-input"
                data-testid="capture-throttle-up-input"
                @input="validationError = null"
              />
              <span class="throttle-unit sm-mono">KB/s</span>
            </span>
          </label>

          <p class="throttle-hint">{{ t('capture.toolbar.throttleCustomHint') }}</p>
          <p v-if="validationMessage" class="throttle-error" role="alert">
            {{ validationMessage }}
          </p>

          <div class="throttle-actions">
            <button
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--sm"
              @click="closePopover(true)"
            >
              {{ t('capture.toolbar.throttleCustomCancel') }}
            </button>
            <button
              type="submit"
              class="sm-btn sm-btn--primary sm-btn--sm"
              data-testid="capture-throttle-apply-btn"
            >
              {{ t('capture.toolbar.throttleCustomApply') }}
            </button>
          </div>
        </form>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.throttle-trigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  min-width: 0;
  max-width: 280px;
  padding: 0 8px;
  border-radius: var(--sm-radius-sm);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-surface);
  color: var(--sm-text-secondary);
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
  transition:
    background 150ms var(--sm-ease-out),
    border-color 150ms var(--sm-ease-out),
    color 150ms var(--sm-ease-out);
}

.throttle-trigger:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.throttle-trigger:hover:not(:disabled) {
  background: var(--sm-bg-subtle);
  border-color: var(--sm-border-strong);
  color: var(--sm-text-primary);
}

.throttle-trigger.is-open {
  border-color: var(--sm-border-focus);
  color: var(--sm-text-primary);
}

.throttle-trigger.is-active {
  border-color: var(--sm-border-strong);
  background: var(--sm-bg-subtle);
}

.throttle-trigger.is-active:hover:not(:disabled) {
  border-color: var(--sm-border-strong);
  background: var(--sm-bg-subtle);
  color: var(--sm-text-primary);
}

.throttle-trigger.is-active .throttle-trigger-icon {
  color: var(--sm-primary);
  opacity: 1;
}

.throttle-trigger-icon {
  flex-shrink: 0;
  opacity: 0.85;
}

.throttle-trigger-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.throttle-trigger-chevron {
  flex-shrink: 0;
  opacity: 0.7;
  transition: transform 150ms var(--sm-ease-out);
}

.throttle-trigger.is-open .throttle-trigger-chevron {
  transform: rotate(180deg);
}

.throttle-popover {
  position: fixed;
  z-index: var(--sm-z-popover);
  width: 304px;
  max-width: calc(100vw - 16px);
  display: flex;
  flex-direction: column;
  padding: 5px;
  border-radius: var(--sm-radius-lg);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-elevated);
  box-shadow: var(--sm-shadow-popover);
}

.throttle-preset-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.throttle-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-height: 28px;
  padding: 4px 8px;
  border: 0;
  border-radius: var(--sm-radius-sm);
  background: transparent;
  color: var(--sm-text-regular);
  font-size: 12px;
  line-height: 1.35;
  text-align: left;
  cursor: pointer;
}

.throttle-option:focus-visible {
  outline: 2px solid var(--sm-primary);
  outline-offset: -2px;
}

.throttle-option:hover,
.throttle-option.is-expanded {
  background: var(--sm-bg-subtle);
  color: var(--sm-text-primary);
}

.throttle-option.is-selected {
  background: var(--sm-wb-accent-soft);
  color: var(--sm-text-primary);
  font-weight: 600;
}

.throttle-option-main {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  min-width: 0;
}

.throttle-option-check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  color: var(--sm-primary);
}

.throttle-divider {
  height: 1px;
  margin: 3px 6px;
  background: var(--sm-border-subtle);
}

.throttle-option-label {
  flex-shrink: 0;
  white-space: nowrap;
}

.throttle-option-tail {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
}

.throttle-option-spec {
  display: block;
  max-width: 100%;
  font-size: 10.5px;
  color: var(--sm-text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.throttle-option.is-selected .throttle-option-spec {
  color: var(--sm-text-secondary);
  font-weight: 400;
}

.throttle-custom-form {
  display: flex;
  flex-direction: column;
  gap: 7px;
  margin-top: 6px;
  padding: 8px 6px 2px;
  border-top: 1px solid var(--sm-border-subtle);
}

.throttle-custom-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.throttle-custom-title {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--sm-text-primary);
}

.throttle-reset-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border: 0;
  border-radius: var(--sm-radius-sm);
  background: transparent;
  color: var(--sm-text-secondary);
  font-size: 11px;
  cursor: pointer;
}

.throttle-reset-btn:hover {
  background: var(--sm-bg-subtle);
  color: var(--sm-text-primary);
}

.throttle-field {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.throttle-field-label {
  font-size: 11.5px;
  color: var(--sm-text-secondary);
  white-space: nowrap;
}

.throttle-field-input-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.throttle-input {
  width: 112px;
  height: 26px;
  text-align: right;
}

.throttle-unit {
  width: 30px;
  font-size: 10.5px;
  color: var(--sm-text-muted);
}

.throttle-hint {
  margin: 0;
  font-size: 11px;
  line-height: 1.4;
  color: var(--sm-text-muted);
}

.throttle-error {
  margin: 0;
  font-size: 11px;
  color: var(--sm-danger);
}

.throttle-actions {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
  padding-top: 2px;
}
</style>

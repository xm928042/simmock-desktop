<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  AlertTriangle,
  Check,
  CornerUpRight,
  Gauge,
  Info,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-vue-next'
import type { ProtocolKind, RequestSettingsSpec } from '../../types/host.ts'
import { createDefaultSettingsSpec } from '../../utils/httpDebugHelpers.ts'
import {
  MAX_REDIRECTS_QUICK_PRESETS,
  MAX_RESPONSE_QUICK_PRESETS_MB,
  REQUEST_SETTINGS_LIMITS,
  TIMEOUT_QUICK_PRESETS_MS,
  clampMaxRedirects,
  clampMaxResponseMb,
  clampTimeoutMs,
  countCustomizedSettings,
  formatTimeoutDuration,
  getMaxResponseMb,
  normalizeRequestSettings,
} from '../../utils/requestSettingsHelpers.ts'

const props = defineProps<{
  modelValue: RequestSettingsSpec
  protocol?: ProtocolKind
}>()

const emit = defineEmits<{
  (event: 'update:modelValue', next: RequestSettingsSpec): void
}>()

const { t } = useI18n()

const feedbackMessage = ref('')
const clampedFieldHint = ref<{
  timeout: string
  maxResponse: string
  maxRedirects: string
}>({
  timeout: '',
  maxResponse: '',
  maxRedirects: '',
})

let feedbackTimer: ReturnType<typeof setTimeout> | null = null

const normalized = computed(() => normalizeRequestSettings(props.modelValue))
const maxResponseMb = computed(() => getMaxResponseMb(props.modelValue))
const customizedCount = computed(() => countCustomizedSettings(props.modelValue))
const isAtDefaults = computed(() => customizedCount.value === 0)
const showProtocolNote = computed(() => Boolean(props.protocol && props.protocol !== 'http'))
const timeoutHumanLabel = computed(() => formatTimeoutDuration(normalized.value.timeout_ms))

function showFeedback(message: string): void {
  feedbackMessage.value = message
  if (feedbackTimer) clearTimeout(feedbackTimer)
  feedbackTimer = setTimeout(() => {
    feedbackMessage.value = ''
    feedbackTimer = null
  }, 2400)
}

function clearClampHints(): void {
  clampedFieldHint.value = { timeout: '', maxResponse: '', maxRedirects: '' }
}

function update(patch: Partial<RequestSettingsSpec>): void {
  emit('update:modelValue', { ...props.modelValue, ...patch })
}

function handleTimeoutChange(event: Event): void {
  const input = event.target as HTMLInputElement
  const { value, clamped } = clampTimeoutMs(input.value)
  input.value = String(value)
  clampedFieldHint.value.timeout = clamped
    ? t('api.settingsClampedHint', {
        min: `${REQUEST_SETTINGS_LIMITS.timeoutMinMs} ms`,
        max: `${REQUEST_SETTINGS_LIMITS.timeoutMaxMs} ms`,
      })
    : ''
  update({ timeout_ms: value })
}

function selectTimeoutPreset(ms: number): void {
  clampedFieldHint.value.timeout = ''
  update({ timeout_ms: ms })
}

function handleMaxResponseMbChange(event: Event): void {
  const input = event.target as HTMLInputElement
  const { mb, bytes, clamped } = clampMaxResponseMb(input.value)
  input.value = String(mb)
  clampedFieldHint.value.maxResponse = clamped
    ? t('api.settingsClampedHint', {
        min: `${REQUEST_SETTINGS_LIMITS.maxResponseMinMb} MiB`,
        max: `${REQUEST_SETTINGS_LIMITS.maxResponseMaxMb} MiB`,
      })
    : ''
  update({ max_response_bytes: bytes })
}

function selectMaxResponsePreset(mb: number): void {
  clampedFieldHint.value.maxResponse = ''
  update({ max_response_bytes: mb * REQUEST_SETTINGS_LIMITS.bytesPerMiB })
}

function handleMaxRedirectsChange(event: Event): void {
  const input = event.target as HTMLInputElement
  const { value, clamped } = clampMaxRedirects(input.value)
  input.value = String(value)
  clampedFieldHint.value.maxRedirects = clamped
    ? t('api.settingsClampedHint', {
        min: String(REQUEST_SETTINGS_LIMITS.maxRedirectsMin),
        max: String(REQUEST_SETTINGS_LIMITS.maxRedirectsMax),
      })
    : ''
  update({ max_redirects: value })
}

function selectMaxRedirectsPreset(hops: number): void {
  if (!normalized.value.follow_redirects) return
  clampedFieldHint.value.maxRedirects = ''
  update({ max_redirects: hops })
}

function toggleBoolean(field: 'follow_redirects' | 'auto_decompress' | 'insecure_tls'): void {
  if (field === 'follow_redirects') {
    clampedFieldHint.value.maxRedirects = ''
  }
  update({ [field]: !normalized.value[field] })
}

function handleReset(): void {
  if (isAtDefaults.value) return
  clearClampHints()
  emit('update:modelValue', createDefaultSettingsSpec())
  showFeedback(t('api.settingsResetDone'))
}

onBeforeUnmount(() => {
  if (feedbackTimer) clearTimeout(feedbackTimer)
})
</script>

<template>
  <div class="req-settings">
    <!-- Top Header Strip -->
    <header class="settings-header">
      <div class="settings-header-main">
        <div class="settings-title-row">
          <SlidersHorizontal :size="15" class="settings-title-icon" aria-hidden="true" />
          <h3 class="settings-title">{{ t('api.settingsTitle') }}</h3>
          <span
            class="status-pill"
            :class="isAtDefaults ? 'status-pill--neutral' : 'status-pill--accent'"
          >
            {{
              isAtDefaults
                ? t('api.settingsBadgeDefault')
                : t('api.settingsBadgeCustomized', { count: customizedCount })
            }}
          </span>
          <span v-if="normalized.insecure_tls" class="status-pill status-pill--warn">
            <AlertTriangle :size="11" aria-hidden="true" />
            <span>{{ t('api.settingsBadgeTlsUnsafe') }}</span>
          </span>
        </div>
        <p class="settings-subtitle">{{ t('api.settingsSubtitle') }}</p>
      </div>

      <div class="settings-header-actions">
        <span v-if="feedbackMessage" class="settings-feedback" role="status" aria-live="polite">
          <Check :size="12" aria-hidden="true" />
          <span>{{ feedbackMessage }}</span>
        </span>
        <button
          type="button"
          class="sm-btn sm-btn--sm"
          :disabled="isAtDefaults"
          @click="handleReset"
        >
          <RotateCcw :size="12" aria-hidden="true" />
          <span>{{ t('api.settingsResetDefaults') }}</span>
        </button>
      </div>
    </header>

    <!-- Protocol Scope Note -->
    <div v-if="showProtocolNote" class="sm-alert sm-alert--info protocol-note" role="status">
      <Info :size="14" class="note-icon" aria-hidden="true" />
      <span>{{ t('api.settingsProtocolNote') }}</span>
    </div>

    <!-- Balanced Responsive Grid -->
    <div class="settings-layout">
      <!-- Card 1: Transport & Limits -->
      <section class="settings-card" aria-labelledby="sm-set-group-transport">
        <header class="card-head">
          <Gauge :size="14" class="card-head-icon" aria-hidden="true" />
          <h4 id="sm-set-group-transport" class="card-title">
            {{ t('api.settingsGroupTransport') }}
          </h4>
        </header>

        <div class="card-body">
          <!-- Timeout -->
          <div class="setting-row">
            <div class="setting-meta">
              <div class="setting-label-line">
                <label class="setting-label" for="sm-set-timeout">
                  {{ t('api.settingsTimeout') }}
                </label>
                <span class="value-chip sm-mono">{{ timeoutHumanLabel }}</span>
              </div>
              <p id="sm-set-timeout-desc" class="setting-desc">
                {{ t('api.settingsTimeoutDesc') }}
              </p>
              <p
                v-if="clampedFieldHint.timeout"
                id="sm-set-timeout-hint"
                class="setting-clamp-hint"
                role="status"
              >
                {{ clampedFieldHint.timeout }}
              </p>
            </div>

            <div class="setting-control">
              <div class="unit-input-wrap">
                <input
                  id="sm-set-timeout"
                  type="number"
                  :min="REQUEST_SETTINGS_LIMITS.timeoutMinMs"
                  :max="REQUEST_SETTINGS_LIMITS.timeoutMaxMs"
                  step="500"
                  class="unit-input sm-mono"
                  :value="normalized.timeout_ms"
                  :aria-describedby="
                    clampedFieldHint.timeout
                      ? 'sm-set-timeout-desc sm-set-timeout-hint'
                      : 'sm-set-timeout-desc'
                  "
                  @change="handleTimeoutChange"
                />
                <span class="unit-suffix sm-mono" aria-hidden="true">ms</span>
              </div>

              <div class="quick-chips" role="group" :aria-label="t('api.settingsTimeout')">
                <button
                  v-for="ms in TIMEOUT_QUICK_PRESETS_MS"
                  :key="ms"
                  type="button"
                  class="quick-chip sm-mono"
                  :class="{ 'is-active': normalized.timeout_ms === ms }"
                  :aria-pressed="normalized.timeout_ms === ms"
                  @click="selectTimeoutPreset(ms)"
                >
                  {{ formatTimeoutDuration(ms) }}
                </button>
              </div>
            </div>
          </div>

          <div class="row-divider" />

          <!-- Max Response Size -->
          <div class="setting-row">
            <div class="setting-meta">
              <div class="setting-label-line">
                <label class="setting-label" for="sm-set-max-mb">
                  {{ t('api.settingsMaxResponseMb') }}
                </label>
                <span class="value-chip sm-mono">{{ maxResponseMb }} MiB</span>
              </div>
              <p id="sm-set-max-mb-desc" class="setting-desc">
                {{ t('api.settingsMaxResponseDesc') }}
              </p>
              <p
                v-if="clampedFieldHint.maxResponse"
                id="sm-set-max-mb-hint"
                class="setting-clamp-hint"
                role="status"
              >
                {{ clampedFieldHint.maxResponse }}
              </p>
            </div>

            <div class="setting-control">
              <div class="unit-input-wrap">
                <input
                  id="sm-set-max-mb"
                  type="number"
                  :min="REQUEST_SETTINGS_LIMITS.maxResponseMinMb"
                  :max="REQUEST_SETTINGS_LIMITS.maxResponseMaxMb"
                  class="unit-input sm-mono"
                  :value="maxResponseMb"
                  :aria-describedby="
                    clampedFieldHint.maxResponse
                      ? 'sm-set-max-mb-desc sm-set-max-mb-hint'
                      : 'sm-set-max-mb-desc'
                  "
                  @change="handleMaxResponseMbChange"
                />
                <span class="unit-suffix sm-mono" aria-hidden="true">MiB</span>
              </div>

              <div class="quick-chips" role="group" :aria-label="t('api.settingsMaxResponseMb')">
                <button
                  v-for="mb in MAX_RESPONSE_QUICK_PRESETS_MB"
                  :key="mb"
                  type="button"
                  class="quick-chip sm-mono"
                  :class="{ 'is-active': maxResponseMb === mb }"
                  :aria-pressed="maxResponseMb === mb"
                  @click="selectMaxResponsePreset(mb)"
                >
                  {{ mb }} MiB
                </button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- Card 2: Redirects & Encoding -->
      <section class="settings-card" aria-labelledby="sm-set-group-redirects">
        <header class="card-head">
          <CornerUpRight :size="14" class="card-head-icon" aria-hidden="true" />
          <h4 id="sm-set-group-redirects" class="card-title">
            {{ t('api.settingsGroupRedirects') }}
          </h4>
        </header>

        <div class="card-body">
          <!-- Follow Redirects + Nested Max Redirects -->
          <div class="setting-stack">
            <div class="setting-row--switch">
              <div class="setting-meta">
                <span id="sm-set-follow-label" class="setting-label">
                  {{ t('api.settingsFollowRedirects') }}
                </span>
                <p id="sm-set-follow-desc" class="setting-desc">
                  {{ t('api.settingsFollowRedirectsDesc') }}
                </p>
              </div>
              <button
                type="button"
                role="switch"
                class="sm-switch"
                :class="{ 'is-checked': normalized.follow_redirects }"
                :aria-checked="normalized.follow_redirects"
                aria-labelledby="sm-set-follow-label"
                aria-describedby="sm-set-follow-desc"
                @click="toggleBoolean('follow_redirects')"
              >
                <span class="sm-switch-thumb" aria-hidden="true" />
              </button>
            </div>

            <!-- Nested Dependent Sub-Row -->
            <div
              class="nested-subrow"
              :class="{ 'is-disabled': !normalized.follow_redirects }"
            >
              <div class="setting-meta">
                <label class="setting-label setting-label--sub" for="sm-set-max-redir">
                  {{ t('api.settingsMaxRedirects') }}
                </label>
                <p id="sm-set-max-redir-desc" class="setting-desc">
                  {{
                    normalized.follow_redirects
                      ? t('api.settingsMaxRedirectsDesc')
                      : t('api.settingsMaxRedirectsDisabledHint')
                  }}
                </p>
                <p
                  v-if="clampedFieldHint.maxRedirects && normalized.follow_redirects"
                  id="sm-set-max-redir-hint"
                  class="setting-clamp-hint"
                  role="status"
                >
                  {{ clampedFieldHint.maxRedirects }}
                </p>
              </div>

              <div class="setting-control">
                <div
                  class="unit-input-wrap unit-input-wrap--compact"
                  :class="{ 'is-disabled': !normalized.follow_redirects }"
                >
                  <input
                    id="sm-set-max-redir"
                    type="number"
                    :min="REQUEST_SETTINGS_LIMITS.maxRedirectsMin"
                    :max="REQUEST_SETTINGS_LIMITS.maxRedirectsMax"
                    class="unit-input sm-mono"
                    :disabled="!normalized.follow_redirects"
                    :value="normalized.max_redirects"
                    :aria-describedby="
                      clampedFieldHint.maxRedirects && normalized.follow_redirects
                        ? 'sm-set-max-redir-desc sm-set-max-redir-hint'
                        : 'sm-set-max-redir-desc'
                    "
                    @change="handleMaxRedirectsChange"
                  />
                  <span class="unit-suffix" aria-hidden="true">{{ t('api.settingsUnitHops') }}</span>
                </div>

                <div class="quick-chips" role="group" :aria-label="t('api.settingsMaxRedirects')">
                  <button
                    v-for="hops in MAX_REDIRECTS_QUICK_PRESETS"
                    :key="hops"
                    type="button"
                    class="quick-chip sm-mono"
                    :disabled="!normalized.follow_redirects"
                    :class="{
                      'is-active':
                        normalized.follow_redirects && normalized.max_redirects === hops,
                    }"
                    :aria-pressed="
                      normalized.follow_redirects && normalized.max_redirects === hops
                    "
                    @click="selectMaxRedirectsPreset(hops)"
                  >
                    {{ hops }}
                  </button>
                </div>
              </div>
            </div>
          </div>

          <div class="row-divider" />

          <!-- Auto Decompress -->
          <div class="setting-row--switch">
            <div class="setting-meta">
              <span id="sm-set-decompress-label" class="setting-label">
                {{ t('api.settingsAutoDecompress') }}
              </span>
              <p id="sm-set-decompress-desc" class="setting-desc">
                {{ t('api.settingsAutoDecompressDesc') }}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              class="sm-switch"
              :class="{ 'is-checked': normalized.auto_decompress }"
              :aria-checked="normalized.auto_decompress"
              aria-labelledby="sm-set-decompress-label"
              aria-describedby="sm-set-decompress-desc"
              @click="toggleBoolean('auto_decompress')"
            >
              <span class="sm-switch-thumb" aria-hidden="true" />
            </button>
          </div>
        </div>
      </section>

      <!-- Card 3: Transport Security (Full-Span Bottom Row) -->
      <section
        class="settings-card settings-card--security"
        :class="{ 'settings-card--warn': normalized.insecure_tls }"
        aria-labelledby="sm-set-group-security"
      >
        <header class="card-head">
          <ShieldAlert
            v-if="normalized.insecure_tls"
            :size="14"
            class="card-head-icon card-head-icon--warn"
            aria-hidden="true"
          />
          <ShieldCheck v-else :size="14" class="card-head-icon" aria-hidden="true" />
          <h4 id="sm-set-group-security" class="card-title">
            {{ t('api.settingsGroupSecurity') }}
          </h4>
        </header>

        <div class="card-body">
          <div class="setting-row--switch">
            <div class="setting-meta">
              <div class="setting-label-line">
                <span
                  id="sm-set-tls-label"
                  class="setting-label"
                  :class="{ 'setting-label--warn': normalized.insecure_tls }"
                >
                  {{ t('api.settingsInsecureTls') }}
                </span>
                <span v-if="normalized.insecure_tls" class="status-pill status-pill--warn">
                  {{ t('api.settingsInsecureTlsBadge') }}
                </span>
              </div>
              <p id="sm-set-tls-desc" class="setting-desc">
                {{ t('api.settingsInsecureTlsDesc') }}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              class="sm-switch sm-switch--warn"
              :class="{ 'is-checked': normalized.insecure_tls }"
              :aria-checked="normalized.insecure_tls"
              aria-labelledby="sm-set-tls-label"
              aria-describedby="sm-set-tls-desc"
              @click="toggleBoolean('insecure_tls')"
            >
              <span class="sm-switch-thumb" aria-hidden="true" />
            </button>
          </div>

          <div
            v-if="normalized.insecure_tls"
            class="sm-alert sm-alert--warning security-callout"
            role="alert"
          >
            <AlertTriangle :size="14" class="note-icon" aria-hidden="true" />
            <span>{{ t('api.settingsInsecureTlsWarn') }}</span>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.req-settings {
  container-type: inline-size;
  container-name: sm-req-settings;
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: 100%;
  max-width: 1080px;
  padding-bottom: 12px;
}

/* Header Strip */
.settings-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--sm-wb-border-subtle);
}

.settings-header-main {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.settings-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.settings-title-icon {
  color: var(--sm-wb-accent);
  flex-shrink: 0;
}

.settings-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--sm-wb-text);
  line-height: 1.3;
}

.settings-subtitle {
  margin: 0;
  font-size: 12px;
  color: var(--sm-wb-text-secondary);
  line-height: 1.45;
}

.settings-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.settings-feedback {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  color: var(--sm-wb-success);
  white-space: nowrap;
}

.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 19px;
  padding: 0 7px;
  border-radius: var(--sm-wb-radius-pill);
  border: 1px solid var(--sm-wb-border);
  font-size: 11px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
}

.status-pill--neutral {
  color: var(--sm-wb-text-secondary);
  background: var(--sm-wb-panel-alt);
}

.status-pill--accent {
  color: var(--sm-wb-accent);
  background: var(--sm-wb-accent-soft);
  border-color: var(--sm-wb-accent-border);
}

.status-pill--warn {
  color: var(--sm-wb-warning);
  background: var(--sm-wb-warning-soft);
  border-color: var(--sm-wb-warning-border);
}

.protocol-note {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 11px;
  font-size: 12px;
}

.note-icon {
  flex-shrink: 0;
  margin-top: 2px;
}

/* Balanced Responsive Two-Column Card Grid */
.settings-layout {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  align-items: stretch;
}

.settings-card--security {
  grid-column: 1 / -1;
}

@container sm-req-settings (max-width: 820px) {
  .settings-layout {
    grid-template-columns: minmax(0, 1fr);
  }
}

/* Cards */
.settings-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-md);
  background: var(--sm-wb-panel);
  overflow: hidden;
  transition: border-color var(--sm-wb-ease);
}

.settings-card--warn {
  border-color: var(--sm-wb-warning-border);
}

.card-head {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 34px;
  padding: 0 13px;
  border-bottom: 1px solid var(--sm-wb-border-subtle);
  background: var(--sm-wb-panel-alt);
}

.card-head-icon {
  color: var(--sm-wb-text-secondary);
  flex-shrink: 0;
}

.card-head-icon--warn {
  color: var(--sm-wb-warning);
}

.card-title {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-wb-text-regular);
  letter-spacing: 0.01em;
}

.card-body {
  display: flex;
  flex-direction: column;
  gap: 13px;
  padding: 13px;
}

.row-divider {
  height: 1px;
  background: var(--sm-wb-border-subtle);
}

/* Setting Rows */
.setting-stack {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.setting-row {
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.setting-row--switch {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
}

.setting-meta {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.setting-label-line {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}

.setting-label {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--sm-wb-text);
  line-height: 1.35;
}

.setting-label--sub {
  font-size: 12px;
}

.setting-label--warn {
  color: var(--sm-wb-warning);
}

.value-chip {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 6px;
  border-radius: var(--sm-wb-radius-xs);
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text-secondary);
  font-size: 11px;
  line-height: 1;
}

.setting-desc {
  margin: 0;
  font-size: 11.5px;
  color: var(--sm-wb-text-secondary);
  line-height: 1.45;
}

.setting-clamp-hint {
  margin: 2px 0 0;
  font-size: 11px;
  color: var(--sm-wb-warning);
  line-height: 1.4;
}

/* Horizontal Control Bar: Unit Input + Quick Chips */
.setting-control {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}

.unit-input-wrap {
  display: flex;
  align-items: stretch;
  width: 148px;
  flex-shrink: 0;
  height: 30px;
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-sm);
  background: var(--sm-wb-input-bg);
  overflow: hidden;
  transition:
    border-color var(--sm-wb-ease),
    box-shadow var(--sm-wb-ease);
}

.unit-input-wrap--compact {
  width: 126px;
}

.unit-input-wrap:hover:not(.is-disabled) {
  border-color: var(--sm-wb-border-strong);
}

.unit-input-wrap:focus-within {
  border-color: var(--sm-wb-accent);
  box-shadow: 0 0 0 2px var(--sm-wb-accent-soft);
}

.unit-input-wrap.is-disabled {
  opacity: 0.52;
  background: var(--sm-wb-panel-alt);
}

.unit-input {
  flex: 1 1 auto;
  min-width: 0;
  border: none;
  background: transparent;
  color: var(--sm-wb-text);
  font-size: 12.5px;
  padding: 0 9px;
  appearance: textfield;
  -moz-appearance: textfield;
}

.unit-input:focus {
  outline: none;
}

.unit-input::-webkit-inner-spin-button,
.unit-input::-webkit-outer-spin-button {
  -webkit-appearance: none;
  margin: 0;
}

.unit-input:disabled {
  cursor: not-allowed;
}

.unit-suffix {
  display: inline-flex;
  align-items: center;
  padding: 0 8px;
  border-left: 1px solid var(--sm-wb-border-subtle);
  background: var(--sm-wb-panel-alt);
  color: var(--sm-wb-text-muted);
  font-size: 11px;
  white-space: nowrap;
  flex-shrink: 0;
}

.quick-chips {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-start;
  gap: 5px;
}

.quick-chip {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border-radius: var(--sm-wb-radius-xs);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  color: var(--sm-wb-text-secondary);
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition:
    background var(--sm-wb-ease),
    border-color var(--sm-wb-ease),
    color var(--sm-wb-ease);
}

.quick-chip:hover:not(:disabled) {
  background: var(--sm-wb-hover);
  border-color: var(--sm-wb-border-strong);
  color: var(--sm-wb-text);
}

.quick-chip.is-active {
  background: var(--sm-wb-accent-soft);
  border-color: var(--sm-wb-accent-border);
  color: var(--sm-wb-accent);
  font-weight: 600;
}

.quick-chip:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* Nested Dependent Sub-Row */
.nested-subrow {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-left: 4px;
  padding: 10px 11px 10px 13px;
  border-left: 2px solid var(--sm-wb-accent-border);
  border-radius: 0 var(--sm-wb-radius-sm) var(--sm-wb-radius-sm) 0;
  background: var(--sm-wb-panel-alt);
  transition:
    border-color var(--sm-wb-ease),
    opacity var(--sm-wb-ease);
}

.nested-subrow.is-disabled {
  border-left-color: var(--sm-wb-border);
  opacity: 0.72;
}

/* Accessible Toggle Switch */
.sm-switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  width: 34px;
  height: 19px;
  padding: 2px;
  border-radius: var(--sm-wb-radius-pill);
  border: 1px solid var(--sm-wb-border-strong);
  background: var(--sm-wb-panel-alt);
  cursor: pointer;
  margin-top: 1px;
  transition:
    background var(--sm-wb-ease),
    border-color var(--sm-wb-ease);
}

.sm-switch:hover {
  border-color: var(--sm-wb-accent);
}

.sm-switch.is-checked {
  background: var(--sm-wb-accent);
  border-color: var(--sm-wb-accent);
}

.sm-switch--warn.is-checked {
  background: var(--sm-wb-warning);
  border-color: var(--sm-wb-warning);
}

.sm-switch--warn:hover {
  border-color: var(--sm-wb-warning);
}

.sm-switch:focus-visible {
  outline: 2px solid var(--sm-wb-accent);
  outline-offset: 2px;
}

.sm-switch-thumb {
  width: 13px;
  height: 13px;
  border-radius: var(--sm-wb-radius-pill);
  background: var(--sm-wb-text-secondary);
  transform: translateX(0);
  transition:
    transform var(--sm-wb-ease),
    background var(--sm-wb-ease);
}

.sm-switch.is-checked .sm-switch-thumb {
  transform: translateX(15px);
  background: var(--sm-wb-on-accent);
}

.security-callout {
  padding: 8px 10px;
  font-size: 11.5px;
}
</style>

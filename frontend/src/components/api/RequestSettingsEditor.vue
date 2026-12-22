<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertTriangle, RotateCcw } from 'lucide-vue-next'
import type { RequestSettingsSpec } from '../../types/host.ts'
import { createDefaultSettingsSpec } from '../../utils/httpDebugHelpers.ts'

const props = defineProps<{
  modelValue: RequestSettingsSpec
}>()

const emit = defineEmits<{
  (event: 'update:modelValue', next: RequestSettingsSpec): void
}>()

const { t } = useI18n()

const maxResponseMb = computed(() =>
  Math.max(1, Math.round((props.modelValue.max_response_bytes ?? 16 * 1024 * 1024) / (1024 * 1024))),
)

function update(patch: Partial<RequestSettingsSpec>): void {
  emit('update:modelValue', { ...props.modelValue, ...patch })
}

function handleTimeoutChange(raw: string): void {
  const num = Number(raw)
  if (!Number.isFinite(num) || num <= 0) {
    update({ timeout_ms: 30000 })
    return
  }
  update({ timeout_ms: Math.min(300000, Math.max(100, Math.round(num))) })
}

function handleMaxRedirectsChange(raw: string): void {
  const num = Number(raw)
  if (!Number.isFinite(num) || num < 0) {
    update({ max_redirects: 5 })
    return
  }
  update({ max_redirects: Math.min(20, Math.max(0, Math.round(num))) })
}

function handleMaxResponseMbChange(raw: string): void {
  const num = Number(raw)
  if (!Number.isFinite(num) || num <= 0) {
    update({ max_response_bytes: 16 * 1024 * 1024 })
    return
  }
  const clampedMb = Math.min(64, Math.max(1, Math.round(num)))
  update({ max_response_bytes: clampedMb * 1024 * 1024 })
}

function handleReset(): void {
  emit('update:modelValue', createDefaultSettingsSpec())
}
</script>

<template>
  <div class="settings-editor">
    <div class="settings-grid">
      <div class="settings-field">
        <label class="settings-label" for="sm-set-timeout">{{ t('api.settingsTimeout') }}</label>
        <input
          id="sm-set-timeout"
          type="number"
          min="100"
          max="300000"
          step="500"
          class="sm-input sm-mono"
          :value="modelValue.timeout_ms ?? 30000"
          @change="handleTimeoutChange(($event.target as HTMLInputElement).value)"
        />
      </div>

      <div class="settings-field">
        <label class="settings-label" for="sm-set-max-mb">{{ t('api.settingsMaxResponseMb') }}</label>
        <input
          id="sm-set-max-mb"
          type="number"
          min="1"
          max="64"
          class="sm-input sm-mono"
          :value="maxResponseMb"
          @change="handleMaxResponseMbChange(($event.target as HTMLInputElement).value)"
        />
      </div>

      <div class="settings-field">
        <label class="settings-label" for="sm-set-max-redir">{{ t('api.settingsMaxRedirects') }}</label>
        <input
          id="sm-set-max-redir"
          type="number"
          min="0"
          max="20"
          class="sm-input sm-mono"
          :disabled="!modelValue.follow_redirects"
          :value="modelValue.max_redirects ?? 5"
          @change="handleMaxRedirectsChange(($event.target as HTMLInputElement).value)"
        />
      </div>
    </div>

    <div class="settings-toggles">
      <label class="toggle-item">
        <input
          type="checkbox"
          class="sm-checkbox"
          :checked="modelValue.follow_redirects"
          @change="update({ follow_redirects: ($event.target as HTMLInputElement).checked })"
        />
        <span>{{ t('api.settingsFollowRedirects') }}</span>
      </label>

      <label class="toggle-item">
        <input
          type="checkbox"
          class="sm-checkbox"
          :checked="modelValue.auto_decompress"
          @change="update({ auto_decompress: ($event.target as HTMLInputElement).checked })"
        />
        <span>{{ t('api.settingsAutoDecompress') }}</span>
      </label>

      <label class="toggle-item toggle-item--warn">
        <input
          type="checkbox"
          class="sm-checkbox"
          :checked="modelValue.insecure_tls"
          @change="update({ insecure_tls: ($event.target as HTMLInputElement).checked })"
        />
        <span>{{ t('api.settingsInsecureTls') }}</span>
      </label>
    </div>

    <div v-if="modelValue.insecure_tls" class="sm-alert sm-alert--warning">
      <AlertTriangle :size="14" />
      <span>{{ t('api.settingsInsecureTlsWarn') }}</span>
    </div>

    <div class="settings-footer">
      <button type="button" class="sm-btn sm-btn--ghost sm-btn--sm" @click="handleReset">
        <RotateCcw :size="12" />
        <span>{{ t('api.settingsResetDefaults') }}</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.settings-editor {
  display: flex;
  flex-direction: column;
  gap: 14px;
  max-width: 680px;
}

.settings-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 12px;
}

.settings-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.settings-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--sm-wb-text-secondary);
}

.settings-toggles {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-md);
  background: var(--sm-wb-panel-alt);
}

.toggle-item {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--sm-wb-text-regular);
  cursor: pointer;
}

.toggle-item--warn {
  color: var(--sm-wb-warning);
}

.settings-footer {
  display: flex;
  justify-content: flex-start;
}
</style>

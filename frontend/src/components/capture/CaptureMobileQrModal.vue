<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Copy, Smartphone, Wifi, X } from 'lucide-vue-next'
import { useCaptureStore } from '../../stores/capture.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { formatHostError } from '../../utils/hostError.ts'
import { encodeQrSvg } from '../../utils/qrSvg.ts'

const { t } = useI18n()
const capture = useCaptureStore()
const workbench = useWorkbenchStore()

const selectedIp = ref('')
const formError = ref('')

const hasRealLanIp = computed<boolean>(() => (capture.lanInfo?.lan_ips?.length ?? 0) > 0)
const lanIps = computed<string[]>(() => {
  const list = capture.lanInfo?.lan_ips ?? []
  return list.length > 0 ? list : ['127.0.0.1']
})

const activeIp = computed<string>(() => {
  if (selectedIp.value && lanIps.value.includes(selectedIp.value)) return selectedIp.value
  return lanIps.value[0]
})

const activePort = computed<number>(() => capture.lanInfo?.port || capture.status.port || capture.settings.port)
const lanEnabled = computed<boolean>(
  () =>
    capture.lanInfo?.lan_enabled ??
    (capture.settings.bind_host === '0.0.0.0' || capture.settings.bind_host === '::'),
)
const certPageUrl = computed<string>(() => `http://${activeIp.value}:${activePort.value}/cert`)
const certDownloadUrl = computed<string>(() => `http://${activeIp.value}:${activePort.value}/ca.crt`)

const qrCode = computed(() => {
  if (!hasRealLanIp.value) return null
  try {
    return encodeQrSvg(certPageUrl.value, 2)
  } catch {
    return null
  }
})

function closeModal(): void {
  capture.mobileQrModalOpen = false
}

async function handleToggleLan(enabled: boolean): Promise<void> {
  formError.value = ''
  const nextBind = enabled ? '0.0.0.0' : '127.0.0.1'
  const ok = await capture.updateSettings({
    ...capture.settings,
    bind_host: nextBind,
  })
  if (!ok && capture.lastError) {
    formError.value = formatHostError(capture.lastError, workbench.locale)
    return
  }
  if (enabled && !capture.status.running) {
    const started = await capture.toggleProxy()
    if (!started) {
      if (capture.lastError) {
        formError.value = formatHostError(capture.lastError, workbench.locale)
      }
      return
    }
  }
  await capture.refreshLanInfo()
  capture.setNotice(
    'success',
    enabled ? t('capture.mobile.lanEnabledNotice') : t('capture.mobile.lanDisabledNotice'),
  )
}

async function copyValue(val: string, msgKey: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(val)
    capture.setNotice('success', t(msgKey))
  } catch {
    // Non-fatal in preview environments without clipboard permission.
  }
}

watch(
  () => capture.mobileQrModalOpen,
  async (open) => {
    if (open) {
      formError.value = ''
      const info = await capture.refreshLanInfo()
      if (info && info.lan_ips.length > 0 && !selectedIp.value) {
        selectedIp.value = info.lan_ips[0]
      }
    }
  },
)

function handleKeyDown(event: KeyboardEvent): void {
  if (capture.mobileQrModalOpen && event.key === 'Escape') {
    closeModal()
  }
}

onMounted(() => document.addEventListener('keydown', handleKeyDown))
onBeforeUnmount(() => document.removeEventListener('keydown', handleKeyDown))
</script>

<template>
  <Teleport to="body">
    <Transition name="sm-modal">
      <div
        v-if="capture.mobileQrModalOpen"
        class="sm-modal-backdrop"
        role="dialog"
        aria-modal="true"
        :aria-label="t('capture.mobile.modalTitle')"
        @mousedown.self="closeModal"
      >
        <div class="sm-modal-card mobile-qr-card">
          <div class="sm-modal-header">
            <h2 class="sm-modal-title">
              <Smartphone :size="16" class="title-icon" aria-hidden="true" />
              <span>{{ t('capture.mobile.modalTitle') }}</span>
            </h2>
            <button
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
              :aria-label="t('modals.cancel')"
              @click="closeModal"
            >
              <X :size="15" />
            </button>
          </div>

          <div class="mobile-qr-body sm-scroll">
            <div v-if="formError" class="sm-alert sm-alert--danger" role="alert">
              <span>{{ formError }}</span>
            </div>

            <div class="lan-toggle-row">
              <div class="lan-toggle-info">
                <span class="lan-toggle-title">
                  <Wifi :size="13" aria-hidden="true" />
                  <span>{{ t('capture.mobile.lanToggleLabel') }}</span>
                </span>
                <span class="lan-toggle-desc">{{ t('capture.mobile.lanToggleHint') }}</span>
              </div>
              <button
                type="button"
                class="sm-btn sm-btn--sm"
                :class="lanEnabled ? 'sm-btn--primary' : ''"
                :disabled="capture.busy"
                data-testid="capture-lan-toggle-btn"
                @click="handleToggleLan(!lanEnabled)"
              >
                {{ lanEnabled ? t('capture.mobile.lanOnBtn') : t('capture.mobile.lanOffBtn') }}
              </button>
            </div>

            <div v-if="!lanEnabled" class="sm-alert sm-alert--warning">
              <span>{{ t('capture.mobile.loopbackWarning') }}</span>
            </div>
            <div v-else-if="!hasRealLanIp" class="sm-alert sm-alert--warning">
              <span>{{ t('capture.mobile.qrFallback') }}</span>
            </div>

            <div class="qr-grid">
              <div class="qr-frame" :aria-label="certPageUrl">
                <svg
                  v-if="qrCode"
                  :viewBox="`0 0 ${qrCode.viewBoxSize} ${qrCode.viewBoxSize}`"
                  class="qr-svg"
                  shape-rendering="crispEdges"
                  role="img"
                  :aria-label="certPageUrl"
                >
                  <rect width="100%" height="100%" class="qr-bg" />
                  <path :d="qrCode.svgPath" class="qr-fg" />
                </svg>
                <span v-else class="qr-fallback">{{ t('capture.mobile.qrFallback') }}</span>
              </div>

              <div class="qr-meta">
                <div v-if="lanIps.length > 1" class="ip-picker">
                  <span class="meta-label">{{ t('capture.mobile.ipLabel') }}</span>
                  <div class="ip-chips">
                    <button
                      v-for="ip in lanIps"
                      :key="ip"
                      type="button"
                      class="ip-chip sm-mono"
                      :class="{ 'is-active': ip === activeIp }"
                      @click="selectedIp = ip"
                    >
                      {{ ip }}
                    </button>
                  </div>
                </div>

                <div class="meta-kv">
                  <span class="meta-label">{{ t('capture.mobile.proxyServerLabel') }}</span>
                  <div class="copy-row">
                    <code class="sm-mono meta-code">{{ activeIp }}:{{ activePort }}</code>
                    <button
                      type="button"
                      class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
                      :title="t('capture.mobile.copyProxyBtn')"
                      @click="copyValue(`${activeIp}:${activePort}`, 'capture.mobile.proxyCopied')"
                    >
                      <Copy :size="12" />
                    </button>
                  </div>
                </div>

                <div class="meta-kv">
                  <span class="meta-label">{{ t('capture.mobile.certPageLabel') }}</span>
                  <div class="copy-row">
                    <code class="sm-mono meta-code truncate">{{ certPageUrl }}</code>
                    <button
                      type="button"
                      class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
                      :title="t('capture.mobile.copyCertUrlBtn')"
                      @click="copyValue(certPageUrl, 'capture.mobile.certUrlCopied')"
                    >
                      <Copy :size="12" />
                    </button>
                  </div>
                </div>

                <div class="meta-kv">
                  <span class="meta-label">{{ t('capture.mobile.certDirectLabel') }}</span>
                  <div class="copy-row">
                    <code class="sm-mono meta-code truncate">{{ certDownloadUrl }}</code>
                    <button
                      type="button"
                      class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
                      :title="t('capture.mobile.copyCertUrlBtn')"
                      @click="copyValue(certDownloadUrl, 'capture.mobile.certUrlCopied')"
                    >
                      <Copy :size="12" />
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <div class="mobile-guides">
              <div class="guide-box">
                <h3 class="guide-title">{{ t('capture.mobile.iosTitle') }}</h3>
                <p class="guide-text">{{ t('capture.mobile.iosSteps') }}</p>
              </div>
              <div class="guide-box">
                <h3 class="guide-title">{{ t('capture.mobile.androidTitle') }}</h3>
                <p class="guide-text">{{ t('capture.mobile.androidSteps') }}</p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.mobile-qr-card {
  width: min(620px, 94vw);
  max-height: 86vh;
  display: flex;
  flex-direction: column;
}

.title-icon {
  color: var(--sm-primary);
}

.mobile-qr-body {
  padding: 14px 16px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow-y: auto;
}

.lan-toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-radius: var(--sm-radius-md);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-subtle);
}

.lan-toggle-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.lan-toggle-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--sm-text-primary);
}

.lan-toggle-desc {
  font-size: 12px;
  color: var(--sm-text-secondary);
}

.qr-grid {
  display: grid;
  grid-template-columns: 168px 1fr;
  gap: 14px;
  align-items: start;
}

.qr-frame {
  width: 168px;
  height: 168px;
  padding: 8px;
  border-radius: var(--sm-radius-md);
  border: 1px solid var(--sm-border);
  background: var(--sm-qr-bg);
  display: flex;
  align-items: center;
  justify-content: center;
}

.qr-svg {
  width: 100%;
  height: 100%;
  display: block;
}

.qr-bg {
  fill: var(--sm-qr-bg);
}

.qr-fg {
  fill: var(--sm-qr-fg);
}

.qr-fallback {
  font-size: 11px;
  color: var(--sm-text-muted);
  text-align: center;
}

.qr-meta {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.meta-kv,
.ip-picker {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.meta-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--sm-text-secondary);
}

.copy-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.meta-code {
  flex: 1 1 auto;
  min-width: 0;
  padding: 5px 8px;
  border-radius: var(--sm-radius-sm);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-subtle);
  color: var(--sm-text-primary);
  font-size: 12px;
}

.ip-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.ip-chip {
  padding: 3px 8px;
  font-size: 11px;
  border-radius: var(--sm-radius-sm);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-surface);
  color: var(--sm-text-regular);
}

.ip-chip.is-active {
  border-color: var(--sm-primary);
  background: var(--sm-primary-soft);
  color: var(--sm-text-primary);
}

.mobile-guides {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.guide-box {
  padding: 10px 12px;
  border-radius: var(--sm-radius-md);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-subtle);
}

.guide-title {
  margin: 0 0 4px;
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-text-primary);
}

.guide-text {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--sm-text-secondary);
}
</style>

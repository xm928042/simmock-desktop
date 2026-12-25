<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Copy,
  Download,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
  X,
} from 'lucide-vue-next'
import { hostClient } from '../../services/hostClient.ts'
import { useCaptureStore } from '../../stores/capture.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { formatHostError } from '../../utils/hostError.ts'
import { detectClientPlatform } from '../../utils/shortcut.ts'

const { t } = useI18n()
const capture = useCaptureStore()
const workbench = useWorkbenchStore()

const activeOsTab = ref<'macos' | 'windows' | 'linux'>(detectClientPlatform())
const busy = ref(false)

const trustLabel = computed(() => {
  const s = capture.caInfo?.trust_state ?? capture.status.ca_trust_state
  if (s === 'trusted') return t('capture.toolbar.caBadgeTrusted')
  if (s === 'untrusted') return t('capture.toolbar.caBadgeUntrusted')
  if (s === 'not_exported') return t('capture.toolbar.caBadgeNotExported')
  return t('capture.toolbar.caBadgeUnknown')
})

const trustClass = computed(() => {
  const s = capture.caInfo?.trust_state ?? capture.status.ca_trust_state
  if (s === 'trusted') return 'trust--ok'
  if (s === 'untrusted') return 'trust--warn'
  return 'trust--muted'
})

const platformCmd = computed(() => {
  const certPath = capture.caInfo?.cert_path ?? 'simmock-root-ca.crt'
  if (activeOsTab.value === 'macos') {
    return `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "${certPath}"`
  }
  if (activeOsTab.value === 'windows') {
    return `certutil -user -addstore Root "${certPath}"`
  }
  return `sudo cp "${certPath}" /usr/local/share/ca-certificates/simmock-root-ca.crt && sudo update-ca-certificates`
})

watch(
  () => capture.certGuideOpen,
  (open) => {
    if (open) {
      void capture.refreshCaInfo()
    }
  },
)

function closeModal(): void {
  capture.certGuideOpen = false
}

async function handleExport(): Promise<void> {
  busy.value = true
  try {
    const dest = await hostClient.saveFile('simmock-root-ca.crt')
    if (!dest) return
    const res = await capture.exportCa(dest)
    if (res) {
      capture.setNotice('success', t('capture.toast.caExported'))
    } else if (capture.lastError) {
      capture.setNotice('danger', formatHostError(capture.lastError, workbench.locale))
    }
  } catch (err: unknown) {
    capture.setNotice('danger', formatHostError(err, workbench.locale))
  } finally {
    busy.value = false
  }
}

async function handleRecheck(): Promise<void> {
  busy.value = true
  try {
    await capture.checkCaTrust()
  } finally {
    busy.value = false
  }
}

async function handleRegenerate(): Promise<void> {
  const ok = await workbench.requestConfirm({
    title: t('capture.cert.regenerateBtn'),
    message: t('capture.cert.regenerateConfirm'),
    tone: 'warning',
  })
  if (!ok) return
  busy.value = true
  try {
    const info = await capture.regenerateCa()
    if (info) {
      capture.setNotice('warning', t('capture.toast.caRegenerated'))
    }
  } finally {
    busy.value = false
  }
}

async function handleCopyCmd(): Promise<void> {
  try {
    await navigator.clipboard.writeText(platformCmd.value)
    capture.setNotice('success', t('capture.toast.envCmdCopied'))
  } catch {
    // Non-fatal in headless test environments.
  }
}

function handleKeyDown(event: KeyboardEvent): void {
  if (capture.certGuideOpen && !workbench.confirmDialog && event.key === 'Escape') {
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
        v-if="capture.certGuideOpen"
        class="sm-modal-backdrop"
        role="dialog"
        aria-modal="true"
        :aria-label="t('capture.cert.modalTitle')"
        @mousedown.self="closeModal"
      >
        <div class="sm-modal-card cert-card">
          <div class="sm-modal-header">
            <h2 class="sm-modal-title">
              <ShieldCheck :size="16" class="title-icon" aria-hidden="true" />
              <span>{{ t('capture.cert.modalTitle') }}</span>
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

          <div class="sm-modal-body cert-body sm-scroll">
            <div class="cert-meta-box">
              <div class="cert-row">
                <span class="cert-label">{{ t('capture.cert.trustStatusLabel') }}</span>
                <span class="trust-pill" :class="trustClass">
                  <ShieldCheck v-if="trustClass === 'trust--ok'" :size="12" aria-hidden="true" />
                  <ShieldAlert v-else-if="trustClass === 'trust--warn'" :size="12" aria-hidden="true" />
                  <ShieldQuestion v-else :size="12" aria-hidden="true" />
                  <span>{{ trustLabel }}</span>
                </span>
              </div>
              <div class="cert-row">
                <span class="cert-label">{{ t('capture.cert.subjectLabel') }}</span>
                <span class="sm-mono">{{ capture.caInfo?.subject || 'SimMock Local Proxy CA' }}</span>
              </div>
              <div class="cert-row">
                <span class="cert-label">{{ t('capture.cert.fingerprintLabel') }}</span>
                <span class="sm-mono cert-fp">{{ capture.caInfo?.fingerprint_sha256 || '—' }}</span>
              </div>
              <div class="cert-row">
                <span class="cert-label">{{ t('capture.cert.pathLabel') }}</span>
                <span class="sm-mono cert-path">{{ capture.caInfo?.cert_path || '—' }}</span>
              </div>
              <div class="cert-actions">
                <button type="button" class="sm-btn sm-btn--primary sm-btn--sm" :disabled="busy" @click="handleExport">
                  <Download :size="12" />
                  <span>{{ t('capture.cert.exportBtn') }}</span>
                </button>
                <button type="button" class="sm-btn sm-btn--sm" :disabled="busy" @click="handleRecheck">
                  <RefreshCw :size="12" />
                  <span>{{ t('capture.cert.recheckBtn') }}</span>
                </button>
                <button type="button" class="sm-btn sm-btn--danger sm-btn--sm regen-btn" :disabled="busy" @click="handleRegenerate">
                  {{ t('capture.cert.regenerateBtn') }}
                </button>
              </div>
            </div>

            <div class="sm-alert sm-alert--info">
              <span>{{ t('capture.cert.privateKeyNote') }}</span>
            </div>

            <div class="os-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                class="os-tab"
                :class="{ 'is-active': activeOsTab === 'macos' }"
                @click="activeOsTab = 'macos'"
              >
                macOS
              </button>
              <button
                type="button"
                role="tab"
                class="os-tab"
                :class="{ 'is-active': activeOsTab === 'windows' }"
                @click="activeOsTab = 'windows'"
              >
                Windows
              </button>
              <button
                type="button"
                role="tab"
                class="os-tab"
                :class="{ 'is-active': activeOsTab === 'linux' }"
                @click="activeOsTab = 'linux'"
              >
                Linux / Firefox
              </button>
            </div>

            <div class="guide-box">
              <h3 class="guide-title">
                {{
                  activeOsTab === 'macos'
                    ? t('capture.cert.guideMacTitle')
                    : activeOsTab === 'windows'
                      ? t('capture.cert.guideWinTitle')
                      : t('capture.cert.guideLinuxTitle')
                }}
              </h3>
              <p class="guide-steps">
                {{
                  activeOsTab === 'macos'
                    ? t('capture.cert.guideMacSteps')
                    : activeOsTab === 'windows'
                      ? t('capture.cert.guideWinSteps')
                      : t('capture.cert.guideLinuxSteps')
                }}
              </p>
              <div class="cmd-row">
                <code class="sm-mono cmd-code">{{ platformCmd }}</code>
                <button type="button" class="sm-btn sm-btn--sm" @click="handleCopyCmd">
                  <Copy :size="12" />
                  <span>{{ t('capture.cert.copyCmdBtn') }}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.cert-card {
  width: min(620px, 94vw);
  max-height: 86vh;
  display: flex;
  flex-direction: column;
}

.title-icon {
  color: var(--sm-primary);
}

.cert-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px;
  overflow-y: auto;
}

.cert-meta-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--sm-radius-md);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-subtle);
}

.cert-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
}

.cert-label {
  color: var(--sm-text-secondary);
  white-space: nowrap;
  flex-shrink: 0;
}

.cert-fp,
.cert-path {
  font-size: 11px;
  word-break: break-all;
  text-align: right;
  color: var(--sm-text-primary);
}

.trust-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: var(--sm-radius-pill);
  font-size: 11px;
  font-weight: 600;
}

.trust--ok {
  background: var(--sm-success-soft);
  color: var(--sm-success);
}

.trust--warn {
  background: var(--sm-warning-soft);
  color: var(--sm-warning);
}

.trust--muted {
  background: var(--sm-bg-surface);
  color: var(--sm-text-muted);
  border: 1px solid var(--sm-border);
}

.cert-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--sm-border);
}

.regen-btn {
  margin-left: auto;
}

.os-tabs {
  display: flex;
  gap: 4px;
  border-bottom: 1px solid var(--sm-border);
}

.os-tab {
  padding: 6px 12px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--sm-text-secondary);
  font-size: 12px;
  font-weight: 500;
}

.os-tab.is-active {
  color: var(--sm-primary);
  border-bottom-color: var(--sm-primary);
}

.guide-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--sm-radius-md);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-surface);
}

.guide-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--sm-text-primary);
}

.guide-steps {
  margin: 0;
  font-size: 12px;
  line-height: 1.55;
  color: var(--sm-text-regular);
}

.cmd-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.cmd-code {
  flex: 1 1 auto;
  min-width: 0;
  overflow-x: auto;
  padding: 6px 8px;
  border-radius: var(--sm-radius-sm);
  border: 1px solid var(--sm-code-border);
  background: var(--sm-code-bg);
  color: var(--sm-code-text);
  font-size: 11px;
  white-space: nowrap;
}
</style>

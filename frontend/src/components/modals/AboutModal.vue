<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { FolderOpen, X } from 'lucide-vue-next'
import { hostClient, isTauriRuntime } from '../../services/hostClient.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { detectClientPlatform } from '../../utils/shortcut.ts'

const { t } = useI18n()
const workbench = useWorkbenchStore()

const appVersion = ref('1.0.0')
const platformOs = ref(detectClientPlatform())
const logsBusy = ref(false)
const logsError = ref('')

const platformLabel = computed(() => {
  if (platformOs.value === 'macos') return 'macOS'
  if (platformOs.value === 'windows') return 'Windows'
  return 'Linux'
})

function closeModal(): void {
  workbench.setAboutModalOpen(false)
}

function handleKeyDown(event: KeyboardEvent): void {
  if (workbench.aboutModalOpen && event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    closeModal()
  }
}

async function loadMetadata(): Promise<void> {
  logsError.value = ''
  if (isTauriRuntime()) {
    try {
      const { getVersion } = await import('@tauri-apps/api/app')
      const resolved = await getVersion()
      if (resolved) appVersion.value = resolved
    } catch {
      // Keep default fallback version when app metadata API is unavailable.
    }
  }
  try {
    const info = await hostClient.getPlatformInfo()
    if (info.os) platformOs.value = info.os
  } catch {
    platformOs.value = detectClientPlatform()
  }
}

async function handleOpenLogsDir(): Promise<void> {
  if (logsBusy.value) return
  logsBusy.value = true
  logsError.value = ''
  try {
    await hostClient.openLogsDir()
  } catch (err: unknown) {
    logsError.value = err instanceof Error ? err.message : String(err)
  } finally {
    logsBusy.value = false
  }
}

watch(
  () => workbench.aboutModalOpen,
  (open) => {
    if (open) {
      void loadMetadata()
    }
  },
)

onMounted(() => {
  document.addEventListener('keydown', handleKeyDown, true)
})

onBeforeUnmount(() => {
  document.removeEventListener('keydown', handleKeyDown, true)
})
</script>

<template>
  <Teleport to="body">
    <Transition name="sm-modal">
      <div
        v-if="workbench.aboutModalOpen"
        class="sm-modal-backdrop"
        role="dialog"
        aria-modal="true"
        :aria-label="t('about.title')"
        data-testid="about-modal"
        @mousedown.self="closeModal"
      >
        <div class="sm-modal-card about-modal-card">
          <div class="sm-modal-header">
            <h2 class="sm-modal-title">{{ t('about.title') }}</h2>
            <button
              type="button"
              class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
              :aria-label="t('about.close')"
              @click="closeModal"
            >
              <X :size="15" />
            </button>
          </div>

          <div class="sm-modal-body about-modal-body">
            <div class="about-hero">
              <img src="/favicon.svg" alt="SimMock" class="about-logo" />
              <div class="about-hero-text">
                <div class="about-name">SimMock Desktop</div>
                <p class="about-desc">{{ t('about.description') }}</p>
              </div>
            </div>

            <div class="about-meta-list">
              <div class="about-meta-row">
                <span class="about-meta-k">{{ t('about.versionLabel') }}</span>
                <span class="about-meta-v sm-mono-num">{{ appVersion }}</span>
              </div>
              <div class="about-meta-row">
                <span class="about-meta-k">{{ t('about.platformLabel') }}</span>
                <span class="about-meta-v">{{ platformLabel }}</span>
              </div>
              <div class="about-meta-row">
                <span class="about-meta-k">{{ t('about.engineLabel') }}</span>
                <span class="about-meta-v">{{ t('about.engineValue') }}</span>
              </div>
            </div>

            <div v-if="logsError" class="sm-alert sm-alert--danger">
              <span>{{ logsError }}</span>
            </div>
          </div>

          <div class="sm-modal-footer about-modal-footer">
            <button
              type="button"
              class="sm-btn"
              :disabled="logsBusy"
              data-testid="about-open-logs-btn"
              @click="handleOpenLogsDir"
            >
              <FolderOpen :size="14" />
              <span>{{ t('about.openLogsDir') }}</span>
            </button>
            <button
              type="button"
              class="sm-btn sm-btn--primary"
              data-testid="about-close-btn"
              @click="closeModal"
            >
              {{ t('about.close') }}
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.about-modal-card {
  max-width: 440px;
}

.about-modal-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.about-hero {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}

.about-logo {
  width: 44px;
  height: 44px;
  border-radius: var(--sm-wb-radius-lg);
  flex-shrink: 0;
}

.about-hero-text {
  min-width: 0;
}

.about-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--sm-wb-text);
  margin-bottom: 4px;
}

.about-desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--sm-wb-text-secondary);
}

.about-meta-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
}

.about-meta-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
}

.about-meta-k {
  color: var(--sm-wb-text-secondary);
}

.about-meta-v {
  color: var(--sm-wb-text);
  font-weight: 500;
}

.about-modal-footer {
  justify-content: space-between;
}
</style>

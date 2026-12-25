<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  CheckCircle2,
  FolderOpen,
  KeyRound,
  Keyboard,
  Moon,
  Plus,
  Radar,
  RefreshCw,
  Save,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Trash2,
  X,
} from 'lucide-vue-next'
import SmSelect from '../common/SmSelect.vue'
import { setLocale as setI18nLocale } from '../../i18n/index.ts'
import { hostClient } from '../../services/hostClient.ts'
import { useCaptureStore } from '../../stores/capture.ts'
import {
  useWorkbenchStore,
  type SettingsModalTab,
  type WorkbenchLocale,
  type WorkbenchTheme,
} from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type {
  BreakpointScope,
  CaptureSettings,
  HttpsDecryptMode,
  PlatformInfo,
  UpstreamProxyMode,
} from '../../types/host.ts'
import { suggestedPinningDomains } from '../../utils/captureHelpers.ts'
import { formatHostError } from '../../utils/hostError.ts'
import type { SmSelectOption } from '../../utils/selectMenu.ts'
import { formatShortcut } from '../../utils/shortcut.ts'

const { t } = useI18n()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()
const capture = useCaptureStore()

const platformInfo = ref<PlatformInfo | null>(null)
const minimizeToTray = ref(true)
const settingsBodyRef = ref<HTMLElement | null>(null)
const statusMessage = ref('')
const errorMessage = ref('')

// Capture settings local editable draft
const captureDraft = ref<CaptureSettings>({ ...capture.settings })
const captureDraftDirty = ref(false)
const whitelistInput = ref('')
const blacklistInput = ref('')
const bypassInput = ref('')
const detectedUpstream = ref<string | null>(null)
const upstreamProbeWarning = ref('')
const upstreamProbeBusy = ref(false)

// OS Keychain Credentials State (NEVER caches or echoes secret values)
const secretScope = ref('server-sync')
const newSecretKey = ref('')
const newSecretValue = ref('')
const secretBusy = ref(false)

interface QuickScopeChip {
  scope: string
  label: string
  tag?: 'local' | 'server'
}

const navTabs = computed<Array<{ id: SettingsModalTab; label: string }>>(() => [
  { id: 'general', label: t('settings.tabGeneral') },
  { id: 'capture', label: t('settings.tabCapture') },
  { id: 'keychain', label: t('settings.tabKeychain') },
  { id: 'shortcuts', label: t('settings.tabShortcuts') },
])

const upstreamOptions = computed<SmSelectOption[]>(() => [
  { value: 'auto_follow_original', label: t('capture.settings.upstreamAutoFollow') },
  { value: 'direct', label: t('capture.settings.upstreamDirect') },
  { value: 'manual', label: t('capture.settings.upstreamManual') },
])

const decryptModeOptions = computed<SmSelectOption[]>(() => [
  { value: 'all', label: t('capture.settings.decryptAll') },
  { value: 'whitelist', label: t('capture.settings.decryptWhitelist') },
  { value: 'http_only', label: t('capture.settings.decryptHttpOnly') },
])

const throttleProfileOptions = computed<SmSelectOption[]>(() => [
  { value: 'off', label: t('capture.toolbar.throttleOff') },
  { value: 'fast4g', label: t('capture.toolbar.throttleFast4g') },
  { value: 'regular3g', label: t('capture.toolbar.throttleRegular3g') },
  { value: 'slow3g', label: t('capture.toolbar.throttleSlow3g') },
  { value: 'high_latency', label: t('capture.toolbar.throttleHighLatency') },
  { value: 'custom', label: t('capture.toolbar.throttleCustom') },
])

const bpScopeOptions = computed<SmSelectOption[]>(() => [
  { value: 'all', label: t('capture.settings.bpScopeAll') },
  { value: 'rules_only', label: t('capture.settings.bpScopeRulesOnly') },
])

const bpBodyOptions: SmSelectOption[] = [
  { value: String(1024 * 1024), label: '1 MB' },
  { value: String(2 * 1024 * 1024), label: '2 MB' },
  { value: String(4 * 1024 * 1024), label: '4 MB' },
]

const memoryWindowOptions: SmSelectOption[] = [
  { value: '500', label: '500' },
  { value: '2000', label: '2,000' },
  { value: '5000', label: '5,000' },
]

const sqliteMaxOptions: SmSelectOption[] = [
  { value: '5000', label: '5,000' },
  { value: '10000', label: '10,000' },
  { value: '50000', label: '50,000' },
]

const previewLimitOptions: SmSelectOption[] = [
  { value: String(512 * 1024), label: '512 KB' },
  { value: String(1024 * 1024), label: '1 MB' },
  { value: String(2 * 1024 * 1024), label: '2 MB' },
  { value: String(4 * 1024 * 1024), label: '4 MB' },
]

const quickScopes = computed<QuickScopeChip[]>(() => {
  const chips: QuickScopeChip[] = []
  for (const env of workspace.activeEnvironments) {
    chips.push({
      scope: `env/${env.slug}`,
      label: `env/${env.slug}`,
      tag: env.scope,
    })
  }
  const datasources = workspace.draftProject?.bank.datasources ?? []
  for (const ds of datasources) {
    chips.push({
      scope: `bank/${ds.key}`,
      label: `bank/${ds.key}`,
      tag: ds.scope,
    })
  }
  chips.push({ scope: 'capture/upstream-proxy', label: 'capture/upstream-proxy' })
  chips.push({ scope: 'server-sync', label: 'server-sync' })
  return chips
})

const currentScopeKeys = computed<string[]>(() => {
  const normalized = secretScope.value.trim()
  if (!normalized) return []
  return workspace.secretKeyCache[normalized] ?? []
})

const shortcuts = computed(() => [
  { label: t('settings.shortcutSave'), keys: formatShortcut('S') },
  { label: t('settings.shortcutSend'), keys: formatShortcut('Enter') },
  { label: t('settings.shortcutCommandPalette'), keys: formatShortcut('K') },
  { label: t('settings.shortcutNewRequest'), keys: formatShortcut('N') },
  { label: t('settings.shortcutToggleSidebar'), keys: formatShortcut('\\') },
  { label: t('settings.shortcutSettings'), keys: formatShortcut(',') },
  { label: t('settings.shortcutCloseTab'), keys: formatShortcut('W') },
  { label: t('settings.shortcutTrafficDrawer'), keys: formatShortcut('J') },
  { label: t('settings.shortcutCaptureOpen'), keys: formatShortcut('Shift+C') },
  { label: t('settings.shortcutCaptureToggleProxy'), keys: formatShortcut('Shift+P') },
  { label: t('settings.shortcutCaptureToggleSysProxy'), keys: formatShortcut('Shift+Y') },
  { label: t('settings.shortcutCaptureToggleBreakpoints'), keys: formatShortcut('Shift+B') },
])

function closeModal(): void {
  newSecretValue.value = ''
  workbench.setSettingsModalOpen(false)
}

function syncCaptureDraft(): void {
  captureDraft.value = {
    ...capture.settings,
    decrypt_whitelist: [...capture.settings.decrypt_whitelist],
    decrypt_blacklist: [...capture.settings.decrypt_blacklist],
    bypass_domains: [...capture.settings.bypass_domains],
    hidden_hosts: [...(capture.settings.hidden_hosts ?? [])],
    hidden_apps: [...(capture.settings.hidden_apps ?? [])],
    pinned_bookmarks: [...(capture.settings.pinned_bookmarks ?? [])],
  }
  captureDraftDirty.value = false
  detectedUpstream.value = capture.status.active_upstream_proxy
  upstreamProbeWarning.value =
    capture.status.active_upstream_proxy && capture.status.upstream_proxy_error
      ? t('capture.settings.upstreamUnreachableWarn', {
          proxy: capture.status.active_upstream_proxy,
          error: capture.status.upstream_proxy_error,
        })
      : ''
}

async function loadPlatformAndSecrets(): Promise<void> {
  statusMessage.value = ''
  errorMessage.value = ''
  syncCaptureDraft()
  try {
    platformInfo.value = await hostClient.getPlatformInfo()
  } catch (err: unknown) {
    errorMessage.value = formatHostError(err, workbench.locale)
  }

  if (workspace.activeEnvSlug) {
    secretScope.value = `env/${workspace.activeEnvSlug}`
  } else if (quickScopes.value.length > 0) {
    secretScope.value = quickScopes.value[0].scope
  } else {
    secretScope.value = 'server-sync'
  }
  await refreshCurrentScope(true)
}

async function refreshCurrentScope(preserveExistingError = false): Promise<void> {
  const scope = secretScope.value.trim()
  if (!scope) return
  workspace.clearError()
  if (!preserveExistingError) {
    errorMessage.value = ''
  }
  secretBusy.value = true
  try {
    await workspace.refreshSecretKeys(scope)
    if (workspace.lastError) {
      errorMessage.value = formatHostError(workspace.lastError, workbench.locale)
    }
  } finally {
    secretBusy.value = false
  }
}

async function selectQuickScope(scope: string): Promise<void> {
  secretScope.value = scope
  await refreshCurrentScope()
}

async function handleSetTheme(nextTheme: WorkbenchTheme): Promise<void> {
  await workbench.setTheme(nextTheme)
}

function handleSetLocale(nextLocale: WorkbenchLocale): void {
  workbench.setLocale(nextLocale)
  setI18nLocale(nextLocale)
}

async function handleCloseBehaviorChange(minimize: boolean): Promise<void> {
  minimizeToTray.value = minimize
  statusMessage.value = ''
  errorMessage.value = ''
  try {
    await hostClient.setCloseBehavior(minimize)
    statusMessage.value = t('settings.closeBehaviorSaved')
  } catch (err: unknown) {
    errorMessage.value = formatHostError(err, workbench.locale)
  }
}

async function handleOpenLogsDir(): Promise<void> {
  statusMessage.value = ''
  errorMessage.value = ''
  try {
    await hostClient.openLogsDir()
    statusMessage.value = t('settings.logsDirOpened')
  } catch (err: unknown) {
    errorMessage.value = formatHostError(err, workbench.locale)
  }
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(val))
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

async function handleSaveCaptureSettings(): Promise<void> {
  statusMessage.value = ''
  errorMessage.value = ''
  const port = Number(captureDraft.value.port)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    errorMessage.value = t('capture.toast.invalidPort')
    return
  }
  const sanitized: CaptureSettings = {
    ...captureDraft.value,
    port,
    breakpoint_timeout_secs: clampInt(captureDraft.value.breakpoint_timeout_secs, 15, 600, 120),
    breakpoint_max_body_bytes: clampInt(captureDraft.value.breakpoint_max_body_bytes, 64 * 1024, 16 * 1024 * 1024, 4 * 1024 * 1024),
    memory_window_limit: clampInt(captureDraft.value.memory_window_limit, 100, 20000, 2000),
    sqlite_max_entries: clampInt(captureDraft.value.sqlite_max_entries, 500, 200000, 10000),
    body_preview_max_bytes: clampInt(captureDraft.value.body_preview_max_bytes, 64 * 1024, 16 * 1024 * 1024, 2 * 1024 * 1024),
    throttle_latency_ms: clampInt(captureDraft.value.throttle_latency_ms, 0, 10000, 0),
    throttle_download_kbps: clampInt(captureDraft.value.throttle_download_kbps, 0, 100000, 0),
    throttle_upload_kbps: clampInt(captureDraft.value.throttle_upload_kbps, 0, 100000, 0),
  }
  const ok = await capture.updateSettings(sanitized)
  if (!ok && capture.lastError) {
    errorMessage.value = formatHostError(capture.lastError, workbench.locale)
    return
  }
  syncCaptureDraft()
  statusMessage.value = t('capture.toast.settingsSaved')
  if (sanitized.upstream_proxy_mode === 'manual' && sanitized.manual_upstream_proxy?.trim()) {
    const manualUrl = sanitized.manual_upstream_proxy.trim()
    try {
      const probe = await capture.probeUpstreamProxy(manualUrl)
      if (!probe.reachable) {
        upstreamProbeWarning.value = t('capture.settings.upstreamUnreachableWarn', {
          proxy: probe.proxy_url ?? manualUrl,
          error: probe.error ?? 'Connection refused',
        })
      }
    } catch {
      // Non-blocking warning probe after save.
    }
  }
}

async function handleTestUpstream(): Promise<void> {
  const target =
    captureDraft.value.upstream_proxy_mode === 'manual'
      ? (captureDraft.value.manual_upstream_proxy?.trim() ?? '')
      : (detectedUpstream.value?.trim() ?? '')
  if (!target || upstreamProbeBusy.value) return
  statusMessage.value = ''
  errorMessage.value = ''
  upstreamProbeWarning.value = ''
  upstreamProbeBusy.value = true
  try {
    const probe = await capture.probeUpstreamProxy(target)
    const label = probe.proxy_url ?? target
    if (probe.reachable) {
      statusMessage.value = t('capture.settings.upstreamReachableOk', { proxy: label })
    } else {
      upstreamProbeWarning.value = t('capture.settings.upstreamUnreachableWarn', {
        proxy: label,
        error: probe.error ?? 'Connection refused',
      })
    }
  } catch (err: unknown) {
    errorMessage.value = formatHostError(err, workbench.locale)
  } finally {
    upstreamProbeBusy.value = false
  }
}

async function handleDetectUpstream(): Promise<void> {
  statusMessage.value = ''
  errorMessage.value = ''
  upstreamProbeWarning.value = ''
  capture.clearError()
  const found = await capture.detectUpstreamProxy()
  if (capture.lastError) {
    errorMessage.value = formatHostError(capture.lastError, workbench.locale)
    return
  }
  detectedUpstream.value = found
  if (!found) {
    statusMessage.value = t('capture.sysProxy.noUpstreamDetected')
    return
  }
  try {
    const probe = await capture.probeUpstreamProxy(found)
    if (probe.reachable) {
      statusMessage.value = t('capture.sysProxy.detectedUpstream', { proxy: found })
    } else {
      upstreamProbeWarning.value = t('capture.settings.upstreamUnreachableWarn', {
        proxy: found,
        error: probe.error ?? 'Connection refused',
      })
    }
  } catch {
    statusMessage.value = t('capture.sysProxy.detectedUpstream', { proxy: found })
  }
}

function addLocalDomain(kind: 'whitelist' | 'blacklist' | 'bypass'): void {
  const inputRef = kind === 'whitelist' ? whitelistInput : kind === 'blacklist' ? blacklistInput : bypassInput
  const val = inputRef.value.trim()
  if (!val) return
  const key = kind === 'whitelist' ? 'decrypt_whitelist' : kind === 'blacklist' ? 'decrypt_blacklist' : 'bypass_domains'
  if (!captureDraft.value[key].includes(val)) {
    captureDraft.value[key].push(val)
  }
  inputRef.value = ''
}

function removeLocalDomain(kind: 'whitelist' | 'blacklist' | 'bypass', domain: string): void {
  const key = kind === 'whitelist' ? 'decrypt_whitelist' : kind === 'blacklist' ? 'decrypt_blacklist' : 'bypass_domains'
  captureDraft.value[key] = captureDraft.value[key].filter((d) => d !== domain)
}

function importPinningSuggestions(): void {
  const merged = new Set([...captureDraft.value.decrypt_blacklist, ...suggestedPinningDomains()])
  captureDraft.value.decrypt_blacklist = Array.from(merged)
}

async function handleSaveSecret(): Promise<void> {
  const scope = secretScope.value.trim()
  const key = newSecretKey.value.trim()
  const val = newSecretValue.value
  if (!scope || !key || !val || secretBusy.value) return

  statusMessage.value = ''
  errorMessage.value = ''
  secretBusy.value = true
  try {
    const fallbackActive = await workspace.setSecretValue(scope, key, val)
    if (workspace.lastError) {
      errorMessage.value = formatHostError(workspace.lastError, workbench.locale)
      return
    }
    if (platformInfo.value) {
      platformInfo.value = { ...platformInfo.value, keyring_fallback_active: fallbackActive }
    }
    newSecretKey.value = ''
    statusMessage.value = t('settings.secretSavedToast')
  } finally {
    newSecretValue.value = ''
    secretBusy.value = false
  }
}

async function handleDeleteSecret(key: string): Promise<void> {
  const scope = secretScope.value.trim()
  if (!scope || secretBusy.value) return
  statusMessage.value = ''
  errorMessage.value = ''
  secretBusy.value = true
  try {
    const ok = await workspace.deleteSecretValue(scope, key)
    if (!ok && workspace.lastError) {
      errorMessage.value = formatHostError(workspace.lastError, workbench.locale)
      return
    }
    statusMessage.value = t('settings.secretDeletedToast')
  } finally {
    secretBusy.value = false
  }
}

watch(
  () => captureDraft.value.upstream_proxy_mode,
  (mode) => {
    if (mode === 'direct') {
      upstreamProbeWarning.value = ''
    }
  },
)

watch(
  () => workbench.settingsModalOpen,
  (open) => {
    if (open) {
      void loadPlatformAndSecrets()
    } else {
      newSecretValue.value = ''
    }
  },
)

watch(
  () => workbench.settingsModalTab,
  () => {
    if (settingsBodyRef.value) {
      settingsBodyRef.value.scrollTop = 0
    }
  },
)

watch(
  () => capture.settings,
  () => {
    if (workbench.settingsModalOpen && !captureDraftDirty.value) {
      syncCaptureDraft()
    }
  },
)

function handleKeyDown(event: KeyboardEvent): void {
  if (workbench.settingsModalOpen && !capture.hasOpenModal && event.key === 'Escape') {
    closeModal()
  }
}

onMounted(() => document.addEventListener('keydown', handleKeyDown))
onBeforeUnmount(() => {
  newSecretValue.value = ''
  document.removeEventListener('keydown', handleKeyDown)
})
</script>

<template>
  <Teleport to="body">
    <Transition name="sm-modal">
      <div
        v-if="workbench.settingsModalOpen"
        class="sm-modal-backdrop"
        role="dialog"
        aria-modal="true"
        :aria-label="t('settings.title')"
        @mousedown.self="closeModal"
      >
        <div class="sm-modal-card settings-card">
          <div class="sm-modal-header">
            <h2 class="sm-modal-title">
              <Settings :size="16" class="title-icon" aria-hidden="true" />
              <span>{{ t('settings.title') }}</span>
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

          <div class="settings-shell">
            <nav class="settings-nav" role="tablist">
              <button
                v-for="tab in navTabs"
                :key="tab.id"
                type="button"
                role="tab"
                class="settings-nav-btn"
                :class="{ 'is-active': workbench.settingsModalTab === tab.id }"
                :aria-selected="workbench.settingsModalTab === tab.id"
                @click="workbench.setSettingsModalTab(tab.id)"
              >
                <Settings v-if="tab.id === 'general'" :size="14" aria-hidden="true" />
                <Radar v-else-if="tab.id === 'capture'" :size="14" aria-hidden="true" />
                <KeyRound v-else-if="tab.id === 'keychain'" :size="14" aria-hidden="true" />
                <Keyboard v-else :size="14" aria-hidden="true" />
                <span>{{ tab.label }}</span>
              </button>
            </nav>

            <div ref="settingsBodyRef" class="sm-modal-body settings-body sm-scroll">
              <div v-if="errorMessage" class="sm-alert sm-alert--danger" role="alert">
                <span>{{ errorMessage }}</span>
              </div>
              <div v-else-if="statusMessage" class="sm-alert sm-alert--success">
                <CheckCircle2 :size="14" class="alert-icon" aria-hidden="true" />
                <span>{{ statusMessage }}</span>
              </div>

              <!-- Tab 1: General -->
              <template v-if="workbench.settingsModalTab === 'general'">
                <section class="settings-section">
                  <div class="setting-row">
                    <div class="setting-label">{{ t('settings.theme') }}</div>
                    <div class="segmented">
                      <button
                        type="button"
                        class="seg-btn"
                        :class="{ 'is-active': workbench.theme === 'dark' }"
                        @click="handleSetTheme('dark')"
                      >
                        <Moon :size="13" aria-hidden="true" />
                        <span>{{ t('settings.themeDark') }}</span>
                      </button>
                      <button
                        type="button"
                        class="seg-btn"
                        :class="{ 'is-active': workbench.theme === 'light' }"
                        @click="handleSetTheme('light')"
                      >
                        <Sun :size="13" aria-hidden="true" />
                        <span>{{ t('settings.themeLight') }}</span>
                      </button>
                    </div>
                  </div>

                  <div class="setting-row">
                    <div class="setting-label">{{ t('settings.language') }}</div>
                    <div class="segmented">
                      <button
                        type="button"
                        class="seg-btn"
                        :class="{ 'is-active': workbench.locale === 'zh-CN' }"
                        @click="handleSetLocale('zh-CN')"
                      >
                        {{ t('settings.localeZh') }}
                      </button>
                      <button
                        type="button"
                        class="seg-btn"
                        :class="{ 'is-active': workbench.locale === 'en-US' }"
                        @click="handleSetLocale('en-US')"
                      >
                        {{ t('settings.localeEn') }}
                      </button>
                    </div>
                  </div>

                  <div class="setting-row">
                    <div class="setting-label">{{ t('settings.closeBehaviorTitle') }}</div>
                    <div class="segmented">
                      <button
                        type="button"
                        class="seg-btn"
                        :class="{ 'is-active': minimizeToTray }"
                        @click="handleCloseBehaviorChange(true)"
                      >
                        {{ t('settings.closeBehaviorMinimize') }}
                      </button>
                      <button
                        type="button"
                        class="seg-btn"
                        :class="{ 'is-active': !minimizeToTray }"
                        @click="handleCloseBehaviorChange(false)"
                      >
                        {{ t('settings.closeBehaviorQuit') }}
                      </button>
                    </div>
                  </div>
                </section>

                <section class="settings-section">
                  <div class="setting-row">
                    <div class="setting-label">{{ t('settings.platformOs') }}</div>
                    <div class="platform-right">
                      <span class="platform-pill sm-mono">
                        {{ platformInfo?.os ?? 'desktop' }}
                      </span>
                      <button type="button" class="sm-btn sm-btn--sm" @click="handleOpenLogsDir">
                        <FolderOpen :size="13" aria-hidden="true" />
                        <span>{{ t('settings.openLogsDir') }}</span>
                      </button>
                    </div>
                  </div>

                  <div
                    v-if="platformInfo"
                    class="sm-alert"
                    :class="platformInfo.keyring_fallback_active ? 'sm-alert--warning' : 'sm-alert--success'"
                  >
                    <ShieldAlert v-if="platformInfo.keyring_fallback_active" :size="15" class="alert-icon" aria-hidden="true" />
                    <ShieldCheck v-else :size="15" class="alert-icon" aria-hidden="true" />
                    <span>
                      {{
                        platformInfo.keyring_fallback_active
                          ? t('settings.keyringFallback')
                          : t('settings.keyringNative')
                      }}
                    </span>
                  </div>
                </section>
              </template>

              <!-- Tab 2: Traffic Capture Proxy -->
              <template v-else-if="workbench.settingsModalTab === 'capture'">
                <section class="settings-section">
                  <h3 class="section-title">{{ t('capture.settings.sectionProxy') }}</h3>
                  <div class="setting-row">
                    <label class="setting-label">{{ t('capture.settings.portLabel') }}</label>
                    <div class="inline-row">
                      <input v-model.number="captureDraft.port" type="number" min="1024" max="65535" class="sm-input sm-mono port-box" />
                      <button type="button" class="sm-btn sm-btn--sm" :disabled="capture.busy" @click="handleSaveCaptureSettings">
                        {{ t('capture.settings.portSaveBtn') }}
                      </button>
                    </div>
                  </div>

                  <label class="check-row">
                    <input v-model="captureDraft.auto_system_proxy" type="checkbox" />
                    <span>{{ t('capture.settings.autoSystemProxyLabel') }}</span>
                  </label>
                  <label class="check-row">
                    <input v-model="captureDraft.capture_loopback" type="checkbox" />
                    <span>{{ t('capture.settings.captureLoopbackLabel') }}</span>
                  </label>
                  <label class="check-row">
                    <input
                      type="checkbox"
                      :checked="captureDraft.bind_host === '0.0.0.0'"
                      @change="captureDraft.bind_host = ($event.target as HTMLInputElement).checked ? '0.0.0.0' : '127.0.0.1'"
                    />
                    <span>{{ t('capture.settings.lanBindLabel') }}</span>
                  </label>

                  <div class="setting-row">
                    <span class="setting-label">{{ t('capture.settings.upstreamModeLabel') }}</span>
                    <SmSelect
                      class="wide-select"
                      :model-value="captureDraft.upstream_proxy_mode"
                      :options="upstreamOptions"
                      :menu-min-width="200"
                      @change="captureDraft.upstream_proxy_mode = $event as UpstreamProxyMode"
                    />
                  </div>
                  <div v-if="captureDraft.upstream_proxy_mode === 'manual'" class="form-field">
                    <input
                      v-model="captureDraft.manual_upstream_proxy"
                      type="text"
                      class="sm-input sm-mono"
                      :placeholder="t('capture.settings.upstreamManualPlaceholder')"
                    />
                    <span class="section-hint">{{ t('capture.settings.upstreamSecretHint') }}</span>
                  </div>
                  <div class="inline-row">
                    <button type="button" class="sm-btn sm-btn--sm" @click="handleDetectUpstream">
                      {{ t('capture.settings.detectUpstreamBtn') }}
                    </button>
                    <button
                      v-if="(captureDraft.upstream_proxy_mode === 'manual' && captureDraft.manual_upstream_proxy?.trim()) || detectedUpstream"
                      type="button"
                      class="sm-btn sm-btn--sm"
                      :disabled="upstreamProbeBusy"
                      @click="handleTestUpstream"
                    >
                      {{ t('capture.settings.testUpstreamBtn') }}
                    </button>
                    <span v-if="detectedUpstream" class="section-hint sm-mono">
                      {{ t('capture.sysProxy.detectedUpstream', { proxy: detectedUpstream }) }}
                    </span>
                  </div>
                  <p v-if="upstreamProbeWarning" class="upstream-probe-warn" role="alert">
                    {{ upstreamProbeWarning }}
                  </p>
                </section>

                <section class="settings-section">
                  <div class="section-header">
                    <h3 class="section-title">{{ t('capture.settings.sectionHttps') }}</h3>
                    <button type="button" class="sm-btn sm-btn--sm" @click="capture.certGuideOpen = true">
                      {{ t('capture.cert.exportBtn') }}
                    </button>
                  </div>

                  <div class="setting-row">
                    <span class="setting-label">{{ t('capture.settings.decryptModeLabel') }}</span>
                    <SmSelect
                      class="wide-select"
                      :model-value="captureDraft.https_decrypt_mode"
                      :options="decryptModeOptions"
                      :menu-min-width="200"
                      @change="captureDraft.https_decrypt_mode = $event as HttpsDecryptMode"
                    />
                  </div>

                  <div class="domain-block">
                    <div class="domain-head">
                      <span class="field-label">{{ t('capture.settings.blacklistTitle') }}</span>
                      <button type="button" class="sm-btn sm-btn--ghost sm-btn--sm" @click="importPinningSuggestions">
                        {{ t('capture.settings.importPinningBtn') }}
                      </button>
                    </div>
                    <div class="inline-row">
                      <input v-model="blacklistInput" type="text" class="sm-input sm-mono grow-input" :placeholder="t('capture.settings.domainPlaceholder')" @keydown.enter.prevent="addLocalDomain('blacklist')" />
                      <button type="button" class="sm-btn sm-btn--sm" @click="addLocalDomain('blacklist')">
                        <Plus :size="12" aria-hidden="true" />
                        <span>{{ t('capture.settings.addDomainBtn') }}</span>
                      </button>
                    </div>
                    <div class="chip-wrap">
                      <button v-for="d in captureDraft.decrypt_blacklist" :key="d" type="button" class="scope-chip sm-mono" @click="removeLocalDomain('blacklist', d)">
                        <span>{{ d }}</span>
                        <span>×</span>
                      </button>
                    </div>
                  </div>

                  <div class="domain-block">
                    <span class="field-label">{{ t('capture.settings.whitelistTitle') }}</span>
                    <div class="inline-row">
                      <input v-model="whitelistInput" type="text" class="sm-input sm-mono grow-input" :placeholder="t('capture.settings.domainPlaceholder')" @keydown.enter.prevent="addLocalDomain('whitelist')" />
                      <button type="button" class="sm-btn sm-btn--sm" @click="addLocalDomain('whitelist')">
                        <Plus :size="12" aria-hidden="true" />
                        <span>{{ t('capture.settings.addDomainBtn') }}</span>
                      </button>
                    </div>
                    <div class="chip-wrap">
                      <button v-for="d in captureDraft.decrypt_whitelist" :key="d" type="button" class="scope-chip sm-mono" @click="removeLocalDomain('whitelist', d)">
                        <span>{{ d }}</span>
                        <span>×</span>
                      </button>
                    </div>
                  </div>

                  <div class="domain-block">
                    <span class="field-label">{{ t('capture.settings.bypassTitle') }}</span>
                    <div class="inline-row">
                      <input v-model="bypassInput" type="text" class="sm-input sm-mono grow-input" :placeholder="t('capture.settings.domainPlaceholder')" @keydown.enter.prevent="addLocalDomain('bypass')" />
                      <button type="button" class="sm-btn sm-btn--sm" @click="addLocalDomain('bypass')">
                        <Plus :size="12" aria-hidden="true" />
                        <span>{{ t('capture.settings.addDomainBtn') }}</span>
                      </button>
                    </div>
                    <div class="chip-wrap">
                      <button v-for="d in captureDraft.bypass_domains" :key="d" type="button" class="scope-chip sm-mono" @click="removeLocalDomain('bypass', d)">
                        <span>{{ d }}</span>
                        <span>×</span>
                      </button>
                    </div>
                  </div>

                  <label class="check-row">
                    <input v-model="captureDraft.auto_bypass_https_when_ca_untrusted" type="checkbox" />
                    <span>{{ t('capture.settings.autoBypassUntrustedLabel') }}</span>
                  </label>

                  <label class="check-row">
                    <input v-model="captureDraft.allow_insecure_upstream" type="checkbox" />
                    <span>{{ t('capture.settings.allowInsecureLabel') }}</span>
                  </label>

                  <div class="setting-row">
                    <span class="setting-label">{{ t('capture.settings.spkiFingerprintLabel') }}</span>
                    <code class="sm-mono section-hint break-all">{{ capture.caInfo?.spki_sha256_base64 || '—' }}</code>
                  </div>
                </section>

                <section class="settings-section">
                  <h3 class="section-title">{{ t('capture.settings.sectionThrottle') }}</h3>
                  <div class="setting-row">
                    <span class="setting-label">{{ t('capture.settings.throttleProfileLabel') }}</span>
                    <SmSelect
                      class="wide-select"
                      :model-value="captureDraft.throttle_profile"
                      :options="throttleProfileOptions"
                      :menu-min-width="180"
                      @change="captureDraft.throttle_profile = $event as typeof captureDraft.throttle_profile"
                    />
                  </div>
                  <p class="section-hint">{{ t('capture.settings.throttleCustomOnlyHint') }}</p>
                  <div class="setting-row">
                    <span class="setting-label">{{ t('capture.settings.throttleLatencyLabel') }}</span>
                    <input v-model.number="captureDraft.throttle_latency_ms" type="number" min="0" max="10000" class="sm-input sm-mono port-box" />
                  </div>
                  <div class="setting-row">
                    <span class="setting-label">{{ t('capture.settings.throttleDownLabel') }}</span>
                    <input v-model.number="captureDraft.throttle_download_kbps" type="number" min="0" max="100000" class="sm-input sm-mono port-box" />
                  </div>
                  <div class="setting-row">
                    <span class="setting-label">{{ t('capture.settings.throttleUpLabel') }}</span>
                    <input v-model.number="captureDraft.throttle_upload_kbps" type="number" min="0" max="100000" class="sm-input sm-mono port-box" />
                  </div>
                  <label class="check-row">
                    <input v-model="captureDraft.identify_client_app" type="checkbox" />
                    <span>{{ t('capture.settings.identifyClientAppLabel') }}</span>
                  </label>
                  <div class="domain-block">
                    <div class="domain-head">
                      <span class="field-label">{{ t('capture.settings.hiddenHostsTitle') }}</span>
                      <button
                        v-if="(captureDraft.hidden_hosts ?? []).length > 0"
                        type="button"
                        class="sm-btn sm-btn--ghost sm-btn--sm"
                        @click="captureDraft.hidden_hosts = []"
                      >
                        {{ t('capture.settings.clearHiddenHostsBtn') }}
                      </button>
                    </div>
                    <p v-if="(captureDraft.hidden_hosts ?? []).length === 0" class="section-hint">
                      {{ t('capture.settings.hiddenHostsEmpty') }}
                    </p>
                    <div v-else class="chip-wrap">
                      <button
                        v-for="h in captureDraft.hidden_hosts"
                        :key="h"
                        type="button"
                        class="scope-chip sm-mono"
                        @click="captureDraft.hidden_hosts = captureDraft.hidden_hosts.filter((x) => x !== h)"
                      >
                        <span>{{ h }}</span>
                        <span>×</span>
                      </button>
                    </div>
                  </div>
                  <div class="domain-block">
                    <div class="domain-head">
                      <span class="field-label">{{ t('capture.settings.hiddenAppsTitle') }}</span>
                      <button
                        v-if="(captureDraft.hidden_apps ?? []).length > 0"
                        type="button"
                        class="sm-btn sm-btn--ghost sm-btn--sm"
                        @click="captureDraft.hidden_apps = []"
                      >
                        {{ t('capture.settings.clearHiddenAppsBtn') }}
                      </button>
                    </div>
                    <p v-if="(captureDraft.hidden_apps ?? []).length === 0" class="section-hint">
                      {{ t('capture.settings.hiddenAppsEmpty') }}
                    </p>
                    <div v-else class="chip-wrap">
                      <button
                        v-for="a in captureDraft.hidden_apps"
                        :key="a"
                        type="button"
                        class="scope-chip sm-mono"
                        @click="captureDraft.hidden_apps = (captureDraft.hidden_apps ?? []).filter((x) => x !== a)"
                      >
                        <span>{{ a === '__unknown__' ? t('capture.app.unknown') : a }}</span>
                        <span>×</span>
                      </button>
                    </div>
                  </div>
                </section>

                <section class="settings-section">
                  <h3 class="section-title">{{ t('capture.settings.sectionBreakpoint') }}</h3>
                  <div class="setting-row">
                    <span class="setting-label">{{ t('capture.settings.bpScopeLabel') }}</span>
                    <SmSelect
                      class="small-select"
                      :model-value="captureDraft.breakpoint_scope"
                      :options="bpScopeOptions"
                      :menu-min-width="220"
                      @change="captureDraft.breakpoint_scope = $event as BreakpointScope"
                    />
                  </div>
                  <label class="check-row">
                    <input v-model="captureDraft.breakpoint_skip_static_assets" type="checkbox" />
                    <span>{{ t('capture.settings.bpSkipStaticLabel') }}</span>
                  </label>
                  <div class="setting-row">
                    <span class="setting-label">{{ t('capture.settings.bpTimeoutLabel') }}</span>
                    <input v-model.number="captureDraft.breakpoint_timeout_secs" type="number" min="15" max="600" class="sm-input sm-mono port-box" />
                  </div>
                  <div class="setting-row">
                    <span class="setting-label">{{ t('capture.settings.bpMaxBodyLabel') }}</span>
                    <SmSelect
                      class="small-select"
                      :model-value="String(captureDraft.breakpoint_max_body_bytes)"
                      :options="bpBodyOptions"
                      :menu-min-width="110"
                      @change="captureDraft.breakpoint_max_body_bytes = Number($event)"
                    />
                  </div>
                  <label class="check-row">
                    <input v-model="captureDraft.replay_skip_breakpoints" type="checkbox" />
                    <span>{{ t('capture.settings.replaySkipBpLabel') }}</span>
                  </label>
                </section>

                <section class="settings-section">
                  <h3 class="section-title">{{ t('capture.settings.sectionStorage') }}</h3>
                  <div class="setting-row">
                    <span class="setting-label">{{ t('capture.settings.memoryWindowLabel') }}</span>
                    <SmSelect
                      class="small-select"
                      :model-value="String(captureDraft.memory_window_limit)"
                      :options="memoryWindowOptions"
                      :menu-min-width="110"
                      @change="captureDraft.memory_window_limit = Number($event)"
                    />
                  </div>
                  <div class="setting-row">
                    <span class="setting-label">{{ t('capture.settings.sqliteMaxLabel') }}</span>
                    <SmSelect
                      class="small-select"
                      :model-value="String(captureDraft.sqlite_max_entries)"
                      :options="sqliteMaxOptions"
                      :menu-min-width="110"
                      @change="captureDraft.sqlite_max_entries = Number($event)"
                    />
                  </div>
                  <div class="setting-row">
                    <span class="setting-label">{{ t('capture.settings.previewMaxLabel') }}</span>
                    <SmSelect
                      class="small-select"
                      :model-value="String(captureDraft.body_preview_max_bytes)"
                      :options="previewLimitOptions"
                      :menu-min-width="110"
                      @change="captureDraft.body_preview_max_bytes = Number($event)"
                    />
                  </div>
                  <label class="check-row">
                    <input v-model="captureDraft.clear_on_exit" type="checkbox" />
                    <span>{{ t('capture.settings.clearOnExitLabel') }}</span>
                  </label>
                  <label class="check-row">
                    <input v-model="captureDraft.redact_sensitive_on_export" type="checkbox" />
                    <span>{{ t('capture.settings.redactOnExportLabel') }}</span>
                  </label>

                  <div class="save-bar">
                    <button type="button" class="sm-btn sm-btn--primary sm-btn--sm" :disabled="capture.busy" @click="handleSaveCaptureSettings">
                      <Save :size="12" aria-hidden="true" />
                      <span>{{ t('capture.settings.saveSettingsBtn') }}</span>
                    </button>
                  </div>
                </section>
              </template>

              <!-- Tab 3: Keychain Secrets -->
              <template v-else-if="workbench.settingsModalTab === 'keychain'">
                <section class="settings-section">
                  <div class="section-header">
                    <h3 class="section-title">
                      <KeyRound :size="14" class="title-icon" aria-hidden="true" />
                      <span>{{ t('settings.keyringTitle') }}</span>
                    </h3>
                    <button
                      type="button"
                      class="sm-btn sm-btn--ghost sm-btn--sm"
                      :disabled="secretBusy"
                      @click="refreshCurrentScope()"
                    >
                      <RefreshCw :size="12" aria-hidden="true" />
                      <span>{{ t('workbench.refreshList') }}</span>
                    </button>
                  </div>
                  <p class="section-hint">{{ t('settings.secretZeroEchoHint') }}</p>

                  <div class="form-field">
                    <label class="field-label" for="sm-secret-scope">
                      {{ t('settings.secretScopeLabel') }}
                    </label>
                    <div class="scope-input-row">
                      <input
                        id="sm-secret-scope"
                        v-model="secretScope"
                        type="text"
                        class="sm-input sm-mono scope-input"
                        :placeholder="t('settings.secretScopePlaceholder')"
                        @keydown.enter.prevent="refreshCurrentScope()"
                      />
                      <button
                        type="button"
                        class="sm-btn sm-btn--sm"
                        :disabled="secretBusy || !secretScope.trim()"
                        @click="refreshCurrentScope()"
                      >
                        {{ t('logs.refresh') }}
                      </button>
                    </div>
                  </div>

                  <div v-if="quickScopes.length > 0" class="quick-scopes">
                    <span class="quick-scopes-label">{{ t('settings.secretScopeQuickPick') }}:</span>
                    <button
                      v-for="chip in quickScopes"
                      :key="chip.scope"
                      type="button"
                      class="scope-chip sm-mono"
                      :class="{ 'is-active': secretScope === chip.scope }"
                      @click="selectQuickScope(chip.scope)"
                    >
                      <span>{{ chip.label }}</span>
                      <span
                        v-if="chip.tag"
                        class="chip-tag"
                        :class="chip.tag === 'server' ? 'chip-tag--server' : 'chip-tag--local'"
                      >
                        {{ chip.tag.toUpperCase() }}
                      </span>
                    </button>
                  </div>

                  <div class="secret-keys-box">
                    <div v-if="currentScopeKeys.length === 0" class="secret-empty">
                      {{ t('settings.secretEmptyScope') }}
                    </div>
                    <div v-else class="secret-key-list">
                      <div v-for="keyName in currentScopeKeys" :key="keyName" class="secret-key-row">
                        <span class="secret-key-name sm-mono">{{ keyName }}</span>
                        <span class="secret-hidden-badge">{{ t('settings.secretStoredBadge') }}</span>
                        <button
                          type="button"
                          class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm danger-hover"
                          :disabled="secretBusy"
                          :title="t('env.delete')"
                          :aria-label="t('env.delete')"
                          @click="handleDeleteSecret(keyName)"
                        >
                          <Trash2 :size="13" />
                        </button>
                      </div>
                    </div>
                  </div>

                  <form class="secret-form" @submit.prevent="handleSaveSecret">
                    <div class="secret-form-grid">
                      <input
                        v-model="newSecretKey"
                        type="text"
                        class="sm-input sm-mono"
                        :placeholder="t('settings.secretKeyPlaceholder')"
                        :disabled="secretBusy"
                        autocomplete="off"
                      />
                      <input
                        v-model="newSecretValue"
                        type="password"
                        class="sm-input sm-mono"
                        :placeholder="t('settings.secretValuePlaceholder')"
                        :disabled="secretBusy"
                        autocomplete="new-password"
                      />
                    </div>
                    <div class="secret-form-footer">
                      <span class="secret-note">{{ t('settings.secretValueLabel') }}</span>
                      <button
                        type="submit"
                        class="sm-btn sm-btn--primary sm-btn--sm"
                        :disabled="secretBusy || !secretScope.trim() || !newSecretKey.trim() || !newSecretValue"
                      >
                        <KeyRound :size="12" aria-hidden="true" />
                        <span>{{ t('settings.secretSaveAction') }}</span>
                      </button>
                    </div>
                  </form>
                </section>
              </template>

              <!-- Tab 4: Shortcuts -->
              <template v-else>
                <section class="settings-section">
                  <h3 class="section-title">{{ t('settings.shortcutsTitle') }}</h3>
                  <div class="shortcut-grid">
                    <div v-for="item in shortcuts" :key="item.label" class="shortcut-row">
                      <span>{{ item.label }}</span>
                      <kbd class="sm-kbd">{{ item.keys }}</kbd>
                    </div>
                  </div>
                </section>
              </template>
            </div>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.settings-card {
  width: min(820px, calc(100vw - 48px));
  max-width: 820px;
  height: min(640px, calc(100vh - 48px));
  max-height: calc(100vh - 48px);
  display: flex;
  flex-direction: column;
}

.settings-card > .sm-modal-header {
  flex-shrink: 0;
}

.settings-shell {
  display: grid;
  grid-template-columns: 168px minmax(0, 1fr);
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

.settings-nav {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 8px;
  min-height: 0;
  overflow-y: auto;
  border-right: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
}

.settings-nav-btn {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 7px 10px;
  border: 0;
  border-radius: var(--sm-wb-radius-sm);
  background: transparent;
  color: var(--sm-wb-text-secondary);
  font-size: 12.5px;
  font-weight: 500;
  text-align: left;
  white-space: nowrap;
}

.settings-nav-btn:hover {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.settings-nav-btn.is-active {
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
  font-weight: 600;
}

.settings-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-height: 0;
  overflow-y: auto;
  scrollbar-gutter: stable;
}

.title-icon {
  color: var(--sm-wb-accent);
}

.alert-icon {
  flex-shrink: 0;
  margin-top: 2px;
}

.settings-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-bg);
}

.section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.section-title {
  margin: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.section-hint {
  margin: 0;
  font-size: 11.5px;
  color: var(--sm-wb-text-secondary);
}

.upstream-probe-warn {
  margin: 0;
  padding: 6px 8px;
  border-radius: var(--sm-wb-radius-xs);
  border: 1px solid var(--sm-warning-border);
  background: var(--sm-warning-soft);
  color: var(--sm-warning);
  font-size: 11.5px;
  line-height: 1.45;
}

.setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.setting-label {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--sm-wb-text-regular);
}

.inline-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.check-row {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  color: var(--sm-wb-text-regular);
  cursor: pointer;
}

.port-box {
  width: 96px;
  height: 28px;
}

.wide-select {
  min-width: 196px;
  height: 28px;
}

.small-select {
  min-width: 104px;
  height: 28px;
}

.grow-input {
  flex: 1 1 180px;
  min-width: 140px;
  height: 28px;
}

.domain-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--sm-wb-border-subtle);
}

.domain-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.chip-wrap {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.save-bar {
  display: flex;
  justify-content: flex-end;
  padding-top: 6px;
  border-top: 1px solid var(--sm-wb-border-subtle);
}

.segmented {
  display: inline-flex;
  padding: 2px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  gap: 2px;
}

.seg-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 10px;
  border: none;
  border-radius: var(--sm-wb-radius-xs);
  background: transparent;
  color: var(--sm-wb-text-secondary);
  font-size: 12px;
  font-weight: 500;
}

.seg-btn:hover {
  color: var(--sm-wb-text);
}

.seg-btn.is-active {
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
  font-weight: 600;
}

.platform-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.platform-pill {
  padding: 2px 8px;
  border-radius: var(--sm-wb-radius-xs);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  color: var(--sm-wb-text);
  font-size: 11.5px;
  text-transform: uppercase;
}

.form-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.field-label {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--sm-wb-text-secondary);
}

.scope-input-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.scope-input {
  flex: 1 1 auto;
  height: 28px;
}

.quick-scopes {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
}

.quick-scopes-label {
  font-size: 11px;
  color: var(--sm-wb-text-muted);
}

.scope-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 7px;
  border-radius: var(--sm-wb-radius-pill);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  color: var(--sm-wb-text-secondary);
  font-size: 11px;
}

.scope-chip:hover {
  border-color: var(--sm-wb-border-strong);
  color: var(--sm-wb-text);
}

.scope-chip.is-active {
  border-color: var(--sm-wb-accent-border);
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
}

.chip-tag {
  font-size: 9px;
  font-weight: 700;
}

.chip-tag--local {
  color: var(--sm-env-local-fg);
}

.chip-tag--server {
  color: var(--sm-env-server-fg);
}

.secret-keys-box {
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  padding: 8px;
}

.secret-empty {
  font-size: 12px;
  color: var(--sm-wb-text-muted);
  text-align: center;
  padding: 6px 0;
}

.secret-key-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.secret-key-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 8px;
  border-radius: var(--sm-wb-radius-xs);
  background: var(--sm-wb-bg);
}

.secret-key-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.secret-hidden-badge {
  margin-left: auto;
  font-size: 11px;
  color: var(--sm-wb-success);
}

.danger-hover:hover:not(:disabled) {
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
}

.secret-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.secret-form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.secret-form-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.secret-note {
  font-size: 11px;
  color: var(--sm-wb-text-muted);
}

.shortcut-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 8px;
}

.shortcut-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: var(--sm-wb-radius-xs);
  background: var(--sm-wb-panel);
  font-size: 12px;
  color: var(--sm-wb-text-regular);
}

@media (max-width: 680px) {
  .settings-shell {
    grid-template-columns: 1fr;
    grid-template-rows: auto minmax(0, 1fr);
  }
  .settings-nav {
    flex-direction: row;
    overflow-x: auto;
    overflow-y: hidden;
    border-right: 0;
    border-bottom: 1px solid var(--sm-wb-border);
  }
  .settings-nav-btn {
    width: auto;
  }
}
</style>

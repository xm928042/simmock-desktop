<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  CheckCircle2,
  FolderOpen,
  KeyRound,
  Moon,
  RefreshCw,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Trash2,
  X,
} from 'lucide-vue-next'
import { setLocale as setI18nLocale } from '../../i18n/index.ts'
import { hostClient } from '../../services/hostClient.ts'
import {
  useWorkbenchStore,
  type WorkbenchLocale,
  type WorkbenchTheme,
} from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type { PlatformInfo } from '../../types/host.ts'
import { formatHostError } from '../../utils/hostError.ts'
import { formatShortcut } from '../../utils/shortcut.ts'

const { t } = useI18n()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()

const platformInfo = ref<PlatformInfo | null>(null)
const minimizeToTray = ref(true)
const statusMessage = ref('')
const errorMessage = ref('')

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
])

function closeModal(): void {
  newSecretValue.value = ''
  workbench.setSettingsModalOpen(false)
}

async function loadPlatformAndSecrets(): Promise<void> {
  statusMessage.value = ''
  errorMessage.value = ''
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
    // Always wipe plaintext secret value from component memory immediately.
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
  () => workbench.settingsModalOpen,
  (open) => {
    if (open) {
      void loadPlatformAndSecrets()
    } else {
      newSecretValue.value = ''
    }
  },
)

function handleKeyDown(event: KeyboardEvent): void {
  if (workbench.settingsModalOpen && event.key === 'Escape') {
    closeModal()
  }
}

onMounted(() => {
  document.addEventListener('keydown', handleKeyDown)
})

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
            <Settings :size="16" class="title-icon" />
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

        <div class="sm-modal-body settings-body sm-scroll">
          <div v-if="errorMessage" class="sm-alert sm-alert--danger" role="alert">
            <span>{{ errorMessage }}</span>
          </div>
          <div v-else-if="statusMessage" class="sm-alert sm-alert--success">
            <CheckCircle2 :size="14" class="alert-icon" />
            <span>{{ statusMessage }}</span>
          </div>

          <!-- Appearance, Language & Close Behavior -->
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
                  <Moon :size="13" />
                  <span>{{ t('settings.themeDark') }}</span>
                </button>
                <button
                  type="button"
                  class="seg-btn"
                  :class="{ 'is-active': workbench.theme === 'light' }"
                  @click="handleSetTheme('light')"
                >
                  <Sun :size="13" />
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

          <!-- Runtime Platform & Logs -->
          <section class="settings-section">
            <div class="setting-row">
              <div class="setting-label">{{ t('settings.platformOs') }}</div>
              <div class="platform-right">
                <span class="platform-pill sm-mono">
                  {{ platformInfo?.os ?? 'desktop' }}
                </span>
                <button type="button" class="sm-btn sm-btn--sm" @click="handleOpenLogsDir">
                  <FolderOpen :size="13" />
                  <span>{{ t('settings.openLogsDir') }}</span>
                </button>
              </div>
            </div>

            <div
              v-if="platformInfo"
              class="sm-alert"
              :class="platformInfo.keyring_fallback_active ? 'sm-alert--warning' : 'sm-alert--success'"
            >
              <ShieldAlert
                v-if="platformInfo.keyring_fallback_active"
                :size="15"
                class="alert-icon"
              />
              <ShieldCheck v-else :size="15" class="alert-icon" />
              <span>
                {{
                  platformInfo.keyring_fallback_active
                    ? t('settings.keyringFallback')
                    : t('settings.keyringNative')
                }}
              </span>
            </div>
          </section>

          <!-- OS Keychain Credentials Manager -->
          <section class="settings-section">
            <div class="section-header">
              <h3 class="section-title">
                <KeyRound :size="14" class="title-icon" />
                <span>{{ t('settings.keyringTitle') }}</span>
              </h3>
              <button
                type="button"
                class="sm-btn sm-btn--ghost sm-btn--sm"
                :disabled="secretBusy"
                @click="refreshCurrentScope()"
              >
                <RefreshCw :size="12" />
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

            <!-- Stored Secret Key Names ONLY (Zero Plaintext Echo) -->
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

            <!-- Add / Update Secret Form -->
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
                  <KeyRound :size="12" />
                  <span>{{ t('settings.secretSaveAction') }}</span>
                </button>
              </div>
            </form>
          </section>

          <!-- Keyboard Shortcuts -->
          <section class="settings-section">
            <h3 class="section-title">{{ t('settings.shortcutsTitle') }}</h3>
            <div class="shortcut-grid">
              <div v-for="item in shortcuts" :key="item.label" class="shortcut-row">
                <span>{{ item.label }}</span>
                <kbd class="sm-kbd">{{ item.keys }}</kbd>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.settings-card {
  max-width: 640px;
}

.settings-body {
  gap: 16px;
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
</style>

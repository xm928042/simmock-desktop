<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowLeft,
  ArrowUpFromLine,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  GitCompare,
  KeyRound,
  Lock,
  RefreshCw,
  Save,
  Search,
  ShieldCheck,
  Trash2,
} from 'lucide-vue-next'
import { useSyncStore } from '../../stores/sync.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type {
  SyncAction,
  SyncConflictStatus,
  SyncItemDiff,
} from '../../types/host.ts'
import {
  parseSecretRefCandidates,
  parseSecretRefTarget,
} from '../../utils/envBankDraft.ts'
import { formatHostError } from '../../utils/hostError.ts'
import {
  computeLineDiff,
  extractSyncEntity,
  serializeSyncEntity,
  type SyncDiffLine,
} from '../../utils/syncDiff.ts'

type SyncFilterMode = 'all' | 'conflict' | 'push' | 'pull' | 'converged' | 'unchanged'

const { t } = useI18n()
const sync = useSyncStore()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()

const filterMode = ref<SyncFilterMode>('all')
const searchQuery = ref('')

// Inline Keyring Token Writer state (plaintext cleared immediately in finally / unmount)
const showTokenWriter = ref(false)
const tokenKeyName = ref('')
const tokenPlaintext = ref('')
const tokenBusy = ref(false)
const tokenNotice = ref('')
const tokenError = ref('')

const commitSuccessMessage = ref('')
const saveFirstError = ref('')

const serverSyncKeys = computed<string[]>(() => workspace.secretKeyCache['server-sync'] ?? [])

const parsedTokenTarget = computed(() => parseSecretRefTarget(sync.tokenSecretRef))

const tokenCandidates = computed(() => parseSecretRefCandidates(sync.tokenSecretRef))

const isReferencedTokenStored = computed<boolean>(() =>
  tokenCandidates.value.some((candidate) =>
    (workspace.secretKeyCache[candidate.scope] ?? []).includes(candidate.key),
  ),
)

const hasRemoteDiff = computed<boolean>(() => Boolean(sync.remoteProject))

const filteredItems = computed<SyncItemDiff[]>(() => {
  const items = sync.syncPlan?.items ?? []
  const q = searchQuery.value.trim().toLowerCase()

  return items.filter((item) => {
    if (filterMode.value === 'conflict' && item.status !== 'conflict') return false
    if (filterMode.value === 'push' && item.status !== 'local_modified') return false
    if (filterMode.value === 'pull' && item.status !== 'remote_modified') return false
    if (filterMode.value === 'converged' && item.status !== 'converged') return false
    if (filterMode.value === 'unchanged' && item.status !== 'unchanged') return false
    if (!q) return true
    return (
      item.entity_key.toLowerCase().includes(q) ||
      item.kind.toLowerCase().includes(q)
    )
  })
})

const selectedItem = computed<SyncItemDiff | null>(() => {
  const items = filteredItems.value
  if (items.length === 0) return null
  if (sync.selectedEntityKey) {
    const match = items.find((item) => item.entity_key === sync.selectedEntityKey)
    if (match) return match
  }
  return items[0] ?? null
})

const selectedResolution = computed(() => {
  if (!selectedItem.value) return undefined
  return sync.resolutions[selectedItem.value.entity_key]
})

const diffLines = computed<SyncDiffLine[]>(() => {
  const item = selectedItem.value
  if (!item || !sync.remoteProject) return []
  const localEntity = extractSyncEntity(workspace.snapshot?.project, item.entity_key)
  const remoteEntity = extractSyncEntity(sync.remoteProject, item.entity_key)
  return computeLineDiff(serializeSyncEntity(localEntity), serializeSyncEntity(remoteEntity))
})

function wipeTokenBuffer(): void {
  tokenPlaintext.value = ''
}

function toggleTokenWriter(): void {
  showTokenWriter.value = !showTokenWriter.value
  tokenNotice.value = ''
  tokenError.value = ''
  if (showTokenWriter.value) {
    const target = parsedTokenTarget.value
    if (target && target.scope === 'server-sync') {
      tokenKeyName.value = target.key
    } else {
      tokenKeyName.value = workspace.snapshot?.record.project_code || 'default'
    }
  } else {
    wipeTokenBuffer()
  }
}

function selectSavedTokenKey(keyName: string): void {
  sync.tokenSecretRef = `keychain://simmock/server-sync/${keyName}`
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

function isValidTokenKeyName(key: string): boolean {
  if (!key || key === '.' || key === '..') return false
  if (/[\/\\:]/.test(key) || key.includes('..') || CONTROL_CHAR_RE.test(key)) return false
  return true
}

async function handleSaveTokenSecret(): Promise<void> {
  const cleanKey = tokenKeyName.value.trim()
  const val = tokenPlaintext.value
  if (!val || tokenBusy.value) return
  if (!isValidTokenKeyName(cleanKey)) {
    tokenNotice.value = ''
    tokenError.value = t('sync.tokenKeyInvalid')
    return
  }

  tokenNotice.value = ''
  tokenError.value = ''
  tokenBusy.value = true
  try {
    await workspace.setSecretValue('server-sync', cleanKey, val)
    if (workspace.lastError) {
      tokenError.value = formatHostError(workspace.lastError, workbench.locale)
      return
    }
    sync.tokenSecretRef = `keychain://simmock/server-sync/${cleanKey}`
    tokenNotice.value = t('sync.tokenSavedMsg', { key: cleanKey })
  } finally {
    // Always wipe plaintext sync token immediately after save.
    wipeTokenBuffer()
    tokenBusy.value = false
  }
}

async function handleDeleteTokenKey(keyName: string): Promise<void> {
  if (tokenBusy.value) return
  tokenNotice.value = ''
  tokenError.value = ''
  tokenBusy.value = true
  try {
    const ok = await workspace.deleteSecretValue('server-sync', keyName)
    if (!ok && workspace.lastError) {
      tokenError.value = formatHostError(workspace.lastError, workbench.locale)
      return
    }
    tokenNotice.value = t('sync.tokenDeletedMsg', { key: keyName })
  } finally {
    tokenBusy.value = false
  }
}

async function handleSaveWorkspaceFirst(): Promise<void> {
  saveFirstError.value = ''
  const saved = await workspace.saveWorkspace()
  if (!saved && workspace.lastError) {
    saveFirstError.value = formatHostError(workspace.lastError, workbench.locale)
  }
}

async function handlePullAndCompare(): Promise<void> {
  commitSuccessMessage.value = ''
  saveFirstError.value = ''
  await sync.pullAndComputePlan()
}

async function handleRecomputePlan(): Promise<void> {
  commitSuccessMessage.value = ''
  await sync.recomputePlan()
}

async function handleIncludeLocalToggle(): Promise<void> {
  if (sync.remoteProject && !sync.isBusy) {
    await sync.recomputePlan()
  }
}

async function handleApplyPullAndResolutions(): Promise<void> {
  commitSuccessMessage.value = ''
  const snap = await sync.applyPullAndResolutions()
  if (snap) {
    commitSuccessMessage.value = t('sync.commitSuccessMsg')
  }
}

async function handlePushToServer(): Promise<void> {
  commitSuccessMessage.value = ''
  await sync.pushToServer()
}

function statusLabel(status: SyncConflictStatus): string {
  switch (status) {
    case 'unchanged':
      return t('sync.statusUnchanged')
    case 'local_modified':
      return t('sync.statusLocalModified')
    case 'remote_modified':
      return t('sync.statusRemoteModified')
    case 'converged':
      return t('sync.statusConverged')
    case 'conflict':
      return t('sync.statusConflict')
  }
}

function actionLabel(action: SyncAction): string {
  switch (action) {
    case 'skip':
      return t('sync.actionSkip')
    case 'push':
      return t('sync.actionPush')
    case 'pull':
      return t('sync.actionPull')
    case 'update_base':
      return t('sync.actionUpdateBase')
    case 'resolve_conflict':
      return t('sync.actionResolveConflict')
  }
}

function shortHash(hash?: string | null): string {
  if (!hash) return '—'
  return hash.length > 12 ? hash.slice(0, 12) : hash
}

function diffLineMarker(kind: SyncDiffLine['kind']): string {
  if (kind === 'added') return '+'
  if (kind === 'removed') return '-'
  return ' '
}

watch(
  () => workspace.activeWorkspaceId,
  (wsId) => {
    sync.syncFromActiveWorkspace()
    wipeTokenBuffer()
    commitSuccessMessage.value = ''
    saveFirstError.value = ''
    tokenNotice.value = ''
    tokenError.value = ''
    if (wsId) {
      void workspace.refreshSecretKeys('server-sync')
    }
  },
  { immediate: true },
)

watch(
  () => workbench.activeModule,
  (mod) => {
    if (mod === 'sync' && workspace.activeWorkspaceId) {
      void workspace.refreshSecretKeys('server-sync')
    }
  },
)

watch(
  tokenCandidates,
  (candidates) => {
    if (!workspace.activeWorkspaceId) return
    const scopes = new Set(candidates.map((item) => item.scope))
    for (const scope of scopes) {
      if (!(scope in workspace.secretKeyCache)) {
        void workspace.refreshSecretKeys(scope)
      }
    }
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  wipeTokenBuffer()
})
</script>

<template>
  <section class="sync-pane" data-testid="sync-workbench-pane">
    <!-- Empty State when no workspace is active -->
    <div v-if="!workspace.activeWorkspaceId" class="sync-empty-wrap">
      <div class="sm-empty-state sync-empty-card">
        <RefreshCw :size="26" class="sync-accent-icon" />
        <h2 class="sync-empty-title">{{ t('sync.noWorkspaceTitle') }}</h2>
        <p class="sync-empty-desc">{{ t('sync.noWorkspaceDesc') }}</p>
        <button
          type="button"
          class="sm-btn sm-btn--primary"
          @click="workbench.setActiveModule('collections')"
        >
          <ArrowLeft :size="14" />
          <span>{{ t('sync.backToCollections') }}</span>
        </button>
      </div>
    </div>

    <div v-else class="sync-shell">
      <!-- Connection & Action Header -->
      <header class="sync-header">
        <div class="sync-header-top">
          <div class="sync-title-block">
            <h2 class="sync-title">
              <GitCompare :size="16" class="sync-accent-icon" />
              <span>{{ t('sync.title') }}</span>
            </h2>
            <p class="sync-subtitle">{{ t('sync.subtitle') }}</p>
          </div>

          <div class="sync-action-bar">
            <button
              type="button"
              class="sm-btn sm-btn--primary"
              :disabled="
                sync.isBusy ||
                !sync.serverUrl.trim() ||
                !sync.projectId.trim() ||
                !sync.tokenSecretRef.trim()
              "
              data-testid="sync-pull-btn"
              @click="handlePullAndCompare"
            >
              <ArrowDownToLine :size="13" />
              <span>{{ sync.pulling ? t('sync.pullingBtn') : t('sync.pullCompareBtn') }}</span>
            </button>

            <button
              type="button"
              class="sm-btn"
              :disabled="!hasRemoteDiff || sync.isBusy"
              data-testid="sync-recompute-btn"
              @click="handleRecomputePlan"
            >
              <RefreshCw :size="13" />
              <span>{{ t('sync.recomputeBtn') }}</span>
            </button>

            <button
              type="button"
              class="sm-btn"
              :disabled="!sync.canApplyCommit"
              data-testid="sync-apply-commit-btn"
              @click="handleApplyPullAndResolutions"
            >
              <CheckCircle2 :size="13" />
              <span>
                {{ sync.committing ? t('sync.committingBtn') : t('sync.applyCommitBtn') }}
              </span>
            </button>

            <button
              type="button"
              class="sm-btn sm-btn--primary"
              :disabled="!sync.canPush"
              data-testid="sync-push-btn"
              @click="handlePushToServer"
            >
              <ArrowUpFromLine :size="13" />
              <span>{{ sync.pushing ? t('sync.pushingBtn') : t('sync.pushBtn') }}</span>
            </button>
          </div>
        </div>

        <div class="sync-conn-grid">
          <div class="sm-field">
            <label class="sm-field-label" for="sm-sync-url">{{ t('sync.serverUrlLabel') }}</label>
            <input
              id="sm-sync-url"
              v-model="sync.serverUrl"
              type="url"
              class="sm-input sm-mono"
              :placeholder="t('sync.serverUrlPlaceholder')"
            />
          </div>

          <div class="sm-field">
            <label class="sm-field-label" for="sm-sync-project">{{ t('sync.projectIdLabel') }}</label>
            <input
              id="sm-sync-project"
              v-model="sync.projectId"
              type="text"
              class="sm-input sm-mono"
              :placeholder="t('sync.projectIdPlaceholder')"
            />
          </div>

          <div class="sm-field sync-token-field">
            <div class="token-label-row">
              <label class="sm-field-label" for="sm-sync-token-ref">
                {{ t('sync.tokenRefLabel') }}
              </label>
              <span
                class="sm-pill-badge"
                :class="isReferencedTokenStored ? 'sm-pill-badge--success' : 'sm-pill-badge--warning'"
              >
                {{
                  isReferencedTokenStored ? t('sync.tokenStatusStored') : t('sync.tokenStatusMissing')
                }}
              </span>
            </div>
            <div class="token-ref-row">
              <input
                id="sm-sync-token-ref"
                v-model="sync.tokenSecretRef"
                type="text"
                class="sm-input sm-mono token-ref-input"
                :placeholder="t('sync.tokenRefPlaceholder')"
              />
              <button
                type="button"
                class="sm-btn sm-btn--sm"
                data-testid="sync-toggle-token-writer"
                @click="toggleTokenWriter"
              >
                <KeyRound :size="12" />
                <span>{{ t('sync.manageTokenBtn') }}</span>
                <ChevronUp v-if="showTokenWriter" :size="12" />
                <ChevronDown v-else :size="12" />
              </button>
            </div>
          </div>
        </div>

        <div class="sync-conn-footer">
          <label
            class="sm-checkbox-label"
            :title="t('sync.includeLocalEnvsHelp')"
          >
            <input
              v-model="sync.includeLocalEnvs"
              type="checkbox"
              class="sm-checkbox"
              @change="handleIncludeLocalToggle"
            />
            <span>{{ t('sync.includeLocalEnvsLabel') }}</span>
          </label>
          <span class="include-local-help">{{ t('sync.includeLocalEnvsHelp') }}</span>

          <div v-if="serverSyncKeys.length > 0" class="token-quick-picks">
            <span class="quick-pick-label">{{ t('sync.tokenQuickFill') }}:</span>
            <button
              v-for="keyName in serverSyncKeys"
              :key="keyName"
              type="button"
              class="token-chip sm-mono"
              :class="{
                'is-active':
                  sync.tokenSecretRef.trim() === `keychain://simmock/server-sync/${keyName}`,
              }"
              @click="selectSavedTokenKey(keyName)"
            >
              <span>{{ keyName }}</span>
            </button>
          </div>
        </div>

        <!-- Inline Expandable Keyring Token Writer -->
        <div v-if="showTokenWriter" class="token-writer-box">
          <div class="token-writer-header">
            <span class="sm-section-title">
              <ShieldCheck :size="13" class="sync-accent-icon" />
              <span>{{ t('sync.tokenWriterTitle') }}</span>
            </span>
          </div>

          <div v-if="tokenError" class="sm-alert sm-alert--danger" role="alert">
            <span>{{ tokenError }}</span>
          </div>
          <div v-else-if="tokenNotice" class="sm-alert sm-alert--success">
            <span>{{ tokenNotice }}</span>
          </div>

          <form class="token-writer-grid" @submit.prevent="handleSaveTokenSecret">
            <div class="sm-field">
              <label class="sm-field-label" for="sm-sync-token-key">{{ t('sync.tokenKeyLabel') }}</label>
              <input
                id="sm-sync-token-key"
                v-model="tokenKeyName"
                type="text"
                class="sm-input sm-mono"
                :placeholder="t('sync.tokenKeyPlaceholder')"
                :disabled="tokenBusy"
                autocomplete="off"
              />
            </div>
            <div class="sm-field">
              <label class="sm-field-label" for="sm-sync-token-val">{{ t('sync.tokenValueLabel') }}</label>
              <input
                id="sm-sync-token-val"
                v-model="tokenPlaintext"
                type="password"
                class="sm-input sm-mono"
                :placeholder="t('sync.tokenValuePlaceholder')"
                :disabled="tokenBusy"
                autocomplete="new-password"
              />
            </div>
            <div class="token-writer-submit">
              <button
                type="submit"
                class="sm-btn sm-btn--primary sm-btn--sm"
                :disabled="tokenBusy || !tokenKeyName.trim() || !tokenPlaintext"
                data-testid="sync-save-token-btn"
              >
                <KeyRound :size="12" />
                <span>{{ t('sync.tokenSaveBtn') }}</span>
              </button>
            </div>
          </form>

          <div v-if="serverSyncKeys.length > 0" class="token-saved-list">
            <div v-for="keyName in serverSyncKeys" :key="keyName" class="token-saved-chip">
              <span class="sm-mono">{{ keyName }}</span>
              <button
                type="button"
                class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm danger-hover"
                :title="t('env.delete')"
                :aria-label="t('env.delete')"
                :disabled="tokenBusy"
                @click="handleDeleteTokenKey(keyName)"
              >
                <Trash2 :size="12" />
              </button>
            </div>
          </div>
        </div>
      </header>

      <!-- Guardrails & Status Banners -->
      <div class="sync-banners">
        <div
          v-if="workspace.isDirty"
          class="sm-alert sm-alert--warning guardrail-banner"
          data-testid="sync-dirty-guardrail"
        >
          <AlertTriangle :size="15" class="alert-icon" />
          <div class="guardrail-copy">
            <strong>{{ t('sync.dirtyWarnTitle') }}</strong>
            <span>{{ t('sync.dirtyWarnDesc') }}</span>
            <span v-if="saveFirstError" class="guardrail-err">{{ saveFirstError }}</span>
          </div>
          <button
            type="button"
            class="sm-btn sm-btn--primary sm-btn--sm"
            :disabled="workspace.saving"
            data-testid="sync-save-first-btn"
            @click="handleSaveWorkspaceFirst"
          >
            <Save :size="12" />
            <span>{{ t('sync.saveWorkspaceFirstBtn') }}</span>
          </button>
        </div>

        <div
          v-if="!sync.isPlanCurrent && sync.syncPlan"
          class="sm-alert sm-alert--warning guardrail-banner"
          data-testid="sync-stale-guardrail"
        >
          <AlertTriangle :size="15" class="alert-icon" />
          <div class="guardrail-copy">
            <strong>{{ t('sync.stalePlanTitle') }}</strong>
            <span>{{ t('sync.stalePlanDesc') }}</span>
          </div>
          <button
            type="button"
            class="sm-btn sm-btn--sm"
            :disabled="!hasRemoteDiff || sync.isBusy"
            @click="handleRecomputePlan"
          >
            <RefreshCw :size="12" />
            <span>{{ t('sync.recomputeBtn') }}</span>
          </button>
        </div>

        <div v-if="sync.lastError" class="sm-alert sm-alert--danger" role="alert">
          <AlertTriangle :size="15" class="alert-icon" />
          <span>{{ formatHostError(sync.lastError, workbench.locale) }}</span>
        </div>

        <div
          v-if="sync.lastOutcome"
          class="sm-alert"
          :class="sync.lastOutcome.pushed ? 'sm-alert--success' : 'sm-alert--warning'"
        >
          <CheckCircle2 v-if="sync.lastOutcome.pushed" :size="15" class="alert-icon" />
          <AlertTriangle v-else :size="15" class="alert-icon" />
          <span>
            {{
              sync.lastOutcome.pushed
                ? t('sync.pushSuccessMsg', {
                    n: Object.keys(sync.lastOutcome.updated_base_hashes).length,
                  })
                : t('sync.pushBlockedMsg')
            }}
          </span>
        </div>

        <div v-if="commitSuccessMessage" class="sm-alert sm-alert--success">
          <CheckCircle2 :size="15" class="alert-icon" />
          <span>{{ commitSuccessMessage }}</span>
        </div>
      </div>

      <!-- Summary Metric Strip & Main Workbench Split -->
      <div v-if="!sync.syncPlan" class="sync-empty-wrap">
        <div class="sm-empty-state sync-empty-card">
          <GitCompare :size="26" class="sync-accent-icon" />
          <h3 class="sync-empty-title">{{ t('sync.noPlanTitle') }}</h3>
          <p class="sync-empty-desc">{{ t('sync.noPlanDesc') }}</p>
        </div>
      </div>

      <template v-else>
        <!-- Summary Strip -->
        <div class="sync-summary-strip">
          <div class="metric-cards">
            <button
              type="button"
              class="metric-card"
              :class="{ 'is-active': filterMode === 'unchanged' }"
              @click="filterMode = filterMode === 'unchanged' ? 'all' : 'unchanged'"
            >
              <span class="metric-label">{{ t('sync.metricUnchanged') }}</span>
              <span class="metric-val sm-mono">{{ sync.syncPlan.unchanged_count }}</span>
            </button>
            <button
              type="button"
              class="metric-card metric-card--push"
              :class="{ 'is-active': filterMode === 'push' }"
              @click="filterMode = filterMode === 'push' ? 'all' : 'push'"
            >
              <span class="metric-label">{{ t('sync.metricPush') }}</span>
              <span class="metric-val sm-mono">{{ sync.syncPlan.push_count }}</span>
            </button>
            <button
              type="button"
              class="metric-card metric-card--pull"
              :class="{ 'is-active': filterMode === 'pull' }"
              @click="filterMode = filterMode === 'pull' ? 'all' : 'pull'"
            >
              <span class="metric-label">{{ t('sync.metricPull') }}</span>
              <span class="metric-val sm-mono">{{ sync.syncPlan.pull_count }}</span>
            </button>
            <button
              type="button"
              class="metric-card metric-card--converged"
              :class="{ 'is-active': filterMode === 'converged' }"
              @click="filterMode = filterMode === 'converged' ? 'all' : 'converged'"
            >
              <span class="metric-label">{{ t('sync.metricConverged') }}</span>
              <span class="metric-val sm-mono">{{ sync.syncPlan.converged_count }}</span>
            </button>
            <button
              type="button"
              class="metric-card metric-card--conflict"
              :class="{ 'is-active': filterMode === 'conflict' }"
              @click="filterMode = filterMode === 'conflict' ? 'all' : 'conflict'"
            >
              <span class="metric-label">{{ t('sync.metricConflict') }}</span>
              <span class="metric-val sm-mono">{{ sync.syncPlan.conflict_count }}</span>
            </button>
          </div>

          <div v-if="sync.syncPlan.skipped_local_envs.length > 0" class="skipped-envs-strip">
            <span class="skipped-label">{{ t('sync.skippedLocalEnvsLabel') }}:</span>
            <span
              v-for="slug in sync.syncPlan.skipped_local_envs"
              :key="slug"
              class="sm-env-pill sm-env-pill--local"
            >
              {{ slug }}
            </span>
          </div>

          <div v-if="sync.syncPlan.conflict_count > 0" class="batch-resolve-bar">
            <span class="unresolved-text">
              {{ t('sync.unresolvedCount', { n: sync.unresolvedConflictKeys.length }) }}
            </span>
            <button
              type="button"
              class="sm-btn sm-btn--sm"
              data-testid="sync-resolve-all-local"
              @click="sync.resolveAllConflicts('keep_local')"
            >
              {{ t('sync.resolveAllKeepLocal') }}
            </button>
            <button
              type="button"
              class="sm-btn sm-btn--sm"
              data-testid="sync-resolve-all-remote"
              @click="sync.resolveAllConflicts('accept_remote')"
            >
              {{ t('sync.resolveAllAcceptRemote') }}
            </button>
          </div>
        </div>

        <!-- Filter & Split Body -->
        <div class="sync-filter-bar">
          <div class="filter-chips">
            <button
              v-for="mode in ['all', 'conflict', 'push', 'pull', 'converged', 'unchanged'] as const"
              :key="mode"
              type="button"
              class="filter-chip"
              :class="{ 'is-active': filterMode === mode }"
              @click="filterMode = mode"
            >
              {{
                mode === 'all'
                  ? t('sync.filterAll')
                  : mode === 'conflict'
                    ? t('sync.filterConflict')
                    : mode === 'push'
                      ? t('sync.filterPush')
                      : mode === 'pull'
                        ? t('sync.filterPull')
                        : mode === 'converged'
                          ? t('sync.filterConverged')
                          : t('sync.filterUnchanged')
              }}
            </button>
          </div>

          <div class="entity-search-box">
            <Search :size="13" class="search-icon" />
            <input
              v-model="searchQuery"
              type="text"
              class="sm-input entity-search-input"
              :placeholder="t('sync.searchEntityPlaceholder')"
            />
          </div>
        </div>

        <div class="sync-workspace-split">
          <!-- Left Entity List -->
          <aside class="sync-entity-list sm-scroll">
            <div v-if="filteredItems.length === 0" class="entity-list-empty">
              {{ t('sync.emptyFiltered') }}
            </div>

            <button
              v-for="item in filteredItems"
              :key="item.entity_key"
              type="button"
              class="sync-entity-row"
              :class="{ 'is-selected': selectedItem?.entity_key === item.entity_key }"
              @click="sync.selectedEntityKey = item.entity_key"
            >
              <div class="entity-row-top">
                <span class="sm-pill-badge">{{ item.kind }}</span>
                <span class="sm-pill-badge" :class="`sm-sync-pill--${item.status}`">
                  {{ statusLabel(item.status) }}
                </span>
                <span class="sm-pill-badge">{{ actionLabel(item.action) }}</span>
              </div>

              <div class="entity-key-line sm-mono truncate" :title="item.entity_key">
                {{ item.entity_key }}
              </div>

              <div
                v-if="item.status === 'conflict' || item.readonly_server_managed"
                class="entity-row-badges"
              >
                <span
                  v-if="item.status === 'conflict'"
                  class="sm-pill-badge"
                  :class="
                    sync.resolutions[item.entity_key] === 'keep_local'
                      ? 'sm-pill-badge--accent'
                      : sync.resolutions[item.entity_key] === 'accept_remote'
                        ? 'sm-pill-badge--success'
                        : 'sm-pill-badge--danger'
                  "
                >
                  {{
                    sync.resolutions[item.entity_key] === 'keep_local'
                      ? t('sync.choiceKeepLocal')
                      : sync.resolutions[item.entity_key] === 'accept_remote'
                        ? t('sync.choiceAcceptRemote')
                        : t('sync.choiceUnresolved')
                  }}
                </span>
                <span
                  v-if="item.readonly_server_managed"
                  class="sm-pill-badge sm-pill-badge--warning"
                >
                  <Lock :size="10" />
                  <span>{{ t('sync.serverPresetLockBadge') }}</span>
                </span>
              </div>
            </button>
          </aside>

          <!-- Right Diff Inspector -->
          <div class="sync-diff-inspector sm-scroll">
            <div v-if="!selectedItem" class="sm-empty-state">
              <span>{{ t('sync.selectEntityPrompt') }}</span>
            </div>

            <template v-else>
              <div class="inspector-header">
                <div class="inspector-title-row">
                  <span class="sm-pill-badge">{{ selectedItem.kind }}</span>
                  <code class="inspector-entity-key sm-mono">{{ selectedItem.entity_key }}</code>
                  <span class="sm-pill-badge" :class="`sm-sync-pill--${selectedItem.status}`">
                    {{ statusLabel(selectedItem.status) }}
                  </span>
                  <span class="sm-pill-badge">{{ actionLabel(selectedItem.action) }}</span>
                </div>

                <div class="hash-strip sm-mono">
                  <span :title="selectedItem.base_hash ?? ''">
                    {{ t('sync.hashBase') }}: {{ shortHash(selectedItem.base_hash) }}
                  </span>
                  <span :title="selectedItem.local_hash ?? ''">
                    {{ t('sync.hashLocal') }}: {{ shortHash(selectedItem.local_hash) }}
                  </span>
                  <span :title="selectedItem.remote_hash ?? ''">
                    {{ t('sync.hashRemote') }}: {{ shortHash(selectedItem.remote_hash) }}
                  </span>
                </div>
              </div>

              <div v-if="selectedItem.readonly_server_managed" class="sm-alert sm-alert--info">
                <Lock :size="14" class="alert-icon" />
                <span>{{ t('sync.serverPresetLockNotice') }}</span>
              </div>

              <div v-if="selectedItem.status === 'conflict'" class="conflict-resolution-bar">
                <button
                  type="button"
                  class="sm-btn"
                  :class="selectedResolution === 'keep_local' ? 'sm-btn--primary' : ''"
                  data-testid="sync-keep-local-btn"
                  @click="sync.setResolution(selectedItem.entity_key, 'keep_local')"
                >
                  {{ t('sync.keepLocalBtn') }}
                </button>
                <button
                  type="button"
                  class="sm-btn"
                  :class="selectedResolution === 'accept_remote' ? 'sm-btn--primary' : ''"
                  data-testid="sync-accept-remote-btn"
                  @click="sync.setResolution(selectedItem.entity_key, 'accept_remote')"
                >
                  {{ t('sync.acceptRemoteBtn') }}
                </button>
              </div>

              <div v-if="!hasRemoteDiff" class="sm-alert sm-alert--info">
                <span>{{ t('sync.diffNoRemotePayload') }}</span>
              </div>

              <div v-else-if="diffLines.length === 0" class="sm-empty-state diff-empty-box">
                <span>{{ t('sync.diffNoLines') }}</span>
              </div>

              <div v-else class="sm-diff-wrap">
                <table class="sm-diff-table">
                  <thead>
                    <tr>
                      <th class="sm-diff-ln">{{ t('sync.diffLocalHeader') }}</th>
                      <th class="sm-diff-ln">{{ t('sync.diffRemoteHeader') }}</th>
                      <th class="sm-diff-marker" />
                      <th>{{ t('sync.diffCodeHeader') }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr
                      v-for="(line, idx) in diffLines"
                      :key="idx"
                      :class="`sm-diff-row--${line.kind}`"
                    >
                      <td class="sm-diff-ln">{{ line.localLine ?? '' }}</td>
                      <td class="sm-diff-ln">{{ line.remoteLine ?? '' }}</td>
                      <td class="sm-diff-marker">{{ diffLineMarker(line.kind) }}</td>
                      <td class="sm-diff-code">{{ line.text }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </template>
          </div>
        </div>
      </template>
    </div>
  </section>
</template>

<style scoped>
.sync-pane {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--sm-wb-bg);
}

.sync-empty-wrap {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 28px;
}

.sync-empty-card {
  max-width: 480px;
  border: 1px solid var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-lg);
  background: var(--sm-wb-panel);
}

.sync-empty-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.sync-empty-desc {
  margin: 0;
  font-size: 12.5px;
  color: var(--sm-wb-text-secondary);
  line-height: 1.55;
}

.sync-shell {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.sync-header {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  flex-shrink: 0;
}

.sync-header-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.sync-title-block {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.sync-title {
  margin: 0;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 14.5px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.sync-subtitle {
  margin: 0;
  font-size: 11.5px;
  color: var(--sm-wb-text-secondary);
}

.sync-accent-icon {
  color: var(--sm-wb-accent);
  flex-shrink: 0;
}

.alert-icon {
  flex-shrink: 0;
  margin-top: 2px;
}

.sync-action-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.sync-conn-grid {
  display: grid;
  grid-template-columns: minmax(180px, 1.1fr) minmax(150px, 0.9fr) minmax(260px, 1.5fr);
  gap: 10px;
}

.token-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.token-ref-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.token-ref-input {
  flex: 1 1 auto;
  min-width: 0;
}

.sync-conn-footer {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}

.include-local-help {
  font-size: 11px;
  color: var(--sm-wb-text-muted);
}

.token-quick-picks {
  margin-left: auto;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
}

.quick-pick-label {
  font-size: 11px;
  color: var(--sm-wb-text-muted);
}

.token-chip {
  height: 20px;
  padding: 0 7px;
  border-radius: var(--sm-wb-radius-pill);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  color: var(--sm-wb-text-secondary);
  font-size: 11px;
}

.token-chip:hover {
  border-color: var(--sm-wb-border-strong);
  color: var(--sm-wb-text);
}

.token-chip.is-active {
  border-color: var(--sm-wb-accent-border);
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
}

.token-writer-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
}

.token-writer-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.token-writer-grid {
  display: grid;
  grid-template-columns: minmax(150px, 0.8fr) minmax(220px, 1.4fr) auto;
  gap: 8px;
  align-items: end;
}

.token-writer-submit {
  display: flex;
  align-items: center;
}

.token-saved-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.token-saved-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  font-size: 11px;
  color: var(--sm-wb-text-regular);
}

.danger-hover:hover:not(:disabled) {
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
}

.sync-banners {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 16px 0;
  flex-shrink: 0;
}

.sync-banners:empty {
  display: none;
}

.guardrail-banner {
  align-items: center;
}

.guardrail-copy {
  flex: 1 1 auto;
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
}

.guardrail-err {
  color: var(--sm-wb-danger);
  font-weight: 600;
}

.sync-summary-strip {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  flex-shrink: 0;
}

.metric-cards {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.metric-card {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  color: var(--sm-wb-text-regular);
  font-size: 11.5px;
  transition: border-color var(--sm-wb-ease), background var(--sm-wb-ease);
}

.metric-card:hover {
  border-color: var(--sm-wb-border-strong);
}

.metric-card.is-active {
  border-color: var(--sm-wb-accent-border);
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
}

.metric-card--push .metric-val {
  color: var(--sm-wb-accent);
}

.metric-card--pull .metric-val {
  color: var(--sm-wb-warning);
}

.metric-card--converged .metric-val {
  color: var(--sm-wb-success);
}

.metric-card--conflict .metric-val {
  color: var(--sm-wb-danger);
}

.metric-val {
  font-weight: 700;
}

.skipped-envs-strip {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
}

.skipped-label {
  font-size: 11px;
  color: var(--sm-wb-text-muted);
}

.batch-resolve-bar {
  margin-left: auto;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.unresolved-text {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--sm-wb-danger);
}

.sync-filter-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  flex-shrink: 0;
  flex-wrap: wrap;
}

.filter-chips {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}

.filter-chip {
  height: 24px;
  padding: 0 9px;
  border-radius: var(--sm-wb-radius-pill);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  color: var(--sm-wb-text-secondary);
  font-size: 11.5px;
  font-weight: 500;
}

.filter-chip:hover {
  color: var(--sm-wb-text);
  border-color: var(--sm-wb-border-strong);
}

.filter-chip.is-active {
  background: var(--sm-wb-accent-soft);
  border-color: var(--sm-wb-accent-border);
  color: var(--sm-wb-accent);
  font-weight: 600;
}

.entity-search-box {
  position: relative;
  display: flex;
  align-items: center;
  min-width: 220px;
}

.search-icon {
  position: absolute;
  left: 9px;
  color: var(--sm-wb-text-muted);
  pointer-events: none;
}

.entity-search-input {
  width: 100%;
  height: 26px;
  padding-left: 28px;
}

.sync-workspace-split {
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  grid-template-columns: 330px 1fr;
  overflow: hidden;
}

.sync-entity-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px;
  border-right: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  overflow-y: auto;
}

.entity-list-empty {
  padding: 16px 10px;
  font-size: 12px;
  color: var(--sm-wb-text-muted);
  text-align: center;
}

.sync-entity-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  text-align: left;
  transition: border-color var(--sm-wb-ease), background var(--sm-wb-ease);
}

.sync-entity-row:hover {
  background: var(--sm-wb-hover);
  border-color: var(--sm-wb-border-strong);
}

.sync-entity-row.is-selected {
  background: var(--sm-wb-accent-soft);
  border-color: var(--sm-wb-accent-border);
}

.entity-row-top {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}

.entity-key-line {
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.entity-row-badges {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}

.sync-diff-inspector {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 16px;
  overflow-y: auto;
  background: var(--sm-wb-bg);
}

.inspector-header {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
}

.inspector-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.inspector-entity-key {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.hash-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 11px;
  color: var(--sm-wb-text-muted);
}

.conflict-resolution-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.diff-empty-box {
  border: 1px dashed var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-md);
  background: var(--sm-wb-panel);
}

.truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 920px) {
  .sync-conn-grid,
  .token-writer-grid {
    grid-template-columns: 1fr;
  }

  .sync-workspace-split {
    grid-template-columns: 1fr;
    grid-template-rows: 220px 1fr;
  }

  .sync-entity-list {
    border-right: none;
    border-bottom: 1px solid var(--sm-wb-border);
  }
}
</style>

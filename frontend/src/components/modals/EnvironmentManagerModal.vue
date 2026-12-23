<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  Layers,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Star,
  Trash2,
  X,
} from 'lucide-vue-next'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type { EnvVariableSpec, EnvironmentScope, EnvironmentSpec } from '../../types/host.ts'
import {
  createDefaultEnvVariable,
  createDefaultEnvironment,
  envSecretScope,
  isValidEntityKey,
  isValidEnvSlug,
} from '../../utils/envBankDraft.ts'
import { formatHostError } from '../../utils/hostError.ts'
import VarInput from '../common/VarInput.vue'

interface EditableEnvVariable extends EnvVariableSpec {
  _rowId: number
}

const { t } = useI18n()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()

let nextRowId = 1
let envSelectSeq = 0

const selectedSlug = ref<string | null>(null)
const committedSlug = ref<string>('')
const initialSelectedSlug = ref<string>('')
const draftName = ref('')
const draftSlug = ref('')
const draftScope = ref<EnvironmentScope>('local')
const draftIsDefault = ref(false)
const draftVariables = ref<EditableEnvVariable[]>([])

const slugError = ref('')

// Ephemeral plaintext secret input buffers keyed by local row ID (NEVER persisted).
const secretInputs = ref<Record<number, string>>({})
const secretBusy = ref(false)
const statusMessage = ref('')
const errorMessage = ref('')

const localEnvs = computed(() =>
  workspace.activeEnvironments.filter((env) => env.scope === 'local'),
)

const serverEnvs = computed(() =>
  workspace.activeEnvironments.filter((env) => env.scope === 'server'),
)

const currentSecretScope = computed(() =>
  committedSlug.value ? envSecretScope(committedSlug.value) : '',
)

const storedSecretKeys = computed<string[]>(() => {
  const scope = currentSecretScope.value
  if (!scope) return []
  return workspace.secretKeyCache[scope] ?? []
})

const initialScopeSecretsCount = computed(() => {
  if (!initialSelectedSlug.value) return 0
  return (workspace.secretKeyCache[envSecretScope(initialSelectedSlug.value)] ?? []).length
})

const hasPendingSlugRename = computed(
  () => Boolean(committedSlug.value && draftSlug.value.trim() !== committedSlug.value),
)

const showSlugRenameSecretWarning = computed(() => {
  if (initialScopeSecretsCount.value === 0) return false
  return (
    draftSlug.value.trim() !== initialSelectedSlug.value ||
    committedSlug.value !== initialSelectedSlug.value
  )
})

const renameWarningScopeLabel = computed(() =>
  initialSelectedSlug.value ? envSecretScope(initialSelectedSlug.value) : '',
)

const renameWarningCountValue = computed(() => initialScopeSecretsCount.value)

const selectedEnvIsActive = computed(
  () => Boolean(committedSlug.value && workspace.activeEnvSlug === committedSlug.value),
)

const canSetSelectedEnvActive = computed(() =>
  Boolean(
    committedSlug.value &&
      !slugError.value &&
      !selectedEnvIsActive.value &&
      workspace.snapshot?.project.environments.some((e) => e.slug === committedSlug.value) &&
      workspace.activeEnvironments.some((e) => e.slug === committedSlug.value),
  ),
)

function envHasInvalidVariables(env: EnvironmentSpec): boolean {
  const seen = new Set<string>()
  for (const variable of env.variables) {
    const clean = variable.key.trim()
    if (!isValidEntityKey(clean) || seen.has(clean)) {
      return true
    }
    seen.add(clean)
  }
  return false
}

const workspaceHasInvalidVars = computed<boolean>(
  () =>
    workspace.activeEnvironments.some((env) => envHasInvalidVariables(env)) ||
    draftVariables.value.some((row) => !isValidVarKey(row)),
)

function clearSecretBuffers(): void {
  for (const key of Object.keys(secretInputs.value)) {
    secretInputs.value[Number(key)] = ''
  }
  secretInputs.value = {}
}

function clearNotices(): void {
  statusMessage.value = ''
  errorMessage.value = ''
}

function toEditableVars(variables: EnvVariableSpec[]): EditableEnvVariable[] {
  return variables.map((v) => ({
    key: v.key,
    default_value: v.is_secret ? null : v.default_value,
    is_secret: v.is_secret,
    description: v.description,
    _rowId: nextRowId++,
  }))
}

function loadEnvIntoEditor(env: EnvironmentSpec | null): void {
  clearSecretBuffers()
  slugError.value = ''

  if (!env) {
    selectedSlug.value = null
    committedSlug.value = ''
    initialSelectedSlug.value = ''
    draftName.value = ''
    draftSlug.value = ''
    draftScope.value = 'local'
    draftIsDefault.value = false
    draftVariables.value = []
    return
  }

  selectedSlug.value = env.slug
  committedSlug.value = env.slug
  initialSelectedSlug.value = env.slug
  draftName.value = env.name
  draftSlug.value = env.slug
  draftScope.value = env.scope
  draftIsDefault.value = env.is_default
  draftVariables.value = toEditableVars(env.variables)
}

async function selectEnv(slug: string): Promise<void> {
  clearNotices()
  const seq = ++envSelectSeq
  const opWorkspaceId = workspace.activeWorkspaceId
  const target = workspace.activeEnvironments.find((e) => e.slug === slug) ?? null
  loadEnvIntoEditor(target)
  if (target) {
    await workspace.refreshSecretKeys(envSecretScope(target.slug))
    if (seq !== envSelectSeq || workspace.activeWorkspaceId !== opWorkspaceId) {
      return
    }
  }
}

async function hydrateOnOpen(): Promise<void> {
  clearNotices()
  const seq = ++envSelectSeq
  const opWorkspaceId = workspace.activeWorkspaceId
  const envs = workspace.activeEnvironments
  if (envs.length === 0) {
    loadEnvIntoEditor(null)
    return
  }
  const preferred =
    envs.find((e) => e.slug === selectedSlug.value) ??
    envs.find((e) => e.slug === workspace.activeEnvSlug) ??
    envs.find((e) => e.is_default) ??
    envs[0]
  loadEnvIntoEditor(preferred)
  await workspace.refreshSecretKeys(envSecretScope(preferred.slug))
  if (seq !== envSelectSeq || workspace.activeWorkspaceId !== opWorkspaceId) {
    return
  }
}

function closeModal(): void {
  clearSecretBuffers()
  clearNotices()
  workbench.setEnvManagerModalOpen(false)
}

function buildCurrentEnvSpec(slugToUse: string): EnvironmentSpec {
  return {
    slug: slugToUse,
    name: draftName.value.trim() || slugToUse,
    scope: draftScope.value,
    is_default: draftIsDefault.value,
    variables: draftVariables.value.map((v) => ({
      key: v.key.trim(),
      default_value: v.is_secret ? null : (v.default_value ?? ''),
      is_secret: v.is_secret,
      description: v.description,
    })),
  }
}

function validateDraftSlug(candidateSlug: string): string {
  const trimmed = candidateSlug.trim()
  if (!isValidEnvSlug(trimmed)) {
    return t('envManager.slugInvalid')
  }
  const collision = workspace.activeEnvironments.some(
    (e) => e.slug !== committedSlug.value && e.slug === trimmed,
  )
  if (collision) {
    return t('envManager.slugDuplicate')
  }
  return ''
}

function commitNonSlugEdits(): void {
  if (!committedSlug.value) return
  workspace.upsertEnvironment(buildCurrentEnvSpec(committedSlug.value), committedSlug.value)
}

function commitSlugRename(): boolean {
  if (!committedSlug.value) return false
  const targetSlug = draftSlug.value.trim()
  const validationErr = validateDraftSlug(targetSlug)
  slugError.value = validationErr
  if (validationErr) {
    return false
  }
  if (targetSlug === committedSlug.value) {
    draftSlug.value = targetSlug
    return true
  }

  const origSlug = committedSlug.value
  const spec = buildCurrentEnvSpec(targetSlug)
  const updated = workspace.upsertEnvironment(spec, origSlug)
  if (!updated) {
    slugError.value = t('envManager.slugDuplicate')
    return false
  }

  committedSlug.value = updated.slug
  selectedSlug.value = updated.slug
  draftSlug.value = updated.slug
  void workspace.refreshSecretKeys(envSecretScope(updated.slug))
  return true
}

function handleSlugInput(): void {
  clearNotices()
  slugError.value = validateDraftSlug(draftSlug.value)
}

function handleSlugCommit(): void {
  clearNotices()
  commitSlugRename()
}

function handleMetaOrVarsChange(): void {
  clearNotices()
  commitNonSlugEdits()
}

function handleScopeChange(nextScope: EnvironmentScope): void {
  if (draftScope.value === nextScope) return
  draftScope.value = nextScope
  handleMetaOrVarsChange()
}

function handleDefaultToggle(): void {
  clearNotices()
  if (!committedSlug.value) return
  if (draftIsDefault.value) {
    workspace.setDefaultEnvironment(committedSlug.value)
  } else {
    commitNonSlugEdits()
  }
}

async function handleCreateEnv(scope: EnvironmentScope): Promise<void> {
  clearNotices()
  const existingSlugs = workspace.activeEnvironments.map((e) => e.slug)
  const fresh = createDefaultEnvironment(scope, existingSlugs)
  const inserted = workspace.upsertEnvironment(fresh)
  if (inserted) {
    loadEnvIntoEditor(inserted)
    await workspace.refreshSecretKeys(envSecretScope(inserted.slug))
  }
}

async function handleDeleteEnv(env: EnvironmentSpec): Promise<void> {
  clearNotices()
  if (
    typeof window !== 'undefined' &&
    !window.confirm(t('envManager.confirmDeleteEnv', { name: env.name, slug: env.slug }))
  ) {
    return
  }
  const deleted = workspace.deleteEnvironment(env.slug)
  if (!deleted) return

  if (selectedSlug.value === env.slug) {
    const nextEnv = workspace.activeEnvironments[0] ?? null
    loadEnvIntoEditor(nextEnv)
    if (nextEnv) {
      await workspace.refreshSecretKeys(envSecretScope(nextEnv.slug))
    }
  }
}

async function handleSetActiveEnv(): Promise<void> {
  clearNotices()
  if (!committedSlug.value) return
  if (slugError.value) {
    errorMessage.value = slugError.value
    return
  }
  if (!canSetSelectedEnvActive.value) {
    errorMessage.value = t('envManager.setActiveSaveFirst')
    return
  }
  const opSlug = committedSlug.value
  const opWorkspaceId = workspace.activeWorkspaceId
  const rec = await workspace.setActiveEnv(opSlug)
  if (workspace.activeWorkspaceId !== opWorkspaceId || committedSlug.value !== opSlug) return
  if (rec) {
    statusMessage.value = t('envManager.setActiveSuccess', { slug: opSlug })
  } else if (workspace.lastError) {
    errorMessage.value = formatHostError(workspace.lastError, workbench.locale)
  }
}

function addVariableRow(): void {
  clearNotices()
  const base = createDefaultEnvVariable(false)
  const existingKeys = new Set(draftVariables.value.map((v) => v.key.trim()))
  let candidate = base.key
  let idx = 2
  while (existingKeys.has(candidate)) {
    candidate = `${base.key}_${idx}`
    idx += 1
  }
  draftVariables.value.push({
    ...base,
    key: candidate,
    _rowId: nextRowId++,
  })
  handleMetaOrVarsChange()
}

function removeVariableRow(rowId: number): void {
  clearNotices()
  secretInputs.value[rowId] = ''
  delete secretInputs.value[rowId]
  draftVariables.value = draftVariables.value.filter((v) => v._rowId !== rowId)
  handleMetaOrVarsChange()
}

function handleVariableSecretToggle(row: EditableEnvVariable): void {
  clearNotices()
  secretInputs.value[row._rowId] = ''
  if (row.is_secret) {
    // Zero-leakage invariant: secret variables MUST always keep default_value === null.
    row.default_value = null
  } else if (row.default_value === null) {
    row.default_value = ''
  }
  handleMetaOrVarsChange()
}

function isValidVarKey(row: EditableEnvVariable): boolean {
  const clean = row.key.trim()
  if (!isValidEntityKey(clean)) return false
  const occurrences = draftVariables.value.filter((item) => item.key.trim() === clean).length
  return occurrences === 1
}

function isSecretStored(row: EditableEnvVariable): boolean {
  if (!isValidVarKey(row)) return false
  return storedSecretKeys.value.includes(row.key.trim())
}

async function handleSaveSecretValue(row: EditableEnvVariable): Promise<void> {
  if (
    !committedSlug.value ||
    slugError.value ||
    hasPendingSlugRename.value ||
    !isValidVarKey(row) ||
    secretBusy.value
  ) {
    return
  }
  const opEnvSlug = committedSlug.value
  const opWorkspaceId = workspace.activeWorkspaceId
  const key = row.key.trim()
  const scope = envSecretScope(opEnvSlug)
  const val = secretInputs.value[row._rowId] ?? ''
  if (!val) return

  clearNotices()
  secretBusy.value = true
  try {
    await workspace.setSecretValue(scope, key, val)
    if (committedSlug.value !== opEnvSlug || workspace.activeWorkspaceId !== opWorkspaceId) {
      return
    }
    if (workspace.lastError) {
      errorMessage.value = formatHostError(workspace.lastError, workbench.locale)
      return
    }
    statusMessage.value = t('envManager.secretSavedSuccess', { key, scope })
  } finally {
    // Always wipe plaintext secret input from memory immediately.
    if (row._rowId in secretInputs.value) {
      secretInputs.value[row._rowId] = ''
    }
    secretBusy.value = false
  }
}

async function handleDeleteSecretValue(row: EditableEnvVariable): Promise<void> {
  if (
    !committedSlug.value ||
    slugError.value ||
    hasPendingSlugRename.value ||
    !isValidVarKey(row) ||
    secretBusy.value
  ) {
    return
  }
  const opEnvSlug = committedSlug.value
  const opWorkspaceId = workspace.activeWorkspaceId
  const key = row.key.trim()
  const scope = envSecretScope(opEnvSlug)
  clearNotices()
  secretBusy.value = true
  try {
    const ok = await workspace.deleteSecretValue(scope, key)
    if (committedSlug.value !== opEnvSlug || workspace.activeWorkspaceId !== opWorkspaceId) {
      return
    }
    if (!ok && workspace.lastError) {
      errorMessage.value = formatHostError(workspace.lastError, workbench.locale)
      return
    }
    statusMessage.value = t('envManager.secretDeletedSuccess', { key, scope })
  } finally {
    secretBusy.value = false
  }
}

async function handleRefreshSecrets(): Promise<void> {
  const opEnvSlug = committedSlug.value
  const opWorkspaceId = workspace.activeWorkspaceId
  if (!currentSecretScope.value || secretBusy.value) return
  clearNotices()
  secretBusy.value = true
  try {
    await workspace.refreshSecretKeys(currentSecretScope.value)
    if (committedSlug.value !== opEnvSlug || workspace.activeWorkspaceId !== opWorkspaceId) {
      return
    }
    if (workspace.lastError) {
      errorMessage.value = formatHostError(workspace.lastError, workbench.locale)
    }
  } finally {
    secretBusy.value = false
  }
}

async function handleSaveWorkspace(): Promise<void> {
  clearNotices()
  clearSecretBuffers()
  if (committedSlug.value && !commitSlugRename()) {
    errorMessage.value = t('envManager.fixSlugBeforeSave')
    return
  }
  if (slugError.value) {
    errorMessage.value = t('envManager.fixSlugBeforeSave')
    return
  }
  if (workspaceHasInvalidVars.value) {
    errorMessage.value = t('envManager.fixVarsBeforeSave')
    return
  }
  const saved = await workspace.saveWorkspace()
  if (saved) {
    statusMessage.value = t('envManager.workspaceSaved')
    initialSelectedSlug.value = committedSlug.value
  } else if (workspace.lastError) {
    errorMessage.value = formatHostError(workspace.lastError, workbench.locale)
  }
}

watch(
  () => workbench.envManagerModalOpen,
  (open) => {
    if (open) {
      void hydrateOnOpen()
    } else {
      clearSecretBuffers()
      clearNotices()
    }
  },
)

watch(
  [() => workspace.activeWorkspaceId, () => workspace.snapshotRevision],
  () => {
    if (workbench.envManagerModalOpen) {
      clearSecretBuffers()
      clearNotices()
      void hydrateOnOpen()
    }
  },
)

function handleKeyDown(event: KeyboardEvent): void {
  if (workbench.envManagerModalOpen && event.key === 'Escape') {
    closeModal()
  }
}

onMounted(() => {
  document.addEventListener('keydown', handleKeyDown)
})

onBeforeUnmount(() => {
  clearSecretBuffers()
  document.removeEventListener('keydown', handleKeyDown)
})
</script>

<template>
  <Teleport to="body">
    <Transition name="sm-modal">
      <div
        v-if="workbench.envManagerModalOpen"
      class="sm-modal-backdrop"
      role="dialog"
      aria-modal="true"
      :aria-label="t('envManager.title')"
      data-testid="env-manager-modal"
      @mousedown.self="closeModal"
    >
      <div class="sm-modal-card env-modal-card">
        <div class="sm-modal-header">
          <h2 class="sm-modal-title">
            <Layers :size="16" class="title-icon" />
            <span>{{ t('envManager.title') }}</span>
          </h2>
          <button
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
            :aria-label="t('envManager.close')"
            @click="closeModal"
          >
            <X :size="15" />
          </button>
        </div>

        <div class="env-modal-body">
          <!-- Left Rail: Grouped Local vs Server Environments -->
          <aside class="env-rail sm-scroll">
            <div class="env-rail-actions">
              <button
                type="button"
                class="sm-btn sm-btn--sm env-create-btn"
                data-testid="env-add-local"
                @click="handleCreateEnv('local')"
              >
                {{ t('envManager.addLocal') }}
              </button>
              <button
                type="button"
                class="sm-btn sm-btn--sm env-create-btn"
                data-testid="env-add-server"
                @click="handleCreateEnv('server')"
              >
                {{ t('envManager.addServer') }}
              </button>
            </div>

            <div v-if="workspace.activeEnvironments.length === 0" class="env-rail-empty">
              {{ t('envManager.emptyList') }}
            </div>

            <template v-else>
              <div v-if="localEnvs.length > 0" class="env-group">
                <div class="env-group-title">
                  <span class="sm-env-pill sm-env-pill--local">{{ t('workbench.envScopeLocal') }}</span>
                  <span>{{ t('envManager.localGroup') }}</span>
                </div>
                <div
                  v-for="env in localEnvs"
                  :key="env.slug"
                  class="env-rail-item"
                  :class="{ 'is-selected': selectedSlug === env.slug }"
                  @click="selectEnv(env.slug)"
                >
                  <div class="env-rail-item-top">
                    <span class="env-rail-name truncate">{{ env.name || env.slug }}</span>
                    <button
                      type="button"
                      class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm danger-hover"
                      :title="t('envManager.deleteEnv')"
                      :aria-label="t('envManager.deleteEnv')"
                      @click.stop="handleDeleteEnv(env)"
                    >
                      <Trash2 :size="12" />
                    </button>
                  </div>
                  <div class="env-rail-item-meta">
                    <span class="sm-mono env-rail-slug truncate">{{ env.slug }}</span>
                    <span
                      v-if="workspace.activeEnvSlug === env.slug"
                      class="sm-pill-badge sm-pill-badge--success"
                    >
                      {{ t('envManager.activeBadge') }}
                    </span>
                    <span v-if="env.is_default" class="sm-pill-badge sm-pill-badge--accent">
                      {{ t('envManager.defaultBadge') }}
                    </span>
                  </div>
                </div>
              </div>

              <div v-if="serverEnvs.length > 0" class="env-group">
                <div class="env-group-title">
                  <span class="sm-env-pill sm-env-pill--server">{{ t('workbench.envScopeServer') }}</span>
                  <span>{{ t('envManager.serverGroup') }}</span>
                </div>
                <div
                  v-for="env in serverEnvs"
                  :key="env.slug"
                  class="env-rail-item"
                  :class="{ 'is-selected': selectedSlug === env.slug }"
                  @click="selectEnv(env.slug)"
                >
                  <div class="env-rail-item-top">
                    <span class="env-rail-name truncate">{{ env.name || env.slug }}</span>
                    <button
                      type="button"
                      class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm danger-hover"
                      :title="t('envManager.deleteEnv')"
                      :aria-label="t('envManager.deleteEnv')"
                      @click.stop="handleDeleteEnv(env)"
                    >
                      <Trash2 :size="12" />
                    </button>
                  </div>
                  <div class="env-rail-item-meta">
                    <span class="sm-mono env-rail-slug truncate">{{ env.slug }}</span>
                    <span
                      v-if="workspace.activeEnvSlug === env.slug"
                      class="sm-pill-badge sm-pill-badge--success"
                    >
                      {{ t('envManager.activeBadge') }}
                    </span>
                    <span v-if="env.is_default" class="sm-pill-badge sm-pill-badge--accent">
                      {{ t('envManager.defaultBadge') }}
                    </span>
                  </div>
                </div>
              </div>
            </template>
          </aside>

          <!-- Right Editor -->
          <section class="env-editor sm-scroll">
            <div v-if="errorMessage" class="sm-alert sm-alert--danger" role="alert">
              <AlertTriangle :size="14" class="alert-icon" />
              <span>{{ errorMessage }}</span>
            </div>
            <div v-else-if="statusMessage" class="sm-alert sm-alert--success">
              <CheckCircle2 :size="14" class="alert-icon" />
              <span>{{ statusMessage }}</span>
            </div>

            <div v-if="!selectedSlug" class="sm-empty-state env-empty">
              <Layers :size="24" class="title-icon" />
              <span>{{ t('envManager.selectPrompt') }}</span>
            </div>

            <template v-else>
              <!-- Environment Metadata Card -->
              <div class="sm-section-card">
                <div class="sm-section-header">
                  <div class="env-editor-heading">
                    <span
                      class="sm-env-pill"
                      :class="draftScope === 'server' ? 'sm-env-pill--server' : 'sm-env-pill--local'"
                    >
                      {{ draftScope === 'server' ? t('workbench.envScopeServer') : t('workbench.envScopeLocal') }}
                    </span>
                    <span class="sm-section-title">{{ draftName || committedSlug }}</span>
                  </div>
                  <button
                    type="button"
                    class="sm-btn sm-btn--sm"
                    :class="selectedEnvIsActive ? 'sm-btn--primary' : ''"
                    :disabled="!canSetSelectedEnvActive"
                    data-testid="env-set-active-btn"
                    @click="handleSetActiveEnv"
                  >
                    <Star :size="12" />
                    <span>
                      {{ selectedEnvIsActive ? t('envManager.isActiveAlready') : t('envManager.setActive') }}
                    </span>
                  </button>
                </div>

                <div class="sm-field-grid">
                  <div class="sm-field">
                    <label class="sm-field-label" for="sm-env-name">{{ t('envManager.nameLabel') }}</label>
                    <input
                      id="sm-env-name"
                      v-model="draftName"
                      type="text"
                      class="sm-input"
                      :placeholder="t('envManager.namePlaceholder')"
                      @input="handleMetaOrVarsChange"
                    />
                  </div>

                  <div class="sm-field">
                    <label class="sm-field-label" for="sm-env-slug">{{ t('envManager.slugLabel') }}</label>
                    <input
                      id="sm-env-slug"
                      v-model="draftSlug"
                      type="text"
                      class="sm-input sm-mono"
                      :class="{ 'is-invalid': Boolean(slugError) }"
                      :placeholder="t('envManager.slugPlaceholder')"
                      @input="handleSlugInput"
                      @blur="handleSlugCommit"
                      @change="handleSlugCommit"
                      @keydown.enter.prevent="handleSlugCommit"
                    />
                    <span v-if="slugError" class="field-error-text">{{ slugError }}</span>
                    <span v-else-if="hasPendingSlugRename" class="scope-hint">
                      {{ t('envManager.slugPendingHint') }}
                    </span>
                  </div>
                </div>

                <div class="env-scope-row">
                  <div class="sm-field env-scope-field">
                    <span class="sm-field-label">{{ t('envManager.scopeLabel') }}</span>
                    <div class="segmented">
                      <button
                        type="button"
                        class="seg-btn"
                        :class="{ 'is-active': draftScope === 'local' }"
                        @click="handleScopeChange('local')"
                      >
                        {{ t('workbench.envScopeLocal') }}
                      </button>
                      <button
                        type="button"
                        class="seg-btn"
                        :class="{ 'is-active': draftScope === 'server' }"
                        @click="handleScopeChange('server')"
                      >
                        {{ t('workbench.envScopeServer') }}
                      </button>
                    </div>
                    <span class="scope-hint">
                      {{
                        draftScope === 'server'
                          ? t('envManager.scopeServerHint')
                          : t('envManager.scopeLocalHint')
                      }}
                    </span>
                  </div>

                  <label class="sm-checkbox-label env-default-check">
                    <input
                      v-model="draftIsDefault"
                      type="checkbox"
                      class="sm-checkbox"
                      @change="handleDefaultToggle"
                    />
                    <span>{{ t('envManager.isDefaultLabel') }}</span>
                  </label>
                </div>

                <div v-if="showSlugRenameSecretWarning" class="sm-alert sm-alert--warning">
                  <AlertTriangle :size="14" class="alert-icon" />
                  <span>
                    {{
                      t('envManager.slugSecretRenameWarn', {
                        n: renameWarningCountValue,
                        scope: renameWarningScopeLabel,
                      })
                    }}
                  </span>
                </div>
              </div>

              <!-- Variables & OS Keychain Slots -->
              <div class="sm-section-card">
                <div class="sm-section-header">
                  <h3 class="sm-section-title">
                    <KeyRound :size="13" class="title-icon" />
                    <span>{{ t('envManager.variablesTitle') }} ({{ draftVariables.length }})</span>
                  </h3>
                  <div class="vars-header-actions">
                    <button
                      type="button"
                      class="sm-btn sm-btn--ghost sm-btn--sm"
                      :disabled="secretBusy"
                      @click="handleRefreshSecrets"
                    >
                      <RefreshCw :size="12" />
                      <span>{{ t('workbench.refreshList') }}</span>
                    </button>
                    <button
                      type="button"
                      class="sm-btn sm-btn--sm"
                      data-testid="env-add-var-btn"
                      @click="addVariableRow"
                    >
                      <Plus :size="12" />
                      <span>{{ t('envManager.addVariable') }}</span>
                    </button>
                  </div>
                </div>

                <div class="sm-alert sm-alert--info">
                  <ShieldCheck :size="14" class="alert-icon" />
                  <span class="sm-mono">{{ t('envManager.secretScopeHint', { scope: currentSecretScope }) }}</span>
                </div>

                <div v-if="draftVariables.length === 0" class="vars-empty">
                  {{ t('envManager.variablesEmpty') }}
                </div>

                <div v-else class="var-list">
                  <div v-for="row in draftVariables" :key="row._rowId" class="var-card">
                    <div class="var-top-row">
                      <input
                        v-model="row.key"
                        type="text"
                        class="sm-input sm-mono var-key-input"
                        :class="{ 'is-invalid': !isValidVarKey(row) }"
                        :placeholder="t('envManager.keyPlaceholder')"
                        @input="handleMetaOrVarsChange"
                      />

                      <label class="sm-checkbox-label var-secret-toggle">
                        <input
                          v-model="row.is_secret"
                          type="checkbox"
                          class="sm-checkbox"
                          @change="handleVariableSecretToggle(row)"
                        />
                        <span>{{ t('envManager.colSecret') }}</span>
                      </label>

                      <span
                        v-if="row.is_secret"
                        class="sm-pill-badge"
                        :class="isSecretStored(row) ? 'sm-pill-badge--success' : 'sm-pill-badge--warning'"
                      >
                        {{ isSecretStored(row) ? t('envManager.secretStored') : t('envManager.secretNotSet') }}
                      </span>

                      <button
                        type="button"
                        class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm danger-hover var-del-btn"
                        :title="t('env.delete')"
                        :aria-label="t('env.delete')"
                        @click="removeVariableRow(row._rowId)"
                      >
                        <Trash2 :size="13" />
                      </button>
                    </div>

                    <div v-if="!isValidVarKey(row)" class="field-error-text">
                      {{ t('envManager.varKeyInvalid') }}
                    </div>

                    <div v-if="!row.is_secret" class="var-bottom-grid">
                      <VarInput
                        :model-value="row.default_value ?? ''"
                        input-class="sm-input sm-mono"
                        :placeholder="t('envManager.valuePlaceholder')"
                        @update:model-value="
                          (val) => {
                            row.default_value = val
                            handleMetaOrVarsChange()
                          }
                        "
                      />
                      <input
                        v-model="row.description"
                        type="text"
                        class="sm-input"
                        :placeholder="t('envManager.descPlaceholder')"
                        @input="handleMetaOrVarsChange"
                      />
                    </div>

                    <div v-else class="var-secret-panel">
                      <div class="var-secret-row">
                        <input
                          v-model="secretInputs[row._rowId]"
                          type="password"
                          class="sm-input sm-mono var-secret-input"
                          :placeholder="t('envManager.secretInputPlaceholder')"
                          :disabled="
                            !isValidVarKey(row) ||
                            secretBusy ||
                            Boolean(slugError) ||
                            hasPendingSlugRename
                          "
                          autocomplete="new-password"
                          @keydown.enter.prevent="handleSaveSecretValue(row)"
                        />
                        <button
                          type="button"
                          class="sm-btn sm-btn--primary sm-btn--sm"
                          :disabled="
                            !isValidVarKey(row) ||
                            secretBusy ||
                            Boolean(slugError) ||
                            hasPendingSlugRename ||
                            !secretInputs[row._rowId]
                          "
                          @click="handleSaveSecretValue(row)"
                        >
                          <KeyRound :size="12" />
                          <span>{{ t('envManager.secretSaveBtn') }}</span>
                        </button>
                        <button
                          type="button"
                          class="sm-btn sm-btn--danger sm-btn--sm"
                          :disabled="
                            !isValidVarKey(row) ||
                            !isSecretStored(row) ||
                            secretBusy ||
                            Boolean(slugError) ||
                            hasPendingSlugRename
                          "
                          @click="handleDeleteSecretValue(row)"
                        >
                          <Trash2 :size="12" />
                          <span>{{ t('envManager.secretDeleteBtn') }}</span>
                        </button>
                      </div>
                      <input
                        v-model="row.description"
                        type="text"
                        class="sm-input"
                        :placeholder="t('envManager.descPlaceholder')"
                        @input="handleMetaOrVarsChange"
                      />
                    </div>
                  </div>
                </div>
              </div>
            </template>
          </section>
        </div>

        <div class="sm-modal-footer env-modal-footer">
          <div class="footer-status">
            <span
              class="sm-pill-badge"
              :class="workspace.isDirty ? 'sm-pill-badge--warning' : 'sm-pill-badge--success'"
            >
              {{ workspace.isDirty ? t('envManager.dirtyIndicator') : t('envManager.cleanIndicator') }}
            </span>
          </div>
          <div class="footer-actions">
            <button type="button" class="sm-btn" @click="closeModal">
              {{ t('envManager.close') }}
            </button>
            <button
              type="button"
              class="sm-btn sm-btn--primary"
              :disabled="workspace.saving"
              data-testid="env-save-workspace-btn"
              @click="handleSaveWorkspace"
            >
              <Save :size="13" />
              <span>
                {{ workspace.saving ? t('envManager.savingWorkspace') : t('envManager.saveWorkspace') }}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.env-modal-card {
  max-width: 960px;
  height: 82vh;
}

.title-icon {
  color: var(--sm-wb-accent);
  flex-shrink: 0;
}

.alert-icon {
  flex-shrink: 0;
  margin-top: 2px;
}

.env-modal-body {
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  grid-template-columns: 260px 1fr;
  overflow: hidden;
}

.env-rail {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px;
  border-right: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  overflow-y: auto;
}

.env-rail-actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}

.env-create-btn {
  justify-content: center;
}

.env-rail-empty {
  padding: 14px 10px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px dashed var(--sm-wb-border);
  color: var(--sm-wb-text-muted);
  font-size: 12px;
  line-height: 1.5;
  text-align: center;
}

.env-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.env-group-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  font-weight: 600;
  color: var(--sm-wb-text-muted);
}

.env-rail-item {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px 9px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  cursor: pointer;
  transition: background var(--sm-wb-ease), border-color var(--sm-wb-ease);
}

.env-rail-item:hover {
  background: var(--sm-wb-hover);
  border-color: var(--sm-wb-border-strong);
}

.env-rail-item.is-selected {
  background: var(--sm-wb-accent-soft);
  border-color: var(--sm-wb-accent-border);
}

.env-rail-item-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.env-rail-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.env-rail-item-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}

.env-rail-slug {
  font-size: 11px;
  color: var(--sm-wb-text-muted);
  margin-right: auto;
}

.env-editor {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px;
  overflow-y: auto;
  background: var(--sm-wb-bg);
}

.env-empty {
  flex: 1 1 auto;
}

.env-editor-heading {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.is-invalid {
  border-color: var(--sm-wb-danger);
}

.field-error-text {
  font-size: 11px;
  color: var(--sm-wb-danger);
}

.env-scope-row {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.env-scope-field {
  flex: 1 1 240px;
}

.segmented {
  display: inline-flex;
  align-self: flex-start;
  padding: 2px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  gap: 2px;
}

.seg-btn {
  display: inline-flex;
  align-items: center;
  height: 24px;
  padding: 0 10px;
  border: none;
  border-radius: var(--sm-wb-radius-xs);
  background: transparent;
  color: var(--sm-wb-text-secondary);
  font-size: 11.5px;
  font-weight: 600;
}

.seg-btn:hover {
  color: var(--sm-wb-text);
}

.seg-btn.is-active {
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
}

.scope-hint {
  font-size: 11px;
  color: var(--sm-wb-text-muted);
}

.env-default-check {
  padding-bottom: 4px;
}

.vars-header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.vars-empty {
  padding: 14px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px dashed var(--sm-wb-border);
  color: var(--sm-wb-text-muted);
  font-size: 12px;
  text-align: center;
}

.var-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.var-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
}

.var-top-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.var-key-input {
  flex: 1 1 180px;
  min-width: 140px;
  height: 28px;
}

.var-secret-toggle {
  flex-shrink: 0;
}

.var-del-btn {
  margin-left: auto;
}

.var-bottom-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.var-secret-panel {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.var-secret-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.var-secret-input {
  flex: 1 1 200px;
  height: 28px;
}

.danger-hover:hover:not(:disabled) {
  background: var(--sm-wb-danger-soft);
  color: var(--sm-wb-danger);
}

.env-modal-footer {
  justify-content: space-between;
}

.footer-status {
  display: flex;
  align-items: center;
  gap: 8px;
}

.footer-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 780px) {
  .env-modal-body {
    grid-template-columns: 1fr;
    grid-template-rows: 200px 1fr;
  }

  .env-rail {
    border-right: none;
    border-bottom: 1px solid var(--sm-wb-border);
  }

  .var-bottom-grid {
    grid-template-columns: 1fr;
  }
}
</style>

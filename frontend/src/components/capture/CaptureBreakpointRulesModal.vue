<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { PauseCircle, Plus, Save, Trash2, X } from 'lucide-vue-next'
import { useCaptureStore } from '../../stores/capture.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import type { CaptureBreakpointRule } from '../../types/host.ts'
import { formatHostError } from '../../utils/hostError.ts'

const { t } = useI18n()
const capture = useCaptureStore()
const workbench = useWorkbenchStore()

const draftId = ref('')
const draftName = ref('')
const draftEnabled = ref(true)
const draftPattern = ref('*')
const draftIsRegex = ref(false)
const draftMethods = ref('')
const draftBreakReq = ref(true)
const draftBreakResp = ref(false)
const draftStatusFilter = ref('')
const draftSortOrder = ref(1)
const formError = ref('')

function closeModal(): void {
  capture.breakpointRulesModalOpen = false
}

function loadRule(rule: CaptureBreakpointRule): void {
  formError.value = ''
  draftId.value = rule.id
  draftName.value = rule.name
  draftEnabled.value = rule.enabled
  draftPattern.value = rule.url_pattern
  draftIsRegex.value = rule.is_regex
  draftMethods.value = rule.methods.join(',')
  draftBreakReq.value = rule.break_request
  draftBreakResp.value = rule.break_response
  draftStatusFilter.value = rule.status_filter ?? ''
  draftSortOrder.value = rule.sort_order || 1
}

function startNewRule(): void {
  formError.value = ''
  draftId.value = `bp-${Date.now()}`
  draftName.value = ''
  draftEnabled.value = true
  draftPattern.value = '*/api/*'
  draftIsRegex.value = false
  draftMethods.value = ''
  draftBreakReq.value = true
  draftBreakResp.value = false
  draftStatusFilter.value = ''
  draftSortOrder.value = capture.breakpoints.length + 1
}

watch(
  () => capture.breakpointRulesModalOpen,
  (open) => {
    if (open) {
      formError.value = ''
      const existing = draftId.value
        ? capture.breakpoints.find((r) => r.id === draftId.value)
        : undefined
      if (existing) {
        loadRule(existing)
      } else if (capture.breakpoints.length > 0) {
        loadRule(capture.breakpoints[0])
      } else {
        startNewRule()
      }
    }
  },
)

async function handleSave(): Promise<void> {
  formError.value = ''
  if (!draftBreakReq.value && !draftBreakResp.value) {
    formError.value = `${t('capture.breakpoint.ruleBreakReq')} / ${t('capture.breakpoint.ruleBreakResp')}`
    return
  }
  const sortOrder = Math.max(1, Math.round(Number(draftSortOrder.value) || 1))
  const rule: CaptureBreakpointRule = {
    id: draftId.value || `bp-${Date.now()}`,
    name: draftName.value.trim() || draftPattern.value.trim(),
    enabled: draftEnabled.value,
    url_pattern: draftPattern.value.trim(),
    is_regex: draftIsRegex.value,
    methods: draftMethods.value
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean),
    break_request: draftBreakReq.value,
    break_response: draftBreakResp.value,
    status_filter: draftStatusFilter.value.trim() || null,
    sort_order: sortOrder,
  }
  const ok = await capture.saveBreakpoint(rule)
  if (!ok && capture.lastError) {
    formError.value = formatHostError(capture.lastError, workbench.locale)
    return
  }
  draftId.value = rule.id
  draftSortOrder.value = sortOrder
  capture.setNotice('success', t('capture.toast.breakpointSaved'))
}

async function handleDelete(id: string): Promise<void> {
  formError.value = ''
  const ok = await capture.deleteBreakpoint(id)
  if (!ok) {
    if (capture.lastError) {
      formError.value = formatHostError(capture.lastError, workbench.locale)
    }
    return
  }
  if (draftId.value === id) {
    if (capture.breakpoints.length > 0) {
      loadRule(capture.breakpoints[0])
    } else {
      startNewRule()
    }
  }
}

function handleKeyDown(event: KeyboardEvent): void {
  if (capture.breakpointRulesModalOpen && event.key === 'Escape') {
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
        v-if="capture.breakpointRulesModalOpen"
        class="sm-modal-backdrop"
        role="dialog"
        aria-modal="true"
        :aria-label="t('capture.breakpoint.rulesModalTitle')"
        @mousedown.self="closeModal"
      >
        <div class="sm-modal-card bp-rules-card">
          <div class="sm-modal-header">
            <h2 class="sm-modal-title">
              <PauseCircle :size="16" class="title-icon" aria-hidden="true" />
              <span>{{ t('capture.breakpoint.rulesModalTitle') }}</span>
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

          <p class="bp-rules-hint">{{ t('capture.breakpoint.rulesModalHint') }}</p>

          <div class="bp-scope-bar">
            <span class="bp-scope-text">
              {{
                capture.status.breakpoint_scope === 'all'
                  ? t('capture.breakpoint.scopeBannerAll')
                  : t('capture.breakpoint.scopeBannerRules')
              }}
            </span>
            <button
              type="button"
              class="sm-btn sm-btn--sm"
              @click="
                capture.setBreakpointScope(
                  capture.status.breakpoint_scope === 'all' ? 'rules_only' : 'all',
                )
              "
            >
              {{
                capture.status.breakpoint_scope === 'all'
                  ? t('capture.breakpoint.switchToRulesBtn')
                  : t('capture.breakpoint.switchToAllBtn')
              }}
            </button>
          </div>

          <div class="bp-rules-layout">
            <aside class="bp-rules-list sm-scroll">
              <button
                type="button"
                class="sm-btn sm-btn--sm bp-add-btn"
                @click="startNewRule"
              >
                <Plus :size="12" />
                <span>{{ t('capture.breakpoint.addRule') }}</span>
              </button>

              <div v-if="capture.breakpoints.length === 0" class="bp-empty">
                {{ t('capture.breakpoint.rulesEmpty') }}
              </div>

              <button
                v-for="rule in capture.breakpoints"
                :key="rule.id"
                type="button"
                class="bp-rule-item"
                :class="{ 'is-active': rule.id === draftId }"
                @click="loadRule(rule)"
              >
                <span class="bp-rule-dot" :class="{ 'is-on': rule.enabled }" aria-hidden="true" />
                <span class="truncate bp-rule-item-name">{{ rule.name || rule.url_pattern }}</span>
                <span class="bp-rule-tags sm-mono">
                  {{ rule.break_request ? 'R' : '' }}{{ rule.break_response ? 'S' : '' }}
                </span>
              </button>
            </aside>

            <form class="bp-rules-form sm-scroll" @submit.prevent="handleSave">
              <div v-if="formError" class="sm-alert sm-alert--danger" role="alert">
                <span>{{ formError }}</span>
              </div>

              <label class="bp-field">
                <span class="bp-label">{{ t('capture.breakpoint.ruleName') }}</span>
                <input v-model="draftName" type="text" class="sm-input" />
              </label>

              <label class="bp-field">
                <span class="bp-label">{{ t('capture.breakpoint.rulePattern') }}</span>
                <input v-model="draftPattern" type="text" class="sm-input sm-mono" required />
              </label>

              <div class="bp-checks">
                <label class="bp-check">
                  <input v-model="draftEnabled" type="checkbox" />
                  <span>{{ t('capture.toolbar.breakpoints') }}</span>
                </label>
                <label class="bp-check">
                  <input v-model="draftIsRegex" type="checkbox" />
                  <span>{{ t('capture.breakpoint.ruleRegex') }}</span>
                </label>
                <label class="bp-check">
                  <input v-model="draftBreakReq" type="checkbox" />
                  <span>{{ t('capture.breakpoint.ruleBreakReq') }}</span>
                </label>
                <label class="bp-check">
                  <input v-model="draftBreakResp" type="checkbox" />
                  <span>{{ t('capture.breakpoint.ruleBreakResp') }}</span>
                </label>
              </div>

              <label class="bp-field">
                <span class="bp-label">{{ t('capture.breakpoint.ruleMethods') }}</span>
                <input v-model="draftMethods" type="text" class="sm-input sm-mono" placeholder="GET,POST" />
              </label>

              <label class="bp-field">
                <span class="bp-label">{{ t('capture.breakpoint.ruleStatusFilter') }}</span>
                <input v-model="draftStatusFilter" type="text" class="sm-input sm-mono" placeholder="2xx,500" />
              </label>

              <div class="bp-form-footer">
                <button
                  v-if="capture.breakpoints.some((r) => r.id === draftId)"
                  type="button"
                  class="sm-btn sm-btn--danger sm-btn--sm"
                  @click="handleDelete(draftId)"
                >
                  <Trash2 :size="12" />
                  <span>{{ t('capture.breakpoint.ruleDelete') }}</span>
                </button>
                <button type="submit" class="sm-btn sm-btn--primary sm-btn--sm bp-save-btn">
                  <Save :size="12" />
                  <span>{{ t('capture.breakpoint.ruleSave') }}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.bp-rules-card {
  width: min(680px, 94vw);
  max-height: 82vh;
  display: flex;
  flex-direction: column;
}

.title-icon {
  color: var(--sm-warning);
}

.bp-rules-hint {
  margin: 0;
  padding: 8px 16px;
  font-size: 12px;
  color: var(--sm-text-secondary);
  background: var(--sm-bg-subtle);
  border-bottom: 1px solid var(--sm-border);
}

.bp-scope-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 16px;
  background: var(--sm-warning-soft);
  border-bottom: 1px solid var(--sm-border);
}

.bp-scope-text {
  font-size: 12px;
  color: var(--sm-text-primary);
}

.bp-rules-layout {
  display: grid;
  grid-template-columns: 220px 1fr;
  min-height: 320px;
  flex: 1 1 auto;
  overflow: hidden;
}

.bp-rules-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px;
  border-right: 1px solid var(--sm-border);
  overflow-y: auto;
}

.bp-add-btn {
  width: 100%;
  justify-content: center;
}

.bp-empty {
  padding: 12px 4px;
  font-size: 12px;
  color: var(--sm-text-muted);
  text-align: center;
}

.bp-rule-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-radius: var(--sm-radius-md);
  border: 1px solid var(--sm-border);
  background: var(--sm-bg-surface);
  color: var(--sm-text-regular);
  font-size: 12px;
  text-align: left;
}

.bp-rule-item.is-active {
  border-color: var(--sm-primary);
  background: var(--sm-primary-soft);
  color: var(--sm-text-primary);
}

.bp-rule-dot {
  width: 7px;
  height: 7px;
  border-radius: var(--sm-radius-pill);
  background: var(--sm-text-muted);
  flex-shrink: 0;
}

.bp-rule-dot.is-on {
  background: var(--sm-success-dot);
}

.bp-rule-item-name {
  flex: 1 1 auto;
  min-width: 0;
}

.bp-rule-tags {
  font-size: 10px;
  color: var(--sm-text-muted);
}

.bp-rules-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 16px;
  overflow-y: auto;
}

.bp-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.bp-label {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--sm-text-secondary);
}

.bp-checks {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 16px;
}

.bp-check {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--sm-text-regular);
  cursor: pointer;
}

.bp-form-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  margin-top: auto;
  padding-top: 8px;
  border-top: 1px solid var(--sm-border-subtle);
}

.bp-save-btn {
  margin-left: auto;
}
</style>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Check,
  ChevronDown,
  Copy,
  Info,
  RotateCcw,
  Search,
  Settings2,
  ShieldCheck,
  WrapText,
  X,
} from 'lucide-vue-next'
import MonacoTemplateEditor from '../MonacoTemplateEditor.vue'
import type { TabDebugState } from '../../stores/debug.ts'
import { useTabsStore } from '../../stores/tabs.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import {
  DEFAULT_CODE_SNIPPET_OPTIONS,
  buildSnippetVariableContext,
  filterSnippetTargets,
  generateCodeSnippet,
  getDefaultTargetIdForProtocol,
  getSnippetTargetsForProtocol,
  protocolToSnippetGroup,
  type CodeSnippetIndent,
  type CodeSnippetOptions,
  type CodeSnippetTargetMeta,
  type SnippetProtocolGroup,
} from '../../utils/codeSnippetGen.ts'
import {
  loadCodeSnippetPrefs,
  saveCodeSnippetPrefs,
} from '../../utils/codeSnippetPrefs.ts'

const props = defineProps<{
  state: TabDebugState
  theme: 'dark' | 'light'
}>()

const { t } = useI18n()
const workspace = useWorkspaceStore()
const tabs = useTabsStore()

const initialPrefs = loadCodeSnippetPrefs()
const selectedTargetByGroup = reactive<Record<SnippetProtocolGroup, string>>({
  ...initialPrefs.selectedTargetByGroup,
})
const options = reactive<CodeSnippetOptions>({
  ...initialPrefs.options,
})
const wordWrap = ref<'on' | 'off'>(initialPrefs.wordWrap)

const protocolGroup = computed<SnippetProtocolGroup>(() =>
  protocolToSnippetGroup(props.state.protocol),
)
const protocolTargets = computed<CodeSnippetTargetMeta[]>(() =>
  getSnippetTargetsForProtocol(props.state.protocol),
)

const activeTargetId = computed<string>(() => {
  const stored = selectedTargetByGroup[protocolGroup.value]
  if (stored && protocolTargets.value.some((item) => item.id === stored)) {
    return stored
  }
  return getDefaultTargetIdForProtocol(props.state.protocol)
})

const varContext = computed(() =>
  buildSnippetVariableContext(
    workspace.draftProject,
    workspace.activeEnvSlug,
    workspace.secretKeyCache,
    tabs.activeTab?.apiKey,
  ),
)

const snippetResult = computed(() =>
  generateCodeSnippet(props.state, activeTargetId.value, options, varContext.value),
)

const indentChoices = computed<Array<{ value: CodeSnippetIndent; label: string }>>(() => [
  { value: '2spaces', label: t('codeSnippet.indentTwoSpaces') },
  { value: '4spaces', label: t('codeSnippet.indentFourSpaces') },
  { value: 'tab', label: t('codeSnippet.indentTab') },
])

// Target Picker Popover State
const pickerOpen = ref(false)
const pickerQuery = ref('')
const highlightedIndex = ref(0)
const pickerTriggerRef = ref<HTMLButtonElement | null>(null)
const pickerMenuRef = ref<HTMLElement | null>(null)
const pickerSearchRef = ref<HTMLInputElement | null>(null)
const pickerPos = ref({ top: 0, left: 0, maxHeight: 340 })

// Settings Popover State
const settingsOpen = ref(false)
const settingsTriggerRef = ref<HTMLButtonElement | null>(null)
const settingsMenuRef = ref<HTMLElement | null>(null)
const settingsPos = ref({ top: 0, left: 0 })

// Copy Feedback State
const copied = ref(false)
const manualCopyFallback = ref('')
const fallbackInputRef = ref<HTMLTextAreaElement | null>(null)
let copiedTimer: ReturnType<typeof setTimeout> | null = null

const filteredTargets = computed<CodeSnippetTargetMeta[]>(() =>
  filterSnippetTargets(protocolTargets.value, pickerQuery.value),
)

interface TargetGroupSection {
  group: string
  items: Array<{ meta: CodeSnippetTargetMeta; flatIndex: number }>
}

const groupedFilteredTargets = computed<TargetGroupSection[]>(() => {
  const sections: TargetGroupSection[] = []
  const byGroup = new Map<string, TargetGroupSection>()
  filteredTargets.value.forEach((meta, flatIndex) => {
    let section = byGroup.get(meta.group)
    if (!section) {
      section = { group: meta.group, items: [] }
      byGroup.set(meta.group, section)
      sections.push(section)
    }
    section.items.push({ meta, flatIndex })
  })
  return sections
})

function persistPrefs(): void {
  saveCodeSnippetPrefs({
    selectedTargetByGroup: { ...selectedTargetByGroup },
    options: { ...options },
    wordWrap: wordWrap.value,
  })
}

watch(
  () => [
    selectedTargetByGroup.http,
    selectedTargetByGroup.websocket,
    selectedTargetByGroup.grpc,
    options.multiline,
    options.indent,
    options.followRedirects,
    options.includeTimeout,
    options.includeAutoHeaders,
    options.trimBody,
    options.resolveVariables,
    wordWrap.value,
  ],
  () => {
    persistPrefs()
  },
)

watch(pickerQuery, () => {
  highlightedIndex.value = 0
})

watch(
  () => props.state.protocol,
  () => {
    pickerQuery.value = ''
    manualCopyFallback.value = ''
    closePopovers()
  },
)

function closePopovers(): void {
  pickerOpen.value = false
  settingsOpen.value = false
}

function positionPicker(): void {
  const el = pickerTriggerRef.value
  if (!el || typeof window === 'undefined') return
  const rect = el.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  const menuWidth = 288
  const gap = 4
  const margin = 8
  const spaceBelow = vh - rect.bottom - margin - gap
  const spaceAbove = rect.top - margin - gap
  const openUp = spaceBelow < 220 && spaceAbove > spaceBelow
  const maxHeight = Math.max(160, Math.min(340, openUp ? spaceAbove : spaceBelow))
  const left = Math.max(margin, Math.min(rect.left, vw - menuWidth - margin))
  const top = openUp ? Math.max(margin, rect.top - gap - maxHeight) : rect.bottom + gap
  pickerPos.value = { top, left, maxHeight }
}

function positionSettings(): void {
  const el = settingsTriggerRef.value
  if (!el || typeof window === 'undefined') return
  const rect = el.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  const menuWidth = 276
  const estHeight = 290
  const gap = 4
  const margin = 8
  const spaceBelow = vh - rect.bottom - margin - gap
  const openUp = spaceBelow < estHeight && rect.top > estHeight
  const left = Math.max(margin, Math.min(rect.right - menuWidth, vw - menuWidth - margin))
  const top = openUp ? Math.max(margin, rect.top - gap - estHeight) : rect.bottom + gap
  settingsPos.value = { top, left }
}

function scrollHighlightedIntoView(): void {
  void nextTick(() => {
    const container = pickerMenuRef.value
    if (!container) return
    const active = container.querySelector<HTMLElement>('.is-highlighted')
    active?.scrollIntoView({ block: 'nearest' })
  })
}

function togglePicker(): void {
  if (pickerOpen.value) {
    pickerOpen.value = false
    return
  }
  settingsOpen.value = false
  pickerQuery.value = ''
  const idx = protocolTargets.value.findIndex((item) => item.id === activeTargetId.value)
  highlightedIndex.value = idx >= 0 ? idx : 0
  positionPicker()
  pickerOpen.value = true
  void nextTick(() => {
    pickerSearchRef.value?.focus()
    scrollHighlightedIntoView()
  })
}

function toggleSettings(): void {
  if (settingsOpen.value) {
    settingsOpen.value = false
    return
  }
  pickerOpen.value = false
  positionSettings()
  settingsOpen.value = true
}

function selectTarget(targetId: string): void {
  selectedTargetByGroup[protocolGroup.value] = targetId
  pickerOpen.value = false
  manualCopyFallback.value = ''
  pickerTriggerRef.value?.focus()
}

function handlePickerKeydown(event: KeyboardEvent): void {
  const len = filteredTargets.value.length
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    pickerOpen.value = false
    pickerTriggerRef.value?.focus()
    return
  }
  if (len === 0) return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    highlightedIndex.value = (highlightedIndex.value + 1) % len
    scrollHighlightedIntoView()
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    highlightedIndex.value = (highlightedIndex.value - 1 + len) % len
    scrollHighlightedIntoView()
  } else if (event.key === 'Enter') {
    event.preventDefault()
    const picked = filteredTargets.value[highlightedIndex.value]
    if (picked) selectTarget(picked.id)
  }
}

function handleResetOptions(): void {
  Object.assign(options, DEFAULT_CODE_SNIPPET_OPTIONS)
}

function toggleWordWrap(): void {
  wordWrap.value = wordWrap.value === 'on' ? 'off' : 'on'
}

async function handleCopyCode(): Promise<void> {
  const text = snippetResult.value.code
  manualCopyFallback.value = ''
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
    manualCopyFallback.value = text
    void nextTick(() => fallbackInputRef.value?.select())
    return
  }
  try {
    await navigator.clipboard.writeText(text)
    copied.value = true
    if (copiedTimer) clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => {
      copied.value = false
      copiedTimer = null
    }, 1800)
  } catch {
    manualCopyFallback.value = text
    void nextTick(() => fallbackInputRef.value?.select())
  }
}

function handleDocumentMouseDown(event: MouseEvent): void {
  const target = event.target as Node | null
  if (!target) return
  if (
    pickerOpen.value &&
    pickerMenuRef.value &&
    !pickerMenuRef.value.contains(target) &&
    pickerTriggerRef.value &&
    !pickerTriggerRef.value.contains(target)
  ) {
    pickerOpen.value = false
  }
  if (
    settingsOpen.value &&
    settingsMenuRef.value &&
    !settingsMenuRef.value.contains(target) &&
    settingsTriggerRef.value &&
    !settingsTriggerRef.value.contains(target)
  ) {
    settingsOpen.value = false
  }
}

function handleDocumentKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    if (pickerOpen.value) {
      pickerOpen.value = false
      pickerTriggerRef.value?.focus()
    } else if (settingsOpen.value) {
      settingsOpen.value = false
      settingsTriggerRef.value?.focus()
    }
  }
}

function handleWindowResize(): void {
  if (pickerOpen.value) positionPicker()
  if (settingsOpen.value) positionSettings()
}

function handleViewportScroll(event: Event): void {
  const target = event.target as Node | null
  if (target && pickerMenuRef.value?.contains(target)) return
  if (target && settingsMenuRef.value?.contains(target)) return
  if (pickerOpen.value) positionPicker()
  if (settingsOpen.value) positionSettings()
}

onMounted(() => {
  document.addEventListener('mousedown', handleDocumentMouseDown)
  document.addEventListener('keydown', handleDocumentKeydown)
  window.addEventListener('resize', handleWindowResize)
  window.addEventListener('scroll', handleViewportScroll, true)
})

onBeforeUnmount(() => {
  if (copiedTimer) clearTimeout(copiedTimer)
  document.removeEventListener('mousedown', handleDocumentMouseDown)
  document.removeEventListener('keydown', handleDocumentKeydown)
  window.removeEventListener('resize', handleWindowResize)
  window.removeEventListener('scroll', handleViewportScroll, true)
})
</script>

<template>
  <div class="code-snippet-pane" data-testid="code-snippet-pane">
    <div class="code-snippet-toolbar">
      <div class="code-snippet-toolbar-left">
        <button
          ref="pickerTriggerRef"
          type="button"
          class="sm-btn sm-btn--sm snippet-target-trigger"
          :aria-expanded="pickerOpen"
          aria-haspopup="listbox"
          :aria-label="t('codeSnippet.selectTargetAria')"
          data-testid="code-snippet-target-trigger"
          @click="togglePicker"
        >
          <span class="snippet-target-label sm-mono">{{ snippetResult.target.label }}</span>
          <ChevronDown :size="13" class="snippet-trigger-caret" />
        </button>

        <span
          v-if="snippetResult.resolvedVarCount > 0"
          class="sm-pill-badge sm-pill-badge--accent snippet-badge"
          :title="t('codeSnippet.varsResolvedTooltip')"
          data-testid="code-snippet-vars-resolved-badge"
        >
          <span>{{ t('codeSnippet.varsResolvedBadge', { n: snippetResult.resolvedVarCount }) }}</span>
        </span>

        <span
          v-if="snippetResult.hasMaskedSecrets"
          class="sm-pill-badge sm-pill-badge--warning snippet-badge"
          :title="t('codeSnippet.secretsMaskedTooltip')"
          data-testid="code-snippet-masked-badge"
        >
          <ShieldCheck :size="12" />
          <span>{{ t('codeSnippet.secretsMaskedBadge') }}</span>
        </span>

        <span
          v-if="snippetResult.warningKey"
          class="sm-pill-badge sm-pill-badge--neutral snippet-badge"
          :title="t(snippetResult.warningKey)"
          data-testid="code-snippet-warning-badge"
        >
          <Info :size="12" />
          <span>{{ t('codeSnippet.emptyUrlBadge') }}</span>
        </span>
      </div>

      <div class="code-snippet-toolbar-right">
        <button
          ref="settingsTriggerRef"
          type="button"
          class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
          :class="{ 'is-toggled': settingsOpen }"
          :title="t('codeSnippet.settingsBtn')"
          :aria-label="t('codeSnippet.settingsBtn')"
          :aria-expanded="settingsOpen"
          data-testid="code-snippet-settings-btn"
          @click="toggleSettings"
        >
          <Settings2 :size="13" />
        </button>

        <button
          type="button"
          class="sm-btn sm-btn--ghost sm-btn--sm"
          :class="{ 'is-toggled': wordWrap === 'on' }"
          :title="t('codeSnippet.wordWrap')"
          @click="toggleWordWrap"
        >
          <WrapText :size="12" />
          <span>{{ t('codeSnippet.wordWrap') }}</span>
        </button>

        <button
          type="button"
          class="sm-btn sm-btn--sm"
          data-testid="code-snippet-copy-btn"
          @click="handleCopyCode"
        >
          <Check v-if="copied" :size="12" />
          <Copy v-else :size="12" />
          <span>{{ copied ? t('api.copied') : t('codeSnippet.copy') }}</span>
        </button>
      </div>
    </div>

    <div v-if="manualCopyFallback" class="snippet-fallback-bar" role="alert">
      <div class="snippet-fallback-head">
        <span class="snippet-fallback-msg">{{ t('codeSnippet.copyFailedFallback') }}</span>
        <button
          type="button"
          class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
          :aria-label="t('codeSnippet.dismiss')"
          @click="manualCopyFallback = ''"
        >
          <X :size="12" />
        </button>
      </div>
      <textarea
        ref="fallbackInputRef"
        readonly
        rows="3"
        :value="manualCopyFallback"
        class="sm-input sm-mono compact-fallback-input"
      />
    </div>

    <div class="code-snippet-editor">
      <MonacoTemplateEditor
        :model-value="snippetResult.code"
        :language="snippetResult.target.monacoLanguage"
        readonly
        :theme="theme"
        :word-wrap="wordWrap"
        :min-height="180"
      />
    </div>

    <!-- Searchable Grouped Target Picker Popover -->
    <Teleport to="body">
      <div
        v-if="pickerOpen"
        ref="pickerMenuRef"
        class="snippet-popover snippet-picker-popover"
        role="listbox"
        :style="{
          top: `${pickerPos.top}px`,
          left: `${pickerPos.left}px`,
          maxHeight: `${pickerPos.maxHeight}px`,
        }"
        data-testid="code-snippet-target-menu"
      >
        <div class="snippet-search-box">
          <Search :size="13" class="snippet-search-icon" />
          <input
            ref="pickerSearchRef"
            v-model="pickerQuery"
            type="text"
            class="snippet-search-input"
            :placeholder="t('codeSnippet.searchPlaceholder')"
            data-testid="code-snippet-search-input"
            @keydown="handlePickerKeydown"
          />
          <span class="snippet-match-count sm-mono">
            {{
              t('codeSnippet.matchCount', {
                shown: filteredTargets.length,
                total: protocolTargets.length,
              })
            }}
          </span>
        </div>

        <div class="snippet-options-list sm-scroll">
          <div v-if="filteredTargets.length === 0" class="snippet-no-matches">
            {{ t('codeSnippet.noMatches') }}
          </div>
          <template v-else>
            <div
              v-for="section in groupedFilteredTargets"
              :key="section.group"
              class="snippet-group"
            >
              <div class="snippet-group-label">{{ section.group }}</div>
              <button
                v-for="entry in section.items"
                :key="entry.meta.id"
                type="button"
                role="option"
                class="snippet-option-item"
                :class="{
                  'is-selected': entry.meta.id === activeTargetId,
                  'is-highlighted': entry.flatIndex === highlightedIndex,
                }"
                :aria-selected="entry.meta.id === activeTargetId"
                @mouseenter="highlightedIndex = entry.flatIndex"
                @click="selectTarget(entry.meta.id)"
              >
                <span class="snippet-option-label">{{ entry.meta.label }}</span>
                <Check
                  v-if="entry.meta.id === activeTargetId"
                  :size="12"
                  class="snippet-option-check"
                />
              </button>
            </div>
          </template>
        </div>
      </div>
    </Teleport>

    <!-- Generation Options Popover -->
    <Teleport to="body">
      <div
        v-if="settingsOpen"
        ref="settingsMenuRef"
        class="snippet-popover snippet-settings-popover"
        :style="{
          top: `${settingsPos.top}px`,
          left: `${settingsPos.left}px`,
        }"
        data-testid="code-snippet-settings-menu"
      >
        <div class="snippet-settings-header">
          <span class="snippet-settings-title">{{ t('codeSnippet.settingsTitle') }}</span>
          <button
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--sm"
            @click="handleResetOptions"
          >
            <RotateCcw :size="11" />
            <span>{{ t('codeSnippet.resetDefaults') }}</span>
          </button>
        </div>

        <div class="snippet-settings-body">
          <label class="snippet-setting-row">
            <span>{{ t('codeSnippet.multilineLabel') }}</span>
            <input v-model="options.multiline" type="checkbox" />
          </label>

          <div class="snippet-setting-indent">
            <span class="snippet-setting-sublabel">{{ t('codeSnippet.indentLabel') }}</span>
            <div class="snippet-indent-group">
              <button
                v-for="choice in indentChoices"
                :key="choice.value"
                type="button"
                class="snippet-indent-btn"
                :class="{ 'is-active': options.indent === choice.value }"
                @click="options.indent = choice.value"
              >
                {{ choice.label }}
              </button>
            </div>
          </div>

          <label class="snippet-setting-row">
            <span>{{ t('codeSnippet.followRedirectsLabel') }}</span>
            <input v-model="options.followRedirects" type="checkbox" />
          </label>

          <label class="snippet-setting-row">
            <span>{{ t('codeSnippet.includeTimeoutLabel') }}</span>
            <input v-model="options.includeTimeout" type="checkbox" />
          </label>

          <label class="snippet-setting-row">
            <span>{{ t('codeSnippet.includeAutoHeadersLabel') }}</span>
            <input v-model="options.includeAutoHeaders" type="checkbox" />
          </label>

          <label class="snippet-setting-row">
            <span>{{ t('codeSnippet.trimBodyLabel') }}</span>
            <input v-model="options.trimBody" type="checkbox" />
          </label>

          <label class="snippet-setting-row">
            <span>{{ t('codeSnippet.resolveVariablesLabel') }}</span>
            <input v-model="options.resolveVariables" type="checkbox" />
          </label>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.code-snippet-pane {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  gap: 8px;
}

.code-snippet-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  flex-shrink: 0;
}

.code-snippet-toolbar-left,
.code-snippet-toolbar-right {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex-wrap: wrap;
}

.snippet-target-trigger {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 170px;
  max-width: 280px;
  justify-content: space-between;
  background: var(--sm-wb-panel-alt);
  border-color: var(--sm-wb-border-strong);
}

.snippet-target-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
}

.snippet-trigger-caret {
  flex-shrink: 0;
  color: var(--sm-wb-text-secondary);
}

.snippet-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  white-space: nowrap;
}

.snippet-fallback-bar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid var(--sm-wb-warning-border);
  background: var(--sm-wb-warning-soft);
  color: var(--sm-wb-warning);
  font-size: 12px;
  flex-shrink: 0;
}

.snippet-fallback-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.snippet-fallback-msg {
  white-space: nowrap;
}

.compact-fallback-input {
  width: 100%;
  min-width: 120px;
  min-height: 54px;
  font-size: 11px;
  padding: 4px 6px;
  resize: vertical;
}

.code-snippet-editor {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 180px;
}

.snippet-popover {
  position: fixed;
  z-index: var(--sm-wb-z-popover);
  background: var(--sm-wb-elevated);
  border: 1px solid var(--sm-wb-border-strong);
  border-radius: 8px;
  box-shadow: var(--sm-wb-shadow-popover);
  color: var(--sm-wb-text);
  overflow: hidden;
}

.snippet-picker-popover {
  width: 288px;
  display: flex;
  flex-direction: column;
}

.snippet-search-box {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  flex-shrink: 0;
}

.snippet-search-icon {
  flex-shrink: 0;
  color: var(--sm-wb-text-muted);
}

.snippet-search-input {
  flex: 1 1 auto;
  min-width: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--sm-wb-text);
  font-size: 12px;
}

.snippet-search-input::placeholder {
  color: var(--sm-wb-text-muted);
}

.snippet-match-count {
  flex-shrink: 0;
  font-size: 10px;
  color: var(--sm-wb-text-muted);
}

.snippet-options-list {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 4px;
}

.snippet-no-matches {
  padding: 20px 12px;
  text-align: center;
  font-size: 12px;
  color: var(--sm-wb-text-muted);
}

.snippet-group + .snippet-group {
  margin-top: 4px;
}

.snippet-group-label {
  padding: 4px 8px 2px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--sm-wb-text-muted);
}

.snippet-option-item {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--sm-wb-text-regular);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.snippet-option-item.is-highlighted {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.snippet-option-item.is-selected {
  color: var(--sm-wb-accent);
  font-weight: 600;
}

.snippet-option-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.snippet-option-check {
  flex-shrink: 0;
  color: var(--sm-wb-accent);
}

.snippet-settings-popover {
  width: 276px;
}

.snippet-settings-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
}

.snippet-settings-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.snippet-settings-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  font-size: 12px;
  color: var(--sm-wb-text-regular);
}

.snippet-setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  cursor: pointer;
}

.snippet-setting-indent {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.snippet-setting-sublabel {
  font-size: 11px;
  color: var(--sm-wb-text-secondary);
}

.snippet-indent-group {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 4px;
}

.snippet-indent-btn {
  height: 24px;
  padding: 0 6px;
  border-radius: 5px;
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel-alt);
  color: var(--sm-wb-text-secondary);
  font-size: 11px;
  cursor: pointer;
}

.snippet-indent-btn:hover {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.snippet-indent-btn.is-active {
  border-color: var(--sm-wb-accent-border);
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
  font-weight: 600;
}

.is-toggled {
  color: var(--sm-wb-accent);
  background: var(--sm-wb-accent-soft);
}
</style>

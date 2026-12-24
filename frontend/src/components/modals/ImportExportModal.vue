<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  CheckCircle2,
  Copy,
  Download,
  FileCode2,
  FolderOpen,
  Info,
  ShieldAlert,
  X,
} from 'lucide-vue-next'
import { hostClient } from '../../services/hostClient.ts'
import { useRequestsStore } from '../../stores/requests.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type {
  ExportFormatInput,
  ImportFormat,
  ImportReport,
} from '../../types/host.ts'
import {
  computeApiKey,
  summarizeImportReport,
  type ImportReportSummary,
} from '../../utils/apiDraft.ts'
import { formatHostError } from '../../utils/hostError.ts'
import type { SmSelectOption } from '../../utils/selectMenu.ts'
import SmSelect from '../common/SmSelect.vue'

type ModalTab = 'import' | 'export'
type ImportFormatSelection = 'auto' | ImportFormat
type ImportTargetMode = 'mock_only' | 'both' | 'requests_only'

const MAX_IMPORT_FILE_MB = 10
const MAX_IMPORT_FILE_BYTES = MAX_IMPORT_FILE_MB * 1024 * 1024

const { t } = useI18n()
const requests = useRequestsStore()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()

const activeTab = ref<ModalTab>('import')
const errorMessage = ref('')
const statusMessage = ref('')

// Import Tab State
const importFormat = ref<ImportFormatSelection>('auto')
const importTargetMode = ref<ImportTargetMode>('mock_only')
const importPayload = ref('')
const loadedFileName = ref('')
const parsing = ref(false)
const importReport = shallowRef<ImportReport | null>(null)
const fileInputRef = ref<HTMLInputElement | null>(null)

// Export Tab State
const exportFormat = ref<ExportFormatInput>('native')
const exportApiKey = ref('')
const exporting = ref(false)
const exportOutput = ref('')
const copiedExport = ref(false)
let copiedExportTimer: ReturnType<typeof setTimeout> | null = null

const IMPORT_FORMATS: Array<{ value: ImportFormatSelection; labelKey: string }> = [
  { value: 'auto', labelKey: 'importExport.formatAuto' },
  { value: 'native', labelKey: 'importExport.formatNative' },
  { value: 'postman_collection', labelKey: 'importExport.formatPostman' },
  { value: 'open_api', labelKey: 'importExport.formatOpenApi' },
  { value: 'curl', labelKey: 'importExport.formatCurl' },
  { value: 'har', labelKey: 'importExport.formatHar' },
  { value: 'proto', labelKey: 'importExport.formatProto' },
  { value: 'websocat', labelKey: 'importExport.formatWebsocat' },
]

const EXPORT_FORMATS: Array<{ value: ExportFormatInput; labelKey: string; ext: string }> = [
  { value: 'native', labelKey: 'importExport.formatNative', ext: 'simmock.json' },
  { value: 'openapi_json', labelKey: 'importExport.formatOpenApiJson', ext: 'openapi.json' },
  { value: 'openapi_yaml', labelKey: 'importExport.formatOpenApiYaml', ext: 'openapi.yaml' },
  { value: 'postman', labelKey: 'importExport.formatPostman', ext: 'postman_collection.json' },
  { value: 'curl', labelKey: 'importExport.formatCurl', ext: 'curl.sh' },
  { value: 'proto', labelKey: 'importExport.formatProto', ext: 'service.proto' },
]

const reportSummary = computed<ImportReportSummary | null>(() =>
  importReport.value ? summarizeImportReport(importReport.value) : null,
)

const importFormatOptions = computed<SmSelectOption[]>(() =>
  IMPORT_FORMATS.map((opt) => ({
    value: opt.value,
    label: t(opt.labelKey),
  })),
)

const importTargetModeOptions = computed<SmSelectOption[]>(() => [
  { value: 'mock_only', label: t('importExport.targetMockOnly') },
  { value: 'both', label: t('importExport.targetBoth') },
  { value: 'requests_only', label: t('importExport.targetRequestsOnly') },
])

const exportFormatOptions = computed<SmSelectOption[]>(() =>
  EXPORT_FORMATS.map((opt) => ({
    value: opt.value,
    label: t(opt.labelKey),
  })),
)

const exportApiSelectOptions = computed<SmSelectOption[]>(() => [
  { value: '', label: t('importExport.exportAllApis') },
  ...apiOptions.value.map((opt) => ({
    value: opt.key,
    label: opt.label,
  })),
])

const apiOptions = computed<Array<{ key: string; label: string }>>(() =>
  workspace.activeApis.map((api) => ({
    key: computeApiKey(api),
    label: `[${api.protocol.toUpperCase()}] ${api.method} ${api.path}${api.name ? ` · ${api.name}` : ''}`,
  })),
)

function closeModal(): void {
  importTargetMode.value = 'mock_only'
  workbench.setImportExportModalOpen(false)
}

function resetNotices(): void {
  errorMessage.value = ''
  statusMessage.value = ''
}

watch(
  () => workbench.importExportModalOpen,
  (open) => {
    if (open) {
      resetNotices()
      copiedExport.value = false
      importTargetMode.value = 'mock_only'
      importReport.value = null
      exportOutput.value = ''
      exportApiKey.value = ''
    }
  },
)

watch(
  () => workspace.activeWorkspaceId,
  () => {
    importReport.value = null
    exportOutput.value = ''
    exportApiKey.value = ''
    copiedExport.value = false
  },
)

function triggerFileInput(): void {
  fileInputRef.value?.click()
}

async function handleFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  resetNotices()
  if (file.size > MAX_IMPORT_FILE_BYTES) {
    errorMessage.value = t('importExport.fileTooLargeError', { maxMb: MAX_IMPORT_FILE_MB })
    input.value = ''
    return
  }
  try {
    const text = await file.text()
    importPayload.value = text
    loadedFileName.value = file.name
    importReport.value = null

    if (importFormat.value === 'auto') {
      const lower = file.name.toLowerCase()
      if (lower.endsWith('.proto')) importFormat.value = 'proto'
      else if (lower.endsWith('.har')) importFormat.value = 'har'
      else if (lower.endsWith('.yaml') || lower.endsWith('.yml')) importFormat.value = 'open_api'
    }
    statusMessage.value = t('importExport.fileLoaded', { name: file.name })
  } catch (err: unknown) {
    errorMessage.value = formatHostError(err, workbench.locale)
  } finally {
    input.value = ''
  }
}

async function handleParseImport(): Promise<void> {
  resetNotices()
  const wsId = workspace.activeWorkspaceId
  if (!wsId) {
    errorMessage.value = t('importExport.noWorkspaceWarning')
    return
  }
  const content = importPayload.value.trim()
  if (!content) {
    errorMessage.value = t('importExport.emptyPayloadError')
    return
  }

  parsing.value = true
  try {
    const fmtArg: ImportFormat | null =
      importFormat.value === 'auto' ? null : importFormat.value
    const report = await hostClient.workspaceImportContent(wsId, content, fmtArg)
    importReport.value = report
    statusMessage.value = t('importExport.parseSuccess')
  } catch (err: unknown) {
    importReport.value = null
    errorMessage.value = formatHostError(err, workbench.locale)
  } finally {
    parsing.value = false
  }
}

function handleMergeImported(): void {
  const report = importReport.value
  if (!report) return
  resetNotices()
  if (importTargetMode.value === 'requests_only') {
    const added = requests.copyFromMockApis(report.project.apis, workspace.activeBaseUrl)
    statusMessage.value = t('importExport.mergeRequestsOnlySuccess', {
      count: added.length,
    })
  } else {
    const outcome = workspace.mergeImportedProject(report)
    if (importTargetMode.value === 'both') {
      requests.copyFromMockApis(report.project.apis, workspace.activeBaseUrl)
    }
    statusMessage.value = t('importExport.mergeSuccess', {
      added: outcome.addedApis,
      updated: outcome.updatedApis,
      envs: outcome.addedEnvironments,
    })
  }
  importReport.value = null
  importPayload.value = ''
  loadedFileName.value = ''
  closeModal()
}

async function handleGenerateExport(): Promise<void> {
  resetNotices()
  const wsId = workspace.activeWorkspaceId
  if (!wsId) {
    errorMessage.value = t('importExport.noWorkspaceWarning')
    return
  }

  exporting.value = true
  try {
    const apiKeyArg =
      exportFormat.value === 'curl' && exportApiKey.value ? exportApiKey.value : null
    exportOutput.value = await hostClient.workspaceExportBundle(
      wsId,
      exportFormat.value,
      apiKeyArg,
    )
  } catch (err: unknown) {
    errorMessage.value = formatHostError(err, workbench.locale)
  } finally {
    exporting.value = false
  }
}

async function handleCopyExport(): Promise<void> {
  if (!exportOutput.value) return
  try {
    await navigator.clipboard.writeText(exportOutput.value)
    copiedExport.value = true
    statusMessage.value = t('importExport.exportCopied')
    if (copiedExportTimer) clearTimeout(copiedExportTimer)
    copiedExportTimer = setTimeout(() => {
      copiedExport.value = false
      copiedExportTimer = null
    }, 1800)
  } catch (err: unknown) {
    errorMessage.value = formatHostError(err, workbench.locale)
  }
}

function handleDownloadExport(): void {
  if (!exportOutput.value) return
  const meta = EXPORT_FORMATS.find((item) => item.value === exportFormat.value)
  const code = workspace.draftProject?.project.code || 'simmock-workspace'
  const filename = `${code}.${meta?.ext ?? 'txt'}`

  const blob = new Blob([exportOutput.value], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
  statusMessage.value = t('importExport.exportDownloaded')
}

function handleKeyDown(event: KeyboardEvent): void {
  if (workbench.importExportModalOpen && event.key === 'Escape') {
    closeModal()
  }
}

onMounted(() => {
  document.addEventListener('keydown', handleKeyDown)
})

onBeforeUnmount(() => {
  if (copiedExportTimer) clearTimeout(copiedExportTimer)
  document.removeEventListener('keydown', handleKeyDown)
})
</script>

<template>
  <Teleport to="body">
    <Transition name="sm-modal">
      <div
        v-if="workbench.importExportModalOpen"
      class="sm-modal-backdrop"
      role="dialog"
      aria-modal="true"
      :aria-label="t('importExport.title')"
      @mousedown.self="closeModal"
    >
      <div class="sm-modal-card ie-modal-card">
        <div class="sm-modal-header">
          <h2 class="sm-modal-title">
            <FileCode2 :size="16" class="title-icon" />
            <span>{{ t('importExport.title') }}</span>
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

        <!-- Dual Tabs: Import / Export -->
        <div class="sm-subtabs ie-tabs">
          <button
            type="button"
            class="sm-subtab"
            :class="{ 'is-active': activeTab === 'import' }"
            @click="activeTab = 'import'"
          >
            <ArrowDownToLine :size="13" />
            <span>{{ t('importExport.tabImport') }}</span>
          </button>
          <button
            type="button"
            class="sm-subtab"
            :class="{ 'is-active': activeTab === 'export' }"
            @click="activeTab = 'export'"
          >
            <ArrowUpFromLine :size="13" />
            <span>{{ t('importExport.tabExport') }}</span>
          </button>
        </div>

        <div class="sm-modal-body ie-body sm-scroll">
          <div v-if="!workspace.activeWorkspaceId" class="sm-alert sm-alert--warning">
            <AlertTriangle :size="15" class="alert-icon" />
            <span>{{ t('importExport.noWorkspaceWarning') }}</span>
          </div>

          <div v-if="errorMessage" class="sm-alert sm-alert--danger" role="alert">
            <span>{{ errorMessage }}</span>
          </div>
          <div v-else-if="statusMessage" class="sm-alert sm-alert--success">
            <CheckCircle2 :size="14" class="alert-icon" />
            <span>{{ statusMessage }}</span>
          </div>

          <!-- IMPORT TAB -->
          <template v-if="activeTab === 'import'">
            <div class="ie-controls-row">
              <label class="sm-field format-field">
                <span class="sm-field-label">{{ t('importExport.formatLabel') }}</span>
                <SmSelect
                  :model-value="importFormat"
                  :options="importFormatOptions"
                  @change="importFormat = $event as ImportFormatSelection"
                />
              </label>

              <div class="file-picker-wrap">
                <input
                  ref="fileInputRef"
                  type="file"
                  class="hidden-file-input"
                  accept=".json,.yaml,.yml,.har,.proto,.txt,.sh,.curl"
                  @change="handleFileChange"
                />
                <button type="button" class="sm-btn" @click="triggerFileInput">
                  <FolderOpen :size="13" />
                  <span>{{ t('importExport.pickFile') }}</span>
                </button>
              </div>
            </div>

            <label class="sm-field">
              <span class="sm-field-label">
                {{ t('modals.contentLabel') }}
                <span v-if="loadedFileName" class="sm-mono loaded-name">({{ loadedFileName }})</span>
              </span>
              <textarea
                v-model="importPayload"
                rows="7"
                class="sm-textarea sm-mono"
                :placeholder="t('importExport.payloadPlaceholder')"
              />
            </label>

            <div class="ie-action-row">
              <button
                type="button"
                class="sm-btn sm-btn--primary"
                :disabled="parsing || !workspace.activeWorkspaceId || !importPayload.trim()"
                @click="handleParseImport"
              >
                <span>{{ t('importExport.parsePreview') }}</span>
              </button>
            </div>

            <!-- Structured ImportReport Preview -->
            <div v-if="reportSummary" class="report-panel">
              <div class="stats-grid">
                <div class="stat-card">
                  <span class="stat-val sm-mono">{{ reportSummary.totalApis }}</span>
                  <span class="stat-lbl">{{ t('importExport.statApis') }}</span>
                </div>
                <div class="stat-card">
                  <span class="stat-val sm-mono">{{ reportSummary.totalExamples }}</span>
                  <span class="stat-lbl">{{ t('importExport.statStubs') }}</span>
                </div>
                <div class="stat-card">
                  <span class="stat-val sm-mono">{{ reportSummary.totalDirectories }}</span>
                  <span class="stat-lbl">{{ t('importExport.statDirs') }}</span>
                </div>
                <div class="stat-card">
                  <span class="stat-val sm-mono">{{ reportSummary.totalEnvironments }}</span>
                  <span class="stat-lbl">{{ t('importExport.statEnvs') }}</span>
                </div>
                <div
                  class="stat-card"
                  :class="{ 'stat-card--warn': reportSummary.hasSkippedScripts }"
                >
                  <span class="stat-val sm-mono">{{ reportSummary.skippedScriptsCount }}</span>
                  <span class="stat-lbl">{{ t('importExport.statSkippedScripts') }}</span>
                </div>
              </div>

              <!-- Import Destination Target Selector -->
              <div class="target-mode-panel" data-testid="import-target-selector">
                <label class="sm-field">
                  <span class="sm-field-label">{{ t('importExport.targetLabel') }}</span>
                  <SmSelect
                    :model-value="importTargetMode"
                    :options="importTargetModeOptions"
                    @change="importTargetMode = $event as ImportTargetMode"
                  />
                </label>

                <div
                  v-if="importTargetMode !== 'mock_only'"
                  class="sm-alert sm-alert--info target-mapping-hint"
                >
                  <Info :size="14" class="alert-icon" />
                  <span>{{ t('importExport.targetRequestsMappingHint') }}</span>
                </div>
              </div>

              <!-- Prominent Postman pm.* Skipped Scripts Report -->
              <section v-if="reportSummary.hasSkippedScripts" class="skipped-scripts-box">
                <div class="skipped-header">
                  <ShieldAlert :size="15" class="warn-icon" />
                  <h4 class="skipped-title">
                    {{
                      t('importExport.skippedScriptsTitle', {
                        n: reportSummary.skippedScriptsCount,
                      })
                    }}
                  </h4>
                </div>
                <p class="skipped-desc">{{ t('importExport.skippedScriptsDesc') }}</p>

                <div class="skipped-list">
                  <div
                    v-for="(script, idx) in reportSummary.skippedScripts"
                    :key="idx"
                    class="skipped-card"
                  >
                    <div class="skipped-meta">
                      <span class="sm-pill-badge sm-pill-badge--warning">{{ script.event }}</span>
                      <span class="skipped-api-name">{{ script.api_name }}</span>
                    </div>
                    <pre class="sm-code-pre skipped-code">{{ script.script }}</pre>
                    <div class="skipped-suggestion">
                      <strong>{{ t('importExport.skippedScriptSuggestion') }}:</strong>
                      <span>
                        {{
                          workbench.locale === 'en-US'
                            ? script.suggestion_en
                            : script.suggestion_zh
                        }}
                      </span>
                    </div>
                  </div>
                </div>
              </section>

              <!-- Diagnostics List -->
              <section class="diagnostics-box">
                <h4 class="diag-title">
                  {{ t('importExport.diagnosticsTitle', { n: reportSummary.diagnostics.length }) }}
                </h4>
                <div v-if="reportSummary.diagnostics.length === 0" class="empty-muted">
                  {{ t('importExport.noDiagnostics') }}
                </div>
                <div v-else class="diag-list">
                  <div
                    v-for="(diag, idx) in reportSummary.diagnostics"
                    :key="idx"
                    class="diag-row"
                  >
                    <AlertTriangle
                      v-if="diag.severity === 'warning'"
                      :size="13"
                      class="warn-icon"
                    />
                    <Info v-else :size="13" class="info-icon" />
                    <span class="sm-mono diag-code">{{ diag.code }}</span>
                    <span class="diag-msg">
                      {{
                        workbench.locale === 'en-US' ? diag.message_en : diag.message_zh
                      }}
                    </span>
                    <span v-if="diag.location" class="sm-mono diag-loc">{{ diag.location }}</span>
                  </div>
                </div>
              </section>
            </div>
          </template>

          <!-- EXPORT TAB -->
          <template v-else>
            <div class="ie-controls-row">
              <label class="sm-field format-field">
                <span class="sm-field-label">{{ t('importExport.formatLabel') }}</span>
                <SmSelect
                  :model-value="exportFormat"
                  :options="exportFormatOptions"
                  @change="exportFormat = $event as ExportFormatInput"
                />
              </label>

              <label v-if="exportFormat === 'curl'" class="sm-field api-select-field">
                <span class="sm-field-label">{{ t('importExport.exportApiSelect') }}</span>
                <SmSelect
                  v-model="exportApiKey"
                  :options="exportApiSelectOptions"
                  :menu-min-width="240"
                />
              </label>
            </div>

            <div class="ie-action-row">
              <button
                type="button"
                class="sm-btn sm-btn--primary"
                :disabled="exporting || !workspace.activeWorkspaceId"
                @click="handleGenerateExport"
              >
                <span>{{ t('importExport.exportGenerate') }}</span>
              </button>

              <button
                type="button"
                class="sm-btn"
                :disabled="!exportOutput"
                @click="handleCopyExport"
              >
                <Check v-if="copiedExport" :size="13" />
                <Copy v-else :size="13" />
                <span>{{ copiedExport ? t('api.copied') : t('importExport.exportCopy') }}</span>
              </button>

              <button
                type="button"
                class="sm-btn"
                :disabled="!exportOutput"
                @click="handleDownloadExport"
              >
                <Download :size="13" />
                <span>{{ t('importExport.exportSaveFile') }}</span>
              </button>
            </div>

            <div v-if="exportOutput" class="sm-field">
              <span class="sm-field-label">{{ t('importExport.exportPreviewLabel') }}</span>
              <pre class="sm-code-pre sm-scroll export-pre">{{ exportOutput }}</pre>
            </div>
          </template>
        </div>

        <div class="sm-modal-footer">
          <button type="button" class="sm-btn" @click="closeModal">
            {{ t('modals.cancel') }}
          </button>
          <button
            v-if="activeTab === 'import' && importReport"
            type="button"
            class="sm-btn sm-btn--primary"
            @click="handleMergeImported"
          >
            <Check :size="13" />
            <span>{{ t('importExport.mergeIntoWorkspace') }}</span>
          </button>
        </div>
      </div>
    </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.ie-modal-card {
  max-width: 740px;
}

.title-icon {
  color: var(--sm-wb-accent);
}

.ie-tabs {
  padding: 0 16px;
}

.ie-body {
  gap: 12px;
}

.alert-icon {
  flex-shrink: 0;
  margin-top: 2px;
}

.ie-controls-row {
  display: flex;
  align-items: flex-end;
  gap: 10px;
  flex-wrap: wrap;
}

.format-field {
  flex: 1 1 220px;
}

.api-select-field {
  flex: 1.4 1 260px;
}

.file-picker-wrap {
  display: flex;
  align-items: center;
}

.hidden-file-input {
  display: none;
}

.loaded-name {
  margin-left: 6px;
  color: var(--sm-wb-accent);
}

.ie-action-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.report-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-bg);
}

.stats-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(100px, 1fr));
  gap: 8px;
}

.stat-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 8px 6px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
}

.stat-card--warn {
  border-color: var(--sm-wb-warning-border);
  background: var(--sm-wb-warning-soft);
}

.target-mode-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.target-mapping-hint {
  font-size: 11.5px;
}

.stat-val {
  font-size: 16px;
  font-weight: 700;
  color: var(--sm-wb-text);
}

.stat-lbl {
  font-size: 11px;
  color: var(--sm-wb-text-secondary);
}

.skipped-scripts-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-warning-border);
  background: var(--sm-wb-warning-soft);
}

.skipped-header {
  display: flex;
  align-items: center;
  gap: 6px;
}

.warn-icon {
  color: var(--sm-wb-warning);
  flex-shrink: 0;
}

.info-icon {
  color: var(--sm-wb-accent);
  flex-shrink: 0;
}

.skipped-title {
  margin: 0;
  font-size: 12.5px;
  font-weight: 700;
  color: var(--sm-wb-warning);
}

.skipped-desc {
  margin: 0;
  font-size: 11.5px;
  color: var(--sm-wb-text-regular);
}

.skipped-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 220px;
  overflow-y: auto;
}

.skipped-card {
  padding: 8px 10px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.skipped-meta {
  display: flex;
  align-items: center;
  gap: 8px;
}

.skipped-api-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.skipped-code {
  max-height: 90px;
  font-size: 11px;
}

.skipped-suggestion {
  display: flex;
  gap: 6px;
  font-size: 11.5px;
  color: var(--sm-wb-text-regular);
  line-height: 1.45;
}

.diagnostics-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.diag-title {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.diag-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
  max-height: 160px;
  overflow-y: auto;
}

.diag-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  border-radius: var(--sm-wb-radius-xs);
  background: var(--sm-wb-panel);
  border: 1px solid var(--sm-wb-border-subtle);
  font-size: 11.5px;
  flex-wrap: wrap;
}

.diag-code {
  font-weight: 600;
  color: var(--sm-wb-text);
}

.diag-msg {
  color: var(--sm-wb-text-regular);
}

.diag-loc {
  margin-left: auto;
  font-size: 10.5px;
  color: var(--sm-wb-text-muted);
}

.export-pre {
  max-height: 300px;
}

.empty-muted {
  font-size: 12px;
  color: var(--sm-wb-text-muted);
}
</style>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ElMessage } from 'element-plus'
import { Plus, WandSparkles } from 'lucide-vue-next'
import MonacoTemplateEditor from './MonacoTemplateEditor.vue'
import { sidecarClient } from '../services/sidecarClient.ts'
import { useEditorDraftStore } from '../stores/editorDraft.ts'
import { useWorkspacesStore } from '../stores/workspaces.ts'
import { formatCodeText } from '../utils/codeFormat.ts'
import { prettyJsonLossless } from '../utils/jsonPretty.ts'

const { t } = useI18n()
const draftStore = useEditorDraftStore()
const wsStore = useWorkspacesStore()

const draft = computed(() => draftStore.draft)
const stubs = computed(() => wsStore.selectedApi?.stubs ?? [])
const metaSectionOpen = ref<'headers' | 'rules'>('headers')

function onSelectStub(slug: string): void {
  if (!wsStore.selectedApi) return
  draftStore.loadFromApi(wsStore.selectedApi, slug)
}

function onFormatBody(): void {
  if (!draft.value) return
  const res = formatCodeText(draft.value.responseBody, draft.value.responseFormat, {
    prettyJson: prettyJsonLossless,
  })
  draftStore.updateBody(res.text)
  if (res.level === 'warning') {
    ElMessage.warning(res.message)
  } else {
    ElMessage.success(res.message)
  }
}

function onInsertSnippet(snippet: string): void {
  if (!draft.value) return
  const current = draft.value.responseBody
  draftStore.updateBody(current ? `${current}\n${snippet}` : snippet)
}

async function onAddStub(): Promise<void> {
  const wid = wsStore.activeWorkspaceId
  const api = wsStore.selectedApi
  if (wid == null || !api) return
  const idx = (api.stubs?.length ?? 0) + 1
  const nextSlug = `${String(idx).padStart(2, '0')}-stub-${idx}`
  try {
    await sidecarClient.updateStub(wid, api.slug, nextSlug, {
      name: `Stub ${idx}`,
      status_code: 200,
      response_format: 'json',
      response_headers: { 'Content-Type': 'application/json' },
      response_body: JSON.stringify({ code: 0, stub: idx }, null, 2),
      is_default: false,
    })
    await wsStore.refreshActiveTree()
    if (wsStore.selectedApi) {
      draftStore.loadFromApi(wsStore.selectedApi, nextSlug)
    }
    ElMessage.success(t('editor.saved'))
  } catch (e: unknown) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  }
}
</script>

<template>
  <div v-if="draft" class="mock-tab" data-testid="mock-template-tab">
    <div class="mock-split">
      <div class="mock-config sm-scroll">
        <div class="section-head-row">
          <span class="section-label">{{ t('editor.stubs') }}</span>
          <button
            type="button"
            class="mini-add-btn"
            :title="t('editor.addStub')"
            :aria-label="t('editor.addStub')"
            @click="onAddStub"
          >
            <Plus :size="12" :stroke-width="1.75" aria-hidden="true" />
            <span>{{ t('editor.addStub') }}</span>
          </button>
        </div>
        <div class="stub-pills">
          <button
            v-for="stub in stubs"
            :key="stub.slug"
            type="button"
            class="stub-pill"
            :class="{ 'is-active': stub.slug === draft.stubSlug }"
            @click="onSelectStub(stub.slug)"
          >
            <span class="sm-truncate">{{ stub.name || stub.slug }}</span>
            <span v-if="stub.is_default" class="stub-badge">{{ t('editor.defaultStub') }}</span>
            <span class="sm-mono-num">{{ stub.status_code ?? 200 }}</span>
          </button>
        </div>

        <div class="config-grid">
          <label class="cfg-field">
            <span>{{ t('editor.statusCode') }}</span>
            <el-input-number
              :model-value="draft.statusCode"
              :min="100"
              :max="599"
              size="small"
              class="sm-mono-num"
              @update:model-value="(v: number | undefined) => draftStore.updateField('statusCode', v ?? 200)"
            />
          </label>
          <label class="cfg-field">
            <span>{{ t('editor.delayMs') }}</span>
            <el-input-number
              :model-value="draft.delayMs"
              :min="0"
              :max="30000"
              size="small"
              class="sm-mono-num"
              @update:model-value="(v: number | undefined) => draftStore.updateField('delayMs', v ?? 0)"
            />
          </label>
        </div>

        <div class="sub-switch">
          <button
            type="button"
            class="sub-btn"
            :class="{ 'is-active': metaSectionOpen === 'headers' }"
            @click="metaSectionOpen = 'headers'"
          >
            {{ t('editor.headers') }}
          </button>
          <button
            type="button"
            class="sub-btn"
            :class="{ 'is-active': metaSectionOpen === 'rules' }"
            @click="metaSectionOpen = 'rules'"
          >
            {{ t('editor.matchRules') }}
          </button>
        </div>

        <textarea
          v-if="metaSectionOpen === 'headers'"
          class="headers-editor sm-mono-num sm-scroll"
          :value="draft.headersText"
          @input="draftStore.updateField('headersText', ($event.target as HTMLTextAreaElement).value)"
        />
        <div v-else class="rules-hint">
          <pre class="rules-pre sm-mono-num">{{
            JSON.stringify(wsStore.selectedApi?.stubs.find((s) => s.slug === draft?.stubSlug)?.match_rules ?? [], null, 2)
          }}</pre>
        </div>
      </div>

      <div class="mock-body-pane">
        <div class="editor-toolbar">
          <span class="section-label">{{ t('editor.body') }}</span>
          <div class="toolbar-actions">
            <el-select
              :model-value="draft.responseFormat"
              size="small"
              style="width: 88px"
              @update:model-value="(v: 'json' | 'text' | 'xml' | 'html') => draftStore.updateField('responseFormat', v)"
            >
              <el-option label="JSON" value="json" />
              <el-option label="Text" value="text" />
              <el-option label="XML" value="xml" />
              <el-option label="HTML" value="html" />
            </el-select>

            <el-button size="small" @click="onInsertSnippet('${faker.uuid()}')">
              {{ t('editor.insertFn') }}
            </el-button>

            <el-button size="small" @click="onFormatBody">
              <WandSparkles :size="13" :stroke-width="1.75" aria-hidden="true" />
              <span style="margin-left: 4px">{{ t('editor.format') }}</span>
            </el-button>
          </div>
        </div>

        <MonacoTemplateEditor
          :model-value="draft.responseBody"
          :language="draft.responseFormat"
          @update:model-value="(v) => draftStore.updateBody(v)"
        />
      </div>
    </div>
  </div>
</template>

<style scoped>
.mock-tab {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: var(--sm-space-3);
}

.mock-split {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(260px, 340px) minmax(0, 1fr);
  gap: var(--sm-space-3);
}

@container ide-main (max-width: 819px) {
  .mock-split {
    grid-template-columns: 1fr;
    grid-template-rows: auto minmax(260px, 1fr);
  }
}

.mock-config {
  display: flex;
  flex-direction: column;
  gap: var(--sm-space-3);
  min-width: 0;
  min-height: 0;
  border: 1px solid var(--sm-border);
  border-radius: var(--sm-radius-lg);
  padding: var(--sm-space-3);
  background-color: var(--sm-bg-canvas);
}

.mock-body-pane {
  display: flex;
  flex-direction: column;
  gap: var(--sm-space-2);
  min-width: 0;
  min-height: 0;
}

.section-head-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sm-space-2);
}

.mini-add-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 6px;
  border-radius: var(--sm-radius-sm);
  border: 1px solid var(--sm-border);
  background-color: var(--sm-bg-surface);
  color: var(--sm-text-secondary);
  font-size: 11px;
}

.mini-add-btn:hover {
  border-color: var(--sm-primary);
  color: var(--sm-primary);
}

.section-label {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  color: var(--sm-text-muted);
}

.stub-pills {
  display: flex;
  flex-direction: column;
  gap: var(--sm-space-1);
}

.stub-pill {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sm-space-2);
  height: var(--sm-row-h);
  padding: 0 var(--sm-space-2);
  border-radius: var(--sm-radius-md);
  border: 1px solid var(--sm-border);
  background-color: var(--sm-bg-surface);
  color: var(--sm-text-regular);
  font-size: 12px;
}

.stub-pill.is-active {
  border-color: var(--sm-primary);
  background-color: var(--sm-primary-soft);
  color: var(--sm-primary);
  font-weight: 600;
}

.stub-badge {
  font-size: 11px;
  padding: 0 5px;
  border-radius: var(--sm-radius-sm);
  background-color: var(--sm-success-soft);
  color: var(--sm-success);
}

.config-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--sm-space-2);
}

.cfg-field {
  display: flex;
  flex-direction: column;
  gap: var(--sm-space-1);
  font-size: 12px;
  color: var(--sm-text-regular);
}

.sub-switch {
  display: flex;
  gap: var(--sm-space-1);
}

.sub-btn {
  padding: 4px 10px;
  border-radius: var(--sm-radius-sm);
  border: 1px solid var(--sm-border);
  background-color: var(--sm-bg-surface);
  color: var(--sm-text-secondary);
  font-size: 12px;
}

.sub-btn.is-active {
  border-color: var(--sm-primary);
  color: var(--sm-primary);
  background-color: var(--sm-primary-soft);
}

.headers-editor,
.rules-pre {
  flex: 1;
  min-height: 120px;
  width: 100%;
  margin: 0;
  padding: var(--sm-space-2);
  border: 1px solid var(--sm-code-border);
  border-radius: var(--sm-radius-md);
  background-color: var(--sm-code-bg);
  color: var(--sm-code-text);
  font-size: 12px;
  resize: none;
}

.editor-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sm-space-2);
}

.toolbar-actions {
  display: flex;
  align-items: center;
  gap: var(--sm-space-2);
}
</style>

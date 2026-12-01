<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ElMessage } from 'element-plus'
import { BookmarkPlus, Send } from 'lucide-vue-next'
import { sidecarClient, type ProxySendResponse } from '../services/sidecarClient.ts'
import { useWorkspacesStore } from '../stores/workspaces.ts'
import { prettyJsonLossless } from '../utils/jsonPretty.ts'

const { t } = useI18n()
const wsStore = useWorkspacesStore()

const method = ref('GET')
const url = ref('')
const reqTab = ref<'headers' | 'body'>('headers')
const headersText = ref('{\n  "Content-Type": "application/json"\n}')
const bodyText = ref('')
const selectedEnvId = ref<string>('')
const sending = ref(false)
const responseData = ref<ProxySendResponse | null>(null)
const errorMsg = ref('')

const saveStubOpen = ref(false)
const stubName = ref('Captured Stub')

const environments = computed(() => wsStore.activeWorkspace?.project.environments ?? [])

watch(
  [() => wsStore.activeWorkspace, () => wsStore.selectedApi],
  ([ws, api]) => {
    if (!api) return
    method.value = (api.method || 'GET').toUpperCase()
    const port = ws?.effective_port ?? 9001
    const basePath = ws?.project.base_path ?? '/mock'
    const normalizedBase = basePath.startsWith('/') ? basePath : `/${basePath}`
    const apiPath = api.path.startsWith('/') ? api.path : `/${api.path}`
    url.value = `http://127.0.0.1:${port}${normalizedBase === '/' ? '' : normalizedBase}${apiPath}`
  },
  { immediate: true },
)

async function onSend(): Promise<void> {
  if (!url.value.trim()) return
  sending.value = true
  errorMsg.value = ''
  try {
    let parsedHeaders: Record<string, string> = {}
    if (headersText.value.trim()) {
      parsedHeaders = JSON.parse(headersText.value)
    }
    responseData.value = await sidecarClient.proxySend({
      workspace_id: wsStore.activeWorkspaceId,
      method: method.value,
      url: url.value.trim(),
      headers: parsedHeaders,
      body: bodyText.value || undefined,
      env_id: selectedEnvId.value || null,
    })
  } catch (e: unknown) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
  } finally {
    sending.value = false
  }
}

const formattedResponseBody = computed(() => {
  if (!responseData.value) return ''
  return prettyJsonLossless(responseData.value.body_text)
})

async function onSaveAsStub(): Promise<void> {
  const wid = wsStore.activeWorkspaceId
  const api = wsStore.selectedApi
  if (wid == null || !api || !responseData.value) return
  await sidecarClient.saveStubFromResponse(wid, api.slug, {
    name: stubName.value.trim() || 'Captured Stub',
    status_code: responseData.value.status_code,
    response_headers: responseData.value.headers,
    response_body: responseData.value.body_text,
    response_format: 'json',
  })
  await wsStore.refreshActiveTree()
  saveStubOpen.value = false
  ElMessage.success(t('editor.saved'))
}
</script>

<template>
  <div class="debug-tab" data-testid="debug-tab">
    <div class="debug-toolbar">
      <el-select v-model="method" size="small" style="width: 96px">
        <el-option v-for="m in ['GET', 'POST', 'PUT', 'DELETE', 'PATCH']" :key="m" :label="m" :value="m" />
      </el-select>

      <el-input
        v-model="url"
        size="small"
        class="url-input sm-mono-num"
        :placeholder="t('debug.urlPlaceholder')"
      />

      <el-select
        v-model="selectedEnvId"
        size="small"
        clearable
        style="width: 150px"
        :placeholder="t('debug.noEnvironment')"
      >
        <el-option v-for="env in environments" :key="env.id" :label="env.name" :value="env.id" />
      </el-select>

      <el-button type="primary" size="small" :loading="sending" data-testid="debug-send-btn" @click="onSend">
        <Send :size="13" :stroke-width="1.75" aria-hidden="true" />
        <span style="margin-left: 4px">{{ sending ? t('debug.sending') : t('debug.send') }}</span>
      </el-button>
    </div>

    <div class="debug-split">
      <div class="debug-pane">
        <div class="pane-head">
          <button
            type="button"
            class="pane-tab"
            :class="{ 'is-active': reqTab === 'headers' }"
            @click="reqTab = 'headers'"
          >
            {{ t('debug.headers') }}
          </button>
          <button
            type="button"
            class="pane-tab"
            :class="{ 'is-active': reqTab === 'body' }"
            @click="reqTab = 'body'"
          >
            {{ t('debug.body') }}
          </button>
        </div>

        <textarea
          v-if="reqTab === 'headers'"
          v-model="headersText"
          class="code-area sm-mono-num sm-scroll"
        />
        <textarea
          v-else
          v-model="bodyText"
          class="code-area sm-mono-num sm-scroll"
        />
      </div>

      <div class="debug-pane">
        <div class="pane-head pane-head--between">
          <div class="resp-meta sm-mono-num">
            <span>{{ t('debug.response') }}</span>
            <span v-if="responseData" class="status-chip">{{ responseData.status_code }}</span>
            <span v-if="responseData" class="latency-chip">{{ responseData.latency_ms }}ms</span>
          </div>
          <el-button
            v-if="responseData && wsStore.selectedApi"
            size="small"
            data-testid="save-as-stub-btn"
            @click="saveStubOpen = true"
          >
            <BookmarkPlus :size="13" :stroke-width="1.75" aria-hidden="true" />
            <span style="margin-left: 4px">{{ t('debug.saveAsStub') }}</span>
          </el-button>
        </div>

        <p v-if="errorMsg" class="err-box">{{ errorMsg }}</p>
        <pre v-else class="resp-pre sm-mono-num sm-scroll">{{ formattedResponseBody }}</pre>
      </div>
    </div>

    <el-dialog v-model="saveStubOpen" :title="t('debug.saveAsStub')" width="380px">
      <el-input v-model="stubName" size="small" :placeholder="t('debug.stubName')" />
      <template #footer>
        <el-button @click="saveStubOpen = false">{{ t('modals.cancel') }}</el-button>
        <el-button type="primary" @click="onSaveAsStub">{{ t('editor.save') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.debug-tab {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: var(--sm-space-3);
  padding: var(--sm-space-3);
}

.debug-toolbar {
  display: flex;
  align-items: center;
  gap: var(--sm-space-2);
}

.url-input {
  flex: 1;
  min-width: 0;
}

.debug-split {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--sm-space-3);
}

@container ide-main (max-width: 819px) {
  .debug-split {
    grid-template-columns: 1fr;
    grid-template-rows: 1fr 1fr;
  }
}

.debug-pane {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--sm-border);
  border-radius: var(--sm-radius-lg);
  overflow: hidden;
  background-color: var(--sm-bg-canvas);
}

.pane-head {
  display: flex;
  align-items: center;
  gap: var(--sm-space-2);
  padding: var(--sm-space-2);
  border-bottom: 1px solid var(--sm-border);
}

.pane-head--between {
  justify-content: space-between;
}

.pane-tab {
  padding: 2px 8px;
  border-radius: var(--sm-radius-sm);
  border: 1px solid transparent;
  background: transparent;
  font-size: 12px;
  color: var(--sm-text-secondary);
}

.pane-tab.is-active {
  background-color: var(--sm-primary-soft);
  color: var(--sm-primary);
  font-weight: 600;
}

.resp-meta {
  display: flex;
  align-items: center;
  gap: var(--sm-space-2);
  font-size: 12px;
}

.status-chip {
  padding: 1px 6px;
  border-radius: var(--sm-radius-sm);
  background-color: var(--sm-success-soft);
  color: var(--sm-success);
}

.latency-chip {
  color: var(--sm-text-muted);
}

.code-area,
.resp-pre {
  flex: 1;
  min-height: 0;
  margin: 0;
  padding: var(--sm-space-3);
  border: none;
  background-color: var(--sm-code-bg);
  color: var(--sm-code-text);
  font-size: 12.5px;
  resize: none;
  outline: none;
}

.err-box {
  margin: var(--sm-space-3);
  padding: var(--sm-space-2);
  border-radius: var(--sm-radius-md);
  background-color: var(--sm-danger-soft);
  color: var(--sm-danger);
}
</style>

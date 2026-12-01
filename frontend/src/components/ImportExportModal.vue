<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ElMessage } from 'element-plus'
import { sidecarClient } from '../services/sidecarClient.ts'
import { useWorkspacesStore } from '../stores/workspaces.ts'

const props = defineProps<{
  visible: boolean
}>()

const emit = defineEmits<{
  (e: 'update:visible', val: boolean): void
}>()

const { t } = useI18n()
const wsStore = useWorkspacesStore()

const activeTab = ref<'import' | 'export'>('import')
const importFormat = ref<'har' | 'openapi' | 'simmock'>('openapi')
const exportFormat = ref<'simmock' | 'openapi'>('simmock')
const payloadText = ref('')
const exportedText = ref('')
const statusMsg = ref('')
const busy = ref(false)

async function onImport(): Promise<void> {
  const wid = wsStore.activeWorkspaceId
  if (wid == null || !payloadText.value.trim()) return
  busy.value = true
  statusMsg.value = ''
  try {
    let body: Record<string, unknown>
    if (importFormat.value === 'openapi') {
      try {
        body = { spec: JSON.parse(payloadText.value) }
      } catch {
        // Support raw YAML OpenAPI specs cleanly
        body = { spec: payloadText.value }
      }
    } else if (importFormat.value === 'har') {
      body = { har: JSON.parse(payloadText.value) }
    } else {
      body = { data: JSON.parse(payloadText.value) }
    }
    await sidecarClient.importIntoWorkspace(wid, importFormat.value, body)
    await wsStore.refreshActiveTree()
    emit('update:visible', false)
    ElMessage.success(t('editor.saved'))
  } catch (e: unknown) {
    statusMsg.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

async function onExport(): Promise<void> {
  const wid = wsStore.activeWorkspaceId
  if (wid == null) return
  busy.value = true
  statusMsg.value = ''
  try {
    const out = await sidecarClient.exportWorkspace(wid, exportFormat.value)
    exportedText.value = JSON.stringify(out, null, 2)
  } catch (e: unknown) {
    statusMsg.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <el-dialog
    :model-value="props.visible"
    :title="t('modals.importExportTitle')"
    width="620px"
    @close="emit('update:visible', false)"
  >
    <el-tabs v-model="activeTab">
      <el-tab-pane :label="t('modals.importTab')" name="import">
        <div class="ie-pane">
          <div class="ie-row">
            <span>{{ t('modals.formatLabel') }}</span>
            <el-select v-model="importFormat" size="small">
              <el-option label="OpenAPI 3" value="openapi" />
              <el-option label="HAR" value="har" />
              <el-option label="SimMock Bundle" value="simmock" />
            </el-select>
          </div>
          <el-input
            v-model="payloadText"
            type="textarea"
            :rows="8"
            :placeholder="t('modals.contentLabel')"
          />
          <el-button type="primary" :loading="busy" @click="onImport">
            {{ t('modals.importAction') }}
          </el-button>
        </div>
      </el-tab-pane>

      <el-tab-pane :label="t('modals.exportTab')" name="export">
        <div class="ie-pane">
          <div class="ie-row">
            <span>{{ t('modals.formatLabel') }}</span>
            <el-select v-model="exportFormat" size="small">
              <el-option label="SimMock Bundle" value="simmock" />
              <el-option label="OpenAPI 3" value="openapi" />
            </el-select>
            <el-button type="primary" :loading="busy" @click="onExport">
              {{ t('modals.exportAction') }}
            </el-button>
          </div>
          <el-input v-model="exportedText" type="textarea" :rows="8" readonly class="sm-mono-num" />
        </div>
      </el-tab-pane>
    </el-tabs>

    <p v-if="statusMsg" class="ie-err">{{ statusMsg }}</p>
  </el-dialog>
</template>

<style scoped>
.ie-pane {
  display: flex;
  flex-direction: column;
  gap: var(--sm-space-3);
}

.ie-row {
  display: flex;
  align-items: center;
  gap: var(--sm-space-2);
}

.ie-err {
  margin: var(--sm-space-2) 0 0;
  color: var(--sm-danger);
  font-size: 12px;
}
</style>

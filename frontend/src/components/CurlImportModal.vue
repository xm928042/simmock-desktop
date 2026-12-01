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

const commandText = ref('')
const loading = ref(false)
const errorMsg = ref('')

async function onImport(): Promise<void> {
  const wid = wsStore.activeWorkspaceId
  if (wid == null) {
    ElMessage.warning(t('tree.noWorkspaceSelected'))
    return
  }
  if (!commandText.value.trim()) return
  loading.value = true
  errorMsg.value = ''
  try {
    const res = await sidecarClient.importIntoWorkspace(wid, 'curl', {
      command: commandText.value.trim(),
      create_api: true,
    })
    await wsStore.refreshActiveTree()
    if (typeof res.created_slug === 'string' && res.created_slug) {
      wsStore.selectApi(res.created_slug)
    }
    commandText.value = ''
    emit('update:visible', false)
    ElMessage.success(t('editor.saved'))
  } catch (e: unknown) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <el-dialog
    :model-value="props.visible"
    :title="t('modals.curlTitle')"
    width="560px"
    @close="emit('update:visible', false)"
  >
    <div class="curl-body">
      <el-input
        v-model="commandText"
        type="textarea"
        :rows="6"
        :placeholder="t('modals.curlPlaceholder')"
        data-testid="curl-import-input"
      />
      <p v-if="errorMsg" class="err-msg">{{ errorMsg }}</p>
    </div>
    <template #footer>
      <el-button @click="emit('update:visible', false)">{{ t('modals.cancel') }}</el-button>
      <el-button type="primary" :loading="loading" data-testid="curl-import-submit" @click="onImport">
        {{ t('modals.importAction') }}
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.curl-body {
  display: flex;
  flex-direction: column;
  gap: var(--sm-space-2);
}

.err-msg {
  margin: 0;
  color: var(--sm-danger);
  font-size: 12px;
}
</style>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ElMessage } from 'element-plus'
import { AlertTriangle, Folder, Plus, Search, Trash2 } from 'lucide-vue-next'
import { useWorkspacesStore } from '../stores/workspaces.ts'
import { sidecarClient } from '../services/sidecarClient.ts'

const emit = defineEmits<{
  (e: 'openParseErrors'): void
}>()

const { t } = useI18n()
const wsStore = useWorkspacesStore()

const filterText = ref('')
const createOpen = ref(false)
const newMethod = ref('GET')
const newPath = ref('/api/v1/example')
const newName = ref('')
const creating = ref(false)

const filteredApis = computed(() => {
  const q = filterText.value.trim().toLowerCase()
  const list = wsStore.activeApis
  if (!q) return list
  return list.filter(
    (a) =>
      a.path.toLowerCase().includes(q) ||
      a.name.toLowerCase().includes(q) ||
      a.method.toLowerCase().includes(q),
  )
})

const groupedApis = computed(() => {
  const groups = new Map<string, typeof filteredApis.value>()
  for (const api of filteredApis.value) {
    const dir = api.directory_path || '/'
    const arr = groups.get(dir) ?? []
    arr.push(api)
    groups.set(dir, arr)
  }
  return Array.from(groups.entries()).map(([dir, apis]) => ({ dir, apis }))
})

async function onCreateApi(): Promise<void> {
  const wid = wsStore.activeWorkspaceId
  if (wid == null) {
    ElMessage.warning(t('tree.noWorkspaceSelected'))
    return
  }
  if (!newPath.value.trim()) return
  creating.value = true
  try {
    const created = await sidecarClient.createApi(wid, {
      method: newMethod.value,
      path: newPath.value.trim(),
      name: newName.value.trim() || newPath.value.trim(),
      response_body: JSON.stringify({ code: 0, message: 'ok' }, null, 2),
    })
    await wsStore.refreshActiveTree()
    wsStore.selectApi(created.slug)
    createOpen.value = false
    newName.value = ''
    ElMessage.success(t('editor.saved'))
  } catch (e: unknown) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  } finally {
    creating.value = false
  }
}

async function onDeleteApi(slug: string): Promise<void> {
  const wid = wsStore.activeWorkspaceId
  if (wid == null) return
  try {
    await sidecarClient.deleteApi(wid, slug)
    await wsStore.refreshActiveTree()
  } catch (e: unknown) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  }
}
</script>

<template>
  <div class="workspace-tree" data-testid="workspace-tree">
    <div class="tree-header">
      <div class="search-box">
        <Search :size="14" :stroke-width="1.75" class="search-icon" aria-hidden="true" />
        <input
          v-model="filterText"
          type="text"
          class="search-input"
          :placeholder="t('tree.searchPlaceholder')"
          :aria-label="t('tree.searchPlaceholder')"
        />
      </div>
      <button
        type="button"
        class="icon-action"
        data-testid="create-api-btn"
        :title="t('tree.createApi')"
        :aria-label="t('tree.createApi')"
        @click="createOpen = true"
      >
        <Plus :size="15" :stroke-width="1.75" aria-hidden="true" />
      </button>
    </div>

    <button
      v-if="wsStore.activeParseErrors.length > 0"
      type="button"
      class="parse-banner"
      @click="emit('openParseErrors')"
    >
      <AlertTriangle :size="14" :stroke-width="1.75" aria-hidden="true" />
      <span class="sm-truncate">{{ t('tree.parseWarning') }} ({{ wsStore.activeParseErrors.length }})</span>
    </button>

    <div class="tree-list sm-scroll">
      <div v-if="groupedApis.length === 0" class="tree-empty">
        {{ t('tree.empty') }}
      </div>

      <div v-for="group in groupedApis" :key="group.dir" class="tree-group">
        <div v-if="group.dir !== '/'" class="group-label">
          <Folder :size="13" :stroke-width="1.75" aria-hidden="true" />
          <span class="sm-truncate">{{ group.dir }}</span>
        </div>

        <div
          v-for="api in group.apis"
          :key="api.slug"
          class="api-row"
          :class="{ 'is-selected': api.slug === wsStore.selectedApiSlug }"
          :data-testid="`api-node-${api.slug}`"
        >
          <button
            type="button"
            class="api-select-btn"
            :title="`${api.method.toUpperCase()} ${api.path}`"
            @click="wsStore.selectApi(api.slug)"
          >
            <span class="sm-method-chip" :data-method="api.method.toUpperCase()">
              {{ api.method.toUpperCase() }}
            </span>
            <span class="api-meta">
              <span class="api-path sm-truncate">{{ api.path }}</span>
              <span v-if="api.name && api.name !== api.path" class="api-name sm-truncate">
                {{ api.name }}
              </span>
            </span>
          </button>
          <button
            type="button"
            class="row-delete-btn"
            :title="t('tree.deleteApi')"
            :aria-label="t('tree.deleteApi')"
            @click.stop="onDeleteApi(api.slug)"
          >
            <Trash2 :size="13" :stroke-width="1.75" aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>

    <el-dialog v-model="createOpen" :title="t('tree.createApi')" width="420px">
      <div class="create-form">
        <label class="form-field">
          <span>{{ t('editor.method') }}</span>
          <el-select v-model="newMethod" size="small">
            <el-option v-for="m in ['GET', 'POST', 'PUT', 'DELETE', 'PATCH']" :key="m" :label="m" :value="m" />
          </el-select>
        </label>
        <label class="form-field">
          <span>{{ t('editor.path') }}</span>
          <el-input v-model="newPath" size="small" placeholder="/users" data-testid="create-api-path" />
        </label>
        <label class="form-field">
          <span>{{ t('editor.apiName') }}</span>
          <el-input v-model="newName" size="small" placeholder="List Users" data-testid="create-api-name" />
        </label>
      </div>
      <template #footer>
        <el-button @click="createOpen = false">{{ t('modals.cancel') }}</el-button>
        <el-button type="primary" :loading="creating" data-testid="create-api-submit" @click="onCreateApi">
          {{ t('modals.create') }}
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.workspace-tree {
  height: 100%;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}

.tree-header {
  display: flex;
  align-items: center;
  gap: var(--sm-space-1);
  padding: var(--sm-space-2);
  border-bottom: 1px solid var(--sm-border-subtle);
}

.search-box {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: var(--sm-space-1);
  height: var(--sm-compact-h);
  padding: 0 var(--sm-space-2);
  border-radius: var(--sm-radius-md);
  border: 1px solid var(--sm-border);
  background-color: var(--sm-bg-canvas);
}

.search-icon {
  color: var(--sm-text-muted);
  flex-shrink: 0;
}

.search-input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  outline: none;
  font-size: 12px;
  color: var(--sm-text-primary);
}

.icon-action {
  width: var(--sm-icon-btn);
  height: var(--sm-compact-h);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--sm-radius-md);
  border: 1px solid var(--sm-border);
  background-color: var(--sm-bg-surface);
  color: var(--sm-text-regular);
  flex-shrink: 0;
}

.icon-action:hover {
  border-color: var(--sm-primary);
  color: var(--sm-primary);
}

.parse-banner {
  display: flex;
  align-items: center;
  gap: var(--sm-space-2);
  margin: var(--sm-space-2) var(--sm-space-2) 0;
  padding: var(--sm-space-1) var(--sm-space-2);
  border-radius: var(--sm-radius-sm);
  border: 1px solid var(--sm-border);
  background-color: var(--sm-warning-soft);
  color: var(--sm-warning);
  font-size: 12px;
}

.tree-list {
  flex: 1;
  min-height: 0;
  padding: var(--sm-space-2);
}

.tree-empty {
  padding: var(--sm-space-4) var(--sm-space-2);
  color: var(--sm-text-muted);
  font-size: 12px;
  line-height: 1.5;
}

.tree-group {
  margin-bottom: var(--sm-space-2);
}

.group-label {
  display: flex;
  align-items: center;
  gap: var(--sm-space-1);
  padding: 2px var(--sm-space-1);
  font-size: 11px;
  font-weight: 600;
  color: var(--sm-text-muted);
}

.api-row {
  display: flex;
  align-items: center;
  min-height: var(--sm-row-h);
  border-radius: var(--sm-radius-md);
  margin-bottom: 2px;
  border: 1px solid transparent;
}

.api-row:hover {
  background-color: var(--sm-bg-subtle);
}

.api-row.is-selected {
  background-color: var(--sm-primary-soft);
  border-color: var(--sm-primary);
}

.api-select-btn {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: var(--sm-space-2);
  padding: 4px 6px;
  border: none;
  background: transparent;
  text-align: left;
}

.api-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.api-path {
  font-family: var(--sm-font-mono);
  font-size: 12px;
  color: var(--sm-text-primary);
}

.api-name {
  font-size: 11px;
  color: var(--sm-text-muted);
}

.row-delete-btn {
  width: 24px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  color: var(--sm-text-muted);
  opacity: 0;
  flex-shrink: 0;
}

.api-row:hover .row-delete-btn,
.api-row:focus-within .row-delete-btn {
  opacity: 1;
}

.row-delete-btn:hover {
  color: var(--sm-danger);
}

.create-form {
  display: flex;
  flex-direction: column;
  gap: var(--sm-space-3);
}

.form-field {
  display: flex;
  flex-direction: column;
  gap: var(--sm-space-1);
  font-size: 12px;
  color: var(--sm-text-regular);
}
</style>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ElMessage } from 'element-plus'
import { AlertTriangle, Save } from 'lucide-vue-next'
import MockTemplateTab from './MockTemplateTab.vue'
import { useEditorDraftStore } from '../stores/editorDraft.ts'
import { useThemeStore } from '../stores/theme.ts'
import { useWorkspacesStore } from '../stores/workspaces.ts'
import { formatShortcut } from '../utils/shortcut.ts'

const { t } = useI18n()
const draftStore = useEditorDraftStore()
const wsStore = useWorkspacesStore()
const theme = useThemeStore()

const activeSubTab = ref<'mock' | 'debug'>('mock')

const saveShortcut = computed(() => formatShortcut('S', theme.platform))

watch(
  () => wsStore.selectedApi,
  (api) => {
    if (!api) {
      draftStore.loadFromApi(null)
      return
    }
    if (draftStore.draft?.slug === api.slug && draftStore.isDirty) {
      draftStore.onWorkspaceReloaded(api)
      return
    }
    draftStore.loadFromApi(api)
  },
  { immediate: true },
)

async function onSave(): Promise<void> {
  const wid = wsStore.activeWorkspaceId
  const api = wsStore.selectedApi
  if (wid == null || !api) return
  try {
    await draftStore.saveDraft(wid, api)
    await wsStore.refreshActiveTree()
    ElMessage.success(t('editor.saved'))
  } catch (e: unknown) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  }
}

function onKeyDown(ev: KeyboardEvent): void {
  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's') {
    ev.preventDefault()
    void onSave()
  }
}

onMounted(() => window.addEventListener('keydown', onKeyDown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeyDown))
</script>

<template>
  <div v-if="draftStore.draft" class="unified-bar" data-testid="unified-request-bar">
    <div v-if="draftStore.pendingExternalChange" class="conflict-bar">
      <div class="conflict-text">
        <AlertTriangle :size="15" :stroke-width="1.75" aria-hidden="true" />
        <strong>{{ t('editor.externalConflictTitle') }}</strong>
        <span>{{ t('editor.externalConflictDesc') }}</span>
      </div>
      <div class="conflict-actions">
        <el-button size="small" @click="draftStore.keepLocal()">
          {{ t('editor.keepLocal') }}
        </el-button>
        <el-button size="small" type="primary" @click="draftStore.acceptExternal()">
          {{ t('editor.acceptExternal') }}
        </el-button>
      </div>
    </div>

    <div class="bar-top">
      <div class="bar-meta">
        <span class="sm-method-chip" :data-method="draftStore.draft.method">
          {{ draftStore.draft.method }}
        </span>
        <span class="bar-path sm-mono-num sm-truncate" :title="draftStore.draft.path">
          {{ draftStore.draft.path }}
        </span>
        <span class="bar-name sm-truncate">{{ draftStore.draft.name }}</span>
        <span v-if="draftStore.isDirty" class="dirty-badge">{{ t('editor.dirty') }}</span>
      </div>

      <div class="bar-controls">
        <div class="tab-switch">
          <button
            type="button"
            class="tab-btn"
            :class="{ 'is-active': activeSubTab === 'mock' }"
            @click="activeSubTab = 'mock'"
          >
            {{ t('editor.tabMock') }}
          </button>
          <button
            type="button"
            class="tab-btn"
            :class="{ 'is-active': activeSubTab === 'debug' }"
            data-testid="tab-debug-btn"
            @click="activeSubTab = 'debug'"
          >
            {{ t('editor.tabDebug') }}
          </button>
        </div>

        <el-button
          type="primary"
          size="small"
          :disabled="!draftStore.isDirty"
          :loading="draftStore.saving"
          data-testid="save-draft-btn"
          :title="`${t('editor.save')} (${saveShortcut})`"
          @click="onSave"
        >
          <Save :size="14" :stroke-width="1.75" aria-hidden="true" />
          <span style="margin-left: 4px">{{ t('editor.save') }}</span>
        </el-button>
      </div>
    </div>

    <MockTemplateTab v-if="activeSubTab === 'mock'" />
    <slot v-else name="debug" />
  </div>
</template>

<style scoped>
.unified-bar {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.conflict-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sm-space-3);
  padding: var(--sm-space-2) var(--sm-space-3);
  background-color: var(--sm-warning-soft);
  border-bottom: 1px solid var(--sm-border);
  color: var(--sm-warning);
  font-size: 12px;
}

.conflict-text {
  display: flex;
  align-items: center;
  gap: var(--sm-space-2);
  min-width: 0;
}

.conflict-actions {
  display: flex;
  gap: var(--sm-space-2);
  flex-shrink: 0;
}

.bar-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sm-space-3);
  padding: var(--sm-space-2) var(--sm-space-3);
  border-bottom: 1px solid var(--sm-border);
  background-color: var(--sm-bg-canvas);
}

.bar-meta {
  display: flex;
  align-items: center;
  gap: var(--sm-space-2);
  min-width: 0;
}

.bar-path {
  font-size: 13px;
  font-weight: 600;
  color: var(--sm-text-primary);
}

.bar-name {
  font-size: 12px;
  color: var(--sm-text-secondary);
}

.dirty-badge {
  padding: 1px 6px;
  border-radius: var(--sm-radius-pill);
  background-color: var(--sm-warning-soft);
  color: var(--sm-warning);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.bar-controls {
  display: flex;
  align-items: center;
  gap: var(--sm-space-2);
  flex-shrink: 0;
}

.tab-switch {
  display: inline-flex;
  padding: 2px;
  border-radius: var(--sm-radius-md);
  border: 1px solid var(--sm-border);
  background-color: var(--sm-bg-surface);
}

.tab-btn {
  padding: 3px 10px;
  border: none;
  border-radius: var(--sm-radius-sm);
  background: transparent;
  color: var(--sm-text-secondary);
  font-size: 12px;
  font-weight: 500;
}

.tab-btn.is-active {
  background-color: var(--sm-primary-soft);
  color: var(--sm-primary);
  font-weight: 600;
}
</style>

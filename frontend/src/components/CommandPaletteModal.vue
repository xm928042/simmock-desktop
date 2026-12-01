<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Command, Folder, Globe, Search } from 'lucide-vue-next'
import { useWorkspacesStore } from '../stores/workspaces.ts'
import {
  buildCommandItems,
  filterCommandItems,
  moveCommandIndex,
  type CommandPaletteItem,
} from '../utils/commandPalette.ts'

const props = defineProps<{
  visible: boolean
}>()

const emit = defineEmits<{
  (e: 'update:visible', val: boolean): void
  (e: 'runAction', actionId: string): void
}>()

const { t } = useI18n()
const wsStore = useWorkspacesStore()

const query = ref('')
const activeIdx = ref(0)
const inputRef = ref<HTMLInputElement | null>(null)

const allItems = computed(() =>
  buildCommandItems({
    workspaces: wsStore.workspaces,
    apis: wsStore.activeApis,
  }),
)

const filtered = computed(() => filterCommandItems(allItems.value, query.value))

watch(
  () => props.visible,
  async (open) => {
    if (open) {
      query.value = ''
      activeIdx.value = 0
      await nextTick()
      inputRef.value?.focus()
    }
  },
)

watch(filtered, (list) => {
  if (activeIdx.value >= list.length) {
    activeIdx.value = 0
  }
})

function close(): void {
  emit('update:visible', false)
}

function executeItem(item: CommandPaletteItem): void {
  if (item.kind === 'api' && item.apiSlug) {
    wsStore.selectApi(item.apiSlug)
  } else if (item.kind === 'workspace' && item.workspaceId != null) {
    void wsStore.selectWorkspace(item.workspaceId)
  } else if (item.kind === 'action' && item.actionId) {
    emit('runAction', item.actionId)
  }
  close()
}

function onKeyDown(ev: KeyboardEvent): void {
  if (ev.key === 'Escape') {
    ev.preventDefault()
    close()
    return
  }
  if (ev.key === 'ArrowDown') {
    ev.preventDefault()
    activeIdx.value = moveCommandIndex(activeIdx.value, 1, filtered.value.length)
  } else if (ev.key === 'ArrowUp') {
    ev.preventDefault()
    activeIdx.value = moveCommandIndex(activeIdx.value, -1, filtered.value.length)
  } else if (ev.key === 'Enter' && filtered.value[activeIdx.value]) {
    ev.preventDefault()
    executeItem(filtered.value[activeIdx.value])
  }
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="visible"
      class="palette-backdrop"
      data-testid="command-palette-modal"
      role="dialog"
      aria-modal="true"
      @click.self="close"
      @keydown="onKeyDown"
    >
      <div class="palette-card">
        <div class="palette-input-row">
          <Search :size="16" :stroke-width="1.75" class="palette-icon" aria-hidden="true" />
          <input
            ref="inputRef"
            v-model="query"
            type="text"
            class="palette-input"
            :placeholder="t('modals.commandPlaceholder')"
          />
        </div>

        <div class="palette-results sm-scroll">
          <div v-if="filtered.length === 0" class="palette-empty">
            {{ t('modals.commandEmpty') }}
          </div>
          <button
            v-for="(item, idx) in filtered"
            :key="item.id"
            type="button"
            class="palette-row"
            :class="{ 'is-active': idx === activeIdx }"
            @mouseenter="activeIdx = idx"
            @click="executeItem(item)"
          >
            <span v-if="item.kind === 'api' && item.method" class="sm-method-chip" :data-method="item.method">
              {{ item.method }}
            </span>
            <Folder v-else-if="item.kind === 'workspace'" :size="15" :stroke-width="1.75" aria-hidden="true" />
            <Command v-else :size="15" :stroke-width="1.75" aria-hidden="true" />
            <span class="palette-title sm-truncate">{{ item.title }}</span>
            <span class="palette-sub sm-truncate sm-mono-num">{{ item.subtitle }}</span>
            <Globe v-if="item.kind === 'workspace'" :size="13" :stroke-width="1.75" aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.palette-backdrop {
  position: fixed;
  inset: 0;
  z-index: var(--sm-z-modal);
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding-top: 12vh;
  background-color: var(--sm-primary-soft);
}

.palette-card {
  width: min(620px, 92vw);
  max-height: 64vh;
  display: flex;
  flex-direction: column;
  background-color: var(--sm-bg-elevated);
  border: 1px solid var(--sm-border);
  border-radius: var(--sm-radius-modal);
  box-shadow: var(--sm-shadow-modal);
  overflow: hidden;
}

.palette-input-row {
  display: flex;
  align-items: center;
  gap: var(--sm-space-2);
  padding: var(--sm-space-3);
  border-bottom: 1px solid var(--sm-border);
}

.palette-icon {
  color: var(--sm-text-muted);
  flex-shrink: 0;
}

.palette-input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  outline: none;
  font-size: 13px;
  color: var(--sm-text-primary);
}

.palette-results {
  max-height: 360px;
  padding: var(--sm-space-1);
}

.palette-empty {
  padding: var(--sm-space-4);
  text-align: center;
  color: var(--sm-text-muted);
}

.palette-row {
  width: 100%;
  display: flex;
  align-items: center;
  gap: var(--sm-space-2);
  padding: var(--sm-space-2);
  border: none;
  border-radius: var(--sm-radius-md);
  background: transparent;
  text-align: left;
  color: var(--sm-text-primary);
}

.palette-row.is-active {
  background-color: var(--sm-primary-soft);
}

.palette-title {
  flex: 1;
  font-weight: 500;
}

.palette-sub {
  color: var(--sm-text-muted);
  font-size: 12px;
  max-width: 240px;
}
</style>

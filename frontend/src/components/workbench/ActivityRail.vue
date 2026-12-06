<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Database,
  Gauge,
  GitBranch,
  Layers,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Settings,
  Sun,
} from 'lucide-vue-next'
import type { Component } from 'vue'
import { setLocale as setI18nLocale } from '../../i18n/index.ts'
import { useWorkbenchStore, type ActivityModule } from '../../stores/workbench.ts'

interface RailModuleItem {
  id: ActivityModule
  labelKey: string
  icon: Component
}

const { t } = useI18n()
const workbench = useWorkbenchStore()

const modules: RailModuleItem[] = [
  { id: 'collections', labelKey: 'workbench.moduleCollections', icon: Layers },
  { id: 'scenarios', labelKey: 'workbench.moduleScenarios', icon: GitBranch },
  { id: 'load', labelKey: 'workbench.moduleLoad', icon: Gauge },
  { id: 'bank', labelKey: 'workbench.moduleBank', icon: Database },
  { id: 'sync', labelKey: 'workbench.moduleSync', icon: RefreshCw },
]

const localeBadge = computed(() => (workbench.locale === 'zh-CN' ? '中' : 'EN'))

const themeTooltip = computed(() =>
  workbench.theme === 'dark' ? t('topbar.themeLight') : t('topbar.themeDark'),
)

const sidebarTooltip = computed(() =>
  workbench.sidebarCollapsed ? t('workbench.expandSidebar') : t('workbench.collapseSidebar'),
)

function selectModule(mod: ActivityModule): void {
  workbench.setActiveModule(mod)
}

async function handleToggleTheme(): Promise<void> {
  await workbench.toggleTheme()
}

function handleToggleLocale(): void {
  const next = workbench.locale === 'zh-CN' ? 'en-US' : 'zh-CN'
  workbench.setLocale(next)
  setI18nLocale(next)
}
</script>

<template>
  <nav class="activity-rail" :aria-label="t('app.title')">
    <div class="rail-group">
      <button
        v-for="item in modules"
        :key="item.id"
        type="button"
        class="rail-btn"
        :class="{ 'is-active': workbench.activeModule === item.id }"
        :title="t(item.labelKey)"
        :aria-label="t(item.labelKey)"
        :aria-pressed="workbench.activeModule === item.id"
        @click="selectModule(item.id)"
      >
        <span class="rail-indicator" aria-hidden="true" />
        <component :is="item.icon" :size="18" :stroke-width="1.8" />
      </button>
    </div>

    <div class="rail-group rail-group--bottom">
      <button
        type="button"
        class="rail-btn"
        :title="sidebarTooltip"
        :aria-label="sidebarTooltip"
        @click="workbench.toggleSidebar()"
      >
        <PanelLeftOpen v-if="workbench.sidebarCollapsed" :size="17" :stroke-width="1.8" />
        <PanelLeftClose v-else :size="17" :stroke-width="1.8" />
      </button>

      <button
        type="button"
        class="rail-btn"
        :title="themeTooltip"
        :aria-label="themeTooltip"
        @click="handleToggleTheme"
      >
        <Sun v-if="workbench.theme === 'dark'" :size="17" :stroke-width="1.8" />
        <Moon v-else :size="17" :stroke-width="1.8" />
      </button>

      <button
        type="button"
        class="rail-btn rail-btn--locale sm-mono"
        :title="t('workbench.commandToggleLocale')"
        :aria-label="t('workbench.commandToggleLocale')"
        @click="handleToggleLocale"
      >
        {{ localeBadge }}
      </button>

      <button
        type="button"
        class="rail-btn"
        :class="{ 'is-active': workbench.settingsModalOpen }"
        :title="t('nav.settings')"
        :aria-label="t('nav.settings')"
        @click="workbench.setSettingsModalOpen(true)"
      >
        <span class="rail-indicator" aria-hidden="true" />
        <Settings :size="17" :stroke-width="1.8" />
      </button>
    </div>
  </nav>
</template>

<style scoped>
.activity-rail {
  width: var(--sm-rail-w);
  flex: 0 0 var(--sm-rail-w);
  height: 100%;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  align-items: center;
  padding: 8px 0 10px;
  background: var(--sm-wb-panel-alt);
  border-right: 1px solid var(--sm-wb-border);
  user-select: none;
}

.rail-group {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  width: 100%;
}

.rail-group--bottom {
  padding-top: 8px;
  border-top: 1px solid var(--sm-wb-border-subtle);
}

.rail-btn {
  position: relative;
  width: 38px;
  height: 36px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--sm-wb-radius-md);
  background: transparent;
  color: var(--sm-wb-text-muted);
  transition:
    background var(--sm-wb-ease),
    color var(--sm-wb-ease);
}

.rail-btn:hover {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.rail-btn.is-active {
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
}

.rail-indicator {
  position: absolute;
  left: -7px;
  top: 8px;
  bottom: 8px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: transparent;
  transition: background var(--sm-wb-ease);
}

.rail-btn.is-active .rail-indicator {
  background: var(--sm-wb-accent);
}

.rail-btn--locale {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.02em;
}
</style>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Activity,
  FileCode2,
  PanelLeftClose,
  PanelLeftOpen,
  ScrollText,
  Send,
  Settings,
} from 'lucide-vue-next'
import { useLayoutStore, type NavSection } from '../stores/layout.ts'
import { useThemeStore } from '../stores/theme.ts'
import { formatShortcut } from '../utils/shortcut.ts'

const { t } = useI18n()
const layout = useLayoutStore()
const theme = useThemeStore()

const items: Array<{ id: NavSection; labelKey: string; icon: unknown }> = [
  { id: 'apis', labelKey: 'nav.apis', icon: FileCode2 },
  { id: 'debug', labelKey: 'nav.debug', icon: Send },
  { id: 'logs', labelKey: 'nav.logs', icon: ScrollText },
  { id: 'settings', labelKey: 'nav.settings', icon: Settings },
]

const sidebarShortcut = computed(() => formatShortcut('\\', theme.platform))
</script>

<template>
  <aside
    class="nav-rail"
    data-testid="nav-rail"
    :style="{ width: `${layout.navRailWidth}px` }"
    aria-label="Primary Navigation"
  >
    <div class="rail-group">
      <button
        v-for="item in items"
        :key="item.id"
        type="button"
        class="rail-btn"
        :class="{ 'is-active': layout.activeNav === item.id }"
        :data-testid="`nav-btn-${item.id}`"
        :aria-label="t(item.labelKey)"
        :aria-pressed="layout.activeNav === item.id"
        :title="t(item.labelKey)"
        @click="layout.setActiveNav(item.id)"
      >
        <component :is="item.icon" :size="18" :stroke-width="1.75" aria-hidden="true" />
      </button>
    </div>

    <div class="rail-group">
      <button
        type="button"
        class="rail-btn"
        :class="{ 'is-active': layout.drawerOpen }"
        data-testid="toggle-traffic-btn"
        :aria-label="t('nav.traffic')"
        :aria-expanded="layout.drawerOpen"
        :title="t('nav.traffic')"
        @click="layout.toggleDrawer()"
      >
        <Activity :size="18" :stroke-width="1.75" aria-hidden="true" />
      </button>

      <button
        v-if="layout.activeNav === 'apis'"
        type="button"
        class="rail-btn"
        data-testid="toggle-sidebar-btn"
        :aria-label="layout.sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'"
        :aria-expanded="!layout.sidebarCollapsed"
        :title="sidebarShortcut"
        @click="layout.toggleSidebar()"
      >
        <PanelLeftOpen v-if="layout.sidebarCollapsed" :size="18" :stroke-width="1.75" aria-hidden="true" />
        <PanelLeftClose v-else :size="18" :stroke-width="1.75" aria-hidden="true" />
      </button>
    </div>
  </aside>
</template>

<style scoped>
.nav-rail {
  height: 100%;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: space-between;
  padding: var(--sm-space-2) 0;
  background-color: var(--sm-bg-canvas);
  border-right: 1px solid var(--sm-border);
}

.rail-group {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--sm-space-2);
}

.rail-btn {
  width: 34px;
  height: 34px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--sm-radius-md);
  border: 1px solid transparent;
  background: transparent;
  color: var(--sm-text-secondary);
}

.rail-btn:hover {
  background-color: var(--sm-bg-subtle);
  color: var(--sm-text-primary);
}

.rail-btn.is-active {
  background-color: var(--sm-primary-soft);
  color: var(--sm-primary);
}
</style>

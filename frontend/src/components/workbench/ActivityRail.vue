<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Database,
  Gauge,
  GitBranch,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Radar,
  RefreshCw,
  Send,
  Server,
  Settings,
  Sun,
} from 'lucide-vue-next'
import type { Component } from 'vue'
import { setLocale as setI18nLocale } from '../../i18n/index.ts'
import { useCaptureStore } from '../../stores/capture.ts'
import { useWorkbenchStore, type ActivityModule } from '../../stores/workbench.ts'

interface RailModuleItem {
  id: ActivityModule
  labelKey: string
  icon: Component
}

type TooltipKey = ActivityModule | 'sidebar' | 'theme' | 'locale' | 'settings'

const TOOLTIP_INITIAL_DELAY_MS = 300
const TOOLTIP_SWITCH_GRACE_MS = 180

const props = withDefaults(
  defineProps<{
    showSidebarToggle?: boolean
  }>(),
  {
    showSidebarToggle: true,
  },
)

const { t } = useI18n()
const workbench = useWorkbenchStore()
const capture = useCaptureStore()

const modules: RailModuleItem[] = [
  { id: 'api_caller', labelKey: 'workbench.moduleApiCaller', icon: Send },
  { id: 'mock_service', labelKey: 'workbench.moduleMockService', icon: Server },
  { id: 'traffic_capture', labelKey: 'workbench.moduleTrafficCapture', icon: Radar },
  { id: 'scenarios', labelKey: 'workbench.moduleScenarios', icon: GitBranch },
  { id: 'load', labelKey: 'workbench.moduleLoad', icon: Gauge },
  { id: 'bank', labelKey: 'workbench.moduleBank', icon: Database },
  { id: 'sync', labelKey: 'workbench.moduleSync', icon: RefreshCw },
]

const captureDotClass = computed(() => {
  if (capture.status.stale_proxy_snapshot) return 'rail-dot--danger'
  if (capture.status.pending_intercept_count > 0) return 'rail-dot--warning'
  if (capture.status.running) return 'rail-dot--running'
  return ''
})

const localeBadge = computed(() => (workbench.locale === 'zh-CN' ? '中' : 'EN'))

const themeTooltip = computed(() =>
  workbench.theme === 'dark' ? t('topbar.themeLight') : t('topbar.themeDark'),
)

const isSidebarCollapsed = computed(() =>
  workbench.activeModule === 'traffic_capture'
    ? !capture.showDomainTree
    : workbench.sidebarCollapsed,
)

const sidebarTooltip = computed(() => {
  if (workbench.activeModule === 'traffic_capture') {
    return capture.showDomainTree
      ? t('capture.toolbar.toggleTreeHideTip')
      : t('capture.toolbar.toggleTreeShowTip')
  }
  return workbench.sidebarCollapsed
    ? t('workbench.expandSidebar')
    : t('workbench.collapseSidebar')
})

const visibleTooltipKey = ref<TooltipKey | null>(null)
const tooltipInstant = ref(false)
const tooltipPos = ref({ top: 0, left: 0 })

let showTimer: ReturnType<typeof setTimeout> | null = null
let graceTimer: ReturnType<typeof setTimeout> | null = null

const visibleTooltipText = computed(() => {
  const key = visibleTooltipKey.value
  if (!key) return ''
  if (key === 'sidebar') return sidebarTooltip.value
  if (key === 'theme') return themeTooltip.value
  if (key === 'locale') return t('workbench.commandToggleLocale')
  if (key === 'settings') return t('nav.settings')
  const mod = modules.find((item) => item.id === key)
  return mod ? t(mod.labelKey) : ''
})

function clearShowTimer(): void {
  if (showTimer !== null) {
    clearTimeout(showTimer)
    showTimer = null
  }
}

function clearGraceTimer(): void {
  if (graceTimer !== null) {
    clearTimeout(graceTimer)
    graceTimer = null
  }
}

function clearAllTooltips(): void {
  clearShowTimer()
  clearGraceTimer()
  tooltipInstant.value = false
  visibleTooltipKey.value = null
}

function showTooltip(key: TooltipKey, event: Event): void {
  const el = event.currentTarget as HTMLElement | null
  if (!el) return
  const rect = el.getBoundingClientRect()
  tooltipPos.value = {
    top: Math.round(rect.top + rect.height / 2),
    left: Math.round(rect.right + 10),
  }

  clearShowTimer()
  const instant = visibleTooltipKey.value !== null || graceTimer !== null
  clearGraceTimer()

  if (instant) {
    tooltipInstant.value = true
    visibleTooltipKey.value = key
    return
  }

  tooltipInstant.value = false
  showTimer = setTimeout(() => {
    showTimer = null
    visibleTooltipKey.value = key
  }, TOOLTIP_INITIAL_DELAY_MS)
}

function hideTooltip(key: TooltipKey): void {
  clearShowTimer()
  if (visibleTooltipKey.value === key) {
    visibleTooltipKey.value = null
    clearGraceTimer()
    graceTimer = setTimeout(() => {
      graceTimer = null
    }, TOOLTIP_SWITCH_GRACE_MS)
  }
}

function handleRailLeave(): void {
  clearAllTooltips()
}

function selectModule(mod: ActivityModule): void {
  workbench.setActiveModule(mod)
}

function handleToggleSidebar(): void {
  if (workbench.activeModule === 'traffic_capture') {
    capture.toggleDomainTree()
  } else {
    workbench.toggleSidebar()
  }
}

async function handleToggleTheme(): Promise<void> {
  await workbench.toggleTheme()
}

function handleToggleLocale(): void {
  const next = workbench.locale === 'zh-CN' ? 'en-US' : 'zh-CN'
  workbench.setLocale(next)
  setI18nLocale(next)
}

function handleOpenSettings(): void {
  clearAllTooltips()
  workbench.setSettingsModalOpen(true)
}

watch(
  () => props.showSidebarToggle,
  (visible) => {
    if (!visible && visibleTooltipKey.value === 'sidebar') {
      clearAllTooltips()
    }
  },
)

onBeforeUnmount(() => {
  clearAllTooltips()
})
</script>

<template>
  <nav class="activity-rail" :aria-label="t('app.title')" @mouseleave="handleRailLeave">
    <div class="rail-group">
      <button
        v-for="item in modules"
        :key="item.id"
        type="button"
        class="rail-btn"
        :class="{ 'is-active': workbench.activeModule === item.id }"
        :aria-label="t(item.labelKey)"
        :aria-pressed="workbench.activeModule === item.id"
        @mouseenter="showTooltip(item.id, $event)"
        @mouseleave="hideTooltip(item.id)"
        @focus="showTooltip(item.id, $event)"
        @blur="hideTooltip(item.id)"
        @click="selectModule(item.id)"
      >
        <span class="rail-indicator" aria-hidden="true" />
        <component :is="item.icon" :size="18" :stroke-width="1.8" />
        <span
          v-if="item.id === 'traffic_capture' && captureDotClass"
          class="rail-capture-dot"
          :class="captureDotClass"
          aria-hidden="true"
        />
      </button>
    </div>

    <div class="rail-group rail-group--bottom">
      <button
        v-if="props.showSidebarToggle"
        type="button"
        class="rail-btn"
        data-testid="rail-sidebar-toggle-btn"
        :aria-label="sidebarTooltip"
        :aria-pressed="!isSidebarCollapsed"
        :aria-expanded="!isSidebarCollapsed"
        @mouseenter="showTooltip('sidebar', $event)"
        @mouseleave="hideTooltip('sidebar')"
        @focus="showTooltip('sidebar', $event)"
        @blur="hideTooltip('sidebar')"
        @click="handleToggleSidebar"
      >
        <span class="rail-icon-swap rail-icon-swap--sidebar" aria-hidden="true">
          <span
            class="rail-icon-swap__layer rail-icon-swap__layer--sidebar-open"
            :class="{ 'is-visible': isSidebarCollapsed }"
            data-sm-motion-preserve
          >
            <PanelLeftOpen :size="17" :stroke-width="1.8" />
          </span>
          <span
            class="rail-icon-swap__layer rail-icon-swap__layer--sidebar-close"
            :class="{ 'is-visible': !isSidebarCollapsed }"
            data-sm-motion-preserve
          >
            <PanelLeftClose :size="17" :stroke-width="1.8" />
          </span>
        </span>
      </button>

      <button
        type="button"
        class="rail-btn"
        data-testid="rail-theme-toggle"
        :aria-label="themeTooltip"
        :aria-pressed="workbench.theme === 'dark'"
        @mouseenter="showTooltip('theme', $event)"
        @mouseleave="hideTooltip('theme')"
        @focus="showTooltip('theme', $event)"
        @blur="hideTooltip('theme')"
        @click="handleToggleTheme"
      >
        <span class="rail-icon-swap rail-icon-swap--theme" aria-hidden="true">
          <span
            class="rail-icon-swap__layer rail-icon-swap__layer--sun"
            :class="{ 'is-visible': workbench.theme === 'dark' }"
            data-sm-motion-preserve
          >
            <Sun :size="17" :stroke-width="1.8" />
          </span>
          <span
            class="rail-icon-swap__layer rail-icon-swap__layer--moon"
            :class="{ 'is-visible': workbench.theme === 'light' }"
            data-sm-motion-preserve
          >
            <Moon :size="17" :stroke-width="1.8" />
          </span>
        </span>
      </button>

      <button
        type="button"
        class="rail-btn rail-btn--locale sm-mono"
        :aria-label="t('workbench.commandToggleLocale')"
        @mouseenter="showTooltip('locale', $event)"
        @mouseleave="hideTooltip('locale')"
        @focus="showTooltip('locale', $event)"
        @blur="hideTooltip('locale')"
        @click="handleToggleLocale"
      >
        {{ localeBadge }}
      </button>

      <button
        type="button"
        class="rail-btn"
        :class="{ 'is-active': workbench.settingsModalOpen }"
        :aria-label="t('nav.settings')"
        @mouseenter="showTooltip('settings', $event)"
        @mouseleave="hideTooltip('settings')"
        @focus="showTooltip('settings', $event)"
        @blur="hideTooltip('settings')"
        @click="handleOpenSettings"
      >
        <span class="rail-indicator" aria-hidden="true" />
        <Settings :size="17" :stroke-width="1.8" />
      </button>
    </div>

    <Teleport to="body">
      <Transition name="rail-tooltip">
        <div
          v-if="visibleTooltipText"
          class="rail-tooltip"
          role="tooltip"
          :data-instant="tooltipInstant ? 'true' : undefined"
          :style="{ top: `${tooltipPos.top}px`, left: `${tooltipPos.left}px` }"
        >
          {{ visibleTooltipText }}
        </div>
      </Transition>
    </Teleport>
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
    color var(--sm-wb-ease),
    transform var(--sm-wb-ease);
}

.rail-btn:hover {
  background: var(--sm-wb-hover);
  color: var(--sm-wb-text);
}

.rail-btn:active {
  transform: scale(0.95);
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

.rail-icon-swap {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
}

.rail-icon-swap__layer {
  position: absolute;
  inset: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  opacity: 0;
}

.rail-icon-swap--theme .rail-icon-swap__layer {
  transition:
    transform 280ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    opacity 220ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.rail-icon-swap__layer--sun {
  transform: rotate(-90deg) scale(0.55);
}

.rail-icon-swap__layer--moon {
  transform: rotate(90deg) scale(0.55);
}

.rail-icon-swap--sidebar .rail-icon-swap__layer {
  transition:
    transform 220ms var(--sm-ease-drawer, cubic-bezier(0.32, 0.72, 0, 1)),
    opacity 180ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.rail-icon-swap__layer--sidebar-open {
  transform: translateX(-3px) scale(0.82);
}

.rail-icon-swap__layer--sidebar-close {
  transform: translateX(3px) scale(0.82);
}

.rail-icon-swap__layer.is-visible {
  opacity: 1;
  transform: rotate(0deg) translateX(0) scale(1);
}

@media (prefers-reduced-motion: reduce) {
  .rail-icon-swap--theme .rail-icon-swap__layer,
  .rail-icon-swap--sidebar .rail-icon-swap__layer {
    transform: none !important;
    transition: opacity 120ms ease !important;
  }
}

.rail-capture-dot {
  position: absolute;
  top: 7px;
  right: 7px;
  width: 6px;
  height: 6px;
  border-radius: var(--sm-wb-radius-pill);
  border: 1px solid var(--sm-wb-panel-alt);
}

.rail-dot--running {
  background: var(--sm-wb-success);
}

.rail-dot--warning {
  background: var(--sm-wb-warning);
}

.rail-dot--danger {
  background: var(--sm-wb-danger);
}

.rail-btn--locale {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.02em;
}

.rail-tooltip {
  position: fixed;
  transform: translateY(-50%);
  z-index: var(--sm-wb-z-popover);
  pointer-events: none;
  padding: 5px 9px;
  border-radius: var(--sm-wb-radius-sm);
  border: 1px solid var(--sm-wb-border-strong);
  background: var(--sm-wb-elevated);
  color: var(--sm-wb-text);
  box-shadow: var(--sm-wb-shadow-popover);
  font-family: var(--sm-font-sans);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.25;
  white-space: nowrap;
}

.rail-tooltip::before {
  content: '';
  position: absolute;
  left: -4px;
  top: 50%;
  width: 6px;
  height: 6px;
  background: var(--sm-wb-elevated);
  border-left: 1px solid var(--sm-wb-border-strong);
  border-bottom: 1px solid var(--sm-wb-border-strong);
  transform: translateY(-50%) rotate(45deg);
}

.rail-tooltip-enter-active,
.rail-tooltip-leave-active {
  transition:
    opacity 120ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform 120ms var(--sm-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.rail-tooltip[data-instant='true'] {
  transition-duration: 0ms !important;
}

.rail-tooltip-enter-from,
.rail-tooltip-leave-to {
  opacity: 0;
  transform: translate(-4px, -50%);
}
</style>

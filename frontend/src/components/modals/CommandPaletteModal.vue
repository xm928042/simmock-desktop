<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Activity,
  ArrowLeftRight,
  Check,
  Database,
  Gauge,
  GitBranch,
  Languages,
  Play,
  Plus,
  Radar,
  Redo2,
  RefreshCw,
  Search,
  Send,
  Server,
  Settings,
  Sliders,
  Square,
  SunMoon,
  Undo2,
  X,
  Zap,
} from 'lucide-vue-next'
import type { Component } from 'vue'
import { setLocale as setI18nLocale } from '../../i18n/index.ts'
import { useCaptureStore } from '../../stores/capture.ts'
import { useRequestsStore } from '../../stores/requests.ts'
import { useTabsStore } from '../../stores/tabs.ts'
import { useUndoHistoryStore } from '../../stores/undoHistory.ts'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'
import type { EnvironmentScope, ProtocolKind } from '../../types/host.ts'
import {
  computeApiKey,
  protocolDisplayBadge,
  type ProtocolBadgeMeta,
} from '../../utils/apiDraft.ts'
import { formatCaptureUndoLabel } from '../../utils/captureHelpers.ts'

type CommandGroup = 'requests' | 'apis' | 'envs' | 'actions'

interface CommandEntry {
  id: string
  group: CommandGroup
  title: string
  subtitle?: string
  badge?: ProtocolBadgeMeta
  envScope?: EnvironmentScope
  activeMark?: boolean
  icon?: Component
  keywords: string
  run: () => void | Promise<void>
}

const { t } = useI18n()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()
const capture = useCaptureStore()
const requests = useRequestsStore()
const tabs = useTabsStore()
const undoHistory = useUndoHistoryStore()

const query = ref('')
const activeIndex = ref(0)
const inputRef = ref<HTMLInputElement | null>(null)
const listRef = ref<HTMLElement | null>(null)

function closePalette(): void {
  workbench.setCommandPaletteOpen(false)
}

const allCommands = computed<CommandEntry[]>(() => {
  const entries: CommandEntry[] = []
  const wsId = workspace.activeWorkspaceId

  // 1. Saved API Caller Requests + Mock Service Routes
  if (wsId) {
    for (const req of requests.activeRequests) {
      entries.push({
        id: `req:${req.id}`,
        group: 'requests',
        title: req.name || req.url || req.id,
        subtitle: req.directory_path ? `${req.url} · ${req.directory_path}` : req.url,
        badge: protocolDisplayBadge(req.protocol, req.method),
        keywords: `request caller ${req.name} ${req.url} ${req.method} ${req.protocol} ${req.directory_path}`.toLowerCase(),
        run: () => {
          workbench.setActiveModule('api_caller')
          tabs.openRequestTab(wsId, req)
        },
      })
    }

    for (const api of workspace.activeApis) {
      const key = computeApiKey(api)
      entries.push({
        id: `api:${key}`,
        group: 'apis',
        title: api.name || api.path,
        subtitle: api.directory_path ? `${api.path} · ${api.directory_path}` : api.path,
        badge: protocolDisplayBadge(api.protocol, api.method),
        keywords: `mock route ${api.name} ${api.path} ${api.method} ${api.protocol} ${api.directory_path}`.toLowerCase(),
        run: () => {
          workbench.selectMockApiKey(key)
          workbench.setActiveModule('mock_service')
        },
      })
    }

    // 2. Environments
    entries.push({
      id: 'env:__none__',
      group: 'envs',
      title: t('workbench.noEnvSelected'),
      activeMark: workspace.activeEnvSlug === null,
      keywords: `env environment none clear ${t('workbench.noEnvSelected')}`.toLowerCase(),
      run: async () => {
        await workspace.setActiveEnv(null)
      },
    })

    for (const env of workspace.activeEnvironments) {
      entries.push({
        id: `env:${env.slug}`,
        group: 'envs',
        title: env.name,
        subtitle: env.slug,
        envScope: env.scope,
        activeMark: workspace.activeEnvSlug === env.slug,
        keywords: `env environment ${env.name} ${env.slug} ${env.scope}`.toLowerCase(),
        run: async () => {
          await workspace.setActiveEnv(env.slug)
        },
      })
    }
  }

  // 3. Actions
  const translate = (k: string, params?: Record<string, string | number>) =>
    params ? t(k, params) : t(k)
  const isCaptureModule = workbench.activeModule === 'traffic_capture'
  const undoOpts = {
    activeTabId: tabs.activeTab?.id ?? null,
    focusInSidebar: false,
    translate,
  }
  const nextUndo = isCaptureModule ? null : undoHistory.getNextAction('undo', undoOpts)
  const nextRedo = isCaptureModule ? null : undoHistory.getNextAction('redo', undoOpts)
  const nextCaptureUndo = isCaptureModule ? capture.nextUndo : null
  const nextCaptureRedo = isCaptureModule ? capture.nextRedo : null
  const undoSubtitle = isCaptureModule
    ? nextCaptureUndo
      ? formatCaptureUndoLabel(nextCaptureUndo, translate)
      : t('undo.nothingToUndo')
    : nextUndo
      ? t(nextUndo.labelKey, nextUndo.labelParams ?? {})
      : t('undo.nothingToUndo')
  const redoSubtitle = isCaptureModule
    ? nextCaptureRedo
      ? formatCaptureUndoLabel(nextCaptureRedo, translate)
      : t('undo.nothingToRedo')
    : nextRedo
      ? t(nextRedo.labelKey, nextRedo.labelParams ?? {})
      : t('undo.nothingToRedo')
  entries.push(
    {
      id: 'action:undo',
      group: 'actions',
      title: t('undo.undo'),
      subtitle: undoSubtitle,
      icon: Undo2,
      keywords: `undo revert cancel 撤销 撤回 ${t('undo.undo')}`.toLowerCase(),
      run: async () => {
        if (isCaptureModule) {
          if (!nextCaptureUndo) return
          const res = await capture.undoEntries()
          if (res?.performed && res.action_kind) {
            undoHistory.showUndoToast(
              'info',
              t('undo.undoneToast', {
                action: formatCaptureUndoLabel(
                  {
                    action_kind: res.action_kind,
                    affected_count: res.affected_count,
                    host: res.host,
                  },
                  translate,
                ),
              }),
            )
          } else if (capture.lastError) {
            undoHistory.showUndoToast('danger', t('undo.capturePersistFailed'), 4000)
          }
          return
        }
        if (nextUndo) {
          await undoHistory.executeUndo(undoOpts)
        }
      },
    },
    {
      id: 'action:redo',
      group: 'actions',
      title: t('undo.redo'),
      subtitle: redoSubtitle,
      icon: Redo2,
      keywords: `redo restore 重做 恢复 ${t('undo.redo')}`.toLowerCase(),
      run: async () => {
        if (isCaptureModule) {
          if (!nextCaptureRedo) return
          const res = await capture.redoEntries()
          if (res?.performed && res.action_kind) {
            undoHistory.showUndoToast(
              'info',
              t('undo.redoneToast', {
                action: formatCaptureUndoLabel(
                  {
                    action_kind: res.action_kind,
                    affected_count: res.affected_count,
                    host: res.host,
                  },
                  translate,
                ),
              }),
            )
          } else if (capture.lastError) {
            undoHistory.showUndoToast('danger', t('undo.captureRedoPersistFailed'), 4000)
          }
          return
        }
        if (nextRedo) {
          await undoHistory.executeRedo(undoOpts)
        }
      },
    },
  )

  if (wsId) {
    const running = Boolean(workspace.activeMockStatus?.running)
    entries.push({
      id: 'action:toggle-mock',
      group: 'actions',
      title: running ? t('mock.stop') : t('mock.start'),
      subtitle: `:${workspace.activeMockStatus?.port ?? workspace.effectivePort}`,
      icon: running ? Square : Play,
      keywords: `mock server start stop port ${t('mock.start')} ${t('mock.stop')}`.toLowerCase(),
      run: async () => {
        if (running) {
          await workspace.stopMock()
        } else {
          await workspace.startMock()
        }
      },
    })

    const protos: Array<{ kind: ProtocolKind; labelKey: string }> = [
      { kind: 'http', labelKey: 'api.protocolHttp' },
      { kind: 'graphql', labelKey: 'api.protocolGraphql' },
      { kind: 'sse', labelKey: 'api.protocolSse' },
      { kind: 'websocket', labelKey: 'api.protocolWebsocket' },
      { kind: 'grpc', labelKey: 'api.protocolGrpc' },
    ]
    for (const p of protos) {
      entries.push({
        id: `action:new-request-${p.kind}`,
        group: 'actions',
        title: `${t('workbench.newRequest')} · ${t(p.labelKey)}`,
        badge: protocolDisplayBadge(p.kind),
        icon: Plus,
        keywords: `new create request ${p.kind} ${t(p.labelKey)} ${t('workbench.newRequest')}`.toLowerCase(),
        run: () => {
          const created = requests.createDefaultSavedRequest(p.kind)
          const inserted = requests.upsertRequest(created)
          if (inserted) {
            workbench.setActiveModule('api_caller')
            tabs.openRequestTab(wsId, inserted)
          }
        },
      })
    }

    entries.push({
      id: 'action:import-export',
      group: 'actions',
      title: t('topbar.importExport'),
      icon: ArrowLeftRight,
      keywords: `import export postman openapi curl har proto ${t('topbar.importExport')}`.toLowerCase(),
      run: () => {
        workbench.setImportExportModalOpen(true)
      },
    })

    entries.push(
      {
        id: 'action:open-env-manager',
        group: 'actions',
        title: t('workbench.commandOpenEnvManager'),
        icon: Sliders,
        keywords: `env environment local server variables keychain ${t('workbench.commandOpenEnvManager')}`.toLowerCase(),
        run: () => {
          workbench.setEnvManagerModalOpen(true)
        },
      },
      {
        id: 'action:module-api-caller',
        group: 'actions',
        title: t('workbench.commandGoApiCaller'),
        icon: Send,
        keywords: `api caller simmock request debug ${t('workbench.commandGoApiCaller')}`.toLowerCase(),
        run: () => {
          workbench.setActiveModule('api_caller')
        },
      },
      {
        id: 'action:module-mock-service',
        group: 'actions',
        title: t('workbench.commandGoMockService'),
        icon: Server,
        keywords: `mock service routes stub proxy port ${t('workbench.commandGoMockService')}`.toLowerCase(),
        run: () => {
          workbench.setActiveModule('mock_service')
        },
      },
      {
        id: 'action:module-scenarios',
        group: 'actions',
        title: t('workbench.commandGoScenarios'),
        icon: GitBranch,
        keywords: `scenario setup main teardown steps ${t('workbench.commandGoScenarios')}`.toLowerCase(),
        run: () => {
          workbench.setActiveModule('scenarios')
        },
      },
      {
        id: 'action:module-load',
        group: 'actions',
        title: t('workbench.commandGoLoad'),
        icon: Gauge,
        keywords: `load stress benchmark vu rps sla csv worker report ${t('workbench.commandGoLoad')}`.toLowerCase(),
        run: () => {
          workbench.setActiveModule('load')
        },
      },
      {
        id: 'action:module-bank',
        group: 'actions',
        title: t('workbench.commandGoBank'),
        icon: Database,
        keywords: `data bank datasource sql redis variables operations ${t('workbench.commandGoBank')}`.toLowerCase(),
        run: () => {
          workbench.setActiveModule('bank')
        },
      },
      {
        id: 'action:module-sync',
        group: 'actions',
        title: t('workbench.commandGoSync'),
        icon: RefreshCw,
        keywords: `sync diff pull push server conflict ${t('workbench.commandGoSync')}`.toLowerCase(),
        run: () => {
          workbench.setActiveModule('sync')
        },
      },
    )
  }

  entries.push(
    {
      id: 'action:module-traffic-capture',
      group: 'actions',
      title: t('workbench.commandGoCapture'),
      icon: Radar,
      keywords: `capture proxy mitm https har breakpoint rewrite 抓包 ${t('workbench.commandGoCapture')}`.toLowerCase(),
      run: () => {
        workbench.setActiveModule('traffic_capture')
      },
    },
    {
      id: 'action:quick-tab',
      group: 'actions',
      title: t('workbench.commandNewQuickTab'),
      icon: Zap,
      keywords: `quick request tab http debug ${t('workbench.commandNewQuickTab')}`.toLowerCase(),
      run: () => {
        workbench.setActiveModule('api_caller')
        tabs.openQuickRequestTab('http')
      },
    },
    {
      id: 'action:toggle-theme',
      group: 'actions',
      title: t('workbench.commandToggleTheme'),
      subtitle: workbench.theme === 'dark' ? t('settings.themeDark') : t('settings.themeLight'),
      icon: SunMoon,
      keywords: `theme dark light appearance ${t('workbench.commandToggleTheme')}`.toLowerCase(),
      run: async () => {
        await workbench.toggleTheme()
      },
    },
    {
      id: 'action:toggle-locale',
      group: 'actions',
      title: t('workbench.commandToggleLocale'),
      subtitle: workbench.locale === 'zh-CN' ? '简体中文 → English' : 'English → 简体中文',
      icon: Languages,
      keywords: `language locale zh en chinese english ${t('workbench.commandToggleLocale')}`.toLowerCase(),
      run: () => {
        const next = workbench.locale === 'zh-CN' ? 'en-US' : 'zh-CN'
        workbench.setLocale(next)
        setI18nLocale(next)
      },
    },
    {
      id: 'action:toggle-traffic',
      group: 'actions',
      title: t('workbench.commandToggleTraffic'),
      icon: Activity,
      keywords: `traffic stream logs drawer ${t('workbench.commandToggleTraffic')}`.toLowerCase(),
      run: () => {
        workbench.toggleTrafficDrawer()
      },
    },
    {
      id: 'action:open-settings',
      group: 'actions',
      title: t('workbench.commandOpenSettings'),
      icon: Settings,
      keywords: `settings keyring keychain secret preferences ${t('workbench.commandOpenSettings')}`.toLowerCase(),
      run: () => {
        workbench.setSettingsModalOpen(true)
      },
    },
  )

  return entries
})

const filteredCommands = computed<CommandEntry[]>(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return allCommands.value
  const tokens = q.split(/\s+/).filter(Boolean)
  return allCommands.value.filter((item) =>
    tokens.every((token) => item.keywords.includes(token)),
  )
})

const groupedCommands = computed<
  Array<{ group: CommandGroup; labelKey: string; items: Array<{ entry: CommandEntry; flatIndex: number }> }>
>(() => {
  const order: Array<{ group: CommandGroup; labelKey: string }> = [
    { group: 'requests', labelKey: 'workbench.commandGroupRequests' },
    { group: 'apis', labelKey: 'workbench.commandGroupMockRoutes' },
    { group: 'envs', labelKey: 'workbench.commandGroupEnvs' },
    { group: 'actions', labelKey: 'workbench.commandGroupActions' },
  ]
  const buckets = new Map<CommandGroup, Array<{ entry: CommandEntry; flatIndex: number }>>()
  filteredCommands.value.forEach((entry, flatIndex) => {
    const arr = buckets.get(entry.group) ?? []
    arr.push({ entry, flatIndex })
    buckets.set(entry.group, arr)
  })
  const result: Array<{
    group: CommandGroup
    labelKey: string
    items: Array<{ entry: CommandEntry; flatIndex: number }>
  }> = []
  for (const spec of order) {
    const items = buckets.get(spec.group)
    if (items && items.length > 0) {
      result.push({ group: spec.group, labelKey: spec.labelKey, items })
    }
  }
  return result
})

watch(
  () => workbench.commandPaletteOpen,
  async (open) => {
    if (open) {
      query.value = ''
      activeIndex.value = 0
      await nextTick()
      inputRef.value?.focus()
    }
  },
)

watch(filteredCommands, (items) => {
  if (activeIndex.value >= items.length) {
    activeIndex.value = 0
  }
})

async function executeEntry(entry: CommandEntry): Promise<void> {
  closePalette()
  await entry.run()
}

function scrollActiveIntoView(): void {
  nextTick(() => {
    const el = listRef.value?.querySelector<HTMLElement>(`[data-cmd-idx="${activeIndex.value}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  })
}

function handleInputKeyDown(event: KeyboardEvent): void {
  const total = filteredCommands.value.length
  if (event.key === 'Escape') {
    event.preventDefault()
    closePalette()
    return
  }
  if (total === 0) return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    activeIndex.value = (activeIndex.value + 1) % total
    scrollActiveIntoView()
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    activeIndex.value = (activeIndex.value - 1 + total) % total
    scrollActiveIntoView()
  } else if (event.key === 'Enter') {
    event.preventDefault()
    const target = filteredCommands.value[activeIndex.value]
    if (target) {
      void executeEntry(target)
    }
  }
}

function handleGlobalKeyDown(event: KeyboardEvent): void {
  if (workbench.commandPaletteOpen && event.key === 'Escape') {
    closePalette()
  }
}

onMounted(() => {
  document.addEventListener('keydown', handleGlobalKeyDown)
})

onBeforeUnmount(() => {
  document.removeEventListener('keydown', handleGlobalKeyDown)
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="workbench.commandPaletteOpen"
      class="palette-backdrop"
      role="dialog"
      aria-modal="true"
      :aria-label="t('nav.commandPalette')"
      @mousedown.self="closePalette"
    >
      <div class="palette-card">
        <div class="palette-input-row">
          <Search :size="16" class="palette-search-icon" />
          <input
            ref="inputRef"
            v-model="query"
            type="text"
            class="palette-input"
            :placeholder="t('modals.commandPlaceholder')"
            @keydown="handleInputKeyDown"
          />
          <button
            type="button"
            class="sm-btn sm-btn--ghost sm-btn--icon sm-btn--sm"
            :aria-label="t('modals.cancel')"
            @click="closePalette"
          >
            <X :size="14" />
          </button>
        </div>

        <div ref="listRef" class="palette-results sm-scroll">
          <div v-if="filteredCommands.length === 0" class="sm-empty-state">
            <span>{{ t('modals.commandEmpty') }}</span>
          </div>

          <div
            v-for="group in groupedCommands"
            :key="group.group"
            class="palette-group"
          >
            <div class="palette-group-title">{{ t(group.labelKey) }}</div>
            <button
              v-for="item in group.items"
              :key="item.entry.id"
              type="button"
              class="palette-item"
              :class="{ 'is-active': item.flatIndex === activeIndex }"
              :data-cmd-idx="item.flatIndex"
              @mouseenter="activeIndex = item.flatIndex"
              @click="executeEntry(item.entry)"
            >
              <span
                v-if="item.entry.badge"
                class="sm-proto-badge sm-proto-badge--sm"
                :class="`sm-proto-badge--${item.entry.badge.tone}`"
              >
                {{ item.entry.badge.label }}
              </span>
              <span
                v-else-if="item.entry.envScope"
                class="sm-env-pill"
                :class="
                  item.entry.envScope === 'server'
                    ? 'sm-env-pill--server'
                    : 'sm-env-pill--local'
                "
              >
                {{
                  item.entry.envScope === 'server'
                    ? t('workbench.envScopeServer')
                    : t('workbench.envScopeLocal')
                }}
              </span>
              <component
                :is="item.entry.icon"
                v-else-if="item.entry.icon"
                :size="14"
                class="palette-item-icon"
              />

              <span class="palette-item-title truncate">{{ item.entry.title }}</span>
              <span v-if="item.entry.subtitle" class="palette-item-sub sm-mono truncate">
                {{ item.entry.subtitle }}
              </span>
              <Check v-if="item.entry.activeMark" :size="14" class="palette-check" />
            </button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.palette-backdrop {
  position: fixed;
  inset: 0;
  z-index: var(--sm-wb-z-modal);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 12vh 20px 24px;
  background: var(--sm-wb-backdrop);
}

.palette-card {
  width: 100%;
  max-width: 600px;
  max-height: 70vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: var(--sm-wb-radius-lg);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  color: var(--sm-wb-text);
  box-shadow: var(--sm-wb-shadow-modal);
}

.palette-input-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--sm-wb-border);
  transition: box-shadow var(--sm-wb-ease);
}

.palette-input-row:focus-within {
  box-shadow: inset 0 -2px 0 var(--sm-wb-accent);
}

.palette-search-icon {
  color: var(--sm-wb-text-muted);
  flex-shrink: 0;
}

.palette-input {
  flex: 1 1 auto;
  border: none;
  background: transparent;
  color: var(--sm-wb-text);
  font-size: 13.5px;
  outline: none;
}

@media (forced-colors: active) {
  .palette-input:focus-visible {
    outline: 2px solid Highlight;
    outline-offset: -2px;
  }
}

.palette-input::placeholder {
  color: var(--sm-wb-text-muted);
}

.palette-results {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 8px;
}

.palette-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-bottom: 8px;
}

.palette-group:last-child {
  margin-bottom: 0;
}

.palette-group-title {
  padding: 6px 8px 4px;
  font-size: 10.5px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--sm-wb-text-muted);
}

.palette-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 7px 10px;
  border: none;
  border-radius: var(--sm-wb-radius-sm);
  background: transparent;
  color: var(--sm-wb-text-regular);
  font-size: 12.5px;
  text-align: left;
  transition: background var(--sm-wb-ease), color var(--sm-wb-ease);
}

.palette-item.is-active {
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-text);
}

.palette-item-icon {
  color: var(--sm-wb-text-muted);
  flex-shrink: 0;
}

.palette-item.is-active .palette-item-icon {
  color: var(--sm-wb-accent);
}

.palette-item-title {
  font-weight: 500;
}

.palette-item-sub {
  margin-left: auto;
  max-width: 240px;
  font-size: 11px;
  color: var(--sm-wb-text-muted);
}

.palette-check {
  color: var(--sm-wb-accent);
  flex-shrink: 0;
}

.truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>

import { useDebugStore } from '../stores/debug.ts'
import { useTabsStore, type WorkbenchTab } from '../stores/tabs.ts'
import { useWorkbenchStore } from '../stores/workbench.ts'
import { useWorkspaceStore } from '../stores/workspace.ts'
import type { ApiSpec, CaptureEntryDetail, ExampleStub } from '../types/host.ts'
import type { TrafficRecordItem } from './loadDraft.ts'
import {
  buildDebugRequestFromMockRoute,
  buildDebugRequestFromTrafficItem,
} from './mockBridge.ts'

/**
 * Resolves the workspace's active or configured local Mock port.
 */
export function resolveActiveMockPort(fallbackPort = 9000): number {
  const workspace = useWorkspaceStore()
  const port = workspace.activeMockStatus?.port ?? workspace.effectivePort
  return Number.isFinite(port) && port > 0 ? Math.trunc(port) : fallbackPort
}

/**
 * Opens an API Caller quick debug tab targeting a local Mock route and switches to `api_caller`.
 */
export function openMockRouteInApiCaller(
  api: ApiSpec,
  stub?: ExampleStub | null,
): WorkbenchTab {
  const workspace = useWorkspaceStore()
  const tabs = useTabsStore()
  const debug = useDebugStore()
  const workbench = useWorkbenchStore()

  const port = resolveActiveMockPort(9000)
  const hydrated = buildDebugRequestFromMockRoute(api, port, stub)
  const tab = tabs.openQuickRequestTab(api.protocol, {
    title: hydrated.title,
    method: hydrated.method,
    workspaceId: workspace.activeWorkspaceId,
  })
  debug.hydrateFromMockRoute(tab.id, api, port, stub)
  workbench.setActiveModule('api_caller')
  return tab
}

/**
 * Opens an API Caller quick debug tab hydrated from a captured Mock traffic record.
 */
export function openTrafficItemInApiCaller(item: TrafficRecordItem): WorkbenchTab {
  const workspace = useWorkspaceStore()
  const tabs = useTabsStore()
  const debug = useDebugStore()
  const workbench = useWorkbenchStore()

  const port = resolveActiveMockPort(item.port || 9000)
  const hydrated = buildDebugRequestFromTrafficItem(item, port)
  const tab = tabs.openQuickRequestTab(hydrated.protocol, {
    title: hydrated.title,
    method: hydrated.method,
    workspaceId: workspace.activeWorkspaceId,
  })
  debug.hydrateFromTrafficItem(tab.id, item, port)
  workbench.setActiveModule('api_caller')
  return tab
}

/**
 * Opens an API Caller quick debug tab hydrated from a captured HTTP/HTTPS proxy entry.
 */
export function openCaptureEntryInApiCaller(detail: CaptureEntryDetail): WorkbenchTab {
  const workspace = useWorkspaceStore()
  const tabs = useTabsStore()
  const debug = useDebugStore()
  const workbench = useWorkbenchStore()

  const tab = tabs.openQuickRequestTab(
    detail.summary.resource_type === 'sse'
      ? 'sse'
      : detail.summary.resource_type === 'ws'
        ? 'websocket'
        : 'http',
    {
      title: `${detail.summary.method.toUpperCase()} ${detail.summary.path || '/'}`,
      method: detail.summary.method.toUpperCase(),
      workspaceId: workspace.activeWorkspaceId,
    },
  )
  debug.hydrateFromCaptureDetail(tab.id, detail)
  workbench.setActiveModule('api_caller')
  return tab
}

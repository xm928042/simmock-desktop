import assert from 'node:assert/strict'
import test from 'node:test'
import { createPinia, setActivePinia } from 'pinia'

import {
  clampDrawerHeight,
  clampSidebarWidth,
  computeContainerTier,
  computeVisibleServices,
  useLayoutStore,
} from '../src/stores/layout.ts'
import { useWorkspacesStore } from '../src/stores/workspaces.ts'
import { PortConflictError, SidecarClient } from '../src/services/sidecarClient.ts'

test('computeContainerTier maps 4 MASTER.md width breakpoints accurately', () => {
  assert.equal(computeContainerTier(1024), 'compact')
  assert.equal(computeContainerTier(1279), 'compact')
  assert.equal(computeContainerTier(1280), 'standard')
  assert.equal(computeContainerTier(1599), 'standard')
  assert.equal(computeContainerTier(1600), 'wide')
  assert.equal(computeContainerTier(2239), 'wide')
  assert.equal(computeContainerTier(2240), 'ultrawide')
  assert.equal(computeContainerTier(2560), 'ultrawide')
})

test('clampSidebarWidth and clampDrawerHeight enforce per-tier bounds', () => {
  assert.equal(clampSidebarWidth(120, 'standard'), 200)
  assert.equal(clampSidebarWidth(500, 'standard'), 380)
  assert.equal(clampSidebarWidth(600, 'ultrawide'), 420)
  assert.equal(clampDrawerHeight(80, 900), 140)
  assert.equal(clampDrawerHeight(600, 800), 320) // capped at 40% of viewport height
})

test('computeVisibleServices collapses overflowing pills into +N popover list', () => {
  const services = [1, 2, 3, 4, 5].map((id) => ({ id, name: `Svc ${id}` }))
  const compactSplit = computeVisibleServices(services, 'compact', 2)
  assert.equal(compactSplit.visible.length, 1)
  assert.equal(compactSplit.visible[0].id, 2) // active service stays visible
  assert.equal(compactSplit.overflow.length, 4)

  const wideSplit = computeVisibleServices(services, 'wide', 1)
  assert.equal(wideSplit.visible.length, 4)
  assert.equal(wideSplit.overflow.length, 1)
})

test('useLayoutStore toggles sidebar collapses and drawer expansion cleanly', () => {
  setActivePinia(createPinia())
  const store = useLayoutStore()
  store.setShellWidth(1440, 900)
  assert.equal(store.tier, 'standard')
  assert.equal(store.sidebarCollapsed, false)
  store.toggleSidebar()
  assert.equal(store.sidebarCollapsed, true)
  store.toggleDrawer()
  assert.equal(store.drawerOpen, true)
})

test('useWorkspacesStore captures 409 PortConflictError and resolves with suggested port', async () => {
  setActivePinia(createPinia())
  let startedAttempt = 0
  const client = {
    async listWorkspaces() {
      return {
        items: [
          {
            id: 1,
            name: 'Demo',
            folder_path: '/tmp/demo',
            running: false,
            effective_port: 9001,
            effective_lan: false,
            project: { name: 'Demo', code: 'demo', default_port: 9001 },
            parse_errors: [],
          },
        ],
      }
    },
    async initDemoWorkspace() {
      return { items: [], created: false }
    },
    async startWorkspace(id: number) {
      startedAttempt += 1
      if (startedAttempt === 1) {
        throw new PortConflictError(9001, 9002, 'Port 9001 busy')
      }
      return { workspace_id: id, port: 9002, lan_enabled: false, running: true }
    },
    async updateWorkspacePort(_id: number, payload: { port: number }) {
      return {
        id: 1,
        name: 'Demo',
        folder_path: '/tmp/demo',
        running: false,
        effective_port: payload.port,
        effective_lan: false,
        project: { name: 'Demo', code: 'demo', default_port: payload.port },
        parse_errors: [],
      }
    },
  } as unknown as SidecarClient

  const store = useWorkspacesStore()
  store.setClient(client)
  await store.loadWorkspaces()
  assert.equal(store.workspaces.length, 1)

  const okFirst = await store.startService(1)
  assert.equal(okFirst, false)
  assert.equal(store.portConflict?.port, 9001)
  assert.equal(store.portConflict?.suggestedPort, 9002)

  const okResolved = await store.resolvePortConflict(9002, true)
  assert.equal(okResolved, true)
  assert.equal(store.portConflict, null)
  assert.equal(store.workspaces[0].running, true)
  assert.equal(store.workspaces[0].effective_port, 9002)
})

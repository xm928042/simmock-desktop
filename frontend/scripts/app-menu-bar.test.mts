import assert from 'node:assert/strict'
import test from 'node:test'

import enUS from '../src/i18n/en-US.ts'
import zhCN from '../src/i18n/zh-CN.ts'
import {
  buildDesktopMenuBar,
  type DesktopMenuBarContext,
  type DesktopMenuItem,
} from '../src/utils/appMenuModel.ts'

function lookup(bundle: Record<string, unknown>, key: string): string {
  const parts = key.split('.')
  let cur: unknown = bundle
  for (const part of parts) {
    if (!cur || typeof cur !== 'object') return key
    cur = (cur as Record<string, unknown>)[part]
  }
  return typeof cur === 'string' ? cur : key
}

function makeCtx(overrides: Partial<DesktopMenuBarContext> = {}): DesktopMenuBarContext {
  return {
    t: (key: string) => lookup(zhCN as unknown as Record<string, unknown>, key),
    hasWorkspace: false,
    hasSidebar: false,
    sidebarVisible: false,
    trafficDrawerOpen: false,
    theme: 'dark',
    mockRunning: false,
    captureRunning: false,
    systemProxyEnabled: false,
    recordingPaused: false,
    breakpointsEnabled: false,
    pendingCount: 0,
    isMaximized: false,
    ...overrides,
  }
}

function findItem(
  groups: ReturnType<typeof buildDesktopMenuBar>,
  groupId: string,
  itemId: DesktopMenuItem['id'],
): DesktopMenuItem {
  const group = groups.find((g) => g.id === groupId)
  assert.ok(group, `Missing menu group ${groupId}`)
  const item = group.items.find((entry) => entry.type === 'item' && entry.id === itemId)
  assert.ok(item && item.type === 'item', `Missing menu item ${groupId}.${itemId}`)
  return item
}

test('buildDesktopMenuBar returns 7 canonical menu groups with non-empty localized labels', () => {
  for (const bundle of [zhCN, enUS]) {
    const groups = buildDesktopMenuBar(
      makeCtx({
        t: (key: string) => lookup(bundle as unknown as Record<string, unknown>, key),
      }),
    )
    assert.deepEqual(
      groups.map((g) => g.id),
      ['file', 'edit', 'view', 'mock', 'capture', 'window', 'help'],
    )
    const seenIds = new Set<string>()
    for (const group of groups) {
      assert.ok(group.label.trim().length > 0 && !group.label.startsWith('menuBar.'))
      for (const entry of group.items) {
        if (entry.type === 'item') {
          assert.ok(entry.label.trim().length > 0 && !entry.label.startsWith('menuBar.'))
          assert.equal(seenIds.has(entry.id), false, `Duplicate menu action id: ${entry.id}`)
          seenIds.add(entry.id)
        }
      }
    }
  }
})

test('buildDesktopMenuBar reflects dynamic disabled, checked, theme, and maximize states', () => {
  const idle = buildDesktopMenuBar(makeCtx())
  assert.equal(findItem(idle, 'view', 'toggle_sidebar').disabled, true)
  assert.equal(findItem(idle, 'view', 'toggle_sidebar').checked, false)
  assert.equal(findItem(idle, 'view', 'toggle_traffic').checked, false)
  assert.equal(findItem(idle, 'view', 'toggle_theme').label, zhCN.menuBar.toggleThemeLight)
  assert.equal(findItem(idle, 'mock', 'toggle_mock').disabled, true)
  assert.equal(findItem(idle, 'capture', 'capture_resume_all').disabled, true)
  assert.equal(findItem(idle, 'window', 'window_toggle_maximize').label, zhCN.menuBar.maximize)

  const active = buildDesktopMenuBar(
    makeCtx({
      hasWorkspace: true,
      hasSidebar: true,
      sidebarVisible: true,
      trafficDrawerOpen: true,
      theme: 'light',
      mockRunning: true,
      captureRunning: true,
      systemProxyEnabled: true,
      recordingPaused: true,
      breakpointsEnabled: true,
      pendingCount: 3,
      isMaximized: true,
    }),
  )
  assert.equal(findItem(active, 'view', 'toggle_sidebar').disabled, false)
  assert.equal(findItem(active, 'view', 'toggle_sidebar').checked, true)
  assert.equal(findItem(active, 'view', 'toggle_traffic').checked, true)
  assert.equal(findItem(active, 'view', 'toggle_theme').label, zhCN.menuBar.toggleThemeDark)
  assert.equal(findItem(active, 'mock', 'toggle_mock').disabled, false)
  assert.equal(findItem(active, 'mock', 'toggle_mock').checked, true)
  assert.equal(findItem(active, 'capture', 'capture_toggle_proxy').checked, true)
  assert.equal(findItem(active, 'capture', 'capture_toggle_system_proxy').checked, true)
  assert.equal(findItem(active, 'capture', 'capture_toggle_recording').checked, true)
  assert.equal(findItem(active, 'capture', 'capture_toggle_breakpoints').checked, true)
  assert.equal(findItem(active, 'capture', 'capture_resume_all').disabled, false)
  assert.equal(findItem(active, 'window', 'window_toggle_maximize').label, zhCN.menuBar.restore)
})

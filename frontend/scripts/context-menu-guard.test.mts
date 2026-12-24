import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  ALLOW_NATIVE_CONTEXT_MENU_ATTR,
  computeFloatingMenuPosition,
  handleGlobalContextMenu,
  hasAllowNativeContextMenuAttr,
  installGlobalContextMenuGuard,
  type ContextMenuEventLike,
  type ContextMenuHostLike,
} from '../src/utils/contextMenu.ts'

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function createMockEvent(
  options: { defaultPrevented?: boolean; target?: unknown } = {},
): { event: ContextMenuEventLike; isPrevented: () => boolean } {
  let prevented = false
  const event: ContextMenuEventLike = {
    defaultPrevented: options.defaultPrevented ?? false,
    target: options.target ?? null,
    preventDefault: () => {
      prevented = true
    },
  }
  return { event, isPrevented: () => prevented }
}

test('handleGlobalContextMenu prevents default for regular elements, input-like targets, and null target', () => {
  const plainElement = { closest: () => null }
  const inputLikeElement = { tagName: 'INPUT', closest: () => null }

  for (const target of [plainElement, inputLikeElement, null, undefined, 'text-node']) {
    const { event, isPrevented } = createMockEvent({ target })
    const handled = handleGlobalContextMenu(event)
    assert.equal(handled, true)
    assert.equal(isPrevented(), true)
  }
})

test('handleGlobalContextMenu skips events already handled by custom context menus', () => {
  const { event, isPrevented } = createMockEvent({
    defaultPrevented: true,
    target: { closest: () => null },
  })
  const handled = handleGlobalContextMenu(event)
  assert.equal(handled, false)
  assert.equal(isPrevented(), false)
})

test('handleGlobalContextMenu allows targets opted in with data-allow-native-contextmenu="true"', () => {
  const optedInTarget = {
    closest: (selector: string) =>
      selector === `[${ALLOW_NATIVE_CONTEXT_MENU_ATTR}="true"]` ? {} : null,
  }
  assert.equal(hasAllowNativeContextMenuAttr(optedInTarget), true)
  assert.equal(hasAllowNativeContextMenuAttr({ closest: () => null }), false)
  assert.equal(hasAllowNativeContextMenuAttr({}), false)
  assert.equal(hasAllowNativeContextMenuAttr(null), false)

  const { event, isPrevented } = createMockEvent({ target: optedInTarget })
  const handled = handleGlobalContextMenu(event)
  assert.equal(handled, false)
  assert.equal(isPrevented(), false)
})

test('installGlobalContextMenuGuard registers on bubble phase and removes listener on cleanup', () => {
  const registered: Array<{ type: string; listener: (event: MouseEvent) => void; extra: unknown[] }> = []
  const removed: Array<{ type: string; listener: (event: MouseEvent) => void }> = []

  const host: ContextMenuHostLike = {
    addEventListener: (...args: unknown[]) => {
      const [type, listener, ...extra] = args as [
        string,
        (event: MouseEvent) => void,
        ...unknown[],
      ]
      registered.push({ type, listener, extra })
    },
    removeEventListener: (type, listener) => {
      removed.push({ type, listener })
    },
  }

  const dispose = installGlobalContextMenuGuard(host)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].type, 'contextmenu')
  assert.deepEqual(registered[0].extra, [])

  let prevented = false
  registered[0].listener({
    defaultPrevented: false,
    target: { closest: () => null },
    preventDefault: () => {
      prevented = true
    },
  } as unknown as MouseEvent)
  assert.equal(prevented, true)

  dispose()
  assert.equal(removed.length, 1)
  assert.equal(removed[0].type, 'contextmenu')
  assert.equal(removed[0].listener, registered[0].listener)
})

test('App.vue installs and disposes global context menu guard and MonacoTemplateEditor disables built-in menu', () => {
  const appSource = fs.readFileSync(path.join(frontendRoot, 'src', 'App.vue'), 'utf8')
  assert.match(appSource, /installGlobalContextMenuGuard\(window\)/)
  assert.match(appSource, /offContextMenuGuard\?\.\(\)/)

  const onBeforeUnmountIdx = appSource.indexOf('onBeforeUnmount(')
  assert.ok(onBeforeUnmountIdx >= 0, 'Expected onBeforeUnmount hook in App.vue')
  assert.ok(
    appSource.indexOf('offContextMenuGuard?.()', onBeforeUnmountIdx) > onBeforeUnmountIdx,
    'Expected offContextMenuGuard cleanup inside onBeforeUnmount',
  )

  const monacoSource = fs.readFileSync(
    path.join(frontendRoot, 'src', 'components', 'MonacoTemplateEditor.vue'),
    'utf8',
  )
  assert.match(monacoSource, /contextmenu\s*:\s*false/)
  const scrollbarBlock = /scrollbar\s*:\s*\{([^}]*)\}/.exec(monacoSource)?.[1] ?? ''
  assert.match(
    scrollbarBlock,
    /alwaysConsumeMouseWheel\s*:\s*false\b/,
    'Expected MonacoTemplateEditor to release mouse wheel when editor cannot scroll',
  )
})

test('computeFloatingMenuPosition handles downward placement, clamping, flipping, and narrow viewports', () => {
  assert.deepEqual(
    computeFloatingMenuPosition(
      { left: 100, top: 80, bottom: 80 },
      { menuWidth: 160, menuHeight: 184, viewportWidth: 1024, viewportHeight: 768 },
    ),
    { top: 80, left: 100 },
  )

  assert.deepEqual(
    computeFloatingMenuPosition(
      { left: 100, top: 80, bottom: 100 },
      { menuWidth: 160, menuHeight: 120, viewportWidth: 1024, viewportHeight: 768, gap: 4 },
    ),
    { top: 104, left: 100 },
  )

  assert.deepEqual(
    computeFloatingMenuPosition(
      { left: 950, top: 120, bottom: 140 },
      { menuWidth: 160, menuHeight: 184, viewportWidth: 1024, viewportHeight: 768, gap: 4 },
    ),
    { top: 144, left: 852 },
  )

  assert.deepEqual(
    computeFloatingMenuPosition(
      { left: 200, top: 700, bottom: 720 },
      { menuWidth: 160, menuHeight: 184, viewportWidth: 1024, viewportHeight: 768, gap: 4 },
    ),
    { top: 512, left: 200 },
  )

  assert.deepEqual(
    computeFloatingMenuPosition(
      { left: 2, top: 50, bottom: 50 },
      { menuWidth: 160, menuHeight: 184, viewportWidth: 120, viewportHeight: 120 },
    ),
    { top: 8, left: 8 },
  )
})

test('RequestCollectionSidebar binds context menus matching row action menus and guards Ctrl+Click drag', () => {
  const sidebarSource = fs.readFileSync(
    path.join(frontendRoot, 'src', 'components', 'workbench', 'RequestCollectionSidebar.vue'),
    'utf8',
  )
  assert.match(
    sidebarSource,
    /data-tree-kind="dir"[\s\S]*?@contextmenu\.prevent="openDirContextMenu\(row\.dirPath,\s*false,\s*\$event\)"/,
  )
  assert.match(
    sidebarSource,
    /data-tree-kind="root-group"[\s\S]*?@contextmenu\.prevent="openDirContextMenu\('',\s*true,\s*\$event\)"/,
  )
  assert.match(
    sidebarSource,
    /data-tree-kind="request"[\s\S]*?@contextmenu\.prevent="openRequestContextMenu\(row\.request,\s*\$event\)"/,
  )
  assert.match(
    sidebarSource,
    /function\s+startRowPointerDrag\([\s\S]*?event\.button\s*!==\s*0\s*\|\|\s*event\.ctrlKey\s*\|\|/,
  )
})

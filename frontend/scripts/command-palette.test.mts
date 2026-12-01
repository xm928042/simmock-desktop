import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildCommandItems,
  filterCommandItems,
  moveCommandIndex,
} from '../src/utils/commandPalette.ts'

test('buildCommandItems indexes workspaces, APIs, and built-in actions', () => {
  const items = buildCommandItems({
    workspaces: [
      { id: 1, name: 'Orders Mock', effective_port: 9001, running: true },
    ],
    apis: [
      { slug: 'get-users', name: 'List Users', method: 'GET', path: '/users' },
      { slug: 'create-order', name: 'Create Order', method: 'POST', path: '/orders' },
    ],
  })
  assert.ok(items.some((i) => i.kind === 'workspace' && i.workspaceId === 1))
  assert.ok(items.some((i) => i.kind === 'api' && i.apiSlug === 'create-order'))
  assert.ok(items.some((i) => i.kind === 'action' && i.actionId === 'toggle-theme'))
})

test('filterCommandItems matches case-insensitively across path, method, and keywords', () => {
  const items = buildCommandItems({
    workspaces: [{ id: 1, name: 'Billing', effective_port: 9002, running: false }],
    apis: [
      { slug: 'get-users', name: 'List Users', method: 'GET', path: '/api/v1/users' },
      { slug: 'post-pay', name: 'Charge Card', method: 'POST', path: '/api/v1/charge' },
    ],
  })
  const byPath = filterCommandItems(items, 'charge')
  assert.equal(byPath.length, 1)
  assert.equal(byPath[0].apiSlug, 'post-pay')

  const byMethod = filterCommandItems(items, 'get /api')
  assert.equal(byMethod.length, 1)
  assert.equal(byMethod[0].apiSlug, 'get-users')

  assert.equal(filterCommandItems(items, '').length, items.length)
})

test('moveCommandIndex wraps smoothly and guards empty lists', () => {
  assert.equal(moveCommandIndex(0, -1, 4), 3)
  assert.equal(moveCommandIndex(3, 1, 4), 0)
  assert.equal(moveCommandIndex(1, 1, 4), 2)
  assert.equal(moveCommandIndex(0, 1, 0), 0)
})

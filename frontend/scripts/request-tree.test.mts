import assert from 'node:assert/strict'
import test from 'node:test'

import type { SavedRequestSpec } from '../src/types/host.ts'
import {
  buildRequestCollectionTree,
  computeDirectoryMove,
  computeRequestMove,
  flattenRequestTree,
  generateUniqueDirectoryPath,
  isSameOrDescendantDir,
  leafDirectoryName,
  normalizeDirectoryPath,
  parentDirectoryPath,
} from '../src/utils/requestTree.ts'

function makeReq(
  id: string,
  name: string,
  directory_path: string,
  sort_order = 0,
): SavedRequestSpec {
  return {
    id,
    name,
    directory_path,
    sort_order,
    protocol: 'http',
    method: 'GET',
    url: `https://api.example.com/${id}`,
    params: [],
    headers: [],
    body_mode: 'none',
    body_text: '',
    graphql_query: '',
    graphql_variables: '{}',
    graphql_operation_name: '',
    grpc_service: '',
    grpc_method: '',
    grpc_call_type: 'unary',
    grpc_message_json: '{}',
    grpc_metadata: [],
    ws_send_text: '',
    ws_frame_type: 'text',
    assertions: [],
    description: '',
  }
}

test('path helpers normalize, split parent/leaf, and detect descendants', () => {
  assert.equal(normalizeDirectoryPath('  /orders//core/ '), 'orders/core')
  assert.equal(normalizeDirectoryPath('a\\b\\c'), 'a/b/c')
  assert.equal(parentDirectoryPath('orders/core/refunds'), 'orders/core')
  assert.equal(parentDirectoryPath('orders'), '')
  assert.equal(leafDirectoryName('orders/core/refunds'), 'refunds')
  assert.equal(leafDirectoryName('orders'), 'orders')
  assert.equal(isSameOrDescendantDir('orders', 'orders'), true)
  assert.equal(isSameOrDescendantDir('orders/core', 'orders'), true)
  assert.equal(isSameOrDescendantDir('orders-alt', 'orders'), false)
})

test('buildRequestCollectionTree preserves custom order, materializes implicit ancestors, and computes recursive counts', () => {
  const dirs = ['zeta/sub', 'alpha', 'empty']
  const reqs = [
    makeReq('r1', 'Sub Req', 'zeta/sub', 0),
    makeReq('r2', 'Zeta Direct', 'zeta', 0),
    makeReq('r3', 'Implicit Req', 'implicit/deep', 0),
    makeReq('r4', 'Root A', '', 1),
    makeReq('r5', 'Root B', '', 0),
  ]

  const tree = buildRequestCollectionTree(dirs, reqs)
  assert.deepEqual(
    tree.folders.map((f) => f.dirPath),
    ['zeta', 'alpha', 'empty', 'implicit'],
  )
  assert.equal(tree.folders[0].totalRequestCount, 2)
  assert.equal(tree.folders[0].subfolders[0].dirPath, 'zeta/sub')
  assert.equal(tree.folders[0].subfolders[0].totalRequestCount, 1)
  assert.equal(tree.folders[1].totalRequestCount, 0)
  assert.equal(tree.folders[3].subfolders[0].dirPath, 'implicit/deep')
  assert.deepEqual(
    tree.rootRequests.map((r) => r.id),
    ['r5', 'r4'],
  )

  const filteredTree = buildRequestCollectionTree(dirs, [reqs[0]], {
    includeEmptyDirectories: false,
  })
  assert.deepEqual(
    filteredTree.folders.map((f) => f.dirPath),
    ['zeta'],
  )
})

test('flattenRequestTree handles collapse state and injects inline new_subdir row', () => {
  const tree = buildRequestCollectionTree(
    ['orders', 'orders/payments', 'users'],
    [makeReq('r1', 'Create Order', 'orders', 0), makeReq('r2', 'Pay', 'orders/payments', 0)],
  )

  const expandedRows = flattenRequestTree(tree, {}, {
    rootLabel: 'Root',
    creatingSubdirParent: 'orders',
  })
  assert.deepEqual(
    expandedRows.map((row) => row.key),
    ['dir:orders', 'new_subdir:orders', 'dir:orders/payments', 'req:r2', 'req:r1', 'dir:users'],
  )
  assert.equal(expandedRows[1].depth, 1)

  const collapsedRows = flattenRequestTree(
    tree,
    { orders: true },
    { rootLabel: 'Root', creatingSubdirParent: 'orders' },
  )
  assert.deepEqual(
    collapsedRows.map((row) => row.key),
    ['dir:orders', 'dir:users'],
  )
})

test('computeRequestMove handles folder moves, root moves, reordering, and noop detection', () => {
  const dirs = ['orders', 'billing']
  const reqs = [
    makeReq('a', 'A', 'orders', 0),
    makeReq('b', 'B', 'orders', 1),
    makeReq('c', 'C', 'billing', 0),
  ]

  // Reorder within same folder: move B before A
  const reordered = computeRequestMove(reqs, dirs, 'b', 'orders', {
    requestId: 'a',
    position: 'before',
  })
  assert.equal(reordered.changed, true)
  const ordersAfter = reordered.requests
    .filter((r) => r.directory_path === 'orders')
    .sort((x, y) => x.sort_order - y.sort_order)
  assert.deepEqual(
    ordersAfter.map((r) => r.id),
    ['b', 'a'],
  )

  // Move across folders with anchor
  const cross = computeRequestMove(reqs, dirs, 'c', 'orders', {
    requestId: 'a',
    position: 'after',
  })
  assert.equal(cross.changed, true)
  const ordersCross = cross.requests
    .filter((r) => r.directory_path === 'orders')
    .sort((x, y) => x.sort_order - y.sort_order)
  assert.deepEqual(
    ordersCross.map((r) => r.id),
    ['a', 'c', 'b'],
  )

  // Move to root
  const toRoot = computeRequestMove(reqs, dirs, 'a', '')
  assert.equal(toRoot.changed, true)
  assert.equal(toRoot.requests.find((r) => r.id === 'a')?.directory_path, '')

  // True no-op
  const noop = computeRequestMove(reqs, dirs, 'a', 'orders', {
    requestId: 'b',
    position: 'before',
  })
  assert.equal(noop.changed, false)
})

test('computeDirectoryMove handles nesting, promoting to root, sibling reorder, cycle & conflict rejection', () => {
  const dirs = ['orders', 'orders/refunds', 'billing', 'users']
  const reqs = [
    makeReq('r1', 'Order List', 'orders', 0),
    makeReq('r2', 'Refund', 'orders/refunds', 0),
    makeReq('r3', 'Invoice', 'billing', 0),
  ]

  // Move top-level folder (with subfolder + requests) into billing
  const nested = computeDirectoryMove(dirs, reqs, 'orders', 'billing')
  assert.equal(nested.result.ok, true)
  assert.equal(nested.result.newPath, 'billing/orders')
  assert.deepEqual(nested.directories, ['billing', 'billing/orders', 'billing/orders/refunds', 'users'])
  assert.equal(nested.requests.find((r) => r.id === 'r1')?.directory_path, 'billing/orders')
  assert.equal(nested.requests.find((r) => r.id === 'r2')?.directory_path, 'billing/orders/refunds')

  // Promote nested folder back to root
  const promoted = computeDirectoryMove(nested.directories, nested.requests, 'billing/orders', '')
  assert.equal(promoted.result.ok, true)
  assert.equal(promoted.result.newPath, 'orders')
  assert.equal(promoted.requests.find((r) => r.id === 'r2')?.directory_path, 'orders/refunds')

  // Reorder sibling folder: move users before orders
  const reordered = computeDirectoryMove(dirs, reqs, 'users', '', {
    dirPath: 'orders',
    position: 'before',
  })
  assert.equal(reordered.result.ok, true)
  assert.equal(reordered.result.newPath, 'users')
  assert.deepEqual(reordered.directories, ['users', 'orders', 'orders/refunds', 'billing'])

  // Cycle rejection: move orders into itself or its descendant
  const selfCycle = computeDirectoryMove(dirs, reqs, 'orders', 'orders')
  assert.equal(selfCycle.result.ok, false)
  assert.equal(selfCycle.result.reason, 'cycle')

  const childCycle = computeDirectoryMove(dirs, reqs, 'orders', 'orders/refunds')
  assert.equal(childCycle.result.ok, false)
  assert.equal(childCycle.result.reason, 'cycle')

  // Conflict rejection: move a folder named 'orders' into a parent that already has 'orders'
  const conflict = computeDirectoryMove(
    ['orders', 'group', 'group/orders'],
    [],
    'orders',
    'group',
  )
  assert.equal(conflict.result.ok, false)
  assert.equal(conflict.result.reason, 'conflict')

  // No-op check
  const noop = computeDirectoryMove(dirs, reqs, 'orders', '', {
    dirPath: 'billing',
    position: 'before',
  })
  assert.equal(noop.result.ok, true)
  assert.equal(noop.result.reason, 'noop')
})

test('generateUniqueDirectoryPath generates unique names and avoids implicit ancestors', () => {
  const first = generateUniqueDirectoryPath([], [], '', '新建目录')
  assert.equal(first, '新建目录')

  const second = generateUniqueDirectoryPath(['新建目录'], [], '', '新建目录')
  assert.equal(second, '新建目录 2')

  const third = generateUniqueDirectoryPath(
    ['新建目录', '新建目录 2/child'],
    [],
    '',
    '新建目录',
  )
  assert.equal(third, '新建目录 3')

  const implicitReq = [makeReq('r1', 'Req', 'orders/新建目录/sub', 0)]
  const nested = generateUniqueDirectoryPath(
    ['orders/新建目录 2'],
    implicitReq,
    'orders',
    '新建目录',
  )
  assert.equal(nested, 'orders/新建目录 3')

  const fallback = generateUniqueDirectoryPath([], [], 'orders', '  ///  ')
  assert.equal(fallback, 'orders/New Folder')
})
